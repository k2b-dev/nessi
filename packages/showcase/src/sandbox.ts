import type { LocalFile } from "./local-files";
import type { Execution } from "./quickjs";

export function sandbox(task: { file: File }, signal: AbortSignal): Promise<LocalFile>;
export function sandbox(task: { code: string; files: LocalFile[] }, signal: AbortSignal): Promise<Execution>;
export function sandbox(task: { file: File } | { code: string; files: LocalFile[] }, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./js-sandbox.ts", import.meta.url), { type: "module" });
  const timeout = "file" in task || task.files.length ? 24000 : 4500;
  const controller = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  return new Promise<LocalFile | Execution>((resolve, reject) => {
    controller.onabort = () => reject(Error("Local processing timed out. Try a smaller file."));
    worker.onerror = () => reject(Error("Sandbox unavailable. Reload the page and retry."));
    worker.onmessage = ({ data }) => (data.error ? reject(Error(data.error)) : resolve(data.value));
    worker.postMessage(task);
  }).finally(() => {
    controller.onabort = null;
    worker.terminate();
  });
}
