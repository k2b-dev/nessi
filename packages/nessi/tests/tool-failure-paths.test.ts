import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { nessi } from "../src/nessi.js";
import { memoryStore } from "../src/stores.js";
import { defineTool } from "../src/tools.js";
import type { OutboundEvent, Tool } from "../src/types.js";
import { mockProviderMultiTurn } from "./mock-provider.js";

const provider = (args: Record<string, unknown> = {}) => mockProviderMultiTurn((_request, index) => index === 0
  ? [
    { type: "tool_call", callId: "c1", name: "work", args },
    { type: "usage", usage: { input: 1, output: 1, total: 2 }, finishReason: "tool_use" },
  ]
  : [{ type: "text", delta: "Done." }, { type: "usage", usage: { input: 1, output: 1, total: 2 }, finishReason: "stop" }]);

/** Runs one tool call to its failure and checks the shared failure contract. */
const expectTimedOutCall = async (tool: Tool) => {
  const store = memoryStore();
  const events: OutboundEvent[] = [];
  for await (const event of nessi({ provider: provider(), store, systemPrompt: "s", input: "go", tools: [tool], maxTurns: 2 })) {
    events.push(event);
  }
  const issueIndex = events.findIndex((event) => event.type === "issue" && event.issue.kind === "timeout");
  const endIndex = events.findIndex((event) => event.type === "tool_execution_end");
  expect(issueIndex).toBeGreaterThan(-1);
  expect(endIndex).toBeGreaterThan(issueIndex);
  const end = events[endIndex];
  expect(end).toMatchObject({ isError: true, result: 'Tool "work" timed out after 20ms.' });
  const stored = (await store.load()).find(({ message }) => message.role === "tool_result")?.message;
  expect(stored).toMatchObject({ isError: true, result: 'Tool "work" timed out after 20ms.', reason: "timeout" });
  const loopEnd = events.at(-1);
  expect(loopEnd?.type === "loop_end" ? loopEnd.aggregate.turns[0]?.toolCalls[0] : undefined)
    .toMatchObject({ isError: true, result: 'Tool "work" timed out after 20ms.' });
  return events;
};

describe("tool failure paths", () => {
  it("times out an unanswered approval without running the tool", async () => {
    let ran = false;
    const tool = defineTool({ name: "work", description: "Work", inputSchema: z.object({}), needsApproval: true, timeoutMs: 20 })
      .server(async () => { ran = true; return "ok"; });
    const events = await expectTimedOutCall(tool);
    expect(ran).toBe(false);
    expect(events.some((event) => event.type === "tool_action_request" && event.kind === "approval")).toBe(true);
  });

  it("times out a server tool that never settles", async () => {
    const tool = defineTool({ name: "work", description: "Work", inputSchema: z.object({}), timeoutMs: 20 })
      .server(() => new Promise<never>(() => {}));
    await expectTimedOutCall(tool);
  });

  it("times out an unanswered nested client tool request", async () => {
    const tool = defineTool({ name: "work", description: "Work", inputSchema: z.object({}), timeoutMs: 20 })
      .server(async (_input, ctx) => ctx.requestClientTool("pick", {}));
    const events = await expectTimedOutCall(tool);
    expect(events.some((event) => event.type === "tool_action_request" && event.kind === "client_tool")).toBe(true);
  });

  it("marks each error result nessi writes with a fixed reason", async () => {
    const cases: Array<{ tool?: Tool; reason: string }> = [
      { reason: "unknown_tool" },
      { tool: defineTool({ name: "work", description: "Work", inputSchema: z.object({ path: z.string() }) }).server(async () => "ok"), reason: "input_validation_failed" },
      { tool: defineTool({ name: "work", description: "Work", inputSchema: z.object({}) }).server(async () => { throw new Error("disk full"); }), reason: "execution_failed" },
      { tool: defineTool({ name: "work", description: "Work", inputSchema: z.object({}), outputSchema: z.string() }).server(async () => 1 as unknown as string), reason: "output_validation_failed" },
    ];
    for (const { tool, reason } of cases) {
      const store = memoryStore();
      for await (const _ of nessi({ provider: provider(), store, systemPrompt: "s", input: "go", tools: tool ? [tool] : [], maxTurns: 2 }));
      const stored = (await store.load()).find(({ message }) => message.role === "tool_result")?.message;
      expect(stored).toMatchObject({ isError: true, reason });
    }
  });
});

describe("tool input errors", () => {
  const operation = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("set-content"), content: z.string() }),
    z.object({ kind: z.literal("remove"), index: z.number() }),
  ]);
  const inputSchema = z.object({ operations: z.array(operation), unrelated: z.string().optional() });
  const work = defineTool({ name: "work", description: "Edit", inputSchema }).server(async () => "ok");

  async function failure(args: Record<string, unknown>, tools: Tool[] = [work]) {
    const store = memoryStore();
    const events: OutboundEvent[] = [];
    for await (const event of nessi({ provider: provider(args), store, systemPrompt: "s", input: "go", tools })) {
      events.push(event);
    }
    const result = (await store.load()).find(e => e.message.role === "tool_result")?.message;
    if (result?.role !== "tool_result" || typeof result.result !== "string") throw new Error("Missing tool result");
    expect(result.reason).toBe("input_validation_failed");
    expect(events.some(e => e.type === "tool_action_request")).toBe(false);
    return { text: result.result, issue: events.find(e => e.type === "issue")?.issue };
  }

  it("shows the expected array and its alternatives without echoing the note", async () => {
    const { text } = await failure({ operations: { kind: "set-content", content: "private".repeat(1500) } });
    expect(text).toContain("1. operations");
    expect(text).toContain('"type":"array"');
    expect(text).toContain('"set-content"');
    expect(text).toContain('"remove"');
    expect(text).not.toMatch(/unrelated|private|truncated|Received args/);
    expect(text.length).toBeLessThan(800);
  });

  it("keeps a valid shape hint when client tool schemas contain long descriptions", async () => {
    const client = defineTool({
      name: "work", description: "Edit",
      inputSchema: z.object({ operations: z.array(operation.describe("Detailed instructions. ".repeat(100))) }),
    }).client(() => "ok");
    const { text } = await failure({ operations: {} }, [client]);
    const hint = JSON.parse(text.split("Expected: ")[1]);
    expect(hint.type).toBe("array");
    expect(hint.items.oneOf).toHaveLength(2);
    expect(hint.items.oneOf[0].properties.kind.const).toBe("set-content");
    expect(text.length).toBeLessThan(800);
  });

  it("bounds root errors while keeping the diagnostic intact", async () => {
    const detail = "Invalid combination. ".repeat(200);
    const root = defineTool({
      name: "work", description: "Edit", inputSchema: z.object({}).refine(() => false, detail),
    }).server(async () => "ok");
    const { text, issue } = await failure({}, [root]);
    expect(text).toContain("1. (root)");
    expect(text.length).toBeLessThan(300);
    expect(issue?.message).toContain(detail);
  });

  it("finds the discriminator inside arrays and reports only the received length", async () => {
    const { text } = await failure({ operations: [{ kind: "secret".repeat(2000) }] });
    expect(text).toContain("operations.0.kind");
    expect(text).toContain("12000 chars");
    expect(text).toContain('"const":"set-content"');
    expect(text).toContain('"const":"remove"');
    expect(text).not.toMatch(/secret|properties/);
  });

  it("keeps all validation diagnostics on the issue even for nested client calls", async () => {
    const pick = defineTool({ name: "pick", description: "Pick", inputSchema }).client(() => "ok");
    const parent = defineTool({ name: "work", description: "Work", inputSchema: z.object({}) })
      .server(async (_, ctx) => ctx.requestClientTool("pick", {
        operations: Array.from({ length: 100 }, () => ({ kind: "remove", index: "sensitive" })),
      }));
    const { text, issue } = await failure({}, [parent, pick]);
    expect(issue).toMatchObject({ name: "pick", callId: "c1-client-0" });
    expect(issue?.message).toContain("99");
    expect(text).toContain("operations.0.index");
    expect(text).toContain('"type":"number"');
    expect(text).not.toContain("sensitive");
    expect(text.length).toBeLessThan(1800);
  });
});
