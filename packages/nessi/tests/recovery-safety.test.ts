import { expect, it } from "bun:test";
import { z } from "zod";
import { defineTool, memoryStore, nessi } from "../src/index.js";
import type { NessiLoop, OutboundEvent, SessionStore } from "../src/types.js";
import { mockProviderMultiTurn } from "./mock-provider.js";

const calls = (...ids: string[]) => mockProviderMultiTurn((_, index) => index === 0 ? [
  ...ids.map(callId => ({ type: "tool_call" as const, callId, name: "save", args: {} })),
  { type: "usage", usage: { input: 11, output: 3, total: 14 }, finishReason: "tool_use" },
] : [
  { type: "text", delta: "ok" },
  { type: "usage", usage: { input: 1, output: 1, total: 2 }, finishReason: "stop" },
]);
const config = { name: "save", description: "Save", inputSchema: z.object({}) };
const results = async (store: SessionStore) => (await store.load()).flatMap(({ message }) =>
  message.role === "tool_result" ? [message] : []);
const collect = async (loop: NessiLoop, onEvent?: (event: OutboundEvent) => void) => {
  const events: OutboundEvent[] = [];
  for await (const event of loop) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
};

function failFirstWrite(afterCommit = false) {
  const store = memoryStore();
  const write = store.append;
  let failed = false;
  store.append = async (message, options) => {
    if (message.role === "tool_result" && !failed) {
      failed = true;
      if (afterCommit) await write(message, options);
      throw new Error("storage unavailable");
    }
    await write(message, options);
  };
  return store;
}

it.each([false, true])("never turns a lost write into an execution failure (committed=%s)", async afterCommit => {
  const store = failFirstWrite(afterCommit);
  let effects = 0;
  const tool = defineTool(config).server(async () => ++effects);
  const options = { store, systemPrompt: "", provider: calls("a", "b"), tools: [tool] };
  const events = await collect(nessi({ ...options, input: "go" }));
  expect(events.at(-1)).toMatchObject({ reason: "error", aggregate: { usage: { total: 14 } } });
  expect(effects).toBe(1);
  expect(events.filter(e => e.type === "turn_end").map(e => e.message.content.length)).toEqual([2]);
  expect((await results(store)).map(m => m.isError)).toEqual(afterCommit ? [false] : []);
  const resumed = await collect(nessi(options));
  expect(resumed.at(-1)).toMatchObject({ reason: "stop", aggregate: { usage: { total: 2 } } });
  expect((await results(store)).map(m => m.reason)).toEqual([afterCommit ? undefined : "not_returned", undefined]);
  expect(effects).toBe(2);
});

for (const coalesce of [undefined, { ms: 100 }]) {
  for (const boundary of ["tool_execution_start", "tool_execution_end"] as const) {
    it(`does not enter another tool after abort at ${boundary} (coalescing=${!!coalesce})`, async () => {
      const effects: string[] = [];
      const tool = defineTool(config).server(async (_, ctx) => effects.push(ctx.callId ?? ""));
      const loop = nessi({ store: memoryStore(), systemPrompt: "", input: "go", provider: calls("a", "b"), tools: [tool], coalesce });
      const events = await collect(loop, event => { if (event.type === boundary) loop.abort(); });
      expect(events.at(-1)).toMatchObject({ reason: "aborted" });
      expect(effects).toEqual(boundary === "tool_execution_start" ? [] : ["a"]);
    });
  }
}

it.each([true, false])("does not replay an uncertain effect after a policy change (approval=%s)", async needsApproval => {
  const store = failFirstWrite();
  const options = { store, systemPrompt: "", provider: calls("a") };
  let effects = 0;
  for (const fresh of [true, false]) {
    const tool = defineTool({ ...config, needsApproval, replay: fresh ? "unsafe" : "safe" }).server(async () => ++effects);
    const loop = nessi({ ...options, input: fresh ? "go" : undefined, tools: [tool] });
    if (needsApproval) loop.push({ type: "approval_response", callId: "a", approved: true });
    await collect(loop);
  }
  expect(effects).toBe(1);
  expect(await results(store)).toMatchObject([{ reason: "not_returned" }]);
});

it("resumes a waiting approval once and rejects the same approval after an uncertain write", async () => {
  const store = failFirstWrite();
  let effects = 0;
  const tool = defineTool({ ...config, needsApproval: true }).server(async () => ++effects);
  const options = { store, systemPrompt: "", provider: calls("a"), tools: [tool], loopId: "shared" };
  const turnIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const loop = nessi({ ...options, input: i === 0 ? "go" : undefined });
    if (i) loop.push({ type: "approval_response", callId: "a", approved: true });
    for await (const event of loop) {
      if (event.type === "turn_start") turnIds.push(event.turnId);
      if (event.type === "tool_action_request") break;
    }
  }
  expect(effects).toBe(1);
  expect(await results(store)).toMatchObject([{ reason: "not_returned" }]);
  expect(new Set(turnIds).size).toBe(turnIds.length);
});

it("never treats a saved approval alone as proof that an unsafe call has not started", async () => {
  const base = memoryStore();
  const store = { load: base.load, append: base.append };
  const tool = defineTool({ ...config, needsApproval: true }).server(async () => "unexpected");
  const options = { store, systemPrompt: "", provider: calls("a"), tools: [tool] };
  for await (const event of nessi({ ...options, input: "go" })) if (event.type === "tool_action_request") break;
  const loop = nessi(options);
  loop.push({ type: "approval_response", callId: "a", approved: true });
  await collect(loop);
  expect(await results(store)).toMatchObject([{ reason: "not_returned" }]);
});

it("respects a terminal call when resuming before execution or after writing its result", async () => {
  for (const boundary of ["tool_execution_start", "tool_execution_end"]) {
    const store = memoryStore();
    let effects = 0;
    const tool = defineTool({ ...config, terminal: true }).server(async () => ++effects);
    const options = { store, systemPrompt: "", provider: calls("a", "b"), tools: [tool] };
    for await (const event of nessi({ ...options, input: "go" })) if (event.type === boundary) break;
    const events = await collect(nessi(options));
    expect(events.at(-1)).toMatchObject({ reason: "stop" });
    expect(events.some(e => e.type === "turn_start" && !e.resumed)).toBe(false);
    expect(effects).toBe(1);
    expect((await results(store)).map(m => m.reason)).toEqual([undefined, "not_run"]);
  }
});

it("does not commit a parallel result past an unresolved earlier call on abort", async () => {
  const store = memoryStore();
  const ready = Promise.withResolvers<void>();
  const tool = defineTool({ ...config, concurrency: "parallel" }).server(async (_, ctx) => {
    if (ctx.callId === "a") return new Promise<never>(() => {});
    ready.resolve();
    return "done";
  });
  const options = { provider: calls("a", "b"), store, systemPrompt: "", tools: [tool] };
  const loop = nessi({ ...options, input: "go" });
  const completed = collect(loop);
  await ready.promise;
  await Bun.sleep(0);
  loop.abort();
  expect((await completed).at(-1)).toMatchObject({ reason: "aborted" });
  expect(await results(store)).toEqual([]);
  await collect(nessi(options));
  expect((await results(store)).map(m => [m.callId, m.reason])).toEqual([["a", "not_returned"], ["b", "not_returned"]]);
});

it("does not apply an unused approval to a later response with the same id", async () => {
  const store = memoryStore();
  const provider = mockProviderMultiTurn((_, i) => i < 2
    ? [{ type: "tool_call", callId: "x", name: "save", args: {} }]
    : [{ type: "text", delta: "ok" }]);
  let effects = 0;
  const tool = defineTool({ ...config, needsApproval: true }).server(async () => ++effects);
  const loop = nessi({ store, input: "go", systemPrompt: "", provider, tools: [tool] });
  let asked = 0;
  await collect(loop, event => {
    if (event.type !== "tool_action_request") return;
    asked++;
    loop.push({ type: "approval_response", callId: "x", approved: asked === 1 });
    if (asked === 1) loop.push({ type: "approval_response", callId: "x", approved: true });
  });
  expect(asked).toBe(2);
  expect(effects).toBe(1);
});

it("ignores an approval arriving between a timeout and the next request with the same ID", async () => {
  const provider = mockProviderMultiTurn((_, i) => i < 2
    ? [{ type: "tool_call", callId: "x", name: "save", args: {} }]
    : [{ type: "text", delta: "ok" }]);
  let effects = 0;
  const tool = defineTool({ ...config, needsApproval: true, timeoutMs: 40 }).server(async () => ++effects);
  const store = memoryStore();
  const loop = nessi({ store, input: "go", systemPrompt: "", provider, tools: [tool] });
  const requests: string[] = [];
  await collect(loop, event => {
    if (event.type === "turn_end" && event.turnIndex === 0) {
      loop.push({ type: "approval_response", callId: "x", approved: true });
    }
    if (event.type !== "tool_action_request") return;
    requests.push(event.turnId);
    if (requests.length === 2) {
      // A delayed reply may also arrive while a different request is already open.
      loop.push({ type: "approval_response", callId: "x", approved: true });
      loop.push({ type: "approval_response", callId: "x", turnId: requests[0]!, approved: true });
      loop.push({ type: "approval_response", callId: "x", turnId: event.turnId, approved: false });
    }
  });
  expect(effects).toBe(0);
  expect(requests).toHaveLength(2);
  expect((await results(store)).map(m => m.reason)).toEqual(["timeout", "approval_denied"]);
});

it("does not execute when recording the start fails", async () => {
  const store = memoryStore();
  store.markToolStarted = async () => { throw new Error("lease lost"); };
  let effects = 0;
  const tool = defineTool(config).server(async () => ++effects);
  const events = await collect(nessi({ store, systemPrompt: "", input: "go", provider: calls("a"), tools: [tool] }));
  expect(events.at(-1)).toMatchObject({ reason: "error" });
  expect(await results(store)).toEqual([]);
  expect(effects).toBe(0);
});

it("applies steering after a resumed terminal result", async () => {
  const store = memoryStore();
  const tool = defineTool({ ...config, terminal: true }).server(async () => "done");
  const options = { store, systemPrompt: "", provider: calls("a"), tools: [tool] };
  for await (const event of nessi({ ...options, input: "go" })) if (event.type === "tool_execution_start") break;
  const loop = nessi(options);
  loop.steer("next");
  const events = await collect(loop);
  expect(events.filter(e => e.type === "steer_applied")).toHaveLength(1);
  expect(events.filter(e => e.type === "turn_start")).toHaveLength(2);
});

it("does not start later tools after a terminal effect with a lost result", async () => {
  const store = failFirstWrite();
  let effects = 0;
  const tool = defineTool({ ...config, terminal: true }).server(async () => ++effects);
  const options = { store, systemPrompt: "", provider: calls("a", "b"), tools: [tool] };
  await collect(nessi({ ...options, input: "go" }));
  await collect(nessi(options));
  expect(effects).toBe(1);
  expect((await results(store)).map(m => m.reason)).toEqual(["not_returned", "not_run"]);
});

it("keeps the complete response on turn_end when append rejects after committing", async () => {
  const store = memoryStore();
  const append = store.append;
  store.append = async message => {
    await append(message);
    if (message.role === "assistant") throw new Error("lease lost after append");
  };
  const events = await collect(nessi({ store, input: "go", systemPrompt: "", provider: calls("a") }));
  const message = (await store.load()).at(-1)?.message;
  if (message?.role !== "assistant") throw new Error("Missing stored response");
  expect(events.filter(e => e.type === "turn_end").map(e => e.message)).toEqual([message]);
  expect(events.at(-1)).toMatchObject({ reason: "error" });
});
