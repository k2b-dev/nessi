import { afterEach, expect, test } from "bun:test";
import { complete, openAICompatible, openAICompatibleTranscription, systemOneDecision, type CostReader } from "../../../src/ai/index.js";
import type { LoopTurnAggregate } from "../../../src/types.js";
import { cloneUsage, mergeUsage, aggregateFromTurns } from "../../../src/aggregates.js";
import { completionStream, stubFetch } from "../helpers/fixtures.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const config = { baseURL: "https://example.test/v1", name: "test", model: "model" };
const readCost: CostReader = raw => typeof raw.units === "number" ? { amount: raw.units / 1000, currency: "GBP" } : undefined;
const chat = (reader?: CostReader) => complete(openAICompatible({ ...config, readCost: reader }), { messages: [] });

test("costs are opt-in and cache writes are subsets of the prompt", async () => {
  for (const key of ["created_cache_tokens", "cache_write_tokens", "cache_creation_tokens"]) {
    stubFetch(() => completionStream({
      choices: [{ message: { content: "ok" } }],
      usage: { units: 15, cost: 50, prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3, [key]: 5 } },
    }));
    expect((await chat()).usage).not.toHaveProperty("reportedCost");
    expect((await chat(readCost)).usage).toEqual({
      input: 10, output: 2, total: 12, cacheRead: 3, cacheWrite: 5, reportedCost: { amount: 0.015, currency: "GBP" },
    });
  }
});

test("ignore invalid accounting metadata and broken readers without retrying", async () => {
  stubFetch(() => completionStream({
    choices: [{ message: { content: "ok" } }],
    usage: {
      prompt_tokens: 10, completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: -1, created_cache_tokens: 1.5 },
      completion_tokens_details: { reasoning_tokens: -1 },
    },
  }));
  for (const reader of [
    () => { throw Error("unavailable"); },
    () => ({ amount: NaN, currency: "USD" }),
    () => ({ amount: -1, currency: "EUR" }),
    () => ({ amount: 1, currency: "" }),
  ]) expect((await chat(reader)).usage).toEqual({ input: 10, output: 2, total: 12 });
});

test("decision and file transcription read costs from their raw usage, including zero", async () => {
  const options = { ...config, readCost };
  stubFetch(() => Response.json({ answers: { flag: { type: "noul", noul: 1 } }, usage: { input_tokens: 4, units: 0 } }));
  const result = await systemOneDecision("model", options).decide({
    state: "text", questions: { flag: { type: "noul", instructions: "yes?" } },
  });
  expect(result.usage.reportedCost).toEqual({ amount: 0, currency: "GBP" });
  stubFetch(() => Response.json({ text: "hello", usage: { units: 100 } }));
  const file = new Blob(["hello"]);
  expect(await openAICompatibleTranscription("model", options).transcribe({ file }))
    .toEqual({ text: "hello", usage: { input: 0, output: 0, total: 0, reportedCost: { amount: 0.1, currency: "GBP" } } });
  expect(await openAICompatibleTranscription("model", config).transcribe({ file })).toEqual({ text: "hello" });
});

test("cost aggregates require complete coverage and one currency, preserve independent counters and clone amounts", () => {
  const usage = { input: 10, output: 2, total: 12, cacheWrite: 4, cost: { amount: 0.2, currency: "EUR" } };
  const cloned = cloneUsage(usage)!;
  cloned.cost!.amount = 1;
  expect(mergeUsage(usage, usage)).toEqual({ input: 20, output: 4, total: 24, cacheWrite: 8, cost: { amount: 0.4, currency: "EUR" } });
  const mixed = mergeUsage(usage, { ...usage, cost: { amount: 2, currency: "USD" } });
  expect(mixed?.cost).toBeUndefined();
  expect(mergeUsage(mixed, usage)?.cost).toBeUndefined();
  const turn: LoopTurnAggregate = { message: { role: "assistant", content: [] }, toolCalls: [], stopReason: "stop" };
  expect(aggregateFromTurns([{ ...turn, usage }, turn]).usage?.cost).toBeUndefined();
});
