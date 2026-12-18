import type { CostReader } from "@k2b/nessi/ai";
import { priceSchema, ratesSchema, type Billing } from "./pricing";
export { estimate, type Rates } from "./pricing";
import { z } from "zod";

export const maxChars = 2000,
  maxSummaryChars = 4000,
  maxOutputTokens = 1024,
  maxPairs = 5;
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
  return Math.min(maxOutputTokens, model ? limitsFor(model).output : maxOutputTokens);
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
const prompt = z.string().trim().min(1).max(maxChars);
export const toolRecord = z
  .strictObject({
    name: z.enum(["get_time", "context", "search_tools", "load_tools", "calculate", "sample_orders"]),
    ref: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    args: z
      .string()
      .max(1200)
      .refine((raw) => {
        try {
          const obj: unknown = JSON.parse(raw);
          return !!obj && typeof obj === "object" && !Array.isArray(obj);
        } catch {
          return false;
        }
      }),
    result: z.string().max(5000),
    hidden: z.boolean(),
    error: z.boolean(),
  })
  .refine((record) => {
    if (record.name !== "load_tools" || record.error) return true;
    try {
      return z
        .strictObject({ loaded: z.array(z.enum(["calculate", "sample_orders"])).max(10) })
        .safeParse(JSON.parse(record.result)).success;
    } catch {
      return false;
    }
  });
export type ToolRecord = z.infer<typeof toolRecord>;
export const contextConfig = z.strictObject({
  clock: z.boolean(),
  context: z.boolean(),
  discovery: z.boolean(),
  meter: z.boolean(),
  automatic: z.boolean(),
  agent: z.boolean(),
  threshold: z.number().min(0.1).max(0.95),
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
        answer: z.string().max(8000),
        tools: z.array(toolRecord).max(16).optional(),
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
  let bytes = new TextEncoder().encode(prompt).length;
  let start = history.length;
  while (start > 0 && history.length - start < maxPairs) {
    const pair = history[start - 1];
    bytes += new TextEncoder().encode(
      pair.question + pair.answer + (pair.tools ? JSON.stringify(pair.tools) : ""),
    ).length;
    if (bytes > 12000) break;
    start--;
  }
  return history.slice(start);
}
export type Pair = Run["history"][number];
export type Access = Billing & {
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
  compaction: compactStats.optional(),
});
export type Stats = z.infer<typeof stats>;
const quotaReasons = ["minute", "day", "budget"] as const;
export type QuotaReason = (typeof quotaReasons)[number];
export const scores = z.array(z.object({ name: z.string(), probability: z.number().min(0).max(1) })).min(1);
export const chunkSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool"), tool: toolRecord }),
  z.object({ type: z.literal("visibility"), hidden: z.array(z.string()) }),
  z.object({ type: z.literal("compacting"), active: z.boolean() }),
  z.object({
    type: z.literal("summary"),
    text: z.string().max(maxSummaryChars),
    count: z.int().nonnegative(),
  }),
  z.object({ type: z.literal("decision"), scores }),
  stats.extend({ type: z.literal("done") }),
  z.object({
    type: z.literal("error"),
    reason: z.enum(["compaction", "timeout", "max_turns", "provider", "empty", ...quotaReasons]),
  }),
]);
export type Chunk = z.infer<typeof chunkSchema>;
export function systemFor(run: Pick<Run, "kind" | "systemPrompt" | "compact">) {
  const availability =
    run.kind === "agent"
      ? "Use only the tools available in this request. Search the catalog if needed. You have no web search or shell."
      : "You have no tools enabled for this request.";
  return (run.systemPrompt ?? defaultSystem) + (conversational(run.kind) ? "\n" + availability : "");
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
