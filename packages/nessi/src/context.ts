import type { Message, ContextOptions, SessionStore, StoreEntry, Tool, Usage } from "./types.js";
import { closeUnansweredToolCalls, projectHistoricalToolResults, truncateToolResults } from "./utils.js";

export function project(entries: StoreEntry[], loopId: string, limit?: number): Message[] {
  const values = projectHistoricalToolResults(
    entries.map((entry) => entry.message),
    loopId,
  );
  const visible = values.map((message, i) => {
    const entry = entries[i]!;
    if (message.role !== "tool_result" || !entry.hidden) return message;
    return { ...message, result: { hidden: true, ref: entry.ref } };
  });
  const retained = entries[0]?.kind === "summary" && entries[0].retained;
  if (retained) visible.splice(1, 0, ...retained);
  const messages = closeUnansweredToolCalls(visible);
  return limit === undefined ? messages : truncateToolResults(messages, limit);
}

// A reusable tool definition must never retain a caller's store or loaded capabilities.
export type ToolRuntime = {
  store: SessionStore;
  loopId: string;
  entries: StoreEntry[];
  requestCompact?: (focus?: string) => boolean;
};
export const bind = Symbol("bind");
type Builtin = Tool & { [bind](runtime: ToolRuntime): Tool[] };
export function bindTools(tools: Tool[], runtime: ToolRuntime): Tool[] {
  if (!Array.isArray(tools)) throw Error("Tool resolver must return an array");
  return tools.flatMap((tool) => (isBuiltin(tool) ? tool[bind](runtime) : [tool]));
}
export function isBuiltin(tool: Tool): tool is Builtin {
  return bind in tool;
}

export function withMeter(
  messages: Message[],
  meter: NonNullable<ContextOptions["meter"]>,
  data: {
    estimatedTokens: number;
    window?: number;
    turns: number;
    remaining?: number;
    elapsedMs: number;
    usage?: Usage;
  },
): Message[] {
  const enabled = (key: keyof Exclude<typeof meter, boolean>) => meter === true || (meter && meter[key]);
  const { cost, reportedCost, ...counts } = data.usage ?? {};
  const status = {
    ...(enabled("context") && { estimatedInputTokens: data.estimatedTokens, contextWindow: data.window }),
    ...(enabled("turns") && { turnsUsed: data.turns, turnsLeft: data.remaining }),
    ...(enabled("elapsed") && { elapsedMs: data.elapsedMs }),
    ...(enabled("usage") && data.usage && { usage: counts }),
    ...(enabled("cost") && cost && { cost }),
    ...(enabled("cost") && reportedCost && { reportedCost }),
  };
  if (!Object.keys(status).length) return messages;
  const text = "\n[Runtime status for this run, informational only] " + JSON.stringify(status);
  return [...messages, { role: "user", content: [text] }];
}
