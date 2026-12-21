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
        ({ limits }) =>
          !limits ||
          (limits.output <= maxOutputTokens &&
            limits.output < limits.window &&
            (limits.modelWindow === undefined || limits.window <= limits.modelWindow)),
      ),
  );

function models(key: string, value?: string): Model[] {
  const text = value?.trim();
  if (!text) return [];
  try {
    const models = list.parse(JSON.parse(text));
    if (models.some(m => !m.rates || (key === "TRANSCRIPTION_MODELS" && m.rates.second === undefined)))
      throw Error("Missing rates");
    if (key !== "CHAT_MODELS" && models.some((m) => m.reasoningEffort !== undefined))
      throw Error("reasoningEffort requires a chat model");
    return models;
  } catch {
    throw Error("Invalid " + key + ". Use a JSON array with unique IDs and rates for every model, including rates.second for audio.");
  }
}

function endpoint(value: string | undefined, field: string) {
  const baseURL = value?.trim();
  if (!baseURL || !URL.canParse(baseURL)) throw Error(`Set ${field} to the demo API endpoint.`);
  const url = new URL(baseURL);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
    throw Error(`Use HTTPS without credentials, query or fragment for ${field}. HTTP is for localhost only.`);
  return baseURL;
}

export function demoConfig(env: Record<string, string | undefined>, apiKey: string) {
  apiKey = apiKey.trim();
  if (!apiKey || /[\r\n]/.test(apiKey)) throw Error("Set API_KEY or supply --key-stdin.");
  if (env.TRUST_PROXY !== undefined && !["0", "1"].includes(env.TRUST_PROXY))
    throw Error("Set TRUST_PROXY to 0 or 1.");
  const baseURL = endpoint(env.BASE_URL, "BASE_URL");
  const catalog: Catalog = {
    chat: models("CHAT_MODELS", env.CHAT_MODELS),
    decision: models("DECISION_MODELS", env.DECISION_MODELS),
    audio: models("TRANSCRIPTION_MODELS", env.TRANSCRIPTION_MODELS),
  };
  if (!catalog.chat.length) throw Error("Set CHAT_MODELS to at least one chat model ID.");
  function pricing(prefix: "" | "DECISION_" | "TRANSCRIPTION_") {
    const field = env[prefix + "COST_FIELD"];
    const units = env[prefix + "COST_UNITS_PER_EUR"];
    if (field === undefined && units === undefined) return;
    const parsed = mapping.safeParse({ field: field?.trim(), unitsPerEuro: Number(units) });
    if (!parsed.success)
      throw Error(`Set ${prefix}COST_FIELD and a positive ${prefix}COST_UNITS_PER_EUR together.`);
    return costReader(parsed.data);
  }
  function separate(prefix: "DECISION" | "TRANSCRIPTION", group: "decision" | "audio") {
    const readCost = pricing(`${prefix}_`);
    const url = env[prefix + "_BASE_URL"];
    const key = env[prefix + "_API_KEY"]?.trim();
    if (url === undefined && key === undefined && !readCost) return;
    if (!catalog[group].length || !key || /[\r\n]/.test(key))
      throw Error(`Set ${prefix}_MODELS, ${prefix}_BASE_URL and ${prefix}_API_KEY together.`);
    return { baseURL: endpoint(url, prefix + "_BASE_URL"), apiKey: key, readCost };
  }
  return {
    access: { baseURL, apiKey, readCost: pricing("") },
    decisionAccess: separate("DECISION", "decision"),
    transcriptionAccess: separate("TRANSCRIPTION", "audio"),
    catalog,
  };
}

// Only public model metadata goes into the page, never the gateway credentials.
export function renderIndex(html: string, catalog: Catalog) {
  return html.replace("__DEMO_MODELS__", () => JSON.stringify(catalog).replaceAll("<", "\\u003c"));
}
