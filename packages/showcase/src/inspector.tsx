import { For, Show } from "solid-js";
import { Layers, Workflow } from "lucide-solid";
import type { ToolRecord } from "../models";
import type { Summary } from "./stream";
import { euro } from "./controls";

function pretty(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

export function Trace(p: { tool: ToolRecord; toggle?: () => void }) {
  return (
    <div class="trace">
      <details>
        <summary>
          <Workflow size={14} />
          <code>{p.tool.name}</code>
          <span>{p.tool.error ? "Failed" : p.tool.hidden ? "Hidden" : "Completed"}</span>
        </summary>
        <Show when={p.tool.args !== "{}"}>
          <small>Input</small>
          <pre>{pretty(p.tool.args)}</pre>
        </Show>
        <small>Result</small>
        <pre>{pretty(p.tool.result)}</pre>
        <Show when={p.tool.name !== "context" && !p.tool.error}>
          <small>Ref · {p.tool.ref}</small>
        </Show>
      </details>
      <Show when={p.toggle && !p.tool.error && p.tool.name !== "context"}>
        <button class="reset" onClick={() => p.toggle?.()}>
          {p.tool.hidden ? "Restore" : "Hide"}
        </button>
      </Show>
    </div>
  );
}

export function Inspector(p: {
  summary?: Summary;
  results: ToolRecord[];
  count: number;
  omitted: number;
  restore: () => void;
  toggle: (ref: string) => void;
  busy: boolean;
}) {
  const hidden = () => p.results.filter((t) => t.hidden).length;
  return (
    <div class="inspector">
      <p>
        {p.count} active {p.count === 1 ? "exchange" : "exchanges"} · {hidden()} hidden{" "}
        {hidden() === 1 ? "result" : "results"}
      </p>
      <Show when={p.omitted}>
        <small>{p.omitted} older exchanges outside the demo limit.</small>
      </Show>
      <Show when={p.summary}>
        {(s) => (
          <section>
            <div class="ctx-head">
              <strong>
                <Layers size={15} /> Conversation summary
              </strong>
              <button class="reset" disabled={p.busy} onClick={p.restore}>
                Undo summary
              </button>
            </div>
            <p class="summary-body">{s().text}</p>
            <Show when={s().info}>
              {(info) => (
                <small>
                  {info().model} · {info().tokens ?? "—"} tokens · {euro(info().price?.amount)}
                </small>
              )}
            </Show>
          </section>
        )}
      </Show>
      <section>
        <strong>Tool results</strong>
        <small>Hidden results stay in your chat. The model can retrieve them with the context tool.</small>
        <For
          each={p.results}
          fallback={
            <div class="trace-empty">Try asking for the current time or a list of sample orders.</div>
          }
        >
          {(t) => <Trace tool={t} toggle={p.busy ? undefined : () => p.toggle(t.ref)} />}
        </For>
      </section>
    </div>
  );
}
