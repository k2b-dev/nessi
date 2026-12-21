import { z } from "zod";
import { fileInput, type Chart } from "../models";

export type LocalFile = {
  id: string;
  file: File;
  kind: "upload" | "created" | "temp";
  columns?: string[];
  sheets?: string[];
};
export const previewSource = z.strictObject({
  title: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\u202a-\u202e\u2066-\u2069]+$/),
  html: z.string().max(65536),
  css: z.string().max(65536).default(""),
  js: z.string().max(65536).default(""),
}).refine(({ html, css, js }) => !!(html.trim() || js.trim()) && html.length + css.length + js.length <= 65536);
export type PreviewSource = z.infer<typeof previewSource>;
export const savedPreview = z.object({
  kind: z.literal("preview"),
  source: previewSource,
  tool: z.int().nonnegative(),
  position: z.int().nonnegative(),
});
export type SavedPreview = z.infer<typeof savedPreview>;
export type Output =
  | { kind: "preview"; source: PreviewSource }
  | { kind: "chart"; chart: Chart }
  | { kind: "diff"; before: string; after: string }
  | { kind: "file"; id: string; name: string }
  | { kind: "deleted"; name: string };

export const fileName = fileInput.shape.name;
export const localTypes = /\.(csv|tsv|xlsx|json|txt|md)$/i;
export const isWorkbook = (name: string) => /\.xlsx$/i.test(name);
export function metadata({ file, kind, columns, sheets }: LocalFile) {
  return { name: file.name, size: file.size, kind, columns, sheets };
}
// Bound the preview independently of row count and worksheet width.
export function manifest(files: LocalFile[]) {
  return files.map((item) => {
    const { columns, sheets, ...description } = metadata(item);
    const preview = { columns, sheets };
    return JSON.stringify(preview).length > Math.floor(4000 / files.length)
      ? { ...description, columnCount: columns?.length, sheetCount: sheets?.length }
      : { ...description, ...preview };
  });
}
export function checkFiles(files: LocalFile[]) {
  const names = new Set<string>();
  let total = 0,
    generated = 0,
    excel = 0;
  if (files.length > 12) throw Error("Remove a file first. Each chat can hold 12 local files.");
  for (const { file, kind } of files) {
    if (fileName.safeParse(file.name).data !== file.name) throw Error("Use a short filename without paths.");
    if (names.has(file.name)) throw Error("Filename already in use. Remove it first or choose a new name.");
    names.add(file.name);
    total += file.size;
    if (kind === "upload") {
      if (!file.size) throw Error("Choose a non-empty file.");
      if (isWorkbook(file.name)) excel += file.size;
    } else generated += file.size;
  }
  if (total > 128 * 1024 * 1024) throw Error("Local files exceed 128 MiB.");
  if (excel > 24 * 1024 * 1024) throw Error("XLSX files exceed 24 MiB.");
  if (generated > 8 * 1024 * 1024) throw Error("Generated files exceed 8 MiB.");
}
