import { Preview } from "./preview";
import type { ApprovalChoice } from "./session";
import { createSignal, For, onCleanup, Show } from "solid-js";
import {
  ChartColumn,
  ChartLine,
  ChartPie,
  CodeXml,
  Download,
  FileText,
  GitCompare,
  ShieldCheck,
  X,
} from "lucide-solid";
import { diffLines } from "diff";
import type { LocalFile, Output } from "./local-files";
import { chartInput, diffInput, fileInput, type Chart, type ToolRecord } from "../models";

export function Approval(p: {
  code: string;
  names: string[];
  decide: (choice: ApprovalChoice) => void;
}) {
  const [expanded, setExpanded] = createSignal(false);
  function escape(event: KeyboardEvent) {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      document.querySelector("dialog[open]") ||
      (CSS.supports("selector(:popover-open)") && document.querySelector(":popover-open"))
    )
      return;
    if (expanded()) setExpanded(false);
    else p.decide("decline");
  }
  window.addEventListener("keydown", escape);
  onCleanup(() => window.removeEventListener("keydown", escape));
  return (
    <section class="artifact approval" aria-labelledby="approval-heading">
      <strong id="approval-heading" role="status">
        <ShieldCheck />{" "}
        Allow JavaScript to run?
      </strong>
      <p>
        Nessi runs code in an isolated browser sandbox without network or page access.
        It can read this chat’s files and create or delete generated files.
        Results go to the model and may include file contents. Interactive previews run in a separate
        sandbox. Only include data you trust in a preview. Local history saves its source.
      </p>
      <Show when={p.names.length}>
        <p><bdi>{p.names.join(" · ")}</bdi></p>
      </Show>
      <pre id="approval-code" dir="ltr" tabindex="0" hidden={!expanded()}>
        {p.code}
      </pre>
      <div class="approval-actions">
        <button
          class="view-code"
          aria-expanded={expanded()}
          aria-controls="approval-code"
          onClick={() => setExpanded(!expanded())}
        >
          <CodeXml /> {expanded() ? "Hide code" : "Show code"}
        </button>
        <button class="outline" onClick={() => p.decide("decline")}>
          Decline
        </button>
        <button class="primary" onClick={() => p.decide("once")}>
          Run once
        </button>
        <button class="outline" onClick={() => p.decide("run")}>
          Allow for this run
        </button>
      </div>
    </section>
  );
}

function download(name: string, text: string | File) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function Artifact(p: { tool: ToolRecord }) {
  const { name, args, error } = p.tool;
  if (error) return null;
  if (name === "create_file") {
    const file = fileInput.safeParse(JSON.parse(args));
    if (!file.success) return null;
    const { name, content } = file.data;
    return <DownloadCard name={name} content={content} />;
  }
  if (name === "plot_chart") {
    const chart = chartInput.safeParse(JSON.parse(args));
    return chart.success ? <Plot {...chart.data} /> : null;
  }
  if (name === "diff_text") {
    const diff = diffInput.safeParse(JSON.parse(args));
    if (!diff.success) return null;
    const { before, after } = diff.data;
    return <Comparison before={before} after={after} />;
  }
  return null;
}

export function LocalOutput(p: {
  item: Output;
  files: LocalFile[];
  live: boolean;
  detach?: (id: string) => void;
}) {
  const item = p.item;
  if (item.kind === "preview") return <Preview source={item.source} live={p.live} />;
  if (item.kind === "chart") return <Plot {...item.chart} />;
  if (item.kind === "diff") return <Comparison before={item.before} after={item.after} />;
  if (item.kind === "deleted")
    return (
      <small>
        Deleted <bdi>{item.name}</bdi>
      </small>
    );
  return (
    <Show
      when={p.files.find((f) => f.id === item.id)}
      fallback={
        <small>
          <bdi>{item.name}</bdi> removed
        </small>
      }
    >
      {(f) => (
        <DownloadCard
          name={item.name}
          content={f().file}
          remove={() => p.detach?.(item.id)}
          disabled={!p.detach}
        />
      )}
    </Show>
  );
}

function DownloadCard(p: { name: string; content: string | File; remove?: () => void; disabled?: boolean }) {
  const { name, content } = p;
  return (
    <section class="artifact attachment">
      <FileText />
      <bdi title={name}>{name}</bdi>
      <button aria-label={"Download " + name} onClick={() => download(name, content)}>
        <Download />
        <span>Download</span>
      </button>
      <Show when={p.remove}>
        <button class="ib" disabled={p.disabled} aria-label={"Remove " + name} onClick={p.remove}><X /></button>
      </Show>
    </section>
  );
}

function Comparison({ before, after }: { before: string; after: string }) {
  const changes = diffLines(before, after, { maxEditLength: 300 }) ?? [
    { value: before, removed: true, added: false },
    { value: after, added: true, removed: false },
  ];
  return (
    <section class="artifact comparison">
      <strong>
        <GitCompare />
        {before === after ? "No changes" : "Text changes"}
      </strong>
      <pre>
        <For each={changes}>
          {(change) => (
            <span classList={{ added: change.added, removed: change.removed }}>
              {change.value
                .replace(/\n$/, "")
                .split("\n")
                .map((line) => (change.added ? "+ " : change.removed ? "− " : "  ") + line)
                .join("\n")}
            </span>
          )}
        </For>
      </pre>
    </section>
  );
}

const number = (value: number) => value.toLocaleString("en-US", { maximumSignificantDigits: 10 });

function Plot(p: Chart) {
  const { type, bars, title } = p;
  const Icon = type === "pie" ? ChartPie : type === "line" ? ChartLine : ChartColumn;
  const values = bars.map((b) => b.value);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const percent = (n: number) => 100 * (n / (high - low || 1)) + "%";
  return (
    <section class="artifact plot" aria-label={title}>
      <strong>
        <Icon />
        {title}
      </strong>
      {type === "pie" ? (
        <Pie bars={bars} />
      ) : type === "line" ? (
        <Line bars={bars} />
      ) : (
        <For each={bars}>
          {(bar) => (
            <div class="plot-row">
              <span>{bar.label}</span>
              <i aria-hidden="true">
                <i
                  style={{ left: percent(Math.min(0, bar.value) - low), width: percent(Math.abs(bar.value)) }}
                />
              </i>
              <b>{number(bar.value)}</b>
            </div>
          )}
        </For>
      )}
    </section>
  );
}

function Pie({ bars }: Pick<Chart, "bars">) {
  const total = bars.reduce((sum, b) => sum + b.value, 0);
  const palette = ["#3977d4", "#2ba698", "#9782df", "#e7a24e", "#d96782", "#57b5da"];
  const color = (i: number) => palette[i] ?? `hsl(${217 + i * 137.5} 55% 52%)`;
  let sum = 0;
  const slices = bars.map(({ value }, i) => {
    const start = sum / total;
    sum += value;
    return `${color(i)} ${start}turn ${sum / total}turn`;
  });
  return (
    <div class="pie-chart">
      <div aria-hidden="true" style={{ background: "conic-gradient(" + slices.join(",") + ")" }} />
      <ul>
        <For each={bars}>
          {(b, i) => (
            <li>
              <i style={{ background: color(i()) }} />
              <span>{b.label}</span>
              <b>{number(b.value)}</b>
              <small>
                {(b.value / total).toLocaleString("en-US", { style: "percent", maximumFractionDigits: 1 })}
              </small>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

function Line({ bars }: Pick<Chart, "bars">) {
  const values = bars.map((b) => b.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const x = (i: number) => (100 * i) / (bars.length - 1) + "%";
  const y = (v: number) => (min === max ? "50%" : 100 * ((max - v) / (max - min)) + "%");
  return (
    <>
      <div class="line-chart" aria-hidden="true">
        <div>
          <span>{number(max)}</span>
          <Show when={min !== max}>
            <span>{number(min)}</span>
          </Show>
        </div>
        <svg>
          <For each={bars.slice(1)}>
            {(b, i) => <line x1={x(i())} y1={y(bars[i()].value)} x2={x(i() + 1)} y2={y(b.value)} />}
          </For>
          <For each={bars}>
            {(b, i) => (
              <circle cx={x(i())} cy={y(b.value)} r="4">
                <title>
                  {b.label} · {number(b.value)}
                </title>
              </circle>
            )}
          </For>
        </svg>
      </div>
      <ol class="line-labels">
        <For each={bars}>
          {(b) => (
            <li>
              {b.label} <b>{number(b.value)}</b>
            </li>
          )}
        </For>
      </ol>
    </>
  );
}
