import type { Usage } from "../types.js";
import { safeJsonParse } from "./json.js";

const parseErrorMessage = (rawText: string) => {
  const parsed = safeJsonParse<Record<string, unknown>>(rawText);
  if (!parsed) return { message: rawText };

  const nestedError = parsed.error as Record<string, unknown> | undefined;
  const message =
    (typeof nestedError?.message === "string" && nestedError.message) ||
    (typeof parsed.message === "string" && parsed.message) ||
    rawText;
  const code =
    (typeof nestedError?.code === "string" && nestedError.code) ||
    (typeof parsed.code === "string" && parsed.code) ||
    undefined;

  return { message, code };
};

export const isRetryableStatus = (status: number) =>
  status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;

const CONTEXT_OVERFLOW_PATTERNS = [
  /context[ _](length|window|size)/,
  /maximum (context|model) length/,
  /(prompt|input|context|messages?) (is )?too long/,
  /max(imum)? tokens exceeded/,
  /token limit/,
  /reduce the length/,
  /exceeds the maximum number of tokens/,
  /too large for model/,
];

export const isContextOverflow = (status: number, message: string) => {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  const lower = message.toLowerCase();
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(lower));
};

const toInt = (value: string) => parseInt(value.replace(/,/g, ""), 10);

/**
 * Try to extract an overflow ratio from a provider error message.
 * Many providers include token counts like:
 * "maximum context length is 32768 tokens ... your prompt contains 45000 tokens"
 * Anthropic uses "prompt is too long: 210000 tokens > 200000 maximum".
 */
export const parseOverflowRatio = (message: string): number | undefined => {
  const anthropicMatch = message.match(/([\d,]+)\s*tokens\s*>\s*([\d,]+)\s*maximum/i);
  if (anthropicMatch?.[1] && anthropicMatch[2]) {
    const max = toInt(anthropicMatch[2]);
    return max > 0 ? toInt(anthropicMatch[1]) / max : undefined;
  }
  const maxMatch = message.match(
    /(?:maximum|max)\s+(?:context\s+)?(?:length|window|limit)\s+(?:is|of)\s+([\d,]+)/i,
  );
  const actualMatch = message.match(
    /(?:resulted?\s+in|contains?\s+(?:at\s+least\s+)?|received|totale?\s+of\s+(?:at\s+least\s+)?)\s*([\d,]+)\s*(?:tokens|input)/i,
  );
  if (!maxMatch?.[1] || !actualMatch?.[1]) return undefined;
  const max = toInt(maxMatch[1]);
  const actual = toInt(actualMatch[1]);
  return max > 0 ? actual / max : undefined;
};

/** An error body only feeds the error message; anything past this budget is dropped. */
export const ERROR_BODY_LIMIT_BYTES = 64 * 1024;

export type ErrorBodyLimits = {
  /** Gives up when one read stalls this long. */
  idleMs?: number;
  /** Gives up at this time (`Date.now()` milliseconds), however the body flows. */
  deadlineAt?: number;
  /** Gives up when aborted, also when the response body ignores the request's signal. */
  signal?: AbortSignal;
  /** Called with the first non-empty chunk. */
  onFirstByte?: () => void;
};

/**
 * Reads at most `ERROR_BODY_LIMIT_BYTES` of an error body. The status is already known, so a
 * stalled, failed, or oversized body still yields the error with what arrived.
 */
export const readErrorBody = async (response: Response, limits: ErrorBodyLimits = {}): Promise<string> => {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let truncated = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      // A non-positive idle limit is disabled; an absolute deadline that has passed ends the read.
      const idleMs = limits.idleMs !== undefined && limits.idleMs > 0 ? limits.idleMs : undefined;
      const waits = [idleMs, limits.deadlineAt === undefined ? undefined : limits.deadlineAt - Date.now()]
        .filter((ms): ms is number => ms !== undefined && Number.isFinite(ms));
      const waitMs = waits.length > 0 ? Math.min(...waits) : undefined;
      if ((waitMs !== undefined && waitMs <= 0) || limits.signal?.aborted) break;
      let stop: (() => void) | undefined;
      const stalled = new Promise<"stalled">((resolve) => {
        stop = () => resolve("stalled");
        if (waitMs !== undefined) timeout = setTimeout(stop, waitMs);
        limits.signal?.addEventListener("abort", stop, { once: true });
      });
      const result = await Promise.race([reader.read(), stalled]);
      clearTimeout(timeout);
      if (stop) limits.signal?.removeEventListener("abort", stop);
      if (result === "stalled" || result.done) break;
      if (result.value.byteLength > 0) limits.onFirstByte?.();
      const chunk = result.value.subarray(0, ERROR_BODY_LIMIT_BYTES - bytes);
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      if (chunk.byteLength < result.value.byteLength || bytes >= ERROR_BODY_LIMIT_BYTES) {
        truncated = true;
        break;
      }
    }
  } catch {
    // A failed body read leaves the diagnostics read so far.
  } finally {
    clearTimeout(timeout);
    void reader.cancel().catch(() => {});
  }
  // A cut body drops its incomplete last character instead of flushing a replacement character.
  return truncated ? text : text + decoder.decode();
};

/** `retry-after-ms` (OpenAI) wins over the standard `retry-after` seconds or HTTP date. */
export const parseRetryAfterMs = (headers: Headers, now = Date.now()): number | undefined => {
  const milliseconds = Number(headers.get("retry-after-ms")?.trim() || Number.NaN);
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return milliseconds;
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1_000 : undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
};

export const normalizeHttpError = async (
  label: string,
  response: Response,
  retryableOverride?: boolean,
  limits?: ErrorBodyLimits,
) => {
  const rawText = await readErrorBody(response, limits);
  const { message, code } = parseErrorMessage(rawText);
  const fullMessage = code ? `${message} (code: ${code})` : message || `HTTP ${response.status}`;
  const contextOverflow = isContextOverflow(response.status, fullMessage);
  return {
    error: `${label} ${response.status}: ${fullMessage}`,
    retryable: retryableOverride ?? isRetryableStatus(response.status),
    status: response.status,
    ...(code !== undefined ? { code } : {}),
    ...withRetryAfter(parseRetryAfterMs(response.headers)),
    contextOverflow,
    overflowRatio: contextOverflow ? parseOverflowRatio(fullMessage) : undefined,
  };
};

const withRetryAfter = (retryAfterMs: number | undefined) => (retryAfterMs !== undefined ? { retryAfterMs } : {});

/**
 * Runtimes reject a request header with a message that repeats its value, which can be an API key,
 * so such a message never becomes part of an error.
 */
export const withoutHeaderValues = (message: string) => (/header/i.test(message) ? "a request header was rejected" : message);

const connectionErrorMessage = (error: unknown) => withoutHeaderValues(error instanceof Error ? error.message : String(error));

export const formatConnectionError = (label: string, error: unknown) =>
  `${label} connection failed: ${connectionErrorMessage(error)}`;

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;

/**
 * A request whose connection failed; `code` is the runtime's, such as `ECONNREFUSED`. Bun sets it
 * on the error, Node on its `cause`.
 */
/** The runtime's error code (`ECONNRESET`, …); Bun sets it on the error, Node on its `cause`. */
export const runtimeErrorCode = (error: unknown) => errorCode(error) ?? (error instanceof Error ? errorCode(error.cause) : undefined);

export const normalizeConnectionError = (label: string, error: unknown) => {
  const code = runtimeErrorCode(error);
  return { error: formatConnectionError(label, error), retryable: true, ...(code !== undefined ? { code } : {}) };
};

/** Best-effort accounting only. A timeout or connection reset may follow billable work. */
export function rejectedBeforeGeneration({ status, code }: { status?: number; code?: string }) {
  if (status !== undefined) return (status >= 400 && status < 500 && status !== 408) || status === 503;
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

export type ProviderErrorDetails = {
  /** Last usage snapshot received before failure, if any. */
  usage?: Usage;
  /**
   * `timeout` when a provider deadline ended the request, `invalid_request` when the request could
   * not be built locally and nothing was sent, `provider_error` otherwise.
   */
  kind: "provider_error" | "timeout" | "invalid_request";
  retryable: boolean;
  /** HTTP status of a rejected request. */
  status?: number;
  /** Provider error code from the body, or the runtime's connection error code. */
  code?: string;
  /** How long the provider asked the caller to wait (`retry-after-ms` or `retry-after`). */
  retryAfterMs?: number;
  contextOverflow?: boolean;
  overflowRatio?: number;
  /** The deadline that ended the request, when `kind` is `timeout`. */
  scope?: "provider_first_byte" | "provider_idle";
};

/**
 * A failed provider request from `complete()`. It carries what a caller
 * needs to decide on a retry; nessi itself never retries. Caller aborts throw the signal's reason.
 */
export class ProviderError extends Error implements ProviderErrorDetails {
  override readonly name = "ProviderError";
  readonly usage?: Usage;
  readonly kind: ProviderErrorDetails["kind"];
  readonly retryable: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly contextOverflow?: boolean;
  readonly overflowRatio?: number;
  readonly scope?: ProviderErrorDetails["scope"];

  constructor(message: string, details: ProviderErrorDetails, options?: { cause?: unknown }) {
    super(message, options);
    this.kind = details.kind;
    if (details.usage) this.usage = details.usage;
    this.retryable = details.retryable;
    if (details.status !== undefined) this.status = details.status;
    if (details.code !== undefined) this.code = details.code;
    if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
    if (details.contextOverflow !== undefined) this.contextOverflow = details.contextOverflow;
    if (details.overflowRatio !== undefined) this.overflowRatio = details.overflowRatio;
    if (details.scope !== undefined) this.scope = details.scope;
  }
}


/** A request nessi cannot build, such as an unsupported file type; retrying cannot help. */
export const invalidRequestError = (message: string, options?: { cause?: unknown }) =>
  new ProviderError(message, { kind: "invalid_request", retryable: false }, options);

/** A header value `fetch` accepts once it trims surrounding whitespace: Latin-1 without NUL, CR or LF. */
const validHeaderValue = (value: unknown) =>
  typeof value === "string" && /^[^\0\r\n\u0100-\uffff]*$/.test(value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, ""));

/**
 * Rejects a request before it leaves when a header value is invalid, for example an API key with a
 * line break from a secret file. The error names the header and never contains its value.
 */
export const assertHeaderValues = (label: string, headers: Record<string, string>) => {
  for (const [header, value] of Object.entries(headers)) {
    if (!validHeaderValue(value)) {
      throw invalidRequestError(`${label} request has an invalid value for the "${header}" header; check the API key and custom headers.`);
    }
  }
};

/** Runs a local request-building step; its failures are `invalid_request` and nothing is sent. */
export const buildRequest = <T>(label: string, build: () => T): T => {
  try {
    return build();
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw invalidRequestError(`${label} request could not be built: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
};

/** The request body as JSON; values JSON cannot represent fail before anything is sent. */
export const serializeRequest = (label: string, body: unknown) => {
  try {
    return JSON.stringify(body);
  } catch (error) {
    throw invalidRequestError(`${label} request is not serializable: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
};


/** A stream record that is not a JSON object; content it carried would otherwise vanish. */
export const malformedRecordError = (label: string) => ({
  type: "error" as const,
  error: `${label} sent a malformed stream record.`,
  retryable: true,
});

/**
 * An error envelope inside an HTTP 200 body or stream: `{ error: {...} }`, `{ error: "..." }`, or
 * Mistral's `{ object: "error", message }`. Returns `undefined` for other records.
 */
export const errorEnvelope = (
  label: string,
  record: Record<string, unknown>,
  /** Retryability of a string error code; unknown codes are retryable. */
  retryableCode?: (code: string) => boolean,
) => {
  const nested = record.error;
  const fields = typeof nested === "object" && nested !== null
    ? nested as Record<string, unknown>
    : record.object === "error" || record.type === "error" ? record : undefined;
  if (!fields && typeof nested !== "string") return undefined;
  const message = typeof nested === "string"
    ? nested
    : typeof fields?.message === "string" ? fields.message : "unknown error";
  const rawCode = fields?.code ?? fields?.type ?? fields?.status;
  const status = typeof rawCode === "number" ? rawCode : undefined;
  const code = typeof rawCode === "string" ? rawCode : undefined;
  const contextOverflow = isContextOverflow(status ?? 400, message);
  return {
    error: `${label} error: ${message}${code ? ` (code: ${code})` : ""}`,
    retryable: contextOverflow
      ? false
      : status !== undefined
        ? isRetryableStatus(status)
        : code !== undefined && retryableCode ? retryableCode(code) : true,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    contextOverflow,
    overflowRatio: contextOverflow ? parseOverflowRatio(message) : undefined,
  };
};

export const streamEndedError = (label: string) => ({
  type: "error" as const,
  error: `${label} stream ended unexpectedly before completion.`,
  retryable: true,
});
