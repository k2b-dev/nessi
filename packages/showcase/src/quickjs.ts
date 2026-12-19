import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import type { JavascriptResult } from "../models";

// Each invocation gets a fresh runtime with no host functions or module loader.
export function evaluate(module: QuickJSWASMModule, code: string): JavascriptResult {
  const vm = module.newContext();
  try {
    vm.runtime.setMemoryLimit(8 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    const deadline = performance.now() + 750;
    vm.runtime.setInterruptHandler(() => performance.now() >= deadline);
    const result = vm.evalCode('JSON.stringify((function() { "use strict";\n' + code + "\n})())");
    try {
      if (result.error)
        return { ok: false, error: "JavaScript failed or exceeded its time or memory limit." };
      const value = vm.typeof(result.value) === "string" ? vm.getString(result.value) : "";
      if (!value || value.length > 4000)
        return { ok: false, error: "Return a JSON value of up to 4,000 characters." };
      JSON.parse(value);
      return { ok: true, value };
    } finally {
      result.dispose();
    }
  } finally {
    vm.dispose();
  }
}
