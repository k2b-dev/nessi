import { For, Show, type JSX } from "solid-js";
import {
  ArrowUpRight,
  ChevronDown,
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
import { defaultCompaction, defaultSystem, maxPrompt } from "../models";
import { dictationLanguages, transcriptionLanguage, type Settings } from "./playground";
import { IconButton } from "./controls";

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
            <select
              aria-label="Settings section"
              onChange={(e) => p.select(sections[e.currentTarget.selectedIndex].id)}
            >
              <For each={sections}>
                {(s) => (
                  <option value={s.id} selected={s.id === active.id}>
                    {s.label}
                  </option>
                )}
              </For>
            </select>
            <ChevronDown size={14} />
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
      <div class="setting-row language-row">
        <div>
          <b>Dictation language</b>
          <small>For microphone recordings and audio files.</small>
        </div>
        <div class="type-picker">
          <select
            aria-label="Dictation language"
            onChange={(e) => p.update({ language: dictationLanguages[e.currentTarget.selectedIndex] })}
          >
            <For each={dictationLanguages}>
              {(value) => (
                <option value={value} selected={p.prefs.language === value}>
                  {value === "browser"
                    ? "Browser · " + (browser ? names.of(browser) : "Auto")
                    : value === "auto"
                      ? "Auto-detect"
                      : names.of(value)}
                </option>
              )}
            </For>
          </select>
          <ChevronDown size={14} />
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
export function Prompts(p: {
  system: string;
  compact: string;
  setSystem: (v: string) => void;
  setCompact: (v: string) => void;
}) {
  return (
    <div class="pane-body">
      <p>Changes apply to your next request.</p>
      <For
        each={[
          {
            name: "System prompt",
            id: "systemPrompt",
            hint: "Guides Agent and Generate responses.",
            value: () => p.system,
            set: p.setSystem,
            reset: defaultSystem,
          },
          {
            name: "Compaction prompt",
            id: "compactPrompt",
            hint: "Extra guidance for every summary, including automatic compaction.",
            value: () => p.compact,
            set: p.setCompact,
            reset: defaultCompaction,
          },
        ]}
      >
        {(field) => (
          <div class="prompt-editor">
            <div>
              <label for={field.id}>{field.name}</label>
              <button class="reset" onClick={() => field.set(field.reset)}>
                <RotateCcw />
                Reset
              </button>
            </div>
            <textarea
              id={field.id}
              rows="4"
              value={field.value()}
              onInput={(e) => field.set(e.currentTarget.value)}
              maxlength={maxPrompt}
              spellcheck={false}
            />
            <small>{field.hint}</small>
          </div>
        )}
      </For>
      <div class="setting-foot">Saved in this tab until reload.</div>
    </div>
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
              <label class="threshold">
                Start at{" "}
                <input
                  type="range"
                  min="10"
                  max="95"
                  step="5"
                  aria-label="Compaction threshold"
                  value={Math.round(p.prefs.threshold * 100)}
                  onInput={(e) => p.update({ threshold: e.currentTarget.valueAsNumber / 100 })}
                />
                <b>{Math.round(p.prefs.threshold * 100)}%</b>
              </label>
            </Show>
          </>
        )}
      </For>
      <label class="threshold">
        Keep recent
        <input
          type="range"
          min="0"
          max="100"
          step="5"
          aria-label="Keep recent context"
          aria-describedby="recent-budget"
          aria-valuetext={Math.round(p.prefs.keepRecentRatio * 100) + "%"}
          value={Math.round(p.prefs.keepRecentRatio * 100)}
          onInput={(e) => p.update({ keepRecentRatio: e.currentTarget.valueAsNumber / 100 })}
        />
        <b>{Math.round(p.prefs.keepRecentRatio * 100)}%</b>
      </label>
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
          <select aria-label="Summary model" onChange={(e) => p.select(e.currentTarget.value)}>
            <option value="" selected={!p.selected}>
              Same as chat
            </option>
            <For each={p.models}>
              {(m) => (
                <option value={m.id} selected={p.selected === m.id}>
                  {m.name}
                </option>
              )}
            </For>
          </select>
          <ChevronDown size={14} />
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
