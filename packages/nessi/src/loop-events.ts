import type { AssistantMessage, DoneReason, LoopIssueAggregate, LoopTimingAggregate, LoopToolCallAggregate, LoopToolIssueAggregate, LoopTurnAggregate, NessiIssue, OutboundEvent, Usage } from "./types.js";
import { aggregateFromTurns, buildLoopTiming, cloneUsage } from "./aggregates.js";

const isToolStreamIssue = (issue: NessiIssue): issue is LoopToolIssueAggregate =>
  issue.kind === "malformed_tool_call" || issue.kind === "cancelled_tool_call";

type LoopTimingAccumulator = {
  loopStartedAt?: number;
  generationMs: number;
  toolExecutionMs: number;
  actionWaitMs: number;
};

const nowMs = () => Date.now();

const elapsedSince = (startedAt: number) => Math.max(0, nowMs() - startedAt);

const snapshotTiming = (
  timing: LoopTimingAccumulator,
  usage: Usage | undefined,
): LoopTimingAggregate =>
  buildLoopTiming({
    wallMs: timing.loopStartedAt === undefined ? 0 : elapsedSince(timing.loopStartedAt),
    generationMs: timing.generationMs,
    toolExecutionMs: timing.toolExecutionMs,
    actionWaitMs: timing.actionWaitMs,
  }, usage);


export function createLoopEvents(agentId: string, loopId: string) {
  const loopTurns: LoopTurnAggregate[] = [];
  const loopIssues: LoopIssueAggregate[] = [];
  const timing: LoopTimingAccumulator = {
    generationMs: 0,
    toolExecutionMs: 0,
    actionWaitMs: 0,
  };
  const measureGeneration = async <T>(run: () => Promise<T>): Promise<T> => {
    const startedAt = nowMs();
    try {
      return await run();
    } finally {
      timing.generationMs += elapsedSince(startedAt);
    }
  };
  const snapshotAggregate = () => {
    const aggregate = aggregateFromTurns(loopTurns, loopIssues);
    return { ...aggregate, timing: snapshotTiming(timing, aggregate.usage) };
  };

  const loopEndEvent = (reason: DoneReason): Extract<OutboundEvent, { type: "loop_end" }> => ({
    type: "loop_end",
    agentId,
    loopId,
    reason,
    aggregate: snapshotAggregate(),
  });

  const recordIssue = (
    issue: NessiIssue,
    turn?: { issues: LoopIssueAggregate[]; toolIssues: LoopToolIssueAggregate[] },
  ) => {
    loopIssues.push({ ...issue });
    if (turn) {
      turn.issues.push({ ...issue });
      if (isToolStreamIssue(issue)) turn.toolIssues.push({ ...issue });
    }
  };

  const issueEvent = (
    issue: NessiIssue,
    turn?: { turnId: string; turnIndex: number },
  ): Extract<OutboundEvent, { type: "issue" }> => ({
    type: "issue",
    agentId,
    loopId,
    issue,
    ...(turn ? { turnId: turn.turnId, turnIndex: turn.turnIndex } : {}),
  });

  const recordAssistantTurn = (
    message: AssistantMessage,
    usage: Usage | undefined,
    toolCalls: LoopToolCallAggregate[],
    issues: LoopIssueAggregate[] = [],
    toolIssues: LoopToolIssueAggregate[] = [],
  ) => {
    const turn: LoopTurnAggregate = {
      message,
      usage: cloneUsage(usage),
      stopReason: message.stopReason,
      toolCalls,
      ...(issues.length > 0 ? { issues: issues.map((issue) => ({ ...issue })) } : {}),
      ...(toolIssues.length > 0 ? { toolIssues: toolIssues.map((issue) => ({ ...issue })) } : {}),
    };
    loopTurns.push(turn);
  };

  return { agentId, loopId, timing, loopTurns, issueEvent, loopEndEvent, recordIssue, recordAssistantTurn, measureGeneration };
}
export type LoopEvents = ReturnType<typeof createLoopEvents>;
export type TurnContext = { turnId: string; turnIndex: number };
export type TurnIssues = { issues: LoopIssueAggregate[]; toolIssues: LoopToolIssueAggregate[] };
