import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import {
  RpcClient,
  type JsonAgentSessionEvent,
  type RpcClientOptions,
  type RpcSessionState,
} from "@earendil-works/pi-coding-agent";
import { asRpcClientLike, asRpcClientProcessHandle } from "./host-compat.ts";
import type {
  WorkerBackend,
  WorkerContextUsage,
  WorkerHistoryEntry,
  WorkerHistoryQuery,
  WorkerHistoryResult,
  WorkerHistoryToolCall,
  WorkerThinkingLevel,
} from "./types.ts";

export interface RuntimeModelInfo {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  thinkingLevels?: readonly string[];
  supportedThinkingLevels?: readonly string[];
}

/**
 * Stream a JSONL file line by line without loading the entire file into a single
 * V8 string (avoids V8's ~512MB 0x1fffffe8 string length limit on large sessions).
 */
export async function forEachJsonlLine(
  filePath: string,
  onLine: (trimmedLine: string) => void | Promise<void>,
): Promise<void> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  let streamError: unknown;
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  stream.once("error", (error) => {
    streamError = error;
    rl.close();
  });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      await onLine(trimmed);
    }
    if (streamError) throw streamError;
  } finally {
    rl.close();
    stream.destroy();
  }
}

export interface RpcSessionEntryLike {
  id?: string;
  type?: string;
  timestamp?: string | number;
  message?: unknown;
  [key: string]: unknown;
}

export interface RpcClientLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void;
  prompt(
    message: string,
    images?: unknown[],
    streamingBehavior?: "steer" | "followUp",
  ): Promise<string>;
  steer(message: string, images?: unknown[]): Promise<string>;
  followUp(message: string, images?: unknown[]): Promise<string>;
  abort(): Promise<void>;
  /** Clear queued steering and follow-up messages, returning their text. */
  clearQueue?(): Promise<{ steering: string[]; followUp: string[] }>;
  getState(): Promise<RpcSessionState>;
  getLastAssistantText(): Promise<string | null>;
  getMessages?(): Promise<unknown[]>;
  getEntries?(since?: string): Promise<{ entries: RpcSessionEntryLike[]; leafId: string | null }>;
  getStderr?(): string;
  /** Write a native extension_ui_response command to RPC stdin (no request id of its own). */
  respondToUi?(requestId: string, payload: UiResponsePayload): Promise<void>;
  setModel?(provider: string, modelId: string): Promise<{ provider: string; id: string }>;
  cycleModel?(): Promise<{
    model: { provider: string; id: string };
    thinkingLevel: WorkerThinkingLevel;
    isScoped: boolean;
  } | null>;
  getAvailableModels?(): Promise<RuntimeModelInfo[]>;
  setThinkingLevel?(level: WorkerThinkingLevel): Promise<void>;
  getAvailableThinkingLevels?(): Promise<WorkerThinkingLevel[]>;
  promptAndWait(
    message: string,
    images?: unknown[],
    timeout?: number,
  ): Promise<JsonAgentSessionEvent[]>;
  switchSession?(sessionPath: string): Promise<{ cancelled: boolean }>;
  /** Toggle Pi RPC's built-in blind auto-retry (`set_auto_retry`). */
  setAutoRetry?(enabled: boolean): Promise<void>;
}

export type UiResponsePayload =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true };

export interface RuntimeCapabilities {
  persistentProcess: boolean;
  liveSteer: boolean;
  hotModelSwitch: boolean;
  nativeToolTelemetry: boolean;
  interactiveAsk: boolean;
}

export interface RuntimeCapabilitiesDeclaration {
  backend: string;
  capabilities: RuntimeCapabilities;
}

export interface WorkerRuntimeAdapter {
  readonly backend: WorkerBackend;
  readonly capabilities: RuntimeCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void;
  prompt(
    message: string,
    images?: unknown[],
    streamingBehavior?: "steer" | "followUp",
  ): Promise<string>;
  steer(message: string, images?: unknown[]): Promise<string>;
  followUp(message: string, images?: unknown[]): Promise<string>;
  abort(): Promise<void>;
  /** Clear queued steering and follow-up messages, returning their text. */
  clearQueue?(): Promise<{ steering: string[]; followUp: string[] }>;
  getState(): Promise<RpcSessionState>;
  getLastAssistantText(): Promise<string | null>;
  getMessages?(): Promise<unknown[]>;
  getEntries?(): Promise<{ entries: RpcSessionEntryLike[]; leafId: string | null }>;
  getStderr?(): string;
  respondToUi(requestId: string, payload: UiResponsePayload): Promise<void>;
  setModel?(provider: string, modelId: string): Promise<{ provider: string; id: string }>;
  cycleModel?(): Promise<{
    model: { provider: string; id: string };
    thinkingLevel: WorkerThinkingLevel;
    isScoped: boolean;
  } | null>;
  getAvailableModels?(): Promise<RuntimeModelInfo[]>;
  setThinkingLevel?(level: WorkerThinkingLevel): Promise<void>;
  getAvailableThinkingLevels?(): Promise<WorkerThinkingLevel[]>;
  promptAndWait?(
    message: string,
    images?: unknown[],
    timeout?: number,
  ): Promise<JsonAgentSessionEvent[]>;
  getHistory?(query?: WorkerHistoryQuery): Promise<WorkerHistoryEntry[]>;
  switchSession?(sessionPath: string): Promise<{ cancelled: boolean }>;
  /** Optional backend-native conversation/session id (e.g. agy conversation_id). */
  getRemoteSessionId?(): string | undefined;
  /** Optional backend-computed context window usage. */
  getContextUsage?(): WorkerContextUsage | undefined;
  /** Optional live OS process id of the worker's runtime (used by the health probe). */
  getPid?(): number | undefined;
  /** Toggle Pi RPC's built-in blind auto-retry (`set_auto_retry`). */
  setAutoRetry?(enabled: boolean): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return numeric;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Extract the assistant message's reported output tokens from `message.usage.output`, if present. */
export function extractMessageOutputTokens(message: unknown): number | undefined {
  if (!isRecord(message) || !isRecord(message.usage)) return undefined;
  const output = message.usage.output;
  if (typeof output === "number" && Number.isFinite(output) && output >= 0) {
    return Math.round(output);
  }
  return undefined;
}

export function messageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!isRecord(message)) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "bashExecution" && typeof part.output === "string") return part.output;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function toolNamesFromMessage(message: unknown): string[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content
    .map((part) =>
      isRecord(part) && part.type === "toolCall" && typeof part.name === "string" ? part.name : "",
    )
    .filter(Boolean);
}

export function formatBytesOrChars(chars: number): string {
  if (chars >= 1024) return `${(chars / 1024).toFixed(1)}KB`;
  return `${chars} chars`;
}

export function formatToolArgSummary(args: unknown): string | undefined {
  if (!args) return undefined;
  if (typeof args === "string") return args.slice(0, 100);
  if (typeof args !== "object") return String(args).slice(0, 100);
  try {
    const entries = Object.entries(args as Record<string, unknown>);
    if (entries.length === 0) return undefined;
    const parts = entries.map(([k, v]) => {
      let valStr: string;
      if (typeof v === "string") valStr = v.length > 40 ? `${v.slice(0, 37)}...` : v;
      else if (typeof v === "number" || typeof v === "boolean") valStr = String(v);
      else valStr = JSON.stringify(v);
      if (valStr.length > 50) valStr = `${valStr.slice(0, 47)}...`;
      return `${k}=${valStr}`;
    });
    const summary = parts.join(" ");
    return summary.length > 120 ? `${summary.slice(0, 117)}...` : summary;
  } catch {
    return undefined;
  }
}

function extractToolCallsFromMessage(message: unknown): WorkerHistoryToolCall[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  const calls: WorkerHistoryToolCall[] = [];
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== "toolCall") continue;
    const name = typeof part.name === "string" ? part.name : "tool";
    const id = typeof part.id === "string" ? part.id : undefined;
    const rawArgs = isRecord(part.arguments)
      ? part.arguments
      : isRecord(part.args)
        ? part.args
        : undefined;
    const argSummary = formatToolArgSummary(rawArgs);
    calls.push({
      name,
      ...(id ? { id } : {}),
      ...(argSummary ? { argSummary } : {}),
    });
  }
  return calls;
}

function formatToolCallSkeletonBase(call: WorkerHistoryToolCall): string {
  return `[tool] ${call.name}${call.argSummary ? ` ${call.argSummary}` : ""}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripTrailingToolSkeleton(
  text: string,
  toolCalls: WorkerHistoryToolCall[],
): { stripped: boolean; body: string } {
  if (!text || toolCalls.length === 0) return { stripped: false, body: text };
  // Match only the exact trailing skeleton block generated for this entry's toolCalls
  // (with optional result-size and [error] suffixes), preserving any natural prose lines
  // that happen to start with "[tool] ".
  const pattern = toolCalls
    .map(
      (call) =>
        `${escapeRegExp(formatToolCallSkeletonBase(call))}(?: -> (?:\\d+(?:\\.\\d+)?KB|\\d+ chars))?(?: \\[error\\])?`,
    )
    .join("\\n");
  const match = new RegExp(`(?:^|\\n)(${pattern})$`).exec(text);
  if (!match) return { stripped: false, body: text };
  return { stripped: true, body: text.slice(0, match.index) };
}

export function historyEntryFromMessage(
  message: unknown,
  index: number,
  options: { id?: string; timestamp?: unknown; source?: "online" | "file" } = {},
): WorkerHistoryEntry | undefined {
  if (!isRecord(message)) return undefined;
  const role = typeof message.role === "string" ? message.role : "unknown";
  if (role === "system") return undefined;

  const toolCalls = role === "assistant" ? extractToolCallsFromMessage(message) : [];
  const toolName =
    typeof message.toolName === "string"
      ? message.toolName
      : role !== "assistant"
        ? toolNamesFromMessage(message)[0]
        : toolCalls[0]?.name;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  const isError =
    message.isError === true ||
    stopReason === "error" ||
    (role === "bashExecution" && typeof message.exitCode === "number" && message.exitCode !== 0);

  let text = messageText(message);
  if (role === "bashExecution" && typeof message.command === "string") {
    text = [`$ ${message.command}`, text].filter(Boolean).join("\n");
  }
  if (role === "assistant" && stopReason === "error" && typeof message.errorMessage === "string") {
    text = [text, `Error: ${message.errorMessage}`].filter(Boolean).join("\n");
  }
  if (role === "assistant" && toolCalls.length > 0) {
    const skeletonText = toolCalls.map(formatToolCallSkeletonBase).join("\n");
    text = text ? `${text}\n${skeletonText}` : skeletonText;
  }

  const timestamp = toTimestamp(options.timestamp ?? message.timestamp);
  return {
    index,
    ...(options.id ? { id: options.id } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    role,
    text,
    ...(stopReason ? { stopReason } : {}),
    ...(isError ? { isError: true } : {}),
    ...(toolName ? { toolName } : {}),
    ...(typeof message.toolCallId === "string" ? { toolCallId: message.toolCallId } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    source: options.source ?? "online",
  };
}

export function correlateToolResults(entries: WorkerHistoryEntry[]): WorkerHistoryEntry[] {
  const toolResults = new Map<string, { resultChars: number; isError: boolean }>();
  for (const entry of entries) {
    if (entry.role === "toolResult" || entry.role === "bashExecution") {
      const id = entry.toolCallId;
      if (id) {
        toolResults.set(id, {
          resultChars: entry.text.length,
          isError: Boolean(entry.isError),
        });
      }
    }
  }

  for (const entry of entries) {
    if (entry.role === "assistant" && entry.toolCalls && entry.toolCalls.length > 0) {
      let updatedSkeletons = false;
      const skeletonLines: string[] = [];
      for (const call of entry.toolCalls) {
        if (call.id && toolResults.has(call.id)) {
          const res = toolResults.get(call.id)!;
          call.resultChars = res.resultChars;
          if (res.isError) call.isError = true;
          updatedSkeletons = true;
        }
        const resStr = call.resultChars !== undefined ? ` -> ${formatBytesOrChars(call.resultChars)}` : "";
        const errStr = call.isError ? " [error]" : "";
        skeletonLines.push(`${formatToolCallSkeletonBase(call)}${resStr}${errStr}`);
      }
      const trailing = stripTrailingToolSkeleton(entry.text, entry.toolCalls);
      if (updatedSkeletons || !trailing.stripped) {
        const skeletonText = skeletonLines.join("\n");
        entry.text = trailing.body ? `${trailing.body}\n${skeletonText}` : skeletonText;
      }
    }
  }
  return entries;
}

export function parseSinceCursor(since: number | string | undefined): {
  timestamp?: number;
  entryId?: string;
} {
  if (typeof since === "number" && Number.isFinite(since)) return { timestamp: since };
  if (typeof since === "string") {
    const trimmed = since.trim();
    if (!trimmed) return {};
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return { timestamp: numeric };
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return { timestamp: parsed };
    return { entryId: trimmed };
  }
  return {};
}

export const DEFAULT_HISTORY_BUDGET_CHARS = 28_000;
export const DEFAULT_HISTORY_ENTRY_MAX_CHARS = 4_000;
export const MAX_SAFE_ENTRY_CHARS = 60_000;

export function truncateHistoryText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const markerTpl = "\n...[truncated chars]...\n";
  const budget = Math.max(20, maxChars - markerTpl.length - 10);
  const headChars = Math.max(1, Math.floor(budget * 0.4));
  const tailChars = Math.max(1, Math.floor(budget * 0.55));
  const truncatedChars = text.length - (headChars + tailChars);
  const truncatedText = `${text.slice(0, headChars)}\n...[truncated ${truncatedChars} chars]...\n${text.slice(text.length - tailChars)}`;
  return { text: truncatedText, truncated: true };
}

function entryMatchesGrep(entry: WorkerHistoryEntry, pattern: string): boolean {
  if (entry.text.toLowerCase().includes(pattern)) return true;
  if (entry.role.toLowerCase().includes(pattern)) return true;
  if (entry.toolName && entry.toolName.toLowerCase().includes(pattern)) return true;
  if (entry.id && entry.id.toLowerCase().includes(pattern)) return true;
  if (entry.toolCalls) {
    for (const tc of entry.toolCalls) {
      if (tc.name.toLowerCase().includes(pattern)) return true;
      if (tc.argSummary && tc.argSummary.toLowerCase().includes(pattern)) return true;
      if (tc.id && tc.id.toLowerCase().includes(pattern)) return true;
    }
  }
  return false;
}

export function filterHistory(
  entries: WorkerHistoryEntry[],
  query: WorkerHistoryQuery = {},
): WorkerHistoryResult {
  const totalCount = entries.length;

  // 0. Skeleton aggregation mode: keep all entries (including tools/bash) in-process
  // so formatWorkerHistorySkeleton computes exact composition & top-5 heavy tools
  // before redacting all raw body text.
  if (query.skeleton === true) {
    return {
      entries,
      totalCount,
      matchedCount: totalCount,
      hasMore: false,
      truncated: false,
      omittedEntryCount: 0,
    };
  }

  // 1. entryId precision lookup mode: bypass regular truncation up to 60k
  const targetId = typeof query.entryId === "string" ? query.entryId.trim() : "";
  if (targetId.length > 0) {
    const found =
      entries.find((e) => e.id === targetId) ??
      entries.find((e) => String(e.index) === targetId);
    if (!found) {
      return {
        entries: [],
        totalCount,
        matchedCount: 0,
        hasMore: false,
        truncated: false,
        budgetChars: MAX_SAFE_ENTRY_CHARS,
        omittedEntryCount: 0,
      };
    }
    const maxChars = MAX_SAFE_ENTRY_CHARS;
    const { text, truncated } = truncateHistoryText(found.text, maxChars);
    const entry: WorkerHistoryEntry = { ...found, text };
    return {
      entries: [entry],
      totalCount,
      matchedCount: 1,
      hasMore: false,
      truncated,
      budgetChars: MAX_SAFE_ENTRY_CHARS,
      omittedEntryCount: 0,
    };
  }

  // 2. Filter by role, onlyErrors, includeTools, grep
  const role = query.role ?? "all";
  const includeTools = query.includeTools === true;
  const grepPattern = query.grep?.trim().toLowerCase();

  const matched = entries.filter((entry) => {
    if (query.onlyErrors === true && entry.isError !== true) return false;
    const isPureToolEntry =
      entry.role === "toolResult" ||
      entry.role === "bashExecution";
    if (!includeTools && isPureToolEntry) return false;
    if (role === "error") {
      if (entry.isError !== true) return false;
    } else if (role === "tool") {
      const isTool =
        isPureToolEntry ||
        (entry.toolCalls !== undefined && entry.toolCalls.length > 0) ||
        (entry.role !== "assistant" && Boolean(entry.toolName));
      if (!isTool) return false;
    } else if (role === "bash") {
      if (entry.role !== "bashExecution") return false;
    } else if (role !== "all" && entry.role !== role) {
      return false;
    }
    if (grepPattern && !entryMatchesGrep(entry, grepPattern)) return false;
    return true;
  });

  const matchedCount = matched.length;

  // 3. Pagination & cursor
  const offset = Math.max(0, Math.floor(query.offset ?? 0));
  const limit = Math.max(1, Math.min(500, Math.floor(query.limit ?? 20)));
  const cursor = parseSinceCursor(query.since);
  const hasCursor = cursor.timestamp !== undefined || Boolean(cursor.entryId);

  let paged: WorkerHistoryEntry[];
  let initialHasMore = false;

  if (query.tail === true && query.offset === undefined && !hasCursor) {
    paged = matched.slice(Math.max(0, matched.length - limit));
    initialHasMore = matched.length > limit;
  } else {
    let startIndex = 0;
    if (cursor.timestamp !== undefined) {
      const first = matched.findIndex(
        (entry) => entry.timestamp !== undefined && entry.timestamp >= cursor.timestamp!,
      );
      startIndex = first === -1 ? matched.length : first;
    } else if (cursor.entryId) {
      const first = matched.findIndex((entry) => entry.id === cursor.entryId);
      startIndex = first === -1 ? 0 : first + 1;
    }
    paged = matched.slice(startIndex + offset, startIndex + offset + limit);
    initialHasMore = startIndex + offset + limit < matched.length;
  }

  // 4. Single-entry truncation
  const allowRaw =
    query.raw === true &&
    typeof query.limit === "number" &&
    Number.isFinite(query.limit) &&
    query.limit >= 1 &&
    query.limit <= 3;
  const maxEntryChars = allowRaw ? MAX_SAFE_ENTRY_CHARS : DEFAULT_HISTORY_ENTRY_MAX_CHARS;
  let anyEntryTruncated = false;

  const truncatedEntries: WorkerHistoryEntry[] = paged.map((entry) => {
    const { text, truncated } = truncateHistoryText(entry.text, maxEntryChars);
    if (truncated) anyEntryTruncated = true;
    return { ...entry, text };
  });

  // 5. Total budget enforcement (DEFAULT_HISTORY_BUDGET_CHARS = 28_000)
  const budgetChars = DEFAULT_HISTORY_BUDGET_CHARS;
  let totalChars = 0;
  for (const entry of truncatedEntries) {
    totalChars += entry.text.length;
  }

  if (totalChars <= budgetChars) {
    return {
      entries: truncatedEntries,
      totalCount,
      matchedCount,
      hasMore: initialHasMore,
      truncated: anyEntryTruncated,
      budgetChars,
      omittedEntryCount: 0,
    };
  }

  // Over budget: retain entries closest to query end
  let budgetOmitted = 0;
  let retained: WorkerHistoryEntry[];

  if (query.tail === true) {
    // Keep from tail (newest)
    retained = [];
    let currentBudget = 0;
    for (let i = truncatedEntries.length - 1; i >= 0; i--) {
      const entry = truncatedEntries[i]!;
      if (retained.length > 0 && currentBudget + entry.text.length > budgetChars) {
        budgetOmitted = i + 1;
        break;
      }
      retained.unshift(entry);
      currentBudget += entry.text.length;
    }
  } else {
    // Keep from head (earliest)
    retained = [];
    let currentBudget = 0;
    for (let i = 0; i < truncatedEntries.length; i++) {
      const entry = truncatedEntries[i]!;
      if (retained.length > 0 && currentBudget + entry.text.length > budgetChars) {
        budgetOmitted = truncatedEntries.length - i;
        break;
      }
      retained.push(entry);
      currentBudget += entry.text.length;
    }
  }

  return {
    entries: retained,
    totalCount,
    matchedCount,
    hasMore: initialHasMore || budgetOmitted > 0,
    truncated: true,
    budgetChars,
    omittedEntryCount: budgetOmitted,
  };
}

export function filterHistoryEntries(
  entries: WorkerHistoryEntry[],
  query: WorkerHistoryQuery = {},
): WorkerHistoryEntry[] {
  const result = filterHistory(entries, query);
  const arr = [...result.entries] as WorkerHistoryEntry[] & WorkerHistoryResult;
  Object.assign(arr, {
    entries: result.entries,
    totalCount: result.totalCount,
    matchedCount: result.matchedCount,
    hasMore: result.hasMore,
    truncated: result.truncated,
    budgetChars: result.budgetChars,
    omittedEntryCount: result.omittedEntryCount,
  });
  return arr;
}

export function createPiRpcAdapter(client: RpcClientLike): WorkerRuntimeAdapter {
  return new PiRpcAdapter(client);
}

/** Default runtime adapter: long-lived Pi process over the native JSON-RPC protocol. */
export class PiRpcAdapter implements WorkerRuntimeAdapter {
  readonly backend = "pi-rpc" as const;
  readonly capabilities: RuntimeCapabilities = {
    persistentProcess: true,
    liveSteer: true,
    hotModelSwitch: true,
    nativeToolTelemetry: true,
    interactiveAsk: true,
  };

  constructor(private readonly client: RpcClientLike) {}

  start(): Promise<void> {
    return this.client.start();
  }

  stop(): Promise<void> {
    return this.client.stop();
  }

  onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void {
    return this.client.onEvent(listener);
  }

  prompt(
    message: string,
    images?: unknown[],
    streamingBehavior?: "steer" | "followUp",
  ): Promise<string> {
    return this.client.prompt(message, images, streamingBehavior);
  }

  steer(message: string, images?: unknown[]): Promise<string> {
    return this.client.steer(message, images);
  }

  followUp(message: string, images?: unknown[]): Promise<string> {
    return this.client.followUp(message, images);
  }

  abort(): Promise<void> {
    return this.client.abort();
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    if (!this.client.clearQueue) {
      return { steering: [], followUp: [] };
    }
    return this.client.clearQueue();
  }

  getState(): Promise<RpcSessionState> {
    return this.client.getState();
  }

  getLastAssistantText(): Promise<string | null> {
    return this.client.getLastAssistantText();
  }

  getMessages(): Promise<unknown[]> {
    return this.client.getMessages ? this.client.getMessages() : Promise.resolve([]);
  }

  getEntries(): Promise<{ entries: RpcSessionEntryLike[]; leafId: string | null }> {
    return this.client.getEntries
      ? this.client.getEntries()
      : Promise.resolve({ entries: [], leafId: null });
  }

  getStderr(): string {
    return this.client.getStderr?.() ?? "";
  }

  async respondToUi(requestId: string, payload: UiResponsePayload): Promise<void> {
    if (this.client.respondToUi) {
      await this.client.respondToUi(requestId, payload);
      return;
    }
    // RpcClient.send() always allocates a request id and waits for a response, which
    // would time out for UI answers. Write the native command directly to its stdin.
    const processHandle = asRpcClientProcessHandle(this.client)?.process;
    const stdin = processHandle?.stdin;
    if (!stdin || stdin.destroyed === true || !stdin.writable) {
      throw new Error("Pi RPC stdin is not available for extension_ui_response");
    }
    const line = `${JSON.stringify({ type: "extension_ui_response", id: requestId, ...payload })}\n`;
    await new Promise<void>((resolve, reject) => {
      stdin.write(line, (error?: Error | null) => (error ? reject(error) : resolve()));
    });
  }

  setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    if (!this.client.setModel) throw new Error("Pi RPC client does not support setModel");
    return this.client.setModel(provider, modelId);
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    if (!this.client.setAutoRetry) throw new Error("Pi RPC client does not support setAutoRetry");
    await this.client.setAutoRetry(enabled);
  }

  getPid(): number | undefined {
    const handle = asRpcClientProcessHandle(this.client)?.process;
    const pid = handle?.pid;
    return typeof pid === "number" && Number.isFinite(pid) && pid > 0 ? pid : undefined;
  }

  cycleModel(): Promise<{
    model: { provider: string; id: string };
    thinkingLevel: WorkerThinkingLevel;
    isScoped: boolean;
  } | null> {
    if (!this.client.cycleModel) throw new Error("Pi RPC client does not support cycleModel");
    return this.client.cycleModel();
  }

  getAvailableModels(): Promise<RuntimeModelInfo[]> {
    if (!this.client.getAvailableModels) {
      throw new Error("Pi RPC client does not support getAvailableModels");
    }
    return this.client.getAvailableModels();
  }

  setThinkingLevel(level: WorkerThinkingLevel): Promise<void> {
    if (!this.client.setThinkingLevel) {
      throw new Error("Pi RPC client does not support setThinkingLevel");
    }
    return this.client.setThinkingLevel(level);
  }

  getAvailableThinkingLevels(): Promise<WorkerThinkingLevel[]> {
    if (!this.client.getAvailableThinkingLevels) {
      throw new Error("Pi RPC client does not support getAvailableThinkingLevels");
    }
    return this.client.getAvailableThinkingLevels();
  }

  promptAndWait(
    message: string,
    images?: unknown[],
    timeout?: number,
  ): Promise<JsonAgentSessionEvent[]> {
    if (!this.client.promptAndWait) {
      return Promise.resolve([]);
    }
    return this.client.promptAndWait(message, images, timeout);
  }

  async getHistory(query: WorkerHistoryQuery = {}): Promise<WorkerHistoryEntry[]> {
    const cursor = parseSinceCursor(query.since);
    const messages = await this.getMessages();
    const messageEntries = messages
      .map((message, index) => historyEntryFromMessage(message, index, { source: "online" }))
      .filter((entry): entry is WorkerHistoryEntry => Boolean(entry));
    const hasMessageTimestamps = messageEntries.some((entry) => entry.timestamp !== undefined);

    const entriesWithTimestamps = async (): Promise<WorkerHistoryEntry[] | undefined> => {
      if (!this.client.getEntries) return undefined;
      const { entries } = await this.client.getEntries();
      if (entries.length === 0) return undefined;
      if (cursor.timestamp !== undefined && !entries.some((entry) => toTimestamp(entry.timestamp) !== undefined)) {
        return undefined;
      }
      return entries
        .filter((entry) => entry.type === "message" || isRecord(entry.message))
        .map((entry, index) =>
          historyEntryFromMessage(entry.message, index, {
            id: entry.id,
            timestamp: entry.timestamp,
            source: "online",
          }),
        )
        .filter((entry): entry is WorkerHistoryEntry => Boolean(entry));
    };

    if (query.entryId) {
      const mapped = await entriesWithTimestamps();
      if (mapped) return filterHistoryEntries(correlateToolResults(mapped), query);
    }
    if (cursor.entryId) {
      // Entry-id cursors need the session entry ids from getEntries.
      const mapped = await entriesWithTimestamps();
      if (mapped) return filterHistoryEntries(correlateToolResults(mapped), query);
    } else if (cursor.timestamp !== undefined && !hasMessageTimestamps) {
      // getMessages in RPC mode often drops timestamps; getEntries keeps them.
      const mapped = await entriesWithTimestamps();
      if (mapped) return filterHistoryEntries(correlateToolResults(mapped), query);
    }

    return filterHistoryEntries(correlateToolResults(messageEntries), query);
  }

  async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
    if (!this.client.switchSession) {
      throw new Error("Underlying RpcClient does not support switchSession");
    }
    return this.client.switchSession(sessionPath);
  }
}

export function describeRuntime(adapter: WorkerRuntimeAdapter): RuntimeCapabilitiesDeclaration {
  return { backend: adapter.backend, capabilities: adapter.capabilities };
}

export function createDefaultClient(options: RpcClientOptions): RpcClientLike {
  return asRpcClientLike(new RpcClient(options));
}
