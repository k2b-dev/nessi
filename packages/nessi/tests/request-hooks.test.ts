import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import {
  compact, estimateCost, memoryStore, mergeUsage, nessi, RequestBlockedError, RequestHookError, withRequestHooks,
  type AfterRequestContext, type ProviderRequest, type RequestHooks,
} from "../src/index.js";
import {
  complete, openAICompatible, openAICompatibleTranscription, systemOneDecision, vllmRealtimeTranscription,
} from "../src/ai/index.js";
import { completionStream, stubFetch } from "./ai/helpers/fixtures.js";
import { mockProvider, mockProviderMultiTurn, previousExchange, summarySettings } from "./mock-provider.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const config = { baseURL: "https://example.test/v1", name: "test", model: "model" };
const pricing = { currency: "credits", inputPerMillion: 2, outputPerMillion: 4, cacheReadPerMillion: 1, cacheWritePerMillion: 3 };
const counts = { input: 100, output: 10, total: 110 };
const cost = { amount: 240 / 1e6, currency: "credits" };
const reportedCost = { amount: 0, currency: "EUR" };
const readCost = () => reportedCost;

test("reference prices handle cache fractions, explicit counts, audio and invalid or missing rates", () => {
  const provider = openAICompatible({ ...config, pricing });
  expect(estimateCost(provider, counts)).toEqual(cost);
  expect(estimateCost(pricing, { ...counts, cacheReadRatio: 0.6, cacheWrite: 10 })?.amount).toBe(190 / 1e6);
  expect(estimateCost(pricing, { ...counts, cacheReadRatio: 0.6, cacheRead: 0 })).toEqual(cost);
  expect(estimateCost(pricing, { ...counts, cacheReadRatio: 1.1 })).toBeUndefined();
  expect(estimateCost(pricing, { ...counts, cacheRead: 80, cacheWrite: 30 })).toBeUndefined();
  expect(estimateCost({ ...pricing, outputPerMillion: Infinity }, counts)).toBeUndefined();
  expect(estimateCost(mockProvider([]), counts)).toBeUndefined();
  expect(estimateCost({ currency: "EUR", audioPerSecond: 0.1 }, { audioSeconds: 2.5 })?.amount).toBe(0.25);
  expect(estimateCost({ currency: "EUR", audioPerSecond: 0 }, counts)).toBeUndefined();
});

test("loop and adapter hooks see the same id, the effective request and independent costs", async () => {
  const trace: string[] = [];
  const ids = new Set<string>();
  const seen: AfterRequestContext<ProviderRequest>[] = [];
  const hooks = (label: string): RequestHooks<ProviderRequest> => ({
    async beforeRequest({ requestId, request }) {
      ids.add(requestId);
      trace.push("before " + label);
      return { action: "continue", request: { ...request, systemPrompt: request.systemPrompt + label } };
    },
    async afterRequest(context) {
      await Promise.resolve();
      seen.push(context);
      ids.add(context.requestId);
      trace.push("after " + label);
    },
  });
  let body: unknown;
  stubFetch((_, init) => {
    body = JSON.parse(String(init?.body));
    return completionStream({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
  });
  const provider = openAICompatible({ ...config, apiKey: "fixture", pricing, readCost, hooks: hooks("provider") });
  const events = await Array.fromAsync(nessi({
    provider, hooks: hooks("loop"), input: "go", systemPrompt: "start", store: memoryStore(), loopId: "run",
  }));
  expect(body).toMatchObject({ messages: [{ role: "system", content: "startloopprovider" }, { role: "user", content: "go" }] });
  expect(trace).toEqual(["before loop", "before provider", "after provider", "after loop"]);
  expect(ids.size).toBe(1);
  for (const ctx of seen) {
    expect(ctx.provider).not.toHaveProperty("apiKey");
    expect(ctx).toMatchObject({ kind: "chat", loopId: "run", status: "completed", turnId: expect.any(String),
      firstTokenMs: expect.any(Number), request: { systemPrompt: "startloopprovider" }, usage: { cost, reportedCost } });
  }
  expect(events.at(-1)).toMatchObject({ reason: "stop", aggregate: { usage: { cost, reportedCost } } });
  const merged = mergeUsage(seen[0]?.usage, { ...counts, cost });
  expect(merged?.cost?.amount).toBe(cost.amount * 2);
  expect(merged?.reportedCost).toBeUndefined();
});

test("a typed policy stop closes the turn, emits metadata and never starts a provider", async () => {
  let sent = false;
  const provider = mockProvider([], { onRequest() { sent = true; } });
  const after: string[] = [];
  const hooks: RequestHooks<ProviderRequest, { policy: string }> = {
    beforeRequest: () => ({ action: "stop", meta: { policy: "daily" } }),
    afterRequest({ status, meta }) { after.push(status + meta?.policy); },
  };
  const events = await Array.fromAsync(nessi({ provider, hooks, store: memoryStore(), input: "go" }));
  const end = events.at(-1);
  if (end?.type !== "loop_end") throw Error("missing end");
  expect(end.meta?.policy).toBe("daily");
  expect(end.reason).toBe("blocked");
  expect(events.at(-2)).toMatchObject({ type: "turn_end", message: { stopReason: "blocked" } });
  expect(events.map(e => e.type)).toEqual(["loop_start", "turn_start", "turn_end", "loop_end"]);
  await expect(complete(provider, { messages: [] }, hooks)).rejects.toBeInstanceOf(RequestBlockedError);
  expect(after).toEqual(["blockeddaily", "blockeddaily"]);
  expect(sent).toBe(false);
});

test("manual and automatic compaction honor a policy stop without falling through to chat", async () => {
  const provider = mockProvider([], { contextWindow: 2048 });
  const hooks: RequestHooks<ProviderRequest> = { beforeRequest: ({ kind }) => ({ action: "stop", meta: kind }) };
  const store = await previousExchange();
  await store.append({ role: "user", content: ["next"] });
  for (const stream of [compact({ provider, hooks, store }), nessi({ provider, hooks, store, context: {
    compaction: true, compactionThreshold: 0.01, keepRecentRatio: 0,
  } })]) {
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events.at(-2)).toMatchObject({ type: "compaction_end", requested: false, applied: false });
    expect(events.at(-1)).toMatchObject({ type: "loop_end", reason: "blocked", meta: "compaction" });
  }
});

test("successful automatic summaries and chat are priced separately and summed once", async () => {
  const kinds: string[] = [];
  const events = await Array.fromAsync(nessi({
    provider: { ...summarySettings().provider, pricing, contextWindow: 2048 },
    input: "next", store: await previousExchange(),
    context: { compaction: true, compactionThreshold: 0.01, keepRecentRatio: 0 },
    hooks: { afterRequest({ kind }) { kinds.push(kind); } },
  }));
  expect(kinds).toEqual(["compaction", "chat"]);
  expect(events.at(-1)).toMatchObject({ reason: "stop", aggregate: { usage: { cost: { amount: 48 / 1e6 } } } });
});

test("schema repairs use fresh request IDs and can be stopped after settling the first attempt", async () => {
  const ids = new Set<string>();
  const trace: string[] = [];
  const provider = mockProviderMultiTurn(() => [{ type: "text", delta: "{}" }, { type: "usage", usage: counts, finishReason: "stop" }]);
  await expect(nessi.structured({
    provider: { ...provider, pricing }, input: "go", output: z.object({ name: z.string() }),
    hooks: {
      beforeRequest({ requestId }) {
        ids.add(requestId);
        if (trace.length) return { action: "stop" };
      },
      afterRequest({ kind, status, usage }) { trace.push([kind, status, usage?.cost?.currency].join("/")); },
    },
  })).rejects.toBeInstanceOf(RequestBlockedError);
  expect(ids.size).toBe(2);
  expect(trace).toEqual(["structured/completed/credits", "structured/blocked/"]);
});

test("early stream return and provider failure settle partial text exactly once", async () => {
  const seen: AfterRequestContext<ProviderRequest>[] = [];
  const provider = withRequestHooks(mockProvider([
    { type: "block_start", kind: "text", index: 0, blockId: "a" },
    { type: "block_delta", delta: "abcdefgh", blockId: "a" },
    { type: "issue", issue: { kind: "provider_error", message: "lost", retryable: true } },
  ]), { afterRequest(ctx) { seen.push(ctx); } }, pricing);
  for await (const event of provider.stream({ messages: [] })) if (event.type === "block_delta") break;
  await expect(complete(provider, { messages: [] })).rejects.toThrow("lost");
  expect(seen.map(ctx => ctx.status)).toEqual(["aborted", "failed"]);
  for (const ctx of seen) expect(ctx.usage).toMatchObject({ estimated: true, output: 2, cost: { currency: "credits" } });
});

test("abort during a hook prevents dispatch and hook failures never retry", async () => {
  const controller = new AbortController();
  const provider = summarySettings().provider;
  const seen: string[] = [];
  await expect(complete(provider, { messages: [], signal: controller.signal }, {
    beforeRequest() { controller.abort(Error("cancelled")); },
    afterRequest({ status }) { seen.push(status); },
  })).rejects.toThrow("cancelled");
  await expect(complete(provider, { messages: [] }, {
    beforeRequest() { throw Error("policy down"); },
    afterRequest({ status }) { seen.push(status); },
  })).rejects.toBeInstanceOf(RequestHookError);
  await expect(complete(provider, { messages: [] }, {
    afterRequest({ status }) { seen.push(status); throw Error("ledger down"); },
  })).rejects.toBeInstanceOf(RequestHookError);
  expect(seen).toEqual(["aborted", "failed", "completed"]);
});

test("decision, file and realtime adapters expose the same lifecycle and audio uses measured duration first", async () => {
  const seen: string[] = [];
  const hooks = { afterRequest({ kind, status }: AfterRequestContext<unknown>) { seen.push(kind + "/" + status); } };
  stubFetch(() => Response.json({ answers: { flag: { type: "noul", noul: 1 } }, usage: { input_tokens: 100, output_tokens: 10 } }));
  const decision = await systemOneDecision("test", { ...config, hooks, pricing, readCost }).decide({
    state: "text", questions: { flag: { type: "noul", instructions: "yes?" } },
  });
  expect(decision.usage).toMatchObject({ cost, reportedCost });
  const audio = openAICompatibleTranscription("test", {
    ...config, pricing: { currency: "EUR", audioPerSecond: 0.1 }, hooks, readCost,
  });
  const file = new Blob(["fixture"]);
  stubFetch(() => Response.json({ text: "ok", usage: { seconds: 2.5 } }));
  expect((await audio.transcribe({ file, audioSeconds: 4 })).usage).toMatchObject({
    audioSeconds: 2.5, cost: { amount: 0.25, currency: "EUR" }, reportedCost,
  });
  stubFetch(() => Response.json({ text: "ok" }));
  expect((await audio.transcribe({ file, audioSeconds: 4 })).usage).toMatchObject({ estimated: true, cost: { amount: 0.4 } });
  const realtime = vllmRealtimeTranscription("test", {
    ...config, hooks: { ...hooks, beforeRequest: () => ({ action: "stop" }) },
  });
  await expect(Array.fromAsync(realtime.stream({ audio: (async function* () {})() }))).rejects.toBeInstanceOf(RequestBlockedError);
  expect(seen).toEqual(["decision/completed", "transcription/completed", "transcription/completed", "live-transcription/blocked"]);
});

test("failed validation keeps usage the gateway already reported", async () => {
  const seen: AfterRequestContext<unknown>[] = [];
  const hooks = { afterRequest(ctx: AfterRequestContext<unknown>) { seen.push(ctx); } };
  stubFetch(() => Response.json({ usage: { input_tokens: 100, output_tokens: 10, seconds: 2 } }));
  await expect(systemOneDecision("test", { ...config, pricing, readCost, hooks }).decide({
    state: "text", questions: { flag: { type: "noul", instructions: "yes?" } },
  })).rejects.toThrow("without answers");
  const audio = openAICompatibleTranscription("test", {
    ...config, pricing: { currency: "EUR", audioPerSecond: 1 }, hooks, readCost,
  });
  await expect(audio.transcribe({ file: new Blob() })).rejects.toThrow("without a string text field");
  expect(seen).toMatchObject([
    { status: "failed", usage: { reportedCost, cost } },
    { status: "failed", usage: { reportedCost, cost: { amount: 2, currency: "EUR" } } },
  ]);
});

test("decorating a class adapter keeps its metadata and binds its catalog and stream", async () => {
  class Adapter {
    #provider = mockProvider([{ type: "text", delta: "ok" }]);
    get name() { return this.#provider.name; }
    get model() { return this.#provider.model; }
    get family() { return this.#provider.family; }
    get capabilities() { return this.#provider.capabilities; }
    async listModels() { return [{ id: this.model }]; }
    stream(request: ProviderRequest) { return this.#provider.stream(request); }
  }
  const adapter = new Adapter();
  const wrapped = withRequestHooks(adapter, {});
  expect(wrapped.capabilities).toBe(adapter.capabilities);
  expect(await wrapped.listModels?.()).toEqual([{ id: adapter.model }]);
  expect((await complete(wrapped, { messages: [] })).providerMeta?.model).toBe(adapter.model);
});

test("decorating an adapter preserves structured scope and request IDs across layers", async () => {
  const seen: AfterRequestContext<ProviderRequest>[] = [];
  const hooks: RequestHooks<ProviderRequest> = { afterRequest(ctx) { seen.push(ctx); } };
  const provider = withRequestHooks(withRequestHooks(mockProvider([
    { type: "text", delta: '{"ok":true}' }, { type: "usage", usage: counts, finishReason: "stop" },
  ]), hooks), hooks);
  await nessi.structured({ provider, hooks, input: "go", output: z.object({ ok: z.boolean() }) });
  expect(seen.map(ctx => ctx.kind)).toEqual(["structured", "structured", "structured"]);
  expect(new Set(seen.map(ctx => ctx.requestId)).size).toBe(1);
});

test("concurrent attempts made by a custom wrapper receive independent request IDs", async () => {
  const ids = new Set<string>();
  const adapter = withRequestHooks(summarySettings().provider, {
    async beforeRequest({ requestId }) {
      ids.add(requestId);
      await Promise.resolve();
    },
  });
  const provider = {
    ...adapter,
    async *stream(request: ProviderRequest) {
      const [events] = await Promise.all([Array.fromAsync(adapter.stream(request)), Array.fromAsync(adapter.stream(request))]);
      yield* events;
    },
  };
  await complete(provider, { messages: [] });
  expect(ids.size).toBe(2);
});

test("an aborted stream retains its partial usage even when settlement fails", async () => {
  let attempts = 0;
  const settled: AfterRequestContext<ProviderRequest>[] = [];
  const provider = withRequestHooks(mockProvider([
    { type: "block_start", kind: "text", blockId: "a", index: 0 },
    { type: "block_delta", blockId: "a", delta: "abcdefgh" },
    { type: "usage", usage: counts, finishReason: "stop" },
  ], { onRequest() { attempts++; } }), {
    afterRequest(ctx) {
      settled.push(ctx);
      throw Error("ledger temporarily offline");
    },
  }, pricing);
  const loop = nessi({ provider, store: memoryStore(), input: "go" });
  const events = [];
  for await (const event of loop) {
    events.push(event);
    if (event.type === "block_delta") loop.abort();
  }
  expect(attempts).toBe(1);
  expect(settled).toHaveLength(1);
  expect(settled[0]).toMatchObject({
    status: "aborted", usage: { estimated: true, output: 2, cost: { currency: "credits" } },
  });
  expect(events.at(-1)).toMatchObject({ reason: "aborted", aggregate: { usage: settled[0]!.usage } });
});

test("a cost-only meter omits empty status and shows either price independently", async () => {
  const { withMeter } = await import("../src/context.js");
  const data = { turns: 0, estimatedTokens: 0, elapsedMs: 0 };
  const meter = { cost: true };
  expect(withMeter([], meter, data)).toEqual([]);
  expect(withMeter([], meter, { ...data, usage: counts })).toEqual([]);
  for (const price of [{ cost }, { reportedCost }]) {
    expect(withMeter([], meter, { ...data, usage: { ...counts, ...price } })).toEqual([
      { role: "user", content: ["\n[Runtime status for this run, informational only] " + JSON.stringify(price)] },
    ]);
  }
});

test("estimate only input after a dispatched first-byte timeout, never a rejection or preflight failure", async () => {
  const settled: AfterRequestContext<ProviderRequest>[] = [];
  const provider = openAICompatible({
    ...config, pricing, timeouts: { firstByteMs: 15 },
    hooks: { afterRequest(ctx) { settled.push(ctx); } },
  });
  const request = { messages: [], systemPrompt: "word".repeat(300) };
  stubFetch(() => new Promise<Response>(() => {}));
  let reports = 0;
  await expect(complete(provider, { ...request, onTransport() { reports++; } })).rejects.toMatchObject({ kind: "timeout" });
  expect(reports).toBe(1);
  expect(settled[0]).toMatchObject({ status: "failed", usage: { estimated: true, output: 0, cost: { currency: "credits" } } });
  expect(settled[0]?.usage?.input).toBeGreaterThanOrEqual(300);
  stubFetch(() => Response.json({ error: { message: "rate limited" } }, { status: 429 }));
  await expect(complete(provider, request)).rejects.toMatchObject({ status: 429 });
  expect(settled[1]?.usage).toBeUndefined();
  await expect(complete(provider, { ...request, extraBody: { bad: 1n } })).rejects.toThrow();
  expect(settled[2]?.usage).toBeUndefined();
});

test("an unpriced failed attempt makes the aggregate price incomplete without persisting an empty message", async () => {
  const store = memoryStore();
  const provider = mockProviderMultiTurn((_, index) => index === 0 ? [
    { type: "tool_call", callId: "a", name: "missing", args: {} },
    { type: "usage", usage: { ...counts, cost, reportedCost }, finishReason: "tool_use" },
  ] : [{ type: "error", error: "lost", retryable: false }]);
  const events = await Array.fromAsync(nessi({ provider, store, input: "go" }));
  const end = events.at(-1);
  if (end?.type !== "loop_end") throw Error("missing end");
  expect(end.reason).toBe("error");
  expect(end.aggregate.usage).toEqual(counts);
  expect(end.aggregate.assistantMessageCount).toBe(1);
  expect((await store.load()).filter(e => e.message.role === "assistant")).toHaveLength(1);
});

test("only dispatched transcription aborts estimate the submitted audio duration", async () => {
  const calls: AfterRequestContext<unknown>[] = [];
  const adapter = openAICompatibleTranscription("voice", {
    ...config, pricing: { currency: "EUR", audioPerSecond: 0.01 },
    hooks: { afterRequest(ctx) { calls.push(ctx); } },
  });
  const controller = new AbortController();
  const request = { file: new Blob(), audioSeconds: 2, signal: controller.signal };
  stubFetch(() => {
    controller.abort(new Error("cancel"));
    return Promise.reject(controller.signal.reason);
  });
  await expect(adapter.transcribe(request)).rejects.toThrow("cancel");
  await expect(adapter.transcribe(request)).rejects.toThrow("cancel");
  expect(calls[0]).toMatchObject({ status: "aborted", usage: { estimated: true, audioSeconds: 2, cost: { amount: 0.02 } } });
  expect(calls[1]?.usage).toBeUndefined();
});

test.each([{ status: 429 }, { status: 503 }, { code: "ECONNREFUSED" }])("rejected calls preserve previous prices (%j)", async details => {
  const provider = mockProviderMultiTurn((_, index) => index === 0 ? [
    { type: "tool_call", callId: "a", name: "missing", args: {} },
    { type: "usage", usage: { ...counts, cost, reportedCost }, finishReason: "tool_use" },
  ] : [{ type: "error", error: "rejected", retryable: false, ...details }]);
  const events = await Array.fromAsync(nessi({ provider, store: memoryStore(), input: "go" }));
  expect(events.at(-1)).toMatchObject({ reason: "error", aggregate: { usage: { cost, reportedCost }, assistantMessageCount: 1 } });
});

test("rejected automatic summaries do not erase the next chat price", async () => {
  const events = await Array.fromAsync(nessi({
    provider: mockProvider([{ type: "text", delta: "ok" }, { type: "usage", usage: { ...counts, cost } }]),
    store: await previousExchange(), input: "go",
    context: { compactionThreshold: 0.0001, compaction: () => ({
      provider: mockProvider([{ type: "error", error: "busy", retryable: false, status: 429 }]),
    }) },
  }));
  expect(events.at(-1)).toMatchObject({ reason: "stop", aggregate: { usage: { cost }, compactions: [{ rejected: true }] } });
});
