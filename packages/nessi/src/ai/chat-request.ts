import { estimateContextTokens } from "../utils.js";
import { lifecycle, type RequestHooks, type RequestScope } from "./hooks.js";
import { priced } from "./pricing.js";
import type { GenerateRequest, Provider, StreamEvent, Usage } from "./types.js";

type Chat = Pick<Provider, "model" | "stream" | "pricing"> & { name?: string };
type Attempt = { scope: RequestScope; requestId: string; request: GenerateRequest; used: boolean };
const attempt = Symbol("request");

/** One pass over canonical events. A preview is replaced by the corresponding completed tool call. */
function outputSize() {
  const blocks = new Map<string, number>();
  const previews = new Map<string, number>();
  return {
    add(event: StreamEvent) {
      if (event.type === "block_delta") blocks.set(event.blockId, (blocks.get(event.blockId) ?? 0) + event.delta.length);
      if (event.type === "tool_args_delta") previews.set(event.callId, (previews.get(event.callId) ?? 0) + event.delta.length);
      if (event.type === "block_end") {
        const { block } = event;
        if (block.type === "tool_call") previews.delete(block.id);
        blocks.set(event.blockId, block.type === "text" ? block.text.length : block.type === "thinking"
          ? block.thinking.length : block.name.length + (JSON.stringify(block.args)?.length ?? 0));
      }
    },
    estimate({ messages, systemPrompt, tools, responseFormat }: GenerateRequest, includeInput: boolean): Usage | undefined {
      const chars = [...blocks.values(), ...previews.values()].reduce((a, b) => a + b, 0);
      if (!chars && !includeInput) return;
      const input = estimateContextTokens(messages, { systemPrompt, tools, responseFormat });
      const output = Math.ceil(chars / 4);
      return { input, output, total: input + output, estimated: true };
    },
  };
}

/** The outer call supplies loop metadata. A provider hook runs closest to the transport. */
export async function* chatRequest(
  provider: Chat, original: GenerateRequest & { [attempt]?: Attempt }, hooks?: RequestHooks<GenerateRequest>,
  scope?: RequestScope, onSettled?: (usage: Usage) => void,
): AsyncGenerator<StreamEvent> {
  const { [attempt]: parent, ...clean } = original;
  const info = { name: provider.name ?? provider.model, model: provider.model, pricing: provider.pricing };
  // Claim the inherited ID before awaiting policy. Concurrent retries are distinct attempts.
  const inheritedId = parent && !parent.used ? parent.requestId : undefined;
  if (parent) parent.used = true;
  const requestScope = scope ?? parent?.scope ?? { kind: "chat" };
  const call = lifecycle(info, clean, requestScope, hooks, inheritedId);
  const ctx = call.context;
  const size = outputSize();
  let terminal = false;
  let dispatched = false;
  let timedOut = false;
  let active: Attempt | undefined;
  function fallback() {
    if (ctx.usage?.total || !provider.pricing && !hooks) return;
    let estimate: Usage | undefined;
    // A sent prefill may be billed even if cancellation or timeout preceded the first delta.
    const inputOnly = dispatched && (timedOut || ctx.signal?.aborted === true);
    try { estimate = size.estimate(active?.request ?? ctx.request, inputOnly); } catch { return; }
    if (estimate) ctx.usage = priced({ ...ctx.usage, ...estimate }, provider.pricing);
    return estimate && ctx.usage;
  }
  try {
    const request = await call.begin();
    active = { scope: requestScope, requestId: ctx.requestId, request, used: false };
    const forwarded = { ...request, [attempt]: active };
    if (provider.pricing || hooks) {
      forwarded.onTransport = report => {
        dispatched = !report.connectionCode && (report.status === undefined || (report.status >= 200 && report.status < 300));
        request.onTransport?.(report);
      };
    }
    for await (const event of provider.stream(forwarded)) {
      if (event.type === "usage") {
        ctx.usage = event.usage.total ? priced(event.usage, provider.pricing) : event.usage;
        if (event.finishReason) {
          terminal = true;
          ctx.status = event.finishReason === "error" ? "failed"
            : event.finishReason === "interrupted" || event.finishReason === "aborted" ? "aborted" : "completed";
          fallback();
        }
        yield { ...event, usage: ctx.usage };
      } else {
        if (event.type === "issue" && ["timeout", "runtime_error", "provider_error"].includes(event.issue.kind)) {
          terminal = true;
          timedOut = event.issue.kind === "timeout";
          call.fail(event.issue);
          const usage = fallback();
          if (usage) yield { type: "usage", usage };
        } else {
          if (event.type === "block_delta" || event.type === "tool_args_delta" || event.type === "block_end") call.token();
          if (provider.pricing || hooks) {
            try { size.add(event); } catch { /* An opaque custom block may not serialize. */ }
          }
        }
        yield event;
      }
    }
    if (!terminal && !ctx.request.signal?.aborted) ctx.status = "completed";
    const usage = fallback();
    if (usage) yield { type: "usage", usage };
  } catch (error) {
    call.fail(error);
    throw error;
  } finally {
    if (active) ctx.request = active.request;
    if (parent && inheritedId) parent.request = ctx.request;
    fallback();
    if (ctx.usage) onSettled?.(ctx.usage);
    await call.end();
  }
}

/** Adds request hooks and prices to a custom streaming provider. */
export function withRequestHooks(provider: Provider, hooks?: RequestHooks<GenerateRequest>, pricing = provider.pricing): Provider {
  // Class adapters may expose getters and methods on their prototype.
  const { name, family, model, contextWindow, capabilities, listModels } = provider;
  const source = { name, model, pricing, stream: provider.stream.bind(provider) };
  return {
    name, family, model, contextWindow, capabilities, pricing,
    ...(listModels && { listModels: listModels.bind(provider) }),
    stream: request => chatRequest(source, request, hooks),
  };
}
