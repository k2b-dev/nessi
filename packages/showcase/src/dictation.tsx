import { Check, X } from "lucide-solid";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { maxSeconds, type Model, type Run, type Stats } from "../models";
import { fileAudio, microphone, recordingPCM } from "./audio";
import { IconButton } from "./controls";
import { transcriptionLanguage, type Connection } from "./playground";
import type { workspace } from "./session";
import { AnswerError, readAnswer } from "./stream";

export function dictation(w: ReturnType<typeof workspace>) {
  const [active, setActive] = createSignal<AbortController>();
  const [phase, setPhase] = createSignal<"starting" | "listening" | "ready" | "processing">("starting");
  const [seconds, setSeconds] = createSignal(0);
  const [levels, setLevels] = createSignal<number[]>([]);
  const [source, setSource] = createSignal("");
  let finish: AbortController;
  const cancel = () => active()?.abort();
  onCleanup(cancel);

  async function start(model: Model, profile: Connection | undefined, file?: File) {
    if (active()) return;
    const controller = new AbortController();
    let signal = controller.signal;
    finish = new AbortController();
    setSeconds(0);
    setLevels([]);
    setPhase(file ? "processing" : "starting");
    const language = transcriptionLanguage(w.prefs.language, navigator.language);
    setSource((profile?.alias ?? model.name) + " · " + (language?.toUpperCase() ?? "Auto"));
    setActive(controller);
    const access = profile && w.access(profile);
    try {
      if (profile && !access?.apiKey) throw new AnswerError("Enter your transcription key in Settings.");
      const budgetError = profile && w.budgetError(model, true);
      if (budgetError) throw new AnswerError(budgetError);
      let pcm: ArrayBuffer;
      if (file) pcm = await fileAudio(file, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
      else {
        const recording = await microphone(
          signal,
          finish.signal,
          () => setPhase("listening"),
          (level, elapsed) => {
            setSeconds(Math.floor(elapsed));
            setLevels((bars) => [...bars.slice(-119), level]);
          },
        );
        signal.throwIfAborted();
        pcm = recordingPCM(recording);
        if (!finish.signal.aborted) {
          setPhase("ready");
          const decision = AbortSignal.any([signal, finish.signal]);
          if (!decision.aborted)
            await new Promise<void>((resolve) =>
              decision.addEventListener("abort", () => resolve(), { once: true }),
            );
        }
      }
      signal.throwIfAborted();
      const uploadError = profile && w.budgetError(model, true);
      if (uploadError) throw new AnswerError(uploadError);
      signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50000)]);
      setPhase("processing");
      const input: Run = {
        kind: "file",
        prompt: "audio",
        history: [],
        model: model.id,
        language,
        maxTokens: 1,
        instruction: "",
        criteria: "",
      };
      let text = "";
      let price: Stats["price"];
      for await (const event of readAnswer(input, signal, access, pcm)) {
        signal.throwIfAborted();
        if (event.type === "text") text += event.text;
        if (event.type === "done") price = event.price;
      }
      signal.throwIfAborted();
      if (!text.trim()) throw new AnswerError("No speech detected. Try again.");
      return { text: text.trim(), price };
    } catch (error) {
      if (controller.signal.aborted) return;
      return {
        error:
          signal.aborted || (error instanceof DOMException && error.name === "TimeoutError")
            ? "Transcription timed out. Try again."
            : error instanceof AnswerError
              ? error.message
              : "Transcription failed. Check the recording and provider, then try again.",
      };
    } finally {
      controller.abort();
      setActive(undefined);
      if (!profile && phase() === "processing") void w.quota();
    }
  }

  function View() {
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
    };
    onMount(() => window.addEventListener("keydown", escape));
    onCleanup(() => window.removeEventListener("keydown", escape));
    const time = () => "0:" + String(seconds()).padStart(2, "0");
    const canConfirm = () => phase() === "listening" || phase() === "ready";
    const status = {
      starting: "Opening microphone…",
      listening: "Recording",
      ready: "Recorded",
      processing: "Transcribing…",
    };
    return (
      <div class="dictation">
        <div class="speech-text">
          <span>{canConfirm() ? "Confirm to transcribe. Cancel to discard." : source()}</span>
        </div>
        <div class="voice-bar">
          <IconButton title="Cancel dictation" click={cancel}>
            <X />
          </IconButton>
          <div class="voice-signal">
            <div class="waveform" aria-hidden="true">
              {Array.from({ length: 120 }, (_, i) => (
                <i
                  style={{
                    height:
                      Math.max(2, Math.min(32, Math.sqrt(levels()[levels().length - 120 + i] ?? 0) * 83)) +
                      "px",
                  }}
                />
              ))}
            </div>
            <div class="voice-info">
              <span role="status">{status[phase()]}</span>
              <Show when={canConfirm()}>
                <span>{source()}</span>
                <time>
                  {time()} / 0:{maxSeconds}
                </time>
              </Show>
            </div>
          </div>
          <Show when={canConfirm()}>
            <IconButton title="Finish dictation" class="voice-done" click={() => finish.abort()}>
              <Check />
            </IconButton>
          </Show>
        </div>
      </div>
    );
  }
  return { active, start, cancel, View };
}
