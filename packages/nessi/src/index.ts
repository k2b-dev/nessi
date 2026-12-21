// ============================================================================
// nessi – Public API
// ============================================================================

import { nessi as createNessiLoop } from "./nessi.js";
import { structured, StructuredOutputError } from "./structured.js";

export const nessi = Object.assign(createNessiLoop, { structured });
export { structured, StructuredOutputError };
export { compact } from "./compact.js";
export { defineTool, toolToJsonSchema, toolToSpec } from "./tools.js";
export { memoryStore } from "./stores.js";
export { estimateTokens, truncateMiddle, truncateToolResults } from "./utils.js";
export { cloneLoopAggregate, cloneUsage, mergeLoopAggregates, mergeUsage } from "./aggregates.js";

export type {
  // Core
  NessiOptions,
  ContextOptions,
  NessiLoop,
  CoalesceOptions,
  SteeringContext,
  SteeringFn,
  StructuredInput,
  StructuredMeta,
  StructuredMode,
  StructuredOptions,
  StructuredResult,
  // Content
  ContentPart,
  JsonSchemaObject,
  Input,
  // Events
  OutboundEvent,
  ToolArgsDeltaEvent,
  InboundEvent,
  DoneReason,
  ToolActionKind,
  NessiIssue,
  LoopAggregate,
  LoopTimingAggregate,
  LoopTurnAggregate,
  LoopToolCallAggregate,
  LoopToolIssueAggregate,
  // Messages
  Message,
  UserMessage,
  AssistantMessage,
  AssistantStopReason,
  HistoricalToolResult,
  ToolResultMessage,
  ToolResultReason,
  AssistantContentBlock,
  TextBlock,
  ThinkingBlock,
  ToolCallBlock,
  ToolStreamIssue,
  ToolStreamIssueKind,
  ToolStreamIssueReason,
  ToolHistoricalResultIssue,
  Usage,
  Cost,
  UsageCost,
  CostReader,
  // Tools
  ToolDefinition,
  HistoricalToolResultContext,
  ServerTool,
  ClientTool,
  Tool,
  ToolResolver,
  ToolContext,
  // Provider
  Provider,
  ProviderRequest,
  ProviderEvent,
  ReasoningEffort,
  ResponseFormat,
  // Store
  StoreEntry,
  AppendOptions,
  SessionStore,
  // Compaction
  Compaction,
  CompactionReason,
  CompactionReport,
  SummarySettings,
  CompactContext,
  CompactOptions,
  CompactResult,
  CompactDoneReason,
  CompactEvent,
  CompactLoop,
} from "./types.js";

export { estimateCost, RequestBlockedError, RequestHookError, withRequestHooks } from "./ai/index.js";
export type { Pricing, UsageEstimate, RequestHooks, BeforeRequestResult, BeforeRequestContext, AfterRequestContext, RequestKind, ProviderInfo } from "./ai/index.js";
