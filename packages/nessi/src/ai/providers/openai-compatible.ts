import { withRequestHooks } from "../chat-request.js";
import { modelCatalog, type ModelCatalog } from "../models.js";
import { inBandReasoning } from "../shared/in-band-reasoning.js";
import { buildRequest, errorEnvelope, malformedRecordError, streamEndedError } from "../shared/errors.js";
import { assertOnlySupportedFiles } from "../shared/messages.js";
import { parseJsonRecord, stringifyJson, toolArgumentsText } from "../shared/json.js";
import { endpointURL, resolveReasoning, withExtraBody } from "../shared/request-options.js";
import { MAX_STREAM_RECORD_CHARS, StreamRecordTooLargeError } from "../shared/sse.js";
import { openSSEStream } from "../shared/stream-helpers.js";
import { normalizeProviderStream } from "../shared/tool-stream-normalizer.js";
import { createStrictToolCallIdFactory, fallbackToolCallPrefix } from "../shared/tool-call-ids.js";
import { toOpenAITools } from "../shared/tools.js";
import { makeUsage, reportedCost } from "../shared/usage.js";
import type {
  AssistantStopReason,
  GenerateRequest,
  Message,
  OpenAICompatibleConfig,
  Provider,
  RawStreamEvent,
  StreamEvent,
  Usage,
} from "../types.js";

type OAIMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OAIContentPart[] | null;
  reasoning_details?: Record<string, unknown>[];
  tool_calls?: OAIToolCall[];
  tool_call_id?: string;
  name?: string;
};

type OAIContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } } | OAIThinkingChunk;

/** Typed reasoning chunk some endpoints (Mistral Magistral) use inside `content`. */
type OAIThinkingChunk = { type: "thinking"; thinking: Array<{ type: "text"; text: string }> | string; signature?: string };

/** `content` as a string, or as typed text and reasoning chunks. */
type OAIResponseContent = string | null | Array<{ type: "text"; text: string } | OAIThinkingChunk | { type: string }>;

const chunkThinking = (chunk: OAIThinkingChunk) =>
  typeof chunk.thinking === "string" ? chunk.thinking : chunk.thinking.map((part) => part.text ?? "").join("");

/** Gemini's OpenAI API carries a call's thought signature next to the call. */
type GoogleExtraContent = { google?: { thought_signature?: string } };

type OAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: GoogleExtraContent;
};

/** Gemini's documented placeholder for a call it did not sign, such as one from another provider. */
const UNSIGNED_GOOGLE_CALL = "skip_thought_signature_validator";

/** OpenRouter-style reasoning item: reasoning.text, reasoning.summary or reasoning.encrypted. */
type ReasoningDetail = Record<string, unknown> & { type?: string; text?: string; summary?: string; index?: number };

const readableReasoning = (detail: ReasoningDetail) =>
  (typeof detail.text === "string" ? detail.text : "") || (typeof detail.summary === "string" ? detail.summary : "");

type SSEChunk = {
  id?: string;
  /** Some gateways (e.g. OpenRouter) report failures after the response started as an error chunk. */
  error?: { message?: string; code?: number | string };
  choices?: Array<{
    index: number;
    delta: {
      content?: OAIResponseContent;
      refusal?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      reasoning_details?: ReasoningDetail[];
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
        extra_content?: GoogleExtraContent;
      }>;
    };
    finish_reason: string | null;
    native_finish_reason?: string;
  }>;
  usage?: {
    /** Includes `prompt_tokens_details.cached_tokens`. */
    prompt_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
      cache_creation_tokens?: number;
      created_cache_tokens?: number;
    } | null;
    /** Includes `reasoning_tokens` in `completion_tokens`. */
    completion_tokens_details?: { reasoning_tokens?: number } | null;
    completion_tokens?: number;
    total_tokens?: number;
  };
};

type OpenAIStreamDelta = NonNullable<NonNullable<SSEChunk["choices"]>[number]>["delta"];

const normalizeToolCallIds = (mode: OpenAICompatibleConfig["compat"]) =>
  mode?.toolCallIdPolicy === "strict9";

// A repeated gateway footer must never turn a failed or incomplete answer into a success.
const finishReason = (previous: AssistantStopReason | undefined, reason: string): AssistantStopReason => {
  if (previous === "error") return previous;
  switch (reason) {
    case "eos":
    case "eos_token":
    case "stop_sequence":
    case "end_turn":
    case "stop":
    case "end": return previous ?? "stop";
    case "tool_calls":
    case "function_call": return previous === "max_tokens" ? previous : "tool_use";
    case "length":
    case "model_length": return "max_tokens";
    default: return "error";
  }
};

const responseFormatName = (name: string | undefined) => {
  const safe = (name ?? "structured_output").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return safe || "structured_output";
};

const applyResponseFormat = (
  body: Record<string, unknown>,
  request: GenerateRequest,
  config: OpenAICompatibleConfig,
) => {
  if (!request.responseFormat) return;
  const mode = config.compat?.structuredOutput ?? "response_format";
  if (mode === false) return;
  if (mode === "vllm_structured_outputs") {
    body.structured_outputs = { json: request.responseFormat.schema };
    return;
  }
  body.response_format = {
    type: "json_schema",
    json_schema: {
      name: responseFormatName(request.responseFormat.name),
      schema: request.responseFormat.schema,
      strict: true,
    },
  };
};

const convertMessages = (messages: Message[], systemPrompt: string | undefined, config: OpenAICompatibleConfig) => {
  const result: OAIMessage[] = [];
  const strictIds = normalizeToolCallIds(config.compat);
  const makeStrictId = createStrictToolCallIdFactory();
  const pendingToolIds = new Map<string, string[]>();

  if (systemPrompt) result.push({ role: "system", content: systemPrompt });

  for (const message of messages) {
    if (message.role === "user") {
      assertOnlySupportedFiles(message.content, true, config.name);
      const parts: OAIContentPart[] = [];
      for (const part of message.content) {
        if (typeof part === "string") parts.push({ type: "text", text: part });
        else if (part.type === "text") parts.push({ type: "text", text: part.text });
        else {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${part.mediaType};base64,${part.data}` },
          });
        }
      }
      if (parts.length === 1 && parts[0]?.type === "text") result.push({ role: "user", content: parts[0].text });
      else result.push({ role: "user", content: parts });
      continue;
    }

    if (message.role === "assistant") {
      // `content_chunks` endpoints want their own reasoning back as typed chunks next to the text.
      const ownChunks = config.compat?.thinkingFormat === "content_chunks"
        && message.provider === config.name
        && message.content.some((block) => block.type === "thinking");
      const chunks: OAIContentPart[] = [];
      let text = "";
      const toolCalls: OAIToolCall[] = [];
      for (const block of message.content) {
        if (block.type === "thinking" && ownChunks) {
          chunks.push({
            type: "thinking",
            thinking: [{ type: "text", text: block.thinking }],
            ...(block.signature !== undefined ? { signature: block.signature } : {}),
          });
        } else if (block.type === "text") {
          text += block.text;
          if (ownChunks && block.text) chunks.push({ type: "text", text: block.text });
        } else if (block.type === "tool_call") {
          const mappedId = strictIds ? makeStrictId(block.id) : block.id;
          if (strictIds) {
            const queue = pendingToolIds.get(block.id) ?? [];
            queue.push(mappedId);
            pendingToolIds.set(block.id, queue);
          }
          toolCalls.push({
            id: mappedId,
            type: "function",
            function: { name: block.name, arguments: stringifyJson(block.args) },
            ...(config.compat?.toolCallSignatures === "google"
              ? {
                extra_content: {
                  google: {
                    thought_signature: (message.provider === config.name ? block.signature : undefined) ?? UNSIGNED_GOOGLE_CALL,
                  },
                },
              }
              : {}),
          });
        }
      }
      const out: OAIMessage = { role: "assistant", content: ownChunks ? chunks : text || null };
      // Reasoning items go back unchanged, and only to the provider that produced them.
      const details = message.provider === config.name
        ? message.content.flatMap((block) => (block.type === "thinking" && block.details ? block.details : []))
        : [];
      if (details.length > 0) out.reasoning_details = details;
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      result.push(out);
      continue;
    }

    let toolCallId = message.callId;
    if (strictIds) {
      const queue = pendingToolIds.get(message.callId);
      const mapped = queue?.shift();
      if (!mapped) continue;
      toolCallId = mapped;
      if (queue && queue.length === 0) pendingToolIds.delete(message.callId);
    }
    const toolMessage: OAIMessage = {
      role: "tool",
      tool_call_id: toolCallId,
      content: stringifyJson(message.result),
    };
    if (config.compat?.requiresToolResultName) toolMessage.name = message.name;
    result.push(toolMessage);
  }

  return result;
};

const usageFromChunk = (chunk: SSEChunk, readCost: OpenAICompatibleConfig["readCost"]): Usage | undefined => {
  if (!chunk.usage) return undefined;
  const usage = makeUsage(chunk.usage.prompt_tokens ?? 0, chunk.usage.completion_tokens ?? 0);
  const details = chunk.usage.prompt_tokens_details;
  const cacheRead = details?.cached_tokens;
  const cacheWrite = details?.cache_write_tokens ?? details?.cache_creation_tokens ?? details?.created_cache_tokens;
  if (cacheRead !== undefined && Number.isSafeInteger(cacheRead) && cacheRead >= 0) usage.cacheRead = cacheRead;
  if (cacheWrite !== undefined && Number.isSafeInteger(cacheWrite) && cacheWrite >= 0) usage.cacheWrite = cacheWrite;
  const cost = reportedCost(chunk.usage, readCost);
  if (cost) usage.reportedCost = cost;
  const reasoning = chunk.usage.completion_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined && Number.isSafeInteger(reasoning) && reasoning >= 0) usage.reasoning = reasoning;
  return usage;
};

const thinkingFromDelta = (delta: OpenAIStreamDelta, config: OpenAICompatibleConfig) => {
  if (config.compat?.thinkingFormat === "none") return "";
  const text = delta.reasoning || delta.reasoning_content || "";
  const details = (delta.reasoning_details ?? []).map(readableReasoning).join("");
  // Select one representation per delta; providers may send the same text in multiple fields.
  return config.compat?.thinkingFormat === "text" ? text || details : details || text;
};

/** Sends the reasoning effort in the configured wire format. */
const applyReasoning = (body: Record<string, unknown>, request: GenerateRequest, config: OpenAICompatibleConfig) => {
  const effort = resolveReasoning(request, config);
  if (effort === undefined) return;
  if (config.compat?.reasoningFormat === "openrouter") body.reasoning = { effort };
  else body.reasoning_effort = effort;
};

export const openAICompatible = (config: OpenAICompatibleConfig): Provider & ModelCatalog => {
  const url = endpointURL(config.baseURL, "chat/completions");
  const contextWindow = config.contextWindow ?? 128_000;
  const resolveTemperature = (request: GenerateRequest) => request.temperature ?? config.temperature;

  const provider: Provider & ModelCatalog = {
    ...modelCatalog(config),
    name: config.name,
    family: "openai-compatible",
    model: config.model,
    contextWindow,
    capabilities: {
      streaming: true,
      tools: true,
      images: true,
      thinking: config.compat?.thinkingFormat !== "none",
      usage: true,
      structuredOutput: config.compat?.structuredOutput !== undefined && config.compat.structuredOutput !== false,
      ...(config.compat?.structuredOutput === "vllm_structured_outputs" ? { strictStructuredOutput: false } : {}),
    },

    stream(request: GenerateRequest): AsyncIterable<StreamEvent> {
      const raw = async function* (): AsyncIterable<RawStreamEvent> {
      const messages = buildRequest(config.name, () => convertMessages(request.messages, request.systemPrompt, config));
      const tools = request.tools?.length ? toOpenAITools(request.tools) : undefined;

      const body: Record<string, unknown> = {
        model: config.model,
        messages,
        stream: true,
      };
      if (config.compat?.supportsUsageInStreaming !== false) {
        body.stream_options = { include_usage: true };
      }
      if (tools) body.tools = tools;
      applyResponseFormat(body, request, config);
      const temperature = resolveTemperature(request);
      if (temperature !== undefined) body.temperature = temperature;
      if (request.maxOutputTokens !== undefined) {
        body[config.compat?.maxTokensField ?? "max_completion_tokens"] = request.maxOutputTokens;
      }
      applyReasoning(body, request, config);

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...config.headers,
      };
      if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

      const result = await openSSEStream(
        url,
        headers,
        withExtraBody(body, request, config),
        config.name,
        request.signal,
        contextWindow,
        config.timeouts,
        request.onTransport,
      );

      if (!result.ok) {
        yield result.error;
        return;
      }

      type ToolBuffer = { index: number; callId: string; hasId: boolean; name: string; earlyArgs: string; started: boolean; signature?: string };
      const byId = new Map<string, ToolBuffer>();
      let argumentChars = 0;
      const signatureOf = (toolCall: { extra_content?: GoogleExtraContent }) =>
        config.compat?.toolCallSignatures === "google" ? toolCall.extra_content?.google?.thought_signature || undefined : undefined;
      const toolBuffers = new Map<number, ToolBuffer>();
      const pendingToolCalls: ToolBuffer[] = [];
      let latestUsage: Usage | undefined;
      let latestFinishReason: AssistantStopReason | undefined;
      let streamFailure: string | undefined;
      const idPrefix = fallbackToolCallPrefix(config.name);
      let sawDone = false;
      // Reasoning items arrive in pieces keyed by `index`, sometimes with the signature after the
      // answer started; they are completed over the whole stream and attached once at the end.
      const reasoningItems = new Map<number, ReasoningDetail>();
      const collectReasoningDetail = (detail: ReasoningDetail, position: number) => {
        const index = typeof detail.index === "number" ? detail.index : position;
        const current = reasoningItems.get(index);
        if (!current) {
          reasoningItems.set(index, { ...detail });
          return;
        }
        for (const [key, value] of Object.entries(detail)) {
          const previous = current[key];
          if ((key === "text" || key === "summary" || key === "data") && typeof value === "string" && typeof previous === "string") {
            current[key] = previous + value;
          } else if (value !== undefined && value !== null && value !== "") {
            current[key] = value;
          }
        }
      };
      const contentReasoning = inBandReasoning(config.model, resolveReasoning(request, config) !== "none");
      const contentSpans = function* (spans: ReturnType<typeof contentReasoning.push>): Generator<RawStreamEvent> {
        for (const span of spans) {
          if (span.type === "thinking" && config.compat?.thinkingFormat === "none") continue;
          if (span.type === "thinking" && pendingToolCalls.length > 0) deferredThinking += span.delta;
          else yield span;
        }
      };
      let deferredThinking = "";
      let refused = false;
      const flushDeferredThinking = function* (): Generator<RawStreamEvent> {
        if (!deferredThinking) return;
        const delta = deferredThinking;
        deferredThinking = "";
        yield { type: "thinking", delta };
      };
      const flushReasoningDetails = function* (): Generator<RawStreamEvent> {
        if (reasoningItems.size === 0) return;
        const details = [...reasoningItems.entries()].sort(([left], [right]) => left - right).map(([, item]) => item);
        reasoningItems.clear();
        yield { type: "thinking", delta: "", details };
      };
      const startToolCall = function* (buffer: ToolBuffer, force = false): Generator<RawStreamEvent> {
        if (buffer.started || (!force && (!buffer.hasId || !buffer.name.trim()))) return;
        buffer.started = true;
        yield { type: "tool_start", callId: buffer.callId, name: buffer.name };
        if (buffer.earlyArgs) {
          yield { type: "tool_delta", callId: buffer.callId, argsDelta: buffer.earlyArgs };
          buffer.earlyArgs = "";
        }
      };
      const flushToolCalls = function* (): Generator<RawStreamEvent> {
        for (const buffer of pendingToolCalls) {
          yield* startToolCall(buffer, true);
          yield {
            type: "tool_call",
            callId: buffer.callId,
            name: buffer.name,
            ...(buffer.signature !== undefined ? { signature: buffer.signature } : {}),
          };
        }
        toolBuffers.clear();
        byId.clear();
        pendingToolCalls.length = 0;
      };

      try {
      for await (const event of result.events) {
        if (event.data === "[DONE]") {
          sawDone = true;
          break;
        }
        if (!event.data.trim()) continue;
        const chunk = parseJsonRecord<SSEChunk>(event.data);
        if (!chunk) {
          yield* contentSpans(contentReasoning.flush(true));
          if (latestUsage) yield { type: "usage", usage: latestUsage };
          yield malformedRecordError(config.name);
          return;
        }
        const envelope = errorEnvelope(`${config.name} stream`, chunk);
        if (envelope) {
          yield* contentSpans(contentReasoning.flush(true));
          const usage = usageFromChunk(chunk, config.readCost) ?? latestUsage;
          if (usage) yield { type: "usage", usage };
          yield { type: "error", ...envelope };
          return;
        }

        const choice = chunk.choices?.[0];
        const usage = usageFromChunk(chunk, config.readCost);
        if (usage) {
          latestUsage = usage;
          // Mid-answer snapshots survive a later disconnect. Footer usage goes on the final event.
          if (choice && !choice.finish_reason && !latestFinishReason) yield { type: "usage", usage };
        }
        if (!choice) continue;
        const delta = choice.delta ?? {};
        if (delta.content || delta.refusal) {
          for (const buffer of pendingToolCalls) yield* startToolCall(buffer, true);
        }

        // Typed reasoning chunks carry the signature; the plain fields would only repeat their text.
        const chunkedThinking = Array.isArray(delta.content) && delta.content.some((chunk) => chunk.type === "thinking");
        const thinking = chunkedThinking ? "" : thinkingFromDelta(delta, config);
        if (thinking || chunkedThinking) yield* contentSpans(contentReasoning.structured());
        // Reasoning that arrives while a tool call is still streaming waits until the call is complete.
        if (thinking && pendingToolCalls.length > 0) deferredThinking += thinking;
        else if (thinking) yield { type: "thinking", delta: thinking };
        if (config.compat?.thinkingFormat !== "none" && config.compat?.thinkingFormat !== "text") {
          (delta.reasoning_details ?? []).forEach(collectReasoningDetail);
        }
        if (typeof delta.content === "string") {
          if (delta.content) yield* contentSpans(contentReasoning.push(delta.content));
        } else {
          for (const chunk of delta.content ?? []) {
            if (chunk.type === "text" && "text" in chunk) {
              if (chunk.text) yield* contentSpans(contentReasoning.push(chunk.text));
            } else if (chunk.type === "thinking" && "thinking" in chunk && config.compat?.thinkingFormat !== "none") {
              const text = chunkThinking(chunk);
              if (text) yield { type: "thinking", delta: text };
              if (chunk.signature) yield { type: "thinking", delta: "", signature: chunk.signature };
            }
          }
        }
        if (delta.refusal) {
          yield* contentSpans(contentReasoning.flush(true));
          refused = true;
          yield { type: "text", delta: delta.refusal };
        }

        if (delta.tool_calls) {
          yield* contentSpans(contentReasoning.flush());
          for (const [position, toolCall] of delta.tool_calls.entries()) {
            const id = toolCall.id?.trim() ? toolCall.id : undefined;
            const named = id ? byId.get(id) : undefined;
            const index = toolCall.index ?? named?.index ?? position;
            // A missing index is common on continuations. Never assign an unaddressed
            // argument fragment to the first of several active calls by accident.
            if (!Number.isSafeInteger(index) || index < 0 || (named && named.index !== index)
              || (!id && toolCall.index == null && pendingToolCalls.length > 1 && delta.tool_calls.length === 1)) {
              if (latestUsage) yield { type: "usage", usage: latestUsage };
              yield { type: "error", error: "Ambiguous tool call id or index in one response.", retryable: false };
              return;
            }
            let buffer = named ?? toolBuffers.get(index);
            // A new id can reuse an index. The first id may arrive after the arguments.
            if (!buffer || (id && buffer.hasId && id !== buffer.callId)) {
              buffer = { index, callId: `${idPrefix}-${index}`, hasId: false, name: "", earlyArgs: "", started: false };
              pendingToolCalls.push(buffer);
            }
            toolBuffers.set(index, buffer);
            if (id && !buffer.hasId) {
              byId.set(id, buffer);
              buffer.callId = id;
              buffer.hasId = true;
            }
            const name = toolCall.function?.name;
            if (name && name !== buffer.name) buffer.name += name;
            buffer.signature = signatureOf(toolCall) ?? buffer.signature;
            const argsDelta = toolArgumentsText(toolCall.function?.arguments);
            argumentChars += argsDelta.length;
            if (argumentChars > MAX_STREAM_RECORD_CHARS) throw new StreamRecordTooLargeError();
            if (buffer.started) {
              if (argsDelta) yield { type: "tool_delta", callId: buffer.callId, argsDelta };
            } else {
              buffer.earlyArgs += argsDelta;
              yield* startToolCall(buffer);
            }
          }
        }

        // Some gateways translate an upstream failure to "stop". Keep reading for
        // the usage footer, but never finalize the pending calls from a failed stream.
        if (choice.native_finish_reason?.toLowerCase() === "malformed_response") {
          streamFailure = choice.native_finish_reason;
        } else if (choice.finish_reason === "network_error") streamFailure = choice.finish_reason;
        if (choice.finish_reason) latestFinishReason = finishReason(latestFinishReason, choice.finish_reason);
      }

      } catch (error) {
        if (latestUsage) yield { type: "usage", usage: latestUsage };
        yield* contentSpans(contentReasoning.flush(true));
        throw error;
      }
      if (streamFailure) {
        yield* contentSpans(contentReasoning.flush(true));
        if (latestUsage) yield { type: "usage", usage: latestUsage };
        yield { type: "error", error: `${config.name} ended the stream with ${streamFailure}.`, code: streamFailure, retryable: true };
        return;
      }
      yield* contentSpans(contentReasoning.flush(refused || latestFinishReason === "max_tokens" || latestFinishReason === "error" || (!latestFinishReason && !sawDone)));
      if (!latestFinishReason && !sawDone) {
        if (latestUsage) yield { type: "usage", usage: latestUsage };
        yield streamEndedError(config.name);
        return;
      }

      if (refused) latestFinishReason = "error";
      if (pendingToolCalls.length > 0) {
        // A provider-side stop or a length cut stays visible even with pending calls.
        if (latestFinishReason !== "error" && latestFinishReason !== "max_tokens") latestFinishReason = "tool_use";
        yield* flushToolCalls();
        yield* flushDeferredThinking();
      }
      yield* flushReasoningDetails();

      yield {
        type: "usage",
        usage: latestUsage ?? makeUsage(),
        finishReason: latestFinishReason ?? "stop",
      };
      };
      return normalizeProviderStream(raw(), { suppressTextAfterMalformedTool: true, toolArgsPreview: request.toolArgsPreview });
    },
  };

  if (!config.hooks && !config.pricing) return provider;
  return { ...withRequestHooks(provider, config.hooks, config.pricing), listModels: provider.listModels };
};
