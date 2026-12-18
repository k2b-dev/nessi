import { untilAborted } from "./abort";
import { maxDocument, type Run } from "../models";

type ImagePart = NonNullable<Run["images"]>[number];
export type Attachment = { name: string; body: string | ImagePart };
export const imageTypes = "image/png,image/jpeg,image/webp";
export const documentTypes = ".pdf,.md,.txt,.csv,.json";

async function pdfText(file: File, signal: AbortSignal) {
  const [pdf, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  const data = await file.arrayBuffer();
  signal.throwIfAborted();
  const job = pdf.getDocument({ data, useWasm: false });
  try {
    const doc = await untilAborted(job.promise, signal);
    let text = "";
    for (let i = 1; i <= doc.numPages && text.length <= maxDocument; i++) {
      const page = await untilAborted(doc.getPage(i), signal);
      const content = await untilAborted(page.getTextContent(), signal);
      text += content.items.map((item) => ("str" in item ? item.str : "")).join(" ") + "\n";
      page.cleanup();
    }
    return text.trim();
  } finally {
    await job.destroy();
  }
}

async function photo(file: File): Promise<ImagePart> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error();
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return {
      type: "file",
      mediaType: "image/jpeg",
      data: canvas.toDataURL("image/jpeg", 0.82).split(",")[1],
    };
  } finally {
    bitmap.close();
  }
}
export async function readFiles(
  files: File[],
  imageRestriction?: string,
  signal = new AbortController().signal,
) {
  const result: Attachment[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    if (!file.size || file.size > 8 * 1024 * 1024) throw Error("Choose non-empty files up to 8 MB each.");
    const image =
      imageTypes.split(",").includes(file.type) || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name));
    if (image && imageRestriction) throw Error(imageRestriction);
    if (!image && !/\.(txt|md|json|csv|pdf)$/i.test(file.name))
      throw Error("Choose a PNG, JPEG, WebP, PDF, TXT, MD, JSON or CSV file.");
    let body: Attachment["body"];
    try {
      body = await untilAborted<Attachment["body"]>(
        image ? photo(file) : /\.pdf$/i.test(file.name) ? pdfText(file, signal) : file.text(),
        signal,
      );
    } catch {
      throw Error("Unable to read " + file.name + ". Choose a different file.");
    }
    if (typeof body === "string" && !body.trim())
      throw Error("No readable text in " + file.name + ". Scanned PDFs need text recognition.");
    result.push({ name: file.name, body });
  }
  return result;
}
export function attachmentInput(files: Attachment[]) {
  const document = files
    .flatMap((f) => (typeof f.body === "string" ? [f.name + "\n" + f.body] : []))
    .join("\n\n");
  const images = files.flatMap((f) => (typeof f.body === "string" ? [] : [f.body]));
  if (document.length > maxDocument)
    throw Error("Choose shorter documents (8,000 characters total including filenames).");
  if (images.reduce((n, f) => n + f.data.length, 0) > 700000) throw Error("Choose fewer or smaller images.");
  return { document: document || undefined, images: images.length ? images : undefined };
}
