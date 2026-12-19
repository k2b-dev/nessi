import release from "@jitl/quickjs-wasmfile-release-sync";
import wasmLocation from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

import { evaluate } from "./quickjs";

self.onmessage = async ({ data: code }: MessageEvent<string>) => {
  try {
    const module = await newQuickJSWASMModuleFromVariant(newVariant(release, { wasmLocation }));
    self.postMessage(evaluate(module, code));
  } catch {
    self.postMessage({ ok: false, error: "Could not run the sandbox. Retry with simpler code." });
  }
};
