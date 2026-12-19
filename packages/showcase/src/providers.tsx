import { mapping } from "../pricing";
import { createSignal, For, onCleanup, Show } from "solid-js";
import {
  ChevronDown,
  Plug2,
  Check,
  LockKeyhole,
  Globe,
  KeyRound,
  SlidersHorizontal,
  Coins,
  MessageSquare,
  GitBranch,
  AudioLines,
  Image,
  Wrench,
  Braces,
} from "lucide-solid";
import { demoCallsPerMinute, type Quota, type Catalog, type Model } from "../models";
import { connection, type Connection, type Settings } from "./playground";
import { euro, Note, Row } from "./controls";

export const protocols = {
  audio: "Transcription",
  live: "Realtime transcription",
  chat: "Chat",
  decision: "Decision",
};
export function AddProvider(p: {
  catalog: Catalog;
  group: keyof Catalog;
  model: Model;
  saved?: Connection;
  remember: boolean;
  cancel: () => void;
  apply: (c: Connection, key: string, remember: boolean) => void;
}) {
  const [status, setStatus] = createSignal(""),
    [busy, setBusy] = createSignal(false);
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const saved = p.saved;
  const [group, setGroup] = createSignal<keyof Catalog>(
    saved?.group === "live" ? "audio" : (saved?.group ?? p.group),
  );
  const audio = () => group() === "audio";
  const chat = () => group() === "chat";
  const types = [
    { type: "chat", icon: MessageSquare },
    { type: "decision", icon: GitBranch },
    { type: "audio", icon: AudioLines },
  ] as const;
  const features = [
    { name: "vision", label: "Image input", icon: Image },
    { name: "tools", label: "Tool calls", icon: Wrench },
    { name: "json", label: "Structured JSON", icon: Braces },
  ] as const;
  function showOptions(e: Event & { currentTarget: HTMLDetailsElement }) {
    const section = e.currentTarget;
    if (section.open) section.scrollIntoView({ block: "nearest" });
  }
  const hints = {
    chat: "OpenAI-compatible chat completions",
    decision: "System One · Choice, Yes / No and Score",
    audio: "OpenAI-compatible audio transcription",
  };
  let pane!: HTMLFieldSetElement;
  function report(message: string) {
    setStatus(message);
    requestAnimationFrame(() => pane?.querySelector("[role=status]")?.scrollIntoView({ block: "nearest" }));
  }
  async function submit(e: SubmitEvent & { currentTarget: HTMLFormElement }) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const field = (k: string) => String(data.get(k) ?? "").trim();
    const apiKey = field("key");
    const model = field("model");
    if (!audio() && !!field("input") !== !!field("output"))
      return report("Enter both rates or leave both blank.");
    if (!field("input") && (field("cacheRead") || field("cacheWrite")))
      return report("Enter input and output rates before setting cache rates.");
    const pricing =
      field("costField") || field("unitsPerEuro")
        ? mapping.safeParse({ field: field("costField"), unitsPerEuro: Number(field("unitsPerEuro")) })
        : undefined;
    if (pricing && !pricing.success)
      return report("Enter a field under usage and the number of units per euro.");
    const rates = audio()
      ? field("second")
        ? { input: 0, output: 0, second: Number(field("second")) }
        : undefined
      : field("input") && field("output")
        ? {
            input: Number(field("input")),
            output: Number(field("output")),
            cacheRead: field("cacheRead") ? Number(field("cacheRead")) : undefined,
            cacheWrite: field("cacheWrite") ? Number(field("cacheWrite")) : undefined,
          }
        : undefined;
    const result = connection.safeParse({
      id: saved?.id ?? crypto.randomUUID(),
      group: group(),
      alias: field("alias"),
      baseURL: field("baseURL"),
      pricing: pricing?.data,
      model: {
        name: model,
        id: model,
        rates,
        limits: audio()
          ? undefined
          : {
              window: Number(field("window")),
              output: chat() ? Number(field("outputLimit")) : 1,
              vision: data.has("vision"),
              tools: data.has("tools"),
              json: data.has("json"),
            },
      },
    });
    if (!result.success || !apiKey)
      return report(
        "Check the name, model ID and HTTPS base URL. Leave credentials, query and fragment out of the URL.",
      );
    const item = result.data;
    if (chat() && item.model.limits && item.model.limits.output >= item.model.limits.window)
      return report("Max output must leave room for input in the context window.");
    if (new URL(item.baseURL).origin === location.origin) return report("Choose an external gateway URL.");
    if (saved && (saved.group !== group() || saved.baseURL !== item.baseURL || saved.model.id !== model))
      item.id = crypto.randomUUID();
    if (e.submitter?.id === "test") {
      setBusy(true);
      try {
        const base = item.baseURL.endsWith("/") ? item.baseURL : item.baseURL + "/";
        const r = await fetch(new URL("models", base), {
          headers: { Authorization: "Bearer " + apiKey },
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (!r.ok) throw Error();
        const body = await r.json();
        report(
          Array.isArray(body?.data) && body.data.some((v: { id?: string }) => v?.id === model)
            ? "Connected. Model found in the catalog."
            : "Connected, but this model was not listed. Check the ID.",
        );
      } catch {
        report(
          "Could not read the model catalog. Check the URL, API key and CORS settings. You can still connect if the gateway has no catalog.",
        );
      } finally {
        setBusy(false);
      }
      return;
    }
    p.apply(item, apiKey, data.has("remember"));
  }
  return (
    <>
      <form class="pane-form" onSubmit={submit} onInput={() => setStatus("")} autocomplete="off">
        <fieldset class="pane-body provider-form" ref={pane} disabled={busy()}>
          <div class="direct-notice" id="provider-privacy">
            <LockKeyhole aria-hidden="true" />
            <div>
              <b>Your provider, your data.</b>
              <small>
                Your browser connects directly to your AI provider. Your API key and requests never pass
                through Nessi’s servers.
              </small>
            </div>
          </div>
          <div
            class="model-types"
            role="radiogroup"
            aria-label="Model type"
            aria-describedby="provider-protocol"
          >
            <For each={types}>
              {({ type, icon: Icon }) => (
                <label>
                  <input
                    type="radio"
                    name="type"
                    value={type}
                    checked={group() === type}
                    onChange={() => setGroup(type)}
                  />
                  <Icon aria-hidden="true" />
                  {protocols[type]}
                </label>
              )}
            </For>
          </div>
          <small id="provider-protocol">{hints[group()]}</small>
          <div class="config-grid names">
            <label>
              Display name
              <input name="alias" maxlength="40" required value={saved?.alias ?? "Company gateway"} />
            </label>
            <label>
              Model ID
              <input
                name="model"
                maxlength="128"
                required
                spellcheck={false}
                autocapitalize="off"
                value={
                  group() === saved?.group
                    ? saved.model.id
                    : group() === p.group
                      ? p.model.id
                      : (p.catalog[group()][0]?.id ?? "")
                }
              />
            </label>
          </div>
          <label>
            Base URL
            <div class="provider-input">
              <Globe aria-hidden="true" />
              <input
                name="baseURL"
                type="url"
                required
                autocapitalize="off"
                spellcheck={false}
                placeholder="https://gateway.example.com/v1"
                value={saved?.baseURL ?? ""}
              />
            </div>
          </label>
          <label>
            <div class="key-label">
              API key
              <small id="key-lifetime">
                <LockKeyhole aria-hidden="true" />
                Stored in memory only. Cleared when you reload or close this tab.
              </small>
            </div>
            <div class="provider-input">
              <KeyRound aria-hidden="true" />
              <input
                name="key"
                type="password"
                placeholder="Enter your API key"
                autocomplete="new-password"
                aria-label="API key"
                aria-describedby="provider-privacy key-lifetime"
                required
              />
            </div>
          </label>
          <label class="remember">
            <div>
              Remember connection settings
              <small>
                Only the endpoint, model and configuration are saved locally. Your API key is never saved.
              </small>
            </div>
            <input class="switch" type="checkbox" name="remember" role="switch" checked={p.remember} />
          </label>
          <Show when={!audio()}>
            <details class="model-options" onToggle={showOptions}>
              <summary>
                <SlidersHorizontal aria-hidden="true" />
                {chat() ? "Limits & capabilities" : "Context limit"}
                <ChevronDown aria-hidden="true" />
              </summary>
              <div class="config-grid">
                <label>
                  Context window
                  <input
                    name="window"
                    type="number"
                    inputmode="numeric"
                    min="1"
                    max="10000000"
                    required
                    value={saved?.model.limits?.window ?? 32768}
                  />
                </label>
                <Show when={chat()}>
                  <label>
                    Max output
                    <input
                      name="outputLimit"
                      type="number"
                      inputmode="numeric"
                      min="1"
                      max="1000000"
                      required
                      value={saved?.model.limits?.output ?? 4096}
                    />
                  </label>
                </Show>
              </div>
              <small>
                {chat()
                  ? "In tokens. The context window includes the response."
                  : "Maximum input length in tokens."}
              </small>
              <Show when={chat()}>
                <div class="caps" role="group" aria-label="Model capabilities">
                  <For each={features}>
                    {({ name, label, icon: Icon }) => (
                      <label>
                        <input
                          type="checkbox"
                          name={name}
                          checked={saved?.model.limits?.[name] ?? name !== "vision"}
                        />
                        <Icon aria-hidden="true" />
                        {label}
                        <Check aria-hidden="true" />
                      </label>
                    )}
                  </For>
                </div>
              </Show>
            </details>
          </Show>
          <details class="pricing" onToggle={showOptions}>
            <summary>
              <Coins aria-hidden="true" />
              Pricing <small>Optional</small>
              <ChevronDown aria-hidden="true" />
            </summary>
            <Show
              when={audio()}
              fallback={
                <>
                  <div class="config-grid">
                    <For
                      each={
                        chat()
                          ? (["input", "output", "cacheRead", "cacheWrite"] as const)
                          : (["input", "output"] as const)
                      }
                    >
                      {(key) => (
                        <label>
                          {
                            {
                              input: "Input rate",
                              output: "Output rate",
                              cacheRead: "Cache read",
                              cacheWrite: "Cache write",
                            }[key]
                          }
                          <input
                            name={key}
                            type="number"
                            inputmode="decimal"
                            step="any"
                            min="0"
                            max="100000"
                            placeholder={key.startsWith("cache") ? "Input rate" : "0.00"}
                            value={saved?.model.rates?.[key]}
                          />
                        </label>
                      )}
                    </For>
                  </div>
                  <small>EUR per million tokens. Enter both input and output rates to estimate costs.</small>
                </>
              }
            >
              <label>
                EUR per second
                <input
                  name="second"
                  type="number"
                  inputmode="decimal"
                  step="any"
                  min="0"
                  max="100000"
                  placeholder="0.00000"
                  value={saved?.model.rates?.second}
                />
              </label>
            </Show>
          </details>
          <details onToggle={showOptions}>
            <summary>
              <Coins aria-hidden="true" />
              Reported cost <small>Optional</small>
              <ChevronDown aria-hidden="true" />
            </summary>
            <div class="config-grid">
              <label>
                Field in usage
                <input
                  name="costField"
                  maxlength="150"
                  spellcheck={false}
                  placeholder="cost"
                  value={saved?.pricing?.field ?? ""}
                />
              </label>
              <label>
                Units per EUR
                <input
                  name="unitsPerEuro"
                  type="number"
                  inputmode="decimal"
                  min="0"
                  step="any"
                  placeholder="1"
                  value={saved?.pricing?.unitsPerEuro}
                />
              </label>
            </div>
            <small>
              Use a field such as cost or billing.total. Enter 1 for euros or 100 for cents. Reported costs
              take priority over estimates.
            </small>
          </details>
          <Show when={status()}>
            <div role="status" class="note">
              {status()}
            </div>
          </Show>
        </fieldset>
        <div class="end">
          <button type="button" class="outline" onClick={p.cancel}>
            Cancel
          </button>
          <button disabled={busy()} type="submit" class="primary">
            <Plug2 />
            Connect
          </button>

          <button
            disabled={busy()}
            id="test"
            class="outline"
            type="submit"
            title="Read the model catalog directly from your provider"
          >
            {busy() ? "Testing…" : "Test connection"}
          </button>
        </div>
      </form>
    </>
  );
}

export function Policies(p: {
  settings: Settings;
  profile?: Connection;
  speech?: Connection;
  needsSpeechChoice: boolean;
  outputLimit: number;
  left?: Quota;
  spent: number;
  cancel: () => void;
  apply: (value: Partial<Settings>) => void;
}) {
  let amount: HTMLInputElement | undefined;
  return (
    <>
      <form
        class="pane-form"
        onSubmit={(e) => {
          e.preventDefault();
          p.apply({
            budget: amount ? (amount.value ? amount.valueAsNumber : null) : p.settings.budget,
          });
        }}
      >
        <div class="pane-body">
          <Show when={p.profile}>{(profile) => <p>{profile().alias}</p>}</Show>
          <Show when={!p.profile || (!p.needsSpeechChoice && !p.speech)}>
            <h3>Shared demo</h3>
            <Row name="Budget left today">{p.left ? euro(p.left.remainingMicros / 1e6) : "Unavailable"}</Row>
            <Row name="Daily limit per network">{p.left ? euro(p.left.limitMicros / 1e6) : "Unavailable"}</Row>
            <Row name="Rate limit">{demoCallsPerMinute} model calls per minute</Row>
            <Row name="Output limit">{p.outputLimit.toLocaleString("en-US")} tokens per call</Row>
            <small>
              Resets at 00:00 UTC. Each call reserves its maximum estimated cost, including agent steps,
              summaries and retries. A call may need more than the remaining balance.
              We use reported prices when available, otherwise estimates based on usage and model rates.
              Incomplete calls can keep their reservation. The shared budget may run out earlier.
              The last available call before a minute or budget limit is reserved for an answer without tools.
            </small>
            <Note>
              The demo keeps a daily keyed hash of your network and request times for rate limiting. It does
              not save prompts or recordings.
            </Note>
          </Show>
          <Show when={p.profile || p.speech}>
            <h3>Direct connections</h3>
            <div class="receipt">
              Tracked this month<strong>{euro(p.spent)}</strong>
            </div>
            <Show when={p.settings.budget}>
              {(limit) => (
                <div class="bar">
                  <i style={{ width: Math.min(100, (p.spent / limit()) * 100) + "%" }} />
                </div>
              )}
            </Show>
            <label>
              Monthly budget in EUR
              <input
                ref={amount}
                type="number"
                min="0.000001"
                step="any"
                placeholder="No limit"
                value={p.settings.budget ?? ""}
              />
            </label>
            <small>
              This browser counts reported costs first and estimates the rest from usage. A budget requires
              fallback rates. Missing usage may leave gaps. Set hard limits at your gateway.
            </small>
            <Show when={(p.profile && !p.profile.model.rates) || (p.speech && !p.speech.model.rates)}>
              <Note>Add missing rates in provider settings to include those models in your estimate.</Note>
            </Show>
          </Show>
          <div class="section">
            <h3>Data handling</h3>
            <Row name="Request path">{p.profile ? "Direct to endpoint" : "Via demo server"}</Row>
            <Row name="Dictation">
              {p.speech
                ? "Direct · " + p.speech.alias
                : p.needsSpeechChoice
                  ? "Choose before recording"
                  : "Via demo server"}
            </Row>
            <Row name="New sessions">{p.settings.local ? "On this device" : "Temporary"}</Row>
            <Row name="Processing region">Unverified</Row>
            <Row name="Provider retention">Unverified</Row>
            <Note>
              Verify the region, retention terms and data processing agreement before sharing sensitive data.{" "}
              <a href="/privacy.html" target="_blank" rel="noreferrer">
                Read the privacy notice
              </a>
            </Note>
          </div>
        </div>
        <Show when={p.profile || p.speech}>
          <div class="end">
            <button class="outline" type="button" onClick={p.cancel}>
              Cancel
            </button>
            <button class="primary" type="submit">
              <Check />
              Apply settings
            </button>
          </div>
        </Show>
      </form>
    </>
  );
}
