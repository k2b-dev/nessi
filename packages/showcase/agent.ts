import { defineTool, memoryStore, toolToSpec, type Tool } from "@k2b/nessi";
import { context, toolDiscovery } from "@k2b/nessi/tools";
import { z } from "zod";
import {
  estimateTokens,
  javascriptInput,
  javascriptResult,
  type Run,
  type Pair,
  type ToolRecord,
  type Access,
} from "./models";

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

const javascriptAPI = [
  "Date and Math for time and calculations.",
  "files.list() returns metadata. files.open(name) gives text(), json(), sheets(), rows({sheet}) or rows().",
  "Iterate CSV or Excel XLSX with for (const row of file.rows()) using column names. CSV values are strings.",
  "files.create(name, text) attaches a download. Add {temporary:true} as third argument for scratch files.",
  "Reopen files by name across runs. files.delete(name) removes generated files only. Names must be unique.",
  "plot.bar(title, data), plot.pie(title, data), plot.line(title, data) take an object of up to 20 label:number pairs.",
  'For apps, games and widgets, end the script with: ui.render({title, html, css, js}); return "Preview ready"; Returning the object alone shows nothing in chat.',
  "Pass strings. Preview js runs after the HTML fragment with DOM, canvas, timers and events. Use addEventListener in js, never inline event attributes or nested frames. No network, imports, external assets, files or ui.",
  "Do not repeat the title. html and body fill the resizable iframe. Give the app width:100% and height:100% and center its content. Reserve space for controls and labels before sizing a canvas. Preserve its aspect ratio on mobile.",
  "Inherit dark text on white or light text on black (prefers-color-scheme: dark). If styling colors, set contrasting foreground and background together.",
  "diff(before, after) compares two strings. Outputs appear in chat. Never invent download links.",
];

function scriptTool(javascript: Access["javascript"]) {
  return defineTool({
    name: "run_javascript",
    description:
      "Run synchronous JavaScript in a browser sandbox after approval. Use one function body ending with an explicit return statement, e.g. return {total}. No network, page DOM or imports in the outer script. Create interactive HTML previews, plot charts, calculate, read and write local files. " + javascriptAPI.join(" "),
    inputSchema: javascriptInput,
    outputSchema: javascriptResult,
  }).client(({ code }) => {
    if (!javascript) throw Error("JavaScript unavailable");
    return javascript(code);
  });
}

export function toolCatalog(config?: Run["context"], javascript?: Access["javascript"]): Tool[] {
  return [
    ...(config?.javascript ? [scriptTool(javascript)] : []),
    ...(config?.context ? [context({ compact: config.agent })] : []),
    ...((config?.orders ?? config?.discovery ?? true) ? [orders] : []),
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
