import { defineTool, memoryStore, toolToSpec, type Tool } from "@k2b/nessi";
import { getTime, context, toolDiscovery } from "@k2b/nessi/tools";
import { z } from "zod";
import {
  estimateTokens,
  javascriptInput,
  javascriptResult,
  chartInput,
  diffInput,
  fileInput,
  type Run,
  type Pair,
  type ToolRecord,
  type Access,
} from "./models";

const calculate = defineTool({
  name: "calculate",
  description: "Calculator for addition, subtraction, multiplication and division.",
  replay: "safe",
  inputSchema: z.object({
    operation: z.enum(["add", "subtract", "multiply", "divide"]),
    a: z.number(),
    b: z.number(),
  }),
}).server(async ({ a, b, operation }) => {
  const result = { add: a + b, subtract: a - b, multiply: a * b, divide: a / b }[operation];
  if (!Number.isFinite(result)) throw Error("No finite result");
  return { result };
});

const orders = defineTool({
  name: "sample_orders",
  description: "List 40 fictional orders for a context management demo. Amounts in EUR.",
  replay: "safe",
  inputSchema: z.object({}),
}).server(async () =>
  Array.from({ length: 40 }, (_, i) => ({
    order: "DEMO-" + (1001 + i),
    amount: 10 + i * 7,
    status: ["paid", "refunded", "pending"][i % 3],
  })),
);

const file = defineTool({
  name: "create_file",
  description: "Attach a downloadable UTF-8 file. Supply a filename and the full text.",
  inputSchema: fileInput,
}).server(async ({ name }) => ({ attached: name }));

const chart = defineTool({
  name: "plot_chart",
  description:
    "Visualize data as a bar (default), pie (nonnegative, positive total) or line chart (2+ points). " +
    "Pass values in display order in bars. Include units in the title.",
  inputSchema: chartInput,
}).server(async ({ title }) => ({ displayed: title }));

const diff = defineTool({
  name: "diff_text",
  description: "Show changes between two versions of text or code in the chat.",
  inputSchema: diffInput,
}).server(async () => ({ displayed: true }));

function scriptTool(javascript: Access["javascript"]) {
  return defineTool({
    name: "run_javascript",
    description:
      "Run synchronous JavaScript in a browser sandbox after approval. Supply a function body with an explicit return of a small JSON value. No console, network, DOM or files.",
    inputSchema: javascriptInput,
    outputSchema: javascriptResult,
  }).client(({ code }) => {
    if (!javascript) throw Error("JavaScript unavailable");
    return javascript(code);
  });
}

export function toolCatalog(config?: Run["context"], javascript?: Access["javascript"]): Tool[] {
  return [
    ...(config?.clock !== false ? [getTime()] : []),
    ...(config?.javascript ? [scriptTool(javascript)] : []),
    ...(config?.files ? [file] : []),
    ...(config?.charts ? [chart] : []),
    ...(config?.diffs ? [diff] : []),
    ...(config?.context ? [context({ compact: config.agent })] : []),
    ...((config?.calculator ?? config?.discovery) ? [calculate] : []),
    ...((config?.orders ?? config?.discovery) ? [orders] : []),
  ];
}

// Mirror toolDiscovery for the meter and inspector. The loop binds the actual tools itself.
export function loadedTools(config: Run["context"], history: Pair[], pending: ToolRecord[] = []) {
  const catalog = toolCatalog(config);
  if (!config?.discovery) return catalog;
  const loaded = new Set<string>();
  for (const record of [...history.flatMap((pair) => pair.tools ?? []), ...pending]) {
    if (record.name !== "load_tools" || record.error) continue;
    // toolRecord validates the result before it enters the conversation.
    for (const name of JSON.parse(record.result).loaded) loaded.add(name);
  }
  return [...toolDiscovery(catalog), ...catalog.filter((t) => loaded.has(t.def.name))];
}

export function toolTokens(tools: Tool[]) {
  return tools.length ? estimateTokens(JSON.stringify(tools.map(toolToSpec))) : 0;
}

// Reconstruct the conversation as data. Never replay a client-supplied call.
export async function restoreStore(run: Run) {
  const store = memoryStore();
  if (run.summary)
    await store.append(
      {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Earlier conversation summary:\n" + run.summary }],
      },
      { kind: "summary" },
    );
  let number = 0;
  for (const pair of run.history) {
    await store.append({ role: "user", content: [pair.question] });
    for (const t of pair.tools ?? []) {
      const id = "history" + ++number;
      const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(t.args));
      if (!parsed.success) throw Error("Invalid arguments");
      await store.append({
        role: "assistant",
        content: [{ type: "tool_call", id, name: t.name, args: parsed.data }],
      });
      const result =
        t.name === "context" && parsed.data.action === "read" && !t.error
          ? { action: "read", ref: parsed.data.ref }
          : t.name === "load_tools" && !t.error
            ? JSON.parse(t.result)
            : t.result;
      await store.append(
        { role: "tool_result", callId: id, name: t.name, result, isError: t.error },
        { ref: t.ref, hidden: t.hidden },
      );
    }
    await store.append({ role: "assistant", content: [{ type: "text", text: pair.answer }] });
  }
  return store;
}

export function toolOutput(value: unknown): string {
  return (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).slice(0, 5000);
}
