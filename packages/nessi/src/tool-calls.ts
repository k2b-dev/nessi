import type { AssistantContentBlock, LoopToolCallAggregate, OutboundEvent, SessionStore, StoreEntry, Tool, ToolCallBlock, ToolResultMessage } from "./types.js";
import type { LoopEvents, TurnContext, TurnIssues } from "./loop-events.js";
import type { Actions } from "./actions.js";
import { cachedToolSpec } from "./tools.js";
import { createLoopId, isMalformedCallId, malformedCallResult, NOT_RETURNED_TOOL_RESULT } from "./utils.js";
import { executeTool, toolExecutionIssue } from "./tool-execution.js";

export type ToolSnapshot = {
  providerTools: ReturnType<typeof cachedToolSpec>[];
  toolMap: ReadonlyMap<string, Tool>;
}

export const createToolSnapshot = (value: unknown): ToolSnapshot => {
  if (!Array.isArray(value)) throw new Error("Tool resolver must return an array");

  const tools = [...value] as Tool[];
  const approvalClientTool = tools.find((tool) => tool.kind === "client" && tool.def.needsApproval);
  if (approvalClientTool) {
    throw new Error(`Tool "${approvalClientTool.def.name}": needsApproval is only supported for server tools.`);
  }
  const names = tools.map((tool) => tool.def.name);
  if (new Set(names).size !== names.length) {
    const duplicate = names.find((name, index) => names.indexOf(name) !== index);
    throw new Error(`Duplicate tool name: ${duplicate}`);
  }

  return {
    providerTools: tools.map(cachedToolSpec),
    toolMap: new Map(tools.map((tool) => [tool.def.name, tool])),
  };
}

const runsInParallel = (tool: Tool | undefined): boolean =>
  tool?.kind === "server"
  && tool.def.concurrency === "parallel"
  && !tool.def.needsApproval
  && !tool.def.terminal;

/**
 * Splits a response's calls into the groups they run in, in order: consecutive parallel calls
 * share a group, every other call runs alone. The provider turn has already checked id uniqueness.
 */
const groupToolCalls = (calls: ToolCallBlock[], toolMap: ReadonlyMap<string, Tool>): ToolCallBlock[][] => {
  const groups: ToolCallBlock[][] = [];
  let current: ToolCallBlock[] | undefined;
  for (const call of calls) {
    if (!runsInParallel(toolMap.get(call.name))) {
      groups.push([call]);
      current = undefined;
    } else if (current) {
      current.push(call);
    } else {
      current = [call];
      groups.push(current);
    }
  }
  return groups;
};

/** The stored parallel group of `call`, from the `parallel` marks nessi stored with the calls. */
const parallelGroupOf = (calls: ToolCallBlock[], call: ToolCallBlock): ToolCallBlock[] => {
  if (!call.parallel) return [call];
  let start = calls.indexOf(call);
  let end = start;
  while (start > 0 && calls[start - 1]!.parallel) start--;
  while (end < calls.length - 1 && calls[end + 1]!.parallel) end++;
  return calls.slice(start, end + 1);
};

/** What the model reads for a call after a terminal tool of the same response. */
const AFTER_TERMINAL_TOOL_RESULT = "Not run: an earlier call of this response ended the turn.";

/** What the model reads for a call of a response cut off at the output token limit. */
const CUT_OFF_TOOL_RESULT =
  "Not run: the response reached the output token limit, so its calls did not run. Send them again in a shorter response, for example with smaller arguments or fewer calls at once.";

export function planToolCalls(assistantBlocks: AssistantContentBlock[], toolSnapshot: ToolSnapshot, store: SessionStore) {
  const toolCalls = assistantBlocks.filter(block => block.type === "tool_call");
  const callGroups = groupToolCalls(toolCalls, toolSnapshot.toolMap);
  const parallelCallIds = new Set(callGroups.filter(group => group.length > 1).flat().map(call => call.id));
  const storedBlocks = assistantBlocks.map(block => {
    if (block.type !== "tool_call") return block;
    const tool = toolSnapshot.toolMap.get(block.name);
    if (!tool) return block;
    const replay = tool.def.replay ?? "unsafe";
    const stored: ToolCallBlock = {
      ...block,
      ...(parallelCallIds.has(block.id) ? { parallel: true } : {}),
      ...(tool.def.terminal ? { terminal: true } : {}),
      ...(tool.def.needsApproval ? { needsApproval: true } : {}),
      ...(tool.kind === "server" ? { replay } : {}),
      ...(tool.kind === "server" && replay === "unsafe" && store.markToolStarted ? { started: false } : {}),
    };
    return stored;
  });
  return { callGroups, storedBlocks };
}

type UpdateAggregateToolCall = (callId: string, patch: Partial<LoopToolCallAggregate>) => void;

export function createToolRunner(
  log: LoopEvents, store: SessionStore, signal: AbortSignal, actions: Actions,
  resolveToolSnapshot: () => Promise<ToolSnapshot>, maxParallelToolCalls: number,
) {
  const { agentId, loopId, timing, recordIssue, recordAssistantTurn, issueEvent } = log;

  const appendResult = (message: ToolResultMessage) =>
    store.append(message, message.isError ? undefined : { ref: createLoopId() });

  async function* executeToolCall(
    call: ToolCallBlock, snapshot: ToolSnapshot, turnCtx: TurnContext, update: UpdateAggregateToolCall,
    issues: TurnIssues, runSignal = signal, write = appendResult,
  ): AsyncGenerator<OutboundEvent> {
    const fields = { agentId, loopId, ...turnCtx, callId: call.id, name: call.name };
    runSignal.throwIfAborted();
    yield { type: "tool_execution_start", ...fields, args: call.args };
    runSignal.throwIfAborted();
    const started = Date.now();
    const waited = timing.actionWaitMs;
    let outcome;
    try {
      outcome = yield* executeTool(call, snapshot.toolMap, fields, actions, store, runSignal);
      // A rejected append is a loop failure. Never retry the write as a tool error.
      await write(outcome.message);
      const { result, isError } = outcome.message;
      update(call.id, { args: outcome.input, result, ...(isError ? { isError } : {}) });
      if (outcome.issue) {
        recordIssue(outcome.issue, issues);
        yield issueEvent(outcome.issue, turnCtx);
      }
    } finally {
      if (runSignal === signal && snapshot.toolMap.get(call.name)?.kind === "server") {
        timing.toolExecutionMs += Math.max(0, Date.now() - started - (timing.actionWaitMs - waited));
      }
    }
    const { result, isError } = outcome.message;
    yield { type: "tool_execution_end", ...fields, result, ...(isError ? { isError } : {}) };
  }

  /**
   * Runs a group of parallel calls, at most `maxParallelToolCalls` at a time, and passes on their
   * events as they come. A call stores its result only after every earlier call of the group has
   * finished, so the history keeps the call order and each end event still follows its stored
   * result. After a call fails (for example on abort), no further call starts; the running ones
   * finish, and the first failure is rethrown.
   */
  async function* executeParallelToolCalls(
    calls: ToolCallBlock[],
    toolSnapshot: ToolSnapshot,
    turnCtx: TurnContext,
    updateAggregateToolCall: UpdateAggregateToolCall,
    turnIssues: TurnIssues,
  ): AsyncGenerator<OutboundEvent> {
    type Step = { index: number } & ({ ok: true; result: IteratorResult<OutboundEvent> } | { ok: false; error: unknown });
    const finished = calls.map(() => Promise.withResolvers<void>());
    // Ends the group's calls after one failed; the loop's abort ends them as well.
    const stop = new AbortController();
    const groupSignal = AbortSignal.any([signal, stop.signal]);
    const write = (index: number) => async (message: ToolResultMessage) => {
      if (index > 0) await finished[index - 1]!.promise;
      // After the group ended early, a late call does not change the history any more.
      groupSignal.throwIfAborted();
      await appendResult(message);
    };
    const running = new Map<number, { events: AsyncGenerator<OutboundEvent>; step: Promise<Step> }>();
    const advance = (index: number, events: AsyncGenerator<OutboundEvent>): Promise<Step> =>
      events.next().then((result) => ({ index, ok: true, result }), (error: unknown) => ({ index, ok: false, error }));
    let nextIndex = 0;
    let failure: { error: unknown } | undefined;
    const startCalls = () => {
      while (!groupSignal.aborted && !failure && running.size < maxParallelToolCalls && nextIndex < calls.length) {
        const index = nextIndex++;
        const events = executeToolCall(calls[index]!, toolSnapshot, turnCtx, updateAggregateToolCall, turnIssues, groupSignal, write(index));
        running.set(index, { events, step: advance(index, events) });
      }
    };
    const startedAt = Date.now();
    const actionWaitMsAtStart = timing.actionWaitMs;

    try {
      startCalls();
      while (running.size > 0) {
        const step = await Promise.race([...running.values()].map((entry) => entry.step));
        const entry = running.get(step.index)!;
        if (!step.ok || step.result.done) {
          running.delete(step.index);
          finished[step.index]!.resolve();
          if (!step.ok && !failure) {
            failure = { error: step.error };
            stop.abort();
          }
          startCalls();
          continue;
        }
        yield step.result.value;
        entry.step = advance(step.index, entry.events);
      }
    } finally {
      // A consumer that stops early aborts the loop; the running calls then end on their own.
      stop.abort();
      for (const { events, step } of running.values()) void step.then(() => events.return(undefined)).catch(() => {});
      for (const call of finished) call.resolve();

      timing.toolExecutionMs += Math.max(0, (Date.now() - startedAt) - (timing.actionWaitMs - actionWaitMsAtStart));
    }
    if (failure) throw failure.error;
  }

  /** One execution policy for live and recovered turns. Only persisted results close calls. */
  async function* runCalls(
    calls: ToolCallBlock[][],
    snapshot: ToolSnapshot,
    turnCtx: TurnContext,
    aggregate: LoopToolCallAggregate[],
    issues: TurnIssues,
    recovery?: { uncertain: Set<string>; terminal: boolean },
    cutOff = false,
  ): AsyncGenerator<OutboundEvent, boolean> {
    const byId = new Map(aggregate.map(call => [call.callId, call]));
    const update: UpdateAggregateToolCall = (id, patch) => {
      const call = byId.get(id);
      if (call) Object.assign(call, patch);
    };
    let terminal = recovery?.terminal ?? false;
    for (const group of calls) {
      signal.throwIfAborted();
      if (group.length > 1 && !terminal && !cutOff) {
        yield* executeParallelToolCalls(group, snapshot, turnCtx, update, issues);
        continue;
      }
      for (const call of group) {
        signal.throwIfAborted();
        const tool = snapshot.toolMap.get(call.name);
        const uncertain = recovery?.uncertain.has(call.id);
        if (cutOff || terminal || uncertain) {
          const reason = cutOff || terminal ? "not_run" : "not_returned";
          const text = cutOff ? CUT_OFF_TOOL_RESULT : terminal ? AFTER_TERMINAL_TOOL_RESULT : NOT_RETURNED_TOOL_RESULT;
          const issue = toolExecutionIssue(reason, text, call);
          await store.append({ role: "tool_result", callId: call.id, name: call.name, result: text, isError: true, reason });
          update(call.id, { result: text, isError: true });
          recordIssue(issue, issues);
          yield issueEvent(issue, turnCtx);
          if (reason === "not_returned" && (call.terminal || tool?.def.terminal)) terminal = true;
          continue;
        }
        yield* executeToolCall(call, snapshot, turnCtx, update, issues);
        terminal = Boolean((call.terminal || tool?.def.terminal) && !byId.get(call.id)?.isError);
      }
    }
    return terminal;
  }

  async function* resumePendingToolCalls(
    entries: StoreEntry[], turnCtx: TurnContext,
  ): AsyncGenerator<OutboundEvent, boolean> {
    const index = entries.findLastIndex(entry => entry.message.role !== "tool_result");
    const entry = entries[index];
    if (!entry || entry.kind === "summary" || entry.message.role !== "assistant") return false;
    const message = entry.message;
    const { stopReason } = message;
    if (stopReason === "error" || stopReason === "interrupted" || stopReason === "aborted") return false;
    const calls = message.content.filter(block => block.type === "tool_call");
    if (new Set(calls.map(call => call.id)).size !== calls.length) {
      throw new Error("Duplicate tool call id in stored response.");
    }
    const resolved = new Map<string, ToolResultMessage>();
    for (const { message } of entries.slice(index + 1)) {
      if (message.role === "tool_result") resolved.set(message.callId, message);
    }
    const terminal = calls.some(call => {
      const result = resolved.get(call.id);
      return call.terminal && result && (!result.isError || result.reason === "not_returned");
    });
    const pending: ToolCallBlock[] = [];
    for (const call of calls) {
      if (resolved.has(call.id)) continue;
      if (isMalformedCallId(call.id)) {
        await store.append({ role: "tool_result", callId: call.id, name: call.name, result: malformedCallResult(), isError: true, reason: "malformed_tool_call" });
      } else pending.push(call);
    }
    if (!pending.length) return terminal;
    const snapshot = await resolveToolSnapshot();
    // With only append/load the first missing group may have run. Newer stores can prove
    // individual starts. An unsafe policy at either end rules out replay.
    const uncertain = new Set<string>();
    const firstGroup = new Set(parallelGroupOf(calls, pending[0]!));
    for (const call of pending) {
      const tool = snapshot.toolMap.get(call.name);
      if (tool?.kind !== "server") continue;
      if (call.started === false && store.markToolStarted) continue;
      if (call.started !== true && !firstGroup.has(call)) continue;
      if (tool.def.replay === "safe" && call.replay !== "unsafe") continue;
      uncertain.add(call.id);
    }

    // Only the work of this invocation contributes to usage and timing.
    const aggregate = pending.map(call => ({ callId: call.id, name: call.name, args: call.args }));
    const issues: TurnIssues = { issues: [], toolIssues: [] };
    recordAssistantTurn(message, undefined, aggregate, issues.issues, issues.toolIssues, true);
    yield { type: "turn_start", agentId, loopId, ...turnCtx, resumed: true };
    try {
      return yield* runCalls(pending.map(call => [call]), snapshot, turnCtx, aggregate, issues, { uncertain, terminal }, stopReason === "max_tokens");
    } finally {
      yield { type: "turn_end", agentId, loopId, ...turnCtx, message };
    }
  }

  return { runCalls, resumePendingToolCalls };
}
