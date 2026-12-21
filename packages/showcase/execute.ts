import { meter, validUsage } from "./pricing";
import { toolDiscovery } from "@k2b/nessi/tools";
import { toolCatalog, restoreStore, toolOutput } from "./agent";
import { compact, nessi } from "@k2b/nessi";
import {
  openAICompatible,
  openAICompatibleTranscription,
  systemOneDecision,
  type Provider,
  type ReasoningEffort,
  type Message,
  type ContentPart,
  type Usage,
  type DecisionQuestion,
} from "@k2b/nessi/ai";
import { z } from "zod";
import {
  conversational,
  javascriptInput,
  javascriptResult,
  summaryLimit,
  maxSummaryChars,
  maxAgentTurns,
  toolRecord,
  limitsFor,
  type Stats,
  systemFor,
  protocol,
  sampleRate,
  values,
  type Run,
  type Access,
  type Activity,
  type Chunk,
} from "./models";

export function chatProvider(access: Access, model: string, reasoningEffort?: ReasoningEffort): Provider {
  return openAICompatible({
    ...access,
    name: "gateway",
    model,
    reasoningEffort,
    compat: { maxTokensField: "max_tokens", structuredOutput: "response_format" },
    timeouts: { firstByteMs: 20000, idleMs: 15000 },
  });
}

function previousMessages(run: Run): Message[] {
  const messages: Message[] = [];
  if (conversational(run.kind)) {
    if (run.summary)
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: "Earlier conversation summary:\n" + run.summary }],
      });
    for (const pair of run.history)
      messages.push(
        { role: "user", content: [pair.question] },
        { role: "assistant", content: [{ type: "text", text: pair.answer }] },
      );
  }
  return messages;
}

function questionFor(run: Run): DecisionQuestion {
  const instructions = run.instruction;
  if (run.kind === "noul") return { type: "noul", instructions };
  const levels = values(run.criteria);
  if (run.kind === "score") return { type: "score", instructions, criteria: levels };
  return { type: "choice", instructions, criteria: Object.fromEntries(levels.map((v) => [v, null])) };
}

// The public server accepts only bounded mono PCM. Construct its WAV container here.
export function wav(data: ArrayBuffer) {
  const view = new DataView(new ArrayBuffer(44));
  function str(offset: number, s: string) {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  }
  str(0, "RIFF");
  view.setUint32(4, data.byteLength + 36, true);
  str(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, data.byteLength, true);
  return new Blob([view, data], { type: "audio/wav" });
}

export async function* execute(
  run: Run,
  access: Access,
  signal: AbortSignal,
  pcm?: ArrayBuffer,
  provider?: Provider,
): AsyncGenerator<Chunk> {
  const billing = meter(access);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const { kind, model, maxTokens: maxOutputTokens } = run;
  const prompt = run.document ? run.prompt + "\n\n" + run.document : run.prompt;
  const systemPrompt = systemFor(run);
  const input: ContentPart[] = [prompt, ...(run.images ?? [])];
  let firstMs: number | undefined, usage: Usage | undefined, seconds: number | undefined;
  let compactionStats: Stats["compaction"];
  let visible = false,
    hasArtifact = false,
    truncated = false;
  function text(value: string): Chunk {
    if (value.trim()) {
      visible = true;
      // Validated JSON arrives all at once, so it has no first streaming delta.
      if (kind !== "structured") firstMs ??= elapsed();
    }
    return { type: "text", text: value };
  }
  signal.throwIfAborted();
  if (kind === "file" || kind === "live") {
    if (!pcm) throw Error("Missing audio");
    seconds = pcm.byteLength / (sampleRate * 2);
    const result = await openAICompatibleTranscription(model, { ...access, ...billing.options(true) }).transcribe({
      audioSeconds: seconds,
      file: wav(pcm),
      filename: "audio.wav",
      language: run.language,
      signal,
    });
    seconds = result.usage?.audioSeconds ?? seconds;
    usage = result.usage;
    yield text(result.text.trim());
  } else if (protocol(kind) === "decision") {
    const result = await systemOneDecision(model, { ...access, ...billing.options() }).decide({
      state: prompt,
      questions: { result: questionFor(run) },
      signal,
    });
    usage = validUsage(result.usage);
    const answer = result.answers.result;
    const levels = values(run.criteria);
    const scores =
      answer.type === "noul"
        ? [
            { name: "Yes", probability: answer.probability },
            { name: "No", probability: 1 - answer.probability },
          ]
        : answer.type === "choice"
          ? levels.map((name) => ({ name, probability: answer.probabilities[name] }))
          : answer.probabilities.map((probability, i) => ({ name: levels[i], probability }));
    visible = true;
    yield { type: "decision", scores };
  } else {
    provider = billing.wrap(provider ?? chatProvider(access, model));
    const options = { provider, input, systemPrompt, maxOutputTokens, signal };
    if (kind === "structured") {
      const result = await nessi.structured({
        ...options,
        output: z.object({ title: z.string(), summary: z.string() }),
      });
      usage = result.aggregate.usage;
      yield text(JSON.stringify(result.output, null, 2));
    } else {
      const agent = kind === "agent" || !!run.compact || (kind === "chat" && !!run.context);
      const store = await restoreStore(run);
      const cfg = run.context;
      const modelInfo = access.modelInfo;
      const summary = access.summary;
      const summaryModel = summary?.model ?? modelInfo;
      const summaryProvider = summary ? billing.wrap(summary.provider, summary.model) : provider;
      const compaction = () => {
        // The first call already counts against the minute limit. A summary still needs a follow-up answer.
        const available = (access.remainingFollowups?.() ?? Infinity) + (billing.calls() === 0 ? 1 : 0);
        if (!run.compact && available < 2) throw Error("Last call this minute needed for the answer");
        return {
          provider: summaryModel
            ? { ...summaryProvider, contextWindow: limitsFor(summaryModel).window }
            : summaryProvider,
          prompt: cfg?.prompt ?? (run.compact ? run.systemPrompt : undefined),
          maxOutputTokens: summaryLimit(summaryModel),
          maxChars: maxSummaryChars,
        };
      };
      const main = modelInfo ? { ...provider, contextWindow: limitsFor(modelInfo).window } : provider;
      const catalog = kind === "agent" ? toolCatalog(cfg, access.javascript) : [];
      const tools = kind === "agent" && cfg?.discovery ? toolDiscovery(catalog) : catalog;
      let turns = 0;
      const context = {
        compaction,
        keepRecentRatio: cfg?.keepRecentRatio,
        maxToolResultChars: cfg?.context ? 2400 : undefined,
      };
      const stream = run.compact
        ? compact({ store, provider: main, context, signal })
        : agent
          ? nessi({
              ...options,
              provider: main,
              store,
              // Leave the last step for a final answer, including on direct connections.
              tools: () => turns < maxAgentTurns - 1 ? tools : [],
              maxTurns: maxAgentTurns,
              toolArgsPreview: true,
              context: {
                ...context,
                meter: cfg?.meter,
                compaction: cfg?.automatic || (cfg?.agent && cfg.context) ? compaction : false,
                compactionThreshold: cfg?.automatic ? cfg.threshold : false,
              },
            })
          : provider.stream({
              systemPrompt,
              messages: [...previousMessages(run), { role: "user", content: input }],
              maxOutputTokens,
              signal,
            });
      const args = new Map<string, string>();
      let previousCalls = 0;

      let separateTurn = false;
      let activity: Activity | undefined;
      const blocks = new Set<string>();
      for await (const event of stream) {
        signal.throwIfAborted();
        if (
          event.type === "issue" &&
          (!agent ||
            event.issue.kind === "timeout" ||
            (event.issue.kind === "provider_error" && !event.issue.contextOverflow))
        ) {
          yield { type: "error", reason: event.issue.kind === "timeout" ? "timeout" : "provider" };
          return;
        }
        // Forward transitions only. Reasoning and provisional tool arguments stay private.
        if (event.type === "tool_args_delta" || (event.type === "block_start" && event.kind !== "text")) {
          const next = event.type === "block_start" && event.kind === "thinking"
            ? "thinking"
            : event.name === "run_javascript" ? "javascript" : "tool";
          if (activity !== next) {
            activity = next;
            yield { type: "activity", activity };
          }
        }
        if (event.type === "block_start" && event.kind === "text") blocks.add(event.blockId);
        if (event.type === "turn_start") {
          activity = undefined;
          turns++;
          separateTurn = visible;
          truncated = false;
        }
        if (event.type === "block_delta" && blocks.has(event.blockId) && event.delta) {
          if (event.delta.trim()) activity = undefined;
          yield text(separateTurn ? "\n\n" + event.delta : event.delta);
          separateTurn = false;
        }
        if (event.type === "block_end") blocks.delete(event.blockId);
        if (event.type === "tool_action_request") {
          const tool = catalog.find((t) => t.def.name === event.name);
          if (tool?.kind !== "client" || event.name !== "run_javascript" || !("push" in stream))
            throw Error("Unexpected client action");
          const result = await tool.execute(javascriptInput.parse(event.args));
          signal.throwIfAborted();
          stream.push({ type: "tool_result", callId: event.callId, result });
        }
        if (event.type === "tool_execution_start") args.set(event.callId, JSON.stringify(event.args));
        if (event.type === "tool_execution_end") {
          const ref = store
            .history()
            .findLast((e) => e.message.role === "tool_result" && e.message.callId === event.callId)?.ref;
          const record = toolRecord.safeParse({
            name: event.name,
            ref,
            args: args.get(event.callId),
            result: event.name === "run_javascript" ? JSON.stringify(event.result) : toolOutput(event.result),
            hidden: false,
            error:
              !!event.isError ||
              (event.name === "run_javascript" && !javascriptResult.safeParse(event.result).data?.ok),
          });
          if (record.success) {
            if (event.name === "run_javascript") {
              const result = javascriptResult.safeParse(event.result).data;
              if (result?.ok && result.output) hasArtifact = true;
            }
            yield { type: "tool", tool: record.data };
          }
        }
        if (event.type === "compaction_start") {
          previousCalls = billing.calls();
          yield { type: "compacting", active: true };
        }
        if (event.type === "compaction_end") {
          // A skipped summary did not use a model or change an earlier bill.
          if (!event.requested && compactionStats) {
            yield { type: "compacting", active: false };
            continue;
          }
          const price = billing.priceAt(previousCalls);
          const previous = compactionStats;
          compactionStats = {
            model: summaryModel?.name ?? model,
            reason: event.reason,
            applied: event.applied || !!previous?.applied,
            tokens:
              event.usage && (!previous || previous.tokens !== undefined)
                ? (previous?.tokens ?? 0) + event.usage.total
                : undefined,
            price: !previous
              ? price
              : previous.price && price
                ? {
                    amount: previous.price.amount + price.amount,
                    source: previous.price.source === price.source ? price.source : "mixed",
                  }
                : undefined,
          };
          if (event.applied) {
            const entries = store.history();
            const value = event.summary;
            const count = Math.min(
              run.history.length,
              entries.filter(
                (e) => e.kind === "message" && e.seq <= event.through && e.message.role === "user",
              ).length,
            );
            if (typeof value !== "string") {
              yield { type: "error", reason: "compaction" };
              return;
            }
            // Inside an agent task the prompt stays active, but earlier tool batches do not.
            const lastUser = entries.findLastIndex((e) => e.message.role === "user");
            const summarizedRefs = entries.slice(lastUser + 1).flatMap((e) =>
              e.seq <= event.through && e.ref ? [e.ref] : [],
            );
            yield { type: "summary", text: value, count, summarizedRefs: summarizedRefs.length ? summarizedRefs : undefined };
            if (run.compact) visible = true;
          } else yield { type: "compacting", active: false };
        }
        if (event.type === "usage") {
          if (
            !agent &&
            event.finishReason &&
            event.finishReason !== "stop" &&
            event.finishReason !== "max_tokens"
          ) {
            yield { type: "error", reason: "provider" };
            return;
          }
          if (event.finishReason === "max_tokens") truncated = true;
          usage = event.usage;
        }
        if (event.type === "loop_end") {
          if ("result" in event) {
            usage = event.result.usage;
            if (!event.result.applied) {
              yield { type: "error", reason: "compaction" };
              return;
            }
          } else usage = event.aggregate.usage;
          if (event.reason !== "stop") {
            yield { type: "error", reason: event.reason === "max_turns" ? "max_turns" : "provider" };
            return;
          }
        }
      }
      if (agent && !run.compact && cfg?.context) {
        yield {
          type: "visibility",
          hidden: store.history().flatMap((e) => (e.hidden && e.ref ? [e.ref] : [])),
        };
      }
    }
  }
  signal.throwIfAborted();
  usage = validUsage(usage);
  const price = billing.total();
  if (!visible && !hasArtifact) yield { type: "error", reason: "empty" };
  else
    yield {
      type: "done",
      elapsedMs: elapsed(),
      firstMs,
      input: usage?.input,
      output: usage?.output,
      total: usage?.total,
      cacheRead: usage?.cacheRead,
      cacheWrite: usage?.cacheWrite,
      reasoning: usage?.reasoning,
      price: price ?? (access.rates ? null : undefined),
      truncated,
      seconds,
      calls: billing.calls(),
      compaction: compactionStats,
    };
}
