import { chatProvider } from "../execute";
import { costReader } from "../pricing";
import { createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import type { LocalFile, Output } from "./local-files";
import { sandbox } from "./sandbox";
import {
  approvalMs,
  runTimeout,
  type JavascriptResult,
  quotaSchema,
  type Quota,
  type Run,
  type Model,
  type Access,
  type Stats,
} from "../models";
import { AnswerError, acceptedSummary, readAnswer, type Summary, type Turn, type Session } from "./stream";

import { load, type Connection, type Settings } from "./playground";

export type ApprovalChoice = "once" | "run" | "decline";

export function workspace() {
  const saved = load();
  const reviewBudget =
    "Saved settings are unavailable. Review Usage & policies before using a direct connection.";
  const [warning, warn] = createSignal(
    saved.unavailable.has("prefs")
      ? reviewBudget
      : saved.unavailable.size
        ? "Some browser data could not be read. Changes to it will only last for this tab."
        : saved.skipped
          ? "Some saved items could not be loaded. Check your history and providers."
          : "",
  );
  const [prefs, setPrefs] = createStore<Settings>(saved.settings);
  const [history, setHistory] = createSignal(saved.history);
  const [profiles, setProfiles] = createSignal(saved.profiles);
  const keys = new Map<string, string>();
  function write(key: string, data: unknown) {
    if (saved.unavailable.has(key)) return;
    try {
      localStorage.setItem("nessi." + key, JSON.stringify(data));
    } catch {
      warn("Could not save changes in this browser. Check storage or delete old chats.");
    }
  }
  function settings(changes: Partial<Settings>) {
    if (changes.budget !== undefined && saved.unavailable.delete("prefs")) warn("");
    setPrefs(changes);
    if (changes.local !== undefined && !current.turns.length) setCurrent("local", changes.local);
    write("prefs", prefs);
  }
  const [current, setCurrent] = createStore<{ id: string; turns: Turn[]; local: boolean; summary?: Summary }>(
    {
      id: crypto.randomUUID(),
      turns: [],
      local: prefs.local,
    },
  );
  const [running, setRunning] = createSignal<AbortController>();

  // Private to this tab. Neither files nor local output are part of Session or Run.
  type Desk = { files: LocalFile[]; outputs: Map<number, Output[][]> };
  const desks = new Map<string, Desk>();
  const [desk, showDesk] = createSignal<Desk>({ files: [], outputs: new Map() });
  function updateDesk(files: LocalFile[], outputs = desk().outputs) {
    const next = { files, outputs };
    desks.set(current.id, next);
    showDesk(next);
  }
  const [processing, setProcessing] = createSignal(false);
  const [approval, setApproval] = createSignal<{
    code: string;
    decide: (choice: ApprovalChoice) => void;
  }>();
  const [summarizing, setSummarizing] = createSignal(false);
  const [left, setLeft] = createSignal<Quota>();
  let quotaVersion = 0;
  async function quota() {
    const version = ++quotaVersion;
    try {
      const r = await fetch("/api/quota", { signal: AbortSignal.timeout(6000) });
      const data = quotaSchema.parse(await r.json());
      if (version === quotaVersion) setLeft(data);
    } catch {
      if (version === quotaVersion) setLeft(undefined);
    }
  }
  onMount(() => {
    const refresh = () => {
      if (!document.hidden) void quota();
    };
    let midnight: number;
    function scheduleReset() {
      midnight = window.setTimeout(
        () => {
          refresh();
          scheduleReset();
        },
        86400000 - (Date.now() % 86400000),
      );
    }
    refresh();
    scheduleReset();
    document.addEventListener("visibilitychange", refresh);
    onCleanup(() => {
      window.clearTimeout(midnight);
      document.removeEventListener("visibilitychange", refresh);
    });
  });
  // Another tab may have added or deleted chats while this one was open.
  function sync(event: StorageEvent) {
    if (
      event.storageArea !== localStorage ||
      (event.key !== "nessi.history" && event.key !== "nessi.prefs" && event.key !== null)
    )
      return;
    const latest = load();
    if (event.key !== "nessi.prefs" && !latest.unavailable.has("history")) {
      const wasSaved = history().some((s) => s.id === current.id);
      if (wasSaved && !latest.history.some((s) => s.id === current.id)) {
        setCurrent("local", false);
        warn("This session was removed in another tab. New replies here are temporary.");
      }
      setHistory(latest.history);
    }
    if (event.key === "nessi.prefs" && !latest.unavailable.has("prefs")) {
      setPrefs(latest.settings);
      if (!current.turns.length) setCurrent("local", prefs.local);
    }
  }
  onMount(() => window.addEventListener("storage", sync));
  onCleanup(() => window.removeEventListener("storage", sync));
  onCleanup(() => running()?.abort());
  const month = () => new Date().toISOString().slice(0, 7);
  const spent = () => (prefs.month === month() ? prefs.spent : 0);
  const stop = () => running()?.abort();
  function start(item?: Session) {
    if (running()) return;
    if (!current.local || !current.turns.length) desks.delete(current.id);
    showDesk((item && desks.get(item.id)) || { files: [], outputs: new Map() });
    setCurrent({
      id: item?.id ?? crypto.randomUUID(),
      turns: item ? [...item.turns] : [],
      summary: item?.summary,
      local: item ? true : prefs.local,
    });
  }
  function remove(id: string) {
    desks.delete(id);
    setHistory((list) => list.filter((s) => s.id !== id));
    write("history", history());
    if (id === current.id) start();
  }
  function persist(connection?: string) {
    if (!current.local) return;
    const snapshot: Session = {
      id: current.id,
      updated: Date.now(),
      connection,
      summary: current.summary,
      turns: [...current.turns],
    };
    setHistory((list) => [snapshot, ...list.filter((s) => s.id !== current.id)].slice(0, 30));
    for (const id of desks.keys())
      if (!history().some((s) => s.id === id)) desks.delete(id);
    write("history", history());
  }
  function budgetError(model: Model, audio = false) {
    if (saved.unavailable.has("prefs")) return reviewBudget;
    if (
      prefs.budget !== null &&
      (!model.rates || (audio && model.rates.second === undefined) || spent() >= prefs.budget)
    )
      return "Monthly budget reached or rates missing. Check Usage & policies.";
  }
  function access(profile: Connection): Access {
    return {
      baseURL: profile.baseURL,
      apiKey: keys.get(profile.id),
      readCost: costReader(profile.pricing),
      rates: profile.model.rates,
      modelInfo: profile.model,
      onCharge: (amount) => settings({ month: month(), spent: spent() + amount }),
    };
  }
  async function run(
    input: Run,
    model: Model,
    connection?: string,
    route?: Access,
    options: { files?: Turn["files"]; indices?: number[]; summaryProfile?: Connection } = {},
  ) {
    if (running()) return;
    const { kind, prompt, instruction, criteria, maxTokens, compact } = input;
    const { files, indices = [], summaryProfile } = options;
    let through: number | undefined, hidden: string[] | undefined;
    let summarizedRefs: string[] | undefined;
    const request = { kind, prompt, instruction, criteria, maxTokens, model: input.model };
    let summaryText = "";
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(runTimeout(input) + 5000)]);
    const index = current.turns.length;
    function markCompaction(position: number | "manual") {
      const turn = position === "manual" ? index - 1 : index;
      setCurrent("turns", turn, "compactions", (marks = []) =>
        marks.includes(position) ? marks : [...marks, position],
      );
    }
    if (!compact) setCurrent("turns", index, { request, model, files, text: "" });
    setRunning(controller);
    let stats: Stats | undefined;
    let blocked: string | undefined;
    // A grant belongs to this invocation only, even when reusing the same chat.
    let permission: ApprovalChoice = "once";
    async function javascript(code: string): Promise<JavascriptResult> {
      signal.throwIfAborted();
      if (permission === "once") {
        permission = await new Promise<ApprovalChoice>((resolve) => {
          const cancel = () => decide("decline");
          const timer = setTimeout(cancel, approvalMs);
          function decide(choice: ApprovalChoice) {
            if (approval()?.decide !== decide) return;
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            setApproval(undefined);
            resolve(choice);
          }
          signal.addEventListener("abort", cancel, { once: true });
          setApproval({ code, decide });
        });
        signal.throwIfAborted();
      }
      if (permission === "decline") return { ok: false, error: "Approval declined or expired. Do not retry." };
      setProcessing(true);
      const execution = await sandbox({ code, files: desk().files }, signal)
        .catch(() => undefined)
        .finally(() => setProcessing(false));
      signal.throwIfAborted();
      if (!execution) return { ok: false, error: "Local processing failed or timed out. Try a smaller file." };
      const { result, files: next, outputs } = execution;
      if (result.ok) {
        const all = new Map(desk().outputs);
        // Browser actions run serially, immediately before their tool result is streamed.
        const position = current.turns[index].tools?.length ?? 0;
        const byTool = [...(all.get(index) ?? [])];
        byTool[position] = [...(byTool[position] ?? []), ...outputs];
        all.set(index, byTool);
        updateDesk(next, all);
      }
      return result;
    }
    const direct = route && {
      ...route,
      javascript,
      summary: summaryProfile
        ? {
            model: summaryProfile.model,
            provider: chatProvider(access(summaryProfile), summaryProfile.model.id),
          }
        : undefined,
      beforeNext() {
        blocked = budgetError(model);
        if (blocked) throw new AnswerError(blocked);
      },
    };
    try {
      for await (const chunk of readAnswer(input, signal, direct, undefined, javascript)) {
        signal.throwIfAborted();
        switch (chunk.type) {
          case "tool":
            setCurrent("turns", index, (turn) => ({
              tools: [...(turn.tools ?? []), chunk.tool],
              toolOffsets: [...(turn.toolOffsets ?? []), turn.text.length],
            }));
            break;
          case "compacting":
            setSummarizing(chunk.active);
            break;
          case "summary":
            summaryText = chunk.text;
            summarizedRefs = chunk.summarizedRefs;
            through =
              chunk.count === 0 || summarizedRefs?.length
                ? index
                : indices[chunk.count - 1] === undefined
                  ? undefined
                  : indices[chunk.count - 1] + 1;
            if (!compact && through !== undefined && summaryText.trim())
              markCompaction(current.turns[index].tools?.length ?? 0);
            setSummarizing(false);
            break;
          case "visibility":
            hidden = chunk.hidden;
            break;
          case "decision":
            setCurrent("turns", index, "scores", chunk.scores);
            break;
          case "text":
            if (compact) summaryText += chunk.text;
            else setCurrent("turns", index, "text", (text) => text + chunk.text);
            break;
          case "done":
            stats = chunk;
            break;
        }
      }
      if (!stats) throw new AnswerError("Incomplete response. Please retry.");
      signal.throwIfAborted();
      if (compact || summaryText) {
        if (through === undefined) throw new AnswerError("Missing summary boundary. Try again.");
        const summary = acceptedSummary(
          summaryText,
          { ...stats, truncated: !!compact && stats.truncated },
          through,
        );
        setCurrent("summary", { ...summary, summarizedRefs, info: stats.compaction });
        if (compact) markCompaction("manual");
      }
      if (!compact) {
        if (hidden)
          for (const i of [...indices, index]) {
            const tools = current.turns[i]?.tools;
            if (tools)
              setCurrent(
                "turns",
                i,
                "tools",
                tools.map((t) => ({ ...t, hidden: hidden!.includes(t.ref) })),
              );
          }
        setCurrent("turns", index, "done", stats);
      }
    } catch (e) {
      const error =
        blocked ??
        (controller.signal.aborted
          ? "Response stopped."
          : signal.aborted
            ? "Time limit reached. Try a shorter run."
            : e instanceof AnswerError
              ? e.message
              : route
                ? "Request failed. Check your key, model and browser access."
                : "Connection failed. Please retry.");
      if (compact) return error;
      // A failed run never commits its streamed summary to the session.
      setCurrent("turns", index, { error, compactions: undefined });
    } finally {
      // Releasing the UI can synchronously restore a different session on browser Back.
      controller.abort();
      persist(connection);
      setSummarizing(false);
      setRunning(undefined);
      if (!route) void quota();
    }
  }
  return {
    settings,
    approval,
    processing,
    desk,
    updateDesk,
    summarizing,
    restoreHistory(connection?: string) {
      if (running()) return;
      setCurrent("summary", undefined);
      persist(connection);
    },
    toggleResult(ref: string, connection?: string) {
      if (running()) return;
      for (const [i, turn] of current.turns.entries()) {
        const j = turn.tools?.findIndex((t) => t.ref === ref) ?? -1;
        if (j >= 0) setCurrent("turns", i, "tools", j, "hidden", (v) => !v);
      }
      persist(connection);
    },
    write,
    history,
    profiles,
    setProfiles,
    keys,
    prefs,
    warning,
    spent,
    current,
    start,
    remove,
    left,
    run,
    stop,
    running,
    quota,
    budgetError,
    access,
  };
}
