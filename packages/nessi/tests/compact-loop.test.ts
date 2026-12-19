import { expect, it } from "bun:test";
import { compact, memoryStore, nessi, mergeLoopAggregates } from "../src/index.js";
import { mockProvider, previousExchange, summarySettings } from "./mock-provider.js";

async function session() {
  const store = await previousExchange();
  await store.append({ role: "user", content: ["Continue"] });
  return store;
}
const provider = summarySettings().provider;

it("rejects removed top-level options on both APIs and validates percentage ranges", () => {
  const options = { store: memoryStore(), provider };
  for (const api of [nessi, compact]) {
    for (const key of ["compaction", "compactionThreshold", "maxToolResultChars", "meter", "keepRecentRatio"]) {
      expect(() => api({ ...options, [key]: false })).toThrow("context." + key);
    }
    for (const keepRecentRatio of [-0.01, 1.01, NaN, Infinity])
      expect(() => api({ ...options, context: { keepRecentRatio } })).toThrow("context.keepRecentRatio");
  }
  for (const compactionThreshold of [0, -1, 1.01, NaN])
    expect(() => nessi({ ...options, context: { compactionThreshold } })).toThrow("context.compactionThreshold");
});

async function fourExchanges() {
  const store = memoryStore();
  for (const key of ["one", "two", "three", "four"]) {
    await store.append({ role: "user", content: [key] });
    await store.append({ role: "assistant", content: [{ type: "text", text: "x".repeat(500) }] });
  }
  return store;
}

it.each([
  { window: 2000, ratio: undefined, through: 4 },
  { window: 2000, ratio: 0, through: 6 },
  { window: 2000, ratio: 1, through: 2 },
  { window: 4000, ratio: 0.1, through: 4 },
  { window: undefined, ratio: 0.2, through: 6 },
])("retains whole exchanges against the main model window %j", async ({ window, ratio, through }) => {
  const store = await fourExchanges();
  const events = await Array.fromAsync(compact({
    store,
    provider: { ...provider, contextWindow: window },
    context: { keepRecentRatio: ratio, compaction: summarySettings },
  }));
  expect(events.at(-1)).toMatchObject({ result: { applied: true } });
  expect((await store.load())[0]).toMatchObject({ kind: "summary", seq: through });
  expect(store.history().filter((e) => e.kind === "message")).toHaveLength(8);
});

it("retains recent exchanges on an automatic cut and counts the active request against the budget", async () => {
  const store = await fourExchanges();
  const events = await Array.fromAsync(nessi({
    store,
    input: "continue ".repeat(60),
    provider: { ...provider, contextWindow: 2000 },
    context: { compactionThreshold: 0.3, compaction: summarySettings },
  }));
  expect(events.find((e) => e.type === "compaction_end")).toMatchObject({
    reason: "automatic", applied: true, through: 6,
  });
  expect((await store.load())[1].message).toMatchObject({ role: "user", content: ["four"] });
});

it("leaves headroom for new turns even when retention exceeds the automatic trigger", async () => {
  const store = await fourExchanges();
  const main = { ...provider, contextWindow: 2000 };
  const events = await Array.fromAsync(nessi({
    store, input: "continue", provider: main,
    context: { compactionThreshold: 0.1, keepRecentRatio: 1, compaction: summarySettings },
  }));
  expect(events.find((e) => e.type === "compaction_end")).toMatchObject({
    reason: "automatic", applied: true, through: 8,
  });
});

it("keeps more than 20,000 recent tokens on a large window and can advance an existing summary", async () => {
  const store = await previousExchange();
  await store.append({ role: "user", content: ["Middle"] });
  await store.append({ role: "assistant", content: [{ type: "text", text: "m".repeat(90000) }] });
  await store.append({ role: "user", content: ["Latest"] });
  const main = { ...provider, contextWindow: 200_000 };
  await Array.fromAsync(compact({ store, provider: main }));
  expect((await store.load()).map((e) => e.seq)).toEqual([2, 3, 4, 5]);
  await Array.fromAsync(compact({ store, provider: main, context: { keepRecentRatio: 0 } }));
  expect((await store.load()).map((e) => e.seq)).toEqual([4, 5]);
  expect(store.history().filter((e) => e.kind === "message")).toHaveLength(5);
});

it("keeps recent complete parallel tool batches and budgets projected tool results", async () => {
  const store = memoryStore();
  await store.append({ role: "user", content: ["task"] });
  for (const batch of ["a", "b", "c"]) {
    const calls = ["1", "2"].map((id) => ({
      type: "tool_call" as const, id: batch + id, name: "read", args: {},
    }));
    await store.append({ role: "assistant", content: calls });
    for (const call of calls)
      await store.append({ role: "tool_result", name: "read", callId: call.id, result: batch.repeat(8000) });
    if (batch === "a") await store.append({ role: "user", content: ["constraint"] }, { steering: true });
  }
  await Array.fromAsync(compact({
    store, provider: { ...provider, contextWindow: 4000 },
    context: { maxToolResultChars: 100, compaction: summarySettings },
  }));
  const active = await store.load();
  expect(active[0]).toMatchObject({ kind: "summary", seq: 5, retained: [
    { role: "user", content: ["task"] }, { role: "user", content: ["constraint"] },
  ] });
  expect(active.flatMap(({ message }) => message.role === "tool_result" ? [message.callId] : []))
    .toEqual(["b1", "b2", "c1", "c2"]);
});

it("skips missing or unsafe boundaries without resolving settings", async () => {
  const store = memoryStore();
  await store.append({ role: "user", content: ["x"] });
  await store.append({
    role: "assistant",
    content: [{ type: "tool_call", id: "1", name: "test", args: {} }],
  });
  // This is still the active request. No new user input closed its pending approval.
  const events = await Array.fromAsync(
    compact({
      provider,
      store,
      loopId: "manual",
      context: {
        compaction: () => {
          throw Error("not expected");
        },
      },
    }),
  );
  expect(events.map((e) => e.type)).toEqual(["loop_start", "loop_end"]);
  expect(events.every((e) => e.loopId === "manual")).toBe(true);
  expect(events.at(-1)).toMatchObject({ reason: "stop", result: { applied: false } });
});

it("keeps the newest request and preserves the original store, including earlier summaries", async () => {
  const store = await session();
  const events = await Array.fromAsync(compact({ provider, store }));
  expect(events.map((e) => e.type)).toEqual(["loop_start", "compaction_start", "compaction_end", "loop_end"]);
  expect(events.at(-1)).toMatchObject({
    reason: "stop",
    result: { applied: true, entriesBefore: 3, entriesAfter: 2 },
  });
  expect(store.history()).toHaveLength(4);
  expect((await store.load()).map((e) => [e.seq, e.kind])).toEqual([
    [2, "summary"],
    [3, "message"],
  ]);
  await store.append({ role: "assistant", content: [{ type: "text", text: "new work" }] });
  await store.append({ role: "user", content: ["go"] });
  let transcript = "";
  await Array.fromAsync(
    compact({
      store,
      provider: mockProvider([{ type: "text", delta: "ok" }], {
        onRequest: (request) => {
          transcript = JSON.stringify(request.messages);
        },
      }),
    }),
  );
  expect(transcript).toContain("Earlier result.");
  expect(transcript).not.toContain("Earlier task");
});

it.each(["error", "interrupted", "max_tokens", "tool_use"] as const)(
  "rejects an incomplete %s summary",
  async (finishReason) => {
    const store = await session();
    const usage = { input: 5, output: 1, total: 6 };
    const events = await Array.fromAsync(
      compact({
        store,
        provider: mockProvider([
          { type: "text", delta: "partial" },
          { type: "usage", usage, finishReason },
        ]),
      }),
    );
    expect(events.at(-1)).toMatchObject({ reason: "error", result: { applied: false, usage } });
    expect(await store.load()).toHaveLength(3);
  },
);

it.each(["", "  ", "too long".repeat(100)])("keeps history on empty or growing summaries", async (delta) => {
  const store = await session();
  const events = await Array.fromAsync(
    compact({
      store,
      provider: mockProvider([
        { type: "text", delta },
        { type: "usage", usage: { input: 1, output: 1, total: 2 }, finishReason: "stop" },
      ]),
    }),
  );
  expect(events.at(-1)).toMatchObject({ reason: "error", result: { applied: false } });
  expect(await store.load()).toHaveLength(3);
});

it.each([true, false])("closes failed resolution with an issue (async=%s)", async (delayed) => {
  const events = await Array.fromAsync(
    compact({
      store: await session(),
      provider,
      context: {
        compaction: () => {
          if (delayed) return Promise.reject(Error("boom"));
          throw Error("boom");
        },
      },
    }),
  );
  expect(events.map((e) => e.type)).toEqual([
    "loop_start",
    "compaction_start",
    "compaction_end",
    "issue",
    "loop_end",
  ]);
  expect(events.at(-1)).toMatchObject({ reason: "error" });
});

it("does no work when abandoned on start or already aborted", async () => {
  let calls = 0;
  const store = await session();
  const loop = compact({
    provider,
    store,
    context: {
      compaction: () => {
        calls++;
        return {};
      },
    },
  });
  for await (const event of loop) if (event.type === "compaction_start") break;
  expect(calls).toBe(0);
  const events = await Array.fromAsync(compact({ provider, store, signal: AbortSignal.abort() }));
  expect(events.at(-1)).toMatchObject({ reason: "aborted" });
});

it("settles in-flight writes before ending on abort", async () => {
  const store = await session();
  const controller = new AbortController();
  const order: string[] = [];
  const loop = compact({
    provider,
    signal: controller.signal,
    store: {
      ...store,
      async append(message, opts) {
        controller.abort();
        await store.append(message, opts);
        order.push("settled");
      },
    },
  });
  for await (const event of loop) if (event.type === "loop_end") order.push(event.reason);
  expect(order).toEqual(["settled", "aborted"]);
});

it("accounts summary attempts once alongside the response, even on failure and merge", async () => {
  const usage = { input: 7, output: 1, total: 8, cost: { amount: 1, currency: "EUR" } };
  const events = await Array.fromAsync(
    nessi({
      provider: mockProvider([
        { type: "text", delta: "done" },
        { type: "usage", usage },
      ]),
      store: await previousExchange(),
      input: "go",
      context: {
        compactionThreshold: 0.0001,
        compaction: async () => ({
          provider: mockProvider([
            { type: "usage", usage: { input: 2, output: 1, total: 3 } },
            { type: "usage", usage, finishReason: "max_tokens" },
          ]),
        }),
      },
    }),
  );
  const end = events.at(-1);
  if (end?.type !== "loop_end") throw Error();
  expect(end.aggregate.usage).toMatchObject({ total: 16, cost: { amount: 2 } });
  expect(end.aggregate.assistantMessageCount).toBe(1);
  expect(mergeLoopAggregates(end.aggregate, end.aggregate)?.usage?.total).toBe(32);
});

it("a later prompt closes an abandoned call without executing it or blocking summaries", async () => {
  const store = memoryStore();
  await store.append({ role: "user", content: ["Earlier task ".repeat(20)] });
  await store.append({
    role: "assistant",
    content: [{ type: "tool_call", id: "a", name: "send", args: {} }],
  });
  await store.append({ role: "user", content: ["New task"] });
  let seen = "";
  const events = await Array.fromAsync(
    compact({
      store,
      provider: mockProvider(
        [
          { type: "text", delta: "Outcome unknown." },
          { type: "usage", usage: { input: 20, output: 4, total: 24 }, finishReason: "stop" },
        ],
        {
          onRequest: (request) => {
            seen = JSON.stringify(request.messages);
          },
        },
      ),
    }),
  );
  expect(seen).toContain("may or may not have run");
  expect(events.at(-1)).toMatchObject({ result: { applied: true } });
  expect(store.history().filter((e) => e.message.role === "tool_result")).toHaveLength(0);
});

it("recovers a single-task overflow between complete tool batches, preserving steering and bounded input", async () => {
  const store = memoryStore();
  await store.append({ role: "user", content: ["Do the original task"] });
  for (const id of ["a", "b", "c"]) {
    await store.append({ role: "assistant", content: [{ type: "tool_call", name: "fetch", id, args: {} }] });
    await store.append({
      role: "tool_result",
      name: "fetch",
      callId: id,
      result: id.repeat(id === "c" ? 10 : 20000),
    });
    if (id === "a") await store.append({ role: "user", content: ["Never send email"] }, { steering: true });
  }
  let calls = 0;
  let transcript = "";
  const seen: string[] = [];
  const events = await Array.fromAsync(
    nessi({
      store,
      context: {
        compactionThreshold: false,
        compaction: () => ({
          provider: mockProvider(
            [
              { type: "text", delta: "Two completed fetches." },
              { type: "usage", usage: { input: 100, output: 4, total: 104 }, finishReason: "stop" },
            ],
            {
              contextWindow: 1200,
              onRequest: (r) => {
                transcript = JSON.stringify(r.messages);
              },
            },
          ),
        }),
      },
      provider: {
        ...provider,
        async *stream(request) {
          seen.push(JSON.stringify(request.messages));
          if (!calls++)
            yield {
              type: "issue",
              issue: { kind: "provider_error", message: "overflow", contextOverflow: true, retryable: false },
            };
          else yield* provider.stream(request);
        },
      },
    }),
  );
  expect(events.at(-1)).toMatchObject({ reason: "stop" });
  expect(calls).toBe(2);
  expect(transcript.length).toBeLessThan(2200);
  expect(transcript).toContain("omitted");
  expect(seen[1]).toContain("Do the original task");
  expect(seen[1]).toContain("Never send email");
  expect(seen[1]).toContain("cccccccccc");
  expect(seen[1]).not.toContain("a".repeat(100));
  expect((await store.load()).map((e) => e.message.role)).toEqual([
    "assistant",
    "assistant",
    "tool_result",
    "assistant",
  ]);
});

it("a failed settings lookup cannot erase the cost of a paid response", async () => {
  const events = await Array.fromAsync(
    nessi({
      store: await previousExchange(),
      input: "next",
      context: {
        compactionThreshold: 0.0001,
        compaction: () => {
          throw Error("settings unavailable");
        },
      },
      provider: mockProvider([
        { type: "text", delta: "OK" },
        { type: "usage", usage: { input: 1, output: 1, total: 2, cost: { amount: 1, currency: "EUR" } } },
      ]),
    }),
  );
  expect(events.at(-1)).toMatchObject({
    aggregate: { usage: { cost: { amount: 1 } }, compactions: [{ requested: false }] },
  });
});

it("reports an already committed summary even if the subsequent read fails", async () => {
  const memory = await session();
  let reads = 0;
  const store = {
    ...memory,
    async load() {
      if (++reads > 1) throw Error("offline");
      return memory.load();
    },
  };
  const events = await Array.fromAsync(compact({ store, provider }));
  expect(events.find((e) => e.type === "compaction_end")).toMatchObject({ applied: true });
  expect(events.at(-1)).toMatchObject({ result: { applied: true, entriesBefore: 3, entriesAfter: 2 } });
  expect(await memory.load()).toHaveLength(2);
});

it("uses the deepest complete batch on overflow and retains only current task instructions", async () => {
  const store = await session();
  for (const id of ["one", "two"]) {
    await store.append({ role: "assistant", content: [{ type: "tool_call", id, name: "fetch", args: {} }] });
    await store.append({ role: "tool_result", callId: id, name: "fetch", result: id.repeat(3000) });
    if (id === "one") await store.append({ role: "user", content: ["Preserve this"] }, { steering: true });
  }
  const seen: string[] = [];
  const events = await Array.fromAsync(
    nessi({
      store,
      context: { compaction: summarySettings, compactionThreshold: false },
      provider: {
        ...provider,
        async *stream(request) {
          const text = JSON.stringify(request.messages);
          seen.push(text);
          if (text.length > 10000)
            yield {
              type: "issue",
              issue: { kind: "provider_error", message: "overflow", retryable: false, contextOverflow: true },
            };
          else yield* provider.stream(request);
        },
      },
    }),
  );
  expect(events.at(-1)).toMatchObject({ reason: "stop" });
  expect(seen).toHaveLength(2);
  expect(seen[1]).toContain("Continue");
  expect(seen[1]).toContain("Preserve this");
  expect(seen[1]).toContain("two".repeat(12));
  expect(seen[1]).not.toContain("Earlier task");
  expect(seen[1]).not.toContain("one".repeat(12));
});

it.each([false, true])(
  "retries a failed automatic summary on overflow only for transient failures (retryable=%s)",
  async (retryable) => {
    const store = await session();
    let attempts = 0,
      calls = 0;
    const events = await Array.fromAsync(
      nessi({
        store,
        context: {
          compactionThreshold: 0.0001,
          compaction: () =>
            ++attempts === 1
              ? {
                  provider: mockProvider([
                    { type: "issue", issue: { kind: "provider_error", message: "unavailable", retryable } },
                  ]),
                }
              : summarySettings(),
        },
        provider: {
          ...provider,
          async *stream(request) {
            if (++calls === 1)
              yield {
                type: "issue",
                issue: {
                  kind: "provider_error",
                  message: "overflow",
                  retryable: false,
                  contextOverflow: true,
                },
              };
            else yield* provider.stream(request);
          },
        },
      }),
    );
    expect(attempts).toBe(retryable ? 2 : 1);
    expect(calls).toBe(attempts);
    expect(events.at(-1)).toMatchObject({ reason: retryable ? "stop" : "context_overflow" });
  },
);

it("keeps the chat reasoning setting separate from the default summary budget", async () => {
  const requests: { max?: number; effort?: string }[] = [];
  const events = await Array.fromAsync(
    nessi({
      store: await session(),
      reasoningEffort: "high",
      maxOutputTokens: 3000,
      context: { compaction: true, compactionThreshold: 0.0001 },
      provider: {
        ...provider,
        async *stream(request) {
          requests.push({ max: request.maxOutputTokens, effort: request.reasoningEffort });
          yield* provider.stream(request);
        },
      },
    }),
  );
  expect(events.at(-1)).toMatchObject({ reason: "stop" });
  expect(requests).toEqual([
    { max: 1024, effort: undefined },
    { max: 3000, effort: "high" },
  ]);
});
