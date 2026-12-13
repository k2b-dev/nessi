import type { InboundEvent, OutboundEvent } from "./types.js";

type Request = Extract<OutboundEvent, { type: "tool_action_request" }>;

/** Stop waiting on abort, even if the operation itself ignores cancellation. */
export function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/** Parallel tools may ask questions concurrently. Only one request is visible at a time. */
export function createActions(timing: { actionWaitMs: number }) {
  const buffered: InboundEvent[] = [];
  let wake: (() => void) | undefined;
  let tail = Promise.resolve();

  async function* ask(request: Request, signal: AbortSignal): AsyncGenerator<OutboundEvent, InboundEvent> {
    const previous = tail;
    const turn = Promise.withResolvers<void>();
    tail = previous.then(() => turn.promise);
    const type = request.kind === "client_tool" ? "tool_result" : "approval_response";
    const matches = (event: InboundEvent) => event.type === type && event.callId === request.callId;
    let started: number | undefined;
    try {
      await within(previous, signal);
      signal.throwIfAborted();
      if (!buffered.some(matches)) {
        started = Date.now();
        yield request;
      }
      while (true) {
        signal.throwIfAborted();
        const index = buffered.findIndex(matches);
        if (index >= 0) return buffered.splice(index, 1)[0]!;
        const next = Promise.withResolvers<void>();
        wake = next.resolve;
        try {
          await within(next.promise, signal);
        } finally {
          wake = undefined;
        }
      }
    } finally {
      if (started !== undefined) timing.actionWaitMs += Math.max(0, Date.now() - started);
      turn.resolve();
    }
  }

  return {
    ask,
    push(event: InboundEvent) {
      buffered.push(event);
      wake?.();
    },
    // Provider ids can repeat in later responses. Never carry an approval across that boundary.
    clear() { buffered.length = 0; },
  };
}

export type Actions = ReturnType<typeof createActions>;
