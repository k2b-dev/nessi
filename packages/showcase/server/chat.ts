import {
  limitsFor,
  runTimeout,
  summaryLimit,
  inputTokens,
  type Catalog,
  type Model,
  type Run,
  conversational,
  demoHistory,
  protocol,
  requestSchema,
  maxSeconds,
  sampleRate,
  type Chunk,
  type QuotaReason,
  type Access,
} from "../models";
import { askBrowser } from "./actions";
import { loadedTools, toolTokens } from "../agent";
import { chatProvider, execute } from "../execute";
import { reservation, type createLimits } from "./limits";

export async function chat(
  req: Request,
  address: string,
  limits: ReturnType<typeof createLimits>,
  gateway: { access: Access; decisionAccess?: Access; catalog: Catalog },
  makeProvider = chatProvider,
) {
  const origin = req.headers.get("origin");
  const content = req.headers.get("content-type")?.split(";")[0];
  const audio = content === "application/octet-stream";
  if (
    req.method !== "POST" ||
    (origin &&
      !["https://" + req.headers.get("host"), "http://" + req.headers.get("host")].includes(origin)) ||
    (!audio && content !== "application/json")
  )
    return new Response(null, { status: 403 });
  const pcm = audio ? await req.arrayBuffer() : undefined;
  const bodyInput = audio
    ? {
        model: req.headers.get("x-model"),
        language: req.headers.get("x-language") ?? undefined,
        prompt: "audio",
        kind: "file",
        history: [],
      }
    : await req.json().catch(() => null);
  const parsed = requestSchema.safeParse(bodyInput);
  if (!parsed.success) return Response.json({ reason: "input" }, { status: 400 });
  const input = parsed.data;
  if (conversational(input.kind)) {
    const history = demoHistory(input.history, input.prompt);
    if (input.compact && history.length !== input.history.length)
      return Response.json({ reason: "input" }, { status: 400 });
    input.history = history;
  }
  const group = protocol(input.kind);
  const { catalog } = gateway;
  const access = group === "decision" && gateway.decisionAccess ? gateway.decisionAccess : gateway.access;
  const model = catalog[group].find((item) => item.id === input.model);
  if (model && group === "chat" && !Object.hasOwn(bodyInput, "maxTokens"))
    input.maxTokens = input.compact ? summaryLimit(model) : limitsFor(model).output;
  if (!model || !allowed(model, input, pcm)) return Response.json({ reason: "input" }, { status: 400 });
  const summary = input.context?.model ? catalog.chat.find((m) => m.id === input.context?.model) : model;
  if (!summary) return Response.json({ reason: "input" }, { status: 400 });
  const reserve = reservation(model, group, input.maxTokens);
  const summaryReserve =
    input.compact || input.context?.automatic || input.context?.agent
      ? reservation(summary, "chat", summaryLimit(summary))
      : 0;
  const slot = limits.take(address, undefined, Math.max(reserve, summaryReserve));
  if ("reason" in slot)
    return Response.json(
      { reason: slot.reason },
      { status: 429, headers: { "Retry-After": String(slot.retry) } },
    );
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal, AbortSignal.timeout(runTimeout(input))]);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(stream) {
      function send(chunk: Chunk) {
        if (!controller.signal.aborted && !req.signal.aborted)
          stream.enqueue(encoder.encode(JSON.stringify(chunk) + "\n"));
      }
      let limited: QuotaReason | undefined;
      let toolsLimited = false;
      try {
        const upstream =
          group === "chat" ? makeProvider(access, input.model, model.reasoningEffort) : undefined;
        const provider = upstream && {
          ...upstream,
          stream(request: Parameters<typeof upstream.stream>[0]) {
            // Check after reservation so a summary or concurrent run counts too.
            if (slot.remainingFollowups() || !request.tools?.length) return upstream.stream(request);
            toolsLimited = true;
            return upstream.stream({
              ...request,
              tools: undefined,
              systemPrompt:
                request.systemPrompt +
                "\nThis is the last available demo call. No tools are available. Answer using existing results. If a tool was needed, explain the limit. Do not suggest running code elsewhere.",
            });
          },
        };
        const metered = {
          ...access,
          javascript: (code: string) => askBrowser(address, signal, send, code),
          rates: model.rates,
          modelInfo: model,
          summary:
            summary !== model
              ? { model: summary, provider: makeProvider(access, summary.id, summary.reasoningEffort) }
              : undefined,
          onCharge: slot.settle,
          remainingFollowups: slot.remainingFollowups,
          beforeNext() {
            const rejection = slot.charge();
            if (rejection) {
              limited = rejection.reason;
              throw Error("Limit reached");
            }
          },
        };
        for await (const chunk of execute(input, metered, signal, pcm, provider)) {
          if (limited) break;
          if (toolsLimited && chunk.type === "error" && chunk.reason === "empty") chunk.reason = slot.limitReason();
          if (toolsLimited && chunk.type === "done") chunk.toolsLimited = true;
          send(chunk);
        }
        if (limited) send({ type: "error", reason: limited });
      } catch {
        send({ type: "error", reason: limited ?? (signal.aborted ? "timeout" : "provider") });
      } finally {
        slot.release();
        if (!controller.signal.aborted) stream.close();
      }
    },
    cancel() {
      controller.abort();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

function allowed(model: Model, input: Run, pcm?: ArrayBuffer) {
  const group = protocol(input.kind);
  if (group === "audio")
    return (
      pcm && pcm.byteLength > 0 && pcm.byteLength % 2 === 0 && pcm.byteLength <= sampleRate * maxSeconds * 2
    );
  if (pcm || (input.images?.length && group !== "chat")) return false;
  const limits = limitsFor(model);
  if (group !== "chat") return inputTokens(input) <= limits.window;
  return (
    (!input.images?.length || limits.vision) &&
    (input.kind !== "agent" || limits.tools) &&
    (input.kind !== "structured" || limits.json) &&
    input.maxTokens <= limits.output &&
    (input.compact ||
      inputTokens(input) + input.maxTokens + (input.kind === "agent" ? toolTokens(loadedTools(input.context, input.history)) : 0) <=
        limits.window)
  );
}
