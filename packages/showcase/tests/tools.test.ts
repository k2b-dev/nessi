import { expect, test } from "bun:test";
import { loadedTools, toolCatalog, toolTokens } from "../agent";
import {
  chartInput,
  diffInput,
  fileInput,
  javascriptInput,
  contextConfig,
  systemFor,
  toolRecord,
  type Chunk,
} from "../models";
import { answerBrowser, askBrowser } from "../server/actions";

function reply(id: string, address = "network", origin = "https://demo.test", value = "42") {
  return answerBrowser(
    new Request("https://demo.test/api/tool", {
      method: "POST",
      headers: { origin, host: "demo.test", "content-type": "application/json" },
      body: JSON.stringify({ id, result: { ok: true, value } }),
    }),
    address,
  );
}

test("a tool result belongs to one open request on the same origin and network", async () => {
  const events: Chunk[] = [];
  const controller = new AbortController();
  const ask = (address = "network") => askBrowser(address, controller.signal, (chunk) => events.push(chunk), "return 42");
  const first = ask();
  const second = ask("second");
  try {
    expect(await ask()).toMatchObject({ ok: false });
    const [a, b] = events;
    if (a.type !== "javascript" || b.type !== "javascript") throw Error("No tool request");
    expect(a.id).not.toBe(b.id);
    expect((await reply(a.id, "network", "https://other.test")).status).toBe(403);
    expect((await reply(a.id, "other")).status).toBe(404);
    expect((await reply(a.id, "network", "https://demo.test", "1".repeat(4001))).status).toBe(400);
    expect((await reply(a.id)).status).toBe(204);
    expect(await first).toEqual({ ok: true, value: "42" });
    expect((await reply(a.id)).status).toBe(404);
    controller.abort(new Error("stop"));
    await expect(second).rejects.toThrow("stop");
    expect((await reply(b.id, "second")).status).toBe(404);
  } finally {
    controller.abort();
  }
});

test("pending approvals leave capacity for other demo requests and release it on abort", async () => {
  const stop = new AbortController();
  const ask = (address: string) => askBrowser(address, stop.signal, () => {}, "return 1");
  const pending = ["a", "b", "c"].map(ask);
  try {
    expect(await ask("d")).toMatchObject({ ok: false });
  } finally {
    stop.abort();
    await Promise.allSettled(pending);
  }
});

test("browser tools are individually enabled and only JavaScript needs a client response", () => {
  const settings = contextConfig.parse({
    context: false,
    discovery: false,
    meter: false,
    agent: false,
    automatic: false,
    threshold: 0.85,
    prompt: "",
  });
  expect(toolCatalog(settings)).toEqual([]);
  const tools = toolCatalog({ ...settings, javascript: true });
  expect(tools.map((tool) => tool.def.name)).toEqual([
    "run_javascript",
  ]);
  expect(tools.filter((tool) => tool.kind === "client").map((tool) => tool.def.name)).toEqual([
    "run_javascript",
  ]);
  expect(javascriptInput.safeParse({ code: "return 42\u202e" }).success).toBe(false);
  expect(tools[0].def.description).toContain("ui.render");
  expect(javascriptInput.safeParse({ code: "x".repeat(16000) }).success).toBe(true);
  expect(javascriptInput.safeParse({ code: "x".repeat(16001) }).success).toBe(false);
});

test("text artifacts keep their content and filename, with no paths or direction overrides", () => {
  const content = "x".repeat(16000);
  for (const name of [".gitignore", "app.ts", "script.sh", "README", "index.html"]) {
    const file = fileInput.parse({ name, content });
    const trace = toolRecord.parse({
      name: "create_file",
      args: JSON.stringify(file),
      result: "ok",
      error: false,
      hidden: false,
      ref: "file",
    });
    expect(JSON.parse(trace.args)).toEqual({ name, content });
  }
  for (const name of ["..", ".", "../file", "dir\\file", "a\u202eb", "a\u0000b"])
    expect(fileInput.safeParse({ name, content }).success).toBe(false);
  expect(fileInput.safeParse({ name: "test", content: content + "x" }).success).toBe(false);
  expect(chartInput.safeParse({ title: "Test", bars: [{ label: "a", value: Infinity }] }).success).toBe(
    false,
  );
  expect(diffInput.safeParse({ before: "", after: "a".repeat(8001) }).success).toBe(false);
});

import release from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { evaluate } from "../src/quickjs";

test("QuickJS runs only isolated, bounded computations", async () => {
  const module = await newQuickJSWASMModuleFromVariant(release);
  const run = (code: string) => evaluate(module, code).result;
  expect(run("globalThis.secret = 1; return 6 * 7")).toEqual({ ok: true, value: "42" });
  expect(
    run("return [typeof secret, typeof fetch, typeof document, typeof localStorage, typeof process]"),
  ).toEqual({ ok: true, value: JSON.stringify(Array(5).fill("undefined")) });
  for (const code of ['return "x".repeat(5000)', 'return "x".repeat(100000000)', "while(true){}", "throw 1"])
    expect(run(code).ok).toBe(false);
  expect(run("return 2")).toEqual({ ok: true, value: "2" });
});

test("history keeps a full batch of escaped search queries without raising other tool limits", () => {
  const record = {
    name: "search_tools",
    args: JSON.stringify({ query: Array(10).fill("\u0001".repeat(200)) }),
    result: "[]",
    error: false,
    hidden: false,
    ref: "search",
  };
  expect(toolRecord.safeParse(record).success).toBe(true);
  expect(toolRecord.safeParse({ ...record, name: "get_time" }).success).toBe(false);
});

test("the discovery prompt explains the protocol without revealing the example or catalog names", () => {
  const context = contextConfig.parse({
    context: true, discovery: true, javascript: true,
    meter: true, automatic: true, agent: true, threshold: 0.85, prompt: "",
  });
  const prompt = systemFor({ kind: "agent", context });
  expect(prompt).toContain("search_tools");
  expect(prompt).toContain("load_tools");
  expect(prompt).not.toContain("day-progress.json");
  expect(prompt).toContain("HTML preview");
  expect(systemFor({ kind: "agent", context: { ...context, javascript: false } })).not.toContain("HTML preview");
  for (const { def } of toolCatalog(context)) expect(prompt).not.toContain(def.name);
  const direct = systemFor({ kind: "agent", context: { ...context, discovery: false } });
  expect(direct).not.toContain("search_tools");
  expect(direct).not.toContain("load_tools");
});

test("the tool meter follows successful loads in active history and current permissions", () => {
  const config = contextConfig.parse({
    context: true, discovery: true, javascript: true,
    meter: true, automatic: true, agent: true, threshold: 0.85, prompt: "",
  });
  const base = ["search_tools", "load_tools"];
  const record = toolRecord.parse({
    name: "load_tools", ref: "abc", args: "{}", result: '{"loaded":["get_time","run_javascript","get_time"]}',
    hidden: true, error: false,
  });
  const history = [{ question: "q", answer: "a", tools: [record] }];
  const initial = loadedTools(config, []);
  const after = loadedTools(config, history);
  expect(initial.map((t) => t.def.name)).toEqual(base);
  expect(after.map((t) => t.def.name)).toEqual([...base, "run_javascript"]);
  expect(toolTokens(after)).toBeGreaterThan(toolTokens(initial));
  expect(loadedTools(config, [], [record])).toHaveLength(3);
  expect(loadedTools(config, [], [{ ...record, error: true }])).toHaveLength(2);
  expect(loadedTools({ ...config, javascript: false }, history).map((t) => t.def.name)).toEqual([
    ...base,
  ]);
  const names = toolCatalog(config).map((t) => t.def.name);
  expect(names).toHaveLength(3);
  expect(toolRecord.safeParse({ ...record, result: JSON.stringify({ loaded: names }) }).success).toBe(true);
  for (const name of ["load_tools", "search_tools", "unknown"])
    expect(toolRecord.safeParse({ ...record, result: JSON.stringify({ loaded: [name] }) }).success).toBe(false);
});

test("chart types preserve existing bars and validate the shape of the series", () => {
  const values = (type: string, ...numbers: number[]) =>
    chartInput.safeParse({ type, title: "Test", bars: numbers.map((value, i) => ({ label: String(i), value })) });
  const original = { title: "Test", bars: [{ label: "B", value: -2 }, { label: "A", value: 4 }] };
  expect(chartInput.parse(original)).toEqual(original);
  expect(values("bar", -5).success).toBe(true);
  expect(values("pie", 0, 7, 3).success).toBe(true);
  expect(values("pie", 0, 0).success).toBe(false);
  expect(values("pie", 1, -2).success).toBe(false);
  expect(values("line", -5, -5).success).toBe(true);
  expect(values("line", 4).success).toBe(false);
  expect(values("line", ...Array(21).fill(1)).success).toBe(false);
  expect(values("other", 1, 2).success).toBe(false);
});
