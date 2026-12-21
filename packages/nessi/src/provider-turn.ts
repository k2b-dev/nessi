import { chatRequest } from "./ai/chat-request.js";
import { RequestBlockedError, type RequestHooks } from "./ai/hooks.js";
import type {
  AssistantContentBlock, AssistantMessage, NessiIssue, OutboundEvent, Provider, ProviderRequest,
  SessionStore, ToolCallBlock, Usage,
} from "./types.js";
import type { LoopEvents, TurnContext, TurnIssues } from "./loop-events.js";
import { appendAssistantContentBlock, buildAssistantMessageFromContent } from "./ai/shared/messages.js";
import { isMalformedCallId, toErrorMessage, zeroUsage } from "./utils.js";

export const runtimeIssue = (error: unknown): NessiIssue => ({
  kind: "runtime_error",
  message: toErrorMessage(error),
  retryable: false,
});

type TurnResult =
  | { kind: "aborted" | "error" }
  | { kind: "overflow"; overflowRatio?: number }
  | {
    kind: "complete";
    turnUsage: Usage;
    turnUsageReported: boolean;
    stopReason: AssistantMessage["stopReason"];
    assistantBlocks: AssistantContentBlock[];
    toolCalls: ToolCallBlock[];
    turnIssues: TurnIssues;
  };

/** Collect one answer. A failed attempt closes its turn here and never reaches the tool runner. */
export async function* readProviderTurn(
  log: LoopEvents, turnCtx: TurnContext, store: SessionStore, provider: Provider,
  request: ProviderRequest & { signal: AbortSignal },
  hooks?: RequestHooks<ProviderRequest>,
): AsyncGenerator<OutboundEvent, TurnResult> {
  const { agentId, loopId, measureGeneration, recordAssistantTurn, recordIssue, issueEvent } = log;
  const { signal } = request;
  let turnUsage: Usage = zeroUsage();
  let turnUsageReported = false;
  let stopReason: AssistantMessage["stopReason"] = "stop";
  const assistantBlocks: AssistantContentBlock[] = [];
  const openBlocks = new Map<string, { index: number; kind: "text" | "thinking"; text: string }>();
  const toolCalls: ToolCallBlock[] = [];
  const turnIssues: TurnIssues = { issues: [], toolIssues: [] };
  const ids = new Set<string>();
  let hadContextOverflow = false;
  let overflowRatio: number | undefined;
  let providerFailure: NessiIssue | undefined;

  const eventFields = { agentId, loopId, ...turnCtx };
  const makePartialMessage = (reason: AssistantMessage["stopReason"]): AssistantMessage => {
    const content = [...assistantBlocks];
    const pendingBlocks = [...openBlocks.entries()]
      .sort((left, right) => left[1].index - right[1].index)
      .map(([, block]): AssistantContentBlock =>
        block.kind === "thinking"
          ? { type: "thinking", thinking: block.text }
          : { type: "text", text: block.text },
      );
    for (const block of pendingBlocks) appendAssistantContentBlock(content, block);
    return buildAssistantMessageFromContent(provider.model, content, turnUsage, reason, provider.name);
  };

  /**
   * Ends a turn that did not complete normally: emits turn_end, counts usage the provider
   * already reported (aggregate) and optionally keeps partial content in history.
   */
  const closeUnfinishedTurn = async function* (
    reason: "interrupted" | "error",
    persist: boolean,
  ): AsyncGenerator<OutboundEvent> {
    const message = makePartialMessage(reason);
    const usage = turnUsageReported ? turnUsage : undefined;
    // Storage failures are reported but must not keep the turn open.
    const reportFailure = function* (what: string, error: unknown): Generator<OutboundEvent> {
      const issue = runtimeIssue(new Error(`${what}: ${toErrorMessage(error)}`));
      recordIssue(issue, turnIssues);
      yield issueEvent(issue, turnCtx);
    };
    if (persist && message.content.length > 0) {
      try {
        await store.append(message);
      } catch (error) {
        yield* reportFailure("Storing the partial assistant message failed", error);
      }
    }
    // An empty failed attempt still affects price coverage, but stays out of stored history.
    recordAssistantTurn(
      message,
      usage,
      toolCalls.map((toolCall) => ({ callId: toolCall.id, name: toolCall.name, args: toolCall.args })),
      turnIssues.issues,
      turnIssues.toolIssues,
    );
    yield { type: "turn_end", agentId, loopId, ...turnCtx, message };
  };

  try {
    signal.throwIfAborted();
    const providerIterator = chatRequest(provider, request, hooks, { kind: "chat", agentId, loopId, turnId: turnCtx.turnId }, usage => {
      turnUsage = usage;
      turnUsageReported = true;
    })[Symbol.asyncIterator]();
    try {
      streamLoop: while (true) {
        if (signal.aborted) break;
        const next = await measureGeneration(() => providerIterator.next());
        if (next.done) break;
        const event = next.value;
        if (signal.aborted && event.type !== "usage") break;

        switch (event.type) {
          case "tool_args_delta":
            if (request.toolArgsPreview) yield { ...event, ...eventFields };
            break;

          case "block_start":
            if (event.kind === "text" || event.kind === "thinking") {
              openBlocks.set(event.blockId, { index: event.index, kind: event.kind, text: "" });
            }
            yield { ...event, ...eventFields };
            break;

          case "block_delta": {
            const open = openBlocks.get(event.blockId);
            if (open) open.text += event.delta;
            yield { ...event, ...eventFields };
            break;
          }

          case "block_end":
            openBlocks.delete(event.blockId);
            if (event.block.type === "tool_call") {
              const { id } = event.block;
              if (!id.trim() || ids.has(id) || isMalformedCallId(id)) {
                throw new Error("Missing, reserved or duplicate tool call id in one response.");
              }
              ids.add(id);
              toolCalls.push(event.block);
              if (stopReason === "stop") stopReason = "tool_use";
            }
            appendAssistantContentBlock(assistantBlocks, event.block);
            yield { ...event, ...eventFields };
            break;

          case "usage":
            turnUsage = event.usage;
            turnUsageReported = true;
            if (stopReason === "stop" || stopReason === "tool_use" || event.finishReason === "error") {
              stopReason = event.finishReason ?? stopReason;
            }
            yield { ...event, ...eventFields };
            break;

          case "issue":
            recordIssue(event.issue, turnIssues);
            yield issueEvent(event.issue, turnCtx);
            if (event.issue.kind === "provider_error" && event.issue.contextOverflow) {
              hadContextOverflow = true;
              overflowRatio = event.issue.overflowRatio;
              break;
            }
            if (
              event.issue.kind === "provider_error"
              || (event.issue.kind === "timeout" && event.issue.scope !== "tool")
              || event.issue.kind === "runtime_error"
            ) {
              providerFailure = event.issue;
              break streamLoop;
            }
            break;

          default: {
            const unsupported = event as { type?: unknown };
            const issue: NessiIssue = {
              kind: "runtime_error",
              message: `Unsupported provider event type: ${String(unsupported.type)}`,
              retryable: false,
            };
            recordIssue(issue, turnIssues);
            yield issueEvent(issue, turnCtx);
            providerFailure = issue;
            break streamLoop;
          }
        }
      }
    } finally {
      await providerIterator.return(undefined);
    }
  } catch (error) {
    if (error instanceof RequestBlockedError) throw error;
    if (signal.aborted) {
      yield* closeUnfinishedTurn("interrupted", true);
      return { kind: "aborted" };
    }
    const issue = runtimeIssue(error);
    recordIssue(issue, turnIssues);
    yield issueEvent(issue, turnCtx);
    yield* closeUnfinishedTurn("error", true);
    return { kind: "error" };
  }


  if (signal.aborted || stopReason === "interrupted" || stopReason === "aborted") {
    yield* closeUnfinishedTurn("interrupted", true);
    return { kind: "aborted" };
  }
  if (hadContextOverflow) {
    yield* closeUnfinishedTurn("error", false);
    return { kind: "overflow", overflowRatio };
  }
  if (providerFailure) {
    yield* closeUnfinishedTurn("error", true);
    return { kind: "error" };
  }
  return { kind: "complete", turnUsage, turnUsageReported, stopReason, assistantBlocks, toolCalls, turnIssues };
}
