import { chartInput, diffInput } from "../models";
import { checkFiles, fileName, isWorkbook, metadata, previewSource, type LocalFile, type Output } from "./local-files";
import { csvRows, readSlice, readText, table, workbook, type Read } from "./tables";

export function inspect(file: File, read = readSlice): LocalFile {
  const item: LocalFile = { id: crypto.randomUUID(), file, kind: "upload" };
  checkFiles([item]);
  if (/\.(csv|tsv|xlsx)$/i.test(file.name)) {
    const book = isWorkbook(file.name) ? workbook(file, read) : undefined;
    item.sheets = book?.sheets;
    const rows = book ? book.rows() : csvRows(file, read);
    item.columns = table(rows).columns;
  }
  return item;
}

// A fresh transaction per approval. Only successful runs can replace the chat's files.
export function runtime(initial: LocalFile[], read: Read = readSlice) {
  checkFiles(initial);
  const files = new Map(initial.map((item) => [item.file.name, item]));
  const outputs: Output[] = [];
  const streams = new Map<string, Generator<Record<string, string | number | boolean>>>();
  let selected: { file: File; book: ReturnType<typeof workbook> } | undefined;
  let sequence = 0,
    changes = 0;
  function open(name: string) {
    const item = files.get(name);
    if (!item) throw Error("File not found. Check files.list().");
    return item;
  }
  function excel(file: File) {
    if (selected?.file !== file) selected = { file, book: workbook(file, read) };
    return selected.book;
  }
  function call(method: string, name: string, value: string) {
    switch (method) {
      case "list":
        return [...files.values()].map(metadata);
      case "open":
        return metadata(open(name));
      case "text":
        return readText(open(name).file, read);
      case "sheets": {
        const { file } = open(name);
        return isWorkbook(name) ? excel(file).sheets : [];
      }
      case "rows": {
        if (streams.size >= 3) throw Error("Too many simultaneous row iterators.");
        const { file } = open(name);
        const rows = isWorkbook(name) ? excel(file).rows(value || undefined) : csvRows(file, read);
        const id = String(++sequence);
        streams.set(id, table(rows).records());
        return id;
      }
      case "next": {
        const stream = streams.get(name);
        if (!stream) throw Error("No open row iterator.");
        const batch: string[] = [];
        let size = 0;
        while (batch.length < 512 && size < 65536) {
          const row = stream.next();
          if (row.done) break;
          const json = JSON.stringify(row.value);
          if (json.length > 1024 * 1024) throw Error("Row too large.");
          batch.push(json);
          size += json.length;
        }
        return batch;
      }
      case "close":
        streams.delete(name);
        return;
    }
    if (++changes > 40 || outputs.length >= 12) throw Error("Too many outputs.");
    switch (method) {
      case "create":
      case "temp": {
        if (name.length > 128 || fileName.safeParse(name).data !== name) throw Error("Invalid filename.");
        const file = new File([value], name, { type: "application/octet-stream" });
        if (file.size > 2 * 1024 * 1024) throw Error("Output exceeds 2 MiB.");
        const item: LocalFile = {
          file,
          kind: method === "temp" ? "temp" : "created",
          id: crypto.randomUUID(),
        };
        checkFiles([...files.values(), item]);
        files.set(name, item);
        if (method === "create") outputs.push({ kind: "file", name, id: item.id });
        return;
      }
      case "delete": {
        const item = open(name);
        if (item.kind === "upload") throw Error("Uploads are read-only.");
        files.delete(name);
        const index = outputs.findIndex((o) => o.kind === "file" && o.id === item.id);
        if (index >= 0) outputs.splice(index, 1);
        if (initial.some((f) => f.id === item.id)) outputs.push({ kind: "deleted", name });
        return true;
      }
      case "preview": {
        if (value.length > 131072) throw Error("Preview too large.");
        const parsed = previewSource.safeParse(JSON.parse(value));
        if (!parsed.success) throw Error("Use ui.render({title, html, css, js}) with strings up to 65,536 characters total.");
        outputs.push({ kind: "preview", source: parsed.data });
        return;
      }
      case "chart": {
        if (value.length > 20000) throw Error("Chart too large.");
        const chart = chartInput.safeParse(JSON.parse(value));
        if (!chart.success) throw Error("Invalid chart. Use up to 20 labeled, finite values.");
        outputs.push({ kind: "chart", chart: chart.data });
        return;
      }
      case "diff": {
        if (!diffInput.safeParse({ before: name, after: value }).success)
          throw Error("Diff exceeds 8000 characters per side.");
        outputs.push({ kind: "diff", before: name, after: value });
        return;
      }
      default:
        throw Error("Unknown operation.");
    }
  }
  return { call, outputs, files };
}

// This source executes inside QuickJS. The worker bridge accepts strings only.
// Guest objects, prototypes and callbacks never cross the boundary.
export const api = `
((invoke) => {
  delete globalThis.__invoke;
  const call = (op, name = "", value = "") => {
    const result = JSON.parse(invoke(op, name, value));
    if (result.error) throw Error(result.error);
    return result.value;
  };
  globalThis.files = {
    list: () => call("list"),
    open: name => ({
      ...call("open", name),
      text: () => call("text", name),
      json: () => JSON.parse(call("text", name)),
      sheets: () => call("sheets", name),
      *rows({sheet} = {}) {
        const id = call("rows", name, sheet);
        try {
          while (true) {
            const batch = call("next", id);
            if (!batch.length) break;
            for (const row of batch) yield JSON.parse(row);
          }
        } finally { call("close", id); }
      },
    }),
    create: (name, text, options) => call(options?.temporary ? "temp" : "create", name, text),
    delete: name => call("delete", name),
  };
  globalThis.ui = { render: source => call("preview", "", JSON.stringify(source)) };
  globalThis.plot = {};
  for (const type of ["bar", "line", "pie"]) {
    plot[type] = (title, data) => {
      const bars = Object.entries(data).map(([label, value]) => ({label, value}));
      call("chart", "", JSON.stringify({type, title, bars}));
    };
  }
  globalThis.diff = (before, after) => call("diff", before, after);
})(globalThis.__invoke);
`;
