import { z } from "zod";
import { defineTool } from "./tools.js";
import type { Tool } from "./types.js";
import { bind, bindTools, type ToolRuntime } from "./context.js";
import { projectHistoricalToolResults } from "./utils.js";

export function getTime({ timeZone = "UTC" } = {}) {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone, dateStyle: "full", timeStyle: "long" });
  return defineTool({
    name: "get_time",
    description: `Read the current date and time in ${timeZone} and UTC.`,
    inputSchema: z.object({}),
    replay: "safe",
  }).server(async () => {
    const now = new Date();
    return { time: now.toISOString(), local: format.format(now), timeZone };
  });
}

async function unbound(): Promise<never> {
  throw Error("Register this tool with nessi().");
}

export function context({ compact = true } = {}): Tool {
  function definition(canCompact: boolean) {
    const actions: ("list" | "read" | "hide" | "restore" | "compact")[] = ["list", "read", "hide", "restore"];
    if (canCompact) actions.push("compact");
    return defineTool({
      name: "context",
      description:
        "Manage working context. List completed tool results to get refs. Read a slice by ref and character offset, hide irrelevant results, or restore them. Never hide unresolved work." +
        (canCompact ? " Compact older exchanges only when needed." : ""),
      inputSchema: z.object({
        action: z.enum(actions),
        ref: z.string().min(1).optional(),
        offset: z.int().nonnegative().optional(),
        limit: z.int().min(1).max(4000).optional(),
        focus: z.string().max(500).optional(),
      }),
      // Copies must not outlive the source's full representation.
      toHistoricalResult: ({ input }) =>
        input.action === "read" ? { ref: input.ref, action: "read" } : undefined,
      replay: "safe",
    });
  }
  const def = definition(compact);
  return Object.assign(def.server(unbound), {
    [bind](runtime: ToolRuntime) {
      const { store, loopId, requestCompact } = runtime;
      const active = compact && !requestCompact ? definition(false) : def;
      const tool = active.server(async ({ action, ref, offset = 0, limit = 2000, focus }, { signal }) => {
        signal.throwIfAborted();
        if (action === "compact") {
          if (!compact || !requestCompact) throw Error("Compaction disabled");
          if (!requestCompact(focus)) throw Error("Compaction already requested or no older exchanges");
          return { queued: true };
        }
        // Reload from the authorized view. Never bypass historical redactions.
        const items = (await store.load()).flatMap((entry) => {
          const message = entry.message;
          if (!entry.ref || message.role !== "tool_result" || message.isError || message.name === "context")
            return [];
          if (action !== "list" && entry.ref !== ref) return [];
          const [view] = projectHistoricalToolResults([message], loopId);
          if (view?.role !== "tool_result") return [];
          const text = typeof view.result === "string" ? view.result : (JSON.stringify(view.result) ?? "");
          return [{ ref: entry.ref, name: message.name, hidden: !!entry.hidden, length: text.length, text }];
        });
        signal.throwIfAborted();
        if (action === "list")
          return {
            total: items.length,
            results: items.slice(offset, offset + Math.min(limit, 30)).map(({ text, ...meta }) => meta),
          };
        const item = items.find((row) => row.ref === ref);
        if (!item) throw Error("Unknown result. Use list to find available refs.");
        if (action === "read")
          return { ref, offset, length: item.length, text: item.text.slice(offset, offset + limit) };
        if (!store.setResultHidden) throw Error("This store does not support hiding results");
        const hidden = action === "hide";
        await store.setResultHidden(item.ref, hidden);
        return { ref, hidden };
      });
      return [tool];
    },
  });
}

/** Supply only authorized tools. Rebuild the catalog in a tool resolver when permissions can change. */
export function toolDiscovery(catalog: readonly Tool[]): Tool[] {
  const tools = new Map(catalog.map((t) => [t.def.name, t]));
  if (tools.size !== catalog.length) throw Error("Duplicate catalog name");
  const search = defineTool({
    name: "search_tools",
    description:
      'Search tool names and descriptions. For multiple needs, send one array of keywords in a single call. ' +
      'Use "" to list up to 20 tools. Load matches together with load_tools before calling them.',
    inputSchema: z.object({
      query: z.union([z.string().max(200), z.array(z.string().max(200).trim().min(1)).min(1).max(10)]),
    }),
    replay: "safe",
  }).server(async ({ query }) => {
    const text = Array.isArray(query) ? query.join(" ") : query;
    const terms = text.toLowerCase().split(/\s+/).filter(Boolean);
    return [...tools.values()]
      .filter(({ def }) => {
        const searchable = (def.name + " " + def.description).toLowerCase();
        return !terms.length || terms.some((term) => searchable.includes(term));
      })
      .slice(0, 20)
      .map(({ def }) => ({ name: def.name, description: def.description }));
  });
  const load = defineTool({
    name: "load_tools",
    description: "Enable named catalog tools while the load result remains in active history.",
    inputSchema: z.object({ names: z.array(z.string().min(1)).min(1).max(10) }),
    replay: "safe",
  });
  return [
    search,
    Object.assign(load.server(unbound), {
      [bind](runtime: ToolRuntime) {
        // The store is the source of truth even after a worker restart. Re-intersect
        // previous loads with the authorized catalog on every turn.
        const loaded = new Set<string>();
        for (const { message } of runtime.entries) {
          if (message.role !== "tool_result" || message.name !== "load_tools" || message.isError) continue;
          const result = message.result;
          if (result && typeof result === "object" && "loaded" in result && Array.isArray(result.loaded)) {
            for (const name of result.loaded) if (typeof name === "string" && tools.has(name)) loaded.add(name);
          }
        }
        const loader = load.server(async ({ names }) => {
          if (names.some((name) => !tools.has(name))) throw Error("Unknown tool. Search the catalog first.");
          return { loaded: names };
        });
        const enabled = [...tools.values()].filter((t) => loaded.has(t.def.name));
        return [loader, ...bindTools(enabled, runtime)];
      },
    }),
  ];
}
