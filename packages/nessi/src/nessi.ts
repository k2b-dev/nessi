// ============================================================================
// nessi - Core Loop
// ============================================================================

import type {
  InboundEvent,
  LoopToolCallAggregate,
  Message,
  NessiIssue,
  NessiLoop,
  NessiOptions,
  OutboundEvent,
  StoreEntry,
  Usage,
  UserMessage,
} from "./types.js";
import { createLoopEvents } from "./loop-events.js";
import { createActions } from "./actions.js";
import { createToolRunner, createToolSnapshot, planToolCalls, type ToolSnapshot } from "./tool-calls.js";
import { coalesceOutboundEvents } from "./coalesce.js";
import { readProviderTurn, runtimeIssue } from "./provider-turn.js";
import { buildAssistantMessageFromContent } from "./ai/shared/messages.js";
import {
  followAbortSignal,
  closeUnansweredToolCalls,
  createLoopId,
  estimateContextTokens,
  isMalformedCallId,
  malformedCallName,
  malformedCallResult,
  newMalformedCallId,
  projectHistoricalToolResults,
  rejectRemovedOptions,
  toErrorMessage,
  truncateToolResults,
  zeroUsage,
} from "./utils.js";

const normalizeInput = (input: NonNullable<NessiOptions["input"]>): UserMessage => {
  if (typeof input === "string") return { role: "user", content: [{ type: "text", text: input }] };
  return {
    role: "user",
    content: input.map((part) => (typeof part === "string" ? { type: "text" as const, text: part } : part)),
  };
}

// ----------------------------------------------------------------------------
// Debug and issue helpers
// ----------------------------------------------------------------------------

const createTurnId = (loopId: string, turnIndex: number, suffix = "turn") => `${loopId}:${suffix}:${turnIndex}`;

/** Turns in a row that may retry malformed calls before the loop stops. */
const MALFORMED_RECOVERY_ATTEMPTS = 2;

const malformedRecoveryExhausted = (): NessiIssue => ({
  kind: "runtime_error",
  message: "Tool calls are still malformed or cut off after two recovery attempts. Stopping the loop.",
  retryable: false,
});

const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 4;

/**
 * Trailing assistant messages whose calls could not be used (malformed, or cut off at the output
 * limit), counted back to the first other one or to a user message; a resumed loop goes on with
 * the recovery budget its history spent.
 */
const trailingMalformedTurns = (entries: StoreEntry[]): number => {
  let count = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index]!.message;
    if (message.role === "user") break;
    if (message.role !== "assistant") continue;
    const calls = message.content.filter((block) => block.type === "tool_call");
    const unusable = calls.some((block) => isMalformedCallId(block.id)) || (message.stopReason === "max_tokens" && calls.length > 0);
    if (!unusable) break;
    count++;
  }
  return count;
};

export const nessi = (options: NessiOptions): NessiLoop => {
  rejectRemovedOptions(options, {
    creditStore: "Check budgets in the application, for example from loop_end.aggregate.usage.",
    disableReasoning: 'Use reasoningEffort: "none".',
  }, "nessi()");
  const {
    agentId = "main",
    loopId: requestedLoopId,
    input,
    provider,
    systemPrompt,
    tools: toolSource = [],
    store,
    compact,
    steering,
    maxTurns = Infinity,
    temperature,
    maxOutputTokens,
    reasoningEffort,
    extraBody,
    toolArgsPreview,
    coalesce,
    maxToolResultChars,
    maxParallelToolCalls = DEFAULT_MAX_PARALLEL_TOOL_CALLS,
    signal: externalSignal,
  } = options;
  if (!Number.isInteger(maxParallelToolCalls) || maxParallelToolCalls < 1) {
    throw new TypeError("nessi(): maxParallelToolCalls must be a positive integer.");
  }

  const steerQueue: string[] = [];
  const abortController = new AbortController();
  let lastUsage: Usage = zeroUsage();
  const loopId = requestedLoopId?.trim() ? requestedLoopId : createLoopId();
  const attemptId = `${loopId}:${createLoopId()}`;
  const log = createLoopEvents(agentId, loopId);
  const { timing, loopTurns, issueEvent, loopEndEvent, recordIssue, recordAssistantTurn } = log;
  const actions = createActions(timing);

  // Attached on the first next(), so a loop that never runs leaves no listener behind.
  let detachExternal: (() => void) | undefined;
  let detached = false;
  const attachExternalSignal = () => {
    if (!detached) detachExternal ??= followAbortSignal(externalSignal, abortController);
  };
  const detachExternalSignal = () => {
    detached = true;
    detachExternal?.();
  };

  const signal = abortController.signal;

  const toolResolver = typeof toolSource === "function" ? toolSource : undefined;
  const staticToolSnapshot = toolResolver ? undefined : createToolSnapshot(toolSource);
  const resolveToolSnapshot = async (): Promise<ToolSnapshot> =>
    staticToolSnapshot ?? createToolSnapshot(await toolResolver!());

  async function* applyPendingSteering(): AsyncGenerator<OutboundEvent, boolean> {
    const pending = steerQueue.splice(0);
    const supplied = await steering?.({ agentId, loopId, signal });
    if (typeof supplied === "string") pending.push(supplied);
    else if (supplied) pending.push(...supplied);
    pending.push(...steerQueue.splice(0));

    let applied = false;
    for (const text of pending) {
      if (!text.trim()) continue;
      const steerMessage: UserMessage = { role: "user", content: [{ type: "text", text }] };
      await store.append(steerMessage);
      applied = true;
      yield { type: "steer_applied", agentId, loopId, message: text };
    }
    return applied;
  }

  async function* runCompaction(operation: Promise<void>): AsyncGenerator<OutboundEvent> {
    yield { type: "compaction_start", agentId, loopId };
    try {
      await operation;
    } finally {
      yield { type: "compaction_end", agentId, loopId };
    }
  }

  const { runCalls, resumePendingToolCalls } = createToolRunner(
    log, store, signal, actions, resolveToolSnapshot, maxParallelToolCalls,
  );

  async function* run(): AsyncGenerator<OutboundEvent> {
    let providerTurn = 0;
    let eventTurnIndex = 0;
    let compactionRetried = false;
    let consecutiveMalformedTurns = 0;
    const prepareProviderMessages = (sourceEntries: StoreEntry[]): Message[] => {
      const rawMessages = sourceEntries.map((entry) => entry.message);
      const projectedMessages = closeUnansweredToolCalls(projectHistoricalToolResults(rawMessages, loopId));
      return typeof maxToolResultChars === "number"
        ? truncateToolResults(projectedMessages, maxToolResultChars)
        : projectedMessages;
    };

    timing.loopStartedAt = Date.now();
    yield { type: "loop_start", agentId, loopId };

    try {
      if (signal.aborted) {
        yield loopEndEvent("aborted");
        return;
      }

      if (input !== undefined) {
        await store.append(normalizeInput(input));
      } else {
        const resumeCtx = { turnId: createTurnId(attemptId, eventTurnIndex, "resume"), turnIndex: eventTurnIndex };
        const entries = await store.load();
        consecutiveMalformedTurns = trailingMalformedTurns(entries);
        const terminal = yield* resumePendingToolCalls(entries, resumeCtx);
        actions.clear();
        if (loopTurns.length) eventTurnIndex++;
        if (terminal && !signal.aborted) {
          yield loopEndEvent("stop");
          return;
        }
        if (signal.aborted) {
          yield loopEndEvent("aborted");
          return;
        }
      }

      while (true) {
        if (signal.aborted) {
          yield loopEndEvent("aborted");
          return;
        }

        const steeringApplied = yield* applyPendingSteering();
        if (steeringApplied) {
          providerTurn = 0;
          compactionRetried = false;
          consecutiveMalformedTurns = 0;
        }

        // A resumed history that already spent its recovery budget gets no further request.
        if (consecutiveMalformedTurns > MALFORMED_RECOVERY_ATTEMPTS) {
          const issue = malformedRecoveryExhausted();
          recordIssue(issue);
          yield issueEvent(issue);
          yield loopEndEvent("error");
          return;
        }

        if (providerTurn >= maxTurns) {
          yield loopEndEvent("max_turns");
          return;
        }

        const toolSnapshot = await resolveToolSnapshot();
        const providerTools = toolSnapshot.providerTools;

        let entries = await store.load();
        let messages = prepareProviderMessages(entries);
        const contextWindow = provider.contextWindow;
        const computeFillRatio = (providerMessages: Message[]) => {
          if (typeof contextWindow !== "number" || contextWindow <= 0) return undefined;
          const estimatedTokens = estimateContextTokens(providerMessages, { systemPrompt, tools: providerTools });
          const tokens = lastUsage.input > 0 ? Math.max(lastUsage.input, estimatedTokens) : estimatedTokens;
          return tokens / contextWindow;
        };

        if (compact && !compactionRetried) {
          const fillRatio = computeFillRatio(messages);
          const shouldForce = typeof fillRatio === "number" && fillRatio >= 0.85;
          const compaction = compact({
            entries,
            store,
            provider,
            usage: lastUsage,
            force: shouldForce,
            fillRatio,
            signal,
            reasoningEffort,
            extraBody,
          });
          if (compaction) {
            // Routine compaction is best effort: report a failure and continue with the current history.
            try {
              yield* runCompaction(compaction);
            } catch (error) {
              if (signal.aborted) throw error;
              const issue: NessiIssue = {
                kind: "runtime_error",
                message: `Compaction failed: ${toErrorMessage(error)}`,
                retryable: false,
              };
              recordIssue(issue);
              yield issueEvent(issue);
            }
            entries = await store.load();
            messages = prepareProviderMessages(entries);
          }
        }

        signal.throwIfAborted();
        const turnCtx = { turnId: createTurnId(attemptId, eventTurnIndex), turnIndex: eventTurnIndex };
        eventTurnIndex++;
        yield { type: "turn_start", agentId, loopId, ...turnCtx };

        const turn = yield* readProviderTurn(log, turnCtx, store, provider, {
          systemPrompt, messages, tools: providerTools, temperature, maxOutputTokens,
          reasoningEffort, extraBody, signal, ...(toolArgsPreview !== undefined ? { toolArgsPreview } : {}),
        });
        if (turn.kind === "overflow") {
          const { overflowRatio } = turn;
          if (compact && !compactionRetried) {
            const estimatedFillRatio = computeFillRatio(messages);
            const fillRatio = typeof overflowRatio === "number"
              ? Math.max(estimatedFillRatio ?? 0, overflowRatio)
              : estimatedFillRatio;
            const compaction = compact({
              entries,
              store,
              provider,
              usage: lastUsage,
              force: true,
              fillRatio,
              signal,
              reasoningEffort,
              extraBody,
            });
            if (compaction) {
              yield* runCompaction(compaction);
              compactionRetried = true;
              continue;
            }
          }
          yield loopEndEvent("context_overflow");
          return;
        }

        if (turn.kind !== "complete") {
          yield loopEndEvent(turn.kind);
          return;
        }
        const { assistantBlocks, toolCalls, turnUsage, turnUsageReported, stopReason, turnIssues } = turn;
        // Each malformed call is stored as a call that nessi answers with an error, so the model
        // reads what went wrong next to its own response and the call is never executed.
        const malformedIssues = turnIssues.toolIssues.filter((issue) => issue.kind === "malformed_tool_call");
        const malformedCalls = malformedIssues.map((issue) => ({
          call: { type: "tool_call" as const, id: newMalformedCallId(), name: malformedCallName(issue.name), args: {} },
          result: malformedCallResult(issue.message),
        }));
        // Keep the execution policy with the assistant message before any tool starts.
        const { callGroups, storedBlocks } = planToolCalls(assistantBlocks, toolSnapshot, store);
        const assistantMessage = buildAssistantMessageFromContent(
          provider.model,
          [...storedBlocks, ...malformedCalls.map(({ call }) => call)],
          turnUsage,
          stopReason,
          provider.name,
        );
        lastUsage = turnUsage;
        const aggregateToolCalls: LoopToolCallAggregate[] = toolCalls.map((toolCall) => ({
          callId: toolCall.id,
          name: toolCall.name,
          args: toolCall.args,
        }));
        // Counted before storing, so a storage failure cannot lose usage the provider billed.
        recordAssistantTurn(
          assistantMessage,
          turnUsageReported ? turnUsage : undefined,
          aggregateToolCalls,
          turnIssues.issues,
          turnIssues.toolIssues,
        );
        await store.append(assistantMessage);
        for (const { call, result } of malformedCalls) {
          await store.append({ role: "tool_result", callId: call.id, name: call.name, result, reason: "malformed_tool_call", isError: true });
        }

        // The provider stopped the answer itself (content filter, safety, malformed call): its
        // tool calls are not executed and the loop ends with an error.
        if (stopReason === "error") {
          const issue: NessiIssue = {
            kind: "provider_error",
            message: `${provider.name} stopped the response early (finish reason "error").`,
            retryable: false,
          };
          recordIssue(issue, turnIssues);
          const recordedTurn = loopTurns[loopTurns.length - 1];
          if (recordedTurn?.message === assistantMessage) recordedTurn.issues = turnIssues.issues.map((item) => ({ ...item }));
          yield issueEvent(issue, turnCtx);
          yield { type: "turn_end", agentId, loopId, ...turnCtx, message: assistantMessage };
          yield loopEndEvent("error");
          return;
        }

        // A response cut off at the output limit may lack calls or text it meant to send, and its
        // calls may depend on them, so none of them runs. The model retries as for malformed calls.
        const cutOff = stopReason === "max_tokens" && toolCalls.length > 0;
        const unusable = malformedIssues.length > 0 || cutOff;
        consecutiveMalformedTurns = unusable ? consecutiveMalformedTurns + 1 : 0;

        let terminalToolCompleted: boolean;
        try {
          terminalToolCompleted = yield* runCalls(callGroups, toolSnapshot, turnCtx, aggregateToolCalls, turnIssues, undefined, cutOff);
        } catch (error) {
          const recordedTurn = loopTurns.at(-1)!;
          recordedTurn.issues = turnIssues.issues;
          recordedTurn.toolIssues = turnIssues.toolIssues;
          yield { type: "turn_end", agentId, loopId, ...turnCtx, message: assistantMessage };
          throw error;
        }

        actions.clear();
        let malformedRetriesExhausted = false;
        if (unusable && !terminalToolCompleted) {
          if (consecutiveMalformedTurns > MALFORMED_RECOVERY_ATTEMPTS) {
            const issue = malformedRecoveryExhausted();
            recordIssue(issue, turnIssues);
            yield issueEvent(issue, turnCtx);
            malformedRetriesExhausted = true;
          }
        }

        const recordedTurn = loopTurns[loopTurns.length - 1];
        if (recordedTurn?.message === assistantMessage) {
          recordedTurn.issues = turnIssues.issues.map((issue) => ({ ...issue }));
          recordedTurn.toolIssues = turnIssues.toolIssues.map((issue) => ({ ...issue }));
        }

        yield { type: "turn_end", agentId, loopId, ...turnCtx, message: assistantMessage };
        if (malformedRetriesExhausted) {
          yield loopEndEvent("error");
          return;
        }
        if (signal.aborted) {
          yield loopEndEvent("aborted");
          return;
        }
        if (terminalToolCompleted || (toolCalls.length === 0 && !unusable)) {
          const lateSteeringApplied = yield* applyPendingSteering();
          if (lateSteeringApplied) {
            providerTurn = 0;
            compactionRetried = false;
            consecutiveMalformedTurns = 0;
            continue;
          }
          yield loopEndEvent("stop");
          return;
        }
        providerTurn++;
        compactionRetried = false;
      }

    } catch (error) {
      if (signal.aborted) {
        yield loopEndEvent("aborted");
        return;
      }
      const issue = runtimeIssue(error);
      recordIssue(issue);
      yield issueEvent(issue);
      yield loopEndEvent("error");
    }
  }

  /**
   * Safety net for the turn_end guarantee: if an unexpected error ends the loop while a turn is
   * open, the turn is closed with an empty message before loop_end.
   */
  async function* closeOpenTurns(source: AsyncGenerator<OutboundEvent>): AsyncGenerator<OutboundEvent> {
    let openTurn: { turnId: string; turnIndex: number } | undefined;
    for await (const event of source) {
      if (event.type === "turn_start") openTurn = { turnId: event.turnId, turnIndex: event.turnIndex };
      else if (event.type === "turn_end") openTurn = undefined;
      else if (event.type === "loop_end" && openTurn) {
        const stopReason = event.reason === "aborted" ? "interrupted" : "error";
        const message = buildAssistantMessageFromContent(provider.model, [], undefined, stopReason, provider.name);
        yield { type: "turn_end", agentId, loopId, ...openTurn, message };
        openTurn = undefined;
      }
      yield event;
    }
  }

  async function* detachWhenDone(source: AsyncGenerator<OutboundEvent>): AsyncGenerator<OutboundEvent> {
    try {
      yield* source;
    } finally {
      detachExternalSignal();
    }
  }

  const events = detachWhenDone(closeOpenTurns(run()));
  const eventSource = coalesce ? coalesceOutboundEvents(events, coalesce) : events;
  const generator = eventSource[Symbol.asyncIterator]();

  const loop: NessiLoop = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          attachExternalSignal();
          return generator.next();
        },
        async return(value?: OutboundEvent) {
          // Stopping iteration early ends the loop: cancel running tools and provider requests.
          abortController.abort();
          detachExternalSignal();
          return generator.return(value as OutboundEvent);
        },
        async throw(error?: unknown) {
          abortController.abort();
          detachExternalSignal();
          return generator.throw(error);
        },
      };
    },
    push(event: InboundEvent) {
      actions.push(event);
    },
    steer(message: string) {
      if (message.trim()) steerQueue.push(message);
    },
    abort() {
      abortController.abort();
    },
  };

  return loop;
}
