import { asRecord, extractMessageRecord } from "./record-guards.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTextTokens } from "./tree-analysis.ts";
import type {
  BranchAnalysis,
  RetainDirective,
  ToolRetentionOptions,
  ToolRetentionResult,
  ToolRetentionTier,
} from "./types.ts";

export const DEFAULT_EPHEMERAL_TOOL_NAMES: readonly string[] = Object.freeze(["worker_history"]);

export const DEFAULT_CONTROL_TOOL_NAMES: readonly string[] = Object.freeze([
  "edit",
  "write",
  "apply_patch",
  "delegate_task",
  "worker_bind",
  "worker_unbind",
  "worker_model",
  "worker_answer",
  "task_steer",
  "task_abort",
  "advisory_steer",
  "ask_user",
  "bg_run",
  "bg_status",
  "bg_stop",
  "handbook_update",
  "memory_query",
  "compact_prepare",
  "compact_commit",
]);

export const DEFAULT_CONTROL_TOOL_PREFIXES: readonly string[] = Object.freeze([
  "worker_",
  "task_",
  "bg_",
  "compact_",
]);

export const TIER_A_MIN_CHARS = 600;
/** Upper bound on concurrently tracked sessions in the retention KV-cache (LRU eviction). */
export const RETENTION_KV_MAX_SESSIONS = 64;
/** Upper bound on cached stub entries per session in the retention KV-cache (LRU eviction). */
export const RETENTION_KV_MAX_ENTRIES_PER_SESSION = 512;

/** Bounded per-session LRU cache: sessionKey -> (cacheKey -> pinned stub text). */
const retentionKvCache = new Map<string, Map<string, string>>();

function touchSessionCache(sessionKey: string): Map<string, string> {
  const existing = retentionKvCache.get(sessionKey);
  if (existing) {
    // Refresh recency for the outer session LRU.
    retentionKvCache.delete(sessionKey);
    retentionKvCache.set(sessionKey, existing);
    return existing;
  }
  const created = new Map<string, string>();
  retentionKvCache.set(sessionKey, created);
  while (retentionKvCache.size > RETENTION_KV_MAX_SESSIONS) {
    const oldest = retentionKvCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    retentionKvCache.delete(oldest);
  }
  return created;
}

function kvCacheGet(sessionKey: string, cacheKey: string): string | undefined {
  const sessionCache = retentionKvCache.get(sessionKey);
  if (!sessionCache) return undefined;
  const value = sessionCache.get(cacheKey);
  if (value === undefined) return undefined;
  sessionCache.delete(cacheKey);
  sessionCache.set(cacheKey, value);
  retentionKvCache.delete(sessionKey);
  retentionKvCache.set(sessionKey, sessionCache);
  return value;
}

function kvCacheSet(sessionKey: string, cacheKey: string, value: string): void {
  const sessionCache = touchSessionCache(sessionKey);
  if (sessionCache.has(cacheKey)) {
    sessionCache.delete(cacheKey);
  } else if (sessionCache.size >= RETENTION_KV_MAX_ENTRIES_PER_SESSION) {
    const oldest = sessionCache.keys().next().value as string | undefined;
    if (oldest !== undefined) sessionCache.delete(oldest);
  }
  sessionCache.set(cacheKey, value);
}

/**
 * Pure predicate checking whether tool retention is disabled via environment variable.
 * Returns true if PI_TOOL_RETENTION_DISABLED is "1" or "true" (trimmed, case-insensitive).
 */
export function isToolRetentionDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.PI_TOOL_RETENTION_DISABLED;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function getRetentionKvCacheKey(sessionKey: string, toolCallId: string): string {
  return `${sessionKey}:${toolCallId}`;
}

export function clearRetentionKvCache(sessionKey?: string): void {
  if (!sessionKey) {
    retentionKvCache.clear();
    return;
  }
  retentionKvCache.delete(sessionKey);
}

/** Snapshot of the bounded retention KV-cache footprint (sessions and total entries). */
export function getRetentionKvCacheStats(): { sessions: number; entries: number } {
  let entries = 0;
  for (const sessionCache of retentionKvCache.values()) entries += sessionCache.size;
  return { sessions: retentionKvCache.size, entries };
}

export function getEphemeralToolNames(options?: ToolRetentionOptions): Set<string> {
  const set = new Set<string>();
  for (const name of DEFAULT_EPHEMERAL_TOOL_NAMES) {
    set.add(name.toLowerCase());
  }
  const envVal = process.env.PI_EPHEMERAL_TOOL_NAMES;
  if (typeof envVal === "string" && envVal.trim()) {
    for (const item of envVal.split(",")) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) set.add(trimmed);
    }
  }
  if (options?.ephemeralToolNames) {
    for (const item of options.ephemeralToolNames) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) set.add(trimmed);
    }
  }
  return set;
}

export function getControlToolNames(options?: ToolRetentionOptions): Set<string> {
  const set = new Set<string>();
  for (const name of DEFAULT_CONTROL_TOOL_NAMES) {
    set.add(name.toLowerCase());
  }
  const envVal = process.env.PI_CONTROL_TOOL_NAMES ?? process.env.PI_RETAIN_CONTROL_TOOLS;
  if (typeof envVal === "string" && envVal.trim()) {
    for (const item of envVal.split(",")) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) set.add(trimmed);
    }
  }
  if (options?.controlToolNames) {
    for (const item of options.controlToolNames) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) set.add(trimmed);
    }
  }
  return set;
}

export function getControlToolPrefixes(options?: ToolRetentionOptions): string[] {
  const prefixes = new Set<string>(DEFAULT_CONTROL_TOOL_PREFIXES.map((p) => p.toLowerCase()));
  const envVal = process.env.PI_CONTROL_TOOL_PREFIXES ?? process.env.PI_RETAIN_CONTROL_PREFIXES;
  if (typeof envVal === "string" && envVal.trim()) {
    for (const item of envVal.split(",")) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) prefixes.add(trimmed);
    }
  }
  if (options?.controlToolPrefixes) {
    for (const item of options.controlToolPrefixes) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) prefixes.add(trimmed);
    }
  }
  return Array.from(prefixes);
}

/** Parse line range specifications such as "L10-L35,L42" or "10-35, 42". */
export function parseLineRanges(linesStr: string): Array<{ start: number; end: number }> {
  if (!linesStr || typeof linesStr !== "string") return [];
  const parts = linesStr.split(/[\s,]+/);
  const ranges: Array<{ start: number; end: number }> = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const rangeMatch = trimmed.match(/^L?(\d+)\s*-\s*L?(\d+)$/i);
    if (rangeMatch) {
      const a = parseInt(rangeMatch[1], 10);
      const b = parseInt(rangeMatch[2], 10);
      if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) {
        ranges.push({ start: Math.min(a, b), end: Math.max(a, b) });
      }
      continue;
    }
    const singleMatch = trimmed.match(/^L?(\d+)$/i);
    if (singleMatch) {
      const n = parseInt(singleMatch[1], 10);
      if (Number.isFinite(n) && n > 0) {
        ranges.push({ start: n, end: n });
      }
    }
  }

  return ranges;
}

/** Explicit line label emitted by payload formatters, e.g. `L12: ...`. */
const EXPLICIT_LINE_LABEL_RE = /^\s*L(\d+):(?:\s|$)/;

/**
 * Extract labeled lines for the requested 1-based ranges.
 *
 * When the payload already carries explicit `L<n>:` line labels (as emitted by
 * single-entry history formatting), ranges are resolved against those explicit
 * line numbers and the original labeled lines are returned verbatim, so header
 * lines never shift the selection and no `L3: L1:` double prefix is produced.
 * Only when no explicit labels exist does it fall back to 1-based physical lines.
 */
export function extractLineSnippets(
  fullText: string,
  ranges: Array<{ start: number; end: number }>,
): string {
  if (!fullText || ranges.length === 0) return "";
  const lines = fullText.split(/\r?\n/);

  const explicitLines: Array<{ num: number; text: string }> = [];
  for (const line of lines) {
    const label = line.match(EXPLICIT_LINE_LABEL_RE);
    if (!label) continue;
    const num = parseInt(label[1], 10);
    if (Number.isFinite(num) && num > 0) {
      explicitLines.push({ num, text: line });
    }
  }

  if (explicitLines.length > 0) {
    const selectedExplicit = new Map<number, string>();
    for (const item of explicitLines) {
      if (selectedExplicit.has(item.num)) continue;
      for (const r of ranges) {
        const start = Math.max(1, r.start);
        if (item.num >= start && item.num <= r.end) {
          selectedExplicit.set(item.num, item.text);
          break;
        }
      }
    }
    return Array.from(selectedExplicit.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text)
      .join("\n");
  }

  const selected = new Set<number>();
  for (const r of ranges) {
    const start = Math.max(1, r.start);
    const end = Math.min(lines.length, r.end);
    for (let i = start; i <= end; i++) {
      selected.add(i);
    }
  }

  const sorted = Array.from(selected).sort((a, b) => a - b);
  return sorted.map((n) => `L${n}: ${lines[n - 1]}`).join("\n");
}

/**
 * Parse [[retain: ...]] directives from assistant text.
 * Format: [[retain: target | items=... | lines=L10-L35,L42 | note=...]]
 * Tolerant of whitespace, optional keys, and multiple directives per message.
 */
export function parseRetainDirectives(text: string): RetainDirective[] {
  if (!text || typeof text !== "string") return [];
  const regex = /\[\[retain:\s*([^\]]+)\]\]/gi;
  const directives: RetainDirective[] = [];
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const rawContent = match[1].trim();
    if (!rawContent) continue;
    const parts = rawContent.split("|").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;

    const target = parts[0];
    let items: string | undefined;
    let lines: string | undefined;
    let note: string | undefined;

    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      const eqIdx = part.indexOf("=");
      const colonIdx = part.indexOf(":");
      const sepIdx =
        eqIdx !== -1 && colonIdx !== -1
          ? Math.min(eqIdx, colonIdx)
          : eqIdx !== -1
            ? eqIdx
            : colonIdx;

      if (sepIdx !== -1) {
        const key = part.slice(0, sepIdx).trim().toLowerCase();
        const val = part.slice(sepIdx + 1).trim();
        if (key === "items") items = val;
        else if (key === "lines") lines = val;
        else if (key === "note") note = val;
      } else {
        if (/^L?\d+(?:-L?\d+)?(?:[\s,]+L?\d+(?:-L?\d+)?)*$/i.test(part)) {
          lines = part;
        }
      }
    }

    const lineRanges = lines ? parseLineRanges(lines) : undefined;
    directives.push({
      target,
      items,
      lines,
      lineRanges,
      note,
      raw: match[0],
    });
  }

  return directives;
}

/** Extract visible text from assistant message content, ignoring thinking and tool calls. */
export function extractVisibleAssistantText(msg: AgentMessage): string {
  const content = (msg as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const b of content) {
      if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text") {
        const t = (b as Record<string, unknown>).text;
        if (typeof t === "string") texts.push(t);
      }
    }
    return texts.join(" ");
  }
  return "";
}

/** Extract full payload text from a toolResult message content. */
export function extractPayloadText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const block = b as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      }
    }
    return texts.join("\n");
  }
  return "";
}

/** Host-injected synthetic user message prefixes that must never count as an external user turn. */
export const SYNTHETIC_USER_PREFIXES: readonly string[] = Object.freeze([
  "[Compacted Context Block:",
  "[Session Tree Outline",
  "[Working Memory",
  "[Phase Status",
  "[Notice:",
  "[Subtree Topology",
  "[Branch Handbook",
  "[Self-Compaction",
  "[Turn #",
  "[Subworker ",
  "[Steer from ",
  "[Direct-Steer",
  "[External Direct-Steer]",
  "[Advisory Steer]",
  "[Advisory Steer",
  "[Housekeeping Context Guidance",
  "[Advisory Context Guidance",
  "[Task Steer",
  "[Task Aborted:",
  "[Worker Error:",
  "[Worker Question",
  "[Hot Model Recovery]",
  "[DELEGATION MODE ACTIVE]",
  "[Session Report",
  "[SessionReport]",
  "[Delegation ",
  "[Delegation Control Snapshot]",
  "[delegation-advisory]",
  "[delegation-turn]",
  "[delegation-",
  "[Resident ",
  "[Offline Memory",
  "[System ",
  "[Background Job",
  "[后台任务完成]",
  "[READ-ONLY ",
  "[Auto-Retry",
  "[Auto-Metric]",
  "[QUOTA_EXHAUSTED_HALTED]",
  "[MANUAL_RESET]",
  "[SELF_COMPACT_REQUIRED]",
]);

/**
 * Generic structural patterns for role-prefixed synthetic headers (e.g.
 * `[<Role> Pulse Wakeup]` / `[<Role> Working Set]` / `[<Role> Recent Pulse Ledger]` /
 * `[<Role> Recovery Reconciliation]`), so no private role or profile word is ever hardcoded.
 */
export const SYNTHETIC_USER_HEADER_PATTERNS: readonly RegExp[] = Object.freeze([
  /^\[[^\]]+\s+(?:Pulse Wakeup|Working Set|Recent Pulse Ledger|Recovery Reconciliation)\]/i,
  /^\[[^\]]+\s+Steer\]/i,
  /^\[delegation-[a-z0-9_-]+\]/i,
]);

/** Merge built-in prefixes, optional env override, and caller-provided hook prefixes. */
export function getSyntheticUserPrefixes(options?: ToolRetentionOptions): string[] {
  const prefixes = new Set<string>(SYNTHETIC_USER_PREFIXES);
  const envVal = process.env.PI_SYNTHETIC_USER_PREFIXES;
  if (typeof envVal === "string" && envVal.trim()) {
    for (const item of envVal.split(",")) {
      const trimmed = item.trim();
      if (trimmed) prefixes.add(trimmed);
    }
  }
  if (options?.syntheticUserPrefixes) {
    for (const item of options.syntheticUserPrefixes) {
      const trimmed = item.trim();
      if (trimmed) prefixes.add(trimmed);
    }
  }
  return Array.from(prefixes);
}

function extractUserMessageText(msg: AgentMessage): string {
  const m = extractMessageRecord(msg);
  const content = m.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text") {
        const t = (b as Record<string, unknown>).text;
        if (typeof t === "string") text += `${t} `;
      }
    }
  }
  return text;
}

/** Determine whether a user message is a host/runtime-injected synthetic notice. */
export function isSyntheticUserMessage(
  msg: AgentMessage,
  options?: ToolRetentionOptions,
): boolean {
  if (!msg || msg.role !== "user") return false;
  const m = extractMessageRecord(msg);
  if (m.synthetic === true) return true;
  if (typeof m.customType === "string") return true;
  const normalized = extractUserMessageText(msg).trim().replace(/^[↳>]\s*/, "");
  for (const prefix of getSyntheticUserPrefixes(options)) {
    if (normalized.startsWith(prefix)) return true;
  }
  const firstLine = normalized.split(/\r?\n/, 1)[0]?.trim() ?? "";
  for (const pattern of SYNTHETIC_USER_HEADER_PATTERNS) {
    if (pattern.test(firstLine)) return true;
  }
  return false;
}

/** Determine whether a message represents an external user turn. */
export function isExternalUserMessage(
  msg: AgentMessage,
  options?: ToolRetentionOptions,
): boolean {
  if (!msg || msg.role !== "user") return false;
  if (isSyntheticUserMessage(msg, options)) return false;
  const normalized = extractUserMessageText(msg).trim().replace(/^[↳>]\s*/, "");
  return normalized.length > 0;
}

/** Classify tool result into Tier A (ephemeral inspect tools) or Tier C (default fidelity). */
export function classifyToolResult(
  toolName: string,
  textLength: number,
  isError: boolean | undefined,
  options?: ToolRetentionOptions,
): ToolRetentionTier {
  if (isError === true) return "tier_c";

  const ephemeralNames = getEphemeralToolNames(options);
  if (ephemeralNames.has(toolName.toLowerCase())) {
    return textLength > TIER_A_MIN_CHARS ? "tier_a" : "tier_c";
  }

  const controlNames = getControlToolNames(options);
  const controlPrefixes = getControlToolPrefixes(options);
  const lowerName = toolName.toLowerCase();

  if (controlNames.has(lowerName)) return "tier_c";
  for (const prefix of controlPrefixes) {
    if (lowerName.startsWith(prefix.toLowerCase())) return "tier_c";
  }

  // M9.7: Tier B abolished. All regular tool outputs stay verbatim (Tier C).
  return "tier_c";
}

function hasToolCallBlock(msg: AgentMessage): boolean {
  const content = extractMessageRecord(msg).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "toolCall",
  );
}

/**
 * Same-external-user-turn Tier A grace (P1-B).
 *
 * Keep the full Tier A payload as long as we are still inside the same external user turn
 * and every subsequent assistant message is a `toolUse` continuation (no final non-toolUse
 * reply yet). A non-toolUse assistant reply or a new external user message expires the
 * grace and allows the shell to be pinned.
 */
export function shouldKeepTierAGrace(
  messages: AgentMessage[],
  toolResultIndex: number,
  options?: ToolRetentionOptions,
): boolean {
  const afterMessages = messages.slice(toolResultIndex + 1);

  for (const msg of afterMessages) {
    if (isExternalUserMessage(msg, options)) {
      return false;
    }
    if (msg.role === "assistant") {
      const stopReason = extractMessageRecord(msg).stopReason;
      if (stopReason === "toolUse") continue;
      // P2-4: providers may omit stopReason on continuation messages; only treat it as
      // a tool step when an actual toolCall content block is present.
      if (stopReason === undefined && hasToolCallBlock(msg)) continue;
      return false;
    }
  }

  return true;
}

/** Positional + metadata context used to scope [[retain]] directive matching. */
export interface DirectiveMatchContext {
  /** Global message index of the toolResult being matched. */
  toolResultIndex?: number;
  /** Global message index where the directive was emitted. */
  directiveIndex?: number;
  /** Exclusive end of the toolResult's own turn (next external user message index). */
  turnEndIndex?: number;
  /** Result metadata haystack: toolCallId, tool call arguments, scalar details. */
  metadataText?: string;
  /** Global index of the next toolResult carrying the same toolName, when known. */
  nextSameToolResultIndex?: number;
}

interface IndexedDirective {
  directive: RetainDirective;
  index: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Boundary-aware token containment so short tokens (e.g. `e1`) cannot match inside words. */
function containsBoundaryToken(haystackLower: string, tokenLower: string): boolean {
  if (!haystackLower || !tokenLower) return false;
  if (tokenLower.length < 2) return false;
  if (/^[a-z0-9_.\-]+$/.test(tokenLower)) {
    const re = new RegExp(`(^|[^a-z0-9_])${escapeRegExp(tokenLower)}([^a-z0-9_]|$)`, "i");
    return re.test(haystackLower);
  }
  return haystackLower.includes(tokenLower);
}

/** Expand `items=` tokens, splitting `entryId=e1` / `worker=leaf:limit=50` into searchable parts. */
function directiveItemTokens(items: string | undefined): string[] {
  if (!items) return [];
  const tokens: string[] = [];
  for (const rawPart of items.split(",")) {
    const part = rawPart.trim().toLowerCase();
    if (!part) continue;
    tokens.push(part);
    const sepIdx = part.search(/[=:]/);
    if (sepIdx > 0) {
      const value = part.slice(sepIdx + 1).trim();
      if (value) {
        tokens.push(value);
        for (const sub of value.split(/[=:]/)) {
          const trimmed = sub.trim();
          if (trimmed) tokens.push(trimmed);
        }
      }
    }
  }
  return tokens;
}

/**
 * Score how well a directive matches a toolResult (0 = no match).
 * 3 = exact toolCallId / entryId identity; 2 = items token matched result metadata/content;
 * 1 = bare toolName fallback inside the same turn/grace window.
 */
function scoreDirectiveMatch(
  directive: RetainDirective,
  toolName: string,
  toolCallId: string | undefined,
  textPayload: string,
  entryId: string | undefined,
  context?: DirectiveMatchContext,
): number {
  const toolNameLower = toolName.toLowerCase();
  const targetLower = directive.target.trim().toLowerCase();
  const payloadLower = textPayload.toLowerCase();
  const metadataLower = (context?.metadataText ?? "").toLowerCase();
  const toolCallIdLower = toolCallId ? toolCallId.toLowerCase() : "";
  const entryIdLower = entryId ? entryId.toLowerCase() : "";
  const directiveIndex = context?.directiveIndex;
  const toolResultIndex = context?.toolResultIndex;

  // Directional gate: only directives emitted AFTER the toolResult may apply.
  if (directiveIndex !== undefined && toolResultIndex !== undefined && directiveIndex <= toolResultIndex) {
    return 0;
  }

  // 1. Strong identity: the directive names this exact toolCallId or entryId.
  if (toolCallIdLower && targetLower === toolCallIdLower) return 3;
  if (entryIdLower && targetLower === entryIdLower) return 3;

  // 2. Scoped items tokens must match result metadata (toolCallId/args/details) or content.
  if (directive.items) {
    const tokens = directiveItemTokens(directive.items);
    for (const token of tokens) {
      if (!token) continue;
      if (toolCallIdLower && token === toolCallIdLower) return 3;
      if (entryIdLower && token === entryIdLower) return 3;
      if (metadataLower && containsBoundaryToken(metadataLower, token)) return 2;
      if (payloadLower && containsBoundaryToken(payloadLower, token)) return 2;
    }
    // `items` explicitly scoped to other targets: never fall back to a bare toolName match.
    return 0;
  }

  // 3. Bare toolName fallback: only inside the same turn/grace window as the toolResult.
  if (targetLower === toolNameLower) {
    if (directiveIndex !== undefined && toolResultIndex !== undefined) {
      if (context?.turnEndIndex !== undefined && directiveIndex >= context.turnEndIndex) {
        return 0;
      }
      if (
        context?.nextSameToolResultIndex !== undefined &&
        context.nextSameToolResultIndex < directiveIndex
      ) {
        // A nearer toolResult with the same toolName sits before this directive: it owns it.
        return 0;
      }
    }
    return 1;
  }

  return 0;
}

export function matchesDirective(
  directive: RetainDirective,
  toolName: string,
  toolCallId: string | undefined,
  textPayload: string,
  entryId?: string,
  context?: DirectiveMatchContext,
): boolean {
  return scoreDirectiveMatch(directive, toolName, toolCallId, textPayload, entryId, context) > 0;
}

function findMatchingDirective(
  candidates: IndexedDirective[],
  toolName: string,
  toolCallId: string | undefined,
  textPayload: string,
  entryId: string | undefined,
  baseContext: Omit<DirectiveMatchContext, "directiveIndex">,
): RetainDirective | undefined {
  let best: { directive: RetainDirective; score: number; distance: number } | undefined;
  for (const candidate of candidates) {
    const context: DirectiveMatchContext = { ...baseContext, directiveIndex: candidate.index };
    const score = scoreDirectiveMatch(
      candidate.directive,
      toolName,
      toolCallId,
      textPayload,
      entryId,
      context,
    );
    if (score <= 0) continue;
    const distance =
      baseContext.toolResultIndex !== undefined
        ? Math.max(0, candidate.index - baseContext.toolResultIndex)
        : 0;
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { directive: candidate.directive, score, distance };
    }
  }
  return best?.directive;
}

/** Collect all directives emitted by assistant messages together with their message index. */
function collectIndexedDirectives(messages: AgentMessage[]): IndexedDirective[] {
  const candidates: IndexedDirective[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    const visible = extractVisibleAssistantText(msg);
    if (!visible) continue;
    for (const directive of parseRetainDirectives(visible)) {
      candidates.push({ directive, index: i });
    }
  }
  return candidates;
}

/** For each message index, the index of the next external user message after it (-1 when none). */
function buildNextExternalUserIndex(
  messages: AgentMessage[],
  options?: ToolRetentionOptions,
): number[] {
  const nextExternalUserAfter: number[] = new Array(messages.length).fill(-1);
  let nextUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    nextExternalUserAfter[i] = nextUser;
    if (isExternalUserMessage(messages[i], options)) nextUser = i;
  }
  return nextExternalUserAfter;
}

/** For each toolResult index, the index of the next toolResult carrying the same toolName. */
function buildNextSameToolResultIndex(messages: AgentMessage[]): Map<number, number> {
  const result = new Map<number, number>();
  const nextByToolName = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "toolResult") continue;
    const m = extractMessageRecord(msg);
    const name = typeof m.toolName === "string" ? m.toolName.toLowerCase() : "tool";
    const nextIdx = nextByToolName.get(name);
    if (nextIdx !== undefined) result.set(i, nextIdx);
    nextByToolName.set(name, i);
  }
  return result;
}

/** Map toolCallId -> compact JSON of the assistant toolCall arguments (metadata for items matching). */
function buildToolCallArgsIndex(messages: AgentMessage[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const msg of messages) {
    if (!msg || msg.role !== "assistant") continue;
    const content = extractMessageRecord(msg).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type !== "toolCall" || typeof b.id !== "string") continue;
      let argsText = "";
      try {
        argsText = b.arguments !== undefined ? JSON.stringify(b.arguments) : "";
      } catch {
        argsText = "";
      }
      index.set(b.id, argsText.slice(0, 4000));
    }
  }
  return index;
}

/** Build the metadata haystack for a toolResult (toolCallId, call arguments, scalar details). */
function buildResultMetadataText(
  msg: Record<string, unknown>,
  toolCallId: string,
  argsByCallId: Map<string, string>,
): string {
  const parts: string[] = [];
  if (toolCallId) {
    parts.push(toolCallId);
    const argsText = argsByCallId.get(toolCallId);
    if (argsText) parts.push(argsText);
  }
  const details = msg.details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        parts.push(`${key}=${String(value)}`);
      }
    }
  }
  return parts.join(" ");
}

export function formatTierARetainedText(
  toolName: string,
  directive: RetainDirective,
  snippets?: string,
): string {
  const meta: string[] = [`Tier A: ${toolName}`];
  if (directive.items) meta.push(`items=${directive.items}`);
  if (directive.note) meta.push(`note=${directive.note}`);
  const header = `[ToolResult retained (${meta.join(" | ")})]`;
  if (snippets && snippets.trim()) {
    return `${header}\n${snippets.trim()}`;
  }
  return header;
}

export function formatTierACompactedText(
  toolName: string,
  charCount: number,
  lineCount: number,
): string {
  return `[ToolResult compacted (Tier A: ${toolName}, ~${charCount} chars, ${lineCount} lines); no [[retain]] directive]`;
}


/**
 * Apply selective 2-tier tool retention to an AgentMessage sequence.
 * Only Tier A (ephemeral inspect tools, after a 1-hop grace) is collapsed in place;
 * all regular tool outputs stay verbatim for explicit `compact_commit` governance.
 */
export function applyToolRetention(
  messages: AgentMessage[],
  options?: ToolRetentionOptions,
): ToolRetentionResult {
  if (!messages || messages.length === 0) {
    return {
      messages: messages ?? [],
      appliedCount: 0,
      savedTokensTotal: 0,
      savedTokensByToolCallId: new Map(),
      savedTokensByEntryId: new Map(),
    };
  }

  if (isToolRetentionDisabledByEnv()) {
    return {
      messages,
      appliedCount: 0,
      savedTokensTotal: 0,
      savedTokensByToolCallId: new Map(),
      savedTokensByEntryId: new Map(),
    };
  }

  const sessionKey = options?.sessionKey ?? "default";

  // 1. Collect all directives from assistant messages together with their message index.
  const directiveCandidates = collectIndexedDirectives(messages);

  // 2. Positional helper tables for directional / scoped directive matching.
  const nextExternalUserAfter = buildNextExternalUserIndex(messages, options);
  const nextSameToolResultIndex = buildNextSameToolResultIndex(messages);
  const toolCallArgsById = buildToolCallArgsIndex(messages);

  const output: AgentMessage[] = [];
  let appliedCount = 0;
  let savedTokensTotal = 0;
  const savedTokensByToolCallId = new Map<string, number>();
  const savedTokensByEntryId = new Map<string, number>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "toolResult") {
      output.push(msg);
      continue;
    }

    const m = extractMessageRecord(msg);
    const toolName = typeof m.toolName === "string" ? m.toolName : "tool";
    const toolCallId = typeof m.toolCallId === "string" ? m.toolCallId : "";
    const isError = Boolean(m.isError);
    const payloadText = extractPayloadText(m.content);
    const charCount = payloadText.length;

    const tier = classifyToolResult(toolName, charCount, isError, options);

    if (tier === "tier_c") {
      output.push(msg);
      continue;
    }

    const matchContextBase = {
      toolResultIndex: i,
      turnEndIndex: nextExternalUserAfter[i] >= 0 ? nextExternalUserAfter[i] : undefined,
      nextSameToolResultIndex: nextSameToolResultIndex.get(i),
      metadataText: buildResultMetadataText(m, toolCallId, toolCallArgsById),
    };

    if (tier === "tier_a") {
      const keepGrace = shouldKeepTierAGrace(messages, i, options);
      if (keepGrace) {
        output.push(msg);
        continue;
      }

      // Grace expired: collapse tool result.
      const cacheKey = getRetentionKvCacheKey(sessionKey, toolCallId || `idx_${i}`);
      let stubText = kvCacheGet(sessionKey, cacheKey);

      if (!stubText) {
        const matched = findMatchingDirective(
          directiveCandidates,
          toolName,
          toolCallId,
          payloadText,
          undefined,
          matchContextBase,
        );
        if (matched) {
          let snippets = "";
          if (matched.lineRanges && matched.lineRanges.length > 0) {
            snippets = extractLineSnippets(payloadText, matched.lineRanges);
          }
          stubText = formatTierARetainedText(toolName, matched, snippets);
        } else {
          const lineCount = payloadText.split(/\r?\n/).length;
          stubText = formatTierACompactedText(toolName, charCount, lineCount);
        }
        kvCacheSet(sessionKey, cacheKey, stubText);
      }

      const origTokens = estimateTextTokens(payloadText);
      const stubTokens = estimateTextTokens(stubText);
      const saved = Math.max(0, origTokens - stubTokens);

      appliedCount++;
      savedTokensTotal += saved;
      if (toolCallId) savedTokensByToolCallId.set(toolCallId, saved);

      const clone: Record<string, unknown> = { ...m };
      clone.content = [{ type: "text", text: stubText }];
      output.push(clone as AgentMessage);
      continue;
    }

    output.push(msg);
  }

  return {
    messages: output,
    appliedCount,
    savedTokensTotal,
    savedTokensByToolCallId,
    savedTokensByEntryId,
  };
}

/**
 * Compute tool retention token savings across all slots in a branch analysis.
 * Excludes entries already folded, baked, or manually stubbed.
 */
export function computeBranchRetentionSavings(
  analysis: BranchAnalysis,
  options?: ToolRetentionOptions,
): Map<string, number> {
  const savings = new Map<string, number>();
  if (isToolRetentionDisabledByEnv()) return savings;

  const sessionKey = options?.sessionKey ?? "default";

  // Build a message list across all slots to test Tier A grace and directive positions accurately
  const allMessages: AgentMessage[] = [];
  const slotMsgIndices = new Map<number, number[]>();
  for (let i = 0; i < analysis.slots.length; i++) {
    const slot = analysis.slots[i];
    const indices: number[] = [];
    for (const msg of slot.visibleMessages) {
      indices.push(allMessages.length);
      allMessages.push(msg);
    }
    slotMsgIndices.set(i, indices);
  }

  // Collect directives with their global message index for directional / scoped matching.
  const directiveCandidates = collectIndexedDirectives(allMessages);
  const nextExternalUserAfter = buildNextExternalUserIndex(allMessages, options);
  const nextSameToolResultIndex = buildNextSameToolResultIndex(allMessages);
  const toolCallArgsById = buildToolCallArgsIndex(allMessages);

  // Identify manual stubs and baked stubs
  const manualStubIds = new Set(analysis.activeStubToolResults.map((s) => s.entryId));

  for (let i = 0; i < analysis.slots.length; i++) {
    const slot = analysis.slots[i];
    if (slot.isSystemEntry || slot.isBakedStub || manualStubIds.has(slot.entry.id)) {
      continue;
    }

    const toolResultMsg = slot.visibleMessages.find((m) => m.role === "toolResult");
    if (!toolResultMsg) continue;

    const m = extractMessageRecord(toolResultMsg);
    const toolName = typeof m.toolName === "string" ? m.toolName : "tool";
    const toolCallId = typeof m.toolCallId === "string" ? m.toolCallId : "";
    const isError = Boolean(m.isError);
    const payloadText = extractPayloadText(m.content);
    const charCount = payloadText.length;

    const tier = classifyToolResult(toolName, charCount, isError, options);
    if (tier === "tier_c") continue;

    const indices = slotMsgIndices.get(i) ?? [];
    const localToolIdx = slot.visibleMessages.indexOf(toolResultMsg);
    const msgIdx = indices[localToolIdx] ?? indices[0] ?? -1;

    const matchContextBase = {
      toolResultIndex: msgIdx >= 0 ? msgIdx : undefined,
      turnEndIndex:
        msgIdx >= 0 && nextExternalUserAfter[msgIdx] >= 0 ? nextExternalUserAfter[msgIdx] : undefined,
      nextSameToolResultIndex: msgIdx >= 0 ? nextSameToolResultIndex.get(msgIdx) : undefined,
      metadataText: buildResultMetadataText(m, toolCallId, toolCallArgsById),
    };
    const cacheKey = getRetentionKvCacheKey(sessionKey, toolCallId || `idx_${msgIdx}`);

    if (tier === "tier_a") {
      const keepGrace = msgIdx >= 0 ? shouldKeepTierAGrace(allMessages, msgIdx, options) : false;
      if (keepGrace) continue;

      // Read-only cache lookup: when applyToolRetention already KV-pinned this entry, the
      // estimate must use the exact pinned stub text byte-for-byte.
      let stubText = kvCacheGet(sessionKey, cacheKey);
      if (!stubText) {
        const matched = findMatchingDirective(
          directiveCandidates,
          toolName,
          toolCallId,
          payloadText,
          slot.entry.id,
          matchContextBase,
        );
        if (matched) {
          let snippets = "";
          if (matched.lineRanges && matched.lineRanges.length > 0) {
            snippets = extractLineSnippets(payloadText, matched.lineRanges);
          }
          stubText = formatTierARetainedText(toolName, matched, snippets);
        } else {
          const lineCount = payloadText.split(/\r?\n/).length;
          stubText = formatTierACompactedText(toolName, charCount, lineCount);
        }
      }

      const origTokens = slot.estimatedTokens;
      const stubTokens = estimateTextTokens(stubText);
      const saved = Math.max(0, origTokens - stubTokens);
      if (saved > 0) {
        savings.set(slot.entry.id, saved);
      }
    }
  }

  return savings;
}
