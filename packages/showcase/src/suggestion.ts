import { inputTokens, limitsFor, maxChars, type Access, type Run } from "../models";
import { AnswerError, readAnswer, type Turn } from "./stream";

export const defaultFollowUp = [
  "Suggest one natural next message the user might send to continue this conversation.",
  "Build on the user's actual interests and the latest response. Prefer a useful, concrete next step.",
  "Where it genuinely adds value, showcase Nessi's capabilities through interactive previews, visualizations, calculations or downloadable files. Avoid mentioning implementation details unless relevant.",
  "If there is no meaningful follow-up, return an empty response.",
  "Use the user's language. Return a single line under 80 characters without quotes or labels.",
].join("\n\n");

export function suggestionRequest(turn: Turn, systemPrompt: string): Run | undefined {
  if (!turn.done || turn.done.truncated || turn.error || (!turn.text.trim() && !turn.previews?.length)) return;
  const limits = limitsFor(turn.model);
  const request: Run = {
    kind: "plain",
    model: turn.model.id,
    systemPrompt,
    prompt: JSON.stringify({
      user: turn.request.prompt.slice(0, 600),
      assistant: turn.text.slice(-900),
      interactivePreview: !!turn.previews?.length,
    }),
    history: [],
    maxTokens: Math.min(256, limits.output, turn.request.maxTokens),
    instruction: "",
    criteria: "",
  };
  if (request.prompt.length <= maxChars && inputTokens(request) + request.maxTokens <= limits.window)
    return request;
}

export function cleanSuggestion(value: string, maxLength = 100) {
  const text = value.trim().replace(/^["“„«](.*)["”»“]$/u, "$1").trim();
  if (!text || text.length > maxLength || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]|^```/u.test(text)) return;
  return text;
}

export async function suggest(input: Run, signal: AbortSignal, access?: Access) {
  let text = "";
  try {
    for await (const event of readAnswer(input, signal, access)) {
      if (event.type === "text") text += event.text;
      if (event.type === "done" && !event.truncated)
        return cleanSuggestion(text, input.systemPrompt === defaultFollowUp ? 79 : 100);
    }
  } catch (error) {
    // An empty reply is a valid choice only for the optional follow-up.
    if (error instanceof AnswerError && error.reason === "empty") return;
    throw error;
  }
}
