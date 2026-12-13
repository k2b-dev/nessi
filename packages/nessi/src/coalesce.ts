import type { CoalesceOptions, OutboundEvent } from "./types.js";

type BlockDeltaOutbound = Extract<OutboundEvent, { type: "block_delta" }>;

const canMergeDelta = (left: BlockDeltaOutbound, right: BlockDeltaOutbound) =>
  left.agentId === right.agentId
  && left.loopId === right.loopId
  && left.turnId === right.turnId
  && left.blockId === right.blockId;

export const coalesceOutboundEvents = async function* (
  source: AsyncIterable<OutboundEvent>,
  options: CoalesceOptions,
): AsyncGenerator<OutboundEvent> {
  const maxChars = typeof options.maxChars === "number" && options.maxChars > 0 ? options.maxChars : undefined;
  const ms = typeof options.ms === "number" && options.ms > 0 ? options.ms : undefined;
  if (!maxChars && !ms) {
    yield* source;
    return;
  }

  const iterator = source[Symbol.asyncIterator]();
  let next: Promise<IteratorResult<OutboundEvent>> | undefined;
  let buffer: BlockDeltaOutbound | undefined;
  let timer: Promise<{ type: "timer"; seq: number }> | undefined;
  let timerSeq = 0;
  let handle: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    clearTimeout(handle);
    timer = undefined;
    timerSeq++;
  };

  const startTimer = () => {
    if (!ms || timer) return;
    const seq = ++timerSeq;
    timer = new Promise((resolve) => { handle = setTimeout(() => resolve({ type: "timer", seq }), ms); });
  };

  const flush = function* (): Generator<OutboundEvent> {
    if (!buffer) return;
    const event = buffer;
    buffer = undefined;
    clearTimer();
    yield event;
  };

  let sourceDone = false;
  try {
    while (true) {
      next ??= iterator.next();
      const raced = await (timer
        ? Promise.race([
            next.then((result) => ({ type: "event" as const, result })),
            timer,
          ])
        : next.then((result) => ({ type: "event" as const, result })));

      if (raced.type === "timer") {
        if (raced.seq !== timerSeq) continue;
        yield* flush();
        continue;
      }

      const { result } = raced;
      if (result.done) {
        sourceDone = true;
        yield* flush();
        return;
      }
      next = undefined;
      const event = result.value;

      if (event.type !== "block_delta") {
        yield* flush();
        yield event;
        continue;
      }

      if (!buffer) {
        buffer = event;
        startTimer();
      } else if (canMergeDelta(buffer, event)) {
        buffer = { ...buffer, delta: buffer.delta + event.delta };
      } else {
        yield* flush();
        buffer = event;
        startTimer();
      }

      if (maxChars && buffer.delta.length >= maxChars) {
        yield* flush();
      }
    }
  } finally {
    clearTimer();
    // Close the source when the consumer stops early. The loop is aborted first, so a source
    // request still in flight settles promptly; awaiting it keeps any history write it makes
    // (e.g. the interrupted assistant message) ahead of whatever the consumer does next.
    if (!sourceDone) await Promise.resolve(iterator.return?.()).catch(() => {});
  }
}
