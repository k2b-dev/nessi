import { createSignal, onCleanup, For, Show, type JSX } from "solid-js";
import {
  AudioLines,
  CloudUpload,
  CircleCheck,
  FileText,
  Image,
  Layers,
  Plus,
  SlidersHorizontal,
  Wrench,
  X,
} from "lucide-solid";
import type { Settings } from "./playground";
import type { Turn } from "./stream";
import { IconButton } from "./controls";
import { documentTypes, imageTypes } from "./attachments";

function Popover(p: {
  id: string;
  label: string;
  class: string;
  right?: boolean;
  trigger: JSX.Element;
  disabled?: boolean;
  children: JSX.Element;
}) {
  let button!: HTMLButtonElement, panel!: HTMLDivElement, timer: ReturnType<typeof setTimeout>;
  const [visible, setVisible] = createSignal(false);
  let pinned = false;
  function position() {
    if (!panel.matches(":popover-open")) return;
    const r = button.getBoundingClientRect();
    const x = p.right ? r.right - panel.offsetWidth + 6 : r.left;
    panel.style.left = Math.max(8, Math.min(x, innerWidth - panel.offsetWidth - 16)) + "px";
    panel.style.top = Math.max(8, r.top - panel.offsetHeight - 8) + "px";
  }
  function open() {
    panel.showPopover();
    position();
  }
  function hide() {
    clearTimeout(timer);
    panel.hidePopover();
  }
  function later() {
    clearTimeout(timer);
    if (!pinned) timer = setTimeout(hide, 180);
  }
  function toggle(e: MouseEvent) {
    clearTimeout(timer);
    if (pinned && panel.matches(":popover-open")) return hide();
    pinned = true;
    open();
    if (!e.detail) panel.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }
  const resize = new ResizeObserver(position);
  onCleanup(() => {
    clearTimeout(timer);
    resize.disconnect();
    window.removeEventListener("scroll", position);
    window.removeEventListener("resize", position);
  });
  return (
    <>
      <button
        ref={button}
        class={p.class + " ib"}
        aria-label={p.label}
        disabled={p.disabled}
        aria-expanded={visible()}
        aria-haspopup="dialog"
        aria-controls={p.id}
        popovertarget={p.id}
        onClick={(e) => {
          e.preventDefault();
          toggle(e);
        }}
        onPointerEnter={(e) => {
          if (p.right && e.pointerType === "mouse" && !pinned) {
            clearTimeout(timer);
            timer = setTimeout(open, 220);
          }
        }}
        onPointerLeave={later}
      >
        {p.trigger}
      </button>
      <div
        ref={panel}
        id={p.id}
        popover="auto"
        role="dialog"
        aria-label={p.label}
        onToggle={() => {
          const active = panel.matches(":popover-open");
          setVisible(active);
          if (active) {
            resize.observe(panel);
            window.addEventListener("resize", position);
            window.addEventListener("scroll", position);
          } else {
            pinned = false;
            resize.disconnect();
            window.removeEventListener("scroll", position);
            window.removeEventListener("resize", position);
          }
        }}
        onPointerEnter={() => clearTimeout(timer)}
        onPointerLeave={later}
        onClick={(e) => {
          if (p.id === "addbox" && e.target.closest("button")) hide();
        }}
      >
        {p.children}
      </div>
    </>
  );
}
const groups = [
  ["clock", "get_time", "Read the current UTC date and time."],
  ["contextTools", "context", "Read, hide and restore tool results."],
  ["discovery", "search_tools · load_tools", "Discover a calculator and sample orders."],
] as const;
export function AgentTools(p: {
  supported: boolean;
  prefs: Settings;
  busy: boolean;
  toggle: (key: (typeof groups)[number][0]) => void;
}) {
  const count = () =>
    p.supported ? Number(p.prefs.clock) + Number(p.prefs.contextTools) + 2 * Number(p.prefs.discovery) : 0;
  return (
    <Popover
      id="toolbox"
      class="tool-picker"
      disabled={p.busy}
      label={`Tools · ${count()} enabled`}
      trigger={
        <>
          <Wrench />
          <span>Tools</span>
          <b>{count()}</b>
        </>
      }
    >
      <div class="tool-heading">
        <strong>Agent tools</strong>
        <small>{count()} enabled</small>
      </div>
      <For each={groups}>
        {([key, name, hint]) => (
          <div class="clock-row">
            <div>
              <code>{name}</code>
              <small>{hint}</small>
            </div>
            <button
              class="switch"
              role="switch"
              aria-label={"Enable " + name}
              aria-checked={p.supported && p.prefs[key]}
              disabled={!p.supported || p.busy}
              onClick={() => p.toggle(key)}
            >
              <i />
            </button>
          </div>
        )}
      </For>
      <Show when={!p.supported}>
        <small>Tool calls are off for this model.</small>
      </Show>
    </Popover>
  );
}

const fmt = (n: number) => n.toLocaleString("en-US");
export function ContextMeter(p: {
  used: number;
  capacity: number;
  demo: boolean;
  omitted: number;
  summary?: string;
  busy: boolean;
  compacting: boolean;
  canCompact: boolean;
  compact: () => void;
  inspect: () => void;
  edit: () => void;
}) {
  const percent = () => Math.min(100, Math.ceil((100 * p.used) / p.capacity));
  const tone = () => (percent() >= 80 ? "#d48817" : "var(--accent)");
  const usage = () => fmt(p.used) + " of " + fmt(p.capacity);
  return (
    <Popover
      id="contextbox"
      class="meter"
      right
      label={"Context · " + percent() + "% used · about " + usage() + " tokens"}
      trigger={
        <span class="ring" aria-hidden="true" style={{ "--pct": percent() + "%", "--tone": tone() }} />
      }
    >
      <div class="ctx-head">
        <strong>Context window</strong>
        <b>{percent()}% used</b>
      </div>
      <div class="ctx-track">
        <i style={{ width: percent() + "%", background: tone() }} />
      </div>
      <div class="ctx-values">
        <span>{usage()}</span>
        <span>{fmt(Math.max(0, p.capacity - p.used))} free</span>
      </div>
      <small>
        Estimated tokens including your draft.{" "}
        {p.demo ? "Demo context includes up to five recent exchanges." : ""}
      </small>
      <Show when={p.omitted}>
        <small>{p.omitted} older exchanges outside the demo limit.</small>
      </Show>
      <Show when={p.summary}>
        {(s) => (
          <details>
            <summary class="condensed">
              <CircleCheck size={14} />
              Summary active
            </summary>
            <small>{s()}</small>
          </details>
        )}
      </Show>
      <div class="ctx-action">
        <p>
          {p.canCompact
            ? "Summarize earlier context in one model call. The latest exchange and full chat stay visible."
            : "Complete two exchanges to compact context."}
        </p>
        <button class="outline" id="compact" disabled={p.busy || !p.canCompact} onClick={p.compact}>
          <Layers />
          {p.compacting ? "Compacting…" : "Compact context"}
        </button>
        <button class="reset" onClick={p.inspect}>
          Inspect
        </button>
        <IconButton title="Context settings" disabled={p.busy} click={p.edit}>
          <SlidersHorizontal />
        </IconButton>
      </div>
    </Popover>
  );
}
export function Composer(p: { busy: boolean; drop: (files: File[]) => void; children: JSX.Element }) {
  const [dragging, setDragging] = createSignal(false);
  function drag(e: DragEvent) {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = p.busy ? "none" : "copy";
    setDragging(!p.busy);
  }
  return (
    <div
      class="composer"
      onDragEnter={drag}
      onDragOver={drag}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))
          setDragging(false);
      }}
      onDrop={(e) => {
        setDragging(false);
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        if (!p.busy) p.drop(Array.from(e.dataTransfer.files));
      }}
    >
      {p.children}
      <Show when={dragging() && !p.busy}>
        <div class="drop-hint">
          <CloudUpload aria-hidden="true" />
          Drop files here
        </div>
      </Show>
    </div>
  );
}

export function FileButton(p: {
  imageRestriction?: string;
  busy: boolean;
  audio?: (file: File) => void;
  audioLabel?: string;
  chooseAudio?: () => void;
  pick: (files: File[]) => void;
}) {
  let picker!: HTMLInputElement, audioPicker!: HTMLInputElement;
  const pick = (images: boolean) => {
    picker.accept = images ? imageTypes : documentTypes;
    picker.click();
  };
  return (
    <>
      <Popover id="addbox" class="attach" label="Add attachments" disabled={p.busy} trigger={<Plus />}>
        <button disabled={!!p.imageRestriction} onClick={() => pick(true)}>
          <Image />
          Add images
        </button>
        <button onClick={() => pick(false)}>
          <FileText />
          Add files
        </button>
        <Show when={p.audio}>
          <button onClick={() => (p.chooseAudio ? p.chooseAudio() : audioPicker.click())}>
            <AudioLines />
            Transcribe audio
          </button>
          <small>
            {p.chooseAudio
              ? "Choose a file transcription provider first."
              : "MP3, WAV or M4A · 30 s max · Transcribed on selection by " + p.audioLabel + "."}
          </small>
        </Show>
        <small>
          {p.imageRestriction ?? "PNG, JPEG or WebP."} PDF, TXT, MD, JSON or CSV. Select or drop files. Sent
          once on Run.
        </small>
      </Popover>
      <input
        hidden
        ref={picker}
        type="file"
        multiple
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length) p.pick(files);
        }}
      />
      <input
        hidden
        ref={audioPicker}
        type="file"
        accept=".mp3,.wav,.m4a,audio/mpeg,audio/wav,audio/mp4"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) p.audio?.(file);
        }}
      />
    </>
  );
}
export function Chips(p: { files: Turn["files"]; remove?: (index: number) => void }) {
  return (
    <Show when={p.files?.length}>
      <div class="filechips">
        <For each={p.files}>
          {(f, i) => (
            <span>
              {f.image ? <Image /> : <FileText />}
              <span title={f.name}>{f.name}</span>
              <Show when={p.remove}>
                <IconButton title={"Remove " + f.name} click={() => p.remove?.(i())}>
                  <X />
                </IconButton>
              </Show>
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}
