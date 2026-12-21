import { RequestBlockedError, RequestHookError } from "./ai/hooks.js";
// ============================================================================
// nessi - Core Loop
// ============================================================================

import type {
  InboundEvent,
  LoopToolCallAggregate,
  CompactionReason,
  NessiIssue,
  NessiLoop,
  NessiOptions,
  OutboundEvent,
  StoreEntry,
  Tool,
  Usage,
  UserMessage,
} from "./types.js";
import { bindTools, isBuiltin, project, withMeter, type ToolRuntime } from "./context.js";
import { contextSettings, prefixEnd, runCompaction } from "./compact.js";
import { createLoopEvents } from "./loop-events.js";
import { createActions } from "./actions.js";
import { createToolRunner, createToolSnapshot, planToolCalls, type ToolSnapshot } from "./tool-calls.js";
import { coalesceOutboundEvents } from "./coalesce.js";
import { readProviderTurn, runtimeIssue } from "./provider-turn.js";
import { ProviderError } from "./ai/shared/errors.js";
import { buildAssistantMessageFromContent } from "./ai/shared/messages.js";
import {
  followAbortSignal,
  createLoopId,
  estimateContextTokens,
  isMalformedCallId,
  malformedCallName,
  malformedCallResult,
  newMalformedCallId,
  rejectRemovedOptions,
  toErrorMessage,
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

export function nessi<TMeta = unknown>(options: NessiOptions<TMeta>): NessiLoop<TMeta>;
export function nessi(options: NessiOptions): NessiLoop {
  const { compaction, compactionThreshold, keepRecentRatio, meter, maxToolResultChars } = contextSettings(options);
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
    steering,
    maxTurns = Infinity,
    temperature,
    maxOutputTokens,
    reasoningEffort,
    extraBody,
    toolArgsPreview,
    coalesce,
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

  const cut = (entries: StoreEntry[], reason: CompactionReason) => {
    // Leave room for the summary, tools and new turns before the next automatic trigger.
    const ratio = reason === "automatic" && compactionThreshold !== false
      ? Math.min(keepRecentRatio, compactionThreshold / 2)
      : keepRecentRatio;
    return prefixEnd(entries, loopId, ratio * (provider.contextWindow ?? 0), maxToolResultChars, reason === "overflow");
  };
  let pending: { focus?: string } | undefined;
  let attemptedThrough: number | undefined;
  let retryOnOverflow = false;
  let justCompacted = false;
  const runtime: ToolRuntime = {
    store, loopId, entries: [],
    requestCompact: compaction ? focus => {
      if (pending || justCompacted) return false;
      const through = runtime.entries[cut(runtime.entries, "agent") - 1]?.seq;
      if (through === undefined || attemptedThrough === through) return false;
      pending = { focus };
      return true;
    } : undefined,
  };
  const staticTools = typeof toolSource === "function" ? undefined : [...toolSource];
  const initial = staticTools ? createToolSnapshot(bindTools(staticTools, runtime)) : undefined;
  const needsBinding = staticTools?.some(isBuiltin);
  const resolveTools = typeof toolSource === "function" ? toolSource : () => staticTools!;
  const snapshot = (tools: Tool[]): ToolSnapshot =>
    initial && !needsBinding ? initial : createToolSnapshot(bindTools(tools, runtime));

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
      await store.append(steerMessage, { steering: true });
      applied = true;
      yield { type: "steer_applied", agentId, loopId, message: text };
    }
    return applied;
  }

  const { runCalls, resumePendingToolCalls } = createToolRunner(
    log, store, signal, actions, async () => snapshot(await resolveTools()), maxParallelToolCalls,
  );

  async function* tryCompact(entries: StoreEntry[], reason: CompactionReason, estimatedTokens: number, fillRatio?: number) {
    const overflow = reason === "overflow";
    const end = cut(entries, reason);
    if (!compaction || !end) return false;
    const through = entries[end - 1]!.seq;
    if (attemptedThrough === through && !(overflow && retryOnOverflow)) return false;
    attemptedThrough = through;
    retryOnOverflow = false;
    const focus = pending?.focus;
    pending = undefined;
    const started = Date.now();
    try {
      return yield* runCompaction(compaction, {
        agentId, loopId, provider, reason, signal, estimatedTokens, fillRatio, focus,
      }, entries, store, log.compactions, end, maxToolResultChars, options.hooks);
    } catch (error) {
      if (signal.aborted || error instanceof RequestBlockedError || error instanceof RequestHookError) throw error;
      retryOnOverflow = !overflow && error instanceof ProviderError && error.retryable && !error.retryAfterMs;
      const issue = runtimeIssue(new Error(`Compaction failed: ${toErrorMessage(error)}`));
      recordIssue(issue);
      yield issueEvent(issue);
      return false;
    } finally {
      timing.generationMs += Math.max(0, Date.now() - started);
    }
  }

  async function* run(): AsyncGenerator<OutboundEvent> {
    let providerTurn = 0;
    let eventTurnIndex = 0;
    let compactionRetried = false;
    let consecutiveMalformedTurns = 0;
    let done = false;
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
        runtime.entries = entries;
        consecutiveMalformedTurns = trailingMalformedTurns(entries);
        done = yield* resumePendingToolCalls(entries, resumeCtx);
        actions.clear();
        if (loopTurns.length) eventTurnIndex++;
      }

      while (true) {
        if (signal.aborted) {
          yield loopEndEvent("aborted");
          return;
        }

        const steeringApplied = yield* applyPendingSteering();
        signal.throwIfAborted();
        if (done && !steeringApplied) {
          yield loopEndEvent("stop");
          return;
        }
        if (steeringApplied) {
          done = false;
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

        let entries = await store.load();
        runtime.entries = entries;
        const tools = await resolveTools();
        let toolSnapshot = snapshot(tools);

        let messages = project(entries, loopId, maxToolResultChars);
        const window = provider.contextWindow;
        const estimate = () => estimateContextTokens(messages, { systemPrompt, tools: toolSnapshot.providerTools });
        let estimatedTokens = compaction || meter ? estimate() : 0;
        const fillRatio = window && window > 0 ? Math.max(lastUsage.input, estimatedTokens) / window : undefined;
        justCompacted = false;
        const automatic = compactionThreshold !== false && fillRatio !== undefined && fillRatio >= compactionThreshold;
        if (compaction && !compactionRetried && (pending || automatic)) {
          if (yield* tryCompact(entries, pending ? "agent" : "automatic", estimatedTokens, fillRatio)) {
            entries = await store.load();
            // A summary may remove a load_tools result. Rebind the same authorized catalog.
            runtime.entries = entries;
            toolSnapshot = snapshot(tools);
            messages = project(entries, loopId, maxToolResultChars);
            estimatedTokens = estimate();
            justCompacted = true;
          }
        }
        if (meter) {
          messages = withMeter(messages, meter, {
            estimatedTokens, window, turns: providerTurn,
            remaining: Number.isFinite(maxTurns) ? maxTurns - providerTurn : undefined,
            elapsedMs: Date.now() - timing.loopStartedAt, usage: log.snapshotAggregate().usage,
          });
        }

        signal.throwIfAborted();
        const turnCtx = { turnId: createTurnId(attemptId, eventTurnIndex), turnIndex: eventTurnIndex };
        eventTurnIndex++;
        yield { type: "turn_start", agentId, loopId, ...turnCtx };

        const turn = yield* readProviderTurn(log, turnCtx, store, provider, {
          systemPrompt, messages, tools: toolSnapshot.providerTools, temperature, maxOutputTokens,
          reasoningEffort, extraBody, signal, ...(toolArgsPreview !== undefined ? { toolArgsPreview } : {}),
        }, options.hooks);
        if (turn.kind === "overflow") {
          const { overflowRatio } = turn;
          if (compaction && !compactionRetried) {
            const ratio = overflowRatio === undefined ? fillRatio : Math.max(overflowRatio, fillRatio ?? 0);
            const applied = yield* tryCompact(entries, "overflow", estimatedTokens, ratio);
            signal.throwIfAborted();
            if (applied === true) {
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
        const cutOff = stopReason === "max_tokens" && toolCalls.length > 0;
        const unusable = malformedIssues.length > 0 || cutOff;
        consecutiveMalformedTurns = unusable ? consecutiveMalformedTurns + 1 : 0;
        let failed = false;
        try {
          await store.append(assistantMessage);
          for (const { call, result } of malformedCalls) {
            await store.append({ role: "tool_result", callId: call.id, name: call.name, result, reason: "malformed_tool_call", isError: true });
          }

          if (stopReason === "error") {
            const issue: NessiIssue = {
              kind: "provider_error",
              message: `${provider.name} stopped the response early (finish reason "error").`,
              retryable: false,
            };
            recordIssue(issue, turnIssues);
            yield issueEvent(issue, turnCtx);
            failed = true;
          } else {
            const terminal = yield* runCalls(callGroups, toolSnapshot, turnCtx, aggregateToolCalls, turnIssues, undefined, cutOff);
            done = terminal || (toolCalls.length === 0 && !unusable);
            if (!done && consecutiveMalformedTurns > MALFORMED_RECOVERY_ATTEMPTS) {
              const issue = malformedRecoveryExhausted();
              recordIssue(issue, turnIssues);
              yield issueEvent(issue, turnCtx);
              failed = true;
            }
          }
        } finally {
          actions.clear();
          yield { type: "turn_end", agentId, loopId, ...turnCtx, message: assistantMessage };
        }
        if (failed) {
          yield loopEndEvent(signal.aborted ? "aborted" : "error");
          return;
        }
        providerTurn++;
        compactionRetried = false;
      }

    } catch (error) {
      if (error instanceof RequestBlockedError) {
        yield { ...loopEndEvent("blocked"), meta: error.meta };
        return;
      }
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
        const stopReason = event.reason === "blocked" ? "blocked" : event.reason === "aborted" ? "interrupted" : "error";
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
          actions.start();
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
