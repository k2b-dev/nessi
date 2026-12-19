# Tools and Errors

`@k2b/nessi/ai` normalizes tool-call data, but it does not execute tools. The application owns the tool registry, validation, execution, and follow-up call.

Use `@k2b/nessi` if the user wants a ready-made agent loop with tool execution, approvals, store handling, and compaction.

For the root `nessi()` agent loop, keep using streaming events for live UI and
debug output:

- `loopId` is present on every outbound event from one logical loop.
- `turn_end` reports each internal provider turn.
- `block_end` with `block.type === "tool_call"` reports a completed call block. Wait for successful stream termination and validate it before execution.
- `tool_execution_start` / `tool_execution_end` report Nessi's tool execution attempts.
- `tool_action_request` asks the app for approval, client-side tool output, or a custom approval inside a server tool. `needsApproval` is for server tools only; client tools run in the app, which asks for confirmation itself, and `defineTool().client()` rejects `needsApproval: true`.
- `issue` reports provider errors, timeouts, malformed/cancelled tool streams, and tool execution failures.
- `loop_end.aggregate` covers the current invocation. Keep prior runs separately across resumes.

Use `loop_end.aggregate` when the app needs one user-visible response group,
aggregate usage, loop timing, loop-level tool counts, persisted tool execution
errors, or malformed/cancelled tool-stream metadata:

```ts
const loop = nessi({
  loopId: responseGroupId,
  provider,
  systemPrompt,
  input,
  store,
  tools,
});

for await (const event of loop) {
  if (event.type === "loop_end") {
    const { aggregate } = event;
    saveResponseGroup({
      loopId: event.loopId,
      reason: event.reason,
      usage: aggregate.usage,
      timing: aggregate.timing,
      turns: aggregate.turns,
      issueCount: aggregate.issueCount,
      issues: aggregate.issues,
      toolCallCount: aggregate.toolCallCount,
      toolErrorCount: aggregate.toolErrorCount,
      toolIssueCount: aggregate.toolIssueCount,
      toolMalformedCount: aggregate.toolMalformedCount,
      toolCancelledCount: aggregate.toolCancelledCount,
      toolIssues: aggregate.toolIssues,
    });
  }
}
```

## Define tool specs

Tool specs are provider-facing JSON schemas:

```ts
const tools = [
  {
    name: "search_docs",
    description: "Search internal docs for a query.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];
```

## One-shot tool-call flow

```ts
import type { Message } from "@k2b/nessi/ai";

const messages: Message[] = [
  {
    role: "user" as const,
    content: [{ type: "text" as const, text: "Find the docs for streaming." }],
  },
];

const first = await complete(provider, { messages, tools });
if (first.finishReason !== "tool_use") throw new Error("Expected a complete tool response");

const toolCalls = first.message.content.filter((block) => block.type === "tool_call");

if (toolCalls.length > 0) {
  messages.push(first.message);
}

for (const call of toolCalls) {
  if (call.name !== "search_docs" || typeof call.args.query !== "string") {
    throw new Error("Invalid search call");
  }
  const result = await searchDocs({ query: call.args.query });
  messages.push({
    role: "tool_result" as const,
    callId: call.id,
    name: call.name,
    result,
  });
}

const final = await complete(provider, { messages, tools });
```

If there can be multiple tool calls, append the assistant message once, then append all matching tool results.

## Streaming tool-call flow

During provider-only streaming, collect final `tool_call` content blocks from
`block_end`. If an `issue` appears with `kind` set to `malformed_tool_call` or
`cancelled_tool_call`, the pending provider start never became executable.

```ts
const toolCalls = [];
const toolIssues = [];

for await (const event of provider.stream({ messages, tools })) {
  if (event.type === "block_end" && event.block.type === "tool_call") {
    toolCalls.push(event.block);
  }
  if (
    event.type === "issue"
    && (event.issue.kind === "malformed_tool_call" || event.issue.kind === "cancelled_tool_call")
  ) {
    toolIssues.push(event.issue);
  }
}
```

For root `nessi()` loops, wait for `tool_action_request` before asking the app
to approve an action or execute a client-side tool:

```ts
for await (const event of loop) {
  if (event.type === "tool_action_request" && event.kind === "client_tool") {
    const result = await runClientTool(event.name, event.args);
    loop.push({ type: "tool_result", callId: event.callId, result });
  }
}
```

Top-level client tools validate pushed results against their `outputSchema`.
Nested `ctx.requestClientTool()` calls also validate args and output when the
requested client tool name is registered in `tools`.

Root `nessi()` loops recover from `malformed_tool_call` by storing the malformed
call as a `tool_call` (ID `malformed_…`, empty args) with an error result
(`reason: "malformed_tool_call"`) and giving the model another turn. The result
asks for valid JSON and smaller arguments; valid calls from the same turn still
execute. The malformed call never executes, not even on resume.

Every error result nessi writes carries a fixed `reason`: `malformed_tool_call`,
`unknown_tool`, `input_validation_failed`, `output_validation_failed`,
`execution_failed`, `approval_denied`, `timeout`, `not_run` or `not_returned`.
Match on `reason`, never on the result text.

A response cut off at the output limit (`stopReason: "max_tokens"`) runs none of
its calls: each gets an error result with `reason: "not_run"`, and the model
retries as for malformed calls.

Recovery permits two retries after consecutive turns with malformed or cut-off
calls, within `maxTurns`. Another turn resets the recovery limit. If both
retries fail, the loop reports an issue and ends with `"error"`. Cancelled calls
and provider-stopped responses do not trigger recovery. Provider-only `/ai`
streams report issues without managing retries or executing tools.

## Recovery and approvals

For live approvals, send `loop.push({ type: "approval_response", turnId: event.turnId, callId: event.callId, approved })`
for the open request. After a timeout, a later request with the same call ID
requires its own turn ID. For a verified saved answer, omit the old turn ID.
Resume without `input` and pass saved answers with `loop.push()` before
iterating. Bind decisions to the persisted request and its exact action ID.
A call ID can repeat in a later response. Keep one writer per session.

- Store the complete message and preserve recovery metadata. With only
  `load` and `append`, the first unresolved group may have run. Unsafe
  server calls in that group get `not_returned` even with a saved approval.
- To resume a waiting unsafe call, persist its `started: false` flag and
  implement `markToolStarted(callId)`. Atomically set it to true on the
  current assistant response before execution. Reject missing or previously
  started calls. Use a transaction or the application's existing write lease.
- Use `replay: "safe"` only when repetition is harmless or the application
  enforces idempotency. Both the stored and current policies must allow it.
  Older records use the current policy when replay metadata is missing.
- A failed result write ends the loop. Reconcile the uncertain effect before
  retrying. A successful `terminal: true` tool skips all later calls.
- `timeoutMs` includes approval, execution, nested waits and projection.
  `maxTurns` resets when steering starts a new prompt.

## Parallel tool calls

`defineTool({ ..., concurrency: "parallel" })` lets neighbouring calls of one
response run together; the default is `"serial"`. Approval tools and client
tools always run alone. `maxParallelToolCalls` (default 4) bounds a group.
Results are stored in call order, each `tool_execution_end` follows its stored
result, every call keeps its `timeoutMs`, an abort cancels all running calls,
and nested approval or client-tool requests reach the app one at a time. Mark
only independent tools, typically reads, and add `replay: "safe"` when a
resumed loop may run them again.

## Dynamic root-loop tools

Use a resolver when the active root-loop tools depend on application state:

```ts
const loop = nessi({
  provider,
  systemPrompt,
  input,
  store,
  tools: () => permissions.allowedToolsFor(userId),
});
```

The resolver may be synchronous or asynchronous. Nessi evaluates it once per
provider turn, rejects duplicate names, and uses one copied snapshot for both
provider schemas and all execution from that response. If a tool enables or
removes another tool, the change appears on the next provider turn. Pending
calls restored from history resolve an additional current snapshot before
execution.

Resolvers should read application state without mutating it. The application
continues to own persistence, discovery, authorization, and cleanup. A resolver
failure becomes a `runtime_error` and ends the loop without calling the
provider.

Server tools can correlate their work with the provider call:

```ts
const audit = defineTool({
  name: "audit",
  description: "Write an audit entry",
  inputSchema: z.object({ action: z.string() }),
}).server(async ({ action }, ctx) => {
  await writeAudit({ action, toolCallId: ctx.callId });
  return { recorded: true };
});
```

## Historical tool results

Use `toHistoricalResult` for tools whose raw output is useful during execution
but unnecessarily large in future loops:

```ts
const inspectFileTool = defineTool({
  name: "inspect_file",
  description: "Inspect a source file.",
  inputSchema: z.object({ path: z.string() }),
  outputSchema: z.object({ content: z.string(), language: z.string() }),
  toHistoricalResult: ({ input, output, callId }) => ({
    path: input.path,
    language: output.language,
    excerpt: output.content.slice(0, 800),
    callId,
  }),
}).server(inspectFile);
```

Nessi computes this value once after output validation and stores it alongside
the full result. The originating `loopId` always sends the full result to the
provider, including a resumed loop. A later loop ID sends the historical value
without changing the stored message, emitted events, or loop aggregate.

Return `undefined` to omit the historical value for a particular result. The
callback shares the rest of the tool's `timeoutMs`; Nessi stops waiting for it
when the loop is aborted, but the callback itself is not cancelled. If it throws or runs out of time, Nessi emits
`tool_historical_result_error`, persists the full successful output, and
continues without running the tool again. Tools without the callback and legacy stored
messages are unchanged. If configured, `context.maxToolResultChars` truncates the
selected full or historical value afterward.

## Error handling

Stream problems are normalized `issue` events:

```ts
for await (const event of provider.stream({ messages })) {
  if (event.type === "issue") {
    if (event.issue.kind === "provider_error" && event.issue.contextOverflow) {
      // Summarize, truncate, or ask the user to reduce input.
    }
    if ("retryable" in event.issue && event.issue.retryable) {
      // Apply bounded retry with backoff in application code.
    }
    throw new Error(event.issue.message);
  }
}
```

A stream record that is not a JSON object, or an error record inside the
stream (`{ error: … }`, Mistral's `{ object: "error" }`, a proxy's
`{ type: "error" }`), ends the stream with a `provider_error` issue, even when a
normal end follows. A stream request answered with an HTTP 200 JSON body is
read as an error envelope. An OpenAI `refusal` arrives as text and ends the response
with stop reason `error`, like a content filter.

Malformed tool streams are not provider connection errors. Handle them separately
if the UI wants to show model/tool-call diagnostics:

```ts
if (
  event.type === "issue"
  && (event.issue.kind === "malformed_tool_call" || event.issue.kind === "cancelled_tool_call")
) {
  console.warn(event.issue.reason, event.issue.callId, event.issue.message);
}
```

`complete(provider, request)` throws a `ProviderError` on connection errors,
non-OK HTTP responses, malformed or in-band error records, and configured
provider timeouts. Caller cancellation throws the signal's reason instead.
`complete()` makes one attempt. Use the error fields to decide whether to retry.

| Field | Meaning |
| --- | --- |
| `kind` | `"provider_error"`; `"timeout"` when a provider deadline ended the request; `"invalid_request"` when nessi could not build the request (unsupported file type, a value JSON cannot represent) and sent nothing |
| `retryable` | `true` for 408, 409, 425, 429, 5xx, connection failures, invalid JSON, and timeouts; `false` for `invalid_request` |
| `status` | HTTP status of a rejected request |
| `code` | Provider error code from the body, or the runtime code of a failed connection (`ECONNREFUSED`) |
| `retryAfterMs` | Wait the provider asked for (`retry-after-ms`, then `retry-after`) |
| `contextOverflow`, `overflowRatio` | The request exceeded the context window |
| `scope` | `"provider_first_byte"` or `"provider_idle"` for timeouts |

```ts
import { setTimeout as sleep } from "node:timers/promises";
import { complete, ProviderError, type GenerateRequest, type Provider } from "@k2b/nessi/ai";

async function retryOnce(provider: Provider, request: GenerateRequest) {
  try {
    return await complete(provider, request);
  } catch (error) {
    if (!(error instanceof ProviderError && error.retryable) || error.contextOverflow) throw error;
    await sleep(error.retryAfterMs ?? 1000, undefined, { signal: request.signal });
    return complete(provider, request);
  }
}
```

For timings and status of every request, including successful ones, pass
`onTransport(report)` on the request: it runs once when the request settles,
with `startedAt`, `headersAt`, `firstByteAt`, `status`, `retryAfterMs`, and
`connectionCode`. No `fetch` patch is needed.

Streaming `provider_error` issues carry the same `status`, `code`, and
`retryAfterMs`; a request nessi could not build arrives there with
`retryable: false`. See [Provider timeouts](providers.md#provider-timeouts).

## Context overflow

Context overflow can appear as:

- `event.type === "issue"` with `issue.kind === "provider_error"` and `contextOverflow: true` in streaming
- a thrown `ProviderError` with `contextOverflow: true` from `complete()`

Recommended application behavior:

1. Keep recent user-visible messages.
2. Drop or summarize large tool results.
3. Retry once after reducing context.
4. If the app needs automatic compaction, use `@k2b/nessi`.

## Browser safety

Do not call hosted providers directly from browser code with secret API keys. Put `@k2b/nessi/ai` behind a backend route:

```ts
// server route
const provider = openAICompatible({
  name: "openrouter",
  model: "openai/gpt-4.1-mini",
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY,
});
```

The browser can receive text chunks or server-sent events from your own backend without seeing provider credentials.

## Optional built-ins

```ts
import { nessi, memoryStore, type Tool, type Provider } from "@k2b/nessi";
import { getTime, context, toolDiscovery } from "@k2b/nessi/tools";

function agent(provider: Provider, authorized: () => Promise<Tool[]>, input: string) {
  return nessi({
    provider, store: memoryStore(), input,
    tools: async () => [getTime(), context(), ...toolDiscovery(await authorized())],
    maxTurns: 8,
    context: {
      compaction: true, maxToolResultChars: 4000,
      meter: { context: true, turns: true },
    },
  });
}
```

Only register tools the application needs. `get_time` defaults to UTC.
`search_tools` accepts a string or a batch such as `{ "query": ["clock", "chart"] }`.
Send up to 10 queries together to get up to 20 distinct matches across names
and descriptions. An empty string lists the first 20 tools. `load_tools` enables tools on
subsequent turns while a successful load remains in active history. The
current authorized catalog still controls eligibility. Keep approval checks.

`context` lists completed results, reads slices, hides and restores results
and can request a summary. Use `context({ compact: false })` for read and
visibility controls alone. Hiding keeps the original accessible. Reads honor
historical projections and accept only refs in the active, authorized session.
A durable store must persist the result ref and implement `setResultHidden`.
Do not use model-visible references as access tokens.

The meter adds an ephemeral message at the end of the provider request.
Configure `context`, `turns`, `elapsed`, `usage` and `cost` individually.
Enforce limits outside the model. Never rely on model-generated approval.
