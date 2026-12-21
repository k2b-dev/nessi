# @k2b/nessi

Minimal agent loop and provider adapters for TypeScript.
See [Upgrading from 4.x](#upgrading-from-4x) for pricing and hooks,
[Upgrading from 3.0](#upgrading-from-30) for the Nessi 4 context API
and [Upgrading from 2.x](#upgrading-from-2x) for earlier changes.
Try the [Playground](https://nessi.k2b.dev/).

Use the package root for the managed `nessi()` loop with tools, storage, and loop metadata. Use `@k2b/nessi/ai` when an app only needs provider calls through one normalized message and stream API.

## Chat gateways

Use `openAICompatible({ name, baseURL, model, apiKey, compat })` from
`@k2b/nessi/ai`. Nessi appends `/chat/completions` to the base URL. Set the
gateway and model explicitly. These examples assume a model that supports
JSON Schema output. The tests exercise request bodies and response streams
locally. Check the selected model's capabilities before enabling reasoning.

```ts
import { openAICompatible } from "@k2b/nessi/ai";

const router = openAICompatible({
  name: "openrouter",
  model: process.env.OPENROUTER_MODEL!,
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: "https://openrouter.ai/api/v1",
  compat: {
    maxTokensField: "max_tokens",
    structuredOutput: "response_format",
    thinkingFormat: "reasoning_details",
    reasoningFormat: "openrouter",
  },
});

const hetzner = openAICompatible({
  name: "hetzner",
  model: process.env.HETZNER_MODEL!,
  apiKey: process.env.HETZNER_API_KEY,
  baseURL: "https://inference.hetzner.com/v1",
  compat: { maxTokensField: "max_tokens", structuredOutput: "response_format" },
});
```

For Cortecs, use `https://api.cortecs.ai/v1` and the model ID from its
catalog. The default chat settings work with `qwen4-35b-a3b`. Set
`compat: { structuredOutput: "response_format" }` for models that support
JSON Schema. For Clef Flash, see [decision models](#decision-models).
Keep credentials on the server.

### Model discovery

To populate a model picker before the user selects a model, call `listModels`
with the gateway connection. An existing adapter can reuse its credentials.

```ts
import { listModels } from "@k2b/nessi/ai";

const models = await listModels({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY,
});
const available = await router.listModels({ timeoutMs: 5_000 });
```

All built-in adapters request the gateway's full OpenAI-compatible `/models`
catalog. This also works with Gemini's OpenAI-compatible base URL. A gateway
may expose models that cannot serve the selected task. Each entry has an `id`.
Nessi includes `label`, `kind`, `contextWindow` and `outputTokenLimit` when
the provider reports them. Custom providers can omit `listModels`.
Entries without usable IDs are skipped. A nonempty page without a single
valid entry raises a provider error.

For Anthropic, pass `format: "anthropic"` and a base URL ending in `/v1`.
Nessi follows the pages automatically. For Ollama, pass `format: "ollama"`
and the server root to read `/api/tags`. Both formats support custom `headers`.
The default timeout covers all pages and expires after 10 seconds.
Check `ProviderError.status` for HTTP failures such as 401 or 403 and
`ProviderError.kind` for a timeout. Aborting via `signal` throws its reason.

## Quick start

```bash
bun add @k2b/nessi
```

```ts
import { nessi, defineTool, memoryStore } from "@k2b/nessi";
import { complete, openAICompatible } from "@k2b/nessi/ai";
import { z } from "zod";

const weather = defineTool({
  name: "weather",
  description: "Return a fake weather response",
  inputSchema: z.object({ city: z.string() }),
}).server(async ({ city }) => {
  return { city, forecast: "sunny" };
});

const loop = nessi({
  loopId: crypto.randomUUID(),
  provider: openAICompatible({
    name: "ollama",
    model: "llama3.1",
    baseURL: "http://localhost:11434/v1",
  }),
  systemPrompt: "You are concise.",
  input: "How is the weather in Berlin?",
  store: memoryStore(),
  tools: [weather],
  temperature: 0,
  maxOutputTokens: 512,
});

const textBlocks = new Set<string>();

for await (const event of loop) {
  if (event.type === "block_start" && event.kind === "text") {
    textBlocks.add(event.blockId);
  }
  if (event.type === "block_delta" && textBlocks.has(event.blockId)) {
    process.stdout.write(event.delta);
  }
  if (event.type === "issue") {
    console.error(event.issue.kind, event.issue.message);
  }
  if (event.type === "loop_end") {
    console.log(event.loopId);
    console.log(event.aggregate.usage);
    console.log(event.aggregate.timing);
  }
}
```

Every outbound event from one `nessi()` run carries the same `loopId`. Pass your own `loopId` to align events with a persisted request or UI response group, or let Nessi generate one when omitted.

`turn_end` reports each internal provider turn and closes every `turn_start`,
also when a turn fails or is aborted. A turn that fails or is aborted while the
model is still answering carries the partial message with `stopReason`
`"error"` or `"interrupted"`; an abort during tool execution carries the stored
message. Usage the provider already reported counts in the aggregate. Partial content is stored, except for a context
overflow, which is retried after compaction or ends the loop. When the provider
itself stops an answer (`finishReason: "error"`, e.g. a content or safety
filter), its tool calls are not executed, not even by a later resume, and the
loop ends with `"error"`. The final `loop_end` event includes `aggregate`, which groups assistant turns, executable tool calls, tool results, validation/execution errors, malformed or cancelled tool streams, summed usage, and timing for this invocation, including interrupted requests with reported usage. `aggregate.timing.totalElapsedMs` is model generation plus active tool execution; approval/client-tool waits are tracked separately as `aggregate.timing.actionWaitMs`. Helper exports such as `mergeUsage()`, `cloneLoopAggregate()`, and `mergeLoopAggregates()` are available from `@k2b/nessi`.

## Malformed tool calls

When a provider emits malformed tool arguments, `nessi()` reports a
`malformed_tool_call` issue and gives the model another turn to retry with
smaller, valid JSON arguments. The stored response gets the malformed call as a
`tool_call` with an ID that starts with `malformed_` and empty arguments, and the
call gets an error result with `reason: "malformed_tool_call"` that explains
what went wrong. The malformed call is never executed, not even by a resume.
Valid calls from the same response still run.

Every error result nessi writes itself carries a fixed `reason`, so code can
tell them apart without comparing text: `malformed_tool_call`, `unknown_tool`,
`input_validation_failed`, `output_validation_failed`, `execution_failed`,
`approval_denied`, `timeout`, and, for calls without a stored result,
`not_run` or `not_returned`.

For invalid input, the model gets a short list of failing paths, received types
and the expected field schemas when they fit. The `issue` event keeps the full
Zod error for diagnostics. The tool result omits the original arguments.

A call can stay without a result, for example after an abort or a crash. The
store keeps it that way, and every provider request answers it with an error
result: `not_run` when its response ended before calls could run (`stopReason`
`"error"`, `"interrupted"` or `"max_tokens"`), otherwise `not_returned`, which
tells the model the call may have run. A result stored after a later message,
such as one a client pushed late, moves up to its call in the request.

A response cut off at the output token limit (`stopReason: "max_tokens"`) may
lack calls or text it meant to send, so none of its calls runs. Each gets an
error result with `reason: "not_run"` that asks for a shorter response, and the
model gets another turn, as for malformed calls.

## Recovery and approvals

Omit `input` to continue the last assistant response. Keep one writer per
session and persist the complete message, including call metadata. Nessi
processes pending calls serially. A stored result closes its call. A rejected
write stops the loop with an error even if the tool succeeded. Reload the
store to find out whether the write committed.

| Stored state | What happens on resume |
| --- | --- |
| The response was interrupted, failed or cut off | No calls run. The model sees `not_run`. |
| The tool was never started | Validate it against the current definition and request any required approval. |
| A server call may have started | Return `not_returned` unless replay was safe and is still safe. |
| A terminal tool succeeded or its effect is uncertain | Mark later calls `not_run` and finish without another model request. |
| A client result is missing | Request it again. The application must deduplicate client actions. |

`replay` defaults to `"unsafe"`. Use `"safe"` for repeatable reads or when
the application enforces idempotency. An approval authorizes an action.
It cannot prove that the action has never run. Reuse an approval only for
the same persisted request. Never derive consent from a call ID alone.

With just `load` and `append`, the first missing call and its stored parallel
group may already have started. To distinguish an unsafe call waiting for
approval from one already running, implement the optional
`store.markToolStarted(callId)` as `memoryStore()` does. Persist `started: false`
when Nessi includes it in a call. Before the effect, the method must atomically
set it to `true` on the current assistant response and reject missing or
already started calls. Resolve only after committing. Respect the session's
write lease and preserve concurrent updates to sibling calls. A crash between
that write and the actual effect still leaves an uncertain outcome. Reconcile
it with the application before repeating a non-idempotent operation.

Use `needsApproval` to ask before a server tool starts. By the time it calls
`ctx.requestApproval` or `ctx.requestClientTool`, it may have changed state.
A saved answer to either request cannot make that callback safe to replay.

For live approvals, echo both `turnId` and `callId` from the open
`tool_action_request`. Nessi ignores early or stale live approvals. After an
approval times out, a later request with the same call ID requires its own
`turnId` to distinguish the reply from a late answer.

For a waiting call, pass the saved decision to the resumed loop before reading
its events. Verify the persisted action and omit the previous attempt’s `turnId`.

```ts
const resumed = nessi({ loopId, store, provider, tools, systemPrompt });
resumed.push({ type: "approval_response", callId: decision.callId, approved: decision.approved });
for await (const event of resumed) await handleEvent(event);
```

A tool with `terminal: true` runs serially. Its first successful result ends
the response. An uncertain terminal outcome also blocks later calls. Each tool's `timeoutMs` covers the approval, execution, nested
questions and historical projection together. Cancellation is cooperative.
Use `ctx.signal` and check it before performing an external action.

Recovery allows two retries after consecutive turns with malformed or cut-off
calls, subject to `maxTurns`; a resumed loop counts the turns its history
already spent. Another turn resets this limit. If both retries fail, the loop
reports an issue and ends with `"error"`. Cancelled calls and responses stopped
by the provider do not trigger recovery.

## Parallel tool calls

A response often asks for several independent reads at once. Define such tools
with `concurrency: "parallel"`, and neighbouring calls to them run at the same
time:

```ts
const readFile = defineTool({
  name: "read_file",
  description: "Read a file",
  inputSchema: z.object({ path: z.string() }),
  concurrency: "parallel",
  replay: "safe",
}).server(async ({ path }) => fs.readFile(path, "utf8"));
```

- Tools run alone (`"serial"`) unless they are marked. Tools with
  `needsApproval` and client tools always run alone. Mark only tools that do
  not depend on each other's effects.
- Consecutive parallel calls of one response form a group; a serial call waits
  until the group before it has finished, and the next group waits for it.
- `maxParallelToolCalls` (default 4) bounds how many calls of a group run at
  once. In sampled Cloud chats, 98 % of the responses with tool calls had at
  most three.
- Results are stored in call order. A call stores its result, and sends its
  `tool_execution_end`, once every earlier call of its group has finished.
- Each call keeps its own `timeoutMs`. An abort cancels the `ctx.signal` of
  every running call.
- Nested `ctx.requestApproval()` and `ctx.requestClientTool()` requests of
  parallel calls reach the app one at a time: the next `tool_action_request`
  comes after the previous one was answered.
- `aggregate.timing.toolExecutionMs` counts a group's wall time once, without
  the time spent waiting for the app.
- The stored calls of a group carry `parallel: true`, so a resumed loop knows
  which calls may have been running, also when a tool's `concurrency` changed
  in between. Providers never see the mark.
- If a call fails in a way that ends the loop (for example a store error), the
  other calls of its group are cancelled. After an early stop, a call that
  finished but still waited for an earlier one stores nothing; a resume answers
  it as `not_returned`.

## Dynamic tools

Pass a resolver when the active tools depend on application state:

```ts
const loop = nessi({
  provider,
  systemPrompt,
  input,
  store,
  tools: async () => toolRegistry.activeFor(userId),
});
```

Nessi resolves dynamic tools before every provider turn. One copied and
validated snapshot supplies both the provider schemas and all tool execution
for that turn. Changes made during tool execution therefore become visible on
the following provider turn, while calls already emitted by the provider remain
executable from their original snapshot. Duplicate names and resolver failures
end the loop with a `runtime_error` issue.

Pending tool calls restored from history resolve one fresh snapshot before
execution because an in-memory snapshot cannot survive a restart. Keep the
resolver side-effect free; persistence, discovery, authorization, and cleanup
remain application-owned.

Server tools receive the provider tool call ID through `ctx.callId`:

```ts
const inspect = defineTool({
  name: "inspect",
  description: "Inspect an item",
  inputSchema: z.object({ id: z.string() }),
}).server(async ({ id }, ctx) => {
  return inspectItem(id, { callId: ctx.callId, signal: ctx.signal });
});
```

## Historical tool results

Verbose tool output can remain fully persisted without being sent to the model
in every later loop. A tool may derive a compact historical representation once
after its output passes validation:

```ts
const shell = defineTool({
  name: "shell",
  description: "Run a shell command.",
  inputSchema: z.object({ command: z.string() }),
  outputSchema: z.object({
    exitCode: z.number(),
    stdout: z.string(),
    changedFiles: z.array(z.string()),
  }),
  toHistoricalResult: ({ output }) => ({
    exitCode: output.exitCode,
    changedFiles: output.changedFiles,
    excerpt: output.stdout.slice(0, 500),
  }),
}).server(runShell);
```

Nessi persists the full `result` and the optional `historicalResult` together.
Provider calls in the originating loop, including resumes with the same
`loopId`, receive the full result. Calls from a different loop receive the
historical value instead. Stored messages, events, and loop aggregates remain
full and inspectable. Returning `undefined` skips the historical representation.

Derivation shares the rest of the tool's `timeoutMs`, and Nessi stops waiting
for it when the loop is aborted; the callback gets no signal and is not
cancelled. If it throws or does not finish in time, Nessi stores the full
successful result, emits a non-fatal `tool_historical_result_error` issue, and
continues the loop; the tool does not run again. Legacy messages
without `historicalResult` remain unchanged. `context.maxToolResultChars`, when set,
runs after this selection as the final context-size boundary.

## Steering

Use `loop.steer()` when the process handling new input owns the running loop:

```ts
loop.steer("Skip deployment and only prepare the migration.");
```

For loops running in another worker or process, provide a `steering` callback
that reads pending messages from application-owned persistence:

```ts
const loop = nessi({
  provider,
  systemPrompt,
  store,
  input,
  tools,
  steering: ({ loopId, signal }) => steeringQueue.takePending(loopId, { signal }),
});
```

The callback may return one message, an ordered array, or `undefined`. Nessi
checks it before provider calls and before a normal loop completion. Applied
messages are persisted as user messages and emit the same `steer_applied`
event as `loop.steer()`. The application owns persistence, claiming, and
delivery semantics; Nessi only controls when steering can affect the loop.

## Structured output

Use `nessi.structured()` when an app wants a schema-valid typed result instead
of a streamed chat response:

```ts
import { nessi } from "@k2b/nessi";
import { complete, openAICompatible } from "@k2b/nessi/ai";
import { z } from "zod";

const result = await nessi.structured({
  provider: openAICompatible({
    name: "openrouter",
    model: "openai/gpt-4.1-mini",
    baseURL: "https://openrouter.ai/api/v1",
    apiKey: process.env.OPENROUTER_API_KEY,
  }),
  input: "Extract a task card for: Ship the onboarding flow by Friday.",
  outputName: "task_card",
  output: z.object({
    title: z.string(),
    due: z.string().nullable(),
    priority: z.enum(["low", "medium", "high"]),
  }),
  temperature: 0,
});

console.log(result.output.title);
console.log(result.structuredMeta);
console.log(result.aggregate.usage);
```

For providers and schemas that are safe for native structured output, Nessi
passes a provider-specific `responseFormat`. Otherwise it falls back to schema
instructions and one repair attempt. Nullable fields and unions below the root
stay native. Strict providers fall back for `.optional()` properties and open
objects; vLLM guided decoding (`capabilities.strictStructuredOutput: false`)
accepts them. `input` can be a string, content parts, or
a full user message, including image file parts when the provider supports
images.

Failures throw `StructuredOutputError` with a `code`: `invalid_output`,
`truncated` (the response hit the output token limit), `provider_stopped` (the
provider ended it with an error, a refusal, or an interruption), `aborted`,
or `loop_failed`. Output from a response that did not end normally is never
accepted or repaired. Failures carry `details.aggregate` with the usage and
timing of attempts, including usage reported before a failure.

`nessi.structured()` makes one provider call (plus at most one repair) and
takes no tools; use the full `nessi()` loop for tool work.

## Provider-only usage

```ts
import { complete, openAICompatible } from "@k2b/nessi/ai";

const provider = openAICompatible({
  name: "openrouter",
  model: "openai/gpt-4.1-mini",
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY,
});

const result = await complete(provider, {
  systemPrompt: "Be concise.",
  messages: [
    {
      role: "user",
      content: [{ type: "text", text: "Summarize this package." }],
    },
  ],
});

console.log(result.message.content);
```

Provider streams use the same block events as the root loop:

```ts
const textBlocks = new Set<string>();

for await (const event of provider.stream({ messages })) {
  if (event.type === "block_start" && event.kind === "text") {
    textBlocks.add(event.blockId);
  }
  if (event.type === "block_delta" && textBlocks.has(event.blockId)) {
    process.stdout.write(event.delta);
  }
  if (event.type === "block_end" && event.block.type === "tool_call") {
    console.log("tool call", event.block.name, event.block.args);
  }
  if (event.type === "issue") {
    console.error(event.issue.kind, event.issue.message);
  }
}
```

To show tool arguments while the model writes them, opt in with
`provider.stream({ messages, toolArgsPreview: true })` or pass
`toolArgsPreview: true` to root `nessi()`. Both emit the display-only event:

```ts
type ToolArgsDeltaEvent = {
  type: "tool_args_delta";
  callId: string;
  name: string;
  delta: string;
};
```

`ToolArgsDeltaEvent` is exported from `@k2b/nessi/ai` and `@k2b/nessi`.
Root events also carry `agentId`, `loopId`, `turnId`, and `turnIndex`.
A call may buffer early fragments until its ID and name arrive. Fragments can contain incomplete or invalid JSON.
They never open a block, change block indices, or become stored messages or
tool-call aggregates. Coalescing leaves these fragments unchanged. A preview
may stop without a final call and be followed by a `malformed_tool_call` or
`cancelled_tool_call` issue. Never execute a preview or a call embedded in prose. A final
`tool_call` block supplies arguments. Wait for a successful response finish
and validate the arguments against the tool schema before acting. Previews are off by default, and the existing
block and issue sequence stays unchanged. `complete()` ignores previews;
`nessi.structured()` does not enable them.

### Usage and reported costs

Keep the last `usage` snapshot per request. `input` already includes
`cacheRead` and `cacheWrite`, and `output` includes `reasoning`. A missing
breakdown means the endpoint did not supply a usable count. Avoid adding
these fields to the totals a second time.

**Nessi tracks usage and estimates costs. Your application decides when to stop.**

Configure the provider once. This example prices input and output in euros per
million tokens. The gateway also returns a separate amount in cents.

```ts
import { estimateCost, openAICompatible } from "@k2b/nessi/ai";

const provider = openAICompatible({
  name: "gateway", model: process.env.MODEL!,
  baseURL: process.env.BASE_URL!, apiKey: process.env.API_KEY,
  pricing: {
    currency: "EUR", inputPerMillion: 1, outputPerMillion: 4,
    cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25,
  },
  readCost: raw => typeof raw.amount_cents === "number"
    ? { amount: raw.amount_cents / 100, currency: "EUR" }
    : undefined,
});

estimateCost(provider, { input: 10_000, cacheReadRatio: 0.8, output: 500 });
// { amount: 0.0048, currency: "EUR" }
estimateCost({ currency: "EUR", audioPerSecond: 0.001 }, { audioSeconds: 30 });
// { amount: 0.03, currency: "EUR" }
```

- `estimateCost(provider | pricing, usage)` returns a `Cost` or `undefined`.
  Give token counts for both input and output. Explicit `cacheRead` takes
  precedence over `cacheReadRatio` (0 through 1). Cache rates default to the
  input rate. Inconsistent counts or missing rates leave the estimate unknown.
- `usage.cost` applies your prices to the latest consumption.
  `usage.reportedCost` comes from your synchronous `readCost(rawUsage)`
  mapping. Each has an `amount` and a `currency`. They can use different
  units. Choose one for each ledger and keep zero as a valid price.
  A missing value, invalid amount or reader exception leaves the charge unknown.
- Chat, structured output, summaries, System One and both transcription
  adapters use the same fields. Aggregates sum each price independently.
  A sum requires coverage of every request in a single currency.
- Nessi estimates spending on a best-effort basis. With pricing or hooks
  enabled, a chat stream without usable counts can yield approximate usage
  marked `estimated: true`. If a timeout or cancellation occurs before the
  first token, Nessi estimates the input alone when the transport reports
  dispatch without a known connection failure or HTTP rejection. This can
  overstate or understate the actual charge. Empty rejections such as HTTP
  429 or 503, local validation failures and connection refusals preserve
  earlier prices. A failure with uncertain consumption, such as a connection
  reset without usage, makes aggregate prices unavailable.
- File transcription marks a caller-supplied duration as estimated when
  the gateway omits duration or an upload is cancelled after dispatch.
  Interrupted live transcription uses the
  samples sent so far and marks that usage as estimated.
  Use the gateway's spending controls for a hard cap.

### Request hooks

Provide `hooks` on the adapter, `nessi()`, `compact()` or `structured()`.
For a single completion, use `complete(provider, request, hooks)`. For a custom
chat adapter use `withRequestHooks(provider, hooks, pricing)`.

```ts
import { memoryStore, nessi, type ProviderRequest, type RequestHooks } from "@k2b/nessi";

const hooks: RequestHooks<ProviderRequest, { policy: string }> = {
  beforeRequest({ request }) {
    if (request.messages.length > 100) {
      return { action: "stop", meta: { policy: "message_limit" } };
    }
    return { action: "continue", request: { ...request, temperature: 0 } };
  },
  afterRequest({ requestId, status, usage }) {
    console.log(requestId, status, usage?.cost, usage?.reportedCost);
  },
};
const run = nessi({ provider, hooks, store: memoryStore(), input: "Hello" });
for await (const event of run) {
  if (event.type === "loop_end" && event.reason === "blocked") {
    console.log(event.meta?.policy);
  }
}
```

Both callbacks can be async. Return nothing from `beforeRequest` to keep the
request. A replacement keeps the original cancellation signal. For decisions,
retain the same `questions` object so the answer type still matches.
A stop prevents dispatch. Agent and compaction loops emit `loop_end` with
`reason: "blocked"` and your optional `meta`. An open turn also closes with
`message.stopReason: "blocked"`. Direct calls, structured output
and provider streams throw `RequestBlockedError` with the same metadata.

The callback receives `requestId`, `request`, `provider` (name, model, pricing),
`signal` and `kind` (`chat`, `structured`, `compaction`, `decision`,
`transcription` or `live-transcription`). Loop requests also carry
`loopId`, and where applicable `agentId` and `turnId`. Request bodies may
contain sensitive data. Avoid logging them.

Nessi awaits `afterRequest` once for each entered hook scope, including a stop
or early stream close. It adds `status` (`completed`, `failed`, `aborted`,
`blocked`), `durationMs`, and, when available, `firstTokenMs`, `usage`,
`error` or `meta`. Callback failures surface as `RequestHookError` unless an
earlier failure, cancellation, or stop already determines the outcome.
Use `signal` for cancellable policy checks and bound the time spent on
settlement. A hook that never resolves can delay cancellation indefinitely.

The loop's before hook runs first, followed by the provider's. After hooks
run in reverse order. A summary or schema repair gets its own request ID.
Record costs at one layer only. For example, check the daily balance before
each provider call and book the final usage once by `requestId`. In-flight
requests can overshoot the limit. The next check can stop the run.

## Upgrading from 4.x

Read provider charges from `usage.reportedCost`. File transcription moves
`result.cost` to `result.usage?.reportedCost`. Reserve `usage.cost` for the
price calculated from your rates. Handle `blocked` when switching on loop
end reasons, and keep historical usage in its original units.

## Upgrading from 1.3.x

- Keep `loopId` for logical correlation. Treat `turnId` as opaque and unique
  per attempt, even after a restart. A provider can reuse a call ID in a
  later turn. Buffered responses expire at the end of the current turn.
- `usage` events are cumulative snapshots within a request. Keep the last
  snapshot per turn, including on failure. Sum across requests. A final
  gateway footer now produces one terminal event. `loop_end.aggregate.usage`
  and timing cover this invocation. Resuming excludes historical tokens,
  even when the resumed message itself carries its original usage.
- Send `turnId` with live approval responses. After a timeout, Nessi ignores
  replies without it if a later request reuses the call ID.
- If compaction fails after a context overflow, the loop reports the failure
  as an issue and retains `context_overflow` as its end reason.
- Keep the new call fields in storage. Older messages lack start evidence.
  A legacy server call uses its current replay policy. A saved approval alone
  no longer restarts a possibly executed unsafe call. Check pending actions
  before upgrading. Stores with only `load` and `append` remain supported.
- Live approval waits now use part of the tool's `timeoutMs`. Allocate time
  for both the decision and the action, or pause and resume with a durable
  store that records starts.
- An unknown finish reason, a filter or a network failure prevents tool
  execution. Repeated IDs within a response are ambiguous and fail the run.
  Stream records and total tool argument text per response each have a
  limit of 8,388,608 characters. A valid final call still works with `stop` or
  `[DONE]` alone.
- `maxTurns` applies per prompt. Steering starts a fresh prompt budget.
  `context.maxToolResultChars` now includes the omission marker. Truncation affects
  only the provider context. The store retains the full result.
- For [decision models](#decision-models), replace `cloudflareDecision()`
  and its `/ai/providers/cloudflare-decision` import with `systemOneDecision()`
  and a System One endpoint. Direct Workers AI URLs use a different protocol.
  Applications that need them must supply their own `DecisionProvider`.
  The `systemone-decision` subpath now exports only `systemOneDecision` and
  `SystemOneDecisionOptions`.
- Remove the unused `compat.requiresAssistantAfterToolResult` option.
  `nessi.structured()` takes an output schema and no tools.

## Upgrading from 2.x

- Replace `compact: fn` and the `CompactFn` type with `context: { compaction: true }` or a
  settings resolver. Remove `force` and `usage` from standalone `compact()` calls.
  The resolver no longer writes to the store. Move database work into the store adapter.
- Persist the new [store fields](#store-contract-for-context-management) before
  enabling compaction or the context tool. Existing message histories remain readable.
- `systemPrompt` is optional. Nessi passes it through unchanged.
  None of the built-ins, automatic summaries or runtime information are on by default.
- Include the summarizer’s usage when enforcing budgets. The loop aggregate already
  includes it. Only add the standalone operation’s usage separately.

## Upgrading from 3.0

Move `compaction`, `compactionThreshold`, `maxToolResultChars` and `meter`
into `context` on `nessi()`. On `compact()`, move `compaction` and
`maxToolResultChars` into `context`. Both functions reject the old top-level
options. Both accept `context.keepRecentRatio`, which defaults to 0.2.
Use 0 for the previous minimal retention policy. The `context()` tool
and the arguments passed to your summary resolver are unchanged.

## Built-in tools

```ts
import { memoryStore, nessi, type Provider, type Tool } from "@k2b/nessi";
import { context, getTime, toolDiscovery } from "@k2b/nessi/tools";

function start(provider: Provider, catalog: Tool[], input: string) {
  return nessi({
    provider, input, store: memoryStore(),
    tools: [getTime(), context(), ...toolDiscovery(catalog)],
    maxTurns: 8,
    context: {
      compaction: true,
      compactionThreshold: 0.85,
      keepRecentRatio: 0.2,
      maxToolResultChars: 4000,
      meter: { context: true, turns: true },
    },
  });
}
```

- `getTime({ timeZone: "Europe/Berlin" })` exposes `get_time`. UTC is the default.
- `context()` exposes one tool with `list`, `read`, `hide`, `restore` and,
  when enabled, `compact`. Pass `context({ compact: false })` to disable requests
  from the model while keeping automatic compaction. A compact request can
  suggest a focus. Treat it as untrusted input.
- `toolDiscovery(catalog)` exposes `search_tools` and `load_tools`. The model can
  search once with `{ "query": ["current time", "chart", "file"] }` or pass a
  single string. A batch accepts 1–10 nonblank strings, up to 200 characters
  each. Any word can match part of a name or description, regardless of case.
  Search returns up to 20 unique matches in catalog order. An empty string
  lists the first 20 tools. Loaded tools appear on the next turn
  while their successful load is in active history. Pass only authorized tools.
  For changing permissions, rebuild the catalog in your per-turn tool resolver.
  Check permissions again inside each operation. Approval and replay rules still apply.

`context` lists up to 30 successful results per page. Use its opaque `ref`
to read a slice by character offset and limit (up to 4,000 UTF-16 code units).
Reads respect historical projections. A later loop sees a reference in place
of each retrieved excerpt and can request a fresh read. Hiding replaces the provider-facing result
with a marker while keeping the tool call and original value. The model can still
read hidden values. Never use hiding to revoke access or erase sensitive data.
Earlier messages can contain copies of the same information.

`context: { meter: true }` appends an ephemeral status message to each model request.
Choose individual fields with `context`, `usage`, `cost`, `elapsed` and `turns`.
Context size is an estimate. Cost requires reported prices in one currency.
The meter leaves the store and system prompt unchanged. Budget enforcement
belongs to the application. Changes to tool schemas or earlier results can
invalidate a provider's prompt cache.

## Compaction

Set `context: { compaction: true }` on `nessi()` to use the current provider and Nessi's summary instructions.
The library leaves compaction off unless you enable it. Once enabled,
the default threshold is 85% of the context window. Set `contextWindow` on
`openAICompatible()` to match the endpoint's limit. The adapter assumes
128,000 tokens if you omit it. Set `context.compactionThreshold`
to a fraction in (0, 1] or `false` to disable the threshold. When compaction
is enabled, an overflow can trigger one retry after a successful summary.
Overflow recovery includes older complete tool batches in the current task.
It can retry a summary at the same checkpoint once after a transient provider
failure with no requested delay. The agent can request compaction through
`context()` at a tool batch boundary.

`context.keepRecentRatio` targets a fraction of the **main model's context
window** for recent messages. The default 0.2 targets about 20,000 tokens in
a 100,000-token window, even if a different model writes the summary. The
summary, tool schemas and system prompt take additional space. Nessi estimates
the recent messages after applying visibility and tool result limits.

Automatic summaries target at most half the trigger threshold to make room
for new turns. For example, a 10% trigger caps the automatic target at 5%.
Manual and agent-requested summaries use the full configured target.

Choose a value from 0 to 1. Nessi keeps the newest exchange and adds whole
earlier exchanges that fit, leaving at least one exchange to summarize.
Within a single long task it keeps the request, steering and most recent tool
batch together. These can exceed the target. A ratio of 0 or an unknown
window keeps only the protected part. An overflow can override the target
to recover space. If no safe cut exists, the summary model is never called.

Standalone `compact()` enables compaction by default and uses the same
retention policy. The threshold and meter apply only to `nessi()`.

For settings from a database, provide a synchronous or asynchronous resolver.
Nessi calls it only when there is a prefix to summarize.

```ts
import { compact, type Compaction, type Provider, type SessionStore } from "@k2b/nessi";

function summarize(store: SessionStore, provider: Provider,
  getPrompt: (agentId: string, signal: AbortSignal) => Promise<string>) {
  const compaction: Compaction = async ({ agentId, signal }) => ({
    prompt: await getPrompt(agentId, signal),
    maxOutputTokens: 1024,
  });
  return compact({ store, provider, context: { compaction, keepRecentRatio: 0.2 } });
}
```

Iterate the returned loop to run it. The same resolver works in `nessi()`.
It can return a different `provider`, additional `prompt` guidance, `reasoningEffort`,
`extraBody`, `maxOutputTokens` and `maxChars`. The output budget defaults to
1,024 tokens, capped at a quarter of the model window when known. A summary
uses the provider's reasoning defaults unless the resolver overrides them.
Reasoning may consume output tokens. Raise the budget or reduce reasoning
if summaries end early. Set `maxChars` to reject a summary before storage
when its text exceeds a limit in UTF-16 code units. The resolver receives `reason` (`manual`,
`automatic`, `agent` or `overflow`), the current provider, identifiers,
`signal`, estimated input size and optional fill ratio and focus.

Nessi summarizes earlier exchanges without tools. During a long task it can
also summarize complete tool batches while preserving the original request,
steering and newest batch. The transcript excludes hidden reasoning and file
bodies. Large results and, if necessary, the middle of the transcript may be
omitted to fit the estimated window. A summary is lossy and may contain
untrusted data. Keep originals and verify important facts before acting.

Only a shorter, nonempty text summary with a normal finish can replace the
active prefix. Check `compaction_end.applied` before showing success. The event
includes the checkpoint sequence (`through`), reason, optional summary and
reported usage. `loop_end.aggregate.compactions` tracks attempts without
adding assistant turns. Standalone `compact({ store, provider })` reports
`loop_end.result`, including `applied` and `usage`. A failed automatic summary
emits an issue and keeps the previous context. A failed overflow recovery
ends with `context_overflow`.

### Store contract for context management

Keep one writer per session or reject stale checkpoints transactionally.
Return authorized active entries from `load()`, beginning at the latest
summary. Preserve the metadata supplied in `append(message, options)`.

- For a summary, atomically store the assistant message and `options.retained`
  at `options.seq`. At an equal sequence the summary follows the original.
  Keep all newer entries. Preserve `options.steering` on user messages.
  Retained user inputs may include files. Apply the same access and retention rules.
- Persist `options.ref` on tool results. Provide `setResultHidden(ref, hidden)`
  for visibility changes and return `hidden` on subsequent loads. Scope references
  to the session. A provider call ID can repeat in later responses.
- `memoryStore().history()` includes the original messages and summaries.
  `load()` returns the active view. Existing replay and approval rules apply.

## Provider timeouts

Set `timeouts` in the provider options to bound waits. Unset or non-positive
values disable the corresponding timeout. Every request is a stream, so both
limits apply to `stream()` and `complete()` alike:

| Option | Bounds |
| --- | --- |
| `firstByteMs` | Request start through the first response-body chunk, which may precede the first token |
| `idleMs` | Each gap between body chunks after the first; also the read of an HTTP error body |

A slow answer that keeps sending chunks never times out; a stalled one does. A
timeout rejects with a `ProviderError` carrying `kind: "timeout"`, `scope:
"provider_first_byte"` or `"provider_idle"`, and `retryable: true`. Caller
cancellation preserves the signal's original reason. For an overall deadline,
pass a request `signal` (for example `AbortSignal.timeout(ms)`).

## Provider errors

`complete()` throws a `ProviderError` (from
`@k2b/nessi/ai`) when a provider request fails. It carries `kind`
(`"provider_error"`, `"timeout"`, or `"invalid_request"` for a request nessi
could not build and never sent), `retryable`, and, when known, `status`,
`code`, `retryAfterMs`, `contextOverflow`, `overflowRatio`, and the timeout
`scope`. The last available usage snapshot is in `error.usage`. Streaming `provider_error` issues carry the same `status`, `code`, and
`retryAfterMs`. The adapter makes a single attempt. A caller abort throws
the signal's reason. The managed loop can recover from context overflow
through [compaction](#compaction).

### Transport report

Pass `onTransport` on a request to observe the transport without patching
`fetch`. It is called once when a request nessi sent settles (answered,
rejected, failed, timed out, or aborted) and before `complete()` throws:

```ts
await complete(provider, {
  messages,
  onTransport: ({ startedAt, headersAt, firstByteAt, status, retryAfterMs, connectionCode }) => {
    metrics.record({ headersMs: headersAt && headersAt - startedAt, firstByteMs: firstByteAt && firstByteAt - startedAt, status });
  },
});
```

`headersAt` is missing when no response came; `connectionCode` names a
connection that failed before one (`ECONNREFUSED`). An error thrown in the
hook does not change the request.

## Reasoning effort

Set `reasoningEffort` to control how much a reasoning model thinks. Set it on
the provider as a default, or per call on `complete()`, `stream()`, `nessi()` or
`nessi.structured()`. A call value wins over the provider default, and nothing
is sent when neither is set, so the model keeps its own default.

```ts
const provider = openAICompatible({ name: "openai", model: "gpt-6.1-sol", baseURL: "https://api.openai.com/v1", reasoningEffort: "medium" });

const loop = nessi({ provider, systemPrompt, input, store, reasoningEffort: "high" });
const quick = await complete(provider, { messages, reasoningEffort: "none" });
```

The value is passed through unchanged, so new levels work without a Nessi
update. `"none"` turns reasoning off. Common levels are `"none"`, `"minimal"`,
`"low"`, `"medium"`, `"high"`, `"xhigh"` and `"max"`. Which levels a model
accepts is up to the model; unsupported values come back as provider errors.

`openAICompatible()` sends `reasoning_effort`; with
`compat.reasoningFormat: "openrouter"` it sends `reasoning: { effort }`.

Recent vLLM versions also pass the level to the chat template and turn off
thinking for templates such as Qwen's when it is `"none"`. On older versions,
use `extraBody: { chat_template_kwargs: { enable_thinking: false } }`.

The OpenAI-compatible adapter also reads an initial `<think>…</think>` span and
`<|open|>think<|sep|>…<|close|>think<|sep|>` markers across deltas.
Markers are removed before text and thinking blocks are emitted, including
incomplete control syntax at the end of a stream. Kimi K3 can omit the opening
marker: its ambiguous initial content is held until the closing marker,
structured reasoning, a tool call, or stream end identifies the span. Without
any marker it remains text. This can delay the first text for Kimi K3 endpoints
that send neither an opener nor structured reasoning. Regular `reasoning_content`
deltas continue streaming immediately, as does text with `reasoningEffort: "none"`.
An ambiguous Kimi prefix interrupted by an error or output limit stays thinking. `compat.thinkingFormat: "none"` hides
in-band thinking as well.

Thinking appears as `thinking` blocks. Some endpoints sign their reasoning or
return it encrypted and require it back unchanged in later requests, especially
during tool loops. Nessi keeps that data on the blocks (`signature` for
Mistral's typed `thinking` chunks, `details` for OpenRouter's
`reasoning_details`) and records the producing provider's `name` in
`message.provider`; it sends reasoning back only to the provider with that
name, as typed chunks when `compat.thinkingFormat` is `"content_chunks"`.
With `compat.toolCallSignatures: "google"`, a Gemini tool call keeps its
thought signature as `signature` and goes back with it; a call from another
provider gets Gemini's placeholder that skips the check.
Store assistant messages as they are, including these fields, and keep history
append-only.

### Extra request fields

`extraBody` adds fields to the provider's request body for parameters Nessi does
not model. Set it on the provider or per call; call values win. Plain objects
merge deeply into what Nessi sends, other values replace it:

```ts
const provider = openAICompatible({
  name: "vllm",
  model: "Qwen/Qwen3-32B",
  baseURL: "http://localhost:8000/v1",
  extraBody: { chat_template_kwargs: { enable_thinking: false } },
});
```

## Audio transcription

Use `openAICompatibleTranscription()` to upload an audio file to a service that
implements the OpenAI-compatible `/audio/transcriptions` endpoint. Configure
the service URL, API key and transcription model explicitly:

```ts
import { openAICompatibleTranscription } from "@k2b/nessi/ai";

const speech = openAICompatibleTranscription("whisper-large-v3", {
  baseURL: "https://api.scaleway.ai/v1",
  apiKey: process.env.SCW_SECRET_KEY,
});

const result = await speech.transcribe({
  file: Bun.file("./aufnahme.mp3"),
  filename: "aufnahme.mp3",
  language: "de",
  signal: AbortSignal.timeout(120_000),
});

console.log(result.text);
```

For OpenAI, set `baseURL: "https://api.openai.com/v1"`, use your OpenAI key and
a supported transcription model such as `whisper-1`. Local compatible services
can omit `apiKey`. No environment variable is read automatically. Optional
`headers` support gateways; `apiKey` overrides their Authorization header.

`file` accepts a `Blob`, `File` or `Bun.file()`. Use `filename` to supply an
extension for an unnamed Blob or override the filename. Automatically derived
filenames omit local directories. Omit `language`
for automatic detection. Optional `prompt` supplies vocabulary or context
when supported by the model. File formats, size limits and optional parameter
support depend on the service; Nessi does not convert or split audio.

The result is `{ text: string, usage?: Usage }`. An empty transcript yields an
empty string. For per-second prices, provide `pricing: { currency, audioPerSecond }`
and optionally pass `audioSeconds` with the file. The gateway duration takes
precedence over that hint. HTTP, connection and malformed-response errors reject the promise.
Pass `signal` for cancellation or a timeout; cancellation preserves the signal's
reason. There are no automatic retries or default timeout.

Transcription uses its own `TranscriptionProvider` contract with `name`, `model`
and `transcribe(request)`. Custom adapters can implement that interface for other
protocols. It is separate from the chat provider passed to `nessi()`; pass the
resulting text into the agent when needed. Timestamps and speaker
identification are not exposed; for live audio see below.

The example follows [Scaleway's audio API documentation](https://www.scaleway.com/en/docs/generative-apis/how-to/query-audio-models/).
Keep API keys on the server when integrating a browser application.

### Live transcription

`vllmRealtimeTranscription()` transcribes audio while it is still being recorded.
It streams audio to vLLM's `/v1/realtime` WebSocket and yields text as the model
recognizes it, for example with `mistralai/Voxtral-Mini-4B-Realtime-2602`:

```ts
import { vllmRealtimeTranscription } from "@k2b/nessi/ai";

const speech = vllmRealtimeTranscription("voxtral-realtime", {
  baseURL: "https://vllm.example.com/v1",
  apiKey: process.env.VLLM_API_KEY,
});

let text = "";
for await (const event of speech.stream({ audio: microphoneChunks, signal })) {
  if (event.type === "delta") text += event.text;
  if (event.type === "done") console.log(event.text, event.audioMs, event.usage);
}
```

`audio` is an async iterable of mono 16-bit little-endian PCM chunks
(`Int16Array` or `Uint8Array`) at 16 kHz (`speech.sampleRate`). Send chunks as
they are recorded; the transcript is finished when the iterable ends.
`delta` events carry new text to append, and the final `done` event carries the
complete transcript, the duration of the sent audio and usage. Nessi measures
`usage.audioSeconds` from the samples sent to the server. Nessi does
not resample audio. In a browser, an `AudioContext` created with
`{ sampleRate: 16000 }` records at the right rate.

The adapter uses the standard global `WebSocket`, so it runs in browsers, Bun,
Deno and Node 22 or later. Sending `apiKey` or `headers` requires a WebSocket that accepts
headers, which Bun does and browsers do not. Pass `webSocket: (url, headers) =>
...` to supply your own WebSocket, for example from the `ws` package. Keep API
keys on the server and relay browser audio through it.

Errors, a closed connection and a rejected handshake reject the iteration;
cancellation through `signal` uses the signal's reason and closes the connection
immediately. Stopping the iteration early closes it too. Nessi asks the audio
iterable to stop, but cannot interrupt a pending read, so stop the microphone with
the same signal. There are no automatic retries or reconnects.

## Decision models

Decision models such as Cloudflare's Clef or Kev answer
typed questions about a state with a probability for every option, in one forward
pass and without generating text. They are fast and bounded, which makes them a
good fit for routing, triage and checks before an LLM acts. Nessi speaks the
System One API (`POST /v1/systemone`) that these models share:

```ts
import { systemOneDecision } from "@k2b/nessi/ai";

const router = systemOneDecision("clef-flash", {
  baseURL: "https://api.cortecs.ai/v1",
  apiKey: process.env.CORTECS_API_KEY,
});

const { answers } = await router.decide({
  signal: AbortSignal.timeout(5_000),
  state: "Checkout has been failing for every customer for the last hour.",
  questions: {
    urgent: { type: "noul", instructions: "Is this support request urgent?" },
    team: {
      type: "choice",
      instructions: "Which team should handle this request?",
      criteria: { billing: "Payments and refunds", technical: "Outages and errors", sales: "Plans" },
    },
    severity: { type: "score", instructions: "How severe is the impact?", criteria: ["None", "Minor", "Major", "Critical"] },
  },
});

answers.urgent.probability; // 0.91, `answers.urgent.value` is true at 0.5 or more
answers.team.choice;        // typed as "billing" | "technical" | "sales"
answers.team.confidence;    // probability of the chosen option
answers.severity.level;     // most likely level index, `score` is the weighted level
```

Question types:

- `noul`: yes or no; optional `criteria: { true, false }` describe both answers.
  The answer has `probability` (of yes) and `value`.
- `choice`: `criteria` maps option IDs to descriptions (or `null`). The answer
  has `choice`, `confidence` and `probabilities` per option.
- `score`: `criteria` lists ordered levels, lowest first. The answer has the
  weighted `score`, the most likely `level`, `confidence` and `probabilities`
  per level index.

Option IDs are inferred from inline questions. For questions stored in a
variable, keep the literal types with `satisfies DecisionQuestions` or
`as const`. `state` accepts text or JSON-serializable data. Nessi sends optional `images`
(`{ data: base64, mediaType }`) as data URLs. Verify image support for both
the endpoint and the model before relying on image decisions.

The result contains `model`, the typed `answers`, `usage` and `raw`, the
unchanged provider response for fields Nessi does not map. Nessi checks that
every question has a valid answer and otherwise rejects; it does not enforce
provider limits such as the number of questions or options, which differ
between models. HTTP, connection and malformed-response errors reject the
promise, `signal` cancels with its reason, and there are no automatic retries.
Decision calls have no timeout of their own; pass one, for example
`signal: AbortSignal.timeout(5_000)`. `onTransport` reports the request once it
settles, with the same report as for model calls (see
[Transport report](#transport-report)): status, Retry-After, timings, or the
connection code.

Every provider checks its request headers before sending. An API key or header
value with a line break or another character HTTP does not allow rejects with an
error that names the header but never contains its value.

Cortecs lists decision models at `GET /v1/models?tag=Decision`. A model can
appear in the catalog even if the account excludes all its inference providers.
Check provider permissions if HTTP 404 mentions `allowed_providers_filter`.

A decision model does not replace the agent loop; it decides before the loop
acts. For example, pick the tools for a turn and fall back to all tools when
the model is unsure:

```ts
const { answers } = await router.decide({
  state: userMessage,
  questions: {
    area: { type: "choice", instructions: "What is the request about?", criteria: { calendar: null, files: null, other: null } },
  },
});

const tools = answers.area.confidence >= 0.7 ? toolsByArea[answers.area.choice] : allTools;
const loop = nessi({ provider, store, systemPrompt, input: userMessage, tools });
```

## Focused provider imports

```ts
import { openAICompatible } from "@k2b/nessi/ai/providers/openai-compatible";
import { openAICompatibleTranscription } from "@k2b/nessi/ai/providers/openai-compatible-transcription";
import { vllmRealtimeTranscription } from "@k2b/nessi/ai/providers/vllm-realtime-transcription";
import { systemOneDecision } from "@k2b/nessi/ai/providers/systemone-decision";
```

## Features

- Turn-based agent loop with canonical block streaming events
- Stable `loopId` correlation across all events from one agent loop
- `loop_start`, `turn_start`, `turn_end`, and `loop_end.aggregate` for logical response grouping
- Local `loop.steer()` and optional `steering` callbacks for steering at safe loop boundaries
- Loop timing metadata for wall time, generation time, active tool time, action wait time, and output tokens/second
- `nessi.structured()` for typed schema-valid task results
- Server tools and client tools
- Tool approval flow and explicit `tool_action_request` events
- Tool execution start/end events with per-tool `timeoutMs`
- Opt-in parallel tool calls with a bounded limit and results in call order
- Optional per-tool historical result representations for bounded future context
- Structured `issue` events for provider errors, timeouts, malformed tool streams, and tool execution failures
- Pluggable session store
- Optional history compaction
- Standalone `compact()` loop with `loop_start`, `compaction_start`, `compaction_end`, `issue`, and `loop_end` events
- Chat generation with `complete(provider, request)` and `provider.stream(request)`
- System One decisions with choice, yes/no and score questions
- File transcription through OpenAI-compatible services and live transcription through vLLM
- One chat adapter, `openAICompatible()`, with explicit options for OpenAI, OpenRouter, Mistral, vLLM, and other Chat Completions endpoints (see the skill's `providers.md`)

## Package layout

```txt
@k2b/nessi
  Agent loop, structured task helper, tools, stores, compaction, shared types

@k2b/nessi/tools
  Optional clock, context management and discovery tools

@k2b/nessi/ai
  Provider factories, provider types and complete()
  Methods on the corresponding providers: stream(), transcribe(), decide()

@k2b/nessi/ai/providers/*
  Focused provider entrypoints
```
