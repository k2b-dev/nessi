import { afterEach, expect, it } from "bun:test";
import { z } from "zod";
import { defineTool, memoryStore, nessi } from "../../../src/index.js";
import { complete, openAICompatible } from "../../../src/ai/index.js";
import { endpoint } from "../helpers/endpoints.js";
import { stubFetch, textResponse } from "../helpers/fixtures.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

const frame = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const call = (index: number, id?: string, name?: string, args?: string) =>
  ({ index, id, function: { name, arguments: args } });
const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };
function stream(...frames: object[]) {
  const data = frames.map(item => "data: " + JSON.stringify(item) + "\n\n").join("");
  stubFetch(() => textResponse(data + "data: [DONE]\n\n", "text/event-stream"));
}

const provider = endpoint("openrouter");
const run = async () => {
  let effects = 0;
  const tool = defineTool({ name: "save", description: "Save", inputSchema: z.object({}) }).server(async () => ++effects);
  const loop = nessi({ provider, store: memoryStore(), input: "go", systemPrompt: "", tools: [tool], maxTurns: 1 });
  const events = await Array.fromAsync(loop);
  return { effects, end: events.at(-1) };
};

it.each(["network_error", "content_filter", "error", "unknown", "length"])(
  "never executes calls after %s, even with a repeated final frame", async reason => {
    stream(frame({ tool_calls: [call(0, "a", "save", "{}")] }, reason), { ...frame({}, "stop"), usage });
    expect(await run()).toMatchObject({ effects: 0, end: { reason: reason === "length" ? "max_turns" : "error", aggregate: { usage: { total: 14 } } } });
  },
);

it("rejects ambiguous call ids across slots before executing either", async () => {
  stream(frame({ tool_calls: [call(0, "a", "save", "{}"), call(1, "a", "save", "{}")] }, "tool_calls"));
  expect(await run()).toMatchObject({ effects: 0, end: { reason: "error" } });
});

it("keeps a late id, name fragments and nested arguments together in first-seen order", async () => {
  stream(
    frame({ tool_calls: [call(0, undefined, "lo", '{"a":['), call(1, "b", undefined, '{"b":')] }),
    frame({ tool_calls: [call(1, "b", "save", '2}'), call(0, "a", "okup", '{"n":1}]}')] }, "stop"),
  );
  expect((await complete(provider, { messages: [], toolArgsPreview: true })).message.content).toEqual([
    { type: "tool_call", id: "a", name: "lookup", args: { a: [{ n: 1 }] } },
    { type: "tool_call", id: "b", name: "save", args: { b: 2 } },
  ]);
});

it("treats a textual example as prose and emits the final usage only once", async () => {
  stream(frame({ content: '<tool_call>{"name":"save","arguments":{}}</tool_call>' }, "stop"), { choices: [], usage });
  const events = await Array.fromAsync(provider.stream({ messages: [] }));
  expect(events.filter(e => e.type === "usage")).toHaveLength(1);
  expect(events.filter(e => e.type === "block_end").map(e => e.block.type)).toEqual(["text"]);
});

it("bounds argument accumulation even across individually valid records", async () => {
  const part = "a".repeat(4 * 1024 * 1024);
  stream(frame({ tool_calls: [call(0, "a", "save", '{"a":"' + part)] }),
    frame({ tool_calls: [call(0, undefined, undefined, part + '"}')] }, "tool_calls"));
  expect(await run()).toMatchObject({ effects: 0, end: { reason: "error" } });
});

it.each(["stop", "end", "tool_calls", null])("accepts a complete call ending with %s and DONE", async reason => {
  stream(frame({ tool_calls: [call(0, "a", "save", "{}")] }, reason));
  expect(await run()).toMatchObject({ effects: 1 });
});

it.each(["openrouter", "hetzner"] as const)("sends the documented %s request and counts its footer once", async name => {
  const router = name === "openrouter";
  const baseURL = router ? "https://openrouter.ai/api/v1" : "https://inference.hetzner.com/v1";
  const gateway = router ? provider : openAICompatible({
    name, baseURL, model: "test",
    compat: { maxTokensField: "max_tokens", structuredOutput: "response_format" },
  });
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  stubFetch((url, options) => {
    requests.push({ url: String(url), body: JSON.parse(String(options?.body)) });
    const footer = router ? { ...frame({}, "stop"), usage } : { choices: [], usage };
    const records = [frame({ content: '{"ok":true}' }, "stop"), footer];
    return textResponse(records.map(record => `data: ${JSON.stringify(record)}\n\n`).join("") + "data: [DONE]\n\n", "text/event-stream");
  });
  const result = await nessi.structured({
    provider: gateway, input: "go", output: z.object({ ok: z.boolean() }), maxOutputTokens: 256, reasoningEffort: "low",
  });
  expect(requests).toMatchObject([{
    url: baseURL + "/chat/completions",
    body: {
      max_tokens: 256, stream: true, response_format: { type: "json_schema" },
      ...(router ? { reasoning: { effort: "low" } } : { reasoning_effort: "low" }),
    },
  }]);
  expect(requests[0]?.body).not.toHaveProperty("max_completion_tokens");
  expect(result).toMatchObject({ output: { ok: true }, usage: { total: 14 }, structuredMeta: { mode: "native" } });
});

it("matches an index-free continuation by id instead of its position in the frame", async () => {
  stream(
    frame({ tool_calls: [call(0, "a", "save", '{"a":'), call(1, "b", "save", '{"b":')] }),
    frame({ tool_calls: [{ id: "b", function: { arguments: "2}" } }] }),
    frame({ tool_calls: [{ id: "a", function: { arguments: "1}" } }] }, "tool_calls"),
  );
  expect((await complete(provider, { messages: [] })).message.content).toEqual([
    { type: "tool_call", id: "a", name: "save", args: { a: 1 } },
    { type: "tool_call", id: "b", name: "save", args: { b: 2 } },
  ]);
});

it("never guesses which of two calls an unaddressed fragment belongs to", async () => {
  stream(
    frame({ tool_calls: [call(0, "a", "save", ""), call(1, "b", "save", "")] }),
    frame({ tool_calls: [{ function: { arguments: '{"value":1}' } }] }, "tool_calls"),
  );
  expect(await run()).toMatchObject({ effects: 0, end: { reason: "error" } });
});

it("reports an upstream malformed response hidden behind a gateway stop", async () => {
  stream(frame({ reasoning: "thinking" }), {
    choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "MALFORMED_RESPONSE" }],
    usage,
  });
  const result = await complete(provider, { messages: [] }).catch((error: unknown) => error);
  expect(result).toMatchObject({ kind: "provider_error", code: "MALFORMED_RESPONSE", retryable: true, usage: { total: 14 } });
});

it("retains the failure code and cost when a gateway reports a network interruption", async () => {
  stream(frame({ tool_calls: [call(0, "a", "save", "{}")] }, "network_error"), { choices: [], usage });
  const result = await complete(provider, { messages: [] }).catch((error: unknown) => error);
  expect(result).toMatchObject({ kind: "provider_error", code: "network_error", retryable: true, usage: { total: 14 } });
});

it.each(["eos", "eos_token", "stop_sequence", "end_turn"])("accepts a text response ending in %s", async reason => {
  stream(frame({ content: "done" }, reason));
  expect(await run()).toMatchObject({ effects: 0, end: { reason: "stop" } });
});
