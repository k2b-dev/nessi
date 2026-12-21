import {
  assertHeaderValues, buildRequest, errorEnvelope, invalidRequestError,
  normalizeConnectionError, normalizeHttpError, ProviderError,
} from "./shared/errors.js";
import { isRecord } from "./shared/json.js";
import { endpointURL } from "./shared/request-options.js";

export type ProviderModel = {
  id: string;
  label?: string;
  kind?: "chat" | "transcription" | "embedding";
  contextWindow?: number;
  outputTokenLimit?: number;
};

export type ListModelsOptions = {
  signal?: AbortSignal;
  /** Deadline for the whole catalog, including pagination. Defaults to 10 seconds. */
  timeoutMs?: number;
};

export type ModelCatalog = {
  listModels(options?: ListModelsOptions): Promise<ProviderModel[]>;
};

export type ModelCatalogConfig = {
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  format?: "openai" | "anthropic" | "ollama";
};

const invalidCatalog = () => new ProviderError("Invalid provider model list.", {
  kind: "provider_error", retryable: false,
});

const positiveInt = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

function model(entry: unknown, ollama: boolean): ProviderModel | undefined {
  if (!isRecord(entry)) return;
  const id = ollama ? entry.name : entry.id;
  if (typeof id !== "string" || !id.trim()) return;
  const result: ProviderModel = { id };
  const label = entry.display_name ?? entry.name;
  if (typeof label === "string" && label && label !== id) result.label = label;
  const kind = entry.kind ?? entry.type;
  if (kind === "chat" || kind === "transcription" || kind === "embedding") result.kind = kind;
  const window = positiveInt(entry.context_length) ?? positiveInt(entry.max_model_len) ?? positiveInt(entry.max_context_length);
  if (window) result.contextWindow = window;
  const output = positiveInt(entry.max_output_tokens) ??
    (isRecord(entry.top_provider) ? positiveInt(entry.top_provider.max_completion_tokens) : undefined);
  if (output) result.outputTokenLimit = output;
  return result;
}

function catalogHeaders({ headers = {}, apiKey, format }: ModelCatalogConfig) {
  assertHeaderValues("Model list", headers);
  const result = new Headers(headers);
  const anthropic = format === "anthropic";
  if (anthropic && !result.has("anthropic-version")) result.set("anthropic-version", "2023-06-01");
  if (apiKey) {
    const key = anthropic ? "x-api-key" : "Authorization";
    const value = anthropic ? apiKey : `Bearer ${apiKey}`;
    assertHeaderValues("Model list", { [key]: value });
    result.set(key, value);
  }
  return result;
}

/** Read the gateway catalog before selecting a model. Never forward credentials across redirects. */
export async function listModels(config: ModelCatalogConfig & ListModelsOptions): Promise<ProviderModel[]> {
  const { baseURL, format = "openai", signal, timeoutMs = 10_000 } = config;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw invalidRequestError("Model list timeoutMs must be a positive 32-bit integer.");
  }
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw invalidRequestError("Invalid model list base URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw invalidRequestError("Expected an HTTP(S) base URL without credentials, query or fragment.");
  }
  url.pathname = endpointURL(url.pathname, format === "ollama" ? "api/tags" : "models");
  const headers = buildRequest("Model list", () => catalogHeaders(config));
  const deadline = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const models: ProviderModel[] = [];
  const cursors = new Set<string>();
  try {
    while (true) {
      requestSignal.throwIfAborted();
      const response = await fetch(url.href, { headers, signal: requestSignal, redirect: "error", credentials: "omit" });
      if (!response.ok) {
        const failure = await normalizeHttpError("Model list", response, undefined, { signal: requestSignal });
        throw new ProviderError(failure.error, { kind: "provider_error", ...failure });
      }
      const body: unknown = await response.json();
      requestSignal.throwIfAborted();
      if (!isRecord(body)) throw invalidCatalog();
      const failure = errorEnvelope("Model list", body);
      if (failure) throw new ProviderError(failure.error, { kind: "provider_error", ...failure });
      const entries = format === "ollama" ? body.models : body.data;
      if (!Array.isArray(entries)) throw invalidCatalog();
      const start = models.length;
      for (const entry of entries) {
        const parsed = model(entry, format === "ollama");
        if (parsed) models.push(parsed);
      }
      if (entries.length && models.length === start) throw invalidCatalog();
      if (format !== "anthropic" || body.has_more === undefined || body.has_more === false) return models;
      const cursor = body.last_id ?? models.at(-1)?.id;
      if (body.has_more !== true || !entries.length || typeof cursor !== "string" || !cursor || cursors.has(cursor)) {
        throw invalidCatalog();
      }
      cursors.add(cursor);
      url.searchParams.set("after_id", cursor);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ProviderError) throw error;
    if (deadline.aborted) throw new ProviderError("Model list timed out.", { kind: "timeout", retryable: true });
    if (error instanceof SyntaxError) throw invalidCatalog();
    const failure = normalizeConnectionError("Model list", error);
    throw new ProviderError(failure.error, { kind: "provider_error", ...failure });
  }
}

/** Bind only connection settings. Per-call options cannot redirect a configured API key. */
export function modelCatalog({ baseURL, apiKey, headers }: ModelCatalogConfig): ModelCatalog {
  return {
    listModels: ({ signal, timeoutMs } = {}) => listModels({ baseURL, apiKey, headers, signal, timeoutMs }),
  };
}
