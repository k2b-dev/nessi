import { defineTool, memoryStore, toolToSpec, type Tool } from "@k2b/nessi";
import { getTime, context, toolDiscovery } from "@k2b/nessi/tools";
import { z } from "zod";
import { estimateTokens, type Run } from "./models";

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

export function agentTools(config?: Run["context"]): Tool[] {
  return [
    ...(config?.clock !== false ? [getTime()] : []),
    ...(config?.context ? [context({ compact: config.agent })] : []),
    ...(config?.discovery ? toolDiscovery([calculate, orders]) : []),
  ];
}

export function toolTokens(config: Run["context"]) {
  return estimateTokens(JSON.stringify(agentTools(config).map(toolToSpec)));
}

// Reconstruct only completed pairs as data. Never replay a client-supplied call.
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
