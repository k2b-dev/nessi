import { createLoopId } from "../utils.js";
import type { Pricing } from "./pricing.js";
import type { Usage } from "./types.js";

export type RequestKind = "chat" | "structured" | "compaction" | "decision" | "transcription" | "live-transcription";
export type RequestScope = {
  kind: RequestKind;
  agentId?: string;
  loopId?: string;
  turnId?: string;
};
export type ProviderInfo = { name: string; model: string; pricing?: Pricing };
export type BeforeRequestContext<R> = RequestScope & {
  requestId: string;
  provider: ProviderInfo;
  request: R;
  signal?: AbortSignal;
};
export type BeforeRequestResult<R, M = unknown> =
  | void
  | { action: "continue"; request: R }
  | { action: "stop"; meta?: M };

export type AfterRequestContext<R, M = unknown> = BeforeRequestContext<R> & {
  status: "completed" | "failed" | "aborted" | "blocked";
  usage?: Usage;
  durationMs: number;
  firstTokenMs?: number;
  error?: unknown;
  meta?: M;
};
type MaybePromise<T> = T | Promise<T>;
export type RequestHooks<R, M = unknown> = {
  beforeRequest?(context: BeforeRequestContext<R>): MaybePromise<BeforeRequestResult<R, M>>;
  afterRequest?(context: AfterRequestContext<R, M>): MaybePromise<void>;
};

export class RequestBlockedError<M = unknown> extends Error {
  override readonly name = "RequestBlockedError";
  constructor(readonly meta?: M) {
    super("Request blocked by beforeRequest");
  }
}

export class RequestHookError extends Error {
  override readonly name = "RequestHookError";
  constructor(readonly hook: keyof RequestHooks<unknown>, cause: unknown) {
    super(`${hook} failed`, { cause });
  }
}

/** One lifecycle per attempt, including early iterator returns. Never expose the provider's credentials. */
export function lifecycle<R extends { signal?: AbortSignal }>(
  provider: ProviderInfo, original: R, scope: RequestScope, hooks?: RequestHooks<R>, requestId: string = createLoopId(),
) {
  const { name, model, pricing } = provider;
  const start = Date.now();
  const { signal } = original;
  const context: AfterRequestContext<R> = {
    ...scope, requestId, provider: { name, model, pricing }, request: original, signal,
    status: "aborted", durationMs: 0,
  };
  return {
    context,
    async begin() {
      signal?.throwIfAborted();
      if (hooks?.beforeRequest) {
        try {
          const result = await hooks.beforeRequest({ ...scope, requestId, provider: context.provider, request: original, signal });
          if (result?.action === "stop") throw new RequestBlockedError(result.meta);
          if (result !== undefined) {
            if (result.action !== "continue" || !result.request) throw Error("Invalid beforeRequest result");
            context.request = { ...result.request, signal };
          }
        } catch (error) {
          if (error instanceof RequestBlockedError) throw error;
          signal?.throwIfAborted();
          throw new RequestHookError("beforeRequest", error);
        }
      }
      signal?.throwIfAborted();
      return context.request;
    },
    fail(error: unknown) {
      if (error instanceof RequestBlockedError) {
        context.status = "blocked";
        context.meta = error.meta;
      } else {
        context.status = signal?.aborted ? "aborted" : "failed";
        context.error = error;
      }
    },
    token() { context.firstTokenMs ??= Date.now() - start; },
    async end() {
      context.durationMs = Date.now() - start;
      try {
        await hooks?.afterRequest?.(context);
      } catch (error) {
        if (!context.error && context.status !== "blocked" && !signal?.aborted) throw new RequestHookError("afterRequest", error);
      }
    },
  };
}

export async function runRequest<R extends { signal?: AbortSignal }, T extends { usage?: Usage }>(
  provider: ProviderInfo, request: R, kind: RequestKind, hooks: RequestHooks<R> | undefined,
  send: (request: R, noteUsage: (usage: Usage) => void) => Promise<T>,
): Promise<T> {
  const call = lifecycle(provider, request, { kind }, hooks);
  try {
    const result = await send(await call.begin(), usage => { call.context.usage = usage; });
    call.context.usage = result.usage;
    call.context.status = "completed";
    return result;
  } catch (error) {
    call.fail(error);
    throw error;
  } finally {
    await call.end();
  }
}
