import { runRequest, type RequestHooks } from "../hooks.js";
import { priced, type Pricing } from "../pricing.js";
import { modelCatalog, type ModelCatalog } from "../models.js";
import { reportedCost } from "../shared/usage.js";
import type { CostReader, Usage } from "../types.js";
import { endpointURL } from "../shared/request-options.js";
import { assertHeaderValues, formatConnectionError, normalizeHttpError } from "../shared/errors.js";
import { isRecord } from "../shared/json.js";
import type { TranscriptionProvider, TranscriptionRequest } from "../transcription.js";

export type OpenAICompatibleTranscriptionOptions = {
  pricing?: Pricing;
  hooks?: RequestHooks<TranscriptionRequest>;
  readCost?: CostReader;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  name?: string;
};

export const openAICompatibleTranscription = (
  model: string,
  options: OpenAICompatibleTranscriptionOptions,
): TranscriptionProvider & ModelCatalog => {
  const url = endpointURL(options.baseURL, "audio/transcriptions");
  const name = options.name ?? "openai-compatible";
  // `Headers` rejects an invalid value with a message that repeats it, so check before building them.
  assertHeaderValues(name, { ...options.headers });
  if (options.apiKey) assertHeaderValues(name, { Authorization: `Bearer ${options.apiKey}` });
  const headers = new Headers(options.headers);
  // Fetch must supply the multipart boundary, including with custom headers.
  headers.delete("Content-Type");
  if (options.apiKey) headers.set("Authorization", `Bearer ${options.apiKey}`);

  const info = { name, model, pricing: options.pricing };
  async function send(request: TranscriptionRequest, noteUsage: (usage: Usage) => void) {
    request.signal?.throwIfAborted();
    const body = new FormData();
    // Bun.file().name can contain a local path; only upload the basename.
    const fileName = "name" in request.file && typeof request.file.name === "string"
      ? request.file.name.split(/[\\/]/).at(-1)
      : undefined;
    const filename = request.filename ?? fileName;
    if (filename !== undefined) body.append("file", request.file, filename);
    else body.append("file", request.file);
    body.append("model", model);
    body.append("response_format", "json");
    if (request.language !== undefined) body.append("language", request.language);
    if (request.prompt !== undefined) body.append("prompt", request.prompt);

    const validSeconds = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    function aborted(error: unknown): never {
      if (request.signal?.aborted && validSeconds(request.audioSeconds)) {
        noteUsage(priced({
          input: 0, output: 0, total: 0, audioSeconds: request.audioSeconds, estimated: true,
        }, info.pricing));
      }
      request.signal?.throwIfAborted();
      throw new Error(formatConnectionError(name, error));
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: request.signal,
    }).catch(aborted);
    if (!response.ok) {
      const normalized = await normalizeHttpError(name, response);
      request.signal?.throwIfAborted();
      throw new Error(normalized.error);
    }

    const raw = await response.text().catch(aborted);
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error(`${name} returned invalid transcription JSON.`);
    }
    if (!isRecord(payload)) throw new Error(`${name} returned a transcription without a string text field.`);
    const rawUsage = isRecord(payload.usage) ? payload.usage : undefined;
    const cost = reportedCost(rawUsage, options.readCost);
    const duration = [rawUsage?.seconds, rawUsage?.audio_duration_seconds, payload.duration].find(validSeconds);
    const seconds = duration ?? (validSeconds(request.audioSeconds) ? request.audioSeconds : undefined);
    const input = typeof rawUsage?.input_tokens === "number" ? rawUsage.input_tokens : 0;
    const output = typeof rawUsage?.output_tokens === "number" ? rawUsage.output_tokens : 0;
    const usage = priced({
      input, output, total: input + output,
      ...(seconds !== undefined && { audioSeconds: seconds }),
      ...(seconds !== undefined && duration === undefined && { estimated: true }),
      ...(cost && { reportedCost: cost }),
    }, info.pricing);
    if (rawUsage || seconds !== undefined) noteUsage(usage);
    if (typeof payload.text !== "string") throw new Error(`${name} returned a transcription without a string text field.`);
    if (!input && !output && !cost && seconds === undefined) return { text: payload.text };
    return { text: payload.text, usage };
  }
  return {
    ...modelCatalog(options), ...info,
    transcribe: request => runRequest(info, request, "transcription", options.hooks, send),
  };
};
