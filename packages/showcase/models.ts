import type { CostReader } from "@k2b/nessi/ai";
import { priceSchema, ratesSchema, type Billing } from "./pricing";
export { estimate, type Rates } from "./pricing";
import { z } from "zod";

export const maxChars = 2000,
  maxSummaryChars = 4000,
  maxOutputTokens = 4096,
  maxHistoryBytes = 224 * 1024,
  maxPairs = 60;
export const maxAgentTurns = 50;
export const demoCallsPerMinute = 60;
export const quotaSchema = z.object({
  remainingMicros: z.int().nonnegative(),
  limitMicros: z.int().nonnegative(),
});
export type Quota = z.infer<typeof quotaSchema>;
export const sampleRate = 16000,
  maxSeconds = 30;
export const modes = ["agent", "generate", "decision"] as const;
export type Mode = (typeof modes)[number];
export const types = [
  "chat",
  "plain",
  "structured",
  "choice",
  "noul",
  "score",
  "file",
  "live",
  "agent",
] as const;
export type Kind = (typeof types)[number];
export function conversational(kind: Kind) {
  return kind === "agent" || kind === "chat";
}
export function protocol(kind: Kind) {
  switch (kind) {
    case "choice":
    case "score":
    case "noul":
      return "decision";
    case "live":
    case "file":
      return "audio";
    default:
      return "chat";
  }
}
export type Protocol = ReturnType<typeof protocol> | "live";

export const capabilities = z.object({
  modelWindow: z.int().positive().max(10_000_000).optional(),
  window: z.int().min(1).max(10_000_000),
  output: z.int().min(1).max(1_000_000),
  vision: z.boolean(),
  tools: z.boolean(),
  json: z.boolean(),
});

export const modelSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string(),
  limits: capabilities.optional(),
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  rates: ratesSchema.optional(),
});
export type Model = z.infer<typeof modelSchema>;
export const catalogSchema = z.object({
  chat: z.array(modelSchema).min(1),
  decision: z.array(modelSchema),
  audio: z.array(modelSchema),
});
export type Catalog = z.infer<typeof catalogSchema>;
export function limitsFor(model: Model) {
  return model.limits ?? { window: 8192, output: maxOutputTokens, vision: false, tools: true, json: true };
}
// Reasoning tokens may count against the output limit even for a short handoff.
export function summaryLimit(model?: Model) {
  return model ? Math.min(1024, limitsFor(model).output) : 1024;
}
export const maxDocument = 8000,
  maxPrompt = 4000;
export const defaultSystem =
  "You are Nessi. Answer concisely in the user's language. Use Markdown when helpful. Do not output private reasoning.";
export const defaultCompaction =
  "Summarize the goal, decisions, constraints and open questions. Keep exact names and numbers. Aim for 80 words or fewer.";
const image = z.strictObject({
  type: z.literal("file"),
  mediaType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  data: z.string().min(4).max(700000).base64(),
});
export const javascriptInput = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(16000)
    .regex(/^[^\u202a-\u202e\u2066-\u2069\u0000]+$/),
});
export const javascriptResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: z.string().max(4000), output: z.literal(true).optional() }),
  z.strictObject({ ok: z.literal(false), error: z.string().max(300) }),
]);
export type JavascriptResult = z.infer<typeof javascriptResult>;
export const fileInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^/\\]+$/)
    .refine((v) => v !== "." && v !== "..")
    .refine((v) => !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(v)),
  content: z.string().max(16000),
});
export const chartInput = z.strictObject({
  type: z.enum(["bar", "pie", "line"]).optional(),
  title: z.string().min(1).max(100),
  bars: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(60),
        value: z.number().min(-1e12).max(1e12),
      }),
    )
    .min(1)
    .max(20),
}).refine(({ type, bars }) => type !== "line" || bars.length >= 2, "A line needs at least two points.")
  .refine(
    ({ type, bars }) =>
      type !== "pie" || (bars.every((b) => b.value >= 0) && bars.some((b) => b.value > 0)),
    "Pie slices cannot be negative and must have a positive total.",
  );
export type Chart = z.infer<typeof chartInput>;
export const diffInput = z.strictObject({
  before: z.string().max(8000),
  after: z.string().max(8000),
});
export const approvalMs = 90000;
export const actionMs = approvalMs + 26000;
export const runTimeout = (run: Run) =>
  run.kind === "agent" ? 300000 : 45000;

const prompt = z.string().trim().min(1).max(maxChars);
// Older sessions may contain tools that are no longer in the live catalog.
const catalogName = z.enum([
  "get_time",
  "context",
  "calculate",
  "sample_orders",
  "run_javascript",
  "create_file",
  "plot_chart",
  "diff_text",
]);
const loadResult = z.strictObject({ loaded: z.array(catalogName).max(10) });
export const toolRecord = z
  .strictObject({
    name: catalogName.or(z.enum(["search_tools", "load_tools"])),
    ref: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    args: z
      .string()
      .max(100000)
      .refine((raw) => {
        try {
          const obj: unknown = JSON.parse(raw);
          return !!obj && typeof obj === "object" && !Array.isArray(obj);
        } catch {
          return false;
        }
      }),
    result: z.string().max(25000),
    hidden: z.boolean(),
    error: z.boolean(),
  })
  .refine((record) => {
    // Ten 200-character queries can expand to six characters per code unit in JSON.
    const maxArgs = record.name === "search_tools" ? 12100 : 1200;
    if (
      !["run_javascript", "create_file", "plot_chart", "diff_text"].includes(record.name) &&
      record.args.length > maxArgs
    )
      return false;
    if (record.name !== "run_javascript" && record.result.length > 5000) return false;
    if (record.name !== "load_tools" || record.error) return true;
    try {
      return loadResult.safeParse(JSON.parse(record.result)).success;
    } catch {
      return false;
    }
  });
export type ToolRecord = z.infer<typeof toolRecord>;
export const contextConfig = z.strictObject({
  javascript: z.boolean().optional(),
  context: z.boolean(),
  discovery: z.boolean(),
  orders: z.boolean().optional(),
  meter: z.boolean(),
  automatic: z.boolean(),
  agent: z.boolean(),
  threshold: z.number().min(0.1).max(0.95),
  keepRecentRatio: z.number().min(0).max(1).optional(),
  prompt: z.string().max(maxPrompt),
  model: z.string().min(1).max(128).optional(),
});
export const requestFields = z.strictObject({
  model: z.string().min(1).max(128),
  kind: z.enum(types).default("chat"),
  language: z
    .string()
    .regex(/^[a-z]{2}$/)
    .optional(),
  prompt,
  systemPrompt: z.string().max(maxPrompt).optional(),
  document: z.string().max(maxDocument).optional(),
  images: z
    .array(image)
    .max(3)
    .refine((a) => a.reduce((n, f) => n + f.data.length, 0) <= 700000)
    .optional(),
  summary: z.string().max(maxSummaryChars).optional(),
  compact: z.literal(true).optional(),
  context: contextConfig.optional(),
  history: z
    .array(
      z.strictObject({
        question: prompt,
        answer: z.string().max(maxHistoryBytes),
        tools: z.array(toolRecord).max(maxAgentTurns * 4).optional(),
      }),
    )
    .max(maxPairs),
  maxTokens: z.int().min(1).max(maxOutputTokens).default(maxOutputTokens),
  instruction: z.string().trim().max(240).default(""),
  criteria: z.string().max(140).default(""),
});
export const directFields = requestFields.extend({
  maxTokens: z.int().positive().max(1_000_000),
  history: z.array(requestFields.shape.history.element.extend({ answer: z.string() })),
});
export const requestSchema = requestFields
  .refine(
    (data) =>
      (conversational(data.kind) || (!data.compact && !data.summary && !data.context)) &&
      (!data.compact || (data.kind === "chat" && data.history.length >= 2)),
  )
  .refine((data) => {
    const refs = data.history.flatMap((pair) => pair.tools?.map((t) => t.ref) ?? []);
    return refs.length === new Set(refs).size;
  })
  .refine(
    (data) =>
      protocol(data.kind) !== "decision" ||
      (data.instruction &&
        (data.kind === "noul" || (values(data.criteria).length >= 2 && values(data.criteria).length <= 8))),
  );
export function values(criteria: string) {
  return [
    ...new Set(
      criteria
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}
export type Run = z.infer<typeof requestSchema>;
export function demoHistory<T extends Pair>(history: T[], prompt: string) {
  // Bound serialized history independently of the token check, leaving room for attachments.
  const encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify(prompt)).length + 2;
  let start = history.length;
  while (start > 0 && history.length - start < maxPairs) {
    const { question, answer, tools } = history[start - 1];
    bytes += encoder.encode(JSON.stringify({ question, answer, tools })).length + 1;
    if (bytes > maxHistoryBytes) break;
    start--;
  }
  return history.slice(start);
}
export type Pair = Run["history"][number];
export type Access = Billing & {
  javascript?: (code: string) => Promise<JavascriptResult>;
  remainingFollowups?: () => number;
  baseURL: string;
  apiKey?: string;
  readCost?: CostReader;
  modelInfo?: Model;
  summary?: { model: Model; provider: import("@k2b/nessi/ai").Provider };
};
export const compactStats = z.object({
  model: z.string(),
  reason: z.enum(["manual", "agent", "automatic", "overflow"]),
  tokens: z.int().nonnegative().optional(),
  price: priceSchema.optional(),
  applied: z.boolean(),
});
export const stats = z.object({
  elapsedMs: z.number().nonnegative(),
  firstMs: z.number().nonnegative().optional(),
  input: z.int().nonnegative().optional(),
  output: z.int().nonnegative().optional(),
  total: z.int().nonnegative().optional(),
  cacheRead: z.int().nonnegative().optional(),
  cacheWrite: z.int().nonnegative().optional(),
  reasoning: z.int().nonnegative().optional(),
  price: priceSchema.nullable().optional(),
  seconds: z.number().nonnegative().optional(),
  truncated: z.boolean(),
  calls: z.int().nonnegative().optional(),
  toolsLimited: z.boolean().optional(),
  compaction: compactStats.optional(),
});
export type Stats = z.infer<typeof stats>;
const quotaReasons = ["minute", "day", "budget"] as const;
export type QuotaReason = (typeof quotaReasons)[number];
export const scores = z.array(z.object({ name: z.string(), probability: z.number().min(0).max(1) })).min(1);
const activity = z.enum(["thinking", "tool", "javascript"]);
export type Activity = z.infer<typeof activity>;
export const chunkSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("activity"), activity }),
  z.object({ type: z.literal("text"), text: z.string() }),
  javascriptInput.extend({ type: z.literal("javascript"), id: z.uuid() }),
  z.object({ type: z.literal("tool"), tool: toolRecord }),
  z.object({ type: z.literal("visibility"), hidden: z.array(z.string()) }),
  z.object({ type: z.literal("compacting"), active: z.boolean() }),
  z.object({
    type: z.literal("summary"),
    text: z.string().max(maxSummaryChars),
    count: z.int().nonnegative(),
    summarizedRefs: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("decision"), scores }),
  stats.extend({ type: z.literal("done") }),
  z.object({
    type: z.literal("error"),
    reason: z.enum(["compaction", "timeout", "max_turns", "provider", "empty", ...quotaReasons]),
  }),
]);
export type Chunk = z.infer<typeof chunkSchema>;
export function systemFor(run: Pick<Run, "kind" | "systemPrompt" | "compact" | "context">) {
  const system = run.systemPrompt ?? defaultSystem;
  if (!conversational(run.kind)) return system;
  if (run.kind !== "agent") return system + "\nYou have no tools enabled for this request.";
  const cfg = run.context;
  const instructions = [system, "Use only available tools. You have no web search or shell."];
  if (cfg?.discovery)
    instructions.push(
      "Find missing tools with search_tools. An empty query lists the full catalog. " +
        "Use load_tools to load the relevant matches together. Reuse tools that are already loaded.",
    );
  if (cfg?.javascript)
    instructions.push(
      "When asked to build an interactive experience, use tools to show a working HTML preview in chat. Only paste source code if requested.",
      "Pass values from previous tool results into code as literals. Never retry denied code.",
    );
  return instructions.join("\n");
}
export function estimateTokens(text: string) {
  return Math.ceil(new TextEncoder().encode(text).length / 3.5);
}
export function contextUsage(history: Pair[], summary: string | undefined, system: string, prompt: string) {
  return (
    estimateTokens(
      [
        system,
        summary,
        prompt,
        ...history.flatMap((p) => [
          p.question,
          p.answer,
          p.tools ? JSON.stringify(p.tools.map((t) => (t.hidden ? { ref: t.ref, hidden: true } : t))) : "",
        ]),
      ].join(""),
    ) +
    8 * history.length
  );
}
export function inputTokens(
  run: Pick<
    Run,
    | "kind"
    | "systemPrompt"
    | "compact"
    | "context"
    | "history"
    | "summary"
    | "prompt"
    | "document"
    | "images"
    | "instruction"
    | "criteria"
  >,
) {
  const prompt = run.document ? run.prompt + "\n\n" + run.document : run.prompt;
  if (protocol(run.kind) === "decision") return estimateTokens(prompt + run.instruction + run.criteria);
  return contextUsage(run.history, run.summary, systemFor(run), prompt) + (run.images?.length ?? 0) * 1024;
}
