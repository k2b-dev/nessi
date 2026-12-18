// ============================================================================
// nessi – Session Stores
// ============================================================================

import { createLoopId } from "./utils.js";
import type { AppendOptions, Message, StoreEntry, SessionStore } from "./types.js";

/**
 * In-memory SessionStore. For tests, prototyping, single-use sessions.
 *
 * Messages are never deleted. Summaries are inserted via append() with
 * `{ kind: "summary" }`. load() returns entries from the last summary onward.
 *
 * Tiebreaker: at the same seq, "summary" sorts after "message" so that
 * the summary replaces (not precedes) messages at that position.
 */
export const memoryStore = () => {
  const entries: StoreEntry[] = [];
  let nextSeq = 1;

  const sortEntries = () => {
    entries.sort((a, b) => {
      if (a.seq !== b.seq) return a.seq - b.seq;
      // summary after message at same seq
      if (a.kind === "summary" && b.kind === "message") return 1;
      if (a.kind === "message" && b.kind === "summary") return -1;
      return 0;
    });
  }

  return {
    history: () => entries.slice(),
    async setResultHidden(ref: string, hidden: boolean) {
      const index = entries.findIndex(e => e.ref === ref && e.message.role === "tool_result");
      if (index < 0 || index < entries.findLastIndex(e => e.kind === "summary")) throw Error("Unknown result");
      entries[index] = { ...entries[index]!, hidden };
    },
    async load() {
      const lastSummaryIdx = entries.findLastIndex(e => e.kind === "summary");
      return lastSummaryIdx >= 0 ? entries.slice(lastSummaryIdx) : [...entries];
    },

    async markToolStarted(callId: string) {
      const entry = entries.findLast(entry => entry.message.role === "assistant");
      const message = entry?.message;
      if (!entry || message?.role !== "assistant") throw new Error("Missing assistant message");
      const call = message.content.find(block => block.type === "tool_call" && block.id === callId);
      if (call?.type !== "tool_call" || call.started) throw new Error("Missing or already started call");
      entry.message = { ...message, content: message.content.map(block => block === call ? { ...call, started: true } : block) };
    },

    async append(message: Message, opts?: AppendOptions) {
      const seq = opts?.seq ?? nextSeq++;
      const kind = opts?.kind ?? "message";
      const outOfOrder = seq <= (entries.at(-1)?.seq ?? -Infinity);
      const meta = message.role === "tool_result" ? { ref: opts?.ref ?? createLoopId(), hidden: opts?.hidden } : {};
      if (opts?.ref && entries.some(e => e.ref === opts.ref)) throw Error("Duplicate result reference");
      entries.push({ ...opts, seq, kind, message, ...meta });
      if (outOfOrder) sortEntries();
      // Ensure nextSeq stays ahead
      nextSeq = Math.max(nextSeq, seq + 1);
    },
  } satisfies SessionStore & { history(): StoreEntry[] };
}
