import type {
  CompactEvent,
  CompactFn,
  CompactContext,
  CompactLoop,
  CompactOptions,
  CompactResult,
} from "./types.js";
import { createLoopId, followAbortSignal, zeroUsage, toErrorMessage } from "./utils.js";

/** Manual, routine and overflow compactions share cancellation and summary checks. */
export async function* runCompaction(
  compact: CompactFn, context: CompactContext & { signal: AbortSignal },
  fields: { agentId: string; loopId: string },
): AsyncGenerator<Extract<CompactEvent, { type: "compaction_start" | "compaction_end" }>, boolean> {
  const { store, signal } = context;
  signal.throwIfAborted();
  const operation = compact({
    ...context,
    store: {
      load: () => store.load(),
      async append(message, options) {
        signal.throwIfAborted();
        if (options?.kind === "summary") {
          const complete = message.role === "user" || (message.role === "assistant"
            && (!message.stopReason || message.stopReason === "stop")
            && !message.content.some(block => block.type === "tool_call"));
          if (!complete || !message.content.some(part =>
            typeof part === "string" ? part.trim() : part.type === "text" && part.text.trim())) {
            throw new Error("Cannot compact history with an empty or unfinished summary.");
          }
        }
        await store.append(message, options);
      },
    },
  });
  if (!operation) return false;

  // Observe a rejection even if the caller breaks on compaction_start.
  // An application may already be committing a checkpoint. Do not report loop_end
  // until that operation settles, even when cancellation arrives in the meantime.
  const settled = operation.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
  yield { type: "compaction_start", ...fields };
  const result = await settled;
  yield { type: "compaction_end", ...fields };
  if (!result.ok) throw result.error;
  return true;
}

/**
 * Run compaction as a loop-style operation whose events consumers iterate.
 */
export const compact = (options: CompactOptions): CompactLoop => {
  const {
    agentId = "main",
    loopId: requestedLoopId,
    store,
    provider,
    compact: compactFn,
    usage = zeroUsage(),
    force = true,
    signal: externalSignal,
  } = options;

  const abortController = new AbortController();
  const loopId = requestedLoopId?.trim() ? requestedLoopId : createLoopId();
  const eventFields = { agentId, loopId };

  // Attached on the first next(), so a run that never starts leaves no listener behind.
  let detachExternal: (() => void) | undefined;
  let detached = false;
  const attachExternalSignal = () => {
    if (!detached) detachExternal ??= followAbortSignal(externalSignal, abortController);
  };
  const detachExternalSignal = () => {
    detached = true;
    detachExternal?.();
  };

  const signal = abortController.signal;

  const mkResult = (applied: boolean, entriesBefore: number, entriesAfter: number): CompactResult => ({
    applied,
    entriesBefore,
    entriesAfter,
    forced: force,
  })

  async function* run(): AsyncGenerator<CompactEvent> {
    try {
      yield* compactOnce();
    } finally {
      detachExternalSignal();
    }
  }

  async function* compactOnce(): AsyncGenerator<CompactEvent> {
    let entriesBefore = 0;
    yield { type: "loop_start", ...eventFields };

    try {
      const entries = await store.load();
      entriesBefore = entries.length;

      if (signal.aborted) {
        yield { type: "loop_end", ...eventFields, reason: "aborted", result: mkResult(false, entriesBefore, entriesBefore) };
        return;
      }

      const applied = yield* runCompaction(compactFn, { entries, store, provider, usage, force, signal }, eventFields);
      if (!applied) {
        yield { type: "loop_end", ...eventFields, reason: "stop", result: mkResult(false, entriesBefore, entriesBefore) };
        return;
      }

      const entriesAfter = (await store.load()).length;
      yield {
        type: "loop_end",
        ...eventFields,
        reason: signal.aborted ? "aborted" : "stop",
        result: mkResult(true, entriesBefore, entriesAfter),
      };
    } catch (err) {
      const message = toErrorMessage(err);
      const entriesAfter = await store.load().then(e => e.length).catch(() => entriesBefore);
      yield {
        type: "issue",
        ...eventFields,
        issue: { kind: "runtime_error", message, retryable: false },
      };
      yield {
        type: "loop_end",
        ...eventFields,
        reason: signal.aborted ? "aborted" : "error",
        result: mkResult(false, entriesBefore, entriesAfter),
      };
    }
  }

  const generator = run();

  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          attachExternalSignal();
          return generator.next();
        },
        async return(value?: CompactEvent) {
          abortController.abort();
          detachExternalSignal();
          return generator.return(value as CompactEvent);
        },
        async throw(err?: unknown) {
          abortController.abort();
          detachExternalSignal();
          return generator.throw(err);
        },
      };
    },
    abort() {
      abortController.abort();
    },
  };
}
