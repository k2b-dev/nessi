import type {
  AssistantContentBlock,
  GenerateRequest,
  GenerateResult,
  Provider,
  Usage,
} from "./types.js";
import { chatRequest } from "./chat-request.js";
import type { RequestHooks, RequestScope } from "./hooks.js";
import { ProviderError } from "./shared/errors.js";
import { appendAssistantContentBlock, buildAssistantMessageFromContent } from "./shared/messages.js";

/**
 * One request as a single result: the provider's stream, collected. Failures throw a
 * `ProviderError`; a caller abort throws the signal's reason.
 */
export const complete = (
  /** `name`, when given, is recorded as the message's producer. */
  provider: Pick<Provider, "model" | "stream" | "pricing"> & { name?: string },
  request: GenerateRequest,
  hooks?: RequestHooks<GenerateRequest>,
): Promise<GenerateResult> => collectCompletion(provider, request, undefined, false, hooks);

export async function collectCompletion(
  provider: Pick<Provider, "model" | "stream" | "pricing"> & { name?: string },
  request: GenerateRequest,
  onUsage?: (usage: Usage) => void,
  requireFinish = false,
  hooks?: RequestHooks<GenerateRequest>,
  scope: RequestScope = { kind: "chat" },
): Promise<GenerateResult> {
  let usage: Usage | undefined;
  let finishReason: GenerateResult["finishReason"] | undefined;
  const content: AssistantContentBlock[] = [];
  let malformed: string | undefined;

  for await (const event of chatRequest(provider, request, hooks, scope, onUsage)) {
    switch (event.type) {
      // Previews are display-only; only block_end contributes to the result.
      case "tool_args_delta":
      case "block_start":
      case "block_delta":
        break;
      case "block_end":
        appendAssistantContentBlock(content, event.block);
        break;
      case "issue": {
        const { issue } = event;
        // A caller abort surfaces from the stream as a failed request; keep the caller's reason.
        if (issue.kind === "timeout" && issue.scope !== "tool") {
          request.signal?.throwIfAborted();
          throw new ProviderError(issue.message, { usage, kind: "timeout", retryable: issue.retryable, scope: issue.scope });
        }
        if (issue.kind === "provider_error") {
          request.signal?.throwIfAborted();
          const { kind, message, notSent, ...details } = issue;
          // A request nessi could not build keeps that kind; it was never sent.
          throw new ProviderError(message, { usage, kind: notSent ? "invalid_request" : kind, ...details });
        }
        // `complete()` has no recovery loop: a call that cannot run must not vanish from the answer.
        if (issue.kind === "malformed_tool_call") {
          request.signal?.throwIfAborted();
          malformed ??= issue.message;
        }
        break;
      }
      case "usage":
        usage = event.usage;
        finishReason = event.finishReason ?? finishReason;
        break;
    }
  }

  request.signal?.throwIfAborted();
  if (malformed !== undefined) {
    throw new ProviderError(malformed, { usage, kind: "provider_error", retryable: true, code: "malformed_tool_call" });
  }
  if (requireFinish && !finishReason) throw Error("Summary stream ended without a finish reason");
  finishReason ??= content.some(block => block.type === "tool_call") ? "tool_use" : "stop";
  return {
    message: buildAssistantMessageFromContent(provider.model, content, usage, finishReason, provider.name),
    usage,
    finishReason,
    providerMeta: { model: provider.model },
  };
};
