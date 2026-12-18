import { mapping } from "../pricing";
import { z } from "zod";
import {
  stats,
  toolRecord,
  compactStats,
  scores,
  modes,
  directFields,
  modelSchema as model,
  maxSummaryChars,
  type Mode,
  type Kind,
} from "../models";
import type { Session } from "./stream";

export const descriptions: Record<Mode, string> = {
  generate: "Generate text or validate structured output against a schema.",
  decision: "Choose between options, check a condition or score an input.",
  agent: "Chat with a model, dictate a message or try a tool call.",
};
export const labels: Record<Kind, string> = {
  chat: "Chat",
  plain: "Text",
  structured: "Structured JSON",
  choice: "Choice",
  noul: "Yes / No",
  score: "Score",
  file: "Audio file",
  live: "Live audio",
  agent: "Agent",
};
export const options: Record<Mode, Kind[]> = {
  generate: ["structured", "plain"],
  decision: ["choice", "noul", "score"],
  agent: ["agent"],
};
export function modeFor(kind: Kind) {
  return modes.find((mode) => options[mode].includes(kind)) ?? "agent";
}
export function initialKind() {
  const query = new URLSearchParams(location.search);
  const mode = modes.find((k) => k === query.get("mode")) ?? "agent";
  return options[mode].find((k) => k === query.get("type")) ?? options[mode][0];
}
const ticket = "I was charged twice for one order. Can I get a refund?";
export function demo(kind: Kind) {
  const fields = { prompt: "", instruction: "", criteria: "" };
  switch (kind) {
    case "chat":
      fields.prompt = "What’s the difference between a refund and a chargeback?";
      break;
    case "plain":
      fields.prompt = "Reply and ask for the order number.\n" + ticket;
      break;
    case "structured":
      fields.prompt = "Give this ticket a title and a short summary.\n" + ticket;
      break;
    case "choice":
      return {
        prompt: ticket,
        instruction: "Which team?",
        criteria: "Billing, Tech, Sales",
      };
    case "noul":
      return { prompt: ticket, instruction: "Was I billed twice?", criteria: "" };
    case "score":
      return {
        prompt: ticket,
        instruction: "How urgent is it?",
        criteria: "Low, Medium, High",
      };
    case "agent":
      fields.prompt = "Use the clock tool to tell me the current time in UTC.";
      break;
  }
  return fields;
}
export const endpoint = z.url({ protocol: /^https$/ }).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !(url.username || url.password || url.search || url.hash);
});
export const connection = z.object({
  id: z.string(),
  baseURL: endpoint,
  pricing: mapping.optional(),
  alias: z.string().trim().min(1).max(40),
  model,
  group: z.enum(["chat", "audio", "live", "decision"]),
  realtime: z.literal(true).optional(),
});
export type Connection = z.infer<typeof connection>;

const stored = z.object({
  id: z.string(),
  updated: z.number(),
  connection: z.string().optional(),
  summary: z
    .object({ text: z.string().max(maxSummaryChars), through: z.int().nonnegative(), info: compactStats.optional() })
    .optional(),
  turns: z
    .array(
      z.object({
        request: directFields.pick({
          model: true,
          kind: true,
          prompt: true,
          maxTokens: true,
          instruction: true,
          criteria: true,
        }),
        files: z.array(z.object({ name: z.string(), image: z.boolean() })).optional(),
        model,
        text: z.string(),
        tool: z.string().optional(),
        tools: z.array(toolRecord).optional(),
        error: z.string().optional(),
        done: stats.optional(),
        scores: scores.optional(),
      }),
    )
    .min(1),
});
export const dictationLanguages = [
  "browser",
  "auto",
  "de",
  "en",
  "es",
  "fr",
  "it",
  "nl",
  "pl",
  "pt",
  "sv",
  "tr",
  "uk",
  "ar",
  "hi",
  "ja",
  "ko",
  "zh",
] as const;
export function transcriptionLanguage(preference: (typeof dictationLanguages)[number], locale: string) {
  const language = preference === "browser" ? locale.split("-")[0].toLowerCase() : preference;
  return /^[a-z]{2}$/.test(language) ? language : undefined;
}
export const prefs = z.object({
  language: z.enum(dictationLanguages).default("browser"),
  clock: z.boolean().default(true),
  contextTools: z.boolean().default(true),
  discovery: z.boolean().default(true),
  runtimeMeter: z.boolean().default(true),
  automatic: z.boolean().default(false),
  agentCompact: z.boolean().default(false),
  threshold: z.number().min(0.1).max(0.95).default(0.85),
  local: z.boolean(),
  theme: z.enum(["system", "light", "dark"]).default("system"),
  budget: z.number().positive().nullable(),
  month: z.string(),
  spent: z.number().nonnegative(),
});
export function load(read = (key: string) => localStorage.getItem("nessi." + key)) {
  const unavailable = new Set<string>();
  let skipped = false;
  function get<T>(key: string, schema: z.ZodType<T>, fallback: T) {
    try {
      const raw = read(key);
      return raw === null ? fallback : schema.parse(JSON.parse(raw));
    } catch {
      unavailable.add(key);
      return fallback;
    }
  }
  function list<T>(key: string, schema: z.ZodType<T>) {
    return get(key, z.array(z.unknown()), []).flatMap((record) => {
      const result = schema.safeParse(record);
      if (result.success) return [result.data];
      skipped = true;
      return [];
    });
  }
  const history: Session[] = list("history", stored);
  const profiles = list("profiles", connection)
    // Former "live" profiles used the regular file transcription API.
    .map((c): Connection => (c.group === "live" && !c.realtime ? { ...c, group: "audio" } : c));
  const settings = get("prefs", prefs, prefs.parse({ local: true, budget: null, month: "", spent: 0 }));
  if (unavailable.has("prefs") || unavailable.has("history")) settings.local = false;
  return { history, profiles, settings, unavailable, skipped };
}

export type Settings = z.infer<typeof prefs>;
