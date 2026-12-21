import { expect, test, jest } from "bun:test";
import type { Provider } from "@k2b/nessi/ai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { demoCallsPerMinute, maxAgentTurns, maxPairs, chunkSchema, requestSchema } from "../models";
import { answerBrowser } from "../server/actions";
import { catalog } from "./fixtures";
import { demoConfig, renderIndex } from "../server/config";
import { chat } from "../server/chat";
import { chatProvider } from "../execute";
import { createLimits, demoBudgets, network } from "../server/limits";

const pricedModels = (...ids: string[]) =>
  JSON.stringify(ids.map(id => ({ id, name: id, rates: { input: 1, output: 2 } })));

test("demo requires fallback rates for every model, even with cost reporting", () => {
  const base = { BASE_URL: "https://example.test", CHAT_MODELS: pricedModels("chat"), COST_FIELD: "cost", COST_UNITS_PER_EUR: "1" };
  for (const key of ["CHAT_MODELS", "DECISION_MODELS", "TRANSCRIPTION_MODELS"]) {
    const models = JSON.stringify([{ id: "ok", name: "OK", rates: { input: 1, output: 1, second: 1 } }, { id: "missing", name: "Missing" }]);
    expect(() => demoConfig({ ...base, [key]: models }, "fixture")).toThrow(key);
  }
  expect(() => demoConfig({ ...base, TRANSCRIPTION_MODELS: pricedModels("audio") }, "fixture")).toThrow("rates.second");
});

const now = 86400 * 10 + 500;
function slot(limits: ReturnType<typeof createLimits>, address: string, time = now) {
  const result = limits.take(address, time);
  if ("reason" in result) throw Error(result.reason);
  return result;
}

test("two simultaneous requests occupy both slots, even across a minute boundary", () => {
  const limits = createLimits(":memory:", 100, 100);
  const a = slot(limits, "a");
  slot(limits, "a");
  expect(limits.take("a", now + 60)).toMatchObject({ reason: "busy" });
  for (const address of ["b", "c", "d", "e"]) slot(limits, address);
  expect(limits.take("f", now)).toMatchObject({ reason: "busy" });
  a.release();
  slot(limits, "f");
  limits.close();
});

test("rolling minute spans midnight, daily spending resets at midnight", () => {
  const limits = createLimits(":memory:", 100);
  for (let i = 0; i < 2; i++) {
    const call = slot(limits, "a", now + i * 60);
    call.settle(0.01);
    call.release();
  }
  expect(limits.take("a", now + 1800)).toMatchObject({ reason: "day" });
  const midnight = 86400 * 11;
  for (let i = 0; i < demoCallsPerMinute; i++) {
    const call = slot(limits, "b", midnight - 1);
    call.settle(0.00005);
    call.release();
  }
  expect(limits.take("b", midnight)).toMatchObject({ reason: "minute" });
  slot(limits, "a", midnight);
  slot(limits, "b", midnight + 59);
  limits.close();
});

test("charges survive a restart and apply across clients", () => {
  const dir = mkdtempSync(tmpdir() + "/nessi-test-");
  try {
    const file = dir + "/quota.sqlite";
    const first = createLimits(file, 1);
    slot(first, "one").settle(0.01);
    first.close();
    const second = createLimits(file, 1);
    expect(second.take("two", now)).toMatchObject({ reason: "budget" });
    slot(second, "two", now + 86400);
    second.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

const demoGateway = { access: { apiKey: "unused", baseURL: "https://upstream.test/v1" }, catalog };
const valid = { prompt: "Hi", model: catalog.chat[0].id, history: [] };
function request(data: object, origin = "https://demo.test", signal?: AbortSignal) {
  return new Request("https://demo.test/api/chat", {
    method: "POST",
    headers: { host: "demo.test", origin, "content-type": "application/json" },
    body: JSON.stringify({ ...valid, ...data }),
    signal,
  });
}
function mock(stream: Provider["stream"]) {
  return (model: string): Provider => ({ ...chatProvider(demoGateway.access, model), stream });
}

test("reject invalid requests before spending any budget", async () => {
  const limits = createLimits(":memory:", 1);
  const noCall = () => {
    throw Error("unexpected provider");
  };
  for (const data of [
    { model: "other" },
    { tools: [] },
    { prompt: " " },
    { prompt: "a".repeat(2001) },
    { history: [{ role: "system" }] },
    { history: Array(maxPairs + 1).fill({ question: "a", answer: "b" }) },
  ]) {
    expect((await chat(request(data), "a", limits, demoGateway, noCall)).status).toBe(400);
  }
  expect((await chat(request({}, "https://other.test"), "a", limits, demoGateway, noCall)).status).toBe(403);
  slot(limits, "a");
  limits.close();
});

test("use the model output allowance by default and reject oversized requests", async () => {
  const limits = createLimits(":memory:", 100, 100);
  const sent: (number | undefined)[] = [];
  const provider = mock(async function* (req) {
    sent.push(req.maxOutputTokens);
    yield* jsonReply("OK")(req);
  });
  const model = catalog.chat[1].id;
  for (const data of [{}, { model }, { model, maxTokens: 4096 }, { model, maxTokens: 256 }]) {
    const response = await chat(request(data), "a", limits, demoGateway, (_, id) => provider(id));
    expect(response.status).toBe(200);
    await response.text();
  }
  expect(sent).toEqual([1024, 4096, 4096, 256]);
  expect((await chat(request({ model, maxTokens: 4097 }), "a", limits, demoGateway)).status).toBe(400);
  limits.close();
});

test("preserve long context, hide thinking, and report only the last usage snapshot", async () => {
  const limits = createLimits(":memory:", 1);
  const history = [
    { question: "old", answer: "湖".repeat(5000) },
    { question: "last", answer: "answer" },
  ];
  let sent;
  const response = await chat(request({ history }), "a", limits, demoGateway, (_, id) =>
    mock(async function* (req) {
      sent = req;
      yield { type: "block_start", kind: "thinking", blockId: "a", index: 0 };
      yield { type: "block_delta", blockId: "a", delta: "hidden" };
      yield { type: "usage", usage: { input: 5, output: 1, total: 6 } };
      yield { type: "block_start", kind: "text", blockId: "b", index: 1 };
      yield { type: "block_delta", blockId: "b", delta: "Hallo!\n" };
      yield { type: "usage", finishReason: "max_tokens", usage: { input: 5, output: 5, total: 10 } };
    })(id),
  );
  const events = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events).toEqual([
    { type: "activity", activity: "thinking" },
    { type: "text", text: "Hallo!\n" },
    {
      type: "done",
      calls: 1,
      firstMs: expect.any(Number),
      input: 5,
      output: 5,
      total: 10,
      elapsedMs: expect.any(Number),
      truncated: true,
    },
  ]);
  expect(sent).toMatchObject({
    maxOutputTokens: 1024,
    messages: [
      { role: "user", content: ["old"] },
      { role: "assistant", content: [{ type: "text", text: history[0].answer }] },
      { role: "user", content: ["last"] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: ["Hi"] },
    ],
  });
  expect(limits.remaining("a")).toBe(10000);
  const paid = limits.take("b");
  if ("reason" in paid) throw Error(paid.reason);
  paid.settle(0.01);
  paid.release();
  const limited = await chat(request({}), "b", limits, demoGateway);
  expect(limited.status).toBe(429);
  expect(limited.headers.has("Retry-After")).toBe(true);
  limits.close();
});

test("disconnection aborts generation and releases capacity", async () => {
  const limits = createLimits(":memory:", 10);
  const controller = new AbortController();
  const response = await chat(request({}, undefined, controller.signal), "a", limits, demoGateway, (_, id) =>
    mock(async function* (req) {
      await new Promise((resolve) => req.signal?.addEventListener("abort", resolve, { once: true }));
      req.signal?.throwIfAborted();
    })(id),
  );
  controller.abort();
  expect(await response.text()).toBe("");
  slot(limits, "a");
  slot(limits, "a");
  limits.close();
});

test("an empty stream or provider exception never leaks provider details", async () => {
  const limits = createLimits(":memory:", 10);
  const empty = await chat(request({}), "a", limits, demoGateway, (_, id) => mock(async function* () {})(id));
  expect(await empty.json()).toEqual({ type: "error", reason: "empty" });
  const failed = await chat(request({}), "a", limits, demoGateway, (_, id) =>
    mock(async function* () {
      throw Error("internal");
    })(id),
  );
  expect(await failed.json()).toEqual({ type: "error", reason: "provider" });
  limits.close();
});

test("network quotas group IPv6 by /64 and normalize mapped IPv4", () => {
  expect(network("2001:db8:0:1::1")).toBe(network("2001:0db8:0:1:abcd::2"));
  expect(network("2001:db8:0:1::1")).not.toBe(network("2001:db8:0:2::1"));
  expect(network("::ffff:192.0.2.1")).toBe(network("192.0.2.1"));
  expect(network("192.0.2.2")).not.toBe(network("192.0.2.1"));
});

import { wav } from "../execute";

test("reject routing overrides, incompatible models and malformed PCM before counting a call", async () => {
  const limits = createLimits(":memory:", 5);
  const access = demoGateway;
  for (const fields of [
    { baseURL: "https://example.test" },
    { apiKey: "test" },
    { kind: "file", model: catalog.audio[0].id },
    { kind: "noul", instruction: "Yes?" },
    { kind: "choice", model: catalog.decision[0].id, instruction: "Pick", criteria: "A,A" },
  ]) {
    expect((await chat(request(fields), "local", limits, access)).status).toBe(400);
  }
  for (const size of [0, 5, 960002]) {
    const req = new Request("https://demo.test/api/chat", {
      method: "POST",
      body: new ArrayBuffer(size),
      headers: { "content-type": "application/octet-stream", "x-model": catalog.audio[0].id },
    });
    expect((await chat(req, "local", limits, access)).status).toBe(400);
  }
  expect(limits.remaining("local", now)).toBe(20000);
  limits.close();
});
test("WAV header describes 16 kHz mono signed PCM", async () => {
  const data = await wav(new Int16Array([1, -42]).buffer).arrayBuffer();
  const view = new DataView(data);
  expect(view.getUint32(24, true)).toBe(16000);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(40, true)).toBe(4);
  expect(view.getInt16(46, true)).toBe(-42);
});
function jsonReply(text: string): Provider["stream"] {
  return async function* () {
    yield { type: "block_start", kind: "text", blockId: "1", index: 0 };
    yield { type: "block_delta", blockId: "1", delta: text };
    yield { type: "block_end", blockId: "1", index: 0, block: { type: "text", text } };
    yield { type: "usage", finishReason: "stop", usage: { input: 4, output: 10, total: 14 } };
  };
}

test("validated JSON has usage and elapsed time but no streaming speed measurement", async () => {
  const limits = createLimits(":memory:", 1);
  const response = await chat(request({ kind: "structured" }), "a", limits, demoGateway, (_, id) =>
    mock(jsonReply('{"title":"Refund","summary":"Duplicate charge"}'))(id),
  );
  const done = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
  expect(done).toMatchObject({ type: "done", total: 14, elapsedMs: expect.any(Number) });
  expect(done).not.toHaveProperty("firstMs");
  limits.close();
});

test("a blocked JSON repair reports the actual quota and never makes a second model call", async () => {
  const limits = createLimits(":memory:", 1);
  let calls = 0;
  const response = await chat(request({ kind: "structured" }), "a", limits, demoGateway, (_, id) =>
    mock(async function* (req) {
      calls++;
      for await (const event of jsonReply("{}")(req)) {
        if (event.type === "usage") event.usage.reportedCost = { amount: 0.015, currency: "EUR" };
        yield event;
      }
    })(id),
  );
  expect(await response.json()).toEqual({ type: "error", reason: "budget" });
  expect(calls).toBe(1);
  limits.close();
});

test("follow-up calls consume the shared allowance and report the remaining budget", () => {
  const limits = createLimits(":memory:", 2);
  const a = slot(limits, "a", now);
  a.settle(0.01);
  expect(limits.remaining("b", now)).toBe(10000);
  expect(a.charge(now)).toBeUndefined();
  a.settle(0.012);
  expect(a.charge(now)).toMatchObject({ reason: "budget" });
  expect(limits.remaining("b", now)).toBe(0);
  a.release();
  limits.close();
});

test("concurrent calls can spend the last credit, then every follow-up is blocked", () => {
  const limits = createLimits(":memory:", 100, 2);
  try {
    const first = slot(limits, "a");
    expect(first.remainingFollowups()).toBe(demoCallsPerMinute - 1);
    first.settle(0.019999);
    const other = slot(limits, "a");
    expect(first.charge(now)).toBeUndefined();
    expect(limits.remaining("a", now)).toBe(1);
    other.settle(0.01);
    first.settle(0.01);
    expect(limits.remaining("a", now)).toBe(0);
    expect(first.charge(now)).toMatchObject({ reason: "day" });
    expect(limits.remaining("b", now)).toBe(20000);
  } finally {
    limits.close();
  }
});

test("startup validates daily limits independently of model prices", () => {
  expect(demoBudgets({})).toEqual({ daily: 100, network: 2 });
  for (const field of ["DAILY_CENTS", "NETWORK_DAILY_CENTS"]) {
    expect(() => demoBudgets({ [field]: " " })).toThrow(field);
    expect(() => demoBudgets({ [field]: "1" })).not.toThrow();
  }
});

test("demo forwards user instructions, summary and image content, with a fixed model and output cap", async () => {
  const limits = createLimits(":memory:", 5);
  const image = { type: "file", mediaType: "image/jpeg", data: "/9j/" };
  let sent;
  const res = await chat(
    request({ systemPrompt: "Short", summary: "Earlier", document: "file.txt\nHello", images: [image] }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        sent = req;
        yield { type: "block_start", kind: "text", blockId: "1", index: 0 };
        yield { type: "block_delta", blockId: "1", delta: "Okay" };
        yield { type: "usage", finishReason: "stop", usage: { input: 4, output: 1, total: 5 } };
      })(id),
  );
  expect(await res.text()).toContain("Okay");
  expect(sent).not.toHaveProperty("tools");
  expect(sent).toMatchObject({
    systemPrompt: expect.stringContaining("Short\nYou have no tools enabled"),
    messages: [
      { role: "assistant", content: [{ type: "text", text: "Earlier conversation summary:\nEarlier" }] },
      { role: "user", content: ["Hi\n\nfile.txt\nHello", image] },
    ],
  });
  for (const fields of [
    { maxTokens: 1025 },
    { systemPrompt: "X".repeat(4001) },
    { document: "A".repeat(8001) },
    { images: [image], model: catalog.chat[1].id },
    { images: [{ ...image, data: "!" }] },
    { compact: true },
  ]) {
    expect((await chat(request(fields), "a", limits, demoGateway)).status).toBe(400);
  }
  limits.close();
});
test("compaction accepts only an explicit normal stream finish and charges the same quota", async () => {
  const limits = createLimits(":memory:", 3, 3);
  for (const reason of ["max_tokens", undefined, "stop"] as const) {
    const response = await chat(
      request({
        compact: true,
        history: [
          { question: "A", answer: "B".repeat(120) },
          { question: "C", answer: "D" },
        ],
      }),
      "a",
      limits,
      demoGateway,
      (_, id) =>
        mock(async function* () {
          yield { type: "block_start", kind: "text", blockId: "1", index: 0 };
          yield { type: "block_delta", blockId: "1", delta: "Summary" };
          yield { type: "block_end", blockId: "1", index: 0, block: { type: "text", text: "Summary" } };
          yield { type: "usage", finishReason: reason, usage: { input: 7, output: 1, total: 8, reportedCost: { amount: 0.01, currency: "EUR" } } };
        })(id),
    );
    const events = (await response.text()).trim().split("\n");
    expect(JSON.parse(events.at(-1)!)).toMatchObject(
      reason === "stop" ? { type: "done", truncated: false } : { type: "error", reason: "compaction" },
    );
    expect(events.some((row) => JSON.parse(row).type === "summary")).toBe(reason === "stop");
  }
  expect((await chat(request({}), "b", limits, demoGateway)).status).toBe(429);
  limits.close();
});

test("the agent gets the bounded conversation, active summary and sample tool", async () => {
  const limits = createLimits(":memory:", 5);
  let sent;
  const history = [
    { question: "Country?", answer: "UK" },
    { question: "City?", answer: "London" },
  ];
  const response = await chat(
    request({ kind: "agent", summary: "Trip", history }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        sent = req;
        yield* jsonReply("Hello")(req);
      })(id),
  );
  expect(await response.text()).toContain("Hello");
  expect(sent).toMatchObject({
    messages: [
      { role: "assistant", content: [{ type: "text", text: "Earlier conversation summary:\nTrip" }] },
      { role: "user", content: ["Country?"] },
      { role: "assistant", content: [{ type: "text", text: "UK" }] },
      { role: "user", content: ["City?"] },
      { role: "assistant", content: [{ type: "text", text: "London" }] },
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ],
    systemPrompt: expect.stringContaining("Use only available tools"),
    tools: [expect.objectContaining({ name: "sample_orders" })],
  });
  limits.close();
});

test("the agent separates text and settles each reported price across a tool call", async () => {
  const limits = createLimits(":memory:", 2);
  let calls = 0;
  const response = await chat(request({ kind: "agent" }), "a", limits, demoGateway, (_, id) =>
    mock(async function* (req) {
      if (++calls > 1) {
        for await (const event of jsonReply("Here is the result.")(req)) {
          if (event.type === "usage") event.usage.reportedCost = { amount: 0.0000415, currency: "EUR" };
          yield event;
        }
        return;
      }
      yield { type: "block_start", kind: "text", blockId: "1", index: 0 };
      yield { type: "block_delta", blockId: "1", delta: "Checking." };
      yield { type: "block_end", blockId: "1", index: 0, block: { type: "text", text: "Checking." } };
      yield { type: "block_start", kind: "tool_call", blockId: "2", index: 1, callId: "c", name: "sample_orders" };
      yield {
        type: "block_end",
        blockId: "2",
        index: 1,
        block: { type: "tool_call", id: "c", name: "sample_orders", args: {} },
      };
      yield {
        type: "usage",
        finishReason: "tool_use",
        usage: { input: 4, output: 10, total: 14, reportedCost: { amount: 0.000123, currency: "EUR" } },
      };
    })(id),
  );
  const events = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(calls).toBe(2);
  expect(events.slice(0, 2)).toEqual([
    { type: "text", text: "Checking." },
    { type: "activity", activity: "tool" },
  ]);
  expect(
    events
      .filter((e) => e.type === "text")
      .map((e) => e.text)
      .join(""),
  ).toBe("Checking.\n\nHere is the result.");
  expect(events.at(-1).price.source).toBe("reported");
  expect(events.at(-1).price.amount).toBeCloseTo(0.0001645, 10);
  // 123 exact micro-euros plus 41.5 rounded up to 42.
  expect(limits.remaining("b")).toBe(19835);
  limits.close();
});

test("the demo passes the selected language through to one multipart transcription", async () => {
  const limits = createLimits(":memory:", 3);
  const languages: (FormDataEntryValue | null)[] = [];
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.formData();
      languages.push(body.get("language"));
      return Response.json({ text: "Das ist ein Test." });
    },
  });
  const transcribe = (language?: string) =>
    chat(
      new Request("https://demo.test/api/chat", {
        method: "POST",
        body: new Int16Array(16000),
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Model": catalog.audio[0].id,
          ...(language ? { "X-Language": language } : {}),
        },
      }),
      "local",
      limits,
      { ...demoGateway, access: { baseURL: endpoint.url.href } },
    );
  try {
    expect((await transcribe("invalid")).status).toBe(400);
    expect(await (await transcribe("de")).text()).toContain("Das ist ein Test.");
    expect(await (await transcribe()).text()).toContain("Das ist ein Test.");
    expect(languages).toEqual(["de", null]);
  } finally {
    endpoint.stop(true);
    limits.close();
  }
});

test("Whisper credentials and cost mapping stay on the transcription route", async () => {
  const limits = createLimits(":memory:", 100);
  const calls: string[] = [];
  const endpoint = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      calls.push(new URL(req.url).pathname + " " + req.headers.get("authorization"));
      return Response.json({ text: "OK", usage: { seconds: 1, cost_details: { total_cost_excl_tax: 13 } } });
    },
  });
  const base = { BASE_URL: endpoint.url.href + "chat", CHAT_MODELS: pricedModels("same"), TRANSCRIPTION_BASE_URL: endpoint.url.href + "voice/v1" };
  try {
    expect(() => demoConfig(base, "chat-only")).toThrow("TRANSCRIPTION");
    const gateway = demoConfig({
      ...base, TRANSCRIPTION_MODELS: '[{"id":"same","name":"Audio","rates":{"input":0,"output":0,"second":0.001}}]',
      TRANSCRIPTION_API_KEY: "audio-only", TRANSCRIPTION_COST_FIELD: "cost_details.total_cost_excl_tax",
      TRANSCRIPTION_COST_UNITS_PER_EUR: "1000000",
    }, "chat-only");
    expect(renderIndex("__DEMO_MODELS__", gateway.catalog)).not.toMatch(/audio-only|chat-only|127\.0\.0\.1/);
    const response = await chat(new Request("https://demo.test/api/chat", {
      method: "POST", body: new Int16Array(16000),
      headers: { "Content-Type": "application/octet-stream", "X-Model": "same" },
    }), "a", limits, gateway);
    expect(JSON.parse((await response.text()).trim().split("\n").at(-1)!)).toMatchObject({
      type: "done", price: { source: "reported", amount: 0.000013 }, calls: 1, seconds: 1,
    });
    expect(limits.remaining("a")).toBe(19987);
    expect(calls).toEqual(["/voice/v1/audio/transcriptions Bearer audio-only"]);
  } finally {
    endpoint.stop(true);
    limits.close();
  }
});

test("the deployment chooses defaults and the server only calls the configured chat models", async () => {
  const config = demoConfig({ BASE_URL: "https://other.test/v1", CHAT_MODELS: pricedModels("org/new", "second") }, "private");
  expect(config.catalog.chat.map((m) => m.id)).toEqual(["org/new", "second"]);
  expect(config.catalog.audio).toEqual([]);
  expect(config.catalog.decision).toEqual([]);
  const limits = createLimits(":memory:", 1);
  try {
    for (const input of [{}, { model: "org/new", kind: "noul", instruction: "Yes?" }])
      expect((await chat(request(input), "a", limits, config)).status).toBe(400);
    const routed: string[] = [];
    const res = await chat(request({ model: "org/new" }), "a", limits, config, (access, model) => {
      routed.push(access.baseURL, model);
      return mock(jsonReply("OK"))(model);
    });
    expect(await res.text()).toContain("OK");
    expect(routed).toEqual(["https://other.test/v1", "org/new"]);
  } finally {
    limits.close();
  }
});

test.each([
  { reported: true, charged: 1 },
  { reported: false, charged: 100 },
])("the decision gateway isolates credentials and charges the shared budget %j", async ({ reported, charged }) => {
  const limits = createLimits(":memory:", 100);
  const calls: string[] = [];
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      calls.push(new URL(req.url).pathname + " " + req.headers.get("authorization"));
      return Response.json({
        answers: { result: { type: "noul", noul: 0.8 } },
        usage: { input_tokens: 100, output_tokens: 0, cost: 1 },
      });
    },
  });
  jest.setSystemTime(new Date(now * 1000));
  try {
    const config = demoConfig({
      BASE_URL: endpoint.url.href + "chat",
      CHAT_MODELS: pricedModels("shared-id"),
      COST_FIELD: "cost",
      COST_UNITS_PER_EUR: "1",
      DECISION_BASE_URL: endpoint.url.href + "decision/v1",
      DECISION_API_KEY: "decision-fixture",
      ...(reported ? { DECISION_COST_FIELD: "cost", DECISION_COST_UNITS_PER_EUR: "1000000" } : {}),
      DECISION_MODELS: JSON.stringify([{ id: "shared-id", name: "Decision", rates: { input: 1, output: 0 } }]),
    }, "chat-fixture");
    expect(renderIndex("__DEMO_MODELS__", config.catalog)).not.toMatch(/fixture|127\.0\.0\.1/);
    const res = await chat(request({ kind: "noul", model: "shared-id", instruction: "Is this a greeting?" }), "a", limits, config);
    expect(await res.text()).toContain('"probability":0.8');
    expect(calls).toEqual(["/decision/v1/systemone Bearer decision-fixture"]);
    expect(limits.remaining("a")).toBe(20000 - charged);
    const chatKeys: (string | undefined)[] = [];
    const reply = await chat(request({ model: "shared-id" }), "a", limits, config, (access, model) => {
      chatKeys.push(access.apiKey);
      return mock(async function* () {})(model);
    });
    await reply.text();
    expect(chatKeys).toEqual(["chat-fixture"]);
  } finally {
    jest.useRealTimers();
    endpoint.stop(true);
    limits.close();
  }
});

test("configured capabilities restrict requests and the page contains only public model metadata", async () => {
  const config = demoConfig(
    {
      BASE_URL: "https://other.test/v1",
      CHAT_MODELS: JSON.stringify([
        {
          id: "plain",
          name: "</script>$&", rates: { input: 1, output: 2 },
          limits: { tools: false, json: false, vision: false, window: 4096, modelWindow: 65536, output: 200 },
        },
      ]),
      TRANSCRIPTION_MODELS: '[{"id":"voice","name":"Voice","rates":{"input":0,"output":0,"second":1}}]',
      DECISION_MODELS: pricedModels("classify"),
    },
    "private",
  );
  const encoded = renderIndex("__DEMO_MODELS__", config.catalog);
  expect(encoded).not.toMatch(/<|private|other\.test/);
  expect(JSON.parse(encoded)).toEqual(config.catalog);
  expect(config.catalog.chat[0].limits?.modelWindow).toBe(65536);
  expect(config.catalog.audio[0].id).toBe("voice");
  expect(config.catalog.decision[0].id).toBe("classify");
  const limits = createLimits(":memory:", 1);
  try {
    for (const fields of [{ kind: "agent" }, { kind: "structured" }, { maxTokens: 201 }])
      expect(
        (await chat(request({ model: "plain", maxTokens: 100, ...fields }), "a", limits, config)).status,
      ).toBe(400);
    slot(limits, "a");
  } finally {
    limits.close();
  }
});

test("startup refuses missing, duplicated or invalid model settings", () => {
  const base = { BASE_URL: "https://example.test/v1", CHAT_MODELS: pricedModels("chat") };
  for (const overrides of [
    { BASE_URL: "" },
    { BASE_URL: "http://example.test/v1" },
    { TRUST_PROXY: "yes" },
    { BASE_URL: "https://key@example.test" },
    { CHAT_MODELS: "" },
    { CHAT_MODELS: "same, same" },
    {
      CHAT_MODELS: JSON.stringify([
        { ...catalog.chat[0], limits: { ...catalog.chat[0].limits, modelWindow: 4096 } },
      ]),
    },
    { CHAT_MODELS: '[{"id":"a","name":"A","reasoningEffort":"typo"}]' },
    { TRANSCRIPTION_MODELS: '[{"id":"a","name":"A","reasoningEffort":"low"}]' },
    { TRANSCRIPTION_MODELS: "[bad" },
    { DECISION_MODELS: '[{"id":"a","name":"A","apiKey":"secret"}]' },
    { DECISION_MODELS: pricedModels("a"), DECISION_BASE_URL: "https://other.test/v1" },
    { DECISION_MODELS: pricedModels("a"), DECISION_API_KEY: "key" },
    { DECISION_MODELS: pricedModels("a"), DECISION_BASE_URL: "http://other.test/v1", DECISION_API_KEY: "key" },
    { DECISION_MODELS: pricedModels("a"), DECISION_BASE_URL: "https://other.test/v1", DECISION_API_KEY: "a\nb" },
    { DECISION_BASE_URL: "https://other.test/v1", DECISION_API_KEY: "key" },
    { DECISION_MODELS: pricedModels("a"), DECISION_COST_FIELD: "cost", DECISION_COST_UNITS_PER_EUR: "1000000" },
    { DECISION_MODELS: pricedModels("a"), DECISION_BASE_URL: "https://other.test/v1", DECISION_API_KEY: "key", DECISION_COST_FIELD: "cost" },
  ])
    expect(() => demoConfig({ ...base, ...overrides }, "unused")).toThrow();
});

test("a usage footer cannot undo a token cutoff", async () => {
  const limits = createLimits(":memory:", 1);
  try {
    const response = await chat(request({}), "a", limits, demoGateway, (_, id) =>
      mock(async function* () {
        yield { type: "block_start", kind: "text", blockId: "one", index: 0 };
        yield { type: "block_delta", blockId: "one", delta: "Partial" };
        yield { type: "usage", finishReason: "max_tokens", usage: { input: 1, output: 2, total: 3 } };
        yield { type: "usage", usage: { input: 1, output: 3, total: 4 } };
      })(id),
    );
    expect(JSON.parse((await response.text()).trim().split("\n").at(-1)!)).toMatchObject({
      type: "done",
      total: 4,
      truncated: true,
    });
  } finally {
    limits.close();
  }
});

test("enforce configured context windows before counting a call", async () => {
  const limits = createLimits(":memory:", 1);
  const models = {
    ...catalog,
    chat: [
      { ...catalog.chat[0], limits: { window: 200, output: 50, json: true, tools: true, vision: true } },
    ],
  };
  try {
    for (const extra of [
      { prompt: "q".repeat(900) },
      { systemPrompt: "s".repeat(900) },
      { images: [{ mediaType: "image/jpeg", data: "/9j/", type: "file" }] },
    ]) {
      expect(
        (
          await chat(
            request({ ...extra, maxTokens: 50 }),
            "a",
            limits,
            { ...demoGateway, catalog: models },
            () => {
              throw Error("unexpected provider");
            },
          )
        ).status,
      ).toBe(400);
    }
    slot(limits, "a");
  } finally {
    limits.close();
  }
});

test("canceling the response stops upstream work and frees the slot", async () => {
  const limits = createLimits(":memory:", 5);
  try {
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const response = await chat(request({}), "client", limits, demoGateway, (_, id) =>
      mock(async function* (req) {
        const signal = req.signal!;
        started.resolve();
        try {
          if (!signal.aborted)
            await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          signal.throwIfAborted();
        } finally {
          stopped.resolve();
        }
      })(id),
    );
    await started.promise;
    await response.body!.cancel();
    await stopped.promise;
    await Bun.sleep(0);
    slot(limits, "client");
    slot(limits, "client");
  } finally {
    limits.close();
  }
});

test("allow local development and reject unusable credentials at startup", () => {
  const env = { BASE_URL: "http://127.0.0.1:8080/v1", CHAT_MODELS: pricedModels("one") };
  expect(demoConfig(env, "key\n").access.apiKey).toBe("key");
  for (const key of ["", "  ", "first\nsecond"]) expect(() => demoConfig(env, key)).toThrow("API_KEY");
});

test("missing usage gets estimated counts without inventing a price", async () => {
  const limits = createLimits(":memory:", 1);
  try {
    const response = await chat(request({}), "a", limits, demoGateway, (_, id) =>
      mock(async function* () {
        yield { type: "block_start", kind: "text", blockId: "one", index: 0 };
        yield { type: "block_delta", blockId: "one", delta: "Hello" };
        yield { type: "usage", finishReason: "stop", usage: { input: 0, output: 0, total: 0 } };
      })(id),
    );
    const done = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
    expect(done.type).toBe("done");
    expect(done.input).toBeGreaterThan(0);
    expect(done.output).toBe(2);
    expect(done).not.toHaveProperty("price");
  } finally {
    limits.close();
  }
});

test("the proxy must preserve the public Host for browser requests", async () => {
  const limits = createLimits(":memory:", 1);
  try {
    const req = request({});
    req.headers.set("host", "127.0.0.1:3988");
    expect((await chat(req, "a", limits, demoGateway)).status).toBe(403);
    slot(limits, "a");
  } finally {
    limits.close();
  }
});

test("a long agent run saves the last turn for an answer and accepts the trace on follow-up", async () => {
  const limits = createLimits(":memory:", 100, 100);
  try {
    let calls = 0;
    const response = await chat(request({ kind: "agent" }), "a", limits, demoGateway, (_, id) =>
      mock(async function* (req) {
        const callId = "orders-" + ++calls;
        if (!req.tools?.length) return yield* jsonReply("Finished")(req);
        yield { type: "block_start", kind: "tool_call", blockId: callId, index: 0, callId, name: "sample_orders" };
        yield {
          type: "block_end",
          blockId: callId,
          index: 0,
          block: { type: "tool_call", id: callId, name: "sample_orders", args: {} },
        };
        yield { type: "usage", finishReason: "tool_use", usage: { input: 1, output: 2, total: 3 } };
      })(id),
    );
    const chunks = (await response.text()).trim().split("\n").map((row) => chunkSchema.parse(JSON.parse(row)));
    expect(chunks.at(-1)).toMatchObject({ type: "done", calls: maxAgentTurns });
    const tools = chunks.flatMap((c) => c.type === "tool" ? [c.tool] : []);
    expect(tools.length).toBe(maxAgentTurns - 1);
    expect(tools.length).toBeGreaterThan(20);
    const history = [{ question: "Analyze", answer: "Finished", tools }];
    expect(requestSchema.safeParse({ model: "vision", prompt: "Continue", history }).success).toBe(true);
  } finally {
    limits.close();
  }
});

test("rebuild the original dictation WAV from the PCM payload", async () => {
  const original = await Bun.file(import.meta.dir + "/launch-update.wav").arrayBuffer();
  expect(await wav(original.slice(44)).arrayBuffer()).toEqual(original);
});

import { Database } from "bun:sqlite";
test("settle once and keep unknown costs out of spending", () => {
  const limits = createLimits(":memory:", 1);
  try {
    const first = slot(limits, "a");
    expect(limits.remaining("b", now)).toBe(10000);
    first.settle(0.000125);
    first.settle(0);
    first.release();
    slot(limits, "b").release();
    expect(limits.remaining("a", now)).toBe(9875);
  } finally {
    limits.close();
  }
});

test("migrate historical one-cent calls in place and preserve settlements through restart", () => {
  const dir = mkdtempSync(tmpdir() + "/nessi-pricing-");
  try {
    const file = dir + "/quota.sqlite";
    const original = new Database(file, { create: true });
    original.run("CREATE TABLE calls (client TEXT NOT NULL, time INTEGER NOT NULL)");
    original.run("INSERT INTO calls VALUES ('legacy', ?)", [now]);
    original.close();
    const first = createLimits(file, 2);
    const a = slot(first, "a");
    a.settle(0.0005);
    a.release();
    first.close();
    const second = createLimits(file, 2);
    expect(second.remaining("b", now)).toBe(9500);
    second.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("concurrent calls settle against their own row and their original UTC day", () => {
  const limits = createLimits(":memory:", 1);
  const midnight = 86400 * 11;
  try {
    const a = limits.take("a", midnight - 1),
      b = limits.take("b", midnight - 1);
    if ("reason" in a || "reason" in b) throw Error();
    b.settle(0);
    const next = slot(limits, "c", midnight);
    a.settle(0.012);
    expect(limits.remaining("d", midnight)).toBe(10000);
    next.settle(0.0001);
    expect(limits.remaining("d", midnight)).toBe(9900);
  } finally {
    limits.close();
  }
});

test("charge the last snapshot for each schema attempt and combine reported and estimated prices", async () => {
  const limits = createLimits(":memory:", 1);
  const config = {
    ...demoGateway,
    catalog: { ...catalog, chat: [{ ...catalog.chat[0], rates: { input: 1, output: 1 } }] },
  };
  let calls = 0;
  try {
    const response = await chat(request({ kind: "structured" }), "a", limits, config, (_, id) =>
      mock(async function* (req) {
        calls++;
        yield {
          type: "usage",
          usage: { input: 4, output: 2, total: 6, reportedCost: { amount: 1, currency: "EUR" } },
        };
        const value = calls === 1 ? "{}" : '{"title":"OK","summary":"Hello"}';
        for await (const event of jsonReply(value)(req)) {
          if (event.type === "usage" && calls === 1) event.usage.reportedCost = { amount: 0.0001, currency: "EUR" };
          yield event;
        }
      })(id),
    );
    const done = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
    expect(calls).toBe(2);
    expect(done.price.source).toBe("mixed");
    expect(done.price.amount).toBeCloseTo(0.000114, 10);
    expect(limits.remaining("a")).toBe(9886);
    expect(limits.remaining("b")).toBe(9886);
  } finally {
    limits.close();
  }
});

test("optional cost mapping validates configuration and stays out of the public model list", () => {
  const env = { BASE_URL: "https://example.test/v1", CHAT_MODELS: pricedModels("one") };
  const mapping = { COST_FIELD: "billing.amount", COST_UNITS_PER_EUR: "1000000" };
  const config = demoConfig({ ...env, ...mapping }, "unused");
  expect(config.access.readCost?.({ billing: { amount: 126 } })).toEqual({
    amount: 0.000126,
    currency: "EUR",
  });
  expect(JSON.stringify(config.catalog)).not.toContain("billing");
  for (const changes of [
    { COST_FIELD: "cost" },
    { ...mapping, COST_FIELD: "." },
    { ...mapping, COST_UNITS_PER_EUR: "0" },
  ])
    expect(() => demoConfig({ ...env, ...changes }, "unused")).toThrow("COST_FIELD");
});

const config = {
  context: true,
  discovery: true,
  meter: true,
  automatic: true,
  agent: false,
  threshold: 0.1,
  prompt: "Keep order IDs",
  model: "text",
};
const previous = [{ question: "Keep these notes", answer: "Order #12. ".repeat(310) }];
test.each([
  { manual: true, keepRecentRatio: 0.2, count: 1 },
  { manual: true, keepRecentRatio: 0, count: 2 },
  { manual: false, keepRecentRatio: 0.2, count: 1 },
  { manual: false, keepRecentRatio: 0, count: 3 },
])("the server reports the retained history boundary for %j", async ({ manual, keepRecentRatio, count }) => {
  const limits = createLimits(":memory:", 10, 10);
  const history = [...previous, { question: "Second", answer: "Second answer" }, { question: "Third", answer: "Third answer" }];
  try {
    const response = await chat(
      request({
        kind: manual ? "chat" : "agent",
        compact: manual || undefined,
        history,
        context: { ...config, keepRecentRatio },
      }),
      "a", limits, demoGateway, (_, id) => mock(jsonReply("Summary"))(id),
    );
    const rows = (await response.text()).trim().split("\n").map((row) => chunkSchema.parse(JSON.parse(row)));
    expect(rows.find((row) => row.type === "summary")).toMatchObject({ count });
    expect(rows.at(-1)).toMatchObject({ type: "done", compaction: { applied: true } });
  } finally {
    limits.close();
  }
});

test("chat and compaction send each model's configured reasoning effort to the gateway", async () => {
  const limits = createLimits(":memory:", 10, 10);
  const calls: unknown[] = [];
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      calls.push(await req.json());
      const chunk = { choices: [{ index: 0, delta: { content: "Order #12" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    const gateway = demoConfig(
      {
        BASE_URL: endpoint.url.href,
        CHAT_MODELS: JSON.stringify([
          { id: "vision", name: "Vision", rates: { input: 1, output: 2 }, reasoningEffort: "low" },
          { id: "text", name: "Text", rates: { input: 1, output: 2 }, reasoningEffort: "minimal" },
          { id: "plain", name: "Default", rates: { input: 1, output: 2 } },
        ]),
      },
      "unused",
    );
    expect((await chat(request({ reasoningEffort: "max" }), "a", limits, gateway)).status).toBe(400);
    const res = await chat(request({ kind: "agent", history: previous, context: config }), "a", limits, gateway);
    expect(await res.text()).toContain('"type":"summary"');
    await (await chat(request({ model: "plain" }), "a", limits, gateway)).text();
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ model: "text", reasoning_effort: "minimal" });
    expect(calls[1]).toMatchObject({ model: "vision", reasoning_effort: "low" });
    expect(calls[2]).not.toHaveProperty("reasoning_effort");
  } finally {
    endpoint.stop(true);
    limits.close();
  }
});

test("summary provider is allowlisted, isolated from tools and metered separately", async () => {
  const limits = createLimits(":memory:", 10, 4);
  const gateway = {
    ...demoGateway,
    catalog: {
      ...catalog,
      chat: catalog.chat.map((m, i) => ({ ...m, rates: { input: i + 1, output: i + 1 } })),
    },
  };
  const unknown = await chat(request({ context: { ...config, model: "unknown" } }), "a", limits, gateway);
  expect(unknown.status).toBe(400);
  const calls: string[] = [];
  const response = await chat(
    request({ kind: "agent", history: previous, context: config }),
    "a",
    limits,
    gateway,
    (_, id) =>
      mock(async function* (req) {
        calls.push(id);
        if (id === "text") {
          expect(req.tools).toBeUndefined();
          expect(req.systemPrompt).toContain("Keep order IDs");
          expect(req.maxOutputTokens).toBe(1024);
          yield* jsonReply("Order #12")(req);
        } else {
          expect(req.systemPrompt).not.toContain("Keep order IDs");
          expect(req.tools?.map((t) => t.name)).toEqual([
            "search_tools",
            "load_tools",
          ]);
          expect(JSON.stringify(req.messages)).not.toContain("Keep these notes");
          expect(JSON.stringify(req.messages)).toContain("Order #12");
          yield* jsonReply("Done")(req);
        }
      })(id),
  );
  const chunks = (await response.text())
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  expect(calls).toEqual(["text", "vision"]);
  expect(chunks[1]).toMatchObject({ type: "summary", count: 1, text: "Order #12" });
  expect(chunks.at(-1)).toMatchObject({
    type: "done",
    calls: 2,
    total: 28,
    compaction: { tokens: 14, model: "Text", applied: true },
  });
  expect(chunks.at(-1).price.amount).toBeCloseTo(0.000042, 10);
  expect(limits.remaining("a")).toBe(39958);
  limits.close();
});

test("reject malformed tool history and never execute submitted calls", async () => {
  const limits = createLimits(":memory:", 2);
  const record = { name: "sample_orders", ref: "abc", args: "{}", result: "old", hidden: true, error: false };
  const body = (tools: unknown[]) =>
    request({ kind: "agent", history: [{ question: "q", answer: "a", tools }] });
  for (const tools of [[record, record], [{ ...record, name: "shell" }], [{ ...record, args: "not JSON" }]]) {
    expect((await chat(body(tools), "a", limits, demoGateway)).status).toBe(400);
  }
  const response = await chat(body([record]), "a", limits, demoGateway, (_, id) =>
    mock(async function* (req) {
      expect(req.messages[2]).toMatchObject({ role: "tool_result", result: { hidden: true, ref: "abc" } });
      yield* jsonReply("ok")(req);
    })(id),
  );
  expect(await response.text()).toContain('"calls":1');
  expect(limits.remaining("a")).toBe(20000);
  limits.close();
});

test.each([[1, 2], [2, 1]])("allow summary and tools while there is credit at %i shared and %i network cents", async (daily, network) => {
  const limits = createLimits(":memory:", daily, network);
  const calls: string[] = [];
  const response = await chat(
    request({ kind: "agent", history: previous, context: config }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        calls.push(id);
        yield* jsonReply("ok")(req);
      })(id),
  );
  const body = await response.text();
  expect(body).toContain('"type":"done"');
  expect(body).not.toContain('"toolsLimited":true');
  expect(calls).toEqual(["text", "vision"]);
  limits.close();
});

test("the stream continues across a recoverable context overflow", async () => {
  const limits = createLimits(":memory:", 4, 4);
  const calls: string[] = [];
  const response = await chat(
    request({ kind: "agent", history: previous, context: { ...config, threshold: 0.95 } }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        calls.push(id);
        if (calls.length === 1) {
          yield {
            type: "issue",
            issue: { kind: "provider_error", message: "overflow", retryable: false, contextOverflow: true },
          };
          return;
        }
        yield* jsonReply(id === "text" ? "Order #12" : "ok")(req);
      })(id),
  );
  const rows = (await response.text())
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  expect(calls).toEqual(["vision", "text", "vision"]);
  expect(rows.at(-1)).toMatchObject({
    type: "done",
    calls: 3,
    compaction: { applied: true, reason: "overflow" },
  });
  limits.close();
});

test("a failed automatic summary stops the progress indicator before the original chat continues", async () => {
  const limits = createLimits(":memory:", 4);
  const response = await chat(
    request({ kind: "agent", history: previous, context: config }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        if (id === "text") {
          yield { type: "usage", finishReason: "max_tokens", usage: { input: 8, output: 4, total: 12 } };
          return;
        }
        expect(JSON.stringify(req.messages)).toContain("Keep these notes");
        yield* jsonReply("OK")(req);
      })(id),
  );
  const rows = (await response.text())
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  expect(rows.slice(0, 3)).toMatchObject([
    { type: "compacting", active: true },
    { type: "compacting", active: false },
    { type: "text" },
  ]);
  expect(rows.at(-1)).toMatchObject({ type: "done", calls: 2, compaction: { applied: false } });
  limits.close();
});

test("restoring a chat keeps the context read reference without replaying its copy of hidden text", async () => {
  const limits = createLimits(":memory:", 5);
  const tools = [
    { name: "sample_orders", ref: "first", args: "{}", result: "full-only", hidden: true, error: false },
    {
      name: "context",
      ref: "read",
      args: '{"action":"read","ref":"first"}',
      result: '{"text":"full-only"}',
      hidden: false,
      error: false,
    },
  ];
  const response = await chat(
    request({ kind: "agent", history: [{ question: "read", answer: "ok", tools }] }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        expect(JSON.stringify(req.messages)).not.toContain("full-only");
        expect(req.messages[4]).toMatchObject({ result: { action: "read", ref: "first" } });
        yield* jsonReply("ok")(req);
      })(id),
  );
  expect(await response.text()).toContain('"calls":1');
  limits.close();
});

test.each([true, false])("an in-task summary reports its own cost and tool boundary (success %s)", async (success) => {
  const limits = createLimits(":memory:", 100, 100);
  const gateway = {
    ...demoGateway,
    catalog: { ...catalog, chat: catalog.chat.map((m) => ({ ...m, rates: { input: 1, output: 1 } })) },
  };
  let main = 0;
  const response = await chat(
    request({ kind: "agent", prompt: "x".repeat(1900), context: config }),
    "a",
    limits,
    gateway,
    (_, id) =>
      mock(async function* (req) {
        if (id === "text") {
          if (success) return yield* jsonReply("Clock read.")(req);
          yield { type: "issue", issue: { kind: "provider_error", message: "unavailable", retryable: true } };
          return;
        }
        if (++main === 3) return yield* jsonReply("OK")(req);
        const callId = "c" + main;
        yield { type: "block_start", kind: "tool_call", blockId: callId, index: 0, callId, name: "sample_orders" };
        yield {
          type: "block_end",
          blockId: callId,
          index: 0,
          block: { type: "tool_call", id: callId, name: "sample_orders", args: {} },
        };
        yield { type: "usage", finishReason: "tool_use", usage: { input: 1000, output: 10, total: 1010 } };
      })(id),
  );
  const rows = (await response.text()).trim().split("\n").map((row) => chunkSchema.parse(JSON.parse(row)));
  const result = rows.at(-1);
  if (success) {
    const first = rows.find((row) => row.type === "tool")!;
    expect(rows.find((row) => row.type === "summary")).toMatchObject({ count: 0, summarizedRefs: [first.tool.ref] });
    expect(result).toMatchObject({ type: "done", calls: 4, compaction: { applied: true, price: { amount: 0.000014 } } });
  } else {
    expect(result).toMatchObject({ type: "done", calls: 4, price: null, compaction: { applied: false } });
    if (result?.type === "done") expect(result.compaction).not.toHaveProperty("price");
    expect(limits.remaining("a")).toBe(997966);
  }
  limits.close();
});

test("oversized automatic summary is rejected before use while the chat continues", async () => {
  const limits = createLimits(":memory:", 10);
  const history = [{ question: "Original task", answer: "x".repeat(6000) }];
  const response = await chat(
    request({ kind: "agent", history, context: config }),
    "a",
    limits,
    demoGateway,
    (_, id) =>
      mock(async function* (req) {
        if (id === "text") return yield* jsonReply("y".repeat(4001))(req);
        expect(JSON.stringify(req.messages)).toContain("Original task");
        yield* jsonReply("OK")(req);
      })(id),
  );
  const rows = (await response.text())
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  expect(rows.at(-1)).toMatchObject({ type: "done", calls: 2, compaction: { applied: false } });
  expect(rows.some((r) => r.type === "summary")).toBe(false);
  limits.close();
});

test.each([10, 9, 5, 4, 1])(
  "the agent saves the last call for its answer with %i calls remaining",
  async (left) => {
    jest.setSystemTime(new Date(now * 1000));
    try {
      const limits = createLimits(":memory:", 100, 100);
      const calls: string[] = [];
      const gateway = (_: unknown, id: string) =>
        mock(async function* (req) {
          calls.push(id);
          if (id === "text") return yield* jsonReply("order 12")(req);
          if (!req.tools?.length) return yield* jsonReply("answer")(req);
          const callId = "c" + calls.length;
          yield {
            type: "block_start",
            kind: "tool_call",
            blockId: callId,
            index: 0,
            callId,
            name: "sample_orders",
          };
          yield {
            type: "block_end",
            blockId: callId,
            index: 0,
            block: { type: "tool_call", id: callId, name: "sample_orders", args: {} },
          };
          const input = left === 9 || left === 4 ? 1000 : 10;
          yield { type: "usage", finishReason: "tool_use", usage: { input, output: 2, total: input + 2 } };
        })(id);
      const run = () =>
        chat(
          request({ kind: "agent", history: previous, context: config }),
          "a",
          limits,
          demoGateway,
          gateway,
        );
      for (let i = 0; i < demoCallsPerMinute - left; i++) slot(limits, "a").release();
      const response = await run();
      const body = await response.text();
      expect(body).toContain('"text":"answer"');
      const result = JSON.parse(body.trim().split("\n").at(-1)!);
      expect(result.toolsLimited).toBe(true);
      expect(calls).toHaveLength(left);
      expect(calls.at(-1)).toBe("vision");
      const summaries = calls.filter((id) => id === "text").length;
      if (left === 1) expect(summaries).toBe(0);
      else {
        expect(calls[0]).toBe("text");
        expect(result.compaction).toMatchObject({ applied: true, tokens: 14 * summaries });
      }
      expect((await run()).status).toBe(429);
      limits.close();
    } finally {
      jest.useRealTimers();
    }
  },
);

test("network calls share a daily budget across requests and reconcile every step", () => {
  const limits = createLimits(":memory:", 100);
  try {
    expect(limits.remaining("a", now)).toBe(20000);
    const first = limits.take("a", now);
    if ("reason" in first) throw Error(first.reason);
    expect(limits.remaining("a", now)).toBe(20000);
    first.settle(0.000123);
    expect(limits.remaining("a", now)).toBe(19877);
    expect(first.charge(now)).toBeUndefined();
    first.settle(0.006);
    expect(first.charge(now)).toBeUndefined();
    expect(limits.remaining("a", now)).toBe(13877);
    expect(limits.remaining("b", now)).toBe(20000);
    first.release();
    // Even many small calls fit, subject to the rolling minute limit.
    for (let i = 1; i <= 40; i++) {
      const call = slot(limits, "a", now + i * 60);
      call.settle(0.00001);
      call.release();
    }
    expect(limits.remaining("a", now + 2400)).toBe(13477);
  } finally {
    limits.close();
  }
});


test("the browser can decline a live JavaScript call and the model receives exactly that decision", async () => {
  const limits = createLimits(":memory:", 10);
  const controller = new AbortController();
  let calls = 0;
  let received = "";
  const finishArgs = Promise.withResolvers<void>();
  try {
    const response = await chat(
      request({ kind: "agent", context: { ...config, model: "vision", discovery: false, javascript: true, automatic: false } },
        "https://demo.test", controller.signal),
      "a", limits, demoGateway, (_, id) => mock(async function* (req) {
        if (++calls > 1) {
          received = JSON.stringify(req.messages);
          return yield* jsonReply("Declined")(req);
        }
        const call = { id: "js", name: "run_javascript", args: { code: "return 42" } };
        expect(req.toolArgsPreview).toBe(true);
        for (const delta of ['{"code":"return ', '42"}']) {
          yield { type: "tool_args_delta", callId: call.id, name: call.name, delta };
        }
        await finishArgs.promise;
        yield { type: "block_start", kind: "tool_call", blockId: "js", index: 0, callId: call.id, name: call.name };
        yield { type: "block_end", blockId: "js", index: 0, block: { type: "tool_call", ...call } };
        yield { type: "usage", finishReason: "tool_use", usage: { input: 1, output: 2, total: 3 } };
      })(id),
    );
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    // Signal writing before the full call exists, once, with no argument fragments.
    expect(JSON.parse((await reader.read()).value!)).toEqual({ type: "activity", activity: "javascript" });
    finishArgs.resolve();
    const first = chunkSchema.parse(JSON.parse((await reader.read()).value!));
    if (first.type !== "javascript") throw Error("Expected an approval request");
    expect(first.code).toBe("return 42");
    expect(calls).toBe(1);
    const answer = new Request("https://demo.test/api/tool", {
      method: "POST", headers: { host: "demo.test", origin: "https://demo.test", "content-type": "application/json" },
      body: JSON.stringify({ id: first.id, result: { ok: false, error: "Declined by user" } }),
    });
    expect((await answerBrowser(answer,"a")).status).toBe(204);
    let output = "";
    for (;;) {
      const row = await reader.read();
      if (row.done) break;
      output += row.value;
    }
    expect(received).toContain("Declined by user");
    expect(received).not.toContain(first.id);
    expect(output).toContain('"error":true');
    expect(output).toContain('"calls":2');
    expect(calls).toBe(2);
  } finally {
    finishArgs.resolve();
    controller.abort();
    limits.close();
  }
});

test("tool discovery loads only authorized tools and restores them in the next request", async () => {
  const limits = createLimits(":memory:", 100, 100);
  const seen: string[][] = [];
  const base = ["search_tools", "load_tools"];
  const context = { ...config, automatic: false, javascript: true };
  try {
    const run = (extra: object) =>
      chat(request({ kind: "agent", context, ...extra }), "a", limits, demoGateway, (_, id) =>
        mock(async function* (req) {
          seen.push(req.tools?.map((t) => t.name) ?? []);
          if (seen.length > 1) return yield* jsonReply("OK")(req);
          const call = { id: "c", name: "load_tools", args: { names: ["sample_orders", "run_javascript"] } };
          yield { type: "block_start", kind: "tool_call", blockId: "c", index: 0, callId: "c", name: call.name };
          yield { type: "block_end", blockId: "c", index: 0, block: { type: "tool_call", ...call } };
          yield { type: "usage", finishReason: "tool_use", usage: { input: 1, output: 2, total: 3 } };
        })(id),
      );
    const [status, tool] = (await (await run({})).text()).split("\n");
    expect(JSON.parse(status)).toEqual({ type: "activity", activity: "tool" });
    const first = chunkSchema.parse(JSON.parse(tool));
    if (first.type !== "tool") throw Error("Missing load result");
    expect(first.tool.error).toBe(false);
    const history = [{ question: "q", answer: "a", tools: [first.tool] }];
    await (await run({ history })).text();
    await (await run({ history, context: { ...context, javascript: false } })).text();
    expect(seen).toEqual([
      base,
      [...base, "run_javascript", "sample_orders"],
      [...base, "run_javascript", "sample_orders"],
      [...base, "sample_orders"],
    ]);
  } finally {
    limits.close();
  }
});

test.each([
  { query: ["time", "javascript", "chart", "file"], text: "Done" },
  { query: "", text: "" },
])("catalog discovery and both artifacts work with %j", async ({ query, text }) => {
  const limits = createLimits(":memory:", 100, 100);
  const controller = new AbortController();
  const names = ["run_javascript"];
  const steps = [
    { name: "search_tools", args: { query } },
    { name: "load_tools", args: { names } },
    { name: "run_javascript", args: { code: 'plot.bar("UTC", {elapsed:42}); files.create("day-progress.json", "{}"); return 42' } },
  ];
  let calls = 0;
  try {
    const context = { ...config, automatic: false, javascript: true };
    const response = await chat(
      request({ kind: "agent", context }, "https://demo.test", controller.signal),
      "a", limits, demoGateway, (_, id) => mock(async function* (req) {
        const step = steps[calls++];
        if (step?.name === "load_tools") {
          const search = req.messages.find((m) => m.role === "tool_result" && m.name === "search_tools");
          // A truncated catalog reaches the model as a string instead of the full array.
          const matches = search?.role === "tool_result" && search.result;
          if (query === "") expect(matches).toBeArrayOfSize(3);
          else expect(matches).toEqual(expect.arrayContaining(names.map((name) => expect.objectContaining({ name }))));
        }
        if (!step || !req.tools?.some((tool) => tool.name === step.name)) return yield* jsonReply(text)(req);
        const callId = "c" + calls;
        yield { type: "block_start", kind: "tool_call", blockId: callId, index: 0, callId, name: step.name };
        yield { type: "block_end", blockId: callId, index: 0, block: { type: "tool_call", id: callId, ...step } };
        yield { type: "usage", finishReason: "tool_use", usage: { input: 1, output: 2, total: 3 } };
      })(id),
    );
    const tools: string[] = [];
    let last;
    for await (const line of response.body!.pipeThrough(new TextDecoderStream())) {
      const row = chunkSchema.parse(JSON.parse(line));
      if (row.type === "javascript") {
        const reply = new Request("https://demo.test/api/tool", {
          method: "POST",
          headers: { host: "demo.test", origin: "https://demo.test", "content-type": "application/json" },
          body: JSON.stringify({ id: row.id, result: { ok: true, value: "42", output: true } }),
        });
        expect((await answerBrowser(reply, "a")).status).toBe(204);
      }
      if (row.type === "tool" && !row.tool.error) tools.push(row.tool.name);
      last = row;
    }
    expect(tools).toEqual(steps.map((s) => s.name));
    expect(last).toMatchObject({ type: "done", calls: 4 });
  } finally {
    controller.abort();
    limits.close();
  }
});

test("an empty final answer at the minute cap explains the limit", async () => {
  jest.setSystemTime(new Date(now * 1000));
  const limits = createLimits(":memory:", 100, 100);
  try {
    for (let i = 0; i < demoCallsPerMinute - 1; i++) slot(limits, "a").release();
    const response = await chat(request({ kind: "agent" }), "a", limits, demoGateway, (_, id) =>
      mock(jsonReply(""))(id),
    );
    expect(await response.text()).toContain('"reason":"minute"');
  } finally {
    limits.close();
    jest.useRealTimers();
  }
});

test("a dispatched timeout before the first token charges input once, preflight failures stay unpriced", async () => {
  jest.setSystemTime(new Date(now * 1000));
  const limits = createLimits(":memory:", 100, 2);
  const gateway = {
    ...demoGateway,
    catalog: { ...catalog, chat: [{ ...catalog.chat[0], rates: { input: 1, output: 100 } }] },
  };
  try {
    for (const dispatched of [false, true]) {
      const response = await chat(request({ prompt: "word".repeat(300) }), "a", limits, gateway, (_, id) =>
        mock(async function* (req) {
          if (dispatched) req.onTransport?.({ startedAt: now * 1000 });
          yield { type: "issue", issue: { kind: "timeout", scope: "provider_first_byte", retryable: true, message: "timeout" } };
        })(id),
      );
      expect(await response.text()).toContain('"type":"error"');
      const spent = 20000 - limits.remaining("a", now);
      if (!dispatched) expect(spent).toBe(0);
      else {
        expect(spent).toBeGreaterThanOrEqual(300);
        expect(spent).toBeLessThan(600);
      }
    }
  } finally {
    limits.close();
    jest.useRealTimers();
  }
});

test("the preview CSP only allows its guarded bootstrap to start from markup", async () => {
  const html = await Bun.file(new URL("../public/preview.html", import.meta.url)).text();
  const bootstrap = html.split("<script>")[1]!.split("</script>")[0]!;
  const hash = new Bun.CryptoHasher("sha256").update(bootstrap).digest("base64");
  expect(html).toContain(`frame-src 'none'; script-src 'sha256-${hash}' 'unsafe-eval';`);
  expect(bootstrap).toContain("parent !== top");
});
