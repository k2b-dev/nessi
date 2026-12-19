import { javascriptResult, type JavascriptResult } from "../models";

export function sandbox(code: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<JavascriptResult>((resolve) => {
    const worker = new Worker(new URL("./js-sandbox.ts", import.meta.url), { type: "module" });
    const timer = setTimeout(() => fail("JavaScript timed out."), 4500);
    function finish(result: JavascriptResult) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      worker.terminate();
      resolve(result);
    }
    const fail = (error: string) => finish({ ok: false, error });
    const cancel = () => fail("Run cancelled.");
    signal.addEventListener("abort", cancel, { once: true });
    worker.onerror = () => fail("Sandbox unavailable. Reload the page and retry.");
    worker.onmessage = ({ data }) => {
      const result = javascriptResult.safeParse(data);
      if (result.success) finish(result.data);
      else fail("Invalid sandbox result.");
    };
    worker.postMessage(code);
  });
}
