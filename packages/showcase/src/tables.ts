import { Unzip, UnzipInflate } from "fflate";
import Papa from "papaparse";
import { SaxesParser } from "saxes";

// Only used in a dedicated worker. Read slices synchronously so a guest can
// stop iterating at any row without waiting for the rest of a CSV.
declare class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer;
}
const MiB = 1024 * 1024;
type Cell = string | number | boolean;
type Row = Cell[];
export type Read = (file: File, start?: number, end?: number) => Uint8Array;
export const readSlice: Read = (file, start, end) =>
  new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(start, end)));

export function readText(file: File, read: Read) {
  if (file.size > 2 * MiB) throw Error("Use rows() for files over 2 MiB.");
  return new TextDecoder("utf-8", { fatal: true }).decode(read(file));
}

export function* csvRows(file: File, read: Read): Generator<Row> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let rest = "";
  let parser: Papa.Parser | undefined;
  const step = 128 * 1024;
  for (let offset = 0; offset < file.size; offset += step) {
    const more = offset + step < file.size;
    const input = rest + decoder.decode(read(file, offset, offset + step), { stream: more });
    if (!parser) {
      const { delimiter, linebreak } = Papa.parse(input, {
        preview: 8,
        delimitersToGuess: [",", ";", "\t", "|"],
      }).meta;
      parser = new Papa.Parser({
        delimiter,
        newline: linebreak === "\r" || linebreak === "\r\n" ? linebreak : "\n",
      });
    }
    const result: Papa.ParseResult<string[]> = parser.parse(input, 0, more);
    if (result.errors.length) throw Error("Invalid CSV quoting.");
    rest = input.slice(result.meta.cursor);
    if (rest.length > 512 * 1024) throw Error("CSV row too large.");
    for (const row of result.data) if (row.length !== 1 || row[0] !== "") yield row;
  }
}

// Only decompress workbook parts we consume. Count actual inflated bytes,
// including when the ZIP header omits or understates the uncompressed size.
export function workbook(file: File, read: Read) {
  const parts = new Map<string, Uint8Array[]>();
  let total = 0,
    entries = 0,
    pending = 0;
  const zip = new Unzip((part) => {
    if (++entries > 1000) throw Error("Too many ZIP entries.");
    if (
      !/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(
        part.name,
      )
    )
      return;
    if (parts.has(part.name)) throw Error("Duplicate workbook part.");
    const chunks: Uint8Array[] = [];
    parts.set(part.name, chunks);
    pending++;
    part.ondata = (error, data, final) => {
      if (error) throw error;
      total += data.length;
      if (total > 96 * MiB) throw Error("Excel data exceeds 96 MiB unpacked.");
      if (data.length) chunks.push(data);
      if (final) pending--;
    };
    part.start();
  });
  zip.register(UnzipInflate);
  const step = 8192;
  for (let offset = 0; offset < file.size; offset += step)
    zip.push(read(file, offset, offset + step), offset + step >= file.size);
  if (pending) throw Error("Incomplete XLSX file.");

  function* parse(path: string, parser: SaxesParser) {
    const chunks = parts.get(path);
    if (!chunks) throw Error("Missing XLSX data.");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    parser.on("doctype", () => {
      throw Error("Unsupported XLSX document type.");
    });
    for (const data of chunks) {
      for (let i = 0; i < data.length; i += 32768) {
        parser.write(decoder.decode(data.subarray(i, i + 32768), { stream: true }));
        yield;
      }
    }
    parser.write(decoder.decode()).close();
  }
  const targets = new Map<string, string>();
  const rels = new SaxesParser();
  rels.on("opentag", ({ name, attributes: a }) => {
    if (name === "Relationship" && a.Target && targets.size < 1000)
      targets.set(a.Id, a.Target.startsWith("/") ? a.Target.slice(1) : "xl/" + a.Target);
  });
  for (const _ of parse("xl/_rels/workbook.xml.rels", rels)) {
    /* collect relationships */
  }
  const sheets = new Map<string, string>();
  const book = new SaxesParser();
  book.on("opentag", ({ name, attributes: a }) => {
    if (name !== "sheet") return;
    const path = targets.get(a["r:id"]);
    if (!path?.startsWith("xl/worksheets/")) return;
    if (sheets.size >= 100 || a.name.length > 128) throw Error("Too many worksheets or long names.");
    sheets.set(a.name, path);
  });
  for (const _ of parse("xl/workbook.xml", book)) {
    /* collect worksheet names */
  }
  if (!sheets.size) throw Error("No readable worksheets.");
  const strings: string[] = [];
  if (parts.has("xl/sharedStrings.xml")) {
    let value = "",
      capture = false;
    const shared = new SaxesParser();
    shared.on("opentag", ({ name }) => {
      if (name === "si") value = "";
      capture = name === "t";
    });
    shared.on("text", (text) => {
      if (capture) value += text;
    });
    shared.on("closetag", ({ name }) => {
      capture = false;
      if (name === "si") {
        if (strings.length >= 1_000_000) throw Error("Too many shared strings.");
        strings.push(value);
      }
    });
    for (const _ of parse("xl/sharedStrings.xml", shared)) {
      /* collect text, including rich runs */
    }
  }
  function* rows(sheet = [...sheets.keys()][0]) {
    const path = sheets.get(sheet);
    if (!path) throw Error("Unknown sheet. Check sheets().");
    const parser = new SaxesParser();
    let row: Row = [],
      column = 0,
      type = "",
      value = "",
      capture = false;
    let ready: Row[] = [];
    parser.on("opentag", ({ name, attributes: a }) => {
      if (name === "row") row = [];
      if (name === "c") {
        const letters = a.r?.match(/^[A-Z]+/)?.[0];
        column = letters ? [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : row.length;
        if (column >= 1024) throw Error("Too many columns.");
        type = a.t;
        value = "";
      }
      capture = name === "v" || (name === "t" && type === "inlineStr");
    });
    parser.on("text", (text) => {
      if (capture) value += text;
    });
    parser.on("closetag", ({ name }) => {
      capture = false;
      if (name === "c") {
        if (type === "s" && strings[Number(value)] === undefined) throw Error("Invalid string index.");
        row[column] =
          type === "s"
            ? strings[Number(value)]
            : type === "b"
              ? value === "1"
              : (!type || type === "n") && value && Number.isFinite(Number(value))
                ? Number(value)
                : value;
      }
      if (name === "row" && row.length) ready.push(row);
    });
    for (const _ of parse(path, parser)) {
      yield* ready;
      ready = [];
    }
    yield* ready;
  }
  return { sheets: [...sheets.keys()], rows };
}

export function table(rows: Generator<Row>) {
  const head = rows.next().value;
  if (!head?.length || head.length > 1024 || JSON.stringify(head).length > 16384)
    throw Error("Missing or oversized header.");
  const seen = new Set<string>();
  const columns = Array.from(head, (value, i) => {
    const key = String(value ?? "").trim() || "column_" + (i + 1);
    if (key.length > 512) throw Error("Column name too long.");
    let unique = key;
    for (let n = 2; seen.has(unique); n++) unique = key + "_" + n;
    seen.add(unique);
    return unique;
  });
  function* records() {
    for (const row of rows) {
      if (row.length > columns.length) throw Error("More values than column headers.");
      const record: Record<string, Cell> = Object.create(null);
      let size = 0;
      for (let i = 0; i < columns.length; i++) {
        const value = row[i] ?? "";
        if (typeof value === "string") size += value.length;
        if (size > MiB) throw Error("Row too large.");
        record[columns[i]] = value;
      }
      yield record;
    }
  }
  return { columns, records };
}
