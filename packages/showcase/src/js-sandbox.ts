import release from "@jitl/quickjs-wasmfile-release-sync";
import wasmLocation from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { evaluate } from "./quickjs";
import { inspect } from "./runtime";
import type { LocalFile } from "./local-files";

type Task = { file: File } | { code: string; files: LocalFile[] };
self.onmessage = async ({ data }: MessageEvent<Task>) => {
  try {
    if ("file" in data) {
      self.postMessage({ value: inspect(data.file) });
      return;
    }
    const module = await newQuickJSWASMModuleFromVariant(newVariant(release, { wasmLocation }));
    self.postMessage({ value: evaluate(module, data.code, data.files) });
  } catch (e) {
    self.postMessage({
      error:
        "file" in data && e instanceof Error
          ? "Could not read the file. " + e.message.slice(0, 160)
          : "Sandbox unavailable. Check your files and retry.",
    });
  }
};
