import { asRecord, extractMessageRecord } from "./record-guards.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  buildSessionProjection,
  type CustomEntry,
  type ExtensionContext,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
import { isIgnoredHoldQueueMessage, messageIdentitySignature } from "./message-identity.ts";
import {
  classifyToolResult,
  computeBranchRetentionSavings,
  extractPayloadText,
  isExternalUserMessage,
  shouldKeepTierAGrace,
} from "./tool-retention.ts";
import {
  HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_CONTEXT_UNFOLD_CUSTOM_TYPE,
  type ActiveFoldBatch,
  type ArchivableTaskInfo,
  type AtomicToolSpan,
  type BranchAnalysis,
  type ContextSlot,
  type PersistedFoldRange,
  type PersistedStubToolResult,
  type PersistedThinkingEvaporationAnchor,
  type ResolvedFoldRange,
  type SelfContextFoldData,
  type SelfContextUnfoldData,
  STUBBED_TOOL_RESULT_MARKER_KEY,
  type ToolRetentionOptions,
  type WorkingMemorySnapshot,
} from "./types.ts";

/** Fixed, resolution-agnostic image estimate. Keeps a sane constant instead of an absurd chars/4 value. */
export const IMAGE_TOKEN_ESTIMATE = 1200;

/** M10.6: cross-package bridge registry symbol (weakly read, zero cross-package imports). */
export const BRIDGE_ACTIVITY_SYMBOL = Symbol.for("pi.intersession.bridge.v1");

/** Matches a structured task header such as `[Task #T-ABC123]` in an external user message. */
const TASK_ID_HEADER_PATTERN = /\[Task\s*#(T-[A-Za-z0-9-]+|[A-Za-z0-9_-]+)\]/i;

/** M10.6: read-only task archive metadata exposed by the bridge registry (weak shape). */
export interface TaskArchiveMetadataLike {
  taskId?: string;
  isTerminal?: boolean;
  status?: string;
  goal?: string;
  subworkers?: Array<{
    worker?: string;
    taskId?: string;
    status?: string;
    sessionFile?: string;
    artifactPath?: string;
  }>;
}

/** Weakly read `getTaskArchiveMetadata(taskId)` from the bridge registry; undefined when unavailable. */
export function readBridgeTaskArchiveMetadata(
  taskId: string,
): TaskArchiveMetadataLike | undefined {
  const id = typeof taskId === "string" ? taskId.trim() : "";
  if (!id) return undefined;
  const registry = (globalThis as Record<symbol, unknown>)[BRIDGE_ACTIVITY_SYMBOL];
  if (!registry || typeof registry !== "object") return undefined;
  const fn = (registry as { getTaskArchiveMetadata?: unknown }).getTaskArchiveMetadata;
  if (typeof fn !== "function") return undefined;
  try {
    const result = (fn as (taskId: string) => unknown).call(registry, id);
    return result && typeof result === "object" ? (result as TaskArchiveMetadataLike) : undefined;
  } catch {
    return undefined;
  }
}

/** M10.8: read-only subwave candidate shape exposed by the bridge registry (weak shape). */
export interface SubwaveArchiveCandidateLike extends TaskArchiveMetadataLike {
  taskId: string;
  worker?: string;
  parentTaskId?: string;
  dispatchedAt?: number;
  settledAt?: number;
  sessionFile?: string;
  artifactPath?: string;
}

/** Weakly read `getSubwaveArchiveCandidates(scope?)`; undefined when the SPI is absent. */
export function readBridgeSubwaveArchiveCandidates(
  scope?: { parentTaskId?: string; worker?: string; limit?: number },
): SubwaveArchiveCandidateLike[] | undefined {
  const registry = (globalThis as Record<symbol, unknown>)[BRIDGE_ACTIVITY_SYMBOL];
  if (!registry || typeof registry !== "object") return undefined;
  const fn = (registry as { getSubwaveArchiveCandidates?: unknown }).getSubwaveArchiveCandidates;
  if (typeof fn !== "function") return undefined;
  try {
    const result = (fn as (scope?: unknown) => unknown).call(registry, scope);
    if (!Array.isArray(result)) return undefined;
    return result.filter(
      (item): item is SubwaveArchiveCandidateLike =>
        Boolean(item && typeof item === "object" && typeof (item as Record<string, unknown>).taskId === "string"),
    );
  } catch {
    return undefined;
  }
}

/**
 * M10.8: synthetic subwave settlement wake-up prefixes.
 * Shared by the archive scanner, the wave-boundary detector and HUD token accounting.
 */
export const SUBWAVE_SETTLEMENT_PREFIXES = [
  "[Subworker Turn Settled]",
  "[Subworker Aborted]",
  "[Subworker Error]",
] as const;

const SUBWAVE_TURN_ID_PATTERN = /\[Turn\s*#[^\]]+\]/i;
const SUBWAVE_TERMINAL_STATUS_PATTERN = /\b(SETTLED|ERROR|FAILED|ABORTED)\b/i;

/** True when text starts with a synthetic subwave settlement wake-up header. */
export function isSubwaveSettlementText(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trimStart();
  for (const prefix of SUBWAVE_SETTLEMENT_PREFIXES) {
    if (trimmed.startsWith(prefix)) return true;
  }
  if (SUBWAVE_TURN_ID_PATTERN.test(trimmed)) {
    const headerEnd = trimmed.indexOf("]");
    const rest = headerEnd >= 0 ? trimmed.slice(headerEnd + 1) : trimmed;
    // Limit to the first few lines so an incidental status word later in a long body
    // does not turn an arbitrary [Turn #...] message into a settlement wake-up.
    if (SUBWAVE_TERMINAL_STATUS_PATTERN.test(rest.slice(0, 240))) return true;
  }
  return false;
}

/** Extract an explicit taskId embedded in a tool result / settlement wake-up text. */
export function extractSubwaveTaskIdFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const patterns = [
    /\btaskId\s*[:=]\s*["']?(T-[A-Za-z0-9-]+|[A-Za-z0-9_-]+)["']?/i,
    /\[Task\s*#(T-[A-Za-z0-9-]+|[A-Za-z0-9_-]+)\]/i,
    /\[Turn\s*#(T-[A-Za-z0-9-]+|[A-Za-z0-9_-]+)\]/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/**
 * Estimate token count for arbitrary text with a BPE-flavoured calibration.
 * - ASCII alphanumerics: ~4 chars/tok
 * - ASCII punctuation / code & JSON symbols: ~2.2 chars/tok (BPE splits these aggressively)
 * - Dense base64-like alnum runs (>=32 chars): ~2.2 chars/tok (poor compression)
 * - CJK / non-ASCII: ~1.5 chars/tok
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  let symbolChars = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) {
      nonAsciiChars++;
    } else if (
      (code >= 0x21 && code <= 0x2f) ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7e)
    ) {
      symbolChars++;
    } else {
      asciiChars++;
    }
  }

  // Re-classify long base64-like mixed runs out of the cheap ASCII bucket.
  // Homogeneous runs (e.g. "aaaa....") tokenize cheaply and are NOT dense.
  const denseRuns = text.match(/[A-Za-z0-9+/=_-]{32,}/g) ?? [];
  let denseChars = 0;
  for (const run of denseRuns) {
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run)) {
      denseChars += run.length;
    }
  }
  const denseBudget = Math.min(denseChars, asciiChars);
  asciiChars -= denseBudget;

  const tokens = asciiChars / 4 + symbolChars / 2.2 + denseBudget / 2.2 + nonAsciiChars / 1.5;
  return Math.max(1, Math.ceil(tokens));
}

/** Render a compact tool argument string for outline previews. */
function compactArg(value: unknown, max = 70): string {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim().slice(0, max);
  try {
    const json = JSON.stringify(value);
    return (json ?? "").replace(/\s+/g, " ").slice(0, max);
  } catch {
    return "[unserializable]";
  }
}

/**
 * Compact one-line tool call descriptor with the argument shape a reader actually needs:
 * read -> path + line range, edit/write -> path, bash -> leading command, grep/find -> pattern + path.
 */
export function formatToolCallCompact(name: string, args: unknown): string {
  const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const path = typeof a.path === "string" ? a.path : typeof a.file === "string" ? a.file : "";
  const tool = name || "tool";
  switch (tool.toLowerCase()) {
    case "read": {
      const offset = a.offset === undefined ? undefined : Number(a.offset);
      const limit = a.limit === undefined ? undefined : Number(a.limit);
      const line = offset !== undefined && Number.isFinite(offset)
        ? ` L${offset}${limit !== undefined && Number.isFinite(limit) ? `-${offset + limit - 1}` : ""}`
        : "";
      return `${tool}(${path}${line})`;
    }
    case "edit":
    case "write":
    case "apply_patch":
      return `${tool}(${path})`;
    case "bash":
    case "shell":
      return `${tool}(${compactArg(a.command ?? a.cmd, 70)})`;
    case "grep":
    case "find": {
      const pattern = a.pattern ?? a.query ?? a.glob;
      const pat = pattern === undefined ? "" : `/${compactArg(pattern, 40)}/ `;
      return `${tool}(${pat}${path})`;
    }
    default:
      return `${tool}(${compactArg(a, 70)})`;
  }
}

/** First sentence of a text body, bounded so a long paragraph cannot dominate the outline. */
function firstSentence(text: string, max = 120): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const match = normalized.match(/[\s\S]*?[.!?。！？](?:\s|$)/);
  const sentence = (match?.[0] ?? normalized).trim();
  return sentence.length > max ? `${sentence.slice(0, Math.max(1, max - 3))}...` : sentence;
}

/**
 * Extract flattened plain text from an AgentMessage for token estimation and snippet generation.
 * `forPreview` de-emphasises reasoning: assistant previews use the final text body first, then
 * tool calls, and only fall back to thinking when neither is present. Token estimation keeps the
 * full block set so reasoning tokens are still counted.
 */
export function extractMessageText(message: AgentMessage, forPreview = false): string {
  const m = extractMessageRecord(message);
  const role = typeof m.role === "string" ? m.role : "unknown";

  if (role === "bashExecution") {
    const cmd = typeof m.command === "string" ? m.command : "";
    const out = typeof m.output === "string" ? m.output : "";
    return `bash: ${cmd} ${out}`.trim();
  }

  if (role === "branchSummary" || role === "compactionSummary") {
    return typeof m.summary === "string" ? m.summary : "";
  }

  const content = m.content;
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    const texts: string[] = [];
    const toolCalls: string[] = [];
    const thinkings: string[] = [];
    const images: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        texts.push(b.text);
      } else if (b.type === "thinking" && typeof b.thinking === "string") {
        thinkings.push(b.thinking);
      } else if (b.type === "toolCall") {
        const name = typeof b.name === "string" ? b.name : "tool";
        if (forPreview) {
          toolCalls.push(formatToolCallCompact(name, b.arguments));
        } else {
          let argsStr = "";
          try {
            argsStr = b.arguments !== undefined ? JSON.stringify(b.arguments) : "";
          } catch {
            argsStr = "[unserializable]";
          }
          toolCalls.push(`[call ${name}(${argsStr})]`);
        }
      } else if (b.type === "image") {
        images.push("[image]");
      }
    }

    if (forPreview && role === "assistant") {
      const body = texts.length > 0 ? firstSentence(texts[texts.length - 1]) : "";
      const calls = toolCalls.length > 0 ? `[calls: ${toolCalls.slice(0, 6).join(", ")}${toolCalls.length > 6 ? `, +${toolCalls.length - 6}` : ""}]` : "";
      if (body && calls) return `${body} ${calls}`;
      if (body) return body;
      if (calls) return calls;
      // No body and no tool call: only now surface a bounded thinking digest.
      return thinkings.length > 0 ? `[thinking] ${firstSentence(thinkings[thinkings.length - 1])}` : "";
    }

    // Full mode (token estimation): keep every block; reasoning is placed last.
    return [...texts, ...toolCalls, ...images, ...thinkings].join(" ");
  }

  return "";
}

/** Estimate tokens for an AgentMessage (including a fixed overhead for images). */
export function estimateMessageTokens(message: AgentMessage): number {
  const m = extractMessageRecord(message);
  let imageTokens = 0;
  if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (block && typeof block === "object" && (block as Record<string, unknown>).type === "image") {
        imageTokens += IMAGE_TOKEN_ESTIMATE;
      }
    }
  }
  return estimateTextTokens(extractMessageText(message)) + imageTokens;
}

/** Build a compact single-line preview snippet. */
export function toSingleLineSnippet(raw: string, maxChars = 190): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "(empty)";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 3))}...`;
}

function getToolCallsFromAssistantMessage(message: AgentMessage): Array<{ id: string; name: string }> {
  const m = extractMessageRecord(message);
  if (m.role !== "assistant" || !Array.isArray(m.content)) return [];
  const calls: Array<{ id: string; name: string }> = [];
  for (const block of m.content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (b.type === "toolCall" && typeof b.id === "string") {
        calls.push({
          id: b.id,
          name: typeof b.name === "string" ? b.name : "unknown",
        });
      }
    }
  }
  return calls;
}

function extractRoleLabel(entry: SessionEntry, messages: AgentMessage[]): string {
  if (entry.type === "message") {
    const msg = extractMessageRecord(entry.message);
    const role = typeof msg.role === "string" ? msg.role : "message";
    if (role === "assistant") {
      const calls = getToolCallsFromAssistantMessage(entry.message);
      if (calls.length > 0) {
        const uniqueNames = Array.from(new Set(calls.map((c) => c.name)));
        const shown = uniqueNames.slice(0, 3).join(", ");
        const suffix = uniqueNames.length > 3 ? `, +${uniqueNames.length - 3}` : "";
        return `assistant(toolCall: ${shown}${suffix})`;
      }
      return "assistant";
    }
    if (role === "toolResult") {
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const errSuffix = msg.isError === true ? ":error" : "";
      return `toolResult(${toolName}${errSuffix})`;
    }
    return role;
  }
  if (entry.type === "custom_message") {
    return `custom(${entry.customType})`;
  }
  if (entry.type === "branch_summary") {
    return "branchSummary";
  }
  if (entry.type === "compaction") {
    return "compactionSummary";
  }
  if (messages.length > 0) {
    return String(extractMessageRecord(messages[0]).role ?? entry.type);
  }
  return entry.type;
}

/** True when the entry is a hold-and-prepend queue bookkeeping entry (ignored by self-compaction). */
export function isIgnoredHoldQueueEntry(entry: SessionEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.type === "custom") return entry.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE;
  if (entry.type === "custom_message") return entry.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE;
  return false;
}

/** Obtain the canonical compaction-aware projection entries from SessionManager (with fallback for minimal mocks). */
export function getProjectedEntries(sessionManager: ReadonlySessionManager): ProjectedSessionEntry[] {
  if (typeof sessionManager.buildSessionProjection === "function") {
    return sessionManager.buildSessionProjection().entries;
  }
  const branch = sessionManager.getBranch();
  const leafId = typeof sessionManager.getLeafId === "function" ? sessionManager.getLeafId() : undefined;
  return buildSessionProjection(branch, leafId).entries;
}

function isSelfContextFoldData(data: unknown): data is SelfContextFoldData {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return (
    typeof d.batchId === "string" &&
    typeof d.createdAt === "string" &&
    Array.isArray(d.ranges)
  );
}

function isSelfContextUnfoldData(data: unknown): data is SelfContextUnfoldData {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return typeof d.target === "string" || Array.isArray(d.unfoldedBatchIds);
}

function isPersistedThinkingEvaporationAnchor(
  value: unknown,
): value is PersistedThinkingEvaporationAnchor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.keepRecentAssistantTurns === "number" &&
    Number.isFinite(v.keepRecentAssistantTurns) &&
    v.keepRecentAssistantTurns > 0 &&
    typeof v.keepFromEntryId === "string" &&
    v.keepFromEntryId.length > 0 &&
    typeof v.cutoffEntryId === "string" &&
    v.cutoffEntryId.length > 0 &&
    (v.taskStartEntryId === undefined || typeof v.taskStartEntryId === "string")
  );
}

/**
 * Replay self-context-fold and self-context-unfold entries along the active branch
 * to compute the active batches and effective disjoint fold ranges.
 */
export function resolveActiveFolds(
  branch: SessionEntry[],
  indexById: Map<string, number>,
): { activeBatches: ActiveFoldBatch[]; effectiveRanges: ResolvedFoldRange[] } {
  const activeBatches: ActiveFoldBatch[] = [];

  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    const customEntry = entry as CustomEntry;
    if (customEntry.customType === HOLD_PREPEND_QUEUE_CUSTOM_TYPE) continue;
    if (customEntry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE && isSelfContextFoldData(customEntry.data)) {
      const data = customEntry.data;
      activeBatches.push({
        batchId: data.batchId,
        createdAt: data.createdAt,
        induction: typeof data.induction === "string" ? data.induction : "",
        currentGoal: typeof data.currentGoal === "string" ? data.currentGoal : undefined,
        ranges: data.ranges.filter(
          (r): r is PersistedFoldRange =>
            Boolean(
              r &&
                typeof r.startId === "string" &&
                typeof r.endId === "string" &&
                typeof r.summary === "string",
            ),
        ),
        stubToolResults: Array.isArray(data.stubToolResults)
          ? data.stubToolResults.filter(
              (s): s is PersistedStubToolResult =>
                Boolean(s && typeof s.entryId === "string" && typeof s.summary === "string"),
            )
          : [],
        ...(isPersistedThinkingEvaporationAnchor(data.thinkingEvaporation)
          ? { thinkingEvaporation: data.thinkingEvaporation }
          : {}),
      });
    } else if (
      customEntry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE &&
      isSelfContextUnfoldData(customEntry.data)
    ) {
      const data = customEntry.data;
      if (data.target === "all") {
        activeBatches.length = 0;
      } else if (data.target === "last") {
        activeBatches.pop();
      } else if (Array.isArray(data.unfoldedBatchIds) && data.unfoldedBatchIds.length > 0) {
        const removeSet = new Set(data.unfoldedBatchIds);
        for (let i = activeBatches.length - 1; i >= 0; i--) {
          if (removeSet.has(activeBatches[i].batchId)) {
            activeBatches.splice(i, 1);
          }
        }
      } else if (typeof data.target === "string") {
        const idx = activeBatches.findIndex((b) => b.batchId === data.target);
        if (idx >= 0) {
          activeBatches.splice(idx, 1);
        }
      }
    }
  }

  // Merge ranges in chronological order: later folds supersede any earlier overlapping folds.
  const effective: ResolvedFoldRange[] = [];
  for (const batch of activeBatches) {
    const createdAtMs = Date.parse(batch.createdAt) || Date.now();
    for (const r of batch.ranges) {
      const rawStart = indexById.get(r.startId);
      const rawEnd = indexById.get(r.endId);
      if (rawStart === undefined || rawEnd === undefined) {
        // Range refers to entries outside the active compaction window; skip safely.
        continue;
      }
      const startIndex = Math.min(rawStart, rawEnd);
      const endIndex = Math.max(rawStart, rawEnd);

      // Remove any earlier effective range overlapped by this newer fold range.
      for (let i = effective.length - 1; i >= 0; i--) {
        const existing = effective[i];
        if (existing.startIndex <= endIndex && existing.endIndex >= startIndex) {
          effective.splice(i, 1);
        }
      }

      effective.push({
        batchId: batch.batchId,
        createdAt: batch.createdAt,
        createdAtMs,
        startId: startIndex === rawStart ? r.startId : r.endId,
        endId: endIndex === rawEnd ? r.endId : r.startId,
        startIndex,
        endIndex,
        summary: r.summary,
        label: r.label,
        originalEntryCount:
          typeof r.originalEntryCount === "number" && r.originalEntryCount > 0
            ? r.originalEntryCount
            : endIndex - startIndex + 1,
        originalTokens: typeof r.originalTokens === "number" ? r.originalTokens : 0,
        summaryTokens:
          typeof r.summaryTokens === "number" && r.summaryTokens > 0
            ? r.summaryTokens
            : estimateTextTokens(r.summary),
      });
    }
  }

  effective.sort((a, b) => a.startIndex - b.startIndex);
  return { activeBatches, effectiveRanges: effective };
}

/** Detect atomic [assistant(toolCall) .. matching toolResult] spans, paired strictly by toolCallId. */
function detectAtomicToolSpans(slots: ContextSlot[]): AtomicToolSpan[] {
  const spans: AtomicToolSpan[] = [];

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot.entry.type !== "message") continue;
    const toolCalls = getToolCallsFromAssistantMessage(slot.entry.message);
    if (toolCalls.length === 0) continue;

    const callIds = new Set(toolCalls.map((c) => c.id));
    let endIndex = i;
    const matchedCallIds = new Set<string>();

    for (let j = i + 1; j < slots.length; j++) {
      const candidate = slots[j];
      // Non-dialog custom injections (custom_message / role === "custom") are passive
      // context interleaved by earlier extensions: they must not prematurely close the
      // tool-call span or mark it unclosed. Real dialog boundaries (user, assistant,
      // branch_summary, compactionSummary, ...) still terminate the scan.
      if (isCustomContextEntry(candidate.entry)) continue;
      if (candidate.entry.type !== "message") break;
      const msg = extractMessageRecord(candidate.entry.message);
      if (msg.role !== "toolResult") break;
      const resultCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      // Pair by toolCallId only: never swallow an unrelated (or orphaned) toolResult.
      if (!resultCallId || !callIds.has(resultCallId)) break;
      matchedCallIds.add(resultCallId);
      endIndex = j;
    }

    const span: AtomicToolSpan = {
      startIndex: i,
      endIndex,
      assistantEntryId: slot.entry.id,
      lastEntryId: slots[endIndex].entry.id,
      toolNames: Array.from(new Set(toolCalls.map((c) => c.name))),
      toolCallIds: toolCalls.map((c) => c.id),
      closed: matchedCallIds.size === callIds.size,
    };
    spans.push(span);
    for (let k = i; k <= endIndex; k++) {
      slots[k].atomicSpan = span;
    }
  }

  return spans;
}

/** Extract the `details` object carried by a custom_message entry / role === "custom" message. */
function getCustomDetails(entry: SessionEntry): Record<string, unknown> | undefined {
  const raw =
    entry.type === "message"
      ? extractMessageRecord(entry.message).details
      : entry.type === "custom_message"
        ? entry.details
        : undefined;
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
}

/** Extract the `display` flag for a custom_message entry / role === "custom" message. */
function getCustomDisplay(entry: SessionEntry): boolean | undefined {
  if (entry.type === "custom_message") return entry.display;
  if (entry.type === "message" && entry.message.role === "custom") {
    const display = extractMessageRecord(entry.message).display;
    return typeof display === "boolean" ? display : undefined;
  }
  return undefined;
}

/** Whether an entry is a custom injection (entry or message form). */
function isCustomContextEntry(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" ||
    (entry.type === "message" && entry.message.role === "custom")
  );
}

/** Whether an entry is a real user message. */
function isUserMessageEntry(entry: SessionEntry): boolean {
  return entry.type === "message" && entry.message.role === "user";
}

/**
 * Entries that cannot separate a custom injection from the user message that triggered it:
 * other custom injections and non-dialog session metadata. An assistant / toolResult /
 * system / summary entry does separate turns.
 */
function isSameTurnMetadataEntry(entry: SessionEntry): boolean {
  if (entry.type === "custom_message" || entry.type === "custom") return true;
  if (
    entry.type === "thinking_level_change" ||
    entry.type === "model_change" ||
    entry.type === "usage" ||
    entry.type === "label" ||
    entry.type === "session_info" ||
    entry.type === "context_edit"
  ) {
    return true;
  }
  return false;
}

/**
 * Find a user message directly preceding a custom turn entry with no dialog message in between.
 * Hidden context injections and metadata sitting between them belong to the same active turn.
 */
function findPrecedingUserForCustomTurn(slots: ContextSlot[], customIndex: number): number | undefined {
  for (let j = customIndex - 1; j >= 0; j--) {
    const entry = slots[j].entry;
    if (isUserMessageEntry(entry)) return j;
    if (isSameTurnMetadataEntry(entry)) continue;
    return undefined;
  }
  return undefined;
}

/**
 * M9.7: classify anchor entries over the unfolded message tree.
 * Only the latest (active) `[TASK-PROMPT]` / `[Task #<id>]` entry gets default anchor
 * protection; earlier settled task prompts stay foldable. Explicit `[ANCHOR]` tags and
 * short decisive instructions remain protected. Folded slices are excluded from the scan.
 */
function applyAnchorClassification(
  slots: ContextSlot[],
  effectiveRanges: ResolvedFoldRange[],
  options?: ToolRetentionOptions,
): string[] {
  const isFolded = (index: number): boolean =>
    effectiveRanges.some((r) => index >= r.startIndex && index <= r.endIndex);

  const slotText = (slot: ContextSlot): string => {
    const raw = asRecord(asRecord(slot.entry)?.message)?.content;
    const userMsg = asRecord(slot.entry)?.message as AgentMessage | undefined;
    return typeof raw === "string" ? raw : userMsg ? extractMessageText(userMsg, true) : "";
  };

  const isExternalUserSlot = (slot: ContextSlot): boolean =>
    isUserMessageEntry(slot.entry) &&
    slot.visibleMessages.some((m) => isExternalUserMessage(m, options));

  const lastTaskPromptIdx = slots.reduce<number | undefined>((last, slot) => {
    if (slot.isSystemEntry || isFolded(slot.index)) return last;
    if (!isExternalUserSlot(slot)) return last;
    return /\[TASK-PROMPT\]|\[Task\s*#/i.test(slotText(slot)) ? slot.index : last;
  }, undefined);

  for (const slot of slots) {
    if (slot.isSystemEntry || isFolded(slot.index) || !isExternalUserSlot(slot)) continue;
    const text = slotText(slot);
    if (slot.index === lastTaskPromptIdx) {
      slot.anchorKind = "task-prompt";
    } else if (
      /\[ANCHOR\]/.test(text) ||
      (text.length <= 240 &&
        // Bilingual union (additive only): keep all Chinese keywords and expand English decision/red-line keywords.
        /拍板|全盘|最终决定|决定采用|采用方案|明确裁决|最终裁决|务必遵守|hard constraint|final decision|must remain|final ruling|decision adopted|red line|redline|non-negotiable|must not modify|critical constraint|immutable section|hard red line/i.test(text))
    ) {
      slot.anchorKind = "task-instruction";
    }
  }

  return slots.filter((s) => s.anchorKind).map((s) => s.entry.id);
}

/** File paths touched by read/edit/write tool calls in an assistant entry (for SUPERSEDED flags). */
function getToolPaths(entry: SessionEntry): string[] {
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  const content = entry.message.content;
  if (!Array.isArray(content)) return [];
  const paths: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = extractMessageRecord(block);
    if (b.type !== "toolCall") continue;
    const name = typeof b.name === "string" ? b.name.toLowerCase() : "";
    if (name !== "read" && name !== "edit" && name !== "write" && name !== "apply_patch") continue;
    const args = b.arguments && typeof b.arguments === "object" ? (b.arguments as Record<string, unknown>) : {};
    const p = typeof args.path === "string" ? args.path : typeof args.file === "string" ? args.file : "";
    if (p) paths.push(p);
  }
  return paths;
}

/** Whether a message carries the physical `details.piStubbedToolResult` bake marker. */
function hasBakedStub(entry: SessionEntry): boolean {
  const raw =
    entry.type === "message"
      ? extractMessageRecord(entry.message).details
      : entry.type === "custom_message"
        ? entry.details
        : undefined;
  return Boolean(raw && typeof raw === "object" && STUBBED_TOOL_RESULT_MARKER_KEY in (raw as object));
}

/**
 * Locate the latest real active task start slot index: the newest external `user` message
 * (including `[TASK-PROMPT]` / `[Task #<id>]`, excluding synthetic host notices) or an
 * explicitly turn-triggering `custom_message` (`details.triggerTurn === true`).
 * Passive injections such as `display === false` `delegation-mode-context` and mid-turn
 * advisory steers without `triggerTurn === true` are ignored to protect KV-Cache stability.
 */
export function findActiveTaskStartSlotIndex(
  slots: readonly ContextSlot[],
  options?: ToolRetentionOptions,
): number {
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    if (slot.isSystemEntry) continue;
    const entry = slot.entry;

    if (
      isUserMessageEntry(entry) &&
      slot.visibleMessages.some((m) => isExternalUserMessage(m, options))
    ) {
      return i;
    }

    if (isCustomContextEntry(entry)) {
      const details = getCustomDetails(entry);
      if (details?.triggerTurn !== true) continue;
      for (let j = i - 1; j >= 0; j--) {
        const prev = slots[j];
        if (
          isUserMessageEntry(prev.entry) &&
          prev.visibleMessages.some((m) => isExternalUserMessage(m, options))
        ) {
          return j;
        }
        if (isSameTurnMetadataEntry(prev.entry)) continue;
        break;
      }
      return i;
    }
  }

  return -1;
}

/**
 * Determine the start index of the protected tail: the most recent `protectedTailSteps`
 * complete tool-step spans plus the current unclosed call, aligned outward to whole spans.
 * With no tool step in the tail, protect at least the last complete Q&A turn boundary.
 */
function findActiveTurnStartIndex(slots: ContextSlot[], protectedTailSteps = 4): number {
  if (slots.length === 0) return 0;

  const spans = slots
    .filter((s) => s.atomicSpan && s.atomicSpan.startIndex === s.index)
    .map((s) => s.atomicSpan!)
    .sort((a, b) => b.startIndex - a.startIndex);

  let earliest = -1;
  let picked = 0;
  for (const span of spans) {
    if (span.closed) {
      if (picked >= protectedTailSteps) break;
      picked++;
    }
    // An unclosed assistant call is the current in-flight step: always protected,
    // but it does not consume one of the K complete-step slots.
    earliest = span.startIndex;
  }
  if (earliest >= 0) return earliest;

  // No tool step: fall back to the last genuine turn boundary (user or turn-triggering custom entry).
  for (let i = slots.length - 1; i >= 0; i--) {
    const entry = slots[i].entry;

    if (isUserMessageEntry(entry)) return i;

    if (isCustomContextEntry(entry)) {
      const details = getCustomDetails(entry);
      if (details?.triggerTurn === false) continue;

      // before_agent_start injections (e.g. delegation-mode-context) are persisted with
      // display === false and no details. They are passive context for the user message
      // that started this turn, not a new turn boundary of their own.
      if (details?.triggerTurn !== true && getCustomDisplay(entry) === false) {
        continue;
      }

      const precedingUser = findPrecedingUserForCustomTurn(slots, i);
      return precedingUser ?? i;
    }
  }

  return slots.length - 1;
}

/**
 * Analyze the current branch into context slots, atomic tool spans, active folds,
 * and the protected active-turn boundary.
 */
export function analyzeBranch(
  sessionManager: ReadonlySessionManager,
  lockedProtectedFromEntryId?: string,
  options: { protectedTailSteps?: number } & ToolRetentionOptions = {},
): BranchAnalysis {
  const branch = sessionManager.getBranch();
  const projectedEntries = getProjectedEntries(sessionManager);

  const slots: ContextSlot[] = [];
  const indexById = new Map<string, number>();

  for (const projected of projectedEntries) {
    if (projected.messages.length === 0) continue;

    const entry = projected.sourceEntry;
    // M10.5b: hold-and-prepend queue bookkeeping entries never become context slots.
    if (isIgnoredHoldQueueEntry(entry)) continue;
    const isSystemEntry =
      entry.type === "message" && entry.message.role === "system";
    const visibleMessages = projected.messages.filter((m) => m.role !== "system");

    // Keep system entries in slots so they are explicitly marked [PROTECTED - DO NOT SELECT]
    // and rejected if referenced, even though pi.on("context") strips role === "system".
    const tokenSourceMessages = isSystemEntry ? projected.messages : visibleMessages;
    const estimatedTokens = tokenSourceMessages.reduce(
      (sum, msg) => sum + estimateMessageTokens(msg),
      0,
    );
    const rawSnippet = tokenSourceMessages.map((msg) => extractMessageText(msg, true)).join(" ");

    const slot: ContextSlot = {
      index: slots.length,
      entry,
      visibleMessages,
      isSystemEntry,
      roleLabel: extractRoleLabel(entry, projected.messages),
      estimatedTokens,
      snippet: toSingleLineSnippet(rawSnippet),
      isBakedStub: hasBakedStub(entry),
    };
    indexById.set(entry.id, slot.index);
    slots.push(slot);
  }

  const atomicSpans = detectAtomicToolSpans(slots);

  // Mark earlier read/edit probes superseded once a later slot touches the same path.
  const lastPathOp = new Map<string, number>();
  for (const slot of slots) {
    for (const p of getToolPaths(slot.entry)) {
      const prev = lastPathOp.get(p);
      if (prev !== undefined && slots[prev]) {
        slots[prev].supersededBy = slot.entry.id;
      }
      lastPathOp.set(p, slot.index);
    }
  }

  const { activeBatches, effectiveRanges } = resolveActiveFolds(branch, indexById);
  const anchorEntryIds = applyAnchorClassification(slots, effectiveRanges, options);
  const activeStubToolResults: PersistedStubToolResult[] = [];
  for (const batch of activeBatches) {
    activeStubToolResults.push(...batch.stubToolResults);
  }

  let protectedFromIndex = findActiveTurnStartIndex(slots, options.protectedTailSteps ?? 4);
  if (lockedProtectedFromEntryId !== undefined) {
    const lockedIdx = indexById.get(lockedProtectedFromEntryId);
    if (lockedIdx !== undefined) {
      protectedFromIndex = Math.min(protectedFromIndex, lockedIdx);
    }
  }

  // Ensure protectedFromIndex never splits an atomic tool span in half.
  const protectedSlot = slots[protectedFromIndex];
  if (protectedSlot?.atomicSpan && protectedSlot.atomicSpan.startIndex < protectedFromIndex) {
    protectedFromIndex = protectedSlot.atomicSpan.startIndex;
  }

  const protectedFromEntryId = slots[protectedFromIndex]?.entry.id;

  return {
    slots,
    indexById,
    atomicSpans,
    activeBatches,
    effectiveRanges,
    activeStubToolResults,
    anchorEntryIds,
    protectedFromIndex,
    protectedFromEntryId,
  };
}

/** Check whether a given slot index is protected (leading/root system entry or active turn tail). */
export function isSlotProtected(analysis: BranchAnalysis, index: number): boolean {
  const slot = analysis.slots[index];
  if (!slot) return true;
  if (slot.isSystemEntry) return true;
  if (index >= analysis.protectedFromIndex) return true;
  return false;
}

/** Return all non-protected slots before the active turn that can be folded. */
export function getCompressibleSlots(analysis: BranchAnalysis): ContextSlot[] {
  return analysis.slots.filter((slot) => !isSlotProtected(analysis, slot.index));
}

function isSlotFolded(analysis: BranchAnalysis, slotIndex: number): boolean {
  for (const range of analysis.effectiveRanges) {
    if (slotIndex >= range.startIndex && slotIndex <= range.endIndex) {
      return true;
    }
  }
  return false;
}

/** M10.6: one unfolded terminal historical task eligible for structured archiving. */
export interface ArchivableTaskCandidate extends ArchivableTaskInfo {
  startIndex: number;
  endIndex: number;
}

export interface ArchivableTaskScanOptions {
  retentionOptions?: ToolRetentionOptions;
  savingsMap?: Map<string, number>;
  evapTokensBySlotIndex?: Map<number, number>;
  readTaskArchiveMetadata?: (taskId: string) => TaskArchiveMetadataLike | undefined;
}

function getExternalUserTextForSlot(
  slot: ContextSlot,
  options?: ToolRetentionOptions,
): string | undefined {
  if (slot.isSystemEntry) return undefined;
  const userMsg =
    slot.entry.type === "message" && slot.entry.message.role === "user"
      ? slot.entry.message
      : slot.visibleMessages.find((m) => m.role === "user");
  if (!userMsg) return undefined;
  if (!isExternalUserMessage(userMsg, options)) return undefined;
  return extractMessageText(userMsg, false);
}

/**
 * M10.6: pure scan over unfolded, non-system context slots for external user messages
 * carrying a `[Task #<id>]` header. Each task spans `[taskStartIdx .. nextTaskStartIdx - 1]`,
 * clamped to exclude folded ranges, the protected tail and the current active turn.
 * A task is terminal when it ends strictly before the active task start and touches no
 * unclosed tool-call span; when the bridge registry exposes archive metadata for the
 * taskId, `isTerminal === true` is required as a secondary confirmation.
 */
export function findArchivableTasks(
  analysis: BranchAnalysis,
  options: ArchivableTaskScanOptions = {},
): ArchivableTaskCandidate[] {
  const slots = analysis.slots;
  if (slots.length === 0) return [];
  const activeStart = findActiveTaskStartSlotIndex(slots, options.retentionOptions);

  const taskStarts: Array<{ index: number; taskId: string }> = [];
  for (const slot of slots) {
    if (slot.isSystemEntry) continue;
    if (isSlotProtected(analysis, slot.index)) continue;
    if (isSlotFolded(analysis, slot.index)) continue;
    const text = getExternalUserTextForSlot(slot, options.retentionOptions);
    if (!text) continue;
    const match = TASK_ID_HEADER_PATTERN.exec(text);
    if (!match) continue;
    taskStarts.push({ index: slot.index, taskId: match[1]! });
  }
  if (taskStarts.length === 0) return [];

  const savingsMap =
    options.savingsMap ?? computeBranchRetentionSavings(analysis, options.retentionOptions);
  const evapBySlot = options.evapTokensBySlotIndex;
  const stubById = new Map<string, PersistedStubToolResult>();
  for (const stub of analysis.activeStubToolResults) stubById.set(stub.entryId, stub);
  const readMeta = options.readTaskArchiveMetadata ?? readBridgeTaskArchiveMetadata;

  const results: ArchivableTaskCandidate[] = [];
  for (let k = 0; k < taskStarts.length; k++) {
    const start = taskStarts[k]!;
    const startIndex = start.index;
    const nextStartIndex = k + 1 < taskStarts.length ? taskStarts[k + 1]!.index : slots.length;
    let endIndex = Math.min(nextStartIndex - 1, slots.length - 1);
    if (activeStart >= 0) endIndex = Math.min(endIndex, activeStart - 1);
    if (endIndex < startIndex) continue;
    // The protected tail starts inside this task when it holds an unclosed tool span
    // or in-flight step: such a task is not terminal yet and cannot be archived.
    if (endIndex >= analysis.protectedFromIndex) continue;

    // Trim at the first folded slot so the reported range is contiguous and unfolded.
    for (let i = startIndex; i <= endIndex; i++) {
      if (isSlotFolded(analysis, i)) {
        endIndex = i - 1;
        break;
      }
    }
    if (endIndex < startIndex) continue;

    // Terminal: no unclosed tool span may be touched. Closed spans straddling the
    // range end are expanded outward when safe, otherwise the task is skipped.
    let touchesUnclosedSpan = false;
    let expandedEnd = endIndex;
    for (let i = startIndex; i <= endIndex; i++) {
      const span = slots[i]?.atomicSpan;
      if (!span) continue;
      if (!span.closed) {
        touchesUnclosedSpan = true;
        break;
      }
      if (span.startIndex < startIndex) {
        touchesUnclosedSpan = true;
        break;
      }
      if (span.endIndex > expandedEnd) expandedEnd = span.endIndex;
    }
    if (touchesUnclosedSpan) continue;
    if (expandedEnd !== endIndex) {
      const limit = Math.min(
        slots.length - 1,
        activeStart >= 0 ? activeStart - 1 : slots.length - 1,
        analysis.protectedFromIndex - 1,
      );
      if (expandedEnd > limit) continue;
      let crossesFold = false;
      for (let i = endIndex + 1; i <= expandedEnd; i++) {
        if (isSlotFolded(analysis, i)) {
          crossesFold = true;
          break;
        }
      }
      if (crossesFold) continue;
      endIndex = expandedEnd;
    }

    // Secondary confirmation: when the bridge exposes archive metadata, require isTerminal.
    const meta = readMeta(start.taskId);
    if (meta && meta.isTerminal !== true) continue;

    let estimatedTokens = 0;
    for (let i = startIndex; i <= endIndex; i++) {
      const slot = slots[i];
      if (!slot || slot.isSystemEntry) continue;
      const stub = stubById.get(slot.entry.id);
      const logicalStub = stub && !slot.isBakedStub ? stub : undefined;
      let tokens = logicalStub
        ? logicalStub.summaryTokens > 0
          ? logicalStub.summaryTokens
          : estimateTextTokens(logicalStub.summary)
        : slot.estimatedTokens;
      if (!logicalStub && !slot.isBakedStub) {
        const saved = savingsMap.get(slot.entry.id);
        if (saved !== undefined && saved > 0) tokens = Math.max(1, slot.estimatedTokens - saved);
      }
      const evap = evapBySlot?.get(i);
      if (evap && evap > 0) tokens = Math.max(1, tokens - evap);
      estimatedTokens += tokens;
    }

    results.push({
      taskId: start.taskId,
      estimatedTokens,
      startEntryId: slots[startIndex]!.entry.id,
      endEntryId: slots[endIndex]!.entry.id,
      startIndex,
      endIndex,
    });
  }
  return results;
}

function safePositive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function extractRealUsageTokens(entry: SessionEntry): number | undefined {
  if (entry.type !== "message") return undefined;
  const msg = extractMessageRecord(entry.message);
  if (msg.role !== "assistant") return undefined;
  const usage = msg.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return undefined;

  const input = safePositive(usage.input);
  const cacheRead = safePositive(usage.cacheRead);
  const cacheWrite = safePositive(usage.cacheWrite);
  const output = safePositive(usage.output);
  const partsSum = input + cacheRead + cacheWrite + output;

  // Cache accounting differs by provider: some report `input` already INCLUDING cached
  // tokens with cacheRead/cacheWrite as a mere breakdown, others report them separately.
  // Naively summing all four double counts caches. When `totalTokens` is present and
  // plausible (within 0.5x..1.5x of the parts sum, or the parts are missing), trust it as
  // the provider's authoritative prompt+completion count. Otherwise fall back to the
  // non-negative parts sum. Negative/NaN components never leak into the result.
  const reported =
    typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
      ? usage.totalTokens
      : undefined;
  if (reported !== undefined && (partsSum === 0 || (reported >= partsSum * 0.5 && reported <= partsSum * 1.5))) {
    return Math.round(reported);
  }
  return partsSum > 0 ? Math.round(partsSum) : undefined;
}

function extractMessageTimestampMs(entry: SessionEntry): number | undefined {
  if (entry.type !== "message") return undefined;
  const msg = extractMessageRecord(entry.message);
  if (typeof msg.timestamp !== "number" || !Number.isFinite(msg.timestamp)) {
    return undefined;
  }
  return msg.timestamp;
}

function parsePositiveTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function getFoldTimestampMs(entry: CustomEntry): number | undefined {
  if (isSelfContextFoldData(entry.data)) {
    const fromData = parsePositiveTimestampMs(entry.data.createdAt);
    if (fromData !== undefined) return fromData;
  }
  return parsePositiveTimestampMs(entry.timestamp);
}

/**
 * Whether a persisted fold range is still fully covered by an effective range currently in force.
 * Used to avoid adding tokens back for an inner batch that was unfolded while a newer, wider
 * merged fold still covers the very same slots.
 */
function isRangeStillCoveredByEffectiveFold(
  analysis: BranchAnalysis,
  startId: string,
  endId: string,
): boolean {
  const rawStart = analysis.indexById.get(startId);
  const rawEnd = analysis.indexById.get(endId);
  if (rawStart === undefined || rawEnd === undefined) return false;
  const startIndex = Math.min(rawStart, rawEnd);
  const endIndex = Math.max(rawStart, rawEnd);
  return analysis.effectiveRanges.some(
    (range) => range.startIndex <= startIndex && range.endIndex >= endIndex,
  );
}

function computeRangeSavedTokens(range: PersistedFoldRange, analysis: BranchAnalysis): number {
  let orig =
    typeof range.originalTokens === "number" && Number.isFinite(range.originalTokens) && range.originalTokens > 0
      ? range.originalTokens
      : 0;
  if (orig === 0) {
    const rawStart = analysis.indexById.get(range.startId);
    const rawEnd = analysis.indexById.get(range.endId);
    if (rawStart !== undefined && rawEnd !== undefined) {
      const startIndex = Math.min(rawStart, rawEnd);
      const endIndex = Math.max(rawStart, rawEnd);
      for (let i = startIndex; i <= endIndex; i++) {
        const slot = analysis.slots[i];
        if (slot && !slot.isSystemEntry) {
          orig += slot.estimatedTokens;
        }
      }
    }
  }
  const summ =
    typeof range.summaryTokens === "number" && Number.isFinite(range.summaryTokens) && range.summaryTokens > 0
      ? range.summaryTokens
      : estimateTextTokens(range.summary ?? "");
  return Math.max(0, orig - summ);
}

/** Character threshold for counting a heavy toolResult payload in the objective HUD. */
export const HEAVY_OUTPUT_MIN_CHARS = 24_000;

/** Saved tokens for a logical stub (shell kept, payload summarised). */
function computeStubSavedTokens(stub: PersistedStubToolResult, analysis: BranchAnalysis): number {
  let orig =
    Number.isFinite(stub.originalTokens) && stub.originalTokens > 0 ? stub.originalTokens : 0;
  if (orig === 0) {
    const idx = analysis.indexById.get(stub.entryId);
    if (idx !== undefined) orig = analysis.slots[idx].estimatedTokens;
  }
  const summ =
    Number.isFinite(stub.summaryTokens) && stub.summaryTokens > 0
      ? stub.summaryTokens
      : estimateTextTokens(stub.summary ?? "");
  return Math.max(0, orig - summ);
}

/**
 * M10.8: synthetic settlement wake-up text on a `user` or `custom` slot, or undefined.
 * Hold-queue bookkeeping entries are ignored.
 */
export function getSubwaveSettlementText(
  slot: ContextSlot,
  options?: ToolRetentionOptions,
): string | undefined {
  if (slot.isSystemEntry) return undefined;
  const entry = slot.entry;
  if (isUserMessageEntry(entry)) {
    const userMsg =
      slot.visibleMessages.find((m) => m.role === "user") ??
      (entry.type === "message" ? entry.message : undefined);
    if (!userMsg) return undefined;
    const text = extractMessageText(userMsg, false);
    return isSubwaveSettlementText(text) ? text : undefined;
  }
  if (isCustomContextEntry(entry)) {
    if (isIgnoredHoldQueueEntry(entry)) return undefined;
    for (const msg of slot.visibleMessages) {
      if (msg.role !== "custom" && msg.role !== "user") continue;
      if (isIgnoredHoldQueueMessage(msg)) continue;
      const text = extractMessageText(msg, false);
      if (isSubwaveSettlementText(text)) return text;
    }
    const customText = extractMessageText(entry as unknown as AgentMessage, false);
    return isSubwaveSettlementText(customText) ? customText : undefined;
  }
  return undefined;
}

/** Latest synthetic subwave settlement boundary slot index (for HUD / wave accounting). */
export function findLatestSubwaveBoundarySlotIndex(
  slots: readonly ContextSlot[],
  options?: ToolRetentionOptions,
): number {
  for (let i = slots.length - 1; i >= 0; i--) {
    if (getSubwaveSettlementText(slots[i]!, options)) return i;
  }
  return -1;
}

/**
 * M10.8: first slot of the trailing `K` unfolded assistant turns, used as a lower clamp
 * for cross-wave thinking evaporation so the recent active wave stays byte-intact.
 */
export function latestActiveWaveTailFloorSlotIndex(
  analysis: BranchAnalysis,
  options?: ToolRetentionOptions,
  keepRecentAssistantTurns = 6,
  waveBoundarySlotIndex = 0,
): number {
  const keepK =
    Number.isFinite(keepRecentAssistantTurns) && keepRecentAssistantTurns > 0
      ? Math.floor(keepRecentAssistantTurns)
      : 6;
  const unfoldedAssistantSlots = analysis.slots.filter(
    (slot) =>
      slot.index >= waveBoundarySlotIndex &&
      !slot.isSystemEntry &&
      !isSlotFolded(analysis, slot.index) &&
      slot.entry.type === "message" &&
      slot.entry.message.role === "assistant",
  );
  return unfoldedAssistantSlots.length > keepK
    ? unfoldedAssistantSlots[unfoldedAssistantSlots.length - keepK]!.index
    : waveBoundarySlotIndex;
}

function findTaskIdInJsonText(text: string): string | undefined {
  const objectPattern = /\{[^{}]{1,4000}\}/g;
  let match: RegExpExecArray | null;
  while ((match = objectPattern.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[0]) as unknown;
      const found = findTaskIdInObject(parsed);
      if (found) return found;
    } catch {
      // Non-JSON brace pair: ignore.
    }
  }
  return undefined;
}

function findTaskIdInObject(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTaskIdInObject(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  for (const key of ["taskId", "task_id", "id"]) {
    const candidate = rec[key];
    if (typeof candidate === "string" && /^(T-[A-Za-z0-9-]+|[A-Za-z0-9_-]{3,})$/i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  for (const val of Object.values(rec)) {
    if (typeof val === "string") {
      const found = extractSubwaveTaskIdFromText(val) ?? findTaskIdInJsonText(val);
      if (found) return found;
    } else if (val && typeof val === "object") {
      const found = findTaskIdInObject(val, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function extractDelegateTaskIdFromSpan(
  analysis: BranchAnalysis,
  span: AtomicToolSpan,
): string | undefined {
  for (let i = span.startIndex; i <= span.endIndex; i++) {
    const slot = analysis.slots[i];
    if (!slot) continue;
    for (const msg of slot.visibleMessages) {
      const m = extractMessageRecord(msg);
      if (msg.role === "assistant" && Array.isArray(m.content)) {
        for (const block of m.content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type !== "toolCall" || b.name !== "delegate_task") continue;
          const args = b.arguments;
          if (args && typeof args === "object") {
            const found = findTaskIdInObject(args);
            if (found) return found;
          } else if (typeof args === "string") {
            const found =
              findTaskIdInJsonText(args) ?? extractSubwaveTaskIdFromText(args) ?? args.trim();
            if (found && /^(T-[A-Za-z0-9-]+|[A-Za-z0-9_-]{3,})$/i.test(found)) return found;
          }
        }
      }
      const text = extractMessageText(msg, false);
      const fromText = extractSubwaveTaskIdFromText(text) ?? findTaskIdInJsonText(text);
      if (fromText) return fromText;
      if (m.details && typeof m.details === "object") {
        const fromDetails = findTaskIdInObject(m.details);
        if (fromDetails) return fromDetails;
      }
    }
    if (slot.entry.type === "message" && slot.entry.message.role === "toolResult") {
      const details = extractMessageRecord(slot.entry.message).details;
      if (details && typeof details === "object") {
        const fromDetails = findTaskIdInObject(details);
        if (fromDetails) return fromDetails;
      }
    }
  }
  return undefined;
}

export interface SubwaveMemberInfo {
  taskId: string;
  status?: string;
  goal?: string;
  sessionFile?: string;
  artifactPath?: string;
  subworkers?: TaskArchiveMetadataLike["subworkers"];
}

/** M10.8: an unarchived terminal subwave group (possibly packing interleaved parallel subwaves). */
export interface ArchivableSubwaveCandidate extends ArchivableTaskCandidate {
  kind: "subwave";
  memberTaskIds: string[];
  members: SubwaveMemberInfo[];
  status?: string;
  goal?: string;
}

export interface ArchivableSubwaveScanOptions {
  retentionOptions?: ToolRetentionOptions;
  savingsMap?: Map<string, number>;
  evapTokensBySlotIndex?: Map<number, number>;
  readTaskArchiveMetadata?: (taskId: string) => TaskArchiveMetadataLike | undefined;
  readSubwaveArchiveCandidates?: (
    scope?: { parentTaskId?: string; worker?: string; limit?: number },
  ) => SubwaveArchiveCandidateLike[] | undefined;
}

function computeRangeEstimatedTokens(
  analysis: BranchAnalysis,
  startIndex: number,
  endIndex: number,
  savingsMap: Map<string, number>,
  evapBySlot?: Map<number, number>,
  stubById?: Map<string, PersistedStubToolResult>,
): number {
  let total = 0;
  for (let i = startIndex; i <= endIndex; i++) {
    const slot = analysis.slots[i];
    if (!slot || slot.isSystemEntry) continue;
    const stub = stubById?.get(slot.entry.id);
    const logicalStub = stub && !slot.isBakedStub ? stub : undefined;
    let tokens = logicalStub
      ? logicalStub.summaryTokens > 0
        ? logicalStub.summaryTokens
        : estimateTextTokens(logicalStub.summary)
      : slot.estimatedTokens;
    if (!logicalStub && !slot.isBakedStub) {
      const saved = savingsMap.get(slot.entry.id);
      if (saved !== undefined && saved > 0) tokens = Math.max(1, slot.estimatedTokens - saved);
    }
    const evap = evapBySlot?.get(i);
    if (evap && evap > 0) tokens = Math.max(1, tokens - evap);
    total += tokens;
  }
  return total;
}

/**
 * M10.8: find terminal subwave intervals inside an in-flight macro task without any
 * compact_prepare / Stage 2 lock. Local evidence (closed `delegate_task` atomic spans +
 * synthetic settlement wake-ups) suffices when the bridge SPI is absent; when SPI metadata
 * is present, `isTerminal === false` is a hard veto. Protected anchors and the tail K=4
 * are strictly excluded.
 */
export function findArchivableSubwaveTasks(
  analysis: BranchAnalysis,
  opts: ArchivableSubwaveScanOptions = {},
): ArchivableSubwaveCandidate[] {
  const slots = analysis.slots;
  if (slots.length === 0) return [];
  const protectedEnd = analysis.protectedFromIndex;
  const anchorIds = new Set(analysis.anchorEntryIds);
  const savingsMap =
    opts.savingsMap ?? computeBranchRetentionSavings(analysis, opts.retentionOptions);
  const evapBySlot = opts.evapTokensBySlotIndex;
  const stubById = new Map<string, PersistedStubToolResult>();
  for (const stub of analysis.activeStubToolResults) stubById.set(stub.entryId, stub);
  const readMeta = opts.readTaskArchiveMetadata ?? readBridgeTaskArchiveMetadata;
  const readSpiCandidates =
    opts.readSubwaveArchiveCandidates ?? readBridgeSubwaveArchiveCandidates;
  const spiCandidates = readSpiCandidates?.() ?? [];
  const spiByLowerId = new Map<string, SubwaveArchiveCandidateLike>();
  for (const item of spiCandidates) spiByLowerId.set(item.taskId.toLowerCase(), item);

  // Collect synthetic settlement wake-ups strictly before the protected tail.
  const settlements: Array<{ index: number; text: string; taskId?: string }> = [];
  for (let i = 0; i < Math.min(slots.length, protectedEnd); i++) {
    const slot = slots[i]!;
    if (isSlotFolded(analysis, i)) continue;
    if (anchorIds.has(slot.entry.id)) continue;
    const text = getSubwaveSettlementText(slot, opts.retentionOptions);
    if (!text) continue;
    settlements.push({ index: i, text, taskId: extractSubwaveTaskIdFromText(text) });
  }
  if (settlements.length === 0) return [];

  const intervalIsSafe = (startIndex: number, endIndex: number): boolean => {
    if (startIndex < 0 || endIndex >= protectedEnd || endIndex < startIndex) return false;
    for (let i = startIndex; i <= endIndex; i++) {
      const slot = slots[i]!;
      if (anchorIds.has(slot.entry.id)) return false;
      if (isSlotFolded(analysis, i)) return false;
      if (slot.isSystemEntry) continue;
      const text = getExternalUserTextForSlot(slot, opts.retentionOptions);
      if (text && (text.includes("[TASK-PROMPT]") || TASK_ID_HEADER_PATTERN.test(text))) {
        return false;
      }
      const span = slot.atomicSpan;
      if (span) {
        if (!span.closed || span.startIndex < startIndex || span.endIndex > endIndex) return false;
      }
    }
    return true;
  };

  const consumedSettlements = new Set<number>();
  const isTerminalById = (taskId: string): boolean => {
    const meta = readMeta(taskId);
    if (meta && meta.isTerminal === false) return false;
    const spi = spiByLowerId.get(taskId.toLowerCase());
    if (spi && spi.isTerminal === false) return false;
    return true;
  };

  const raw: ArchivableSubwaveCandidate[] = [];
  for (const span of analysis.atomicSpans) {
    if (!span.closed || !span.toolNames.includes("delegate_task")) continue;
    if (span.startIndex >= protectedEnd) continue;
    const spanTaskId = extractDelegateTaskIdFromSpan(analysis, span);
    let matched: { index: number; text: string; taskId?: string } | undefined;
    for (const settlement of settlements) {
      if (consumedSettlements.has(settlement.index)) continue;
      if (settlement.index <= span.endIndex) continue;
      if (settlement.taskId && spanTaskId && settlement.taskId.toLowerCase() !== spanTaskId.toLowerCase()) {
        continue;
      }
      if (!intervalIsSafe(span.startIndex, settlement.index)) continue;
      matched = settlement;
      break;
    }
    if (!matched) continue;

    const taskId = spanTaskId ?? matched.taskId ?? `subwave-${span.assistantEntryId}`;
    if (!isTerminalById(taskId)) continue;
    const spi = spiByLowerId.get(taskId.toLowerCase());
    const meta = readMeta(taskId);
    const member: SubwaveMemberInfo = {
      taskId,
      ...(typeof meta?.status === "string" ? { status: meta.status } : {}),
      ...(typeof spi?.status === "string" ? { status: spi.status } : {}),
      ...(typeof meta?.goal === "string" ? { goal: meta.goal } : {}),
      ...(typeof spi?.goal === "string" ? { goal: spi.goal } : {}),
      ...(typeof spi?.sessionFile === "string" ? { sessionFile: spi.sessionFile } : {}),
      ...(typeof spi?.artifactPath === "string" ? { artifactPath: spi.artifactPath } : {}),
      subworkers: meta?.subworkers ?? spi?.subworkers,
    };
    consumedSettlements.add(matched.index);
    raw.push({
      taskId,
      kind: "subwave",
      memberTaskIds: [taskId],
      members: [member],
      ...(member.status ? { status: member.status } : {}),
      ...(member.goal ? { goal: member.goal } : {}),
      estimatedTokens: computeRangeEstimatedTokens(
        analysis,
        span.startIndex,
        matched.index,
        savingsMap,
        evapBySlot,
        stubById,
      ),
      startEntryId: slots[span.startIndex]!.entry.id,
      endEntryId: slots[matched.index]!.entry.id,
      startIndex: span.startIndex,
      endIndex: matched.index,
    });
  }
  if (raw.length === 0) return [];

  raw.sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
  const packed: ArchivableSubwaveCandidate[] = [];
  const refreshGroupSummary = (candidate: ArchivableSubwaveCandidate): void => {
    const statuses = [
      ...new Set(
        candidate.members
          .map((m) => (m.status ?? "").trim())
          .filter((s): s is string => s.length > 0),
      ),
    ].sort();
    if (statuses.length > 0) candidate.status = statuses.join(",");
    const goals = [
      ...new Set(
        candidate.members
          .map((m) => (m.goal ?? "").trim())
          .filter((g): g is string => g.length > 0),
      ),
    ];
    if (candidate.memberTaskIds.length <= 1) {
      if (goals.length > 0) candidate.goal = goals[0];
      return;
    }
    const goalSummary =
      goals.length > 0
        ? `: ${goals
            .map((g) => (g.length > 140 ? `${g.slice(0, 137)}...` : g))
            .join(" | ")}`
        : "";
    candidate.goal = `Subwave group (${candidate.memberTaskIds.length} tasks: ${candidate.memberTaskIds.join(", ")})${goalSummary}`;
  };
  for (const candidate of raw) {
    const last = packed[packed.length - 1];
    if (last && candidate.startIndex <= last.endIndex + 1) {
      const mergedEnd = Math.max(last.endIndex, candidate.endIndex);
      if (intervalIsSafe(last.startIndex, mergedEnd)) {
        const seen = new Set(last.memberTaskIds.map((id) => id.toLowerCase()));
        for (const id of candidate.memberTaskIds) {
          if (!seen.has(id.toLowerCase())) {
            seen.add(id.toLowerCase());
            last.memberTaskIds.push(id);
          }
        }
        for (const m of candidate.members) {
          if (!last.members.some((existing) => existing.taskId.toLowerCase() === m.taskId.toLowerCase())) {
            last.members.push(m);
          }
        }
        last.endIndex = mergedEnd;
        last.endEntryId = slots[mergedEnd]!.entry.id;
        last.estimatedTokens = computeRangeEstimatedTokens(
          analysis,
          last.startIndex,
          last.endIndex,
          savingsMap,
          evapBySlot,
          stubById,
        );
        refreshGroupSummary(last);
        continue;
      }
    }
    packed.push({ ...candidate, memberTaskIds: [...candidate.memberTaskIds], members: [...candidate.members] });
  }
  return packed;
}

/** Whether a stub entry's tokens are already represented by a currently effective fold range. */
function isStubCoveredByEffectiveFold(analysis: BranchAnalysis, entryId: string): boolean {
  const idx = analysis.indexById.get(entryId);
  if (idx === undefined) return false;
  return analysis.effectiveRanges.some((r) => r.startIndex <= idx && r.endIndex >= idx);
}

/**
 * Estimate effective working-memory token load for the active branch.
 * Prefers the latest real assistant `usage`; when no fresh usage exists after a fold, extrapolates
 * from the last pre-fold usage by the projection ratio so the number cannot jump or invert.
 */
export function estimateWorkingMemory(
  sessionManager: ReadonlySessionManager,
  analysis: BranchAnalysis,
  contextWindow?: number,
  retentionSavingsInput?:
    | Map<string, number>
    | { savedTokensByEntryId?: Map<string, number>; savedTokensTotal?: number; [key: string]: unknown }
    | Parameters<typeof computeBranchRetentionSavings>[1],
  /** Post-fold messages actually retained in `pi.on("context")`, used to calibrate the
   * objective `unfolded` / `taskTurns` figures against surviving canonical slots. */
  retainedEventMessages?: AgentMessage[],
  /** Optional evaporated thinking stats so the HUD reflects post-evaporation context load
   * without double-subtracting evaporation already included in provider usage. */
  thinkingEvaporation?: {
    evaporatedTokens: number;
    evaporatedTokensBySignature: Map<string, number>;
  },
): WorkingMemorySnapshot {
  let savingsMap: Map<string, number>;
  let retentionOptions: ToolRetentionOptions | undefined;
  if (retentionSavingsInput instanceof Map) {
    savingsMap = retentionSavingsInput;
  } else if (
    retentionSavingsInput &&
    typeof retentionSavingsInput === "object" &&
    "savedTokensByEntryId" in retentionSavingsInput &&
    retentionSavingsInput.savedTokensByEntryId instanceof Map
  ) {
    savingsMap = retentionSavingsInput.savedTokensByEntryId;
  } else {
    retentionOptions =
      retentionSavingsInput && typeof retentionSavingsInput === "object"
        ? (retentionSavingsInput as Parameters<typeof computeBranchRetentionSavings>[1])
        : undefined;
    savingsMap = computeBranchRetentionSavings(analysis, retentionOptions);
  }

  const foldByStart = new Map<number, ResolvedFoldRange>();
  for (const range of analysis.effectiveRanges) {
    foldByStart.set(range.startIndex, range);
  }
  const stubById = new Map<string, PersistedStubToolResult>();
  for (const stub of analysis.activeStubToolResults) {
    stubById.set(stub.entryId, stub);
  }

  const retainedSignatureFreq = retainedEventMessages
    ? (() => {
        const freq = new Map<string, number>();
        for (const msg of retainedEventMessages) {
          const sig = messageIdentitySignature(msg, { ignoreThinking: true });
          if (sig !== undefined) freq.set(sig, (freq.get(sig) ?? 0) + 1);
        }
        return freq;
      })()
    : undefined;

  const consumedCountBySignature = new Map<string, number>();
  const slotSurvivedInContext = (slot: ContextSlot): boolean => {
    if (!retainedSignatureFreq || slot.visibleMessages.length === 0) return true;
    // Two-phase availability check + shared consumption across slots, so duplicate
    // signatures cannot be counted twice toward `unfolded` / `taskTurns`.
    const pending = new Map<string, number>();
    for (const msg of slot.visibleMessages) {
      const sig = messageIdentitySignature(msg, { ignoreThinking: true });
      if (sig === undefined) return false;
      const needed =
        (consumedCountBySignature.get(sig) ?? 0) + (pending.get(sig) ?? 0) + 1;
      if ((retainedSignatureFreq.get(sig) ?? 0) < needed) return false;
      pending.set(sig, (pending.get(sig) ?? 0) + 1);
    }
    for (const [sig, count] of pending) {
      consumedCountBySignature.set(sig, (consumedCountBySignature.get(sig) ?? 0) + count);
    }
    return true;
  };

  const remainingEvapBySig = thinkingEvaporation
    ? new Map(thinkingEvaporation.evaporatedTokensBySignature)
    : undefined;
  const evapTokensBySlotIndex = new Map<number, number>();
  const consumeSlotEvaporatedTokens = (slot: ContextSlot): number => {
    if (!remainingEvapBySig || remainingEvapBySig.size === 0) return 0;
    let total = 0;
    for (const msg of slot.visibleMessages) {
      if (msg.role !== "assistant") continue;
      const sig = messageIdentitySignature(msg, { ignoreThinking: true });
      if (sig === undefined) continue;
      const avail = remainingEvapBySig.get(sig) ?? 0;
      if (avail <= 0) continue;
      let msgThinkingTokens = 0;
      const content = extractMessageRecord(msg).content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            block &&
            typeof block === "object" &&
            (block as Record<string, unknown>).type === "thinking" &&
            typeof (block as Record<string, unknown>).thinking === "string"
          ) {
            msgThinkingTokens += estimateTextTokens((block as Record<string, unknown>).thinking as string);
          }
        }
      }
      if (msgThinkingTokens <= 0) continue;
      const take = Math.min(avail, msgThinkingTokens);
      total += take;
      const next = avail - take;
      if (next > 0) remainingEvapBySig.set(sig, next);
      else remainingEvapBySig.delete(sig);
    }
    if (total > 0) evapTokensBySlotIndex.set(slot.index, total);
    return total;
  };

  let projectedTokens = 0;
  let logicalStubSaved = 0;
  let unfoldedCount = 0;
  let taskTurns = 0;
  let heavyOutputCount = 0;
  let heavyOutputTokens = 0;
  let compressibleEntries = 0;
  let compressibleEstimatedTokens = 0;

  for (let i = 0; i < analysis.slots.length; i++) {
    const activeFold = foldByStart.get(i);
    if (activeFold) {
      projectedTokens += activeFold.summaryTokens;
      i = activeFold.endIndex;
      continue;
    }
    const slot = analysis.slots[i];
    if (!slot.isSystemEntry) {
      const stub = stubById.get(slot.entry.id);
      const logicalStub = stub && !slot.isBakedStub ? stub : undefined;
      // Logical stub: session still holds the original payload, so the summary is authoritative.
      // Physically baked stub (or a normal entry): current text is already authoritative.
      // Never subtract a second time for an already-baked tool result.
      let currentTokens = logicalStub
        ? (logicalStub.summaryTokens > 0 ? logicalStub.summaryTokens : estimateTextTokens(logicalStub.summary))
        : slot.estimatedTokens;

      if (!logicalStub && !slot.isBakedStub) {
        const saved = savingsMap.get(slot.entry.id);
        if (saved !== undefined && saved > 0) {
          currentTokens = Math.max(1, slot.estimatedTokens - saved);
        }
      }
      const evapSaved = consumeSlotEvaporatedTokens(slot);
      if (evapSaved > 0) {
        currentTokens = Math.max(1, currentTokens - evapSaved);
      }

      projectedTokens += currentTokens;
      if (logicalStub) logicalStubSaved += computeStubSavedTokens(logicalStub, analysis);
      const savedForHeavy = !logicalStub && !slot.isBakedStub ? savingsMap.get(slot.entry.id) : undefined;
      const residualTokens = savedForHeavy !== undefined && savedForHeavy > 0
        ? Math.max(1, slot.estimatedTokens - savedForHeavy)
        : undefined;
      if (!isSlotProtected(analysis, i)) {
        const survived = slotSurvivedInContext(slot);
        if (survived) unfoldedCount++;
        compressibleEntries++;
        compressibleEstimatedTokens += currentTokens;
        if (survived && slot.visibleMessages.some((m) => isExternalUserMessage(m, retentionOptions))) taskTurns++;
        for (const msg of slot.visibleMessages) {
          // P2-1: gate heavy outputs by the same survival check as unfolded / taskTurns.
          if (!survived) continue;
          if (msg.role !== "toolResult") continue;
          // Exclude logical/baked stubs and Tier A compressed shells from heavy_output stats.
          // residualTokens * 4 is a safe upper bound on remaining characters (every token
          // class in estimateTextTokens consumes <= 4 chars per token).
          if (logicalStub || slot.isBakedStub) continue;
          const payloadText = extractPayloadText(extractMessageRecord(msg).content);
          const effectiveChars = residualTokens !== undefined
            ? Math.min(payloadText.length, residualTokens * 4)
            : payloadText.length;
          if (effectiveChars > HEAVY_OUTPUT_MIN_CHARS) {
            heavyOutputCount++;
            heavyOutputTokens += residualTokens !== undefined
              ? residualTokens
              : estimateTextTokens(payloadText);
          }
        }
      }
    }
  }

  const branch = sessionManager.getBranch();
  const activeBatchIds = new Set(analysis.activeBatches.map((b) => b.batchId));
  const hasActiveFolds = activeBatchIds.size > 0 || analysis.activeStubToolResults.length > 0;

  // Track active fold entries and their timestamps so stale or zero/missing-timestamp
  // assistant usage cannot penetrate fold boundaries and overwrite post-fold estimates.
  const activeFoldEntries: Array<{ branchIndex: number; foldTs?: number }> = [];
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (isIgnoredHoldQueueEntry(entry)) continue;
    if (
      entry.type === "custom" &&
      entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
      isSelfContextFoldData(entry.data) &&
      activeBatchIds.has(entry.data.batchId)
    ) {
      activeFoldEntries.push({
        branchIndex: i,
        foldTs: getFoldTimestampMs(entry),
      });
    }
  }

  let latestUsageIndex = -1;
  let latestUsageTokens: number | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "compaction") {
      break;
    }
    const tok = extractRealUsageTokens(entry);
    if (tok === undefined) continue;

    if (hasActiveFolds) {
      const msgTs = extractMessageTimestampMs(entry);
      if (msgTs === undefined || msgTs <= 0) {
        continue;
      }
      let maxPrecedingFoldTs: number | undefined;
      for (const f of activeFoldEntries) {
        if (f.branchIndex < i && f.foldTs !== undefined) {
          maxPrecedingFoldTs =
            maxPrecedingFoldTs === undefined ? f.foldTs : Math.max(maxPrecedingFoldTs, f.foldTs);
        }
      }
      if (maxPrecedingFoldTs !== undefined && msgTs < maxPrecedingFoldTs) {
        continue;
      }
    }

    latestUsageIndex = i;
    latestUsageTokens = tok;
    break;
  }

  let estimatedTokens = projectedTokens;
  let usedProviderUsage = false;
  let isEstimatedAfterFold = false;

  // Cooldown counter: new non-fold entries since the most recent still-active fold/stub.
  let lastFoldBranchIndex = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (
      e.type === "custom" &&
      e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
      isSelfContextFoldData(e.data) &&
      activeBatchIds.has(e.data.batchId)
    ) {
      lastFoldBranchIndex = i;
      break;
    }
  }
  let entriesSinceLastFold = 0;
  for (let i = lastFoldBranchIndex + 1; i < branch.length; i++) {
    const e = branch[i];
    if (e.type === "custom") continue;
    const slotIdx = analysis.indexById.get(e.id);
    if (slotIdx !== undefined && !isSlotFolded(analysis, slotIdx)) entriesSinceLastFold++;
  }

  if (latestUsageTokens !== undefined && latestUsageIndex >= 0) {
    usedProviderUsage = true;
    let adjusted = latestUsageTokens;

    // Compare active fold batches at `latestUsageIndex` vs current branch state:
    // - Newly active batches after `latestUsageIndex` subtract their range + stub savings.
    // - Batches active then but subsequently unfolded add their savings back.
    // - Batches committed and unfolded both after `latestUsageIndex` cancel out (delta = 0).
    const { activeBatches: batchesAtUsage } = resolveActiveFolds(
      branch.slice(0, latestUsageIndex + 1),
      analysis.indexById,
    );
    const activeAtUsageIds = new Set(batchesAtUsage.map((b) => b.batchId));

    for (const batch of analysis.activeBatches) {
      if (!activeAtUsageIds.has(batch.batchId)) {
        for (const r of batch.ranges) adjusted -= computeRangeSavedTokens(r, analysis);
        for (const s of batch.stubToolResults) adjusted -= computeStubSavedTokens(s, analysis);
      }
    }

    for (const batch of batchesAtUsage) {
      if (!activeBatchIds.has(batch.batchId)) {
        for (const r of batch.ranges) {
          if (isRangeStillCoveredByEffectiveFold(analysis, r.startId, r.endId)) continue;
          adjusted += computeRangeSavedTokens(r, analysis);
        }
        for (const s of batch.stubToolResults) {
          if (isStubCoveredByEffectiveFold(analysis, s.entryId)) continue;
          adjusted += computeStubSavedTokens(s, analysis);
        }
      }
    }

    // Entries at or before `latestUsageIndex` that were NOT yet compacted when the provider
    // usage was recorded (Tier A still inside its 1-hop grace) but are compacted now:
    // subtract the newly-triggered retention savings so contextTokens stays aligned with
    // the projected payload. Entries already compacted at usage time are baked into
    // `latestUsageTokens` and must NOT be subtracted twice.
    if (savingsMap.size > 0) {
      const prefixMessages: AgentMessage[] = [];
      const slotMsgIndexAtUsage = new Map<string, number>();
      for (let i = 0; i <= latestUsageIndex; i++) {
        const entry = branch[i];
        const slotIdx = analysis.indexById.get(entry.id);
        if (slotIdx === undefined) continue;
        const slot = analysis.slots[slotIdx];
        if (!slot) continue;
        for (const msg of slot.visibleMessages) {
          if (msg.role === "toolResult" && !slotMsgIndexAtUsage.has(slot.entry.id)) {
            slotMsgIndexAtUsage.set(slot.entry.id, prefixMessages.length);
          }
          prefixMessages.push(msg);
        }
      }

      for (const [entryId, saved] of savingsMap) {
        if (!(saved > 0)) continue;
        const prefixIdx = slotMsgIndexAtUsage.get(entryId);
        if (prefixIdx === undefined) continue; // after latestUsageIndex (handled below) or no toolResult
        const slotIdx = analysis.indexById.get(entryId);
        if (slotIdx === undefined) continue;
        if (isSlotFolded(analysis, slotIdx)) continue;
        const slot = analysis.slots[slotIdx];
        if (!slot || slot.isSystemEntry || slot.isBakedStub) continue;
        const toolResultMsg = slot.visibleMessages.find((m) => m.role === "toolResult");
        if (!toolResultMsg) continue;
        const m = extractMessageRecord(toolResultMsg);
        const toolName = typeof m.toolName === "string" ? m.toolName : "tool";
        const payloadText = extractPayloadText(m.content);
        const tier = classifyToolResult(toolName, payloadText.length, Boolean(m.isError), retentionOptions);
        if (tier !== "tier_a") continue;
        if (shouldKeepTierAGrace(prefixMessages, prefixIdx, retentionOptions)) {
          adjusted -= saved;
        }
      }
    }

    if (evapTokensBySlotIndex.size > 0) {
      // Only subtract thinking evaporation triggered AFTER latestUsageIndex so provider usage
      // that already reflects prior evaporation is never double-subtracted.
      const branchIndexById = new Map<string, number>();
      for (let i = 0; i < branch.length; i++) {
        branchIndexById.set(branch[i]!.id, i);
      }
      const taskStartSlotIdx = findActiveTaskStartSlotIndex(analysis.slots, retentionOptions);
      const subwaveBoundarySlotIdx = findLatestSubwaveBoundarySlotIndex(
        analysis.slots,
        retentionOptions,
      );
      const waveBoundarySlotIdx = Math.max(taskStartSlotIdx, subwaveBoundarySlotIdx);
      const waveBoundaryBranchIdx =
        waveBoundarySlotIdx >= 0
          ? (branchIndexById.get(analysis.slots[waveBoundarySlotIdx]!.entry.id) ?? -1)
          : -1;
      const layer1IsNew = waveBoundarySlotIdx > 0 && latestUsageIndex < waveBoundaryBranchIdx;

      let newLayer2CutoffSlotIdx = -1;
      for (const batch of analysis.activeBatches) {
        if (!batch.thinkingEvaporation) continue;
        const foldBranchIdx = branch.findIndex(
          (e) =>
            e.type === "custom" &&
            e.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
            isSelfContextFoldData(e.data) &&
            e.data.batchId === batch.batchId,
        );
        if (foldBranchIdx < 0 || latestUsageIndex >= foldBranchIdx) continue;
        const keepIdx = analysis.indexById.get(batch.thinkingEvaporation.keepFromEntryId);
        const cutoffIdx = analysis.indexById.get(batch.thinkingEvaporation.cutoffEntryId);
        const resolvedExclusive =
          keepIdx !== undefined ? keepIdx : cutoffIdx !== undefined ? cutoffIdx + 1 : -1;
        if (resolvedExclusive > newLayer2CutoffSlotIdx) {
          newLayer2CutoffSlotIdx = resolvedExclusive;
        }
      }

      const newlyEvapEndSlotIdx = Math.max(
        layer1IsNew
          ? Math.max(
              taskStartSlotIdx > 0 ? taskStartSlotIdx : 0,
              subwaveBoundarySlotIdx > taskStartSlotIdx
                ? latestActiveWaveTailFloorSlotIndex(
                    analysis,
                    retentionOptions,
                    6,
                    waveBoundarySlotIdx,
                  )
                : 0,
            )
          : -1,
        newLayer2CutoffSlotIdx,
      );
      if (newlyEvapEndSlotIdx > 0) {
        for (const [slotIdx, evapTokens] of evapTokensBySlotIndex) {
          if (slotIdx < newlyEvapEndSlotIdx && !isSlotFolded(analysis, slotIdx)) {
            adjusted -= evapTokens;
          }
        }
      }
    }

    for (let i = latestUsageIndex + 1; i < branch.length; i++) {
      const entry = branch[i];
      if (entry.type === "custom") continue;

      const slotIdx = analysis.indexById.get(entry.id);
      if (slotIdx !== undefined && !isSlotFolded(analysis, slotIdx)) {
        const slot = analysis.slots[slotIdx];
        if (slot && !slot.isSystemEntry) {
          const stub = stubById.get(slot.entry.id);
          if (stub && !slot.isBakedStub) {
            adjusted += stub.summaryTokens > 0 ? stub.summaryTokens : estimateTextTokens(stub.summary);
          } else {
            let tok = slot.estimatedTokens;
            if (!slot.isBakedStub) {
              const saved = savingsMap.get(slot.entry.id);
              if (saved !== undefined && saved > 0) {
                tok = Math.max(1, slot.estimatedTokens - saved);
              }
            }
            adjusted += tok;
          }
        }
      }
    }

    estimatedTokens = Math.max(0, Math.round(adjusted));
  } else if (hasActiveFolds) {
    // No fresh provider usage after the latest fold: extrapolate from the last pre-fold usage
    // by (post-fold projection / pre-fold projection) instead of subtracting stale chars/4.
    let anchorUsage: number | undefined;
    for (let i = branch.length - 1; i >= 0; i--) {
      const e = branch[i];
      if (e.type === "compaction") break;
      const tok = extractRealUsageTokens(e);
      if (tok !== undefined) {
        anchorUsage = tok;
        break;
      }
    }
    if (anchorUsage !== undefined && anchorUsage > 0) {
      let preFoldProjected = projectedTokens + logicalStubSaved;
      for (const range of analysis.effectiveRanges) {
        preFoldProjected += computeRangeSavedTokens(range, analysis);
      }
      if (preFoldProjected > 0) {
        estimatedTokens = Math.max(0, Math.round(anchorUsage * (projectedTokens / preFoldProjected)));
        isEstimatedAfterFold = true;
      }
    }
  }

  const validWindow =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : undefined;
  const percent = validWindow ? (estimatedTokens / validWindow) * 100 : undefined;

  const archivableCandidates = findArchivableTasks(analysis, {
    retentionOptions,
    savingsMap,
    evapTokensBySlotIndex,
  });
  const archivableTasks: ArchivableTaskInfo[] = archivableCandidates.map((task) => ({
    taskId: task.taskId,
    estimatedTokens: task.estimatedTokens,
    startEntryId: task.startEntryId,
    endEntryId: task.endEntryId,
  }));

  const archivableSubwaves: ArchivableTaskInfo[] = findArchivableSubwaveTasks(analysis, {
    retentionOptions,
    savingsMap,
    evapTokensBySlotIndex,
  }).map((task) => ({
    taskId: task.taskId,
    estimatedTokens: task.estimatedTokens,
    startEntryId: task.startEntryId,
    endEntryId: task.endEntryId,
    kind: "subwave",
    memberTaskIds: task.memberTaskIds,
  }));

  return {
    estimatedTokens,
    contextTokens: estimatedTokens,
    projectedTokens,
    contextWindow: validWindow,
    percent,
    usedProviderUsage,
    isEstimatedAfterFold,
    unfoldedCount,
    taskTurns,
    heavyOutputCount,
    heavyOutputTokens,
    activeFoldCount: analysis.effectiveRanges.length,
    compressibleEntries,
    compressibleEstimatedTokens,
    entriesSinceLastFold,
    unfoldedClosedTasks: archivableTasks.length,
    archivableTasks,
    archivableSubwaves,
    archivableSubwaveCount: archivableSubwaves.length,
  };
}
