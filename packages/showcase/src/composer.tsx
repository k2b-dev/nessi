import type { manifest } from "./local-files";
import { createUniqueId, createSignal, onCleanup, For, Show, type JSX } from "solid-js";
import {
  AudioLines,
  CloudUpload,
  CircleCheck,
  FileText,
  Image,
  Layers,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-solid";
import { javascriptAPI } from "../agent";
import type { Settings } from "./playground";
import type { Turn } from "./stream";
import { Disclosure, IconButton } from "./controls";
import { documentTypes, imageTypes } from "./attachments";

function Popover(p: {
  id: string;
  label: string;
  class: string;
  right?: boolean;
  file?: boolean;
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
    const above = r.top - 16;
    const below = innerHeight - r.bottom - 16;
    if (p.file) panel.style.maxHeight = Math.min(300, Math.max(above, below)) + "px";
    const down = p.file && above < panel.offsetHeight && below > above;
    panel.style.top = Math.max(8, down ? r.bottom + 8 : r.top - panel.offsetHeight - 8) + "px";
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
    window.removeEventListener("scroll", position, true);
    window.removeEventListener("resize", position);
  });
  return (
    <>
      <button
        ref={button}
        class={p.file ? p.class : p.class + " ib"}
        type="button"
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
          if ((p.right || p.file) && e.pointerType === "mouse" && !pinned) {
            clearTimeout(timer);
            timer = setTimeout(open, 220);
          }
        }}
        onPointerLeave={later}
        onFocus={(e) => {
          if (p.file && e.currentTarget.matches(":focus-visible")) open();
        }}
        onBlur={(e) => {
          if (p.file && !(e.relatedTarget instanceof Node && panel.contains(e.relatedTarget))) hide();
        }}
      >
        {p.trigger}
      </button>
      <div
        ref={panel}
        id={p.id}
        classList={{ "file-info": p.file }}
        popover="auto"
        role="dialog"
        aria-label={p.label}
        onToggle={() => {
          const active = panel.matches(":popover-open");
          setVisible(active);
          if (active) {
            resize.observe(panel);
            window.addEventListener("resize", position);
            window.addEventListener("scroll", position, true);
          } else {
            pinned = false;
            resize.disconnect();
            window.removeEventListener("scroll", position, true);
            window.removeEventListener("resize", position);
          }
        }}
        onPointerEnter={() => clearTimeout(timer)}
        onPointerLeave={later}
        onClick={(e) => {
          if ((p.id === "addbox" && e.target.closest("button")) || e.target.closest("#compact")) hide();
        }}
      >
        {p.children}
      </div>
    </>
  );
}
const groups = [
  ["discovery", "search_tools", "Find tools by keyword."],
  ["discovery", "load_tools", "Load tools into this chat."],
  ["javascript", "run_javascript", "Calculate, work with files, plot charts and compare text."],
  ["contextTools", "context", "Read, hide and restore tool results."],
  ["orders", "sample_orders", "List 40 fictional orders."],
] as const;
export type ToolSetting = (typeof groups)[number][0];
export function AgentTools(p: {
  supported: boolean;
  prefs: Settings;
  loaded: ReadonlySet<string>;
  toggle: (key: ToolSetting) => void;
}) {
  const enabled = (key: ToolSetting) => p.supported && p.prefs[key];
  const toggle = (key: ToolSetting, label: string) => (
    <button
      class="switch"
      role="switch"
      aria-label={label}
      aria-checked={enabled(key)}
      disabled={!p.supported}
      onClick={() => p.toggle(key)}
    >
      <i />
    </button>
  );
  return (
    <>
      <div class="tool-mode">
        <div>
          <strong>Load tools on demand</strong>
          <small>
            {!p.supported
              ? "This model doesn’t support tools."
              : p.prefs.discovery
                ? "The agent starts with search and load. It can add enabled tools as needed."
                : "All enabled tools are loaded immediately."}
          </small>
        </div>
        {toggle("discovery", "Load tools on demand")}
      </div>
      <table class="tool-list">
        <thead>
          <tr>
            <th scope="col">Tool</th>
            <th scope="col" aria-live="polite">{p.loaded.size} loaded</th>
            <th scope="col">{groups.filter(([key]) => enabled(key)).length} enabled</th>
          </tr>
        </thead>
        <tbody>
          <For each={groups}>
            {([key, name, hint]) => (
              <tr>
                <th scope="row"><code>{name}</code><small>{hint}</small></th>
                <td classList={{ loaded: p.loaded.has(name) }}>
                  {p.loaded.has(name) ? "Loaded" : enabled(key) ? "On demand" : "Disabled"}
                </td>
                <td>
                  {key === "discovery"
                    ? <span title="Controlled by Load tools on demand">{enabled(key) ? "On" : "Off"}</span>
                    : toggle(key, "Enable " + name)}
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <Disclosure class="api-reference" label="JavaScript API reference">
        <For each={javascriptAPI}>{(line) => <p>{line}</p>}</For>
        <pre>{'const file = files.open("sales.csv")\nlet total = 0\nfor (const row of file.rows()) total += Number(row.amount)\nfiles.create("sum.json", JSON.stringify({total}))\nreturn total'}</pre>
        <small>Files live in this tab until reload. Use files.create("tmp", text, {"{ temporary: true }"}) for a scratch file.</small>
      </Disclosure>
    </>
  );
}

const fmt = (n: number) => n.toLocaleString("en-US");
export function ContextMeter(p: {
  used: number;
  capacity: number;
  modelWindow?: number;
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
        <strong>{p.demo ? "Demo context" : "Context window"}</strong>
        <b>{percent()}% used</b>
      </div>
      <div class="ctx-track">
        <i style={{ width: percent() + "%", background: tone() }} />
      </div>
      <div class="ctx-values">
        <span>{usage()}</span>
        <span>{fmt(Math.max(0, p.capacity - p.used))} free</span>
      </div>
      <small>Estimated tokens including your draft.</small>
      <Show when={p.demo && p.modelWindow && p.modelWindow > p.capacity && p.modelWindow}>
        {(size) => <small>Full model window: {fmt(size())} tokens.</small>}
      </Show>
      <Show when={p.omitted}>
        <small>{p.omitted} older exchanges outside the demo limit.</small>
      </Show>
      <Show when={p.summary}>
        {(s) => (
          <Disclosure class="condensed" label={<>
              <CircleCheck size={14} />
              Summary active
            </>}>
            <small>{s()}</small>
          </Disclosure>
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
  agent: boolean;
  imageRestriction?: string;
  busy: boolean;
  audio?: (file: File) => void;
  audioLabel?: string;
  chooseAudio?: () => void;
  pick: (files: File[]) => void;
}) {
  let picker!: HTMLInputElement, audioPicker!: HTMLInputElement;
  const pick = (images: boolean) => {
    picker.accept = images ? imageTypes : documentTypes + (p.agent ? ",.xlsx,.tsv" : "");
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
          {p.imageRestriction ?? "PNG, JPEG or WebP."} PDF and images go to the model.
          {p.agent ? " CSV, TSV, XLSX, JSON, TXT and MD stay local. Run shares names, sizes, headers and sheet names." : " TXT, MD, JSON and CSV text goes to the model."}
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
type FileInfo = ReturnType<typeof manifest>[number];
const origin = { upload: "Upload", temp: "Temporary", created: "Generated" };

function FilePreview(p: { name: string; local: boolean; info?: FileInfo; enabled?: boolean; image: boolean }) {
  return (
    <Popover id={createUniqueId()} class="file-label" file label={p.name}
      trigger={<>{p.image ? <Image /> : <FileText />}<bdi>{p.name}</bdi></>}>
      <strong><bdi>{p.name}</bdi></strong>
      <Show when={p.info} fallback={
        <small>{p.local ? "No longer available in this chat" : "Attachment contents go to the model"}</small>
      }>
        {(info) => (
          <>
            <small>
              {origin[info().kind]} · {info().size.toLocaleString("en-US")} bytes
            </small>
            <Show when={p.enabled} fallback={<small>JavaScript is off. File details stay local.</small>}>
              <small>Shared with the model · Name, size and origin</small>
              <For each={["columns", "sheets"] as const}>
                {(key) => {
                  const fields = () => {
                    const data = info();
                    if ("columns" in data) return data[key];
                    return key === "columns" ? data.columnCount : data.sheetCount;
                  };
                  return (
                    <Show when={fields()} keyed>
                      {(value) => {
                        return typeof value === "number"
                          ? <p>{value} {key} (count only)</p>
                          : <><p>{key === "columns" ? "Columns" : "Worksheets"}</p>
                            <For each={value}>{(name) => <bdi>{name}</bdi>}</For></>;
                      }}
                    </Show>
                  );
                }}
              </For>
            </Show>
          </>
        )}
      </Show>
    </Popover>
  );
}

export function Chips(p: {
  files: Turn["files"];
  local?: ReadonlyMap<string, FileInfo>;
  enabled?: boolean;
  detach?: (id: string) => void;
  remove?: (index: number) => void;
}) {
  return (
    <Show when={p.files?.length}>
      <div class="filechips">
        <For each={p.files}>
          {(f, i) => {
            const info = () => f.localId ? p.local?.get(f.localId) : undefined;
            return (
              <span>
                <FilePreview local={!!f.localId} name={f.name} image={f.image} info={info()} enabled={p.enabled} />
                <Show when={f.localId ? info() && p.detach : p.remove}>
                  <button type="button" class="ib" aria-label={"Remove " + f.name}
                    onClick={() => f.localId ? p.detach?.(f.localId) : p.remove?.(i())}>
                    <X />
                  </button>
                </Show>
              </span>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
