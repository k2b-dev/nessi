import { savedPreview } from "./local-files";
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
  maxPrompt,
  type Mode,
  type Kind,
  type Quota,
} from "../models";
import type { Session } from "./stream";

export function formatBalance({ remainingMicros, limitMicros }: Quota, locale?: string) {
  const cents = limitMicros < 1_000_000;
  const amount = remainingMicros / (cents ? 10_000 : 1_000_000);
  const tiny = amount > 0 && amount < 0.001;
  const value = (tiny ? 0.001 : amount).toLocaleString(locale, {
    style: cents ? "decimal" : "currency",
    currency: "EUR",
    maximumFractionDigits: 3,
  });
  return (tiny ? "<" : "") + value + (cents ? " Cent" : "");
}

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
      fields.prompt = "In one JavaScript run, calculate how much of today has passed and how many seconds remain until midnight UTC. Show a pie chart and save a downloadable day-progress.json file.";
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
    .object({
      text: z.string().max(maxSummaryChars),
      through: z.int().nonnegative(),
      summarizedRefs: z.array(z.string()).optional(),
      info: compactStats.optional(),
    })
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
        files: z.array(z.object({ name: z.string(), image: z.boolean(), localId: z.string().optional() })).optional(),
        model,
        text: z.string(),
        tool: z.string().optional(),
        tools: z.array(toolRecord).optional(),
        previews: z.array(savedPreview).optional(),
        toolOffsets: z.array(z.int().nonnegative()).optional(),
        compactions: z.array(z.union([z.int().nonnegative(), z.literal("manual")])).optional(),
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
// A reset clears the override, so new defaults and tool availability still apply.
const promptOverride = z.string().max(maxPrompt).nullable().default(null);
export const prefs = z.object({
  systemPrompt: promptOverride,
  compactPrompt: promptOverride,
  followUpPrompt: promptOverride,
  language: z.enum(dictationLanguages).default("browser"),
  suggestions: z.boolean().default(true),
  javascript: z.boolean().default(true),
  contextTools: z.boolean().default(true),
  discovery: z.boolean().default(true),
  orders: z.boolean().optional(),
  runtimeMeter: z.boolean().default(true),
  automatic: z.boolean().default(true),
  agentCompact: z.boolean().default(true),
  threshold: z.number().min(0.1).max(0.95).default(0.85),
  keepRecentRatio: z.number().min(0).max(1).default(0.2),
  local: z.boolean(),
  theme: z.enum(["system", "light", "dark"]).default("system"),
  budget: z.number().positive().nullable(),
  month: z.string(),
  spent: z.number().nonnegative(),
}).transform((p) => ({
  ...p,
  orders: p.orders ?? p.discovery,
}));
// Reserve browser storage for preferences and spending. Keep recent previews first.
export function historyForStorage(history: Session[], remaining = 256 * 1024) {
  let omitted = false;
  const sessions = history.map(session => {
    const turns = [...session.turns];
    for (let i = turns.length - 1; i >= 0; i--) {
      const { previews, ...turn } = turns[i];
      if (!previews?.length) continue;
      const size = JSON.stringify(previews).length;
      if (size <= remaining) remaining -= size;
      else {
        turns[i] = turn;
        omitted = true;
      }
    }
    return { ...session, turns };
  });
  return { sessions, omitted };
}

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
