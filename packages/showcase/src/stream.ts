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
import { execute } from "../execute";

export type Turn = {
  request: Pick<Run, "kind" | "model" | "prompt" | "maxTokens" | "instruction" | "criteria">;
  files?: { name: string; image: boolean }[];
  model: Model;
  text: string;
  done?: Stats;
  error?: string;
  tool?: string;
  tools?: ToolRecord[];
  scores?: Extract<Chunk, { type: "decision" }>["scores"];
};
export type Summary = { text: string; through: number; info?: Stats["compaction"] };
export type Session = { id: string; updated: number; connection?: string; turns: Turn[]; summary?: Summary };

export function conversation(turns: Turn[], summary?: Summary, direct = false, prompt = "") {
  const pairs = turns.flatMap((t, index) =>
    index >= (summary?.through ?? 0) && t.done && conversational(t.request.kind) && !t.done.truncated
      ? [
          {
            question: t.request.prompt,
            answer: direct ? t.text : t.text.slice(0, 8000),
            tools: t.tools,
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
export class AnswerError extends Error {}
const failures: Record<string, string> = {
  compaction:
    "No shorter, complete summary was returned. Your chat is unchanged. Try another model or a shorter summary.",
  minute: "Minute limit reached. Try again in a minute.",
  busy: "All available slots are busy. Try again shortly.",
  day: "Daily limit reached. Try again after midnight UTC or connect a provider.",
  budget: "The demo budget is exhausted. Try again after midnight UTC or connect a provider.",
  max_turns: "The agent reached its turn limit. Try a simpler prompt or turn off tools.",
  timeout: "Time limit reached. Try a shorter response or a different model.",
  provider: "The model could not complete this request. Retry or switch models.",
  empty: "The model returned no text. Try another input.",
  input: "Check the inputs and try again.",
};

export async function* readAnswer(run: Run, signal: AbortSignal, access?: Access, pcm?: ArrayBuffer) {
  if (access) {
    for await (const event of execute(run, access, signal, pcm)) {
      if (event.type === "error") throw new AnswerError(failures[event.reason]);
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
  yield* decodeAnswer(response);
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
        if (chunk.type === "error") throw new AnswerError(failures[chunk.reason]);
        yield chunk;
        if (chunk.type === "done") return;
      }
      if (buffer.length > maxLine) throw new AnswerError("Incomplete response. Please retry.");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
