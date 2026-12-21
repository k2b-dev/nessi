import {
  conversational,
  chunkSchema,
  demoHistory,
  maxSummaryChars,
  type Run,
  type Model,
  type ToolRecord,
  type Pair,
  type Stats,
  type Chunk,
  type Access,
} from "../models";
import type { Output, SavedPreview } from "./local-files";
import { execute } from "../execute";

export type Turn = {
  request: Pick<Run, "kind" | "model" | "prompt" | "maxTokens" | "instruction" | "criteria">;
  files?: { name: string; image: boolean; localId?: string }[];
  model: Model;
  text: string;
  done?: Stats;
  error?: string;
  tool?: string;
  tools?: ToolRecord[];
  // Length of the accumulated answer when each tool result arrived. UI only.
  toolOffsets?: number[];
  previews?: SavedPreview[];
  // Number of completed tools at each summary, or a manual action after the reply.
  compactions?: (number | "manual")[];
  scores?: Extract<Chunk, { type: "decision" }>["scores"];
};
export type Summary = { text: string; through: number; summarizedRefs?: string[]; info?: Stats["compaction"] };
export type Session = { id: string; updated: number; connection?: string; turns: Turn[]; summary?: Summary };

// Keep a single answer for copy, search and model history. Older chats have no offsets.
export function answerPart(turn: Turn, position: number) {
  const start = turn.toolOffsets?.[position - 1] ?? 0;
  const end = position === (turn.tools?.length ?? 0) ? turn.text.length : turn.toolOffsets?.[position] ?? 0;
  return turn.text.slice(start, end);
}

// Only preview sources survive a reload. Merge them back into the local output order.
export function outputsFor(turn: Turn, tool: number, local: Output[] = []) {
  const outputs = [...local];
  for (const preview of turn.previews ?? []) {
    if (preview.tool === tool) outputs.splice(preview.position, 0, preview);
  }
  return outputs;
}

export function conversation(turns: Turn[], summary?: Summary, direct = false, prompt = "") {
  // An output limit ends a valid turn. Keep its text so the model can continue it.
  const pairs = turns.flatMap((t, index) =>
    index >= (summary?.through ?? 0) && t.done && conversational(t.request.kind)
      ? [
          {
            question: t.request.prompt,
            answer: t.text,
            tools: index === summary?.through && summary.summarizedRefs
              ? t.tools?.filter((tool) => !summary.summarizedRefs?.includes(tool.ref))
              : t.tools,
            index,
          },
        ]
      : [],
  );
  const kept = direct ? pairs : demoHistory(pairs, prompt);
  const history: Pair[] = kept.map(({ question, answer, tools }) => ({
    question,
    answer,
    ...(tools?.length ? { tools } : {}),
  }));
  return {
    history,
    indices: kept.map((p) => p.index),
    through: pairs.at(-1)?.index ?? 0,
    omitted: pairs.length - history.length,
  };
}
export function acceptedSummary(text: string, stats: Stats | undefined, through: number): Summary {
  text = text.trim();
  if (!stats || stats.truncated || !text || text.length > maxSummaryChars)
    throw new AnswerError("Incomplete summary. Your chat is unchanged. Try a shorter summary.");
  return { text, through };
}
export class AnswerError extends Error {
  constructor(message: string, readonly reason?: Extract<Chunk, { type: "error" }>["reason"]) {
    super(message);
  }
}
const failures: Record<string, string> = {
  compaction:
    "No shorter, complete summary was returned. Your chat is unchanged. Try another model or a shorter summary.",
  minute: "Minute limit reached. Try again in a minute.",
  busy: "All available slots are busy. Try again shortly.",
  day: "Your network’s daily budget is spent. Try again after midnight UTC or connect a provider.",
  budget:
    "The shared demo budget is spent. Try again after midnight UTC or connect a provider.",
  max_turns: "The agent reached its turn limit. Try a simpler prompt or turn off tools.",
  timeout: "Time limit reached. Try a shorter response or a different model.",
  provider: "The model could not complete this request. Retry or switch models.",
  empty: "The model returned no text. Try another input.",
  input: "Check the inputs and try again.",
};

export async function* readAnswer(
  run: Run,
  signal: AbortSignal,
  access?: Access,
  pcm?: ArrayBuffer,
  javascript?: Access["javascript"],
) {
  if (access) {
    for await (const event of execute(run, access, signal, pcm)) {
      if (event.type === "error") throw new AnswerError(failures[event.reason], event.reason);
      yield event;
    }
    return;
  }
  const response = await fetch("/api/chat", {
    method: "POST",
    signal,
    headers: pcm
      ? {
          "Content-Type": "application/octet-stream",
          "X-Model": run.model,
          ...(run.language ? { "X-Language": run.language } : {}),
        }
      : { "Content-Type": "application/json" },
    body: pcm ?? JSON.stringify(run),
  });
  for await (const event of decodeAnswer(response)) {
    if (event.type !== "javascript") {
      yield event;
      continue;
    }
    if (run.kind !== "agent" || !run.context?.javascript || !javascript)
      throw new AnswerError("Unexpected JavaScript request. Review your tools and retry.");
    const result = await javascript(event.code);
    const reply = await fetch("/api/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: event.id, result }),
      signal,
    });
    if (!reply.ok) throw new AnswerError("The tool request expired. Please retry.");
  }
}

export async function* decodeAnswer(response: Response) {
  if (!response.ok || !response.body) {
    const details = await response.json().catch(() => null);
    throw new AnswerError(failures[details?.reason] ?? "The demo is unavailable. Try again later.");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const maxLine = 1024 * 1024;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new AnswerError("Connection interrupted. Please retry.");
      buffer += value;
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        let chunk: Chunk;
        try {
          if (end > maxLine) throw new Error();
          chunk = chunkSchema.parse(JSON.parse(buffer.slice(0, end)));
        } catch {
          throw new AnswerError("Incomplete response. Please retry.");
        }
        buffer = buffer.slice(end + 1);
        if (chunk.type === "error") throw new AnswerError(failures[chunk.reason], chunk.reason);
        yield chunk;
        if (chunk.type === "done") return;
      }
      if (buffer.length > maxLine) throw new AnswerError("Incomplete response. Please retry.");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
