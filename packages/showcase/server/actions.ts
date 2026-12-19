import { z } from "zod";
import { approvalMs, javascriptResult, type Chunk, type JavascriptResult } from "../models";

const reply = z.strictObject({ id: z.uuid(), result: javascriptResult });
const pending = new Map<string, { address: string; finish: (value: JavascriptResult) => void }>();

// A fresh capability belongs to one open stream. Never use a model-supplied call ID here.
export function askBrowser(address: string, signal: AbortSignal, send: (event: Chunk) => void, code: string) {
  signal.throwIfAborted();
  // Keep half the demo slots available for requests that need no human input.
  if (pending.size >= 3 || [...pending.values()].some((action) => action.address === address))
    return Promise.resolve<JavascriptResult>({
      ok: false,
      error: "Another approval is pending or the demo is busy. Do not retry in this run.",
    });
  const id = crypto.randomUUID();
  return new Promise<JavascriptResult>((resolve, reject) => {
    const timer = setTimeout(() => finish({ ok: false, error: "Approval expired." }), approvalMs + 6000);
    function dispose() {
      pending.delete(id);
      signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
    }
    function cancel() {
      dispose();
      reject(signal.reason);
    }
    function finish(value: JavascriptResult) {
      dispose();
      resolve(value);
    }
    signal.addEventListener("abort", cancel, { once: true });
    pending.set(id, { address, finish });
    try {
      send({ type: "javascript", id, code });
    } catch (error) {
      dispose();
      reject(error);
    }
  });
}

export async function answerBrowser(req: Request, address: string) {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (
    req.method !== "POST" ||
    !origin ||
    !["https://" + host, "http://" + host].includes(origin) ||
    req.headers.get("content-type") !== "application/json"
  )
    return new Response(null, { status: 403 });
  const body = reply.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response(null, { status: 400 });
  const action = pending.get(body.data.id);
  if (!action || action.address !== address) return new Response(null, { status: 404 });
  action.finish(body.data.result);
  return new Response(null, { status: 204 });
}
