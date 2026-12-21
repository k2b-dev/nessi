// ============================================================================
// nessi – Types
// ============================================================================

import type { RequestHooks } from "./ai/hooks.js";
import type { z } from "zod";
import type {
  AssistantStopReason,
  BlockDeltaEvent,
  BlockEndEvent,
  BlockStartEvent,
  AssistantMessage,
  ContentPart,
  GenerateRequest,
  GenerateResult,
  HistoricalToolResult,
  Message,
  NessiIssue,
  Provider,
  ReasoningEffort,
  StreamEvent,
  ToolArgsDeltaEvent,
  ToolExecutionIssue,
  ToolHistoricalResultIssue,
  ToolResultMessage,
  ToolStreamIssue,
  Usage,
  UserMessage,
} from "./ai/index.js";
export type {
  AssistantContentBlock,
  AssistantBlockKind,
  AssistantMessage,
  AssistantStopReason,
  BlockDeltaEvent,
  BlockEndEvent,
  BlockStartEvent,
  ContentPart,
  JsonSchemaObject,
  HistoricalToolResult,
  Message,
  NessiIssue,
  Provider,
  ProviderIssue,
  ReasoningEffort,
  ResponseFormat,
  RuntimeIssue,
  TextBlock,
  ThinkingBlock,
  ToolCallBlock,
  ToolArgsDeltaEvent,
  ToolExecutionIssue,
  ToolHistoricalResultIssue,
  ToolResultMessage,
  ToolResultReason,
  ToolStreamIssue,
  ToolStreamIssueKind,
  ToolStreamIssueReason,
  ToolSpec,
  TimeoutIssue,
  Usage,
  Cost,
  UsageCost,
  CostReader,
  UserMessage,
} from "./ai/index.js";

export type ProviderEvent = StreamEvent;
export type ProviderRequest = GenerateRequest;

// ----------------------------------------------------------------------------
// 1. Content
// ----------------------------------------------------------------------------

export type Input = string | ContentPart[];

// ----------------------------------------------------------------------------
// 2. Events – Bidirektional
// ----------------------------------------------------------------------------

type LoopEventFields = {
  agentId: string;
  loopId: string;
}

type TurnEventFields = LoopEventFields & {
  turnId: string;
  turnIndex: number;
}

export type ToolActionKind = "approval" | "client_tool" | "custom_approval";

export type OutboundEvent<TMeta = unknown> =
  | (LoopEventFields & { type: "loop_start" })
  | (TurnEventFields & { type: "turn_start"; resumed?: boolean })
  | (TurnEventFields & BlockStartEvent)
  | (TurnEventFields & BlockDeltaEvent)
  | (TurnEventFields & BlockEndEvent)
  | (TurnEventFields & ToolArgsDeltaEvent)
  | (TurnEventFields & { type: "usage"; usage: Usage; finishReason?: AssistantStopReason })
  | (LoopEventFields & { type: "issue"; issue: NessiIssue; turnId?: string; turnIndex?: number })
  | (TurnEventFields & { type: "tool_execution_start"; callId: string; name: string; args: unknown })
  | (TurnEventFields & {
      type: "tool_action_request";
      kind: ToolActionKind;
      callId: string;
      name: string;
      args: unknown;
      message?: string;
    })
  | (TurnEventFields & { type: "tool_execution_end"; callId: string; name: string; result: unknown; isError?: boolean })
  | (TurnEventFields & { type: "turn_end"; message: AssistantMessage })
  | (LoopEventFields & { type: "steer_applied"; message: string })
  | CompactionEvent
  | (LoopEventFields & { type: "loop_end"; reason: DoneReason; meta?: TMeta; aggregate: LoopAggregate });

export type InboundEvent =
  /** Echo the request turnId for live replies. Omit it when seeding a verified saved decision before resume. */
  | { type: "approval_response"; callId: string; turnId?: string; approved: boolean }
  | { type: "tool_result"; callId: string; result: unknown };

export type DoneReason = "blocked" | "stop" | "max_turns" | "context_overflow" | "error" | "aborted";

export type LoopToolCallAggregate = {
  callId: string;
  name: string;
  args: unknown;
  result?: unknown;
  isError?: boolean;
};

export type LoopToolIssueAggregate = ToolStreamIssue;
export type LoopIssueAggregate = NessiIssue;

export type LoopTurnAggregate = {
  /** Tool recovery without a provider request. */
  resumed?: true;
  message: AssistantMessage;
  usage?: Usage;
  stopReason?: AssistantMessage["stopReason"];
  toolCalls: LoopToolCallAggregate[];
  toolIssues?: LoopToolIssueAggregate[];
  issues?: LoopIssueAggregate[];
};

export type LoopTimingAggregate = {
  wallMs: number;
  totalElapsedMs: number;
  generationMs: number;
  toolExecutionMs: number;
  actionWaitMs: number;
  outputTokensPerSecond?: number;
};

export type LoopAggregate = {
  /** Included in usage, separate from the assistant turns. */
  compactions?: CompactionReport[];
  turns: LoopTurnAggregate[];
  usage?: Usage;
  timing?: LoopTimingAggregate;
  issueCount: number;
  issues: LoopIssueAggregate[];
  toolCallCount: number;
  toolErrorCount: number;
  toolIssueCount: number;
  toolMalformedCount: number;
  toolCancelledCount: number;
  toolIssues: LoopToolIssueAggregate[];
  assistantMessageCount: number;
};

// ----------------------------------------------------------------------------
// 3. Tools
// ----------------------------------------------------------------------------

export type HistoricalToolResultContext<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> = {
  input: z.infer<TInput>;
  output: z.infer<TOutput>;
  callId: string;
};

export type ToolDefinition<TInput extends z.ZodType = z.ZodType, TOutput extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  inputSchema: TInput;
  outputSchema?: TOutput;
  /** Ask the app for approval before a server tool runs. Not supported on client tools. */
  needsApproval?: boolean;
  /** A successful result ends this response and skips the remaining calls. */
  terminal?: boolean;
  timeoutMs?: number | false;
  /**
   * Whether a resumed loop may run a server tool again when the run stopped while it was running,
   * so its result is missing. `"unsafe"` (the default) answers such a call as `not_returned`; mark
   * a tool `"safe"` when running it twice does no harm, for example a read.
   */
  replay?: "safe" | "unsafe";
  /**
   * `"parallel"` lets a server tool run at the same time as the neighbouring parallel calls of the
   * same response. `"serial"` (the default) runs it alone. Tools with `needsApproval` always run
   * alone. Mark only tools that do not depend on each other's effects, for example reads.
   */
  concurrency?: "parallel" | "serial";
  /** Derive a smaller representation that later loops send to the provider instead of the full result. */
  toHistoricalResult?: (context: HistoricalToolResultContext<TInput, TOutput>) => unknown | Promise<unknown>;

  server(execute: (input: z.infer<TInput>, ctx: ToolContext) => Promise<z.infer<TOutput>>): ServerTool<TInput, TOutput>;

  client(
    execute: (input: z.infer<TInput>) => z.infer<TOutput> | Promise<z.infer<TOutput>>,
  ): ClientTool<TInput, TOutput>;
}

export type ServerTool<TInput extends z.ZodType = z.ZodType, TOutput extends z.ZodType = z.ZodType> = {
  readonly kind: "server";
  readonly def: ToolDefinition<TInput, TOutput>;
  execute(input: z.infer<TInput>, ctx: ToolContext): Promise<z.infer<TOutput>>;
}

export type ClientTool<TInput extends z.ZodType = z.ZodType, TOutput extends z.ZodType = z.ZodType> = {
  readonly kind: "client";
  readonly def: ToolDefinition<TInput, TOutput>;
  execute(input: z.infer<TInput>): z.infer<TOutput> | Promise<z.infer<TOutput>>;
}

export type Tool = ServerTool | ClientTool;

export type ToolResolver = () => Tool[] | Promise<Tool[]>;

export type ToolContext = {
  /** Provider-assigned ID of the tool call currently being executed. */
  callId?: string;
  signal: AbortSignal;
  /** Request user approval mid-execution. Returns true if approved, false if denied. */
  requestApproval(message: string): Promise<boolean>;
  /** Request a client-side tool execution mid-execution. */
  requestClientTool<T = unknown>(name: string, args: unknown): Promise<T>;
}

// ----------------------------------------------------------------------------
// 4. nessi()
// ----------------------------------------------------------------------------

export type ContextOptions = {
  /** Off by default in nessi(). Standalone compact() enables it by default. */
  compaction?: Compaction;
  /** Start automatic compaction at this fraction of the window (default 0.85), or false to disable it. */
  compactionThreshold?: number | false;
  /** Target share of the main window (0–1, default 0.2). Automatic cuts target at most half the trigger. */
  keepRecentRatio?: number;
  /** Send an ephemeral runtime snapshot to the model. */
  meter?: boolean | Partial<Record<"context" | "usage" | "cost" | "elapsed" | "turns", boolean>>;
  /** Max chars for tool results in the context sent to the provider. Longer results are truncated. */
  maxToolResultChars?: number;
};

export type NessiOptions<TMeta = unknown> = {
  hooks?: RequestHooks<GenerateRequest, TMeta>;
  agentId?: string;
  /** Correlates every outbound event emitted by one logical nessi() loop. Generated when omitted. */
  loopId?: string;
  /**
   * User input for this loop. When omitted, the loop runs directly over the existing
   * store history: a trailing user message acts as the prompt, and unresolved tool_call
   * blocks on the trailing assistant message are resumed (executed or re-requested)
   * before the next provider turn. Calls from an aborted (`"interrupted"`) or provider-stopped
   * (`"error"`) message are not resumed; the provider reads them as not run (`reason: "not_run"`). Push matching approval_response / tool_result events
   * before iterating to seed a resumed loop.
   */
  input?: Input;
  provider: Provider;
  systemPrompt?: string;
  /** Static tools or a resolver evaluated once before every provider turn. */
  tools?: Tool[] | ToolResolver;
  store: SessionStore;
  context?: ContextOptions;
  /** Supplies pending steering messages at safe loop boundaries. */
  steering?: SteeringFn;
  /** Provider turns per user prompt. Applying steering starts a fresh prompt budget. */
  maxTurns?: number;
  temperature?: number;
  maxOutputTokens?: number;
  /** Reasoning effort passed to the provider unchanged; "none" turns reasoning off. Overrides the provider default. */
  reasoningEffort?: ReasoningEffort;
  /** Extra request body fields for every provider call, merged over the provider's `extraBody`. */
  extraBody?: Record<string, unknown>;
  /** Emit display-only tool_args_delta previews; never stored or executed. Off by default. */
  toolArgsPreview?: boolean;
  coalesce?: CoalesceOptions;
  /**
   * How many parallel tool calls run at the same time. Default 4: in sampled Cloud chats, 98 % of
   * the responses with tool calls had at most three.
   */
  maxParallelToolCalls?: number;
  signal?: AbortSignal;
}

export type SteeringContext = {
  agentId: string;
  loopId: string;
  signal: AbortSignal;
}

export type SteeringFn = (
  context: SteeringContext,
) => string | readonly string[] | undefined | Promise<string | readonly string[] | undefined>;

export type CoalesceOptions = {
  ms?: number;
  maxChars?: number;
}

export type NessiLoop<TMeta = unknown> = {
  [Symbol.asyncIterator](): AsyncIterator<OutboundEvent<TMeta>>;
  push(event: InboundEvent): void;
  steer(message: string): void;
  abort(): void;
}

export type StructuredInput = Input | UserMessage;

export type StructuredMode = "native" | "fallback" | "repair";

export type StructuredMeta = {
  mode: StructuredMode;
  repaired: boolean;
  attempts: number;
  usedResponseFormat: boolean;
};


export type StructuredOptions<TOutput extends z.ZodType = z.ZodType> = {
  hooks?: RequestHooks<GenerateRequest>;
  /** Correlates the internal structured task. Generated when omitted. */
  loopId?: string;
  provider: Provider;
  systemPrompt?: string;
  input: StructuredInput;
  output: TOutput;
  outputName?: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Reasoning effort passed to the provider unchanged; "none" turns reasoning off. Overrides the provider default. */
  reasoningEffort?: ReasoningEffort;
  /** Extra request body fields for every provider call, merged over the provider's `extraBody`. */
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
}

export type StructuredResult<TOutput> = {
  output: TOutput;
  message: AssistantMessage;
  aggregate: LoopAggregate;
  reason: DoneReason;
  loopId: string;
  usage?: Usage;
  providerMeta?: GenerateResult["providerMeta"];
  structuredMeta: StructuredMeta;
}

// ----------------------------------------------------------------------------
// 5. SessionStore
// ----------------------------------------------------------------------------

export type StoreEntry = {
  seq: number;
  kind: "message" | "summary";
  /** Stable, session-local handle for a completed tool result. Never use a provider call ID. */
  ref?: string;
  hidden?: boolean;
  /** A user message added by steer(), within the current task. */
  steering?: true;
  /** Exact task and steering messages retained by an intra-task summary. */
  retained?: UserMessage[];
  message: Message;
}
export type AppendOptions = Partial<Omit<StoreEntry, "message">>;

export type SessionStore = {
  /** Active entries from the last summary onward, filtered for the current principal. */
  load(): Promise<StoreEntry[]>;
  /** Persist visibility only, after rechecking session ownership. Keep the original value. */
  setResultHidden?(ref: string, hidden: boolean): Promise<void>;
  /**
   * Optional. Atomically change started from false to true for this call on the latest
   * assistant response. Parallel calls can update sibling marks concurrently. Preserve
   * those updates, reject missing or already started calls, and resolve only after commit.
   */
  markToolStarted?(callId: string): Promise<void>;
  append(message: Message, opts?: AppendOptions): Promise<void>;
}

// ----------------------------------------------------------------------------
// 6. Compaction
// ----------------------------------------------------------------------------

export type CompactionReason = "manual" | "automatic" | "overflow" | "agent";
export type CompactContext = LoopEventFields & {
  provider: Provider;
  reason: CompactionReason;
  signal: AbortSignal;
  estimatedTokens: number;
  fillRatio?: number;
  /** Untrusted suggestion from the model. */
  focus?: string;
};
export type SummarySettings = {
  provider?: Provider;
  /** Reject longer summaries before writing to a size-limited store. Measured in UTF-16 code units. */
  maxChars?: number;
  /** Extra instructions for the summarizer only. */
  prompt?: string;
  reasoningEffort?: ReasoningEffort;
  extraBody?: Record<string, unknown>;
  maxOutputTokens?: number;
};
export type Compaction = boolean | ((ctx: CompactContext) => SummarySettings | Promise<SummarySettings>);
export type CompactionReport = {
  reason: CompactionReason;
  applied: boolean;
  requested: boolean;
  /** Rejected before generation, with no usage to include in the price total. */
  rejected?: true;
  usage?: Usage;
  through: number;
};
type CompactionEvent =
  | (LoopEventFields & { type: "compaction_start"; reason: CompactionReason })
  | (LoopEventFields & { type: "compaction_end"; summary?: string } & CompactionReport);

export type CompactOptions<TMeta = unknown> = {
  hooks?: RequestHooks<GenerateRequest, TMeta>;
  agentId?: string;
  loopId?: string;
  store: SessionStore;
  provider: Provider;
  context?: Pick<ContextOptions, "compaction" | "keepRecentRatio" | "maxToolResultChars">;
  signal?: AbortSignal;
}

export type CompactResult = {
  applied: boolean;
  entriesBefore: number;
  entriesAfter: number;
  usage?: Usage;
}

export type CompactDoneReason = "blocked" | "stop" | "error" | "aborted";

export type CompactEvent<TMeta = unknown> =
  | (LoopEventFields & { type: "loop_start" })
  | CompactionEvent
  | (LoopEventFields & { type: "issue"; issue: NessiIssue })
  | (LoopEventFields & { type: "loop_end"; reason: CompactDoneReason; meta?: TMeta; result: CompactResult });

export type CompactLoop<TMeta = unknown> = {
  [Symbol.asyncIterator](): AsyncIterator<CompactEvent<TMeta>>;
  abort(): void;
}
