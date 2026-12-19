import { expect, it, jest } from "bun:test";
import { z } from "zod";
import { context, getTime, toolDiscovery } from "../src/builtins.js";
import { nessi, defineTool, memoryStore, type ProviderRequest } from "../src/index.js";
import { mockProviderMultiTurn, previousExchange, summarySettings } from "./mock-provider.js";

const call = (name: string, args: Record<string, unknown> = {}) => [
  { type: "tool_start" as const, callId: "reused", name },
  { type: "tool_call" as const, callId: "reused", name, args },
];
const done = [{ type: "text" as const, delta: "Done" }];

it("searches multiple keywords once and returns unique matches in catalog order", async () => {
  const catalog = Array.from({ length: 22 }, (_, i) =>
    defineTool({
      name: `item_${i}`,
      description: i === 1 ? "Read the clock" : "Other",
      inputSchema: z.object({}),
    }).server(async () => null),
  );
  const queries = [["ITEM_21", "clock item_20", "clock"], "  ", ["item", "clock"], "CLOCK"];
  const provider = mockProviderMultiTurn((_, n) =>
    queries[n] ? call("search_tools", { query: queries[n] }) : done,
  );
  const events = await Array.fromAsync(
    nessi({ provider, tools: toolDiscovery(catalog), store: memoryStore(), input: "find" }),
  );
  const results = events.filter((e) => e.type === "tool_execution_end").map((e) => e.result);
  const entries = catalog.map(({ def: { name, description } }) => ({ name, description }));
  expect(results).toEqual([
    [entries[1], entries[20], entries[21]],
    entries.slice(0, 20),
    entries.slice(0, 20),
    [entries[1]],
  ]);
});

it("bounds batch searches and keeps the empty string for browsing", () => {
  const schema = toolDiscovery([])[0]!.def.inputSchema;
  for (const query of ["", "a".repeat(200), Array(10).fill("a".repeat(200))])
    expect(schema.safeParse({ query }).success).toBe(true);
  for (const query of [[], [" "], ["a", 1], Array(11).fill("a"), ["a".repeat(201)], "a".repeat(201)])
    expect(schema.safeParse({ query }).success).toBe(false);
});

it("discovers tools on the following request, honors revocation and isolates runs", async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2025-01-02T03:04:05Z"));
  try {
    const tools = toolDiscovery([getTime()]);
    const provider = mockProviderMultiTurn((req, n) => {
      expect(req.tools?.some((t) => t.name === "get_time")).toBe(n === 2);
      return (
        [
          call("search_tools", { query: "clock time" }),
          call("load_tools", { names: ["get_time"] }),
          call("get_time"),
        ][n] ?? done
      );
    });
    let count = 0;
    const events = await Array.fromAsync(
      nessi({
        provider,
        input: "time",
        tools: () => (count++ < 3 ? tools : toolDiscovery([])),
        store: memoryStore(),
      }),
    );
    expect(events.filter((e) => e.type === "tool_execution_end").at(-1)).toMatchObject({
      result: { time: "2025-01-02T03:04:05.000Z" },
    });
    expect(events.at(-1)).toMatchObject({ reason: "stop" });
    expect(
      (await Array.fromAsync(nessi({ provider, tools, store: memoryStore(), input: "new" }))).at(-1),
    ).toMatchObject({ reason: "stop" });
  } finally {
    jest.useRealTimers();
  }
});

it("allows only authorized catalog tools and still requires approvals", async () => {
  let runs = 0;
  const tool = defineTool({
    name: "send",
    description: "send",
    needsApproval: true,
    inputSchema: z.object({}),
  }).server(async () => ++runs);
  const provider = mockProviderMultiTurn(
    (_, n) =>
      [
        call("load_tools", { names: ["send", "unknown"] }),
        call("send"),
        call("load_tools", { names: ["send"] }),
        call("send"),
      ][n] ?? done,
  );
  const loop = nessi({ provider, input: "go", tools: toolDiscovery([tool]), store: memoryStore() });
  let approvals = 0;
  for await (const event of loop)
    if (event.type === "tool_action_request") {
      approvals++;
      loop.push({ type: "approval_response", callId: event.callId, turnId: event.turnId, approved: false });
    }
  expect(approvals).toBe(1);
  expect(runs).toBe(0);
});

it("hides, reads past truncation and restores only completed results in the current store", async () => {
  const store = memoryStore();
  const content = "x".repeat(900) + "marker" + "z".repeat(900);
  await store.append({ role: "user", content: ["previous"] });
  await store.append({
    role: "assistant",
    content: [{ type: "tool_call", id: "reused", name: "fetch", args: {} }],
  });
  await store.append(
    {
      role: "tool_result",
      callId: "reused",
      name: "fetch",
      result: "SECRET",
      historicalResult: { originLoopId: "old", value: content },
    },
    { ref: "allowed" },
  );
  const requests: ProviderRequest[] = [];
  const provider = mockProviderMultiTurn((request, n) => {
    requests.push(request);
    const actions = [
      { action: "list" },
      { action: "hide", ref: "allowed" },
      { action: "read", ref: "allowed", offset: 900, limit: 6 },
      { action: "restore", ref: "allowed" },
      { action: "read", ref: "stale" },
    ];
    return actions[n] ? call("context", actions[n]) : done;
  });
  const events = await Array.fromAsync(
    nessi({
      provider,
      store,
      input: "inspect",
      context: { maxToolResultChars: 200, meter: { context: true } },
      tools: [context()],
    }),
  );
  expect(requests[0]?.messages[2]).toMatchObject({ result: expect.stringContaining("omitted") });
  expect(requests[2]?.messages[2]).toMatchObject({ result: { hidden: true, ref: "allowed" } });
  expect(requests[4]?.messages[2]).toMatchObject({ result: expect.stringContaining("omitted") });
  expect(JSON.stringify(requests)).not.toContain("SECRET");
  expect(JSON.stringify(requests)).toContain("estimatedInputTokens");
  expect(JSON.stringify(requests)).not.toContain("elapsedMs");
  const results = events.filter((e) => e.type === "tool_execution_end");
  expect(results[2]).toMatchObject({ result: { text: "marker" } });
  expect(results[4]?.isError).toBe(true);
  expect((await store.load())[2]?.message).toMatchObject({ result: "SECRET" });
  expect(JSON.stringify(store.history())).not.toContain("estimatedInputTokens");
});

it("queues agent compaction once after the tool batch, keeps the system prompt stable", async () => {
  const store = await previousExchange();
  const provider = mockProviderMultiTurn((req, n) => {
    expect(req.systemPrompt).toBe("stable");
    return n < 2 ? call("context", { action: "compact", focus: "goals" }) : done;
  });
  const seen: string[] = [];
  const events = await Array.fromAsync(
    nessi({
      store,
      provider,
      tools: [context()],
      input: "please compact",
      systemPrompt: "stable",
      context: {
        meter: true,
        compaction: (ctx) => {
          seen.push(ctx.reason + " " + ctx.focus);
          return summarySettings();
        },
      },
    }),
  );
  expect(seen).toEqual(["agent goals"]);
  expect(events.at(-1)).toMatchObject({ reason: "stop" });
  expect(events.findIndex((e) => e.type === "compaction_start")).toBeGreaterThan(
    events.findIndex((e) => e.type === "turn_end"),
  );
  expect((await store.load())[0]?.kind).toBe("summary");
  expect(events.filter((e) => e.type === "tool_execution_end")[1]?.isError).toBe(true);
});

it("resumes a discovered tool after restart, persists the reference and counts only billed attempts", async () => {
  const memory = memoryStore();
  await memory.append({ role: "user", content: ["go"] });
  await memory.append({
    role: "assistant",
    content: [{ type: "tool_call", name: "load_tools", id: "a", args: { names: ["check"] } }],
  });
  await memory.append({
    role: "tool_result",
    name: "load_tools",
    callId: "a",
    result: { loaded: ["check"] },
  });
  await memory.append({
    role: "assistant",
    content: [{ type: "tool_call", name: "check", id: "b", args: {}, replay: "safe" }],
  });
  const tool = defineTool({
    name: "check",
    description: "check",
    inputSchema: z.object({}),
    replay: "safe",
  }).server(async () => "OK");
  let ref: string | undefined;
  const events = await Array.fromAsync(
    nessi({
      store: {
        ...memory,
        append: async (message, options) => {
          if (message.role === "tool_result") ref = options?.ref;
          await memory.append(message, options);
        },
      },
      tools: toolDiscovery([tool]),
      provider: mockProviderMultiTurn(() => [
        { type: "text", delta: "ok" },
        { type: "usage", usage: { input: 1, output: 1, total: 2, cost: { amount: 1, currency: "EUR" } } },
      ]),
    }),
  );
  expect(events.find((e) => e.type === "tool_execution_end")).toMatchObject({ result: "OK" });
  expect(ref).toBeString();
  expect(events.at(-1)).toMatchObject({ reason: "stop", aggregate: { usage: { cost: { amount: 1 } } } });
});

it("does not carry a context read into a later loop past a historical projection", async () => {
  const store = memoryStore();
  await store.append({ role: "user", content: ["task"] });
  await store.append({
    role: "assistant",
    content: [{ type: "tool_call", id: "c", name: "fetch", args: {} }],
  });
  await store.append(
    {
      role: "tool_result",
      name: "fetch",
      callId: "c",
      result: "full-only",
      historicalResult: { originLoopId: "one", value: "short" },
    },
    { ref: "source" },
  );
  const run = async (loopId: string) => {
    const requests: ProviderRequest[] = [];
    const provider = mockProviderMultiTurn((req, n) => {
      requests.push(req);
      return n === 0 ? call("context", { action: "read", ref: "source" }) : done;
    });
    await Array.fromAsync(nessi({ provider, store, tools: [context()], input: "read", loopId }));
    return requests;
  };
  expect(JSON.stringify((await run("one"))[1])).toContain('"text":"full-only"');
  const later = await run("two");
  expect(JSON.stringify(later)).not.toContain("full-only");
  expect(JSON.stringify(later[1])).toContain('"text":"short"');
});

it("rebinds discovery after a summary drops the load, resolving permissions only once", async () => {
  const store = await previousExchange();
  await store.append({
    role: "assistant",
    content: [{ type: "tool_call", id: "c", name: "load_tools", args: { names: ["get_time"] } }],
  });
  await store.append({
    role: "tool_result",
    callId: "c",
    name: "load_tools",
    result: { loaded: ["get_time"] },
  });
  let resolutions = 0;
  let names: string[] = [];
  const events = await Array.fromAsync(
    nessi({
      provider: mockProviderMultiTurn((req) => {
        names = req.tools?.map((t) => t.name) ?? [];
        return done;
      }),
      input: "continue",
      store,
      context: { compaction: summarySettings, compactionThreshold: 0.0001 },
      tools: () => {
        resolutions++;
        return toolDiscovery([getTime()]);
      },
    }),
  );
  expect(events.at(-1)).toMatchObject({ reason: "stop" });
  expect((await store.load())[0]?.kind).toBe("summary");
  expect(resolutions).toBe(1);
  expect(names).toEqual(["search_tools", "load_tools"]);
});

it("binds a discovered context tool to the caller's store", async () => {
  const events = await Array.fromAsync(
    nessi({
      input: "inspect",
      store: memoryStore(),
      tools: toolDiscovery([context()]),
      provider: mockProviderMultiTurn(
        (_, n) =>
          [call("load_tools", { names: ["context"] }), call("context", { action: "list" })][n] ?? done,
      ),
    }),
  );
  expect(events.filter((e) => e.type === "tool_execution_end").at(-1)).toMatchObject({
    result: { total: 1, results: [{ name: "load_tools" }] },
  });
});
