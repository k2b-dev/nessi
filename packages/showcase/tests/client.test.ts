import { expect, test } from "bun:test";
import { catalog } from "./fixtures";
const models = catalog.chat;
import { conversation, decodeAnswer, type Turn } from "../src/stream";

const done = { type: "done", truncated: false, elapsedMs: 42 } as const;

async function collect(response: Response) {
  const events = [];
  for await (const event of decodeAnswer(response)) events.push(event);
  return events;
}

test("NDJSON survives split Unicode and multiple lines per chunk", async () => {
  const hello = { type: "text", text: "See 🌊\n" } as const;
  const data = new TextEncoder().encode([hello, done].map((e) => JSON.stringify(e) + "\n").join(""));
  const split = data.indexOf(0xf0) + 1;
  const response = new Response(
    new ReadableStream({
      start(stream) {
        stream.enqueue(data.slice(0, split));
        stream.enqueue(data.slice(split));
        stream.close();
      },
    }),
  );
  expect(await collect(response)).toEqual([hello, done]);
});

test("translate quota, timeout, malformed JSON and premature end into visible errors", async () => {
  await expect(collect(Response.json({ reason: "minute" }, { status: 429 }))).rejects.toThrow("Minute");
  await expect(collect(new Response('{"type":"error","reason":"minute"}\n'))).rejects.toThrow("in a minute");
  await expect(collect(new Response('{"type":"error","reason":"budget"}\n'))).rejects.toThrow("midnight UTC");
  await expect(collect(new Response('{"type":"error","reason":"timeout"}\n'))).rejects.toThrow("Time limit");
  await expect(collect(new Response("invalid\n"))).rejects.toThrow("Incomplete response");
  await expect(collect(new Response('{"type":"text","text":"Hi"}\n'))).rejects.toThrow(
    "Connection interrupted",
  );
});

import { estimate, protocol, requestSchema, types } from "../models";
import { demo, options, connection } from "../src/playground";

test("chat context keeps the last five completed pairs and excludes other runs", () => {
  const turn: Turn = {
    request: { kind: "chat", ...demo("chat"), maxTokens: 1024, model: models[0].id },
    model: models[0],
    text: "A",
    done,
  };
  const turns: Turn[] = Array.from({ length: 6 }, (_, i) => ({
    ...turn,
    request: { ...turn.request, prompt: String(i) },
  }));
  turns[1].request.kind = "agent";
  turns.push(
    { ...turn, done: undefined, error: "Stopped" },
    { ...turn, done: { ...done, truncated: true } },
    { ...turn, request: { ...turn.request, kind: "plain" } },
  );
  const pairs = conversation(turns).history;
  expect(pairs).toHaveLength(5);
  expect(pairs[0]).toEqual({ question: "1", answer: "A" });
  expect(pairs.at(-1)?.question).toBe("5");
});

test("every demo has valid defaults", () => {
  expect(options.generate[0]).toBe("structured");
  for (const kind of types) {
    const fields = demo(kind);
    if (protocol(kind) === "audio") fields.prompt = "audio";
    const input = { kind, ...fields, model: catalog[protocol(kind)][0].id, maxTokens: 1024 };
    expect(requestSchema.safeParse({ ...input, history: [] }).success).toBe(true);
  }
});

test("saved profiles omit keys and only allow clean HTTPS endpoints", () => {
  const value = {
    id: "test",
    alias: "Example",
    group: "chat",
    model: models[0],
    apiKey: "private",
    baseURL: "https://example.test/v1",
  };
  expect(connection.parse(value)).not.toHaveProperty("apiKey");
  for (const url of [
    "https://user@example.test/",
    "https://example.test/v1?q=demo",
    "http://example.test",
    "invalid",
  ]) {
    expect(connection.safeParse({ ...value, baseURL: url }).success).toBe(false);
  }
});
test("estimates distinguish unavailable usage from a zero charge", () => {
  const rates = { input: 1, output: 2, second: 0.01 };
  expect(estimate(rates, {})).toBeUndefined();
  expect(estimate(rates, { ...done, seconds: 4 })).toBe(0.04);
  expect(estimate(rates, { ...done, input: 2, output: 3 })).toBe(0.000008);
  expect(estimate(rates, { ...done, input: 0, output: 0 })).toBe(0);
});

import { contextUsage } from "../models";
import { acceptedSummary } from "../src/stream";
import { prefs } from "../src/playground";
import { attachmentInput, readFiles } from "../src/attachments";

test("compaction keeps the newest full exchange and skips failed turns without changing visible history", () => {
  const turns: Turn[] = Array.from({ length: 8 }, (_, i) => ({
    request: { ...demo("chat"), kind: "chat", model: models[0].id, maxTokens: 1024, prompt: String(i) },
    model: models[0],
    text: "Reply " + i,
    done,
  }));
  turns.push({ ...turns[0], done: undefined, error: "Stopped" });
  const demoContext = conversation(turns);
  expect(demoContext.omitted).toBe(3);
  expect(demoContext.history).toHaveLength(5);
  const all = conversation(turns, undefined, true);
  expect(all.history).toHaveLength(8);
  const summary = acceptedSummary(" Plan ", done, all.through);
  expect(conversation(turns, summary).history).toEqual([{ question: "7", answer: "Reply 7" }]);
  expect(turns).toHaveLength(9);
  expect(contextUsage([], summary.text, "system", "prompt")).toBeGreaterThan(0);
  for (const output of ["  ", "a".repeat(4001)]) expect(() => acceptedSummary(output, done, 1)).toThrow();
  expect(() => acceptedSummary("cut", { ...done, truncated: true }, 1)).toThrow();
  expect(() => acceptedSummary("no finish", undefined, 1)).toThrow();
});

test("legacy preferences keep history and budget and drop the discontinued block flag", () => {
  const saved = prefs.parse({ month: "2026-01", spent: 1.2, budget: 10, block: true, local: false });
  expect(saved).toEqual({
    month: "2026-01",
    spent: 1.2,
    budget: 10,
    local: false,
    theme: "system",
    language: "browser",
    clock: true,
    contextTools: true,
    discovery: true,
    runtimeMeter: true,
    automatic: false,
    agentCompact: false,
    threshold: 0.85,
  });
});
test("dropped documents keep their order and image restrictions apply to the entire selection", async () => {
  const text = new File(["Hello"], "note.txt", { type: "text/plain" });
  const data = new File(["{}"], "data.JSON");
  expect(attachmentInput(await readFiles([text, data], "Text only")).document).toBe(
    "note.txt\nHello\n\ndata.JSON\n{}",
  );
  for (const image of [new File(["x"], "image", { type: "image/png" }), new File(["x"], "photo.JPG")]) {
    await expect(readFiles([text, image], "Text only")).rejects.toThrow("Text only");
  }
  await expect(readFiles([text, new File(["x"], "archive.zip")])).rejects.toThrow("Choose a PNG");
  await expect(readFiles([new File([], "empty.txt")])).rejects.toThrow("non-empty");
});

test("attachment input separates text and image blocks and refuses oversized documents", () => {
  const image = { type: "file", mediaType: "image/jpeg", data: "/9j/" } as const;
  expect(
    attachmentInput([
      { name: "a.jpg", body: image },
      { name: "file.txt", body: "Words" },
    ]),
  ).toEqual({ document: "file.txt\nWords", images: [image] });
  expect(() => attachmentInput([{ name: "file.txt", body: "X".repeat(8000) }])).toThrow();
});

import { recordingPCM, withTranscript } from "../src/audio";
import { modes, sampleRate } from "../models";
import { modeFor, transcriptionLanguage } from "../src/playground";

test("Agent replaces chat and voice tabs and keeps an edited draft intact", () => {
  expect(modes).toEqual(["agent", "generate", "decision"]);
  expect(modeFor("chat")).toBe("agent");
  expect(withTranscript("Please send", "this.")).toBe("Please send this.");
  expect(withTranscript("List:\n", "One")).toBe("List:\nOne");
  expect(withTranscript("", "Hello")).toBe("Hello");
});

test("dictation preserves pauses and quiet boundaries in one mono recording", () => {
  const samples = new Float32Array(sampleRate * 30);
  samples.fill(0.25, 0, sampleRate);
  samples.fill(-0.2, samples.length - sampleRate);
  const pcm = new Int16Array(recordingPCM(samples));
  expect(pcm.length).toBe(samples.length);
  expect(pcm[0]).toBe(8192);
  expect(pcm[sampleRate * 5]).toBe(0);
  expect(pcm.at(-1)).toBe(-6553);
  samples.fill(0);
  expect(() => recordingPCM(samples)).toThrow("No speech");
});
test("dictation uses the browser language unless explicitly overridden", () => {
  expect(transcriptionLanguage("browser", "de-AT")).toBe("de");
  expect(transcriptionLanguage("browser", "en-GB")).toBe("en");
  expect(transcriptionLanguage("de", "en-GB")).toBe("de");
  expect(transcriptionLanguage("auto", "de-DE")).toBeUndefined();
  expect(transcriptionLanguage("browser", "invalid")).toBeUndefined();
});
test("the clock preference survives reloads", () => {
  expect(
    prefs.parse({ month: "", spent: 0, budget: null, local: true, clock: false, language: "de" }),
  ).toMatchObject({ clock: false, language: "de" });
});

import { readAnswer } from "../src/stream";

test("a personal provider receives the request directly and failures never retry through the demo", async () => {
  const calls: string[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json();
      calls.push(new URL(req.url).pathname);
      if (req.headers.get("authorization") !== "Bearer test-only" || body.model !== "own-model")
        return new Response(null, { status: 400 });
      if (calls.length > 1) return new Response(null, { status: 401 });
      return new Response(
        'data: {"choices":[{"delta":{"content":"Direct"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const run = async () => {
    const chunks = [];
    for await (const chunk of readAnswer(
      { kind: "chat", ...demo("chat"), model: "own-model", maxTokens: 64, history: [] },
      new AbortController().signal,
      { baseURL: provider.url.href + "v1", apiKey: "test-only" },
    ))
      chunks.push(chunk);
    return chunks;
  };
  try {
    expect(await run()).toContainEqual({ type: "text", text: "Direct" });
    await expect(run()).rejects.toThrow("could not complete");
    expect(calls).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
  } finally {
    provider.stop(true);
  }
});

test("reject malformed stream events before they reach a saved conversation", async () => {
  for (const invalid of [
    { type: "done" },
    { ...done, total: -1 },
    { type: "text", text: 42 },
    { type: "decision", scores: [{ name: "A", probability: 2 }] },
    { type: "error", reason: "other" },
    null,
  ]) {
    const body = [invalid, done].map((value) => JSON.stringify(value) + "\n").join("");
    await expect(collect(new Response(body))).rejects.toThrow("Incomplete response");
  }
  await expect(collect(new Response("a".repeat(1_048_577)))).rejects.toThrow("Incomplete response");
});

import { load } from "../src/playground";
test("a broken record cannot hide other chats or reset privacy and budgets", () => {
  const turn = {
    request: { ...demo("chat"), kind: "chat", model: models[0].id, maxTokens: 100 },
    model: models[0],
    text: "A",
    done,
  };
  const records = new Map([
    ["history", JSON.stringify([{}, { id: "ok", updated: 123, turns: [turn] }])],
    ["profiles", "{"],
    ["prefs", JSON.stringify({ local: false, budget: 10, spent: 3, month: "2026-01" })],
  ]);
  const state = load((k) => records.get(k) ?? null);
  expect(state.skipped).toBe(true);
  expect([...state.unavailable]).toEqual(["profiles"]);
  expect(state.history.map((s) => s.id)).toEqual(["ok"]);
  expect(state.settings).toMatchObject({ local: false, budget: 10, spent: 3 });
});
test("unreadable preferences or history use temporary sessions", () => {
  for (const bad of ["prefs", "history"]) {
    const state = load((key) => (key === bad ? "invalid" : null));
    expect(state.settings.local).toBe(false);
    expect([...state.unavailable]).toEqual([bad]);
  }
  expect(load(() => null).settings.local).toBe(true);
});

import { untilAborted } from "../src/abort";
test("cancel pending media initialization even when the browser never settles", async () => {
  const controller = new AbortController();
  const pending = untilAborted(new Promise(() => {}), controller.signal);
  controller.abort(new Error("Canceled"));
  await expect(pending).rejects.toThrow("Canceled");
});
test("explain the agent limit when it runs out of turns", async () => {
  await expect(collect(new Response('{"type":"error","reason":"max_turns"}\n'))).rejects.toThrow(
    "turn limit",
  );
});

import { costReader, meter } from "../pricing";
test("cache rates apply only to their share of input and reasoning stays part of output", () => {
  const counts = { input: 100, output: 20, cacheRead: 60, cacheWrite: 10, reasoning: 15 };
  expect(estimate({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 2 }, counts)).toBe(96 / 1e6);
  expect(estimate({ input: 1, output: 2 }, counts)).toBe(140 / 1e6);
  expect(estimate({ input: 1, output: 2, cacheRead: 0 }, counts)).toBe(80 / 1e6);
  expect(estimate({ input: 1, output: 2 }, { ...counts, cacheWrite: 85 })).toBeUndefined();
});
test("reported prices take priority even at zero, no implicit unit or currency conversion", () => {
  const read = costReader({ field: "charge.total", unitsPerEuro: 100 })!;
  expect(read({ charge: { total: "12" } })).toBeUndefined();
  expect(read({ charge: { total: -1 } })).toBeUndefined();
  const billing = meter({ rates: { input: 2, output: 3, second: 1 } });
  billing.record(read({ charge: { total: 0 } }), { input: 900, output: 20 });
  expect(billing.total()).toEqual({ amount: 0, source: "reported" });
  billing.record({ amount: 35, currency: "USD" }, { seconds: 1 });
  expect(billing.total()).toEqual({ amount: 1, source: "mixed" });
  billing.record();
  expect(billing.total()).toBeUndefined();
});
