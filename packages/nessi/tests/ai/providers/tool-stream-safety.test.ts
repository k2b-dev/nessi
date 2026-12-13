import { afterEach, expect, it } from "bun:test";
import { z } from "zod";
import { defineTool, memoryStore, nessi } from "../../../src/index.js";
import { complete } from "../../../src/ai/index.js";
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
