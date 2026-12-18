import { reportedCost } from "../shared/usage.js";
import type { CostReader } from "../types.js";
import { endpointURL } from "../shared/request-options.js";
import { assertHeaderValues, formatConnectionError, normalizeHttpError } from "../shared/errors.js";
import type { TranscriptionProvider } from "../transcription.js";

export type OpenAICompatibleTranscriptionOptions = {
  readCost?: CostReader;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  name?: string;
};

export const openAICompatibleTranscription = (
  model: string,
  options: OpenAICompatibleTranscriptionOptions,
): TranscriptionProvider => {
  const url = endpointURL(options.baseURL, "audio/transcriptions");
  const name = options.name ?? "openai-compatible";
  // `Headers` rejects an invalid value with a message that repeats it, so check before building them.
  assertHeaderValues(name, { ...options.headers });
  if (options.apiKey) assertHeaderValues(name, { Authorization: `Bearer ${options.apiKey}` });
  const headers = new Headers(options.headers);
  // Fetch must supply the multipart boundary, including with custom headers.
  headers.delete("Content-Type");
  if (options.apiKey) headers.set("Authorization", `Bearer ${options.apiKey}`);

  return {
    name,
    model,
    async transcribe(request) {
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

      const response = await fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: request.signal,
      }).catch((error: unknown) => {
        request.signal?.throwIfAborted();
        throw new Error(formatConnectionError(name, error));
      });
      if (!response.ok) {
        const normalized = await normalizeHttpError(name, response);
        request.signal?.throwIfAborted();
        throw new Error(normalized.error);
      }

      const raw = await response.text();
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw new Error(`${name} returned invalid transcription JSON.`);
      }
      if (typeof payload !== "object" || payload === null
        || !("text" in payload) || typeof payload.text !== "string") {
        throw new Error(`${name} returned a transcription without a string text field.`);
      }
      const cost = reportedCost("usage" in payload ? payload.usage : undefined, options.readCost);
      return { text: payload.text, ...(cost && { cost }) };
    },
  };
};
