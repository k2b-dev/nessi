import type { NessiIssue, OutboundEvent, ServerTool, SessionStore, Tool, ToolCallBlock, ToolContext, ToolExecutionIssue, ToolResultMessage } from "./types.js";
import { within, type Actions } from "./actions.js";
import { toolToSpec } from "./tools.js";
import { toErrorMessage } from "./utils.js";

class ToolExecutionFailure extends Error {
  readonly issue: ToolExecutionIssue;

  constructor(issue: ToolExecutionIssue) {
    super(issue.message);
    this.name = "ToolExecutionFailure";
    this.issue = issue;
  }
}

const formatDebugJson = (value: unknown, maxLength = 2400) => {
  try {
    const text = JSON.stringify(value, null, 2) ?? String(value);
    if (text.length <= maxLength) return text;
    return `${text.slice(0, maxLength)}\n... truncated`;
  } catch {
    return String(value);
  }
}

const formatToolValidationError = (tool: Tool, args: unknown, error: { issues: unknown[] }) => {
  const issues = error.issues.length > 0
    ? error.issues
        .map((rawIssue, index) => {
          const issue = rawIssue as {
            path?: unknown;
            code?: unknown;
            message?: unknown;
            expected?: unknown;
            input?: unknown;
          };
          const path = Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join(".") : "(root)";
          const code = typeof issue.code === "string" ? issue.code : "unknown";
          const message = typeof issue.message === "string" ? issue.message : "Validation failed";
          const expected = typeof issue.expected === "string" ? `, expected ${issue.expected}` : "";
          const received = Object.prototype.hasOwnProperty.call(issue, "input")
            ? `, received ${formatDebugJson(issue.input, 200).replace(/\s+/g, " ")}`
            : "";
          return `${index + 1}. ${path}: ${message} [${code}${expected}${received}]`;
        })
        .join("\n")
    : "No detailed issues reported.";

  return [
    `Validation error for tool "${tool.def.name}"`,
    "",
    "Issues:",
    issues,
    "",
    "Received args:",
    formatDebugJson(args),
    "",
    "Expected input schema:",
    formatDebugJson(toolToSpec(tool).inputSchema),
  ].join("\n");
}

export const toolExecutionIssue = (
  reason: ToolExecutionIssue["reason"],
  message: string,
  call: { id: string; name: string },
): ToolExecutionIssue => ({
  kind: "tool_execution_error",
  reason,
  message,
  retryable: false,
  callId: call.id,
  name: call.name,
});

const toolTimeoutIssue = (call: { id: string; name: string }, timeoutMs: number): NessiIssue => ({
  kind: "timeout",
  scope: "tool",
  message: `Tool "${call.name}" timed out after ${timeoutMs}ms.`,
  retryable: false,
  callId: call.id,
  name: call.name,
});

type Fields = Pick<Extract<OutboundEvent, { type: "tool_execution_start" }>,
  "agentId" | "loopId" | "turnId" | "turnIndex" | "callId" | "name">;
type Outcome = { input: unknown; message: ToolResultMessage; issue?: NessiIssue };

function validateInput(tool: Tool, id: string, args: unknown) {
  const parsed = tool.def.inputSchema.safeParse(args);
  if (parsed.success) return parsed.data;
  throw new ToolExecutionFailure(toolExecutionIssue(
    "input_validation_failed", formatToolValidationError(tool, args, parsed.error), { id, name: tool.def.name },
  ));
}

function validateOutput(tool: Tool, id: string, value: unknown, nested = false) {
  if (!tool.def.outputSchema) return value;
  const parsed = tool.def.outputSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ToolExecutionFailure(toolExecutionIssue(
    "output_validation_failed",
    `Output validation error for ${nested ? "client " : ""}tool "${tool.def.name}": ${parsed.error.message}`,
    { id, name: tool.def.name },
  ));
}

type Question = {
  callId: string;
  name: string;
  args: unknown;
  message?: string;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};

/** A server callback can ask the consumer for help while its own promise is pending. */
async function* runServer(
  tool: ServerTool, input: unknown, tools: ReadonlyMap<string, Tool>, fields: Fields,
  actions: Actions, signal: AbortSignal,
): AsyncGenerator<OutboundEvent, unknown> {
  const queue: Question[] = [];
  let wake = Promise.withResolvers<void>();
  let approvalIndex = 0;
  let clientIndex = 0;
  const request = (callId: string, name: string, args: unknown, message?: string) => {
    signal.throwIfAborted();
    const response = Promise.withResolvers<unknown>();
    queue.push({ callId, name, args, message, resolve: response.resolve, reject: response.reject });
    wake.resolve();
    return within(response.promise, signal);
  };
  const ctx: ToolContext = {
    callId: fields.callId,
    signal,
    async requestApproval(message) {
      return (await request(`${fields.callId}-approval-${approvalIndex++}`, fields.name, input, message)) === true;
    },
    requestClientTool<T>(name: string, args: unknown) {
      return request(`${fields.callId}-client-${clientIndex++}`, name, args) as Promise<T>;
    },
  };
  // Only a rejection of the application callback becomes execution_failed. Observe it even
  // when the consumer stops waiting for a tool that ignores cancellation.
  const outcome = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return tool.execute(input, ctx);
  }).then(
    value => ({ kind: "done" as const, value }),
    (error: unknown) => ({ kind: "failed" as const, error }),
  );
  while (true) {
    const next = await within(Promise.race([outcome, wake.promise]), signal);
    if (next?.kind === "done") return next.value;
    if (next?.kind === "failed") {
      if (next.error instanceof ToolExecutionFailure) throw next.error;
      throw new ToolExecutionFailure(toolExecutionIssue("execution_failed", toErrorMessage(next.error),
        { id: fields.callId, name: fields.name }));
    }
    wake = Promise.withResolvers<void>();
    while (queue.length) {
      const question = queue.shift()!;
      const { name, callId, message } = question;
      try {
        const bridge = message === undefined ? tools.get(name) : undefined;
        if (bridge && bridge.kind !== "client") {
          throw new ToolExecutionFailure(toolExecutionIssue(
            "unknown_tool", `Client tool "${name}" is not registered as a client tool.`, { id: callId, name },
          ));
        }
        const args = bridge ? validateInput(bridge, callId, question.args) : question.args;
        const response = yield* actions.ask({
          ...fields, type: "tool_action_request", callId, name, args,
          ...(message === undefined ? { kind: "client_tool" } : { kind: "custom_approval", message }),
        }, signal);
        if (response.type === "approval_response") question.resolve(response.approved);
        else question.resolve(bridge ? validateOutput(bridge, callId, response.result, true) : response.result);
      } catch (error) {
        question.reject(error);
        signal.throwIfAborted();
      }
    }
  }
}

/** Produces one outcome. The caller owns persistence and the order of parallel writes. */
export async function* executeTool(
  call: ToolCallBlock, tools: ReadonlyMap<string, Tool>, fields: Fields, actions: Actions,
  store: SessionStore, parent: AbortSignal,
): AsyncGenerator<OutboundEvent, Outcome> {
  const tool = tools.get(call.name);
  let input: unknown = call.args;
  const base = { role: "tool_result" as const, callId: call.id, name: call.name };
  const fail = (issue: NessiIssue): Outcome => ({
    input, issue, message: {
      ...base, result: issue.message, isError: true,
      reason: issue.kind === "tool_execution_error" ? issue.reason : "timeout",
    },
  });
  if (!tool) return fail(toolExecutionIssue("unknown_tool", `Unknown tool: ${call.name}`, call));

  const timeoutMs = tool.def.timeoutMs;
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  const timer = timeoutMs && timeoutMs > 0
    ? setTimeout(() => deadline.abort(new Error("the tool deadline passed")), timeoutMs)
    : undefined;
  try {
    input = validateInput(tool, call.id, call.args);
    let output: unknown;
    if (tool.kind === "client") {
      const response = yield* actions.ask({ type: "tool_action_request", ...fields, kind: "client_tool", args: input }, signal);
      if (response.type !== "tool_result") throw new Error("Missing client tool result");
      output = response.result;
    } else {
      if (call.needsApproval || tool.def.needsApproval) {
        const response = yield* actions.ask({ type: "tool_action_request", ...fields, kind: "approval", args: input }, signal);
        if (response.type !== "approval_response" || !response.approved) {
          return fail(toolExecutionIssue("approval_denied", "User denied this action", call));
        }
      }
      signal.throwIfAborted();
      if (store.markToolStarted && (call.replay ?? tool.def.replay) !== "safe") {
        await store.markToolStarted(call.id);
        signal.throwIfAborted();
      }
      output = yield* runServer(tool, input, tools, fields, actions, signal);
    }
    const result = validateOutput(tool, call.id, output);
    const message: ToolResultMessage = { ...base, result, isError: false };
    const project = tool.def.toHistoricalResult;
    if (project) {
      try {
        signal.throwIfAborted();
        const value = await within(Promise.resolve(project({ input, output: result, callId: call.id })), signal);
        if (value !== undefined) message.historicalResult = { originLoopId: fields.loopId, value };
      } catch (error) {
        // A projection is optional. The effect already happened and the result is still valid.
        const detail = parent.aborted ? "the loop was aborted" : toErrorMessage(error);
        return { input, message, issue: {
          kind: "tool_historical_result_error", callId: call.id, name: call.name, retryable: false,
          message: `Historical result projection failed for tool "${call.name}": ${detail}`,
        } };
      }
    }
    return { input, message };
  } catch (error) {
    parent.throwIfAborted();
    if (error === deadline.signal.reason && deadline.signal.aborted) return fail(toolTimeoutIssue(call, timeoutMs || 0));
    if (error instanceof ToolExecutionFailure) return fail(error.issue);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
