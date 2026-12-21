import { expect, test } from "bun:test";
import release from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { strToU8, zipSync } from "fflate";
import { checkFiles, metadata, type LocalFile } from "../src/local-files";
import { evaluate } from "../src/quickjs";
import { inspect } from "../src/runtime";
import type { Read } from "../src/tables";

const module = await newQuickJSWASMModuleFromVariant(release);
function fixture(name: string, data: Uint8Array) {
  const file = new File([Uint8Array.from(data)], name);
  const read: Read = (_, start, end) => data.slice(start, end);
  const item = inspect(file, read);
  return { item, run: (code: string) => evaluate(module, code, [item], read) };
}

test("CSV uses the header and streams quoted fields over slice boundaries", () => {
  const large = "x".repeat(131050);
  const { item, run } = fixture(
    "data.csv",
    strToU8('\uFEFFgroup;amount;note\r\nA;1;"' + large + 'é\nsecond;line"\r\nB;2;"a ""quote"""\r\n'),
  );
  expect(metadata(item).columns).toEqual(["group", "amount", "note"]);
  expect(JSON.stringify(metadata(item))).not.toContain("second");
  expect(
    run(`
    let total = 0, notes = [];
    for (const row of files.open("data.csv").rows()) {
      total += Number(row.amount);
      notes.push(row.note.slice(-13));
    }
    return {total, notes}
  `).result,
  ).toEqual({ ok: true, value: JSON.stringify({ total: 3, notes: ["é\nsecond;line", 'a "quote"'] }) });
});

test("worksheets follow relationships, preserve sparse cells and read cached values only", () => {
  const data = zipSync(
    {
      "xl/workbook.xml": strToU8(
        '<workbook><sheets><sheet name="Q1" r:id="b"/><sheet name="Q2" r:id="a"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="a" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="b" Target="worksheets/sheet2.xml"/></Relationships>',
      ),
      "xl/sharedStrings.xml": strToU8("<sst><si><t>total</t></si></sst>"),
      "xl/worksheets/sheet2.xml": strToU8('<worksheet><row><c r="A1" t="s"><v>0</v></c></row></worksheet>'),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet><row><c r="A1" t="inlineStr"><is><t>country</t></is></c><c r="C1" t="s"><v>0</v></c></row><row><c r="C2"><f>1+2</f><v>3</v></c></row></worksheet>',
      ),
    },
    { mtime: new Date("2024-01-02T00:00:00Z") },
  );
  const { item, run } = fixture("sales.xlsx", data);
  expect(item.sheets).toEqual(["Q1", "Q2"]);
  expect(item.columns).toEqual(["total"]);
  expect(run('return [...files.open("sales.xlsx").rows({sheet:"Q2"})]').result).toEqual({
    ok: true,
    value: '[{"country":"","column_2":"","total":3}]',
  });
  expect(run('return [...files.open("sales.xlsx").rows({sheet:"wrong"})]').result.ok).toBe(false);
  expect(() => fixture("bad.xlsx", strToU8("invalid"))).toThrow();
});

test("generated files survive approvals, discard failures and never mutate uploads", async () => {
  const code = `
    files.create("out.txt", "secret");
    files.create("tmp", '{"n":42}', {temporary: true});
    plot.bar("A", {one: 1}); plot.line("B", {one: 1, two: 2});
    plot.pie("C", {a: 1}); diff("before","after");
    return files.list().length`;
  const first = evaluate(module, code);
  expect(first.result).toEqual({ ok: true, value: "2", output: true });
  expect(first.outputs.map((o) => o.kind)).toEqual(["file", "chart", "chart", "chart", "diff"]);
  const data = new Map<File, Uint8Array>();
  for (const item of first.files) data.set(item.file, await item.file.bytes());
  const run = (code: string) => evaluate(module, code, first.files, (file) => data.get(file)!);
  const next = run('const n = files.open("tmp").json().n; files.delete("tmp"); return n');
  expect(next.result).toMatchObject({ ok: true, value: "42" });
  expect(next.files.map((item) => item.file.name)).toEqual(["out.txt"]);
  expect(evaluate(module, 'files.open("tmp")', next.files).result.ok).toBe(false);
  expect(evaluate(module, "return files.list()").result).toEqual({ ok: true, value: "[]" });
  for (const code of [
    'files.delete("tmp"); throw Error()',
    'files.create("out.txt", "replace")',
    'files.create("../bad", "hello")',
    'files.create("large", "a".repeat(2100000))',
    'files.create("ok", "bye"); plot.pie("bad", {bad:-1})',
    'files.create("ok", "bye"); return "x".repeat(4001)',
  ]) {
    const failed = run(code);
    expect(failed.result.ok).toBe(false);
    expect(failed.outputs).toEqual([]);
    expect(failed.files).toEqual(first.files);
  }
  const upload: LocalFile = { ...first.files[0], kind: "upload" };
  expect(evaluate(module, 'files.delete("out.txt")', [upload]).result.ok).toBe(false);
  expect(() => checkFiles([upload, upload])).toThrow();
});

test("QuickJS sees just the documented capabilities", () => {
  const result = evaluate(
    module,
    "return [typeof __invoke, typeof fetch, typeof FileReaderSync, typeof self, typeof process]",
  );
  expect(result.result).toEqual({ ok: true, value: JSON.stringify(Array(5).fill("undefined")) });
});

test("script completion and explicit return execute the file operation exactly once", () => {
  for (const end of ["result;", "return result;"]) {
    const run = evaluate(module, `
      const result = [2,3].map(n => { return n * 2 });
      files.create("numbers.json", JSON.stringify(result));
      ${end}
    `);
    expect(run.result).toEqual({ ok: true, value: "[4,6]", output: true });
    expect(run.files).toHaveLength(1);
    expect(run.outputs).toHaveLength(1);
  }
  expect(evaluate(module, 'files.create("out","data"); throw SyntaxError("no retry")').files).toEqual([]);
});

test("ui.render emits inert source in output order without returning it to the model", () => {
  const source = {
    title: "Game",
    html: "<canvas></canvas>",
    css: "canvas {width:100%}",
    js: "document.querySelector('canvas').focus()",
  };
  const script = `
    files.create("stats.txt", "42");
    ui.render(${JSON.stringify(source)});
    diff("a", "b");
    return [typeof document, typeof window, typeof ui.render];`;
  const run = evaluate(module, script);
  expect(run.result).toEqual({ ok: true, output: true, value: '["undefined","undefined","function"]' });
  expect(run.outputs.map((item) => item.kind)).toEqual(["file", "preview", "diff"]);
  expect(run.outputs[1]).toEqual({ kind: "preview", source });
  expect(evaluate(module, 'ui.render({title:"Note",html:"Hello"})').outputs).toEqual([
    { kind: "preview", source: { title: "Note", html: "Hello", css: "", js: "" } },
  ]);
});

test("preview validation and script errors roll back the entire operation", () => {
  for (const code of [
    'ui.render({title:"",html:"Hi"})',
    'ui.render({title:"Bad",html:{}})',
    'ui.render({title:"Empty",html:" "})',
    'ui.render({title:"Large",html:"x".repeat(65536),js:"a"})',
    'ui.render({title:"Unknown",html:"Hi",allow:"camera"})',
    'ui.render({title:"Game",html:"Hi"}); throw Error()',
    'for(let i=0;i<13;i++) ui.render({title:"Game",html:"Hi"})',
  ]) {
    const run = evaluate(module, 'files.create("file", "text");' + code);
    expect(run.result.ok).toBe(false);
    expect(run.files).toEqual([]);
    expect(run.outputs).toEqual([]);
  }
});
