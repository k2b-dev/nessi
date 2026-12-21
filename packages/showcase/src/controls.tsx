import { Select } from "@k2b/ui/v2";
import { tokenCharges, type Price } from "../pricing";
const Mistral = () => (
  <svg viewBox="0 0 24 20" width="21" height="19" aria-hidden="true">
    <path fill="#ffb310" d="M1 0h5v5H1zm16 0h5v5h-5z" />
    <path fill="#ff8600" d="M1 5h10v5H1zm11 0h10v5H12z" />
    <path fill="#ff5600" d="M1 10h21v5H1z" />
    <path fill="#eb371c" d="M0 15h7v5H0zm16 0h7v5h-7z" />
  </svg>
);
export const GitHub = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" width="17" height="17">
    <path d="M12 .4a12 12 0 0 0-3.79 23.39c.6.1.82-.26.82-.58v-2.24c-3.34.73-4.04-1.42-4.04-1.42-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.73.08-.73 1.21.08 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5 1 .11-.78.42-1.3.76-1.61-2.67-.3-5.47-1.34-5.47-5.94 0-1.31.47-2.38 1.24-3.22-.12-.31-.54-1.53.12-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.65.24 2.87.12 3.18.78.84 1.24 1.91 1.24 3.22 0 4.62-2.81 5.63-5.49 5.93.44.38.82 1.11.82 2.24v3.29c0 .32.22.69.83.57A12 12 0 0 0 12 .4Z" />
  </svg>
);

import { Check, ChevronDown, ChevronRight, Info, Layers, ShieldCheck, X } from "lucide-solid";
import { createUniqueId, createSignal, createResource, For, Show, onCleanup, onMount, type JSX } from "solid-js";
import { estimate, type Stats } from "../models";
import type { Turn } from "./stream";

export const repo = "https://github.com/k2b-dev/nessi";
export const euro = (n: number | undefined) =>
  n === undefined
    ? "Unavailable"
    : "€" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 });
export const priceLabel = (price: Price) =>
  ({ reported: "Reported cost", estimated: "Estimated cost", mixed: "Combined cost" })[price.source];
export const duration = (stats: Stats) => (stats.elapsedMs / 1000).toFixed(2) + " s";
export const speed = (stats: Stats) =>
  stats.output && stats.firstMs !== undefined && stats.elapsedMs > stats.firstMs
    ? Math.round((stats.output * 1000) / (stats.elapsedMs - stats.firstMs))
    : undefined;

export function Mark(p: { name: string }) {
  return p.name === "Mistral Small" ? <Mistral /> : <Layers />;
}
export function IconButton(p: {
  title: string;
  click: () => void;
  children: JSX.Element;
  disabled?: boolean;
  class?: string;
}) {
  return (
    <button
      class={"ib " + (p.class ?? "")}
      title={p.title}
      aria-label={p.title}
      onClick={p.click}
      disabled={p.disabled}
    >
      {p.children}
    </button>
  );
}
export function Picker<T extends string>(p: {
  label: string;
  items: readonly T[];
  text: (value: T) => string;
  value: T;
  disabled?: boolean;
  select: (value: T) => void;
}) {
  return (
    <div class="k2-ui picker">
      <Select label={p.label} disabled={p.disabled} value={p.value}
        options={p.items.map((value) => ({ value, label: p.text(value) }))}
        onChange={(value) => {
          const item = p.items.find((item) => item === value);
          if (item !== undefined) p.select(item);
        }}
      />
    </div>
  );
}

export function Disclosure(p: { label: JSX.Element; children: JSX.Element; class?: string; reveal?: boolean }) {
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  let section!: HTMLDivElement;
  function expand() {
    setOpen(true);
    if (p.reveal) section.scrollIntoView({ block: "nearest" });
  }
  // Keep form controls mounted and reveal invalid fields before the browser focuses them.
  onMount(() => {
    section.addEventListener("invalid", expand, true);
    onCleanup(() => section.removeEventListener("invalid", expand, true));
  });
  return (
    <div ref={section} class={"disclosure " + (p.class ?? "")}>
      <button type="button" class="disclosure-toggle" aria-expanded={open()} aria-controls={id}
        onClick={() => open() ? setOpen(false) : expand()}>
        {p.label}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div id={id} hidden={!open()}>{p.children}</div>
    </div>
  );
}

export function Option(p: {
  title: string;
  description: string;
  active?: boolean;
  click: () => void;
  children: JSX.Element;
}) {
  return (
    <button class="option" classList={{ tick: p.active }} onClick={p.click}>
      {p.children}
      <div>
        <b>{p.title}</b>
        <small>{p.description}</small>
      </div>
      {p.active ? <Check /> : <ChevronRight />}
    </button>
  );
}
export function Row(p: { name: string; children: JSX.Element }) {
  return (
    <div class="row">
      <span>{p.name}</span>
      <strong>{p.children}</strong>
    </div>
  );
}
export function Note(p: { children: JSX.Element }) {
  return (
    <div class="note">
      <Info />
      <div>{p.children}</div>
    </div>
  );
}

export function dialogs() {
  const [current, show] = createSignal<{ title: string; content: () => JSX.Element; size: string }>();
  const [toast, setToast] = createSignal("");
  let timer: ReturnType<typeof setTimeout>;
  onCleanup(() => clearTimeout(timer));
  function notify(message: string) {
    clearTimeout(timer);
    setToast(message);
    timer = setTimeout(() => setToast(""), 3500);
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify("Copied");
    } catch {
      notify("Clipboard unavailable. Select the text to copy it.");
    }
  }
  function open(title: string, content: () => JSX.Element, size = "") {
    setToast("");
    show({ title, content, size });
  }
  const close = () => show(undefined);
  const Toast = () => (
    <div role="status" class="toast" classList={{ visible: !!toast() }}>
      {toast()}
    </div>
  );
  const View = () => (
    <Show keyed when={current()} fallback={<Toast />}>
      {(item) => {
        let node!: HTMLDialogElement;
        onMount(() => {
          node.showModal();
          (
            node.querySelector<HTMLElement>("input[type=search],.pane-head") ?? node.querySelector("h2")
          )?.focus({
            preventScroll: true,
          });
        });
        onCleanup(() => node.close());
        return (
          <dialog
            ref={node}
            class={item.size}
            aria-labelledby="modal-heading"
            onCancel={close}
            onClick={(e) => {
              if (e.target === node) close();
            }}
          >
            <Show
              when={item.size === "preferences"}
              fallback={
                <>
                  <div class="head">
                    <h2 id="modal-heading" tabindex="-1">
                      {item.title}
                    </h2>
                    <IconButton title="Close" click={close}>
                      <X />
                    </IconButton>
                  </div>
                  <div class="inner">{item.content()}</div>
                </>
              }
            >
              <h2 id="modal-heading" hidden>
                Settings
              </h2>
              {item.content()}
            </Show>
            <Toast />
          </dialog>
        );
      }}
    </Show>
  );
  return { View, open, close, notify, copy };
}

export function Source(p: { text: string; lang?: "html" | "json" }) {
  const [markup] = createResource(
    () => p.text,
    (text) => import("./highlight").then(({ paint }) => paint(text, p.lang)).catch(() => null),
  );
  return (
    <Show when={!markup.loading && markup()} fallback={<pre>{p.text}</pre>}>
      {(html) => <div classList={{ "json-source": p.lang !== "html" }} innerHTML={html()} />}
    </Show>
  );
}

export function Details(p: { turn: Turn; direct: boolean; policy: () => void }) {
  const { model, done: s } = p.turn;
  if (!s) return null;
  const rates = model.rates;
  // Older history entries predate per-attempt prices.
  const legacy = s.price === undefined ? estimate(rates, s) : undefined;
  const price =
    s.price ?? (legacy === undefined ? undefined : { amount: legacy, source: "estimated" as const });
  const charges =
    rates && !s.compaction && price?.source === "estimated" ? tokenCharges(rates, s) : undefined;
  const total = s.total ?? (s.input !== undefined && s.output !== undefined ? s.input + s.output : undefined);
  const hasBreakdown = !!(s.reasoning || s.cacheRead || s.cacheWrite || charges?.some((c) => c.tokens));
  return (
    <div class="response-details">
      <div class="modelhead">
        <Mark name={model.name} />
        <b>{model.name}</b>
        <Show when={s.calls}>
          <span>{s.calls} {s.calls === 1 ? "call" : "calls"}</span>
        </Show>
      </div>
      <dl class="response-metrics">
        <div>
          <dt>{price ? priceLabel(price) : "Cost"}</dt>
          <dd>{euro(price?.amount)}</dd>
        </div>
        <Show when={total !== undefined}>
          <div>
            <dt>Tokens</dt>
            <dd>{total?.toLocaleString("en-US")}</dd>
          </div>
        </Show>
        <div>
          <dt>Total time</dt>
          <dd>{duration(s)}</dd>
        </div>
      </dl>
      <Show when={s.input !== undefined && s.output !== undefined}>
        <div class="tokens" aria-hidden="true">
          <i style={{ width: (100 * s.input!) / Math.max(s.input! + s.output!, 1) + "%" }} />
        </div>
        <div class="usage-counts">
          <span>{s.input?.toLocaleString("en-US")} input</span>
          <span>{s.output?.toLocaleString("en-US")} output</span>
        </div>
      </Show>
      <Show when={s.truncated}>
        <Row name="Finish reason">Output limit reached</Row>
      </Show>
      <Show when={s.firstMs !== undefined}>
        <Row name="First text">{s.firstMs?.toLocaleString("en-US")} ms</Row>
      </Show>
      <Show when={speed(s)}>
        <Row name="Generation speed">{speed(s)} tokens/s</Row>
      </Show>
      <Show when={s.compaction}>
        {(c) => (
          <>
            <Row name={c().applied ? "Compaction included" : "Compaction failed"}>{c().model}</Row>
            <Row name="Summary usage">
              {c().tokens ?? "—"} tokens · {euro(c().price?.amount)}
            </Row>
          </>
        )}
      </Show>
      <Show when={s.seconds !== undefined}>
        <Row name="Audio duration">{s.seconds?.toFixed(2)} s</Row>
      </Show>
      <Show when={hasBreakdown || price?.source !== "reported"}>
        <Disclosure label={hasBreakdown ? "Token & cost breakdown" : "Cost details"}>
          <Show when={!!s.cacheRead && !charges}>
            <Row name="Input read from cache">{s.cacheRead?.toLocaleString("en-US")}</Row>
          </Show>
          <Show when={!!s.cacheWrite && !charges}>
            <Row name="Input written to cache">{s.cacheWrite?.toLocaleString("en-US")}</Row>
          </Show>
          <Show when={!!s.reasoning}>
            <Row name="Reasoning in output">{s.reasoning?.toLocaleString("en-US")}</Row>
          </Show>
          <Show when={charges}>
            <div class="charges">
              <span>Tokens</span>
              <span>Rate / 1M</span>
              <span>Estimate</span>
              <For each={charges?.filter((c) => c.tokens > 0)}>
                {(c) => (
                  <>
                    <b>
                      {c.tokens.toLocaleString("en-US")} {c.label.toLowerCase()}
                    </b>
                    <span>{euro(c.rate)}</span>
                    <span>{euro(estimate({ input: c.rate, output: 0 }, { input: c.tokens, output: 0 }))}</span>
                  </>
                )}
              </For>
            </div>
          </Show>
          <Show when={price?.source !== "reported"}>
            <small>
              {price?.source === "mixed"
                ? "Includes reported costs and estimates for calls without a reported price."
                : price
                  ? "Estimated from usage and configured rates."
                  : "No complete cost or estimate was available."}
            </small>
          </Show>
        </Disclosure>
      </Show>
      <Disclosure label="Data handling">
        <Row name="Connection">{p.direct ? "Browser to endpoint" : "Via demo server"}</Row>
        <Row name="Provider retention">Unverified</Row>
        <button class="link" onClick={p.policy}>
          <ShieldCheck />
          Usage &amp; policies
        </button>
      </Disclosure>
    </div>
  );
}
