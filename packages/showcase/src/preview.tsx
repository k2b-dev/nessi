import { CodeXml, Eye, Maximize2, Minimize2, Play, RotateCcw, Square } from "lucide-solid";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { IconButton, Source } from "./controls";
import type { PreviewSource } from "./local-files";

function Frame(p: { source: PreviewSource; escape: () => void; failed: () => void }) {
  let frame!: HTMLIFrameElement;
  const [loading, setLoading] = createSignal(true);
  onMount(() => {
    let port: MessagePort | undefined;
    const timeout = setTimeout(p.failed, 10000);
    function connect(event: MessageEvent) {
      if (
        event.source !== frame.contentWindow ||
        event.origin !== "null" ||
        event.data !== "nessi-preview" ||
        !event.ports[0]
      ) return;
      window.removeEventListener("message", connect);
      port = event.ports[0];
      port.onmessage = ({ data }) => {
        if (typeof data === "number" && Number.isFinite(data) && loading()) {
          frame.style.setProperty("--content-height", Math.max(0, Math.min(680, data)) + "px");
          clearTimeout(timeout);
          setLoading(false);
        } else if (data === "error") p.failed();
        else if (data === "escape") p.escape();
      };
      // Solid store objects are proxies. Send only these three strings, once.
      const { html, css, js } = p.source;
      port.postMessage({ html, css, js });
    }
    window.addEventListener("message", connect);
    frame.src = "/preview.html";
    onCleanup(() => {
      window.removeEventListener("message", connect);
      clearTimeout(timeout);
      port?.close();
    });
  });
  return (
    <>
      <Show when={loading()}><small role="status">Starting preview…</small></Show>
      <iframe ref={frame} title={p.source.title} sandbox="allow-scripts" referrerpolicy="no-referrer"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'" />
    </>
  );
}

export function Preview(p: { source: PreviewSource; live: boolean }) {
  // Read once. Reopening a saved turn must never execute its contents automatically.
  const [run, setRun] = createSignal(p.live ? 1 : 0);
  const [failed, setFailed] = createSignal(false);
  const [code, setCode] = createSignal(false);
  const [large, setLarge] = createSignal(false);
  const start = () => {
    setFailed(false);
    setCode(false);
    setRun((n) => n + 1);
  };
  const collapse = () => setLarge(false);
  function source() {
    const { html, css, js } = p.source;
    return [html, css && "<style>\n" + css + "\n</style>", js && "<script>\n" + js + "\n</script>"]
      .filter(Boolean).join("\n\n");
  }
  return (
    <section class="artifact preview" classList={{ enlarged: large() }} aria-label={p.source.title}
      onKeyDown={(e) => { if (e.key === "Escape") collapse(); }}>
      <div class="preview-bar">
        <bdi title={p.source.title}>{p.source.title}</bdi>
        <IconButton title={code() ? "Preview" : "Code"} click={() => setCode(!code())}>
          {code() ? <Eye /> : <CodeXml />}
        </IconButton>
        <Show when={run()}>
          <IconButton title="Restart preview" click={start}><RotateCcw /></IconButton>
          <IconButton title="Stop preview" click={() => setRun(0)}><Square /></IconButton>
        </Show>
        <IconButton title={large() ? "Shrink preview" : "Expand preview"} click={() => setLarge(!large())}>
          {large() ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
      </div>
      <Show when={code()}>
        <div class="preview-source" dir="ltr" tabindex="0">
          <Source text={source()} lang="html" />
        </div>
      </Show>
      <div class="preview-stage" hidden={code()}>
        <Show when={run()} keyed fallback={
          <>
            <Show when={failed()}><small role="alert">Preview failed. Check the code or try again.</small></Show>
            <button class="primary" onClick={start}><Play /> Start preview</button>
          </>
        }>
          {(_attempt) => <Frame source={p.source} escape={collapse} failed={() => { setFailed(true); setRun(0); }} />}
        </Show>
      </div>
    </section>
  );
}
