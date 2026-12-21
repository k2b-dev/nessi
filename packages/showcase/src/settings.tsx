import { For, Show, type JSX } from "solid-js";
import {
  ArrowUpRight,
  Clock3,
  Monitor,
  Moon,
  Layers,
  Plug2,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  SquarePen,
  Sun,
  Trash,
  X,
} from "lucide-solid";
import { maxPrompt } from "../models";
import { dictationLanguages, transcriptionLanguage, type Settings } from "./playground";
import { IconButton, Picker } from "./controls";

const sections = [
  { id: "general", label: "General", icon: SlidersHorizontal },
  { id: "providers", label: "Providers", icon: Plug2 },
  { id: "context", label: "Context", icon: Layers },
  { id: "prompts", label: "Prompts", icon: SquarePen },
  { id: "policy", label: "Usage & policies", icon: ShieldCheck },
] as const;
export type Section = (typeof sections)[number]["id"];
const Legal = () => (
  <>
    <a href="/privacy.html" target="_blank" rel="noreferrer">
      Privacy <ArrowUpRight size={14} />
    </a>
    <a href="https://impressum.k2b.dev/" target="_blank" rel="noreferrer">
      Legal notice <ArrowUpRight size={14} />
    </a>
  </>
);

export function Preferences(p: {
  section: Section;
  title?: string;
  select: (section: Section) => void;
  close: () => void;
  children: JSX.Element;
}) {
  const active = sections.find((s) => s.id === p.section)!;
  const Icon = active.icon;
  return (
    <>
      <aside>
        <strong>Settings</strong>
        <div role="navigation" aria-label="Settings sections">
          <For each={sections}>
            {(s) => (
              <button aria-current={s.id === active.id ? "page" : undefined} onClick={() => p.select(s.id)}>
                <s.icon />
                {s.label}
              </button>
            )}
          </For>
        </div>
        <Legal />
      </aside>
      <section class="pane">
        <div class="pane-head" tabindex="-1">
          <h3>{p.title ?? active.label}</h3>
          <div class="section-select">
            <Icon />
            <Picker label="Settings section" value={active.id} items={sections.map((s) => s.id)}
              text={(id) => sections.find((s) => s.id === id)!.label} select={p.select} />
          </div>
          <IconButton title="Close settings" click={p.close}>
            <X />
          </IconButton>
        </div>
        {p.children}
      </section>
    </>
  );
}
export function General(p: {
  prefs: Settings;
  update: (changes: Partial<Settings>) => void;
  max: number;
  limit?: number;
  setMax: (n: number) => void;
  history: () => void;
  remove?: () => void;
}) {
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  const browser = transcriptionLanguage("browser", navigator.language);
  return (
    <div class="pane-body">
      <div class="setting-row">
        <div>
          <b>Appearance</b>
          <small>Choose the playground theme.</small>
        </div>
        <div class="appearance" role="group" aria-label="Appearance">
          <For
            each={
              [
                { theme: "system", icon: Monitor },
                { theme: "light", icon: Sun },
                { theme: "dark", icon: Moon },
              ] as const
            }
          >
            {(item) => (
              <button
                title={item.theme}
                aria-label={item.theme}
                aria-pressed={p.prefs.theme === item.theme}
                onClick={() => p.update({ theme: item.theme })}
              >
                <item.icon />
              </button>
            )}
          </For>
        </div>
      </div>
      <div class="setting-row">
        <div>
          <b>Local history</b>
          <small>
            {p.prefs.local
              ? "Keep the last 30 sessions in this browser."
              : "New sessions disappear when you leave them."}
          </small>
        </div>
        <button
          id="keep"
          class="switch"
          role="switch"
          aria-checked={p.prefs.local}
          aria-label="Local history"
          onClick={() => p.update({ local: !p.prefs.local })}
        >
          <i />
        </button>
      </div>
      <div class="setting-row">
        <div>
          <b>Follow-up suggestions</b>
          <small>Use one extra call to the same model after an Agent reply. Counts toward your budget.</small>
        </div>
        <button
          class="switch"
          role="switch"
          aria-checked={p.prefs.suggestions}
          aria-label="Follow-up suggestions"
          onClick={() => p.update({ suggestions: !p.prefs.suggestions })}
        >
          <i />
        </button>
      </div>
      <div class="setting-row language-row">
        <div>
          <b>Dictation language</b>
          <small>For microphone recordings and audio files.</small>
        </div>
        <div class="type-picker">
          <Picker label="Dictation language" value={p.prefs.language} items={dictationLanguages}
            text={(value) => value === "browser"
              ? "Browser · " + (browser ? names.of(browser) : "Auto")
              : value === "auto" ? "Auto-detect" : names.of(value) ?? value}
            select={(language) => p.update({ language })} />
        </div>
      </div>
      <Show when={p.limit}>
        {(limit) => (
          <div class="setting-row">
            <div>
              <b>Output tokens</b>
              <small>Up to {limit().toLocaleString("en-US")} tokens per response.</small>
            </div>
            <input
              type="number"
              aria-label="Output tokens"
              min="1"
              max={limit()}
              required
              value={p.max}
              onInput={(e) => {
                if (e.currentTarget.validity.valid) p.setMax(e.currentTarget.valueAsNumber);
              }}
              onBlur={(e) => {
                e.currentTarget.value = String(p.max);
              }}
            />
          </div>
        )}
      </Show>
      <div class="setting-row">
        <div>
          <b>Chat history</b>
          <small>Find or reopen a previous session.</small>
        </div>
        <button class="outline" onClick={p.history}>
          <Clock3 />
          History
        </button>
      </div>
      <Show when={p.remove}>
        {(remove) => (
          <button class="delete-link" onClick={remove()}>
            <Trash />
            Delete current session
          </button>
        )}
      </Show>
      <div class="setting-foot">
        History preferences apply to new sessions.
        <a class="licenses" href="/licenses.txt" target="_blank" rel="noreferrer">
          Licenses <ArrowUpRight size={14} />
        </a>
        <Legal />
      </div>
    </div>
  );
}
const promptFields = [
  { id: "systemPrompt", name: "System prompt", hint: "Guides Agent and Generate responses." },
  {
    id: "compactPrompt",
    name: "Compaction prompt",
    hint: "Guides every summary, including automatic compaction.",
  },
  {
    id: "followUpPrompt",
    name: "Follow-up prompt",
    hint: "Suggests a next message using excerpts from the last exchange. Turn suggestions on or off in General.",
  },
] as const;

export function Prompts(p: {
  values: Record<(typeof promptFields)[number]["id"], string>;
  update: (changes: Partial<Settings>) => void;
}) {
  return (
    <div class="pane-body">
      <p>Changes are saved in this browser and apply to your next request.</p>
      <For each={promptFields}>
        {(field) => (
          <div class="prompt-editor">
            <div>
              <label for={field.id}>{field.name}</label>
              <button class="reset" aria-label={`Reset ${field.name}`} onClick={() => p.update({ [field.id]: null })}>
                <RotateCcw />
                Reset
              </button>
            </div>
            <textarea
              id={field.id}
              rows={field.id === "followUpPrompt" ? 7 : 3}
              value={p.values[field.id]}
              onInput={(e) => p.update({ [field.id]: e.currentTarget.value })}
              maxlength={maxPrompt}
              spellcheck={false}
            />
            <small>{field.hint}</small>
          </div>
        )}
      </For>
    </div>
  );
}

function PercentSlider(p: {
  label: string;
  name: string;
  description?: string;
  min: number;
  max: number;
  value: number;
  update: (ratio: number) => void;
}) {
  const percent = () => Math.round(p.value * 100);
  return (
    <label class="threshold">
      {p.label}
      <input
        type="range"
        min={p.min}
        max={p.max}
        step="5"
        aria-label={p.name}
        aria-describedby={p.description}
        aria-valuetext={percent() + "%"}
        style={{ "--fill": ((percent() - p.min) * 100) / (p.max - p.min) + "%" }}
        value={percent()}
        onInput={(e) => p.update(e.currentTarget.valueAsNumber / 100)}
      />
      <b>{percent()}%</b>
    </label>
  );
}

export function ContextSettings(p: {
  prefs: Settings;
  windowTokens: number;
  update: (changes: Partial<Settings>) => void;
  models: { id: string; name: string }[];
  selected: string;
  select: (id: string) => void;
  direct: boolean;
  prompts: () => void;
}) {
  const flags = [
    ["automatic", "Automatic compaction", "Summarize earlier exchanges near the context limit."],
    ["agentCompact", "Agent compaction", "Allow the context tool to request a summary."],
    ["runtimeMeter", "Runtime meter", "Show the model its context, usage, elapsed time and remaining turns."],
  ] as const;
  return (
    <div class="pane-body">
      <p>Each summary uses one model call. Compact manually from the context ring.</p>
      <For each={flags}>
        {([key, title, hint]) => (
          <>
            <div class="setting-row">
              <div>
                <b>{title}</b>
                <small>{hint}</small>
              </div>
              <button
                class="switch"
                role="switch"
                aria-label={title}
                aria-checked={p.prefs[key]}
                onClick={() => p.update({ [key]: !p.prefs[key] })}
              >
                <i />
              </button>
            </div>
            <Show when={key === "automatic" && p.prefs.automatic}>
              <PercentSlider label="Start at" name="Compaction threshold" min={10} max={95}
                value={p.prefs.threshold} update={(threshold) => p.update({ threshold })} />
            </Show>
          </>
        )}
      </For>
      <PercentSlider label="Keep recent" name="Keep recent context" min={0} max={100}
        description="recent-budget" value={p.prefs.keepRecentRatio}
        update={(keepRecentRatio) => p.update({ keepRecentRatio })} />
      <small id="recent-budget">
        {p.prefs.keepRecentRatio
          ? `Keep about ${Math.floor(p.windowTokens * p.prefs.keepRecentRatio).toLocaleString("en-US")} tokens of recent conversation in full. Summarize older exchanges.`
          : "Summarize as much as possible while keeping the current request and the latest tool step."}
        <Show when={p.prefs.automatic && p.prefs.keepRecentRatio > p.prefs.threshold / 2}>
          {" "}Automatic summaries target {Number((p.prefs.threshold * 50).toFixed(1))}% to leave room for new messages.
        </Show>
      </small>
      <div class="setting-row language-row summary-model">
        <div>
          <b>Summary model</b>
          <small>{p.direct ? "Connected profiles at this endpoint." : "Only demo models."}</small>
        </div>
        <div class="type-picker">
          <Picker label="Summary model" value={p.selected} items={["", ...p.models.map((m) => m.id)]}
            text={(id) => p.models.find((m) => m.id === id)?.name ?? "Same as chat"} select={p.select} />
        </div>
      </div>
      <div class="setting-row">
        <div>
          <b>Compaction prompt</b>
          <small>Choose what the summary should preserve.</small>
        </div>
        <button class="outline" onClick={p.prompts}>
          Edit prompts
        </button>
      </div>
    </div>
  );
}
