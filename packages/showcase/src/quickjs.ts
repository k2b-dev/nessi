import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import type { JavascriptResult } from "../models";
import type { LocalFile, Output } from "./local-files";
import { api, runtime } from "./runtime";
import type { Read } from "./tables";

export type Execution = { result: JavascriptResult; files: LocalFile[]; outputs: Output[] };

export function evaluate(
  module: QuickJSWASMModule,
  code: string,
  files: LocalFile[] = [],
  read?: Read,
): Execution {
  const local = runtime(files, read);
  const vm = module.newContext();
  const fail = (error: string): Execution => ({ result: { ok: false, error }, files, outputs: [] });
  try {
    vm.runtime.setMemoryLimit(24 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    const deadline = performance.now() + (files.length ? 20000 : 1500);
    vm.runtime.setInterruptHandler(() => performance.now() >= deadline);
    let issue = "";
    const invoke = vm.newFunction("invoke", (...args) => {
      try {
        if (args.length !== 3 || args.some((a) => vm.typeof(a) !== "string"))
          throw Error("Use strings for filenames and text. Use JSON.stringify for data.");
        const [method, name, content] = args.map((a) => vm.getString(a));
        const value = local.call(method, name, content);
        return vm.newString(JSON.stringify({ value }));
      } catch (e) {
        issue = e instanceof Error ? e.message.slice(0, 200) : "Invalid operation.";
        return vm.newString(JSON.stringify({ error: issue }));
      }
    });
    vm.setProp(vm.global, "__invoke", invoke);
    invoke.dispose();
    const setup = vm.evalCode(api + "\n(value) => JSON.stringify(value ?? null)");
    try {
      if (setup.error) return fail("Sandbox initialization failed.");
      // Models use both scripts ending in an expression and function bodies
      // with a top-level return. Detect the latter without executing code twice.
      const options = { type: "global", strict: true } as const;
      const probe = vm.evalCode(code, "script.js", { ...options, compileOnly: true });
      const source = probe.error ? "(function() {\n" + code + "\n})()" : code;
      probe.dispose();
      const evaluated = vm.evalCode(source, "script.js", options);
      try {
        if (evaluated.error) return fail(issue || "JavaScript failed or exceeded its time or memory limit.");
        const result = vm.callFunction(setup.value, vm.undefined, evaluated.value);
        try {
          if (result.error) return fail(issue || "JavaScript failed or exceeded its time or memory limit.");
          const value = vm.typeof(result.value) === "string" ? vm.getString(result.value) : "";
          if (!value || value.length > 4000) return fail("Return a JSON value of up to 4,000 characters.");
          JSON.parse(value);
          const output = local.outputs.length > 0;
          return {
            result: { ok: true, value, ...(output && { output }) },
            files: [...local.files.values()],
            outputs: local.outputs,
          };
        } finally {
          result.dispose();
        }
      } finally {
        evaluated.dispose();
      }
    } finally {
      setup.dispose();
    }
  } finally {
    vm.dispose();
  }
}
