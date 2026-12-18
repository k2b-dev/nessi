import { mapping, costReader } from "../pricing";
import { z } from "zod";
import { modelSchema, maxOutputTokens, type Catalog, type Model } from "../models";

const list = z
  .array(
    modelSchema
      .extend({ id: modelSchema.shape.id.regex(/^[!-~]+$/), name: z.string().trim().min(1).max(128) })
      .strict(),
  )
  .refine(
    (models) =>
      new Set(models.map((m) => m.id)).size === models.length &&
      models.every(
        ({ limits }) => !limits || (limits.output <= maxOutputTokens && limits.output < limits.window),
      ),
  );

function models(key: string, value?: string): Model[] {
  const text = value?.trim();
  if (!text) return [];
  try {
    const models = list.parse(
      text.startsWith("[")
        ? JSON.parse(text)
        : text.split(",").map((id) => ({ id: id.trim(), name: id.trim() })),
    );
    if (key !== "CHAT_MODELS" && models.some((m) => m.reasoningEffort !== undefined))
      throw Error("reasoningEffort requires a chat model");
    return models;
  } catch {
    throw Error("Invalid " + key + ". Use unique model IDs or a JSON array of model definitions.");
  }
}

export function demoConfig(env: Record<string, string | undefined>, apiKey: string) {
  apiKey = apiKey.trim();
  if (!apiKey || /[\r\n]/.test(apiKey)) throw Error("Set API_KEY or supply --key-stdin.");
  if (env.TRUST_PROXY !== undefined && !["0", "1"].includes(env.TRUST_PROXY))
    throw Error("Set TRUST_PROXY to 0 or 1.");
  const baseURL = env.BASE_URL?.trim();
  if (!baseURL || !URL.canParse(baseURL)) throw Error("Set BASE_URL to the demo API endpoint.");
  const url = new URL(baseURL);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
    throw Error("Use HTTPS without credentials, query or fragment for BASE_URL. HTTP is for localhost only.");
  const catalog: Catalog = {
    chat: models("CHAT_MODELS", env.CHAT_MODELS),
    decision: models("DECISION_MODELS", env.DECISION_MODELS),
    audio: models("TRANSCRIPTION_MODELS", env.TRANSCRIPTION_MODELS),
  };
  if (!catalog.chat.length) throw Error("Set CHAT_MODELS to at least one chat model ID.");
  const pricing =
    env.COST_FIELD !== undefined || env.COST_UNITS_PER_EUR !== undefined
      ? mapping.safeParse({ field: env.COST_FIELD?.trim(), unitsPerEuro: Number(env.COST_UNITS_PER_EUR) })
      : undefined;
  if (pricing && !pricing.success) throw Error("Set COST_FIELD and a positive COST_UNITS_PER_EUR together.");
  return { access: { baseURL, apiKey, readCost: costReader(pricing?.data) }, catalog };
}

// Only public model metadata goes into the page, never the gateway credentials.
export function renderIndex(html: string, catalog: Catalog) {
  return html.replace("__DEMO_MODELS__", () => JSON.stringify(catalog).replaceAll("<", "\\u003c"));
}
