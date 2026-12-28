import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  withFileMutationQueue,
  type CompactionEntry,
  type ContextEditEntry,
  type CustomEntry,
  type FileEntry,
  type ModelChangeEntry,
  type SessionEntry,
  type SessionHeader,
  type SessionInfoEntry,
  type SessionMessageEntry,
  type ThinkingLevelChangeEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  DeleteSubtreePlan,
  DeleteSubtreeReport,
  EntrySkeleton,
  PersistedFoldRangeSkeleton,
  PersistedStubToolResult,
  PruneOptions,
  PruneReport,
  SelfContextFoldSkeletonData,
  SelfContextUnfoldSkeletonData,
  SessionHeaderSkeleton,
  SkeletonScanResult,
  StubToolResultPatch,
  WriteOp,
} from "./types.ts";
import {
  asFileEntry,
  asSessionHeader,
  extractMessageRecord,
} from "./record-guards.ts";

type LabelEntry = Extract<SessionEntry, { type: "label" }>;

export const DEFAULT_OVERWRITE_CUSTOM_TYPES: readonly string[] = [
  "delegation-state",
  "delegation-bg-state",
];

export const SELF_CONTEXT_FOLD_CUSTOM_TYPE = "self-context-fold";
export const SELF_CONTEXT_UNFOLD_CUSTOM_TYPE = "self-context-unfold";

/**
 * M10.7: capability switch for leaf three-phase context control and physical baking
 * of phase-replacement folds at idle boundaries (PI_CONTEXT_PHASE_CONTROL=1).
 * Zero role literals; defaults to false so foreground root sessions stay unchanged.
 */
export function isContextPhaseControlEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PI_CONTEXT_PHASE_CONTROL;
  return typeof raw === "string" && raw.trim().length > 0 && raw.trim() === "1";
}
export const ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE = "enhanced-tree-leaf-anchor";

const BACKUP_DIR_NAME = "pi-enhanced-tree-backups";
const DEFAULT_STREAM_READ_HIGH_WATER_MARK = 256 * 1024;
const DEFAULT_STREAM_WRITE_HIGH_WATER_MARK = 256 * 1024;
const PASSTHROUGH_COPY_CHUNK_BYTES = 256 * 1024;
const BRIEF_SUMMARY_MAX_CHARS = 100;
const NEWLINE_BUF = Buffer.from([0x0a]);

export interface SessionStreamReadResult {
  entries: FileEntry[];
  /** Exact raw byte size of the file read from disk. */
  rawBytes: number;
  /** Whether the last byte on disk was LF (0x0a). */
  endsWithNewline: boolean;
}

export interface ReadSessionStreamOptions {
  highWaterMark?: number;
}

export interface WriteSessionStreamOptions {
  highWaterMark?: number;
}

export interface AppendSessionStreamOptions {
  highWaterMark?: number;
  /** Prepend a leading LF before the first appended entry (when existing file did not end with LF). */
  prependNewline?: boolean;
}

export interface PruneModePreviews {
  keepBookmarks: PruneReport;
  allBranches: PruneReport;
  bakeFolds: PruneReport;
  allBranchesAndBakeFolds: PruneReport;
}

interface PersistedFoldRangeLike {
  startId: string;
  endId: string;
  summary: string;
  label?: string;
  originalEntryCount?: number;
}

interface SelfContextFoldDataLike {
  version?: 1 | 2;
  batchId: string;
  createdAt: string;
  induction?: string;
  currentGoal?: string;
  ranges: PersistedFoldRangeLike[];
  stubToolResults?: PersistedStubToolResult[];
}

interface SelfContextUnfoldDataLike {
  target?: string;
  unfoldedBatchIds?: string[];
}

interface ResolvedActiveFold {
  batchId: string;
  batchIds: string[];
  createdAt: string;
  createdAtMs: number;
  startId: string;
  endId: string;
  startIndex: number;
  endIndex: number;
  summary: string;
  label?: string;
  originalEntryCount: number;
}

interface ResolvedActiveStub {
  batchId: string;
  createdAt: string;
  entryId: string;
  entryIndex?: number;
  toolCallId?: string;
  toolName?: string;
  summary: string;
  label?: string;
  originalTokens: number;
  summaryTokens: number;
}

interface ActiveFoldBatch {
  controlEntryId: string;
  batchId: string;
  createdAt: string;
  ranges: PersistedFoldRangeSkeleton[];
  stubToolResults: PersistedStubToolResult[];
}

export interface ToolSpanDescriptor {
  type: SessionEntry["type"];
  role?: string;
  toolCallIds?: readonly string[];
  toolCallId?: string;
}

export interface AtomicToolSpan {
  start: number;
  end: number;
  kind: "paired" | "unclosed" | "orphan";
  toolCallIds: string[];
  matchedResultIndices: number[];
  isComplete: boolean;
}

export interface AtomicToolSpanResult {
  spans: AtomicToolSpan[];
  ownerIndexByResultIndex: Map<number, number>;
  resultIndicesByOwnerIndex: Map<number, number[]>;
}

/**
 * Strictly pair assistant `toolCall` IDs with subsequent `toolResult` entries along a linear branch path.
 * - Parallel `toolCall`s emitted by one `assistant` and all matching `toolResult`s merge into one span.
 * - Unclosed `toolCall`s (no matching `toolResult`) remain conservative single-entry spans `[i, i]`.
 * - Orphan `toolResult`s (no preceding matching `assistant`) remain conservative single-entry spans `[i, i]`.
 */
export function buildAtomicToolSpans(path: readonly ToolSpanDescriptor[]): AtomicToolSpanResult {
  const ownerByToolCallId = new Map<string, number>();
  const ownerToolCallIds = new Map<number, string[]>();
  const matchedToolCallsByOwner = new Map<number, Set<string>>();
  const resultIndicesByOwnerIndex = new Map<number, number[]>();
  const maxResultByOwner = new Map<number, number>();
  const ownerIndexByResultIndex = new Map<number, number>();
  const orphanResultIndices: number[] = [];

  for (let i = 0; i < path.length; i++) {
    const desc = path[i];
    if (!desc || desc.type !== "message") continue;

    if (desc.role === "assistant" && desc.toolCallIds && desc.toolCallIds.length > 0) {
      const validIds: string[] = [];
      const seen = new Set<string>();
      for (const tcId of desc.toolCallIds) {
        if (typeof tcId !== "string" || tcId.length === 0) continue;
        ownerByToolCallId.set(tcId, i);
        if (!seen.has(tcId)) {
          seen.add(tcId);
          validIds.push(tcId);
        }
      }
      if (validIds.length > 0) {
        ownerToolCallIds.set(i, validIds);
      }
    } else if (desc.role === "toolResult") {
      const tcId = typeof desc.toolCallId === "string" && desc.toolCallId.length > 0 ? desc.toolCallId : undefined;
      const ownerIdx = tcId !== undefined ? ownerByToolCallId.get(tcId) : undefined;
      if (ownerIdx !== undefined && ownerIdx < i) {
        ownerIndexByResultIndex.set(i, ownerIdx);
        let matchedIds = matchedToolCallsByOwner.get(ownerIdx);
        if (!matchedIds) {
          matchedIds = new Set<string>();
          matchedToolCallsByOwner.set(ownerIdx, matchedIds);
        }
        matchedIds.add(tcId!);
        let resList = resultIndicesByOwnerIndex.get(ownerIdx);
        if (!resList) {
          resList = [];
          resultIndicesByOwnerIndex.set(ownerIdx, resList);
        }
        resList.push(i);
        const prevMax = maxResultByOwner.get(ownerIdx) ?? ownerIdx;
        if (i > prevMax) {
          maxResultByOwner.set(ownerIdx, i);
        }
      } else {
        orphanResultIndices.push(i);
      }
    }
  }

  const spans: AtomicToolSpan[] = [];
  for (const [ownerIdx, toolCallIds] of ownerToolCallIds) {
    const matchedIds = matchedToolCallsByOwner.get(ownerIdx);
    const resultIndices = resultIndicesByOwnerIndex.get(ownerIdx) ?? [];
    const end = maxResultByOwner.get(ownerIdx) ?? ownerIdx;
    const isComplete = matchedIds !== undefined && toolCallIds.every((id) => matchedIds.has(id));
    spans.push({
      start: ownerIdx,
      end,
      kind: resultIndices.length > 0 ? "paired" : "unclosed",
      toolCallIds,
      matchedResultIndices: resultIndices,
      isComplete,
    });
  }
  for (const orphanIdx of orphanResultIndices) {
    const desc = path[orphanIdx];
    const tcId = typeof desc?.toolCallId === "string" && desc.toolCallId.length > 0 ? [desc.toolCallId] : [];
    spans.push({
      start: orphanIdx,
      end: orphanIdx,
      kind: "orphan",
      toolCallIds: tcId,
      matchedResultIndices: [],
      isComplete: false,
    });
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  return { spans, ownerIndexByResultIndex, resultIndicesByOwnerIndex };
}

function toToolSpanDescriptorFromEntry(entry: SessionEntry): ToolSpanDescriptor {
  if (entry.type !== "message") {
    return { type: entry.type };
  }
  const msg = entry.message;
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    const ids: string[] = [];
    for (const block of msg.content) {
      if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string" && block.id.length > 0) {
        ids.push(block.id);
      }
    }
    return {
      type: entry.type,
      role: msg.role,
      ...(ids.length > 0 ? { toolCallIds: ids } : {}),
    };
  }
  if (msg.role === "toolResult") {
    return {
      type: entry.type,
      role: msg.role,
      ...(typeof msg.toolCallId === "string" && msg.toolCallId.length > 0
        ? { toolCallId: msg.toolCallId }
        : {}),
    };
  }
  return { type: entry.type, role: msg.role };
}

export interface ValidateTreeOptions {
  /** Verify active self-context-fold boundaries are closed on every branch leaf. */
  validateActiveFolds?: boolean;
  /** Pre-existing broken fold anchor IDs (already absent prior to pruning) to ignore. */
  ignoreMissingFoldAnchorIds?: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidFoldRangeItem(item: unknown): item is PersistedFoldRangeLike {
  return (
    isRecord(item) &&
    typeof item.startId === "string" &&
    item.startId.length > 0 &&
    typeof item.endId === "string" &&
    item.endId.length > 0 &&
    typeof item.summary === "string"
  );
}

function isValidStubToolResultItem(item: unknown): item is PersistedStubToolResult {
  return (
    isRecord(item) &&
    typeof item.entryId === "string" &&
    item.entryId.trim().length > 0 &&
    typeof item.summary === "string" &&
    item.summary.trim().length > 0
  );
}

function normalizeStubToolResultItem(item: unknown): PersistedStubToolResult | null {
  if (!isValidStubToolResultItem(item)) return null;
  const raw = extractMessageRecord(item);
  return {
    entryId: detachString(raw.entryId as string),
    ...(typeof raw.toolCallId === "string" && raw.toolCallId.length > 0
      ? { toolCallId: detachString(raw.toolCallId) }
      : {}),
    ...(typeof raw.toolName === "string" && raw.toolName.length > 0
      ? { toolName: detachString(raw.toolName) }
      : {}),
    summary: detachString(raw.summary as string),
    ...(typeof raw.label === "string" && raw.label.length > 0
      ? { label: detachString(raw.label) }
      : {}),
    originalTokens:
      typeof raw.originalTokens === "number" && Number.isFinite(raw.originalTokens)
        ? raw.originalTokens
        : 0,
    summaryTokens:
      typeof raw.summaryTokens === "number" && Number.isFinite(raw.summaryTokens)
        ? raw.summaryTokens
        : 0,
  };
}

export function extractSelfContextFoldData(data: unknown): SelfContextFoldSkeletonData | undefined {
  if (!isRecord(data)) return undefined;
  if (data.version !== undefined && data.version !== 1 && data.version !== 2) {
    return undefined;
  }
  if (typeof data.batchId !== "string" || data.batchId.length === 0) return undefined;
  if (typeof data.createdAt !== "string") return undefined;
  if (!Array.isArray(data.ranges)) return undefined;
  if (data.stubToolResults !== undefined && !Array.isArray(data.stubToolResults)) return undefined;

  const ranges: PersistedFoldRangeSkeleton[] = [];
  for (const r of data.ranges) {
    if (isValidFoldRangeItem(r)) {
      ranges.push({
        startId: detachString(r.startId),
        endId: detachString(r.endId),
        summary: detachString(r.summary),
        ...(typeof r.label === "string" ? { label: detachString(r.label) } : {}),
        ...(typeof r.originalEntryCount === "number"
          ? { originalEntryCount: r.originalEntryCount }
          : {}),
      });
    }
  }

  const stubToolResults: PersistedStubToolResult[] = [];
  if (Array.isArray(data.stubToolResults)) {
    for (const s of data.stubToolResults) {
      const normalized = normalizeStubToolResultItem(s);
      if (normalized) {
        stubToolResults.push(normalized);
      }
    }
  }

  if (ranges.length === 0 && stubToolResults.length === 0) {
    return undefined;
  }

  return {
    ...(data.version === 1 || data.version === 2 ? { version: data.version } : {}),
    batchId: detachString(data.batchId),
    createdAt: detachString(data.createdAt),
    ...(typeof data.induction === "string" ? { induction: detachString(data.induction) } : {}),
    ...(typeof data.currentGoal === "string"
      ? { currentGoal: detachString(data.currentGoal) }
      : {}),
    ranges,
    ...(stubToolResults.length > 0 ? { stubToolResults } : {}),
  };
}

function isSelfContextFoldData(data: unknown): data is SelfContextFoldDataLike {
  if (!isRecord(data)) return false;
  if (data.version !== undefined && data.version !== 1 && data.version !== 2) {
    return false;
  }
  if (typeof data.batchId !== "string" || data.batchId.length === 0) return false;
  if (typeof data.createdAt !== "string") return false;
  if (!Array.isArray(data.ranges)) return false;
  if (data.stubToolResults !== undefined && !Array.isArray(data.stubToolResults)) return false;
  const hasRange = data.ranges.some(isValidFoldRangeItem);
  const hasStub = Array.isArray(data.stubToolResults)
    ? data.stubToolResults.some(isValidStubToolResultItem)
    : false;
  return hasRange || hasStub;
}

function isStubbedToolResultMessage(msg: unknown): boolean {
  return isRecord(msg) && isRecord(msg.details) && isRecord(msg.details.piStubbedToolResult);
}

function formatStubbedToolResultText(label: string | undefined, summary: string): string {
  return `[Stubbed Tool Result${label ? ` (${label})` : ""}]\n${summary}`;
}

function applyStubToToolResultMessage(
  msg: Record<string, unknown>,
  stub: StubToolResultPatch,
): boolean {
  if (msg.role !== "toolResult") return false;
  const existingDetails = isRecord(msg.details) ? msg.details : undefined;
  if (existingDetails && isRecord(existingDetails.piStubbedToolResult)) {
    return false;
  }
  if (stub.toolCallId && msg.toolCallId !== stub.toolCallId) {
    return false;
  }
  msg.content = [
    {
      type: "text",
      text: formatStubbedToolResultText(stub.label, stub.summary),
    },
  ];
  msg.details = {
    ...(existingDetails ?? {}),
    piStubbedToolResult: {
      batchId: stub.batchId,
      originalEntryId: stub.entryId,
      ...(stub.label ? { label: stub.label } : {}),
      originalTokens: stub.originalTokens,
      summaryTokens: stub.summaryTokens,
    },
  };
  return true;
}

function isSelfContextUnfoldData(data: unknown): data is SelfContextUnfoldDataLike {
  if (!isRecord(data)) return false;
  return typeof data.target === "string" || Array.isArray(data.unfoldedBatchIds);
}

function isInternalCustomType(customType: string): boolean {
  return (
    customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE ||
    customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE ||
    customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE
  );
}

export function generateUniqueId(existingIds: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const candidate = randomUUID().slice(0, 8);
    if (!existingIds.has(candidate)) {
      existingIds.add(candidate);
      return candidate;
    }
  }
  const fallback = randomUUID();
  existingIds.add(fallback);
  return fallback;
}

/**
 * Legacy helper retained for backward compatibility with existing tests.
 * Production prune, delete-subtree, and persistence paths must NOT call this
 * because joining a >512MB session into a single string hits V8's max string length (0x1fffffe8).
 */
export function serializeSessionJsonl(header: SessionHeader, entries: SessionEntry[]): string {
  const lines: string[] = [JSON.stringify(header)];
  for (const entry of entries) {
    lines.push(JSON.stringify(entry));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Compute the exact UTF-8 JSONL byte length of a list of entries without concatenating
 * them into a single giant string (`Buffer.byteLength(JSON.stringify(item), "utf8") + 1` per line).
 */
export function measureSessionEntriesBytes(entries: readonly FileEntry[]): number {
  let totalBytes = 0;
  for (const entry of entries) {
    totalBytes += Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
  }
  return totalBytes;
}

/**
 * Compute the exact UTF-8 JSONL byte length of a session header + entries without allocating
 * a whole-file joined string. Matches `Buffer.byteLength(serializeSessionJsonl(header, entries), "utf8")`.
 */
export function measureSessionJsonlBytes(
  header: SessionHeader,
  entries: readonly SessionEntry[],
): number {
  let totalBytes = Buffer.byteLength(JSON.stringify(header), "utf8") + 1;
  for (const entry of entries) {
    totalBytes += Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
  }
  return totalBytes;
}

function isWhitespaceOnly(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      code !== 0x20 &&
      code !== 0x09 &&
      code !== 0x0a &&
      code !== 0x0d &&
      code !== 0xfeff &&
      str[i]!.trim().length > 0
    ) {
      return false;
    }
  }
  return true;
}

function parseJsonlRecord(line: string): Record<string, unknown> | null {
  if (line.length === 0) return null;
  if (line.charCodeAt(0) !== 0x7b /* '{' */ && isWhitespaceOnly(line)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (isRecord(parsed) && typeof parsed.type === "string") {
      return parsed;
    }
    return null;
  } catch {
    // Skip malformed lines (matching parseSessionEntries)
    return null;
  }
}

function parseJsonlLine(line: string): FileEntry | null {
  const parsed = parseJsonlRecord(line);
  return parsed ? asFileEntry(parsed) : null;
}

function isAsciiWhitespaceBuffer(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const b = buf[i]!;
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d) {
      return false;
    }
  }
  return true;
}

function extractEntrySkeleton(
  parsed: Record<string, unknown>,
  lineIndex: number,
  byteOffset: number,
  strippedByteLength: number,
): EntrySkeleton {
  const type = detachString(String(parsed.type)) as SessionEntry["type"];
  const id = typeof parsed.id === "string" ? detachString(parsed.id) : "";
  const hasExplicitParentId = Object.prototype.hasOwnProperty.call(parsed, "parentId");
  const parentId = typeof parsed.parentId === "string" ? detachString(parsed.parentId) : null;
  const timestamp = typeof parsed.timestamp === "string" ? detachString(parsed.timestamp) : "";

  const skeleton: EntrySkeleton = {
    lineIndex,
    byteOffset,
    rawByteLength: strippedByteLength + 1,
    strippedByteLength,
    hasExplicitParentId,
    id,
    parentId,
    type,
    timestamp,
    briefSummary: summarizeParsedEntryBrief(parsed),
  };

  switch (type) {
    case "message": {
      const msg = isRecord(parsed.message) ? parsed.message : undefined;
      if (msg && typeof msg.role === "string") {
        skeleton.role = detachString(msg.role);
        if (msg.role === "assistant") {
          if (typeof msg.provider === "string") skeleton.provider = detachString(msg.provider);
          if (typeof msg.model === "string") skeleton.modelId = detachString(msg.model);
          if (Array.isArray(msg.content)) {
            const ids: string[] = [];
            for (const block of msg.content) {
              if (
                isRecord(block) &&
                block.type === "toolCall" &&
                typeof block.id === "string" &&
                block.id.length > 0
              ) {
                ids.push(detachString(block.id));
              }
            }
            if (ids.length > 0) {
              skeleton.toolCallIds = ids;
            }
          }
        } else if (msg.role === "toolResult") {
          if (typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) {
            skeleton.toolCallId = detachString(msg.toolCallId);
          }
          if (isRecord(msg.details) && isRecord(msg.details.piStubbedToolResult)) {
            skeleton.isStubbedToolResult = true;
            if (typeof msg.details.piStubbedToolResult.batchId === "string") {
              skeleton.stubbedByBatchId = detachString(msg.details.piStubbedToolResult.batchId);
            }
          }
        }
      }
      break;
    }
    case "custom": {
      if (typeof parsed.customType === "string") {
        skeleton.customType = detachString(parsed.customType);
      }
      // ONLY inspect parsed.data for self-context-fold / self-context-unfold.
      // Never touch CustomEntry.data for delegation-state or any other plugin payload!
      if (skeleton.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) {
        const foldData = extractSelfContextFoldData(parsed.data);
        if (foldData) {
          skeleton.foldData = foldData;
        }
      } else if (
        skeleton.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE &&
        isSelfContextUnfoldData(parsed.data)
      ) {
        const unfoldedBatchIds = Array.isArray(parsed.data.unfoldedBatchIds)
          ? parsed.data.unfoldedBatchIds
              .filter((item): item is string => typeof item === "string")
              .map(detachString)
          : undefined;
        skeleton.unfoldData = {
          ...(typeof parsed.data.target === "string"
            ? { target: detachString(parsed.data.target) }
            : {}),
          ...(unfoldedBatchIds ? { unfoldedBatchIds } : {}),
        };
      }
      break;
    }
    case "label": {
      if (typeof parsed.targetId === "string") {
        skeleton.targetId = detachString(parsed.targetId);
      }
      if (typeof parsed.label === "string") {
        skeleton.label = detachString(parsed.label);
      }
      break;
    }
    case "context_edit": {
      if (typeof parsed.targetId === "string") {
        skeleton.targetId = detachString(parsed.targetId);
      }
      break;
    }
    case "compaction": {
      if (typeof parsed.firstKeptEntryId === "string") {
        skeleton.firstKeptEntryId = detachString(parsed.firstKeptEntryId);
      }
      break;
    }
    case "model_change": {
      if (typeof parsed.provider === "string") skeleton.provider = detachString(parsed.provider);
      if (typeof parsed.modelId === "string") skeleton.modelId = detachString(parsed.modelId);
      break;
    }
    case "thinking_level_change": {
      if (typeof parsed.thinkingLevel === "string") {
        skeleton.thinkingLevel = detachString(parsed.thinkingLevel);
      }
      break;
    }
    case "session_info": {
      if (typeof parsed.name === "string") {
        skeleton.sessionInfoName = detachString(parsed.name);
      }
      break;
    }
  }

  return skeleton;
}

/**
 * Pass 1 of the Two-Pass Zero-Payload Skeleton Stream Engine:
 * Reads raw Buffer chunks, splits lines by byte `0x0a` (`\n`), tracks exact `(byteOffset, strippedByteLength)`
 * for Pass 2 byte-offset passthrough, and extracts lightweight `EntrySkeleton` metadata while immediately
 * dropping full `JSON.parse` payloads (never retaining `CustomEntry.data` or full `message.content`).
 */
export async function scanSessionSkeletonsStream(
  sessionFile: string,
  options?: ReadSessionStreamOptions,
): Promise<SkeletonScanResult> {
  let header: SessionHeaderSkeleton | null = null;
  const skeletons: EntrySkeleton[] = [];
  const pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let rawBytes = 0;
  let lastByte = -1;
  let currentOffset = 0;
  let lineStartOffset = 0;
  let lineIndex = 0;

  const processLineBuffer = (lineBuf: Buffer, rawLineStartOffset: number, currentLineIdx: number) => {
    const bomLen =
      currentLineIdx === 0 &&
      lineBuf.length >= 3 &&
      lineBuf[0] === 0xef &&
      lineBuf[1] === 0xbb &&
      lineBuf[2] === 0xbf
        ? 3
        : 0;
    const crLen = lineBuf.length > bomLen && lineBuf[lineBuf.length - 1] === 0x0d ? 1 : 0;
    const strippedByteLength = lineBuf.length - bomLen - crLen;
    if (strippedByteLength <= 0) return;

    const endExclusive = lineBuf.length - crLen;
    if (lineBuf[bomLen] !== 0x7b && isAsciiWhitespaceBuffer(lineBuf, bomLen, endExclusive)) {
      return;
    }

    const lineStr = lineBuf.toString("utf8", bomLen, endExclusive);
    const parsed = parseJsonlRecord(lineStr);
    if (!parsed) return;

    const byteOffset = rawLineStartOffset + bomLen;
    if (parsed.type === "session") {
      if (!header) {
        header = {
          header: asSessionHeader(structuredClone(parsed)),
          lineIndex: currentLineIdx,
          byteOffset,
          rawByteLength: strippedByteLength + 1,
          strippedByteLength,
        };
      }
      return;
    }

    skeletons.push(extractEntrySkeleton(parsed, currentLineIdx, byteOffset, strippedByteLength));
  };

  const stream = createReadStream(sessionFile, {
    highWaterMark: options?.highWaterMark ?? DEFAULT_STREAM_READ_HIGH_WATER_MARK,
  });

  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;
      rawBytes += chunk.length;
      lastByte = chunk[chunk.length - 1]!;

      let pos = 0;
      let nlIdx = chunk.indexOf(0x0a, pos);
      while (nlIdx !== -1) {
        const piece = chunk.subarray(pos, nlIdx);
        if (pendingChunks.length === 0) {
          processLineBuffer(piece, lineStartOffset, lineIndex);
        } else {
          if (piece.length > 0) {
            pendingChunks.push(piece);
            pendingBytes += piece.length;
          }
          const fullLine =
            pendingChunks.length === 1
              ? pendingChunks[0]!
              : Buffer.concat(pendingChunks, pendingBytes);
          pendingChunks.length = 0;
          pendingBytes = 0;
          processLineBuffer(fullLine, lineStartOffset, lineIndex);
        }
        lineIndex++;
        lineStartOffset = currentOffset + nlIdx + 1;
        pos = nlIdx + 1;
        nlIdx = chunk.indexOf(0x0a, pos);
      }

      if (pos < chunk.length) {
        const tailPiece = pos === 0 ? chunk : chunk.subarray(pos);
        pendingChunks.push(tailPiece);
        pendingBytes += tailPiece.length;
      }

      currentOffset += chunk.length;
    }

    if (pendingBytes > 0) {
      const finalLine =
        pendingChunks.length === 1
          ? pendingChunks[0]!
          : Buffer.concat(pendingChunks, pendingBytes);
      pendingChunks.length = 0;
      pendingBytes = 0;
      processLineBuffer(finalLine, lineStartOffset, lineIndex);
    }
  } finally {
    await closeStreamSafely(stream);
  }

  return {
    header,
    skeletons,
    rawBytes,
    endsWithNewline: lastByte === 0x0a,
  };
}

interface ClosableStream {
  readonly closed: boolean;
  readonly destroyed: boolean;
  destroy(): unknown;
  once(event: "close" | "error", listener: () => void): unknown;
}

async function closeStreamSafely(stream: ClosableStream): Promise<void> {
  if (stream.closed) return;
  const waitForClose = new Promise<void>((resolve) => {
    const done = () => resolve();
    stream.once("close", done);
    stream.once("error", done);
  });
  if (!stream.destroyed) {
    stream.destroy();
  }
  if (stream.closed) return;
  await waitForClose;
}

/**
 * Stream-parse a Pi session JSONL file line by line without ever loading the whole file
 * into a single JS string.
 *
 * - Decodes UTF-8 safely across arbitrary chunk boundaries via `StringDecoder("utf8")`.
 * - Accumulates exact raw file size (`rawBytes`) directly from raw Buffer chunks.
 * - Handles UTF-8 BOM at stream start, CRLF/LF line endings, blank lines, trailing line without LF,
 *   and skips malformed lines identically to `parseSessionEntries`.
 * - Avoids redundant whole-line copies or repeated `+=` concatenation on large single records.
 */
export async function readSessionEntriesStream(
  sessionFile: string,
  options?: ReadSessionStreamOptions,
): Promise<SessionStreamReadResult> {
  const entries: FileEntry[] = [];
  const decoder = new StringDecoder("utf8");
  const lineParts: string[] = [];
  let rawBytes = 0;
  let lastByte = -1;
  let isStartOfStream = true;

  const stream = createReadStream(sessionFile, {
    highWaterMark: options?.highWaterMark ?? DEFAULT_STREAM_READ_HIGH_WATER_MARK,
  });

  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;
      rawBytes += chunk.length;
      lastByte = chunk[chunk.length - 1]!;

      let text = decoder.write(chunk);
      if (text.length === 0) continue;

      if (isStartOfStream) {
        isStartOfStream = false;
        if (text.charCodeAt(0) === 0xfeff) {
          text = text.slice(1);
          if (text.length === 0) continue;
        }
      }

      let lineStart = 0;
      let newlineIndex = text.indexOf("\n", lineStart);
      while (newlineIndex !== -1) {
        const lineEnd =
          newlineIndex > lineStart && text.charCodeAt(newlineIndex - 1) === 0x0d
            ? newlineIndex - 1
            : newlineIndex;

        let line: string;
        if (lineParts.length === 0) {
          line = text.slice(lineStart, lineEnd);
        } else {
          if (lineEnd > lineStart) {
            lineParts.push(text.slice(lineStart, lineEnd));
          }
          line = lineParts.length === 1 ? lineParts[0]! : lineParts.join("");
          lineParts.length = 0;
        }

        const parsed = parseJsonlLine(line);
        if (parsed) {
          entries.push(parsed);
        }

        lineStart = newlineIndex + 1;
        newlineIndex = text.indexOf("\n", lineStart);
      }

      if (lineStart < text.length) {
        lineParts.push(lineStart === 0 ? text : text.slice(lineStart));
      }
    }

    const tail = decoder.end();
    if (tail.length > 0) {
      let remaining = tail;
      if (isStartOfStream) {
        isStartOfStream = false;
        if (remaining.charCodeAt(0) === 0xfeff) {
          remaining = remaining.slice(1);
        }
      }
      if (remaining.length > 0) {
        lineParts.push(remaining);
      }
    }

    if (lineParts.length > 0) {
      const finalLine = lineParts.length === 1 ? lineParts[0]! : lineParts.join("");
      lineParts.length = 0;
      const parsed = parseJsonlLine(finalLine);
      if (parsed) {
        entries.push(parsed);
      }
    }
  } finally {
    await closeStreamSafely(stream);
  }

  return {
    entries,
    rawBytes,
    endsWithNewline: lastByte === 0x0a,
  };
}

async function writeEntriesToFileStream(
  filePath: string,
  items: Iterable<FileEntry>,
  options?: {
    flags?: "w" | "a";
    highWaterMark?: number;
    prependNewline?: boolean;
  },
): Promise<number> {
  const stream = createWriteStream(filePath, {
    flags: options?.flags ?? "w",
    encoding: "utf8",
    highWaterMark: options?.highWaterMark ?? DEFAULT_STREAM_WRITE_HIGH_WATER_MARK,
  });

  let streamError: Error | null = null;
  let didFinish = false;
  let drainResolve: (() => void) | null = null;
  let drainReject: ((error: Error) => void) | null = null;
  let finishResolve: (() => void) | null = null;
  let finishReject: ((error: Error) => void) | null = null;

  const failPending = (error: Error) => {
    if (drainReject) {
      const reject = drainReject;
      drainResolve = null;
      drainReject = null;
      reject(error);
    }
    if (finishReject) {
      const reject = finishReject;
      finishResolve = null;
      finishReject = null;
      reject(error);
    }
  };

  stream.on("error", (err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!streamError) {
      streamError = error;
    }
    failPending(error);
  });

  stream.on("drain", () => {
    if (drainResolve) {
      const resolve = drainResolve;
      drainResolve = null;
      drainReject = null;
      resolve();
    }
  });

  stream.once("finish", () => {
    didFinish = true;
  });

  stream.once("close", () => {
    if (streamError) {
      failPending(streamError);
      return;
    }
    if (drainReject) {
      failPending(new Error("Write stream closed prematurely before draining."));
      return;
    }
    if (finishResolve) {
      const resolve = finishResolve;
      const reject = finishReject;
      finishResolve = null;
      finishReject = null;
      if (didFinish) {
        resolve();
      } else {
        reject?.(new Error("Write stream closed prematurely before finishing."));
      }
    }
  });

  const writeChunk = async (chunk: string): Promise<void> => {
    if (streamError) throw streamError;
    if (stream.destroyed || stream.closed) {
      throw new Error("Write stream closed unexpectedly.");
    }
    const ok = stream.write(chunk, "utf8");
    if (!ok) {
      await new Promise<void>((resolve, reject) => {
        if (streamError) {
          reject(streamError);
          return;
        }
        if (stream.destroyed || stream.closed) {
          reject(new Error("Write stream closed before draining."));
          return;
        }
        drainResolve = resolve;
        drainReject = reject;
      });
    }
  };

  try {
    if (options?.prependNewline) {
      await writeChunk("\n");
    }
    for (const item of items) {
      await writeChunk(`${JSON.stringify(item)}\n`);
    }

    await new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      if (stream.closed) {
        if (didFinish) resolve();
        else reject(new Error("Write stream closed before finishing."));
        return;
      }
      finishResolve = resolve;
      finishReject = reject;
      stream.end();
    });

    if (streamError) throw streamError;
    return stream.bytesWritten;
  } catch (error) {
    await closeStreamSafely(stream);
    throw error;
  }
}

/**
 * Stream-write a session header and all entries line-by-line with strict `drain` backpressure
 * handling, waiting for both `finish` and `close` so the file descriptor is fully released.
 */
export async function writeSessionJsonlStream(
  filePath: string,
  header: SessionHeader,
  entries: readonly SessionEntry[],
  options?: WriteSessionStreamOptions,
): Promise<number> {
  function* iterateLines(): Generator<FileEntry> {
    yield header;
    yield* entries;
  }
  return writeEntriesToFileStream(filePath, iterateLines(), {
    flags: "w",
    highWaterMark: options?.highWaterMark,
  });
}

/**
 * Stream-append newly grafted session entries to an existing JSONL file with `drain` backpressure.
 */
export async function appendSessionEntriesStream(
  filePath: string,
  entries: readonly SessionEntry[],
  options?: AppendSessionStreamOptions,
): Promise<number> {
  if (entries.length === 0) return 0;
  return writeEntriesToFileStream(filePath, entries, {
    flags: "a",
    highWaterMark: options?.highWaterMark,
    prependNewline: options?.prependNewline,
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function getRollingBackupPath(sessionId: string): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_") || "session";
  return join(tmpdir(), BACKUP_DIR_NAME, `${safeId}.bak.jsonl`);
}

function extractHeaderAndEntries(fileEntries: FileEntry[]): {
  header: SessionHeader;
  entries: SessionEntry[];
} {
  let header: SessionHeader | undefined;
  const entries: SessionEntry[] = [];
  for (const item of fileEntries) {
    if (item.type === "session") {
      if (!header) header = item;
    } else {
      entries.push(item);
    }
  }
  if (!header) {
    throw new Error("Session JSONL is missing a valid session header.");
  }
  return { header, entries };
}

function getAncestorChain(leafId: string, byId: Map<string, SessionEntry>): SessionEntry[] {
  const chain: SessionEntry[] = [];
  const visited = new Set<string>();
  let currentId: string | null = leafId;
  while (currentId !== null) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const entry = byId.get(currentId);
    if (!entry) break;
    chain.push(entry);
    currentId = entry.parentId ?? null;
  }
  chain.reverse();
  return chain;
}

function resolveActiveBatchesToEffective(
  activeBatches: readonly ActiveFoldBatch[],
  indexById: ReadonlyMap<string, number>,
): {
  effectiveRanges: ResolvedActiveFold[];
  effectiveStubs: ResolvedActiveStub[];
} {
  const effectiveRanges: ResolvedActiveFold[] = [];
  const effectiveStubByEntryId = new Map<string, ResolvedActiveStub>();

  for (const batch of activeBatches) {
    const createdAtMs = Date.parse(batch.createdAt) || Date.now();
    for (const r of batch.ranges) {
      const rawStart = indexById.get(r.startId);
      const rawEnd = indexById.get(r.endId);
      if (rawStart === undefined || rawEnd === undefined) continue;
      const startIndex = Math.min(rawStart, rawEnd);
      const endIndex = Math.max(rawStart, rawEnd);

      for (let i = effectiveRanges.length - 1; i >= 0; i--) {
        const existing = effectiveRanges[i]!;
        if (existing.startIndex <= endIndex && existing.endIndex >= startIndex) {
          effectiveRanges.splice(i, 1);
        }
      }

      effectiveRanges.push({
        batchId: batch.batchId,
        batchIds: [batch.batchId],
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
      });
    }

    for (const s of batch.stubToolResults) {
      effectiveStubByEntryId.set(s.entryId, {
        batchId: batch.batchId,
        createdAt: batch.createdAt,
        entryId: s.entryId,
        entryIndex: indexById.get(s.entryId),
        ...(s.toolCallId ? { toolCallId: s.toolCallId } : {}),
        ...(s.toolName ? { toolName: s.toolName } : {}),
        summary: s.summary,
        ...(s.label ? { label: s.label } : {}),
        originalTokens: s.originalTokens,
        summaryTokens: s.summaryTokens,
      });
    }
  }

  effectiveRanges.sort((a, b) => a.startIndex - b.startIndex);
  const effectiveStubs = Array.from(effectiveStubByEntryId.values());
  return { effectiveRanges, effectiveStubs };
}

function snapEffectiveRangesToAtomicSpans(
  ranges: readonly ResolvedActiveFold[],
  path: readonly ({ id: string } & ToolSpanDescriptor)[],
): ResolvedActiveFold[] {
  if (ranges.length === 0) return [];
  const { spans } = buildAtomicToolSpans(path);
  const pairedSpans = spans.filter((sp) => sp.kind === "paired");
  if (pairedSpans.length === 0) return [...ranges];

  const expanded: ResolvedActiveFold[] = ranges.map((r) => {
    let startIndex = r.startIndex;
    let endIndex = r.endIndex;
    let changed = true;
    while (changed) {
      changed = false;
      for (const sp of pairedSpans) {
        if (sp.start <= endIndex && sp.end >= startIndex) {
          if (sp.start < startIndex) {
            startIndex = sp.start;
            changed = true;
          }
          if (sp.end > endIndex) {
            endIndex = sp.end;
            changed = true;
          }
        }
      }
    }
    const expandedChanged = startIndex !== r.startIndex || endIndex !== r.endIndex;
    return {
      ...r,
      batchIds: [...r.batchIds],
      startIndex,
      endIndex,
      startId: path[startIndex]!.id,
      endId: path[endIndex]!.id,
      originalEntryCount: expandedChanged ? endIndex - startIndex + 1 : r.originalEntryCount,
    };
  });

  expanded.sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
  const merged: ResolvedActiveFold[] = [];
  for (const item of expanded) {
    const prev = merged[merged.length - 1];
    if (prev && item.startIndex <= prev.endIndex) {
      prev.endIndex = Math.max(prev.endIndex, item.endIndex);
      prev.endId = path[prev.endIndex]!.id;
      prev.originalEntryCount = prev.endIndex - prev.startIndex + 1;
      for (const bid of item.batchIds) {
        if (!prev.batchIds.includes(bid)) prev.batchIds.push(bid);
      }
      if (item.summary && item.summary !== prev.summary) {
        prev.summary = prev.summary ? `${prev.summary}\n\n${item.summary}` : item.summary;
      }
      if (!prev.label && item.label) {
        prev.label = item.label;
      }
    } else {
      merged.push(item);
    }
  }
  return merged;
}

interface FutureStateOverrides {
  hasModel: boolean;
  hasThinking: boolean;
  hasSessionInfo: boolean;
  customTypes: Set<string>;
  editedTargets: Set<string>;
}

/**
 * Compute, for each baked range in `effectiveRanges`, whether a later surviving entry
 * OR a later baked range already overrides model / thinking / session_info / custom / context_edit.
 */
function computeFutureStateForBakedRanges<
  T extends {
    id: string;
    type: SessionEntry["type"];
    customType?: string;
    targetId?: string;
    role?: string;
    sessionInfoName?: string;
  },
>(
  activePath: readonly T[],
  effectiveRanges: readonly ResolvedActiveFold[],
  controlEntryIds: ReadonlySet<string>,
): FutureStateOverrides[] {
  const foldedPathIndexSet = new Set<number>();
  for (const fold of effectiveRanges) {
    for (let i = fold.startIndex; i <= fold.endIndex; i++) {
      foldedPathIndexSet.add(i);
    }
  }

  const rangeMeta = effectiveRanges.map((fold) => {
    const sliceIds = new Set<string>();
    for (let i = fold.startIndex; i <= fold.endIndex; i++) {
      sliceIds.add(activePath[i]!.id);
    }
    let hasModel = false;
    let hasThinking = false;
    let hasSessionInfo = false;
    const customTypes = new Set<string>();
    const editedTargets = new Set<string>();
    for (let i = fold.startIndex; i <= fold.endIndex; i++) {
      const entry = activePath[i]!;
      if (entry.type === "model_change" || (entry.type === "message" && entry.role === "assistant")) {
        hasModel = true;
      } else if (entry.type === "thinking_level_change") {
        hasThinking = true;
      } else if (entry.type === "session_info" && entry.sessionInfoName !== undefined) {
        hasSessionInfo = true;
      } else if (entry.type === "custom" && entry.customType && !isInternalCustomType(entry.customType)) {
        customTypes.add(entry.customType);
      } else if (entry.type === "context_edit" && entry.targetId && !sliceIds.has(entry.targetId)) {
        editedTargets.add(entry.targetId);
      }
    }
    return { hasModel, hasThinking, hasSessionInfo, customTypes, editedTargets };
  });

  const results: FutureStateOverrides[] = [];
  for (let idx = 0; idx < effectiveRanges.length; idx++) {
    const fold = effectiveRanges[idx]!;
    let hasModel = false;
    let hasThinking = false;
    let hasSessionInfo = false;
    const customTypes = new Set<string>();
    const editedTargets = new Set<string>();

    for (let j = fold.endIndex + 1; j < activePath.length; j++) {
      if (foldedPathIndexSet.has(j)) continue;
      const afterEntry = activePath[j]!;
      if (controlEntryIds.has(afterEntry.id)) continue;
      if (
        afterEntry.type === "custom" &&
        afterEntry.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE
      ) {
        continue;
      }
      if (
        afterEntry.type === "model_change" ||
        (afterEntry.type === "message" && afterEntry.role === "assistant")
      ) {
        hasModel = true;
      }
      if (afterEntry.type === "thinking_level_change") hasThinking = true;
      if (afterEntry.type === "session_info" && afterEntry.sessionInfoName !== undefined) {
        hasSessionInfo = true;
      }
      if (
        afterEntry.type === "custom" &&
        afterEntry.customType &&
        !isInternalCustomType(afterEntry.customType)
      ) {
        customTypes.add(afterEntry.customType);
      }
      if (afterEntry.type === "context_edit" && afterEntry.targetId) {
        editedTargets.add(afterEntry.targetId);
      }
    }

    for (let m = idx + 1; m < rangeMeta.length; m++) {
      const later = rangeMeta[m]!;
      if (later.hasModel) hasModel = true;
      if (later.hasThinking) hasThinking = true;
      if (later.hasSessionInfo) hasSessionInfo = true;
      for (const ct of later.customTypes) customTypes.add(ct);
      for (const et of later.editedTargets) editedTargets.add(et);
    }

    results.push({ hasModel, hasThinking, hasSessionInfo, customTypes, editedTargets });
  }
  return results;
}

function resolveActiveFoldsOnPath(path: SessionEntry[]): {
  activeBatches: ActiveFoldBatch[];
  effectiveRanges: ResolvedActiveFold[];
  effectiveStubs: ResolvedActiveStub[];
  controlEntryIds: Set<string>;
} {
  const indexById = new Map<string, number>();
  path.forEach((entry, idx) => indexById.set(entry.id, idx));

  const activeBatches: ActiveFoldBatch[] = [];
  const controlEntryIds = new Set<string>();

  for (const entry of path) {
    if (entry.type !== "custom") continue;
    const customEntry = entry as CustomEntry;
    if (customEntry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) {
      const foldData = extractSelfContextFoldData(customEntry.data);
      if (foldData) {
        controlEntryIds.add(entry.id);
        activeBatches.push({
          controlEntryId: entry.id,
          batchId: foldData.batchId,
          createdAt: foldData.createdAt,
          ranges: foldData.ranges,
          stubToolResults: foldData.stubToolResults ?? [],
        });
      }
    } else if (
      customEntry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE &&
      isSelfContextUnfoldData(customEntry.data)
    ) {
      controlEntryIds.add(entry.id);
      const data = customEntry.data;
      if (data.target === "all") {
        activeBatches.length = 0;
      } else if (data.target === "last") {
        activeBatches.pop();
      } else if (Array.isArray(data.unfoldedBatchIds) && data.unfoldedBatchIds.length > 0) {
        const removeSet = new Set(data.unfoldedBatchIds);
        for (let i = activeBatches.length - 1; i >= 0; i--) {
          if (removeSet.has(activeBatches[i]!.batchId)) {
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

  const { effectiveRanges, effectiveStubs } = resolveActiveBatchesToEffective(
    activeBatches,
    indexById,
  );
  return { activeBatches, effectiveRanges, effectiveStubs, controlEntryIds };
}

function formatBakedFoldSummary(range: ResolvedActiveFold): string {
  const labelPart = range.label ? ` | ${range.label}` : "";
  const header = `[Compacted Context Block: ${range.startId}..${range.endId}${labelPart} | ${range.originalEntryCount} entries folded]`;
  return `${header}\n${range.summary.trim()}`;
}

/**
 * Order kept entries in strict parent-before-child topological order while ensuring
 * the subtree containing `preferredLeafId` is visited last (so when `preferredLeafId`
 * has no retained children, it is the final entry in the JSONL and SessionManager.open
 * automatically restores `leafId === preferredLeafId`).
 */
function orderEntriesForSerialization(
  entries: SessionEntry[],
  originalOrder: Map<string, number>,
  preferredLeafId: string | null,
): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  const childrenByParent = new Map<string | null, SessionEntry[]>();
  childrenByParent.set(null, []);

  for (const entry of entries) {
    byId.set(entry.id, entry);
  }
  for (const entry of entries) {
    const parentKey = entry.parentId !== null && byId.has(entry.parentId) ? entry.parentId : null;
    const list = childrenByParent.get(parentKey);
    if (list) {
      list.push(entry);
    } else {
      childrenByParent.set(parentKey, [entry]);
    }
  }

  const activeAncestors = new Set<string>();
  if (preferredLeafId && byId.has(preferredLeafId)) {
    let curr: string | null = preferredLeafId;
    const guard = new Set<string>();
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      activeAncestors.add(curr);
      curr = byId.get(curr)?.parentId ?? null;
    }
  }

  const orderIndex = (id: string): number => originalOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
  const sortSiblings = (list: SessionEntry[]): SessionEntry[] =>
    [...list].sort((a, b) => {
      const aActive = activeAncestors.has(a.id) ? 1 : 0;
      const bActive = activeAncestors.has(b.id) ? 1 : 0;
      if (aActive !== bActive) return aActive - bActive;
      return orderIndex(a.id) - orderIndex(b.id);
    });

  const ordered: SessionEntry[] = [];
  const visited = new Set<string>();
  const stack: SessionEntry[] = [];

  const roots = sortSiblings(childrenByParent.get(null) ?? []);
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push(roots[i]!);
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    ordered.push(current);

    const children = sortSiblings(childrenByParent.get(current.id) ?? []);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }

  if (ordered.length < entries.length) {
    for (const entry of entries) {
      if (!visited.has(entry.id)) {
        ordered.push(entry);
      }
    }
  }

  return ordered;
}

/**
 * Guarantee that `SessionManager.open()` lands on the exact active branch `[root .. targetLeafId]`
 * across hot reloads, restarts, and `/resume` without invoking `navigateTree` (which would step
 * back past `user`/`custom_message` entries).
 *
 * - If `targetLeafId` is already at EOF (no retained children), zero extra entries are written.
 * - If `targetLeafId` has retained children (e.g. a preserved bookmarked or sibling branch),
 *   appends a single lightweight custom leaf anchor (`enhanced-tree-leaf-anchor`) at EOF with
 *   `parentId: targetLeafId`. `buildSessionContext()` ignores custom entries, default tree filter
 *   hides them, and subsequent `prune` runs automatically strip/deduplicate old anchors.
 */
function ensurePersistedLeafAtEof(
  orderedEntries: SessionEntry[],
  targetLeafId: string | null,
  existingIds: Set<string>,
): { entries: SessionEntry[]; leafAnchorId?: string; persistedLeafId: string | null } {
  if (targetLeafId === null || orderedEntries.length === 0) {
    return { entries: orderedEntries, persistedLeafId: targetLeafId };
  }
  const lastEntry = orderedEntries[orderedEntries.length - 1];
  if (lastEntry && lastEntry.id === targetLeafId) {
    return { entries: orderedEntries, persistedLeafId: targetLeafId };
  }

  const anchorId = generateUniqueId(existingIds);
  const anchorEntry: CustomEntry<{ targetLeafId: string }> = {
    type: "custom",
    customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
    id: anchorId,
    parentId: targetLeafId,
    timestamp: new Date().toISOString(),
    data: { targetLeafId },
  };
  return {
    entries: [...orderedEntries, anchorEntry],
    leafAnchorId: anchorId,
    persistedLeafId: anchorId,
  };
}

/**
 * Remap any retained `CompactionEntry.firstKeptEntryId` whose original target entry was removed
 * (e.g. replaced by `bakeFolds`, deduplicated as an overwrite snapshot, or removed as an orphan).
 */
function remapCompactionFirstKeptIds(
  stitchedEntries: SessionEntry[],
  keptIds: Set<string>,
  originalById: Map<string, SessionEntry>,
  replacedBySummaryId?: Map<string, string>,
): void {
  for (const entry of stitchedEntries) {
    if (entry.type !== "compaction") continue;
    const comp = entry as CompactionEntry;
    if (keptIds.has(comp.firstKeptEntryId)) continue;

    const mappedSummary = replacedBySummaryId?.get(comp.firstKeptEntryId);
    if (mappedSummary && keptIds.has(mappedSummary)) {
      comp.firstKeptEntryId = mappedSummary;
      continue;
    }

    // Walk forward along the original branch from firstKeptEntryId toward this compaction entry
    const origPath = getAncestorChain(comp.id, originalById);
    const firstKeptIdx = origPath.findIndex((e) => e.id === comp.firstKeptEntryId);
    let remapped: string | undefined;
    if (firstKeptIdx >= 0) {
      for (let i = firstKeptIdx + 1; i < origPath.length; i++) {
        const candidate = origPath[i]!;
        if (keptIds.has(candidate.id)) {
          remapped = candidate.id;
          break;
        }
        const candidateSummary = replacedBySummaryId?.get(candidate.id);
        if (candidateSummary && keptIds.has(candidateSummary)) {
          remapped = candidateSummary;
          break;
        }
      }
    }
    comp.firstKeptEntryId = remapped ?? comp.id;
  }
}

/**
 * Validate all Pi v3 JSONL tree invariants before writing to disk:
 * - Valid session header
 * - Unique non-empty entry IDs
 * - No dangling parentId references
 * - No self-loops or cycles
 * - Valid root (at least one entry with parentId === null when non-empty)
 * - Expected leaf ID exists when non-null
 * - No orphan label or context_edit entries targeting missing IDs
 * - No compaction entries with dangling firstKeptEntryId
 * - Optional closure check on active self-context-fold boundaries
 */
export function validateSessionTree(
  header: SessionHeader | undefined,
  entries: SessionEntry[],
  expectedLeafId: string | null,
  options?: ValidateTreeOptions,
): void {
  if (!header || header.type !== "session" || !header.id) {
    throw new Error("Tree validation failed: missing or invalid session header.");
  }

  const byId = new Map<string, SessionEntry>();
  const hasChildren = new Set<string>();
  for (const entry of entries) {
    if (!entry.id || typeof entry.id !== "string") {
      throw new Error("Tree validation failed: entry has missing or non-string id.");
    }
    if (byId.has(entry.id)) {
      throw new Error(`Tree validation failed: duplicate entry id "${entry.id}".`);
    }
    byId.set(entry.id, entry);
    if (entry.parentId !== null) {
      hasChildren.add(entry.parentId);
    }
  }

  let rootCount = 0;
  for (const entry of entries) {
    if (entry.parentId === null) {
      rootCount++;
      continue;
    }
    if (entry.parentId === entry.id) {
      throw new Error(`Tree validation failed: self-loop detected on entry "${entry.id}".`);
    }
    if (!byId.has(entry.parentId)) {
      throw new Error(
        `Tree validation failed: broken parent link on entry "${entry.id}" -> missing parent "${entry.parentId}".`,
      );
    }
  }

  if (entries.length > 0 && rootCount === 0) {
    throw new Error("Tree validation failed: non-empty session has no root entry (parentId === null).");
  }

  // Cycle detection across all nodes
  const state = new Map<string, 1 | 2>();
  for (const entry of entries) {
    if (state.get(entry.id) === 2) continue;
    const trail: string[] = [];
    let curr: string | null = entry.id;
    while (curr !== null) {
      const s = state.get(curr);
      if (s === 2) break;
      if (s === 1) {
        throw new Error(`Tree validation failed: cycle detected involving entry "${curr}".`);
      }
      state.set(curr, 1);
      trail.push(curr);
      curr = byId.get(curr)?.parentId ?? null;
    }
    for (const id of trail) {
      state.set(id, 2);
    }
  }

  if (expectedLeafId !== null && !byId.has(expectedLeafId)) {
    throw new Error(`Tree validation failed: expected leaf "${expectedLeafId}" is missing.`);
  }

  for (const entry of entries) {
    if (entry.type === "label" && !byId.has(entry.targetId)) {
      throw new Error(
        `Tree validation failed: orphan label "${entry.id}" references missing target "${entry.targetId}".`,
      );
    }
    if (entry.type === "context_edit" && !byId.has(entry.targetId)) {
      throw new Error(
        `Tree validation failed: orphan context_edit "${entry.id}" references missing target "${entry.targetId}".`,
      );
    }
    if (entry.type === "compaction" && !byId.has(entry.firstKeptEntryId)) {
      throw new Error(
        `Tree validation failed: compaction "${entry.id}" has dangling firstKeptEntryId "${entry.firstKeptEntryId}".`,
      );
    }
  }

  if (options?.validateActiveFolds) {
    const ignore = options.ignoreMissingFoldAnchorIds;
    for (const entry of entries) {
      if (hasChildren.has(entry.id)) continue;
      const path = getAncestorChain(entry.id, byId);
      const pathIds = new Set(path.map((e) => e.id));
      const { activeBatches } = resolveActiveFoldsOnPath(path);
      for (const batch of activeBatches) {
        for (const r of batch.ranges) {
          if (!pathIds.has(r.startId) && !ignore?.has(r.startId)) {
            throw new Error(
              `Tree validation failed: active self-context-fold "${batch.batchId}" references missing startId "${r.startId}".`,
            );
          }
          if (!pathIds.has(r.endId) && !ignore?.has(r.endId)) {
            throw new Error(
              `Tree validation failed: active self-context-fold "${batch.batchId}" references missing endId "${r.endId}".`,
            );
          }
        }
        for (const s of batch.stubToolResults) {
          if (!pathIds.has(s.entryId) && !ignore?.has(s.entryId)) {
            throw new Error(
              `Tree validation failed: active self-context-fold "${batch.batchId}" references missing stub entryId "${s.entryId}".`,
            );
          }
        }
      }
    }
  }
}

function detachString(value: string): string {
  if (value.length === 0) return "";
  return Buffer.from(value, "utf8").toString("utf8");
}

function isWhitespaceCharCode(code: number, ch: string): boolean {
  if (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d
  ) {
    return true;
  }
  if (code > 0x20 && code < 0x7f) return false;
  return ch.trim().length === 0;
}

function normalizeBoundedText(text: string, maxLen: number): string {
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const ch = text[i]!;
    if (isWhitespaceCharCode(code, ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (out.length >= maxLen) break;
      out += " ";
      pendingSpace = false;
    }
    if (out.length >= maxLen) break;
    out += ch;
    if (out.length >= maxLen) break;
  }
  return detachString(out);
}

function normalizeBoundedMessageContent(content: unknown, maxLen: number): string {
  if (typeof content === "string") {
    return normalizeBoundedText(content, maxLen);
  }
  if (!Array.isArray(content)) return "";
  let out = "";
  let pendingSpace = false;

  const feed = (segment: string) => {
    if (segment.length === 0 || out.length >= maxLen) return;
    let sawNonWs = false;
    for (let i = 0; i < segment.length; i++) {
      const code = segment.charCodeAt(i);
      const ch = segment[i]!;
      if (isWhitespaceCharCode(code, ch)) {
        if (out.length > 0) pendingSpace = true;
        continue;
      }
      sawNonWs = true;
      if (pendingSpace) {
        if (out.length >= maxLen) return;
        out += " ";
        pendingSpace = false;
      }
      if (out.length >= maxLen) return;
      out += ch;
      if (out.length >= maxLen) return;
    }
    if (sawNonWs && out.length > 0) {
      pendingSpace = true;
    }
  };

  for (const block of content) {
    if (out.length >= maxLen) break;
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      feed(block.text);
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      feed(`[toolCall:${block.name}]`);
    }
  }
  return detachString(out);
}

function capBriefSummary(text: string): string {
  if (text.length <= BRIEF_SUMMARY_MAX_CHARS) {
    return detachString(text);
  }
  return detachString(text.slice(0, BRIEF_SUMMARY_MAX_CHARS));
}

function summarizeParsedEntryBrief(parsed: Record<string, unknown>): string {
  const type = typeof parsed.type === "string" ? parsed.type : "";
  switch (type) {
    case "message": {
      const msg = isRecord(parsed.message) ? parsed.message : undefined;
      const role = typeof msg?.role === "string" ? msg.role : "";
      if (role === "user" || role === "assistant" || role === "system") {
        const text = normalizeBoundedMessageContent(msg?.content, 72);
        return capBriefSummary(`${role}: ${text || "(empty)"}`);
      }
      if (role === "toolResult") {
        const toolName = typeof msg?.toolName === "string" ? msg.toolName : "tool";
        return capBriefSummary(`toolResult(${toolName})`);
      }
      if (role === "bashExecution") {
        const command = typeof msg?.command === "string" ? msg.command : "";
        return capBriefSummary(`bash: ${normalizeBoundedText(command, 72)}`);
      }
      return capBriefSummary(role);
    }
    case "custom_message":
      return capBriefSummary(
        `custom_message(${typeof parsed.customType === "string" ? parsed.customType : ""})`,
      );
    case "branch_summary":
      return capBriefSummary(
        `branch_summary: ${normalizeBoundedText(typeof parsed.summary === "string" ? parsed.summary : "", 72)}`,
      );
    case "compaction":
      return capBriefSummary(
        `compaction: ${normalizeBoundedText(typeof parsed.summary === "string" ? parsed.summary : "", 72)}`,
      );
    case "custom":
      return capBriefSummary(
        `custom(${typeof parsed.customType === "string" ? parsed.customType : ""})`,
      );
    case "label":
      return capBriefSummary(
        `label(${typeof parsed.label === "string" ? parsed.label : "cleared"} -> ${typeof parsed.targetId === "string" ? parsed.targetId : ""})`,
      );
    case "model_change":
      return capBriefSummary(
        `model(${typeof parsed.provider === "string" ? parsed.provider : ""}/${typeof parsed.modelId === "string" ? parsed.modelId : ""})`,
      );
    case "thinking_level_change":
      return capBriefSummary(
        `thinking(${typeof parsed.thinkingLevel === "string" ? parsed.thinkingLevel : ""})`,
      );
    case "session_info":
      return capBriefSummary(`title(${typeof parsed.name === "string" ? parsed.name : ""})`);
    case "context_edit":
      return capBriefSummary(
        `context_edit(${typeof parsed.targetId === "string" ? parsed.targetId : ""})`,
      );
    case "usage":
      return capBriefSummary(`usage(${typeof parsed.kind === "string" ? parsed.kind : ""})`);
    default:
      return capBriefSummary(type || "(unknown)");
  }
}

export function summarizeEntryBrief(entry: SessionEntry | undefined): string {
  if (!entry) return "(none)";
  return summarizeParsedEntryBrief(extractMessageRecord(entry));
}

export interface PruneEntriesOutcome {
  header: SessionHeader;
  entries: SessionEntry[];
  report: PruneReport;
}

/**
 * Pure in-memory physical pruning engine over parsed Pi v3 JSONL FileEntry[].
 */
export function pruneSessionEntries(
  fileEntries: FileEntry[],
  options?: PruneOptions,
): PruneEntriesOutcome {
  const { header, entries } = extractHeaderAndEntries(fileEntries);
  const allBranches = options?.allBranches === true;
  const bakeFolds = options?.bakeFolds === true;
  const overwriteTypes = new Set(options?.overwriteCustomTypes ?? DEFAULT_OVERWRITE_CUSTOM_TYPES);
  const removeTypes = new Set(options?.removeCustomTypes ?? []);

  const originalBytes =
    typeof options?.originalBytes === "number" &&
    Number.isFinite(options.originalBytes) &&
    options.originalBytes >= 0
      ? options.originalBytes
      : measureSessionJsonlBytes(header, entries);

  const byId = new Map<string, SessionEntry>();
  const originalParentById = new Map<string, string | null>();
  const originalOrder = new Map<string, number>();
  const hasChildrenOriginal = new Set<string>();

  entries.forEach((entry, idx) => {
    byId.set(entry.id, entry);
    originalParentById.set(entry.id, entry.parentId ?? null);
    originalOrder.set(entry.id, idx);
    if (entry.parentId !== null) {
      hasChildrenOriginal.add(entry.parentId);
    }
  });

  const requestedLeafId =
    options?.currentLeafId !== undefined
      ? options.currentLeafId
      : entries.length > 0
        ? entries[entries.length - 1]!.id
        : null;

  if (requestedLeafId !== null && !byId.has(requestedLeafId)) {
    throw new Error(`Active leaf entry "${requestedLeafId}" not found in session.`);
  }

  const activePath = requestedLeafId ? getAncestorChain(requestedLeafId, byId) : [];
  const activePathIds = new Set(activePath.map((e) => e.id));

  // Resolve effective non-empty labels across the session (matching SessionManager._buildIndex)
  const effectiveLabelEntryByTarget = new Map<string, LabelEntry>();
  for (const entry of entries) {
    if (entry.type !== "label") continue;
    if (entry.label && entry.label.trim().length > 0) {
      effectiveLabelEntryByTarget.set(entry.targetId, entry);
    } else {
      effectiveLabelEntryByTarget.delete(entry.targetId);
    }
  }

  // Step 1: Side-branch pruning
  const keptIds = new Set<string>(activePathIds);
  const preservedLabelAnchorTarget = new Map<string, string>();

  if (!allBranches) {
    for (const [targetId, labelEntry] of effectiveLabelEntryByTarget) {
      if (!byId.has(targetId)) continue;
      for (const ancestor of getAncestorChain(targetId, byId)) {
        keptIds.add(ancestor.id);
      }
      keptIds.add(labelEntry.id);
      preservedLabelAnchorTarget.set(labelEntry.id, targetId);
    }
  } else {
    for (const [targetId, labelEntry] of effectiveLabelEntryByTarget) {
      if (activePathIds.has(targetId) && activePathIds.has(labelEntry.id)) {
        keptIds.add(labelEntry.id);
      }
    }
  }

  let removedSideBranchCount = 0;
  for (const entry of entries) {
    if (!hasChildrenOriginal.has(entry.id) && !keptIds.has(entry.id)) {
      removedSideBranchCount++;
    }
  }
  const removedSideBranchEntries = entries.length - keptIds.size;

  // Step 2: Resolve active self-context-fold ranges and stubToolResults on active path and retained bookmarked side branches
  const activeFoldResolution = resolveActiveFoldsOnPath(activePath);
  const protectedFoldAnchorIds = new Set<string>();
  const preExistingMissingFoldAnchors = new Set<string>();
  const syntheticEntries = new Map<string, SessionEntry>();
  const replacedBySummaryId = new Map<string, string>();
  const replacedParentTarget = new Map<string, string>();
  const stubRewriteById = new Map<string, StubToolResultPatch>();
  const retainedControlEntryIds = new Set<string>();
  const existingIds = new Set(byId.keys());
  let bakedFoldCount = 0;
  let bakedFoldEntryCount = 0;

  const collectProtectedFoldAnchors = (path: SessionEntry[]) => {
    const pathIds = new Set(path.map((e) => e.id));
    const pathIndexById = new Map<string, number>();
    path.forEach((e, idx) => pathIndexById.set(e.id, idx));
    const descriptors = path.map(toToolSpanDescriptorFromEntry);
    const { ownerIndexByResultIndex } = buildAtomicToolSpans(descriptors);
    const resolution = resolveActiveFoldsOnPath(path);
    for (const batch of resolution.activeBatches) {
      for (const r of batch.ranges) {
        protectedFoldAnchorIds.add(r.startId);
        protectedFoldAnchorIds.add(r.endId);
        if (!pathIds.has(r.startId)) preExistingMissingFoldAnchors.add(r.startId);
        if (!pathIds.has(r.endId)) preExistingMissingFoldAnchors.add(r.endId);
      }
      for (const s of batch.stubToolResults) {
        protectedFoldAnchorIds.add(s.entryId);
        const resultIdx = pathIndexById.get(s.entryId);
        if (resultIdx === undefined) {
          preExistingMissingFoldAnchors.add(s.entryId);
          continue;
        }
        const desc = descriptors[resultIdx];
        if (
          desc?.type === "message" &&
          desc.role === "toolResult" &&
          (!s.toolCallId || desc.toolCallId === s.toolCallId)
        ) {
          const ownerIdx = ownerIndexByResultIndex.get(resultIdx);
          if (ownerIdx !== undefined) {
            protectedFoldAnchorIds.add(path[ownerIdx]!.id);
          }
        }
      }
    }
  };

  // Always protect unbaked folds on retained bookmarked side branches (even when bakeFolds === true!)
  if (!allBranches) {
    for (const targetId of effectiveLabelEntryByTarget.keys()) {
      if (!byId.has(targetId) || activePathIds.has(targetId)) continue;
      collectProtectedFoldAnchors(getAncestorChain(targetId, byId));
    }
  }

  if (!bakeFolds) {
    collectProtectedFoldAnchors(activePath);
  } else if (
    activeFoldResolution.effectiveRanges.length > 0 ||
    activeFoldResolution.effectiveStubs.length > 0 ||
    activeFoldResolution.controlEntryIds.size > 0
  ) {
    const activePathDescriptors = activePath.map(toToolSpanDescriptorFromEntry);
    const activePathToolSpans = buildAtomicToolSpans(activePathDescriptors);
    const activePathIndexById = new Map<string, number>();
    activePath.forEach((e, idx) => activePathIndexById.set(e.id, idx));

    const effectiveRanges = snapEffectiveRangesToAtomicSpans(
      activeFoldResolution.effectiveRanges,
      activePath.map((e, idx) => ({ id: e.id, ...activePathDescriptors[idx]! })),
    );
    const bakedRangeBatchIds = new Set<string>();
    const futureStates = computeFutureStateForBakedRanges(
      activePath.map((e) => ({
        id: e.id,
        type: e.type,
        customType: e.type === "custom" ? e.customType : undefined,
        targetId: e.type === "label" || e.type === "context_edit" ? e.targetId : undefined,
        role: e.type === "message" ? e.message.role : undefined,
        sessionInfoName: e.type === "session_info" ? e.name : undefined,
      })),
      effectiveRanges,
      activeFoldResolution.controlEntryIds,
    );

    let prevChainTailId: string | undefined;
    for (let rangeIdx = 0; rangeIdx < effectiveRanges.length; rangeIdx++) {
      const fold = effectiveRanges[rangeIdx]!;
      const prevFold = rangeIdx > 0 ? effectiveRanges[rangeIdx - 1] : undefined;
      const slice = activePath.slice(fold.startIndex, fold.endIndex + 1);
      if (slice.length === 0) continue;

      const sliceEntryIds = new Set(slice.map((e) => e.id));
      const firstEntry = slice[0]!;
      const sliceOriginalParent =
        prevFold && prevFold.endIndex === fold.startIndex - 1 && prevChainTailId !== undefined
          ? prevChainTailId
          : (originalParentById.get(firstEntry.id) ?? null);
      const baseOrder = originalOrder.get(firstEntry.id) ?? 0;

      // Determine surviving unbaked or later-range state overrides after this fold on the active path
      const future = futureStates[rangeIdx]!;
      const afterHasModel = future.hasModel;
      const afterHasThinking = future.hasThinking;
      const afterHasSessionInfo = future.hasSessionInfo;
      const afterCustomTypes = future.customTypes;
      const afterEditedTargets = future.editedTargets;

      // Separate any contiguous leading system entries at the front of slice
      let firstNonSystemPos = 0;
      const leadingSystemEntries: SessionEntry[] = [];
      while (firstNonSystemPos < slice.length) {
        const candidate = slice[firstNonSystemPos]!;
        if (candidate.type === "message" && candidate.message.role === "system") {
          leadingSystemEntries.push(candidate);
          firstNonSystemPos++;
        } else {
          break;
        }
      }

      // Scan remaining slice for net state deltas (mirroring range-compaction.ts)
      const midSystemIndexById = new Map<string, number>();
      let latestModelEntry: ModelChangeEntry | undefined;
      let latestModelIndex = -1;
      let latestModelSpec: { provider: string; modelId: string; timestamp: string } | undefined;
      let latestThinkingEntry: ThinkingLevelChangeEntry | undefined;
      let latestThinkingIndex = -1;
      let latestSessionInfoEntry: SessionInfoEntry | undefined;
      let latestSessionInfoIndex = -1;
      const latestCustomByType = new Map<string, { entry: CustomEntry; idx: number }>();
      const latestOutsideEditByTarget = new Map<string, { entry: ContextEditEntry; idx: number }>();
      const effectiveOutsideLabels: Array<{ entry: LabelEntry; idx: number }> = [];

      for (let i = firstNonSystemPos; i < slice.length; i++) {
        const entry = slice[i]!;
        if (entry.type === "message" && entry.message.role === "system") {
          midSystemIndexById.set(entry.id, i);
        } else if (entry.type === "model_change") {
          latestModelEntry = entry;
          latestModelIndex = i;
          latestModelSpec = {
            provider: entry.provider,
            modelId: entry.modelId,
            timestamp: entry.timestamp,
          };
        } else if (entry.type === "message" && entry.message.role === "assistant") {
          if (
            !latestModelEntry ||
            latestModelEntry.provider !== entry.message.provider ||
            latestModelEntry.modelId !== entry.message.model
          ) {
            latestModelEntry = undefined;
          }
          latestModelIndex = i;
          latestModelSpec = {
            provider: entry.message.provider,
            modelId: entry.message.model,
            timestamp: entry.timestamp,
          };
        } else if (entry.type === "thinking_level_change") {
          latestThinkingEntry = entry;
          latestThinkingIndex = i;
        } else if (entry.type === "session_info") {
          latestSessionInfoEntry = entry;
          latestSessionInfoIndex = i;
        } else if (entry.type === "custom" && !isInternalCustomType(entry.customType)) {
          latestCustomByType.set(entry.customType, { entry, idx: i });
        } else if (entry.type === "context_edit" && !sliceEntryIds.has(entry.targetId)) {
          latestOutsideEditByTarget.set(entry.targetId, { entry, idx: i });
        } else if (
          entry.type === "label" &&
          !sliceEntryIds.has(entry.targetId) &&
          effectiveLabelEntryByTarget.get(entry.targetId)?.id === entry.id
        ) {
          effectiveOutsideLabels.push({ entry, idx: i });
        }
      }

      // Build summary entry reusing firstEntry.timestamp to keep sibling getTree() order intact
      const summaryId = generateUniqueId(existingIds);
      const summaryTimestamp = firstEntry.timestamp;
      const summaryTimestampMs = Date.parse(summaryTimestamp) || fold.createdAtMs;
      const summaryEntry: SessionMessageEntry = {
        type: "message",
        id: summaryId,
        parentId: sliceOriginalParent,
        timestamp: summaryTimestamp,
        message: {
          role: "user",
          content: [{ type: "text", text: formatBakedFoldSummary(fold) }],
          timestamp: summaryTimestampMs,
        },
      };
      syntheticEntries.set(summaryId, summaryEntry);

      // Collect post-summary preserved state items in original chronological order
      const postSummaryItems: Array<{ entry: SessionEntry; idx: number }> = [];
      for (const [id, idx] of midSystemIndexById) {
        postSummaryItems.push({ entry: slice[idx]!, idx });
        void id;
      }
      if (!afterHasModel && latestModelSpec) {
        if (latestModelEntry) {
          postSummaryItems.push({ entry: latestModelEntry, idx: latestModelIndex });
        } else {
          const synthModelId = generateUniqueId(existingIds);
          const synthModel: ModelChangeEntry = {
            type: "model_change",
            id: synthModelId,
            parentId: summaryId,
            timestamp: latestModelSpec.timestamp,
            provider: latestModelSpec.provider,
            modelId: latestModelSpec.modelId,
          };
          syntheticEntries.set(synthModelId, synthModel);
          postSummaryItems.push({ entry: synthModel, idx: latestModelIndex });
        }
      }
      if (!afterHasThinking && latestThinkingEntry) {
        postSummaryItems.push({ entry: latestThinkingEntry, idx: latestThinkingIndex });
      }
      if (!afterHasSessionInfo && latestSessionInfoEntry && latestSessionInfoEntry.name !== undefined) {
        postSummaryItems.push({ entry: latestSessionInfoEntry, idx: latestSessionInfoIndex });
      }
      for (const [customType, item] of latestCustomByType) {
        if (!afterCustomTypes.has(customType)) {
          postSummaryItems.push(item);
        }
      }
      for (const [targetId, item] of latestOutsideEditByTarget) {
        if (!afterEditedTargets.has(targetId)) {
          postSummaryItems.push(item);
        }
      }
      for (const item of effectiveOutsideLabels) {
        postSummaryItems.push(item);
      }

      postSummaryItems.sort((a, b) => a.idx - b.idx);

      // Wire replacementChain strictly linearly: leadingSystems -> summaryEntry -> postSummaryItems
      const replacementChain: SessionEntry[] = [
        ...leadingSystemEntries,
        summaryEntry,
        ...postSummaryItems.map((item) => item.entry),
      ];
      const keptInSliceIds = new Set(replacementChain.map((e) => e.id));
      const chainTailId = replacementChain[replacementChain.length - 1]!.id;

      for (let i = 0; i < replacementChain.length; i++) {
        const item = replacementChain[i]!;
        const parentForItem = i === 0 ? sliceOriginalParent : replacementChain[i - 1]!.id;
        keptIds.add(item.id);
        originalParentById.set(item.id, parentForItem);
        originalOrder.set(item.id, baseOrder + i * 0.0001);
      }

      // Connect the next entry on activePath directly to chainTailId to guarantee zero forks
      const nextActiveEntry = activePath[fold.endIndex + 1];
      if (nextActiveEntry) {
        originalParentById.set(nextActiveEntry.id, chainTailId);
      }

      for (const foldedEntry of slice) {
        if (keptInSliceIds.has(foldedEntry.id)) continue;
        keptIds.delete(foldedEntry.id);
        replacedBySummaryId.set(foldedEntry.id, summaryId);
        replacedParentTarget.set(foldedEntry.id, chainTailId);
        bakedFoldEntryCount++;
      }
      prevChainTailId = chainTailId;
      for (const bid of fold.batchIds) {
        bakedRangeBatchIds.add(bid);
      }
      bakedFoldCount++;
    }

    // Apply in-place stubToolResults rewrites on surviving toolResult entries
    const unresolvedBatchIds = new Set<string>();
    const stubbedBatchIds = new Set<string>();
    for (const stub of activeFoldResolution.effectiveStubs) {
      if (replacedBySummaryId.has(stub.entryId)) {
        // Absorbed by a baked range — no rewrite needed
        continue;
      }
      const targetEntry = byId.get(stub.entryId);
      const targetIdx = activePathIndexById.get(stub.entryId);
      if (
        !targetEntry ||
        targetIdx === undefined ||
        !keptIds.has(stub.entryId) ||
        targetEntry.type !== "message" ||
        targetEntry.message.role !== "toolResult" ||
        (stub.toolCallId !== undefined && targetEntry.message.toolCallId !== stub.toolCallId)
      ) {
        unresolvedBatchIds.add(stub.batchId);
        if (targetIdx === undefined) {
          preExistingMissingFoldAnchors.add(stub.entryId);
        }
        continue;
      }

      protectedFoldAnchorIds.add(stub.entryId);
      const ownerIdx = activePathToolSpans.ownerIndexByResultIndex.get(targetIdx);
      if (ownerIdx !== undefined) {
        protectedFoldAnchorIds.add(activePath[ownerIdx]!.id);
      }

      if (isStubbedToolResultMessage(targetEntry.message)) {
        // Idempotent skip: toolResult is already stubbed on disk
        continue;
      }

      stubRewriteById.set(stub.entryId, {
        batchId: stub.batchId,
        entryId: stub.entryId,
        ...(stub.toolCallId ? { toolCallId: stub.toolCallId } : {}),
        summary: stub.summary,
        ...(stub.label ? { label: stub.label } : {}),
        originalTokens: stub.originalTokens,
        summaryTokens: stub.summaryTokens,
      });
      stubbedBatchIds.add(stub.batchId);
      bakedFoldEntryCount++;
    }
    for (const bid of stubbedBatchIds) {
      if (!bakedRangeBatchIds.has(bid)) {
        bakedFoldCount++;
      }
    }

    for (const batch of activeFoldResolution.activeBatches) {
      if (unresolvedBatchIds.has(batch.batchId) && keptIds.has(batch.controlEntryId)) {
        retainedControlEntryIds.add(batch.controlEntryId);
      }
    }

    // Remove self-context-fold and self-context-unfold control entries on the active path
    // unless a fold batch still has unresolved stubToolResults references.
    for (const controlId of activeFoldResolution.controlEntryIds) {
      if (retainedControlEntryIds.has(controlId)) continue;
      if (keptIds.delete(controlId)) {
        bakedFoldEntryCount++;
      }
    }
  }

  // Strip obsolete internal leaf anchors so repeated prunes never accumulate anchors
  const effectiveLabelTargetIds = new Set(effectiveLabelEntryByTarget.keys());
  for (const id of [...keptIds]) {
    const entry = byId.get(id);
    if (
      entry &&
      entry.type === "custom" &&
      entry.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE &&
      !protectedFoldAnchorIds.has(id) &&
      !effectiveLabelTargetIds.has(id)
    ) {
      keptIds.delete(id);
    }
  }

  // Step 3: Deduplicate overwrite-style custom snapshots along every kept branch path
  let dedupedSnapshotCount = 0;
  if (overwriteTypes.size > 0) {
    const keptChildrenCount = new Map<string, number>();
    for (const id of keptIds) {
      keptChildrenCount.set(id, 0);
    }

    const resolveNearestKeptParent = (id: string): string | null => {
      let curr = originalParentById.get(id) ?? null;
      const guard = new Set<string>([id]);
      while (curr !== null && !guard.has(curr)) {
        guard.add(curr);
        const mappedTail = replacedParentTarget.get(curr);
        if (mappedTail && mappedTail !== id) {
          if (keptIds.has(mappedTail)) {
            return mappedTail;
          }
          if (!guard.has(mappedTail)) {
            curr = mappedTail;
            continue;
          }
        }
        if (keptIds.has(curr) && curr !== id) {
          return curr;
        }
        curr = originalParentById.get(curr) ?? null;
      }
      return null;
    };

    for (const id of keptIds) {
      const parentId = resolveNearestKeptParent(id);
      if (parentId !== null) {
        keptChildrenCount.set(parentId, (keptChildrenCount.get(parentId) ?? 0) + 1);
      }
    }

    const keptLeafIds: string[] = [];
    for (const [id, childCount] of keptChildrenCount) {
      if (childCount === 0) {
        keptLeafIds.push(id);
      }
    }

    const protectedLatestSnapshotIds = new Set<string>();
    for (const leafId of keptLeafIds) {
      const seenTypes = new Set<string>();
      let curr: string | null = leafId;
      const guard = new Set<string>();
      while (curr !== null && !guard.has(curr)) {
        guard.add(curr);
        const entry = byId.get(curr);
        if (entry && entry.type === "custom" && overwriteTypes.has(entry.customType)) {
          if (!seenTypes.has(entry.customType)) {
            seenTypes.add(entry.customType);
            protectedLatestSnapshotIds.add(entry.id);
          }
        }
        curr = resolveNearestKeptParent(curr);
      }
    }

    for (const id of [...keptIds]) {
      const entry = byId.get(id);
      if (!entry || entry.type !== "custom" || !overwriteTypes.has(entry.customType)) continue;
      if (protectedLatestSnapshotIds.has(id)) continue;
      if (protectedFoldAnchorIds.has(id)) continue;
      keptIds.delete(id);
      dedupedSnapshotCount++;
    }
  }

  if (removeTypes.size > 0) {
    for (const id of [...keptIds]) {
      const entry = byId.get(id);
      if (entry && entry.type === "custom" && removeTypes.has(entry.customType)) {
        keptIds.delete(id);
      }
    }
  }

  // Step 4: Remove orphan label entries (and orphan context_edit entries) targeting removed nodes
  let removedOrphanLabelCount = 0;
  let orphanPassChanged = true;
  while (orphanPassChanged) {
    orphanPassChanged = false;
    for (const id of [...keptIds]) {
      const entry = byId.get(id);
      if (!entry) continue;
      if (entry.type === "label") {
        if (!keptIds.has(entry.targetId)) {
          keptIds.delete(id);
          removedOrphanLabelCount++;
          orphanPassChanged = true;
        }
      } else if (entry.type === "context_edit") {
        if (!keptIds.has(entry.targetId)) {
          keptIds.delete(id);
          orphanPassChanged = true;
        }
      }
    }
  }

  // Resolve final logical active leaf ID
  let finalLeafId: string | null = requestedLeafId;
  if (finalLeafId !== null && !keptIds.has(finalLeafId)) {
    let curr: string | null = finalLeafId;
    const guard = new Set<string>();
    finalLeafId = null;
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      const mappedTail = replacedParentTarget.get(curr);
      if (mappedTail) {
        if (keptIds.has(mappedTail)) {
          finalLeafId = mappedTail;
          break;
        }
        if (!guard.has(mappedTail)) {
          curr = mappedTail;
          continue;
        }
      }
      if (keptIds.has(curr)) {
        finalLeafId = curr;
        break;
      }
      curr = originalParentById.get(curr) ?? null;
    }
  }

  // Step 5: Clone kept entries and re-stitch parentId pointers to nearest kept ancestor
  let reparentedCount = 0;
  const stitchedEntries: SessionEntry[] = [];

  const findNearestKeptAncestor = (entryId: string, initialParentId: string | null): string | null => {
    let curr = initialParentId;
    const guard = new Set<string>([entryId]);
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      const mappedTail = replacedParentTarget.get(curr);
      if (mappedTail && mappedTail !== entryId) {
        if (keptIds.has(mappedTail)) {
          return mappedTail;
        }
        if (!guard.has(mappedTail)) {
          curr = mappedTail;
          continue;
        }
      }
      if (keptIds.has(curr)) {
        return curr;
      }
      curr = originalParentById.get(curr) ?? null;
    }
    return null;
  };

  for (const id of keptIds) {
    const rawEntry = syntheticEntries.get(id) ?? byId.get(id);
    if (!rawEntry) continue;
    const cloned = structuredClone(rawEntry);
    const originalRawParent = rawEntry.parentId ?? null;
    const overriddenParent = originalParentById.has(id)
      ? (originalParentById.get(id) ?? null)
      : originalRawParent;
    let nextParent = findNearestKeptAncestor(cloned.id, overriddenParent);

    if (nextParent === null && cloned.type === "label") {
      const targetAnchor = preservedLabelAnchorTarget.get(cloned.id);
      if (targetAnchor && targetAnchor !== cloned.id && keptIds.has(targetAnchor)) {
        nextParent = targetAnchor;
      }
    }

    if (nextParent !== originalRawParent) {
      reparentedCount++;
    }
    cloned.parentId = nextParent;

    // In-place stubToolResult rewrite (preserves id, parentId, timestamp, role, toolCallId, toolName, isError)
    const stubPatch = stubRewriteById.get(cloned.id);
    if (stubPatch && cloned.type === "message") {
      applyStubToToolResultMessage(extractMessageRecord(cloned.message), stubPatch);
    }

    // If a retained self-context-fold references a shared-prefix entry (range or stubToolResult)
    // that was baked into a summary node on the active path, remap/drop endpoints so fold boundaries remain closed.
    if (
      replacedBySummaryId.size > 0 &&
      cloned.type === "custom" &&
      cloned.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
      isSelfContextFoldData(cloned.data)
    ) {
      const dropBakedRanges = retainedControlEntryIds.has(cloned.id);
      if (dropBakedRanges) {
        cloned.data.ranges = cloned.data.ranges.filter(
          (r) =>
            !(
              !keptIds.has(r.startId) &&
              replacedBySummaryId.has(r.startId) &&
              !keptIds.has(r.endId) &&
              replacedBySummaryId.has(r.endId)
            ),
        );
      }
      for (const r of cloned.data.ranges) {
        if (!keptIds.has(r.startId) && replacedBySummaryId.has(r.startId)) {
          r.startId = replacedBySummaryId.get(r.startId)!;
        }
        if (!keptIds.has(r.endId) && replacedBySummaryId.has(r.endId)) {
          r.endId = replacedBySummaryId.get(r.endId)!;
        }
      }
      if (Array.isArray(cloned.data.stubToolResults)) {
        for (const s of cloned.data.stubToolResults) {
          if (!keptIds.has(s.entryId) && replacedBySummaryId.has(s.entryId)) {
            s.entryId = replacedBySummaryId.get(s.entryId)!;
          }
        }
      }
    }

    stitchedEntries.push(cloned);
  }

  // Remap any CompactionEntry.firstKeptEntryId pointing to removed/baked entries
  remapCompactionFirstKeptIds(stitchedEntries, keptIds, byId, replacedBySummaryId);

  const orderedEntries = orderEntriesForSerialization(stitchedEntries, originalOrder, finalLeafId);
  const { entries: finalEntries, leafAnchorId, persistedLeafId } = ensurePersistedLeafAtEof(
    orderedEntries,
    finalLeafId,
    existingIds,
  );

  // Step 6: Strict tree invariant validation (including active fold anchor closure)
  validateSessionTree(header, finalEntries, persistedLeafId, {
    validateActiveFolds: true,
    ignoreMissingFoldAnchorIds: preExistingMissingFoldAnchors,
  });

  const prunedBytes = measureSessionJsonlBytes(header, finalEntries);

  return {
    header,
    entries: finalEntries,
    report: {
      sessionId: header.id,
      dryRun: false,
      allBranches,
      bakeFolds,
      originalEntryCount: entries.length,
      prunedEntryCount: finalEntries.length,
      originalBytes,
      prunedBytes,
      removedSideBranchCount,
      removedSideBranchEntries,
      dedupedSnapshotCount,
      removedOrphanLabelCount,
      bakedFoldCount,
      bakedFoldEntryCount,
      reparentedCount,
      currentLeafId: finalLeafId,
      leafAnchorId,
      persistedLeafId,
    },
  };
}

function isProtectedRootSystemEntry(entry: SessionEntry, byId: Map<string, SessionEntry>): boolean {
  if (entry.type !== "message" || entry.message.role !== "system") return false;
  let curr: string | null = entry.parentId ?? null;
  const guard = new Set<string>();
  while (curr !== null && !guard.has(curr)) {
    guard.add(curr);
    const parent = byId.get(curr);
    if (!parent) break;
    const isSetup =
      (parent.type === "message" && parent.message.role === "system") ||
      parent.type === "model_change" ||
      parent.type === "thinking_level_change" ||
      parent.type === "session_info";
    if (!isSetup) return false;
    curr = parent.parentId ?? null;
  }
  return true;
}

export interface DeleteSubtreeOutcome {
  header: SessionHeader;
  entries: SessionEntry[];
  plan: DeleteSubtreePlan;
}

/**
 * Plan and compute physical deletion of a node and its entire descendant subtree,
 * enforcing:
 * 1. Tool-span fixpoint snapping (any toolResult inside the deleted subtree whose owning
 *    assistant(toolCall) lies outside snaps effectiveRoot upward to that assistant(toolCall))
 * 2. Root initialization protection (including setup ancestors of root system entry)
 * 3. Orphan label & context_edit cleanup
 * 4. Active leaf rollback (distinguishing subtree membership vs collateral orphan leaf on main branch)
 * 5. Persistent EOF leaf anchoring when nextLeafId still has retained children
 */
export function planDeleteSubtree(
  fileEntries: FileEntry[],
  requestedEntryId: string,
  options?: { currentLeafId?: string | null; originalBytes?: number },
): DeleteSubtreeOutcome {
  const { header, entries } = extractHeaderAndEntries(fileEntries);
  const originalBytes =
    typeof options?.originalBytes === "number" &&
    Number.isFinite(options.originalBytes) &&
    options.originalBytes >= 0
      ? options.originalBytes
      : measureSessionJsonlBytes(header, entries);

  const byId = new Map<string, SessionEntry>();
  const originalParentById = new Map<string, string | null>();
  const originalOrder = new Map<string, number>();
  const childrenByParent = new Map<string | null, SessionEntry[]>();

  entries.forEach((entry, idx) => {
    byId.set(entry.id, entry);
    originalParentById.set(entry.id, entry.parentId ?? null);
    originalOrder.set(entry.id, idx);
    const parentKey = entry.parentId ?? null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(entry);
    else childrenByParent.set(parentKey, [entry]);
  });

  const previousLeafId =
    options?.currentLeafId !== undefined
      ? options.currentLeafId
      : entries.length > 0
        ? entries[entries.length - 1]!.id
        : null;

  const invalidOutcome = (reason: string): DeleteSubtreeOutcome => ({
    header,
    entries,
    plan: {
      valid: false,
      reason,
      requestedEntryId,
      effectiveRootId: requestedEntryId,
      snappedToToolCall: false,
      targetSummary: summarizeEntryBrief(byId.get(requestedEntryId)),
      deletedEntryIds: new Set(),
      deletedSubtreeEntryCount: 0,
      removedOrphanLabelCount: 0,
      removedOrphanContextEditCount: 0,
      totalRemovedEntries: 0,
      includesCurrentLeaf: false,
      previousLeafId,
      nextLeafId: previousLeafId,
      persistedLeafId: previousLeafId,
      nextLeafSummary: previousLeafId ? summarizeEntryBrief(byId.get(previousLeafId)) : null,
      originalEntryCount: entries.length,
      remainingEntryCount: entries.length,
      originalBytes,
      remainingBytes: originalBytes,
    },
  });

  if (!requestedEntryId || requestedEntryId === header.id) {
    return invalidOutcome("Cannot delete the session header.");
  }

  const requestedEntry = byId.get(requestedEntryId);
  if (!requestedEntry) {
    return invalidOutcome(`Entry "${requestedEntryId}" was not found in the session.`);
  }

  // 1. Tool-span boundary snapping fixpoint across the entire candidate deleted subtree
  let effectiveRootId = requestedEntryId;
  let deletedSubtreeIds = new Set<string>();

  while (true) {
    deletedSubtreeIds = new Set<string>();
    const bfsQueue: string[] = [effectiveRootId];
    while (bfsQueue.length > 0) {
      const curr = bfsQueue.shift()!;
      if (deletedSubtreeIds.has(curr)) continue;
      deletedSubtreeIds.add(curr);
      for (const child of childrenByParent.get(curr) ?? []) {
        bfsQueue.push(child.id);
      }
    }

    const pathToRoot = getAncestorChain(effectiveRootId, byId);
    const ancestorsOutside = pathToRoot.slice(0, -1);
    const ownerIdxByToolCallId = new Map<string, number>();

    for (let i = 0; i < ancestorsOutside.length; i++) {
      const anc = ancestorsOutside[i]!;
      if (
        anc.type === "message" &&
        anc.message.role === "assistant" &&
        Array.isArray(anc.message.content)
      ) {
        for (const block of anc.message.content) {
          if (
            isRecord(block) &&
            block.type === "toolCall" &&
            typeof block.id === "string" &&
            block.id.length > 0
          ) {
            ownerIdxByToolCallId.set(block.id, i);
          }
        }
      }
    }

    let shallowestOwnerIdx = Number.POSITIVE_INFINITY;
    for (const id of deletedSubtreeIds) {
      const entry = byId.get(id);
      if (
        entry?.type === "message" &&
        entry.message.role === "toolResult" &&
        typeof entry.message.toolCallId === "string" &&
        entry.message.toolCallId.length > 0
      ) {
        const ownerIdx = ownerIdxByToolCallId.get(entry.message.toolCallId);
        if (ownerIdx !== undefined && ownerIdx < shallowestOwnerIdx) {
          shallowestOwnerIdx = ownerIdx;
        }
      }
    }

    if (Number.isFinite(shallowestOwnerIdx)) {
      effectiveRootId = ancestorsOutside[shallowestOwnerIdx]!.id;
      continue;
    }
    break;
  }

  const effectiveRoot = byId.get(effectiveRootId)!;
  const snappedToToolCall = effectiveRootId !== requestedEntryId;

  // 2. Root initialization protection across the entire deleted subtree (including setup ancestors)
  for (const id of deletedSubtreeIds) {
    const candidate = byId.get(id);
    if (candidate && isProtectedRootSystemEntry(candidate, byId)) {
      return invalidOutcome(
        id === effectiveRootId
          ? `Cannot delete required root system initialization entry "${effectiveRootId}".`
          : `Cannot delete "${effectiveRootId}" because its subtree contains required root system initialization entry "${id}".`,
      );
    }
  }

  // 3. Collect orphan label & context_edit entries outside the subtree targeting inside the subtree
  const deletedEntryIds = new Set<string>(deletedSubtreeIds);
  let removedOrphanLabelCount = 0;
  let removedOrphanContextEditCount = 0;

  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (deletedEntryIds.has(entry.id)) continue;
      if (entry.type === "label" && deletedEntryIds.has(entry.targetId)) {
        deletedEntryIds.add(entry.id);
        removedOrphanLabelCount++;
        changed = true;
      } else if (entry.type === "context_edit" && deletedEntryIds.has(entry.targetId)) {
        deletedEntryIds.add(entry.id);
        removedOrphanContextEditCount++;
        changed = true;
      }
    }
  }

  const keptIds = new Set<string>();
  for (const entry of entries) {
    if (!deletedEntryIds.has(entry.id)) {
      keptIds.add(entry.id);
    }
  }

  if (keptIds.size === 0) {
    return invalidOutcome(
      `Cannot delete root entry "${effectiveRootId}" because it would leave the session empty.`,
    );
  }

  // 4. Active leaf rollback: strictly distinguish subtree membership vs collateral orphan leaf
  const includesCurrentLeaf = previousLeafId !== null && deletedSubtreeIds.has(previousLeafId);
  let nextLeafId: string | null = previousLeafId;

  if (includesCurrentLeaf) {
    let curr: string | null = effectiveRoot.parentId ?? null;
    const guard = new Set<string>();
    nextLeafId = null;
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      if (keptIds.has(curr)) {
        nextLeafId = curr;
        break;
      }
      curr = originalParentById.get(curr) ?? null;
    }
    if (nextLeafId === null) {
      return invalidOutcome(
        `Cannot delete "${effectiveRootId}" because no valid ancestor remains for active leaf rollback.`,
      );
    }
  } else if (previousLeafId !== null && deletedEntryIds.has(previousLeafId)) {
    // Active leaf was outside the deleted subtree and only removed as an orphan label/context_edit;
    // walk back along its own parent chain so the active branch stays intact.
    let curr: string | null = originalParentById.get(previousLeafId) ?? null;
    const guard = new Set<string>();
    nextLeafId = null;
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      if (keptIds.has(curr)) {
        nextLeafId = curr;
        break;
      }
      curr = originalParentById.get(curr) ?? null;
    }
    if (nextLeafId === null) {
      return invalidOutcome(
        `Cannot delete "${effectiveRootId}" because no valid ancestor remains for active leaf "${previousLeafId}".`,
      );
    }
  }

  // Re-stitch parentId for any kept entry whose parent was a removed orphan label / context_edit
  const stitchedEntries: SessionEntry[] = [];
  for (const entry of entries) {
    if (!keptIds.has(entry.id)) continue;
    const cloned = structuredClone(entry);
    let curr = cloned.parentId ?? null;
    const guard = new Set<string>([cloned.id]);
    while (curr !== null && !keptIds.has(curr) && !guard.has(curr)) {
      guard.add(curr);
      curr = originalParentById.get(curr) ?? null;
    }
    cloned.parentId = curr;
    stitchedEntries.push(cloned);
  }

  remapCompactionFirstKeptIds(stitchedEntries, keptIds, byId);

  const existingIds = new Set(byId.keys());
  const orderedEntries = orderEntriesForSerialization(stitchedEntries, originalOrder, nextLeafId);
  const { entries: finalEntries, leafAnchorId, persistedLeafId } = ensurePersistedLeafAtEof(
    orderedEntries,
    nextLeafId,
    existingIds,
  );
  validateSessionTree(header, finalEntries, persistedLeafId);

  const remainingBytes = measureSessionJsonlBytes(header, finalEntries);

  return {
    header,
    entries: finalEntries,
    plan: {
      valid: true,
      requestedEntryId,
      effectiveRootId,
      snappedToToolCall,
      targetSummary: summarizeEntryBrief(effectiveRoot),
      deletedEntryIds,
      deletedSubtreeEntryCount: deletedSubtreeIds.size,
      removedOrphanLabelCount,
      removedOrphanContextEditCount,
      totalRemovedEntries: deletedEntryIds.size,
      includesCurrentLeaf,
      previousLeafId,
      nextLeafId,
      leafAnchorId,
      persistedLeafId,
      nextLeafSummary: nextLeafId ? summarizeEntryBrief(byId.get(nextLeafId)) : null,
      originalEntryCount: entries.length,
      remainingEntryCount: finalEntries.length,
      originalBytes,
      remainingBytes,
    },
  };
}

export interface SkeletonPruneOutcome {
  header: SessionHeader;
  ops: WriteOp[];
  report: PruneReport;
}

export interface SkeletonDeleteSubtreeOutcome {
  header: SessionHeader;
  ops: WriteOp[];
  plan: DeleteSubtreePlan;
}

export interface SkeletonValidationNode {
  id: string;
  parentId: string | null;
  type: SessionEntry["type"];
  targetId?: string;
  firstKeptEntryId?: string;
  customType?: string;
  foldData?: SelfContextFoldSkeletonData;
  unfoldData?: SelfContextUnfoldSkeletonData;
}

export function getSkeletonAncestorChain<T extends { id: string; parentId: string | null }>(
  leafId: string,
  byId: Map<string, T>,
): T[] {
  const chain: T[] = [];
  const visited = new Set<string>();
  let currentId: string | null = leafId;
  while (currentId !== null) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const entry = byId.get(currentId);
    if (!entry) break;
    chain.push(entry);
    currentId = entry.parentId ?? null;
  }
  chain.reverse();
  return chain;
}

export function resolveActiveFoldsOnSkeletonPath(
  path: readonly {
    id: string;
    type: SessionEntry["type"];
    customType?: string;
    foldData?: SelfContextFoldSkeletonData;
    unfoldData?: SelfContextUnfoldSkeletonData;
  }[],
): {
  activeBatches: ActiveFoldBatch[];
  effectiveRanges: ResolvedActiveFold[];
  effectiveStubs: ResolvedActiveStub[];
  controlEntryIds: Set<string>;
} {
  const indexById = new Map<string, number>();
  path.forEach((entry, idx) => indexById.set(entry.id, idx));

  const activeBatches: ActiveFoldBatch[] = [];
  const controlEntryIds = new Set<string>();

  for (const entry of path) {
    if (entry.type !== "custom") continue;
    if (entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE && entry.foldData) {
      controlEntryIds.add(entry.id);
      activeBatches.push({
        controlEntryId: entry.id,
        batchId: entry.foldData.batchId,
        createdAt: entry.foldData.createdAt,
        ranges: entry.foldData.ranges,
        stubToolResults: entry.foldData.stubToolResults ?? [],
      });
    } else if (entry.customType === SELF_CONTEXT_UNFOLD_CUSTOM_TYPE && entry.unfoldData) {
      controlEntryIds.add(entry.id);
      const data = entry.unfoldData;
      if (data.target === "all") {
        activeBatches.length = 0;
      } else if (data.target === "last") {
        activeBatches.pop();
      } else if (Array.isArray(data.unfoldedBatchIds) && data.unfoldedBatchIds.length > 0) {
        const removeSet = new Set(data.unfoldedBatchIds);
        for (let i = activeBatches.length - 1; i >= 0; i--) {
          if (removeSet.has(activeBatches[i]!.batchId)) {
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

  const { effectiveRanges, effectiveStubs } = resolveActiveBatchesToEffective(
    activeBatches,
    indexById,
  );
  return { activeBatches, effectiveRanges, effectiveStubs, controlEntryIds };
}

export function orderSkeletonNodesForSerialization<T extends { id: string; parentId: string | null }>(
  nodes: readonly T[],
  originalOrder: Map<string, number>,
  preferredLeafId: string | null,
): T[] {
  const byId = new Map<string, T>();
  const childrenByParent = new Map<string | null, T[]>();
  childrenByParent.set(null, []);

  for (const node of nodes) {
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    const parentKey = node.parentId !== null && byId.has(node.parentId) ? node.parentId : null;
    const list = childrenByParent.get(parentKey);
    if (list) {
      list.push(node);
    } else {
      childrenByParent.set(parentKey, [node]);
    }
  }

  const activeAncestors = new Set<string>();
  if (preferredLeafId && byId.has(preferredLeafId)) {
    let curr: string | null = preferredLeafId;
    const guard = new Set<string>();
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      activeAncestors.add(curr);
      curr = byId.get(curr)?.parentId ?? null;
    }
  }

  const orderIndex = (id: string): number => originalOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
  const sortSiblings = (list: T[]): T[] =>
    [...list].sort((a, b) => {
      const aActive = activeAncestors.has(a.id) ? 1 : 0;
      const bActive = activeAncestors.has(b.id) ? 1 : 0;
      if (aActive !== bActive) return aActive - bActive;
      return orderIndex(a.id) - orderIndex(b.id);
    });

  const ordered: T[] = [];
  const visited = new Set<string>();
  const stack: T[] = [];

  const roots = sortSiblings(childrenByParent.get(null) ?? []);
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push(roots[i]!);
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    ordered.push(current);

    const children = sortSiblings(childrenByParent.get(current.id) ?? []);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }

  if (ordered.length < nodes.length) {
    for (const node of nodes) {
      if (!visited.has(node.id)) {
        ordered.push(node);
      }
    }
  }

  return ordered;
}

export function validateSkeletonTree(
  header: SessionHeader | undefined,
  entries: readonly SkeletonValidationNode[],
  expectedLeafId: string | null,
  options?: ValidateTreeOptions,
): void {
  if (!header || header.type !== "session" || !header.id) {
    throw new Error("Tree validation failed: missing or invalid session header.");
  }

  const byId = new Map<string, SkeletonValidationNode>();
  const hasChildren = new Set<string>();
  for (const entry of entries) {
    if (!entry.id || typeof entry.id !== "string") {
      throw new Error("Tree validation failed: entry has missing or non-string id.");
    }
    if (byId.has(entry.id)) {
      throw new Error(`Tree validation failed: duplicate entry id "${entry.id}".`);
    }
    byId.set(entry.id, entry);
    if (entry.parentId !== null) {
      hasChildren.add(entry.parentId);
    }
  }

  let rootCount = 0;
  for (const entry of entries) {
    if (entry.parentId === null) {
      rootCount++;
      continue;
    }
    if (entry.parentId === entry.id) {
      throw new Error(`Tree validation failed: self-loop detected on entry "${entry.id}".`);
    }
    if (!byId.has(entry.parentId)) {
      throw new Error(
        `Tree validation failed: broken parent link on entry "${entry.id}" -> missing parent "${entry.parentId}".`,
      );
    }
  }

  if (entries.length > 0 && rootCount === 0) {
    throw new Error("Tree validation failed: non-empty session has no root entry (parentId === null).");
  }

  const state = new Map<string, 1 | 2>();
  for (const entry of entries) {
    if (state.get(entry.id) === 2) continue;
    const trail: string[] = [];
    let curr: string | null = entry.id;
    while (curr !== null) {
      const s = state.get(curr);
      if (s === 2) break;
      if (s === 1) {
        throw new Error(`Tree validation failed: cycle detected involving entry "${curr}".`);
      }
      state.set(curr, 1);
      trail.push(curr);
      curr = byId.get(curr)?.parentId ?? null;
    }
    for (const id of trail) {
      state.set(id, 2);
    }
  }

  if (expectedLeafId !== null && !byId.has(expectedLeafId)) {
    throw new Error(`Tree validation failed: expected leaf "${expectedLeafId}" is missing.`);
  }

  for (const entry of entries) {
    if (entry.type === "label" && (!entry.targetId || !byId.has(entry.targetId))) {
      throw new Error(
        `Tree validation failed: orphan label "${entry.id}" references missing target "${entry.targetId ?? ""}".`,
      );
    }
    if (entry.type === "context_edit" && (!entry.targetId || !byId.has(entry.targetId))) {
      throw new Error(
        `Tree validation failed: orphan context_edit "${entry.id}" references missing target "${entry.targetId ?? ""}".`,
      );
    }
    if (entry.type === "compaction" && (!entry.firstKeptEntryId || !byId.has(entry.firstKeptEntryId))) {
      throw new Error(
        `Tree validation failed: compaction "${entry.id}" has dangling firstKeptEntryId "${entry.firstKeptEntryId ?? ""}".`,
      );
    }
  }

  if (options?.validateActiveFolds) {
    const ignore = options.ignoreMissingFoldAnchorIds;
    for (const entry of entries) {
      if (hasChildren.has(entry.id)) continue;
      const path = getSkeletonAncestorChain(entry.id, byId);
      const pathIds = new Set(path.map((e) => e.id));
      const { activeBatches } = resolveActiveFoldsOnSkeletonPath(path);
      for (const batch of activeBatches) {
        for (const r of batch.ranges) {
          if (!pathIds.has(r.startId) && !ignore?.has(r.startId)) {
            throw new Error(
              `Tree validation failed: active self-context-fold "${batch.batchId}" references missing startId "${r.startId}".`,
            );
          }
          if (!pathIds.has(r.endId) && !ignore?.has(r.endId)) {
            throw new Error(
              `Tree validation failed: active self-context-fold "${batch.batchId}" references missing endId "${r.endId}".`,
            );
          }
        }
        for (const s of batch.stubToolResults) {
          if (!pathIds.has(s.entryId) && !ignore?.has(s.entryId)) {
            throw new Error(
              `Tree validation failed: active self-context-fold "${batch.batchId}" references missing stub entryId "${s.entryId}".`,
            );
          }
        }
      }
    }
  }
}

export function dedupeOverwriteCustomSkeletons(
  keptIds: Set<string>,
  getNode: (
    id: string,
  ) => { id: string; type: SessionEntry["type"]; customType?: string } | undefined,
  resolveNearestKeptParent: (id: string) => string | null,
  overwriteTypes: ReadonlySet<string>,
  protectedFoldAnchorIds: ReadonlySet<string>,
): string[] {
  const dedupedIds: string[] = [];
  if (overwriteTypes.size === 0) return dedupedIds;

  const keptChildrenCount = new Map<string, number>();
  for (const id of keptIds) {
    keptChildrenCount.set(id, 0);
  }

  for (const id of keptIds) {
    const parentId = resolveNearestKeptParent(id);
    if (parentId !== null) {
      keptChildrenCount.set(parentId, (keptChildrenCount.get(parentId) ?? 0) + 1);
    }
  }

  const keptLeafIds: string[] = [];
  for (const [id, childCount] of keptChildrenCount) {
    if (childCount === 0) {
      keptLeafIds.push(id);
    }
  }

  const protectedLatestSnapshotIds = new Set<string>();
  for (const leafId of keptLeafIds) {
    const seenTypes = new Set<string>();
    let curr: string | null = leafId;
    const guard = new Set<string>();
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      const node = getNode(curr);
      if (node && node.type === "custom" && node.customType && overwriteTypes.has(node.customType)) {
        if (!seenTypes.has(node.customType)) {
          seenTypes.add(node.customType);
          protectedLatestSnapshotIds.add(node.id);
        }
      }
      curr = resolveNearestKeptParent(curr);
    }
  }

  for (const id of [...keptIds]) {
    const node = getNode(id);
    if (!node || node.type !== "custom" || !node.customType || !overwriteTypes.has(node.customType)) {
      continue;
    }
    if (protectedLatestSnapshotIds.has(id)) continue;
    if (protectedFoldAnchorIds.has(id)) continue;
    keptIds.delete(id);
    dedupedIds.push(id);
  }

  return dedupedIds;
}

export function removeOrphanLabelAndEditSkeletons(
  keptIds: Set<string>,
  getNode: (id: string) => { type: SessionEntry["type"]; targetId?: string } | undefined,
): { removedOrphanLabelCount: number; removedOrphanContextEditCount: number; removedIds: string[] } {
  let removedOrphanLabelCount = 0;
  let removedOrphanContextEditCount = 0;
  const removedIds: string[] = [];
  let orphanPassChanged = true;

  while (orphanPassChanged) {
    orphanPassChanged = false;
    for (const id of [...keptIds]) {
      const node = getNode(id);
      if (!node) continue;
      if (node.type === "label") {
        if (!node.targetId || !keptIds.has(node.targetId)) {
          keptIds.delete(id);
          removedIds.push(id);
          removedOrphanLabelCount++;
          orphanPassChanged = true;
        }
      } else if (node.type === "context_edit") {
        if (!node.targetId || !keptIds.has(node.targetId)) {
          keptIds.delete(id);
          removedIds.push(id);
          removedOrphanContextEditCount++;
          orphanPassChanged = true;
        }
      }
    }
  }

  return { removedOrphanLabelCount, removedOrphanContextEditCount, removedIds };
}

export function remapCompactionFirstKeptIdsOnSkeletons<
  T extends {
    id: string;
    parentId: string | null;
    type: SessionEntry["type"];
    firstKeptEntryId?: string;
  },
>(
  keptIds: Set<string>,
  originalById: Map<string, T>,
  replacedBySummaryId?: Map<string, string>,
): Map<string, string> {
  const nextFirstKeptById = new Map<string, string>();
  for (const id of keptIds) {
    const comp = originalById.get(id);
    if (!comp || comp.type !== "compaction") continue;
    const origFirstKept = comp.firstKeptEntryId ?? "";
    if (keptIds.has(origFirstKept)) continue;

    const mappedSummary = replacedBySummaryId?.get(origFirstKept);
    if (mappedSummary && keptIds.has(mappedSummary)) {
      if (mappedSummary !== origFirstKept) {
        nextFirstKeptById.set(comp.id, mappedSummary);
      }
      continue;
    }

    const origPath = getSkeletonAncestorChain(comp.id, originalById);
    const firstKeptIdx = origPath.findIndex((e) => e.id === origFirstKept);
    let remapped: string | undefined;
    if (firstKeptIdx >= 0) {
      for (let i = firstKeptIdx + 1; i < origPath.length; i++) {
        const candidate = origPath[i]!;
        if (keptIds.has(candidate.id)) {
          remapped = candidate.id;
          break;
        }
        const candidateSummary = replacedBySummaryId?.get(candidate.id);
        if (candidateSummary && keptIds.has(candidateSummary)) {
          remapped = candidateSummary;
          break;
        }
      }
    }
    const target = remapped ?? comp.id;
    if (target !== origFirstKept) {
      nextFirstKeptById.set(comp.id, target);
    }
  }
  return nextFirstKeptById;
}

/**
 * Pure zero-payload graph planner over `SkeletonScanResult` producing an ordered `WriteOp[]` plan
 * (passthrough / single-line patch / synthetic) that is 100% semantically equivalent to
 * `pruneSessionEntries` while never retaining `CustomEntry.data` or full `message.content` in memory.
 */
export function planPruneFromSkeletons(
  scan: SkeletonScanResult,
  options?: PruneOptions,
): SkeletonPruneOutcome {
  if (!scan.header) {
    throw new Error("Session JSONL is missing a valid session header.");
  }

  const headerSkeleton = scan.header;
  const header = headerSkeleton.header;
  const skeletons = scan.skeletons;
  const allBranches = options?.allBranches === true;
  const bakeFolds = options?.bakeFolds === true;
  const overwriteTypes = new Set(options?.overwriteCustomTypes ?? DEFAULT_OVERWRITE_CUSTOM_TYPES);
  const removeTypes = new Set(options?.removeCustomTypes ?? []);

  const originalBytes =
    typeof options?.originalBytes === "number" &&
    Number.isFinite(options.originalBytes) &&
    options.originalBytes >= 0
      ? options.originalBytes
      : scan.rawBytes;

  const byId = new Map<string, EntrySkeleton>();
  const plannedParentById = new Map<string, string | null>();
  const originalOrder = new Map<string, number>();
  const hasChildrenOriginal = new Set<string>();

  skeletons.forEach((skel, idx) => {
    byId.set(skel.id, skel);
    plannedParentById.set(skel.id, skel.parentId ?? null);
    originalOrder.set(skel.id, idx);
    if (skel.parentId !== null) {
      hasChildrenOriginal.add(skel.parentId);
    }
  });

  const requestedLeafId =
    options?.currentLeafId !== undefined
      ? options.currentLeafId
      : skeletons.length > 0
        ? skeletons[skeletons.length - 1]!.id
        : null;

  if (requestedLeafId !== null && !byId.has(requestedLeafId)) {
    throw new Error(`Active leaf entry "${requestedLeafId}" not found in session.`);
  }

  const activePath = requestedLeafId ? getSkeletonAncestorChain(requestedLeafId, byId) : [];
  const activePathIds = new Set(activePath.map((e) => e.id));

  const effectiveLabelEntryByTarget = new Map<string, EntrySkeleton>();
  for (const skel of skeletons) {
    if (skel.type !== "label") continue;
    const targetId = skel.targetId ?? "";
    if (skel.label && skel.label.trim().length > 0) {
      effectiveLabelEntryByTarget.set(targetId, skel);
    } else {
      effectiveLabelEntryByTarget.delete(targetId);
    }
  }

  // Step 1: Side-branch pruning
  const keptIds = new Set<string>(activePathIds);
  const preservedLabelAnchorTarget = new Map<string, string>();

  if (!allBranches) {
    for (const [targetId, labelEntry] of effectiveLabelEntryByTarget) {
      if (!byId.has(targetId)) continue;
      for (const ancestor of getSkeletonAncestorChain(targetId, byId)) {
        keptIds.add(ancestor.id);
      }
      keptIds.add(labelEntry.id);
      preservedLabelAnchorTarget.set(labelEntry.id, targetId);
    }
  } else {
    for (const [targetId, labelEntry] of effectiveLabelEntryByTarget) {
      if (activePathIds.has(targetId) && activePathIds.has(labelEntry.id)) {
        keptIds.add(labelEntry.id);
      }
    }
  }

  let removedSideBranchCount = 0;
  for (const skel of skeletons) {
    if (!hasChildrenOriginal.has(skel.id) && !keptIds.has(skel.id)) {
      removedSideBranchCount++;
    }
  }
  const removedSideBranchEntries = skeletons.length - keptIds.size;

  // Step 2: Resolve active self-context-fold ranges and stubToolResults on active path and retained bookmarked side branches
  const activeFoldResolution = resolveActiveFoldsOnSkeletonPath(activePath);
  const protectedFoldAnchorIds = new Set<string>();
  const preExistingMissingFoldAnchors = new Set<string>();
  const syntheticEntries = new Map<string, SessionEntry>();
  const replacedBySummaryId = new Map<string, string>();
  const replacedParentTarget = new Map<string, string>();
  const stubRewriteById = new Map<string, StubToolResultPatch>();
  const retainedControlEntryIds = new Set<string>();
  const existingIds = new Set(byId.keys());
  let bakedFoldCount = 0;
  let bakedFoldEntryCount = 0;

  const collectProtectedFoldAnchors = (path: readonly EntrySkeleton[]) => {
    const pathIds = new Set(path.map((e) => e.id));
    const pathIndexById = new Map<string, number>();
    path.forEach((e, idx) => pathIndexById.set(e.id, idx));
    const { ownerIndexByResultIndex } = buildAtomicToolSpans(path);
    const resolution = resolveActiveFoldsOnSkeletonPath(path);
    for (const batch of resolution.activeBatches) {
      for (const r of batch.ranges) {
        protectedFoldAnchorIds.add(r.startId);
        protectedFoldAnchorIds.add(r.endId);
        if (!pathIds.has(r.startId)) preExistingMissingFoldAnchors.add(r.startId);
        if (!pathIds.has(r.endId)) preExistingMissingFoldAnchors.add(r.endId);
      }
      for (const s of batch.stubToolResults) {
        protectedFoldAnchorIds.add(s.entryId);
        const resultIdx = pathIndexById.get(s.entryId);
        if (resultIdx === undefined) {
          preExistingMissingFoldAnchors.add(s.entryId);
          continue;
        }
        const skel = path[resultIdx]!;
        if (
          skel.type === "message" &&
          skel.role === "toolResult" &&
          (!s.toolCallId || skel.toolCallId === s.toolCallId)
        ) {
          const ownerIdx = ownerIndexByResultIndex.get(resultIdx);
          if (ownerIdx !== undefined) {
            protectedFoldAnchorIds.add(path[ownerIdx]!.id);
          }
        }
      }
    }
  };

  if (!allBranches) {
    for (const targetId of effectiveLabelEntryByTarget.keys()) {
      if (!byId.has(targetId) || activePathIds.has(targetId)) continue;
      collectProtectedFoldAnchors(getSkeletonAncestorChain(targetId, byId));
    }
  }

  if (!bakeFolds) {
    collectProtectedFoldAnchors(activePath);
  } else if (
    activeFoldResolution.effectiveRanges.length > 0 ||
    activeFoldResolution.effectiveStubs.length > 0 ||
    activeFoldResolution.controlEntryIds.size > 0
  ) {
    const activePathToolSpans = buildAtomicToolSpans(activePath);
    const activePathIndexById = new Map<string, number>();
    activePath.forEach((e, idx) => activePathIndexById.set(e.id, idx));

    const effectiveRanges = snapEffectiveRangesToAtomicSpans(
      activeFoldResolution.effectiveRanges,
      activePath,
    );
    const bakedRangeBatchIds = new Set<string>();
    const futureStates = computeFutureStateForBakedRanges(
      activePath,
      effectiveRanges,
      activeFoldResolution.controlEntryIds,
    );

    let prevChainTailId: string | undefined;
    for (let rangeIdx = 0; rangeIdx < effectiveRanges.length; rangeIdx++) {
      const fold = effectiveRanges[rangeIdx]!;
      const prevFold = rangeIdx > 0 ? effectiveRanges[rangeIdx - 1] : undefined;
      const slice = activePath.slice(fold.startIndex, fold.endIndex + 1);
      if (slice.length === 0) continue;

      const sliceEntryIds = new Set(slice.map((e) => e.id));
      const firstEntry = slice[0]!;
      const sliceOriginalParent =
        prevFold && prevFold.endIndex === fold.startIndex - 1 && prevChainTailId !== undefined
          ? prevChainTailId
          : (plannedParentById.get(firstEntry.id) ?? null);
      const baseOrder = originalOrder.get(firstEntry.id) ?? 0;

      const future = futureStates[rangeIdx]!;
      const afterHasModel = future.hasModel;
      const afterHasThinking = future.hasThinking;
      const afterHasSessionInfo = future.hasSessionInfo;
      const afterCustomTypes = future.customTypes;
      const afterEditedTargets = future.editedTargets;

      let firstNonSystemPos = 0;
      const leadingSystemIds: string[] = [];
      while (firstNonSystemPos < slice.length) {
        const candidate = slice[firstNonSystemPos]!;
        if (candidate.type === "message" && candidate.role === "system") {
          leadingSystemIds.push(candidate.id);
          firstNonSystemPos++;
        } else {
          break;
        }
      }

      const midSystemIndexById = new Map<string, number>();
      let latestModelEntryId: string | undefined;
      let latestModelIndex = -1;
      let latestModelSpec: { provider: string; modelId: string; timestamp: string } | undefined;
      let latestThinkingEntryId: string | undefined;
      let latestThinkingIndex = -1;
      let latestSessionInfoEntryId: string | undefined;
      let latestSessionInfoIndex = -1;
      const latestCustomByType = new Map<string, { id: string; idx: number }>();
      const latestOutsideEditByTarget = new Map<string, { id: string; idx: number }>();
      const effectiveOutsideLabels: Array<{ id: string; idx: number }> = [];

      for (let i = firstNonSystemPos; i < slice.length; i++) {
        const entry = slice[i]!;
        if (entry.type === "message" && entry.role === "system") {
          midSystemIndexById.set(entry.id, i);
        } else if (
          entry.type === "model_change" &&
          entry.provider !== undefined &&
          entry.modelId !== undefined
        ) {
          latestModelEntryId = entry.id;
          latestModelIndex = i;
          latestModelSpec = {
            provider: entry.provider,
            modelId: entry.modelId,
            timestamp: entry.timestamp,
          };
        } else if (
          entry.type === "message" &&
          entry.role === "assistant" &&
          entry.provider !== undefined &&
          entry.modelId !== undefined
        ) {
          const prevModel = latestModelEntryId ? byId.get(latestModelEntryId) : undefined;
          if (
            !prevModel ||
            prevModel.provider !== entry.provider ||
            prevModel.modelId !== entry.modelId
          ) {
            latestModelEntryId = undefined;
          }
          latestModelIndex = i;
          latestModelSpec = {
            provider: entry.provider,
            modelId: entry.modelId,
            timestamp: entry.timestamp,
          };
        } else if (entry.type === "thinking_level_change") {
          latestThinkingEntryId = entry.id;
          latestThinkingIndex = i;
        } else if (entry.type === "session_info") {
          latestSessionInfoEntryId = entry.id;
          latestSessionInfoIndex = i;
        } else if (
          entry.type === "custom" &&
          entry.customType &&
          !isInternalCustomType(entry.customType)
        ) {
          latestCustomByType.set(entry.customType, { id: entry.id, idx: i });
        } else if (
          entry.type === "context_edit" &&
          entry.targetId &&
          !sliceEntryIds.has(entry.targetId)
        ) {
          latestOutsideEditByTarget.set(entry.targetId, { id: entry.id, idx: i });
        } else if (
          entry.type === "label" &&
          entry.targetId &&
          !sliceEntryIds.has(entry.targetId) &&
          effectiveLabelEntryByTarget.get(entry.targetId)?.id === entry.id
        ) {
          effectiveOutsideLabels.push({ id: entry.id, idx: i });
        }
      }

      const summaryId = generateUniqueId(existingIds);
      const summaryTimestamp = firstEntry.timestamp;
      const summaryTimestampMs = Date.parse(summaryTimestamp) || fold.createdAtMs;
      const summaryEntry: SessionMessageEntry = {
        type: "message",
        id: summaryId,
        parentId: sliceOriginalParent,
        timestamp: summaryTimestamp,
        message: {
          role: "user",
          content: [{ type: "text", text: formatBakedFoldSummary(fold) }],
          timestamp: summaryTimestampMs,
        },
      };
      syntheticEntries.set(summaryId, summaryEntry);

      const postSummaryItems: Array<{ id: string; idx: number }> = [];
      for (const [id, idx] of midSystemIndexById) {
        postSummaryItems.push({ id, idx });
      }
      if (!afterHasModel && latestModelSpec) {
        if (latestModelEntryId) {
          postSummaryItems.push({ id: latestModelEntryId, idx: latestModelIndex });
        } else {
          const synthModelId = generateUniqueId(existingIds);
          const synthModel: ModelChangeEntry = {
            type: "model_change",
            id: synthModelId,
            parentId: summaryId,
            timestamp: latestModelSpec.timestamp,
            provider: latestModelSpec.provider,
            modelId: latestModelSpec.modelId,
          };
          syntheticEntries.set(synthModelId, synthModel);
          postSummaryItems.push({ id: synthModelId, idx: latestModelIndex });
        }
      }
      if (!afterHasThinking && latestThinkingEntryId) {
        postSummaryItems.push({ id: latestThinkingEntryId, idx: latestThinkingIndex });
      }
      if (
        !afterHasSessionInfo &&
        latestSessionInfoEntryId &&
        byId.get(latestSessionInfoEntryId)?.sessionInfoName !== undefined
      ) {
        postSummaryItems.push({ id: latestSessionInfoEntryId, idx: latestSessionInfoIndex });
      }
      for (const [customType, item] of latestCustomByType) {
        if (!afterCustomTypes.has(customType)) {
          postSummaryItems.push(item);
        }
      }
      for (const [targetId, item] of latestOutsideEditByTarget) {
        if (!afterEditedTargets.has(targetId)) {
          postSummaryItems.push(item);
        }
      }
      for (const item of effectiveOutsideLabels) {
        postSummaryItems.push(item);
      }

      postSummaryItems.sort((a, b) => a.idx - b.idx);

      const replacementChainIds: string[] = [
        ...leadingSystemIds,
        summaryId,
        ...postSummaryItems.map((item) => item.id),
      ];
      const keptInSliceIds = new Set(replacementChainIds);
      const chainTailId = replacementChainIds[replacementChainIds.length - 1]!;

      for (let i = 0; i < replacementChainIds.length; i++) {
        const itemId = replacementChainIds[i]!;
        const parentForItem = i === 0 ? sliceOriginalParent : replacementChainIds[i - 1]!;
        keptIds.add(itemId);
        plannedParentById.set(itemId, parentForItem);
        originalOrder.set(itemId, baseOrder + i * 0.0001);
      }

      const nextActiveEntry = activePath[fold.endIndex + 1];
      if (nextActiveEntry) {
        plannedParentById.set(nextActiveEntry.id, chainTailId);
      }

      for (const foldedEntry of slice) {
        if (keptInSliceIds.has(foldedEntry.id)) continue;
        keptIds.delete(foldedEntry.id);
        replacedBySummaryId.set(foldedEntry.id, summaryId);
        replacedParentTarget.set(foldedEntry.id, chainTailId);
        bakedFoldEntryCount++;
      }
      prevChainTailId = chainTailId;
      for (const bid of fold.batchIds) {
        bakedRangeBatchIds.add(bid);
      }
      bakedFoldCount++;
    }

    // Apply in-place stubToolResults rewrites on surviving toolResult entries
    const unresolvedBatchIds = new Set<string>();
    const stubbedBatchIds = new Set<string>();
    for (const stub of activeFoldResolution.effectiveStubs) {
      if (replacedBySummaryId.has(stub.entryId)) {
        continue;
      }
      const targetSkel = byId.get(stub.entryId);
      const targetIdx = activePathIndexById.get(stub.entryId);
      if (
        !targetSkel ||
        targetIdx === undefined ||
        !keptIds.has(stub.entryId) ||
        targetSkel.type !== "message" ||
        targetSkel.role !== "toolResult" ||
        (stub.toolCallId !== undefined && targetSkel.toolCallId !== stub.toolCallId)
      ) {
        unresolvedBatchIds.add(stub.batchId);
        if (targetIdx === undefined) {
          preExistingMissingFoldAnchors.add(stub.entryId);
        }
        continue;
      }

      protectedFoldAnchorIds.add(stub.entryId);
      const ownerIdx = activePathToolSpans.ownerIndexByResultIndex.get(targetIdx);
      if (ownerIdx !== undefined) {
        protectedFoldAnchorIds.add(activePath[ownerIdx]!.id);
      }

      if (targetSkel.isStubbedToolResult) {
        // Idempotent skip: toolResult is already stubbed on disk (passthrough preserves exact bytes)
        continue;
      }

      stubRewriteById.set(stub.entryId, {
        batchId: stub.batchId,
        entryId: stub.entryId,
        ...(stub.toolCallId ? { toolCallId: stub.toolCallId } : {}),
        summary: stub.summary,
        ...(stub.label ? { label: stub.label } : {}),
        originalTokens: stub.originalTokens,
        summaryTokens: stub.summaryTokens,
      });
      stubbedBatchIds.add(stub.batchId);
      bakedFoldEntryCount++;
    }
    for (const bid of stubbedBatchIds) {
      if (!bakedRangeBatchIds.has(bid)) {
        bakedFoldCount++;
      }
    }

    for (const batch of activeFoldResolution.activeBatches) {
      if (unresolvedBatchIds.has(batch.batchId) && keptIds.has(batch.controlEntryId)) {
        retainedControlEntryIds.add(batch.controlEntryId);
      }
    }

    for (const controlId of activeFoldResolution.controlEntryIds) {
      if (retainedControlEntryIds.has(controlId)) continue;
      if (keptIds.delete(controlId)) {
        bakedFoldEntryCount++;
      }
    }
  }

  // Strip obsolete internal leaf anchors
  const effectiveLabelTargetIds = new Set(effectiveLabelEntryByTarget.keys());
  for (const id of [...keptIds]) {
    const skel = byId.get(id);
    if (
      skel &&
      skel.type === "custom" &&
      skel.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE &&
      !protectedFoldAnchorIds.has(id) &&
      !effectiveLabelTargetIds.has(id)
    ) {
      keptIds.delete(id);
    }
  }

  // Step 3: Deduplicate overwrite-style custom snapshots along every kept branch path
  const resolveNearestKeptParentForDedup = (id: string): string | null => {
    let curr = plannedParentById.get(id) ?? null;
    const guard = new Set<string>([id]);
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      const mappedTail = replacedParentTarget.get(curr);
      if (mappedTail && mappedTail !== id) {
        if (keptIds.has(mappedTail)) {
          return mappedTail;
        }
        if (!guard.has(mappedTail)) {
          curr = mappedTail;
          continue;
        }
      }
      if (keptIds.has(curr) && curr !== id) {
        return curr;
      }
      curr = plannedParentById.get(curr) ?? null;
    }
    return null;
  };
  const dedupedSnapshotCount = dedupeOverwriteCustomSkeletons(
    keptIds,
    (id) => byId.get(id),
    resolveNearestKeptParentForDedup,
    overwriteTypes,
    protectedFoldAnchorIds,
  ).length;

  if (removeTypes.size > 0) {
    for (const id of [...keptIds]) {
      const skel = byId.get(id);
      if (skel && skel.type === "custom" && skel.customType && removeTypes.has(skel.customType)) {
        keptIds.delete(id);
      }
    }
  }

  // Step 4: Remove orphan label & context_edit entries
  const { removedOrphanLabelCount } = removeOrphanLabelAndEditSkeletons(
    keptIds,
    (id) => byId.get(id),
  );

  // Resolve final logical active leaf ID
  let finalLeafId: string | null = requestedLeafId;
  if (finalLeafId !== null && !keptIds.has(finalLeafId)) {
    let curr: string | null = finalLeafId;
    const guard = new Set<string>();
    finalLeafId = null;
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      const mappedTail = replacedParentTarget.get(curr);
      if (mappedTail) {
        if (keptIds.has(mappedTail)) {
          finalLeafId = mappedTail;
          break;
        }
        if (!guard.has(mappedTail)) {
          curr = mappedTail;
          continue;
        }
      }
      if (keptIds.has(curr)) {
        finalLeafId = curr;
        break;
      }
      curr = plannedParentById.get(curr) ?? null;
    }
  }

  // Step 5: Compute re-stitched parentId, fold endpoint remaps, and compaction firstKeptEntryId remaps
  let reparentedCount = 0;
  const nextParentById = new Map<string, string | null>();
  const foldEndpointRemapById = new Map<string, Map<string, string>>();
  const dropBakedFoldRangesById = new Map<string, Set<string>>();
  const stitchedValidationNodes: SkeletonValidationNode[] = [];

  const findNearestKeptAncestor = (entryId: string, initialParentId: string | null): string | null => {
    let curr = initialParentId;
    const guard = new Set<string>([entryId]);
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      const mappedTail = replacedParentTarget.get(curr);
      if (mappedTail && mappedTail !== entryId) {
        if (keptIds.has(mappedTail)) {
          return mappedTail;
        }
        if (!guard.has(mappedTail)) {
          curr = mappedTail;
          continue;
        }
      }
      if (keptIds.has(curr)) {
        return curr;
      }
      curr = plannedParentById.get(curr) ?? null;
    }
    return null;
  };

  const nextFirstKeptById = remapCompactionFirstKeptIdsOnSkeletons(
    keptIds,
    byId,
    replacedBySummaryId,
  );

  for (const id of keptIds) {
    const synth = syntheticEntries.get(id);
    if (synth) {
      const originalRawParent = synth.parentId ?? null;
      const overriddenParent = plannedParentById.has(id)
        ? (plannedParentById.get(id) ?? null)
        : originalRawParent;
      const nextParent = findNearestKeptAncestor(synth.id, overriddenParent);
      if (nextParent !== originalRawParent) {
        reparentedCount++;
      }
      nextParentById.set(id, nextParent);
      stitchedValidationNodes.push({
        id: synth.id,
        parentId: nextParent,
        type: synth.type,
      });
      continue;
    }

    const skel = byId.get(id);
    if (!skel) continue;
    const originalRawParent = skel.parentId ?? null;
    const overriddenParent = plannedParentById.has(id)
      ? (plannedParentById.get(id) ?? null)
      : originalRawParent;
    let nextParent = findNearestKeptAncestor(skel.id, overriddenParent);

    if (nextParent === null && skel.type === "label") {
      const targetAnchor = preservedLabelAnchorTarget.get(skel.id);
      if (targetAnchor && targetAnchor !== skel.id && keptIds.has(targetAnchor)) {
        nextParent = targetAnchor;
      }
    }

    if (nextParent !== originalRawParent) {
      reparentedCount++;
    }
    nextParentById.set(id, nextParent);

    let effectiveFoldData = skel.foldData;
    if (
      replacedBySummaryId.size > 0 &&
      skel.type === "custom" &&
      skel.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE &&
      skel.foldData
    ) {
      const remap = new Map<string, string>();
      const dropIds = new Set<string>();
      const dropBakedRanges = retainedControlEntryIds.has(id);
      const remappedRanges: PersistedFoldRangeSkeleton[] = [];
      for (const r of skel.foldData.ranges) {
        const startReplaced = !keptIds.has(r.startId) && replacedBySummaryId.has(r.startId);
        const endReplaced = !keptIds.has(r.endId) && replacedBySummaryId.has(r.endId);
        if (dropBakedRanges && startReplaced && endReplaced) {
          dropIds.add(r.startId);
          dropIds.add(r.endId);
          continue;
        }
        let nextStart = r.startId;
        let nextEnd = r.endId;
        if (startReplaced) {
          nextStart = replacedBySummaryId.get(r.startId)!;
          remap.set(r.startId, nextStart);
        }
        if (endReplaced) {
          nextEnd = replacedBySummaryId.get(r.endId)!;
          remap.set(r.endId, nextEnd);
        }
        remappedRanges.push({
          ...r,
          startId: nextStart,
          endId: nextEnd,
        });
      }
      let remappedStubs = skel.foldData.stubToolResults;
      if (skel.foldData.stubToolResults) {
        remappedStubs = skel.foldData.stubToolResults.map((s) => {
          if (!keptIds.has(s.entryId) && replacedBySummaryId.has(s.entryId)) {
            const nextEntryId = replacedBySummaryId.get(s.entryId)!;
            remap.set(s.entryId, nextEntryId);
            return { ...s, entryId: nextEntryId };
          }
          return s;
        });
      }
      if (dropIds.size > 0) {
        dropBakedFoldRangesById.set(id, dropIds);
      }
      if (remap.size > 0) {
        foldEndpointRemapById.set(id, remap);
      }
      if (dropIds.size > 0 || remap.size > 0) {
        effectiveFoldData = {
          ...skel.foldData,
          ranges: remappedRanges,
          ...(remappedStubs ? { stubToolResults: remappedStubs } : {}),
        };
      }
    }

    stitchedValidationNodes.push({
      id: skel.id,
      parentId: nextParent,
      type: skel.type,
      targetId: skel.targetId,
      firstKeptEntryId: nextFirstKeptById.get(id) ?? skel.firstKeptEntryId,
      customType: skel.customType,
      foldData: effectiveFoldData,
      unfoldData: skel.unfoldData,
    });
  }

  const orderedNodes = orderSkeletonNodesForSerialization(
    stitchedValidationNodes,
    originalOrder,
    finalLeafId,
  );

  // Append EOF leaf anchor if finalLeafId is not at the tail of orderedNodes
  let leafAnchorId: string | undefined;
  let persistedLeafId: string | null = finalLeafId;
  let anchorEntry: CustomEntry<{ targetLeafId: string }> | undefined;

  if (finalLeafId !== null && orderedNodes.length > 0) {
    const lastNode = orderedNodes[orderedNodes.length - 1];
    if (!lastNode || lastNode.id !== finalLeafId) {
      leafAnchorId = generateUniqueId(existingIds);
      persistedLeafId = leafAnchorId;
      anchorEntry = {
        type: "custom",
        customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
        id: leafAnchorId,
        parentId: finalLeafId,
        timestamp: new Date().toISOString(),
        data: { targetLeafId: finalLeafId },
      };
      orderedNodes.push({
        id: leafAnchorId,
        parentId: finalLeafId,
        type: "custom",
        customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
      });
    }
  }

  // Step 6: Strict tree invariant validation on skeleton nodes
  validateSkeletonTree(header, orderedNodes, persistedLeafId, {
    validateActiveFolds: true,
    ignoreMissingFoldAnchorIds: preExistingMissingFoldAnchors,
  });

  // Step 7: Build Pass 2 WriteOp[] plan
  const ops: WriteOp[] = [
    {
      kind: "passthrough",
      byteOffset: headerSkeleton.byteOffset,
      strippedByteLength: headerSkeleton.strippedByteLength,
    },
  ];

  for (const node of orderedNodes) {
    if (anchorEntry && node.id === anchorEntry.id) {
      ops.push({ kind: "synthetic", entry: anchorEntry });
      continue;
    }
    const synth = syntheticEntries.get(node.id);
    if (synth) {
      const clonedSynth = structuredClone(synth);
      clonedSynth.parentId = nextParentById.get(node.id) ?? null;
      ops.push({ kind: "synthetic", entry: clonedSynth });
      continue;
    }
    const skel = byId.get(node.id)!;
    const nextParent = nextParentById.get(node.id) ?? null;
    const newFirstKept = nextFirstKeptById.get(node.id);
    const foldRemap = foldEndpointRemapById.get(node.id);
    const dropBakedRanges = dropBakedFoldRangesById.get(node.id);
    const stubPatch = stubRewriteById.get(node.id);
    const needsPatch =
      nextParent !== (skel.parentId ?? null) ||
      !skel.hasExplicitParentId ||
      newFirstKept !== undefined ||
      (foldRemap !== undefined && foldRemap.size > 0) ||
      (dropBakedRanges !== undefined && dropBakedRanges.size > 0) ||
      stubPatch !== undefined;

    if (needsPatch) {
      ops.push({
        kind: "patch",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
        newParentId: nextParent,
        ...(newFirstKept !== undefined ? { newFirstKeptEntryId: newFirstKept } : {}),
        ...(foldRemap !== undefined && foldRemap.size > 0
          ? { foldEndpointRemap: foldRemap }
          : {}),
        ...(dropBakedRanges !== undefined && dropBakedRanges.size > 0
          ? { dropBakedFoldRanges: dropBakedRanges }
          : {}),
        ...(stubPatch !== undefined ? { stubToolResult: stubPatch } : {}),
      });
    } else {
      ops.push({
        kind: "passthrough",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
      });
    }
  }

  return {
    header,
    ops,
    report: {
      sessionId: header.id,
      dryRun: false,
      allBranches,
      bakeFolds,
      originalEntryCount: skeletons.length,
      prunedEntryCount: orderedNodes.length,
      originalBytes,
      prunedBytes: 0,
      removedSideBranchCount,
      removedSideBranchEntries,
      dedupedSnapshotCount,
      removedOrphanLabelCount,
      bakedFoldCount,
      bakedFoldEntryCount,
      reparentedCount,
      currentLeafId: finalLeafId,
      leafAnchorId,
      persistedLeafId,
    },
  };
}

function isProtectedRootSystemSkeleton(
  skel: EntrySkeleton,
  byId: Map<string, EntrySkeleton>,
): boolean {
  if (skel.type !== "message" || skel.role !== "system") return false;
  let curr: string | null = skel.parentId ?? null;
  const guard = new Set<string>();
  while (curr !== null && !guard.has(curr)) {
    guard.add(curr);
    const parent = byId.get(curr);
    if (!parent) break;
    const isSetup =
      (parent.type === "message" && parent.role === "system") ||
      parent.type === "model_change" ||
      parent.type === "thinking_level_change" ||
      parent.type === "session_info";
    if (!isSetup) return false;
    curr = parent.parentId ?? null;
  }
  return true;
}

/**
 * Pure zero-payload subtree deletion planner over `SkeletonScanResult` producing an ordered
 * `WriteOp[]` plan with full tool-span snapping, root protection, orphan cleanup, and leaf rollback.
 */
export function planDeleteSubtreeFromSkeletons(
  scan: SkeletonScanResult,
  requestedEntryId: string,
  options?: { currentLeafId?: string | null; originalBytes?: number },
): SkeletonDeleteSubtreeOutcome {
  if (!scan.header) {
    throw new Error("Session JSONL is missing a valid session header.");
  }

  const headerSkeleton = scan.header;
  const header = headerSkeleton.header;
  const skeletons = scan.skeletons;
  const originalBytes =
    typeof options?.originalBytes === "number" &&
    Number.isFinite(options.originalBytes) &&
    options.originalBytes >= 0
      ? options.originalBytes
      : scan.rawBytes;

  const byId = new Map<string, EntrySkeleton>();
  const originalParentById = new Map<string, string | null>();
  const originalOrder = new Map<string, number>();
  const childrenByParent = new Map<string | null, EntrySkeleton[]>();

  skeletons.forEach((skel, idx) => {
    byId.set(skel.id, skel);
    originalParentById.set(skel.id, skel.parentId ?? null);
    originalOrder.set(skel.id, idx);
    const parentKey = skel.parentId ?? null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(skel);
    else childrenByParent.set(parentKey, [skel]);
  });

  const previousLeafId =
    options?.currentLeafId !== undefined
      ? options.currentLeafId
      : skeletons.length > 0
        ? skeletons[skeletons.length - 1]!.id
        : null;

  const invalidOutcome = (reason: string): SkeletonDeleteSubtreeOutcome => ({
    header,
    ops: [],
    plan: {
      valid: false,
      reason,
      requestedEntryId,
      effectiveRootId: requestedEntryId,
      snappedToToolCall: false,
      targetSummary: byId.get(requestedEntryId)?.briefSummary ?? "(none)",
      deletedEntryIds: new Set(),
      deletedSubtreeEntryCount: 0,
      removedOrphanLabelCount: 0,
      removedOrphanContextEditCount: 0,
      totalRemovedEntries: 0,
      includesCurrentLeaf: false,
      previousLeafId,
      nextLeafId: previousLeafId,
      persistedLeafId: previousLeafId,
      nextLeafSummary: previousLeafId ? (byId.get(previousLeafId)?.briefSummary ?? "(none)") : null,
      originalEntryCount: skeletons.length,
      remainingEntryCount: skeletons.length,
      originalBytes,
      remainingBytes: originalBytes,
    },
  });

  if (!requestedEntryId || requestedEntryId === header.id) {
    return invalidOutcome("Cannot delete the session header.");
  }

  const requestedSkel = byId.get(requestedEntryId);
  if (!requestedSkel) {
    return invalidOutcome(`Entry "${requestedEntryId}" was not found in the session.`);
  }

  // 1. Tool-span boundary snapping fixpoint
  let effectiveRootId = requestedEntryId;
  let deletedSubtreeIds = new Set<string>();

  while (true) {
    deletedSubtreeIds = new Set<string>();
    const bfsQueue: string[] = [effectiveRootId];
    while (bfsQueue.length > 0) {
      const curr = bfsQueue.shift()!;
      if (deletedSubtreeIds.has(curr)) continue;
      deletedSubtreeIds.add(curr);
      for (const child of childrenByParent.get(curr) ?? []) {
        bfsQueue.push(child.id);
      }
    }

    const pathToRoot = getSkeletonAncestorChain(effectiveRootId, byId);
    const ancestorsOutside = pathToRoot.slice(0, -1);
    const ownerIdxByToolCallId = new Map<string, number>();

    for (let i = 0; i < ancestorsOutside.length; i++) {
      const anc = ancestorsOutside[i]!;
      if (anc.type === "message" && anc.role === "assistant" && anc.toolCallIds) {
        for (const tcId of anc.toolCallIds) {
          if (typeof tcId === "string" && tcId.length > 0) {
            ownerIdxByToolCallId.set(tcId, i);
          }
        }
      }
    }

    let shallowestOwnerIdx = Number.POSITIVE_INFINITY;
    for (const id of deletedSubtreeIds) {
      const skel = byId.get(id);
      if (
        skel?.type === "message" &&
        skel.role === "toolResult" &&
        typeof skel.toolCallId === "string" &&
        skel.toolCallId.length > 0
      ) {
        const ownerIdx = ownerIdxByToolCallId.get(skel.toolCallId);
        if (ownerIdx !== undefined && ownerIdx < shallowestOwnerIdx) {
          shallowestOwnerIdx = ownerIdx;
        }
      }
    }

    if (Number.isFinite(shallowestOwnerIdx)) {
      effectiveRootId = ancestorsOutside[shallowestOwnerIdx]!.id;
      continue;
    }
    break;
  }

  const effectiveRoot = byId.get(effectiveRootId)!;
  const snappedToToolCall = effectiveRootId !== requestedEntryId;

  // 2. Root initialization protection
  for (const id of deletedSubtreeIds) {
    const candidate = byId.get(id);
    if (candidate && isProtectedRootSystemSkeleton(candidate, byId)) {
      return invalidOutcome(
        id === effectiveRootId
          ? `Cannot delete required root system initialization entry "${effectiveRootId}".`
          : `Cannot delete "${effectiveRootId}" because its subtree contains required root system initialization entry "${id}".`,
      );
    }
  }

  // 3. Collect orphan label & context_edit entries
  const deletedEntryIds = new Set<string>(deletedSubtreeIds);
  let removedOrphanLabelCount = 0;
  let removedOrphanContextEditCount = 0;

  let changed = true;
  while (changed) {
    changed = false;
    for (const skel of skeletons) {
      if (deletedEntryIds.has(skel.id)) continue;
      if (skel.type === "label" && skel.targetId && deletedEntryIds.has(skel.targetId)) {
        deletedEntryIds.add(skel.id);
        removedOrphanLabelCount++;
        changed = true;
      } else if (skel.type === "context_edit" && skel.targetId && deletedEntryIds.has(skel.targetId)) {
        deletedEntryIds.add(skel.id);
        removedOrphanContextEditCount++;
        changed = true;
      }
    }
  }

  const keptIds = new Set<string>();
  for (const skel of skeletons) {
    if (!deletedEntryIds.has(skel.id)) {
      keptIds.add(skel.id);
    }
  }

  if (keptIds.size === 0) {
    return invalidOutcome(
      `Cannot delete root entry "${effectiveRootId}" because it would leave the session empty.`,
    );
  }

  // 4. Active leaf rollback
  const includesCurrentLeaf = previousLeafId !== null && deletedSubtreeIds.has(previousLeafId);
  let nextLeafId: string | null = previousLeafId;

  if (includesCurrentLeaf) {
    let curr: string | null = effectiveRoot.parentId ?? null;
    const guard = new Set<string>();
    nextLeafId = null;
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      if (keptIds.has(curr)) {
        nextLeafId = curr;
        break;
      }
      curr = originalParentById.get(curr) ?? null;
    }
    if (nextLeafId === null) {
      return invalidOutcome(
        `Cannot delete "${effectiveRootId}" because no valid ancestor remains for active leaf rollback.`,
      );
    }
  } else if (previousLeafId !== null && deletedEntryIds.has(previousLeafId)) {
    let curr: string | null = originalParentById.get(previousLeafId) ?? null;
    const guard = new Set<string>();
    nextLeafId = null;
    while (curr !== null && !guard.has(curr)) {
      guard.add(curr);
      if (keptIds.has(curr)) {
        nextLeafId = curr;
        break;
      }
      curr = originalParentById.get(curr) ?? null;
    }
    if (nextLeafId === null) {
      return invalidOutcome(
        `Cannot delete "${effectiveRootId}" because no valid ancestor remains for active leaf "${previousLeafId}".`,
      );
    }
  }

  // Re-stitch parentId & compaction firstKeptEntryId
  const nextParentById = new Map<string, string | null>();
  const nextFirstKeptById = remapCompactionFirstKeptIdsOnSkeletons(keptIds, byId);
  const stitchedNodes: SkeletonValidationNode[] = [];

  for (const skel of skeletons) {
    if (!keptIds.has(skel.id)) continue;
    let curr = skel.parentId ?? null;
    const guard = new Set<string>([skel.id]);
    while (curr !== null && !keptIds.has(curr) && !guard.has(curr)) {
      guard.add(curr);
      curr = originalParentById.get(curr) ?? null;
    }
    nextParentById.set(skel.id, curr);
    stitchedNodes.push({
      id: skel.id,
      parentId: curr,
      type: skel.type,
      targetId: skel.targetId,
      firstKeptEntryId: nextFirstKeptById.get(skel.id) ?? skel.firstKeptEntryId,
      customType: skel.customType,
      foldData: skel.foldData,
      unfoldData: skel.unfoldData,
    });
  }

  const orderedNodes = orderSkeletonNodesForSerialization(stitchedNodes, originalOrder, nextLeafId);

  const existingIds = new Set(byId.keys());
  let leafAnchorId: string | undefined;
  let persistedLeafId: string | null = nextLeafId;
  let anchorEntry: CustomEntry<{ targetLeafId: string }> | undefined;

  if (nextLeafId !== null && orderedNodes.length > 0) {
    const lastNode = orderedNodes[orderedNodes.length - 1];
    if (!lastNode || lastNode.id !== nextLeafId) {
      leafAnchorId = generateUniqueId(existingIds);
      persistedLeafId = leafAnchorId;
      anchorEntry = {
        type: "custom",
        customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
        id: leafAnchorId,
        parentId: nextLeafId,
        timestamp: new Date().toISOString(),
        data: { targetLeafId: nextLeafId },
      };
      orderedNodes.push({
        id: leafAnchorId,
        parentId: nextLeafId,
        type: "custom",
        customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
      });
    }
  }

  validateSkeletonTree(header, orderedNodes, persistedLeafId);

  const ops: WriteOp[] = [
    {
      kind: "passthrough",
      byteOffset: headerSkeleton.byteOffset,
      strippedByteLength: headerSkeleton.strippedByteLength,
    },
  ];

  for (const node of orderedNodes) {
    if (anchorEntry && node.id === anchorEntry.id) {
      ops.push({ kind: "synthetic", entry: anchorEntry });
      continue;
    }
    const skel = byId.get(node.id)!;
    const nextParent = nextParentById.get(node.id) ?? null;
    const newFirstKept = nextFirstKeptById.get(node.id);
    const needsPatch =
      nextParent !== (skel.parentId ?? null) ||
      !skel.hasExplicitParentId ||
      newFirstKept !== undefined;

    if (needsPatch) {
      ops.push({
        kind: "patch",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
        newParentId: nextParent,
        ...(newFirstKept !== undefined ? { newFirstKeptEntryId: newFirstKept } : {}),
      });
    } else {
      ops.push({
        kind: "passthrough",
        byteOffset: skel.byteOffset,
        strippedByteLength: skel.strippedByteLength,
      });
    }
  }

  return {
    header,
    ops,
    plan: {
      valid: true,
      requestedEntryId,
      effectiveRootId,
      snappedToToolCall,
      targetSummary: effectiveRoot.briefSummary,
      deletedEntryIds,
      deletedSubtreeEntryCount: deletedSubtreeIds.size,
      removedOrphanLabelCount,
      removedOrphanContextEditCount,
      totalRemovedEntries: deletedEntryIds.size,
      includesCurrentLeaf,
      previousLeafId,
      nextLeafId,
      leafAnchorId,
      persistedLeafId,
      nextLeafSummary: nextLeafId ? (byId.get(nextLeafId)?.briefSummary ?? "(none)") : null,
      originalEntryCount: skeletons.length,
      remainingEntryCount: orderedNodes.length,
      originalBytes,
      remainingBytes: 0,
    },
  };
}

async function readExactFromHandle(
  fh: FileHandle,
  buf: Buffer,
  length: number,
  position: number,
): Promise<void> {
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) {
      throw new Error(
        `Unexpected EOF while reading session file at byte offset ${position + totalRead}.`,
      );
    }
    totalRead += bytesRead;
  }
}

function createZeroUsageRecord(): Record<string, unknown> {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

export async function readEntryLineFromHandle(
  fh: FileHandle,
  byteOffset: number,
  strippedByteLength: number,
): Promise<Record<string, unknown>> {
  const buf = Buffer.allocUnsafe(strippedByteLength);
  await readExactFromHandle(fh, buf, strippedByteLength, byteOffset);
  const parsed: unknown = JSON.parse(buf.toString("utf8"));
  if (!isRecord(parsed)) {
    throw new Error("Expected JSON object while reading retained session entry.");
  }
  return parsed;
}

async function materializePatchedLine(
  fh: FileHandle,
  op: Extract<WriteOp, { kind: "patch" }>,
): Promise<string> {
  const parsed = await readEntryLineFromHandle(fh, op.byteOffset, op.strippedByteLength);
  if (op.newId !== undefined) {
    parsed.id = op.newId;
  }
  parsed.parentId = op.newParentId;
  if (op.newTimestamp !== undefined) {
    parsed.timestamp = op.newTimestamp;
  }
  if (op.zeroUsage && parsed.type === "message" && isRecord(parsed.message)) {
    if (parsed.message.role === "assistant") {
      parsed.message.usage = createZeroUsageRecord();
    } else if (parsed.message.role === "toolResult" && "usage" in parsed.message) {
      delete parsed.message.usage;
    }
  }
  if (op.clearUsage) {
    delete parsed.usage;
  }
  if (op.newFromId !== undefined) {
    parsed.fromId = op.newFromId;
  }
  if (op.newFirstKeptEntryId !== undefined) {
    parsed.firstKeptEntryId = op.newFirstKeptEntryId;
  }
  if (op.newSystemMessage !== undefined) {
    if (op.newSystemMessage === null) {
      delete parsed.systemMessage;
    } else {
      parsed.systemMessage = op.newSystemMessage;
    }
  }
  if (op.newTargetId !== undefined) {
    parsed.targetId = op.newTargetId;
  }
  if (op.sanitizeSessionInfoName) {
    parsed.name = typeof parsed.name === "string" ? parsed.name.replace(/[\r\n]+/g, " ").trim() : "";
  }
  if (op.stubToolResult && parsed.type === "message" && isRecord(parsed.message)) {
    applyStubToToolResultMessage(parsed.message, op.stubToolResult);
  }
  if (op.dropBakedFoldRanges && op.dropBakedFoldRanges.size > 0 && isRecord(parsed.data)) {
    if (Array.isArray(parsed.data.ranges)) {
      parsed.data.ranges = parsed.data.ranges.filter(
        (r) =>
          !(
            isRecord(r) &&
            typeof r.startId === "string" &&
            typeof r.endId === "string" &&
            op.dropBakedFoldRanges!.has(r.startId) &&
            op.dropBakedFoldRanges!.has(r.endId)
          ),
      );
    }
  }
  if (op.foldEndpointRemap && op.foldEndpointRemap.size > 0 && isRecord(parsed.data)) {
    if (Array.isArray(parsed.data.ranges)) {
      for (const r of parsed.data.ranges) {
        if (!isRecord(r)) continue;
        if (typeof r.startId === "string" && op.foldEndpointRemap.has(r.startId)) {
          r.startId = op.foldEndpointRemap.get(r.startId)!;
        }
        if (typeof r.endId === "string" && op.foldEndpointRemap.has(r.endId)) {
          r.endId = op.foldEndpointRemap.get(r.endId)!;
        }
      }
    }
    if (Array.isArray(parsed.data.stubToolResults)) {
      for (const s of parsed.data.stubToolResults) {
        if (!isRecord(s)) continue;
        if (typeof s.entryId === "string" && op.foldEndpointRemap.has(s.entryId)) {
          s.entryId = op.foldEndpointRemap.get(s.entryId)!;
        }
      }
    }
  }
  return `${JSON.stringify(parsed)}\n`;
}

function buildPatchMeasureCacheKey(op: Extract<WriteOp, { kind: "patch" }>): string {
  const remapPairs = op.foldEndpointRemap ? Array.from(op.foldEndpointRemap.entries()).sort() : null;
  const dropIds = op.dropBakedFoldRanges ? Array.from(op.dropBakedFoldRanges).sort() : null;
  return JSON.stringify([
    op.byteOffset,
    op.newId ?? null,
    op.newParentId,
    op.newTimestamp ?? null,
    Boolean(op.zeroUsage),
    Boolean(op.clearUsage),
    op.newFromId ?? null,
    op.newFirstKeptEntryId ?? null,
    op.newSystemMessage ?? null,
    op.newTargetId ?? null,
    Boolean(op.sanitizeSessionInfoName),
    remapPairs,
    dropIds,
    op.stubToolResult ?? null,
  ]);
}

/**
 * Compute exact UTF-8 byte size for a Pass 2 `WriteOp[]` sequence.
 * - `passthrough`: O(1) arithmetic (`strippedByteLength + 1`, zero file read / JSON parse)
 * - `synthetic`: `Buffer.byteLength(JSON.stringify(entry), "utf8") + 1`
 * - `patch`: reads only that single boundary line via `fh` (with optional cache across preview modes)
 */
export async function measureWriteOpsBytes(
  fh: FileHandle | null,
  ops: readonly WriteOp[],
  patchSizeCache?: Map<string, number>,
): Promise<number> {
  let totalBytes = 0;
  for (const op of ops) {
    if (op.kind === "passthrough") {
      totalBytes += op.strippedByteLength + 1;
    } else if (op.kind === "synthetic") {
      totalBytes += Buffer.byteLength(JSON.stringify(op.entry), "utf8") + 1;
    } else {
      if (!fh) {
        throw new Error("A readable FileHandle is required to measure patched lines.");
      }
      const cacheKey = patchSizeCache ? buildPatchMeasureCacheKey(op) : undefined;
      const cached = cacheKey ? patchSizeCache?.get(cacheKey) : undefined;
      if (cached !== undefined) {
        totalBytes += cached;
      } else {
        const line = await materializePatchedLine(fh, op);
        const lineBytes = Buffer.byteLength(line, "utf8");
        if (cacheKey) {
          patchSizeCache?.set(cacheKey, lineBytes);
        }
        totalBytes += lineBytes;
      }
    }
  }
  return totalBytes;
}

export async function measureWriteOpsBytesWithFile(
  sessionFile: string,
  ops: readonly WriteOp[],
): Promise<number> {
  const needsHandle = ops.some((op) => op.kind === "patch");
  if (!needsHandle) {
    return measureWriteOpsBytes(null, ops);
  }
  const fh = await open(sessionFile, "r");
  try {
    return await measureWriteOpsBytes(fh, ops);
  } finally {
    await fh.close();
  }
}

/**
 * Pass 2 of the Two-Pass Zero-Payload Skeleton Stream Engine:
 * Streams `WriteOp[]` to `targetFile` with strict `drain` backpressure:
 * - `passthrough`: copies exact raw line bytes from `sourceFile` at `(byteOffset, strippedByteLength)` + `\n`
 *   (zero `JSON.parse`, zero `JSON.stringify`, zero reading deleted rows)
 * - `patch`: reads, patches, and re-serializes only modified boundary lines one at a time
 * - `synthetic`: serializes synthesized summary/model/anchor entries
 */
export async function executeWriteOpsStream(
  sourceFile: string,
  targetFile: string,
  ops: readonly WriteOp[],
  options?: WriteSessionStreamOptions,
): Promise<number> {
  const sourceFh = await open(sourceFile, "r");
  const stream = createWriteStream(targetFile, {
    flags: "w",
    highWaterMark: options?.highWaterMark ?? DEFAULT_STREAM_WRITE_HIGH_WATER_MARK,
  });

  let streamError: Error | null = null;
  let didFinish = false;
  let drainResolve: (() => void) | null = null;
  let drainReject: ((error: Error) => void) | null = null;
  let finishResolve: (() => void) | null = null;
  let finishReject: ((error: Error) => void) | null = null;

  const failPending = (error: Error) => {
    if (drainReject) {
      const reject = drainReject;
      drainResolve = null;
      drainReject = null;
      reject(error);
    }
    if (finishReject) {
      const reject = finishReject;
      finishResolve = null;
      finishReject = null;
      reject(error);
    }
  };

  stream.on("error", (err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!streamError) {
      streamError = error;
    }
    failPending(error);
  });

  stream.on("drain", () => {
    if (drainResolve) {
      const resolve = drainResolve;
      drainResolve = null;
      drainReject = null;
      resolve();
    }
  });

  stream.once("finish", () => {
    didFinish = true;
  });

  stream.once("close", () => {
    if (streamError) {
      failPending(streamError);
      return;
    }
    if (drainReject) {
      failPending(new Error("Write stream closed prematurely before draining."));
      return;
    }
    if (finishResolve) {
      const resolve = finishResolve;
      const reject = finishReject;
      finishResolve = null;
      finishReject = null;
      if (didFinish) {
        resolve();
      } else {
        reject?.(new Error("Write stream closed prematurely before finishing."));
      }
    }
  });

  const writeBuf = async (chunk: Buffer): Promise<void> => {
    if (streamError) throw streamError;
    if (stream.destroyed || stream.closed) {
      throw new Error("Write stream closed unexpectedly.");
    }
    const ok = stream.write(chunk);
    if (!ok) {
      await new Promise<void>((resolve, reject) => {
        if (streamError) {
          reject(streamError);
          return;
        }
        if (stream.destroyed || stream.closed) {
          reject(new Error("Write stream closed before draining."));
          return;
        }
        drainResolve = resolve;
        drainReject = reject;
      });
    }
  };

  try {
    for (const op of ops) {
      if (op.kind === "passthrough") {
        if (op.strippedByteLength === 0) {
          await writeBuf(NEWLINE_BUF);
        } else if (op.strippedByteLength <= PASSTHROUGH_COPY_CHUNK_BYTES) {
          const lineBuf = Buffer.allocUnsafe(op.strippedByteLength + 1);
          await readExactFromHandle(sourceFh, lineBuf, op.strippedByteLength, op.byteOffset);
          lineBuf[op.strippedByteLength] = 0x0a;
          await writeBuf(lineBuf);
        } else {
          let offset = op.byteOffset;
          let remaining = op.strippedByteLength;
          while (remaining > 0) {
            const chunkSize = Math.min(remaining, PASSTHROUGH_COPY_CHUNK_BYTES);
            const chunkBuf = Buffer.allocUnsafe(chunkSize);
            await readExactFromHandle(sourceFh, chunkBuf, chunkSize, offset);
            await writeBuf(chunkBuf);
            offset += chunkSize;
            remaining -= chunkSize;
          }
          await writeBuf(NEWLINE_BUF);
        }
      } else if (op.kind === "patch") {
        const line = await materializePatchedLine(sourceFh, op);
        await writeBuf(Buffer.from(line, "utf8"));
      } else {
        const line = `${JSON.stringify(op.entry)}\n`;
        await writeBuf(Buffer.from(line, "utf8"));
      }
    }

    await new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      if (stream.closed) {
        if (didFinish) resolve();
        else reject(new Error("Write stream closed before finishing."));
        return;
      }
      finishResolve = resolve;
      finishReject = reject;
      stream.end();
    });

    if (streamError) throw streamError;
    return stream.bytesWritten;
  } catch (error) {
    await closeStreamSafely(stream);
    throw error;
  } finally {
    await sourceFh.close();
  }
}

export async function backupAndAtomicallyReplaceSessionFileFromOps(
  sessionFile: string,
  header: SessionHeader,
  ops: readonly WriteOp[],
): Promise<{ backupPath: string; bytesWritten: number }> {
  const backupPath = getRollingBackupPath(header.id);
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFile(sessionFile, backupPath);

  const sessionDir = dirname(sessionFile);
  const tmpPath = join(
    sessionDir,
    `.${basename(sessionFile)}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`,
  );

  try {
    const bytesWritten = await executeWriteOpsStream(sessionFile, tmpPath, ops);
    await rename(tmpPath, sessionFile);
    return { backupPath, bytesWritten };
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}

/**
 * Shared streaming atomic persistence helper:
 * 1. Copies the original session file via OS-level `fs.promises.copyFile` to a single rolling
 *    backup in `os.tmpdir()/pi-enhanced-tree-backups/<sessionId>.bak.jsonl` (zero JS string
 *    allocation, never creates backups inside the original session directory).
 * 2. Streams the new JSONL line-by-line with `drain` backpressure to a same-directory `.tmp`
 *    file and atomically renames over `sessionFile`, cleaning up `.tmp` on any failure.
 */
export async function backupAndAtomicallyReplaceSessionFile(
  sessionFile: string,
  header: SessionHeader,
  entries: readonly SessionEntry[],
): Promise<string> {
  const backupPath = getRollingBackupPath(header.id);
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFile(sessionFile, backupPath);

  const sessionDir = dirname(sessionFile);
  const tmpPath = join(
    sessionDir,
    `.${basename(sessionFile)}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`,
  );

  try {
    await writeSessionJsonlStream(tmpPath, header, entries);
    await rename(tmpPath, sessionFile);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }

  return backupPath;
}

/**
 * Stream-scan a persisted session file once using Pass 1 (`scanSessionSkeletonsStream`)
 * and sequentially compute exact dry-run previews for all 4 interactive prune modes without
 * instantiating full `SessionEntry[]` payloads in memory.
 */
export async function previewPruneModesFromSessionFile(
  sessionFile: string,
  options?: {
    currentLeafId?: string | null;
    overwriteCustomTypes?: readonly string[];
  },
): Promise<PruneModePreviews> {
  return withFileMutationQueue(sessionFile, async () => {
    if (!existsSync(sessionFile)) {
      throw new Error(
        "Session file has not been persisted to disk yet (send at least one message before pruning).",
      );
    }
    const scan = await scanSessionSkeletonsStream(sessionFile);
    const patchSizeCache = new Map<string, number>();
    const fh = await open(sessionFile, "r");

    try {
      const runPreview = async (allBranches: boolean, bakeFolds: boolean): Promise<PruneReport> => {
        const outcome = planPruneFromSkeletons(scan, {
          allBranches,
          bakeFolds,
          currentLeafId: options?.currentLeafId,
          overwriteCustomTypes: options?.overwriteCustomTypes,
          originalBytes: scan.rawBytes,
        });
        const prunedBytes = await measureWriteOpsBytes(fh, outcome.ops, patchSizeCache);
        return {
          ...outcome.report,
          prunedBytes,
          sessionFile,
          dryRun: true,
        };
      };

      const keepBookmarks = await runPreview(false, false);
      const allBranches = await runPreview(true, false);
      const bakeFolds = await runPreview(false, true);
      const allBranchesAndBakeFolds = await runPreview(true, true);

      return {
        keepBookmarks,
        allBranches,
        bakeFolds,
        allBranchesAndBakeFolds,
      };
    } finally {
      await fh.close();
    }
  });
}

/**
 * Prune a persisted session .jsonl file on disk (or preview with dryRun: true)
 * using the Two-Pass Zero-Payload Skeleton Stream Engine.
 */
export async function pruneSessionFile(
  sessionFile: string,
  options?: PruneOptions & { dryRun?: boolean },
): Promise<PruneReport> {
  const dryRun = options?.dryRun === true;

  return withFileMutationQueue(sessionFile, async () => {
    if (!existsSync(sessionFile)) {
      throw new Error(
        "Session file has not been persisted to disk yet (send at least one message before pruning).",
      );
    }
    const scan = await scanSessionSkeletonsStream(sessionFile);
    const outcome = planPruneFromSkeletons(scan, {
      ...options,
      originalBytes: options?.originalBytes ?? scan.rawBytes,
    });

    if (dryRun) {
      const prunedBytes = await measureWriteOpsBytesWithFile(sessionFile, outcome.ops);
      return {
        ...outcome.report,
        prunedBytes,
        sessionFile,
        dryRun: true,
      };
    }

    const { backupPath, bytesWritten } = await backupAndAtomicallyReplaceSessionFileFromOps(
      sessionFile,
      outcome.header,
      outcome.ops,
    );

    return {
      ...outcome.report,
      prunedBytes: bytesWritten,
      sessionFile,
      dryRun: false,
      backupPath,
    };
  });
}

/**
 * Physically delete a node and its descendant subtree from a persisted session .jsonl file
 * (or preview with dryRun: true) using the Two-Pass Zero-Payload Skeleton Stream Engine.
 */
export async function deleteSubtreeFromSessionFile(
  sessionFile: string,
  requestedEntryId: string,
  options?: { currentLeafId?: string | null; dryRun?: boolean },
): Promise<
  | { valid: false; reason: string; plan: DeleteSubtreePlan }
  | { valid: true; report: DeleteSubtreeReport; plan: DeleteSubtreePlan }
> {
  const dryRun = options?.dryRun === true;

  return withFileMutationQueue(sessionFile, async () => {
    if (!existsSync(sessionFile)) {
      const emptyPlan: DeleteSubtreePlan = {
        valid: false,
        reason:
          "Session file has not been persisted to disk yet (send at least one message before deleting a subtree).",
        requestedEntryId,
        effectiveRootId: requestedEntryId,
        snappedToToolCall: false,
        targetSummary: "(none)",
        deletedEntryIds: new Set(),
        deletedSubtreeEntryCount: 0,
        removedOrphanLabelCount: 0,
        removedOrphanContextEditCount: 0,
        totalRemovedEntries: 0,
        includesCurrentLeaf: false,
        previousLeafId: options?.currentLeafId ?? null,
        nextLeafId: options?.currentLeafId ?? null,
        persistedLeafId: options?.currentLeafId ?? null,
        nextLeafSummary: null,
        originalEntryCount: 0,
        remainingEntryCount: 0,
        originalBytes: 0,
        remainingBytes: 0,
      };
      return { valid: false as const, reason: emptyPlan.reason!, plan: emptyPlan };
    }

    const scan = await scanSessionSkeletonsStream(sessionFile);
    const outcome = planDeleteSubtreeFromSkeletons(scan, requestedEntryId, {
      currentLeafId: options?.currentLeafId,
      originalBytes: scan.rawBytes,
    });

    if (!outcome.plan.valid) {
      return {
        valid: false as const,
        reason: outcome.plan.reason ?? "Cannot delete the selected subtree.",
        plan: outcome.plan,
      };
    }

    const buildBaseReport = (remainingBytes: number): DeleteSubtreeReport => ({
      sessionId: outcome.header.id,
      sessionFile,
      dryRun,
      requestedEntryId: outcome.plan.requestedEntryId,
      effectiveRootId: outcome.plan.effectiveRootId,
      snappedToToolCall: outcome.plan.snappedToToolCall,
      targetSummary: outcome.plan.targetSummary,
      deletedSubtreeEntryCount: outcome.plan.deletedSubtreeEntryCount,
      removedOrphanLabelCount: outcome.plan.removedOrphanLabelCount,
      removedOrphanContextEditCount: outcome.plan.removedOrphanContextEditCount,
      totalRemovedEntries: outcome.plan.totalRemovedEntries,
      includesCurrentLeaf: outcome.plan.includesCurrentLeaf,
      previousLeafId: outcome.plan.previousLeafId,
      nextLeafId: outcome.plan.nextLeafId,
      leafAnchorId: outcome.plan.leafAnchorId,
      persistedLeafId: outcome.plan.persistedLeafId,
      nextLeafSummary: outcome.plan.nextLeafSummary,
      originalEntryCount: outcome.plan.originalEntryCount,
      remainingEntryCount: outcome.plan.remainingEntryCount,
      originalBytes: outcome.plan.originalBytes,
      remainingBytes,
    });

    if (dryRun) {
      const remainingBytes = await measureWriteOpsBytesWithFile(sessionFile, outcome.ops);
      outcome.plan.remainingBytes = remainingBytes;
      return {
        valid: true as const,
        report: buildBaseReport(remainingBytes),
        plan: outcome.plan,
      };
    }

    const { backupPath, bytesWritten } = await backupAndAtomicallyReplaceSessionFileFromOps(
      sessionFile,
      outcome.header,
      outcome.ops,
    );
    outcome.plan.remainingBytes = bytesWritten;

    return {
      valid: true as const,
      report: {
        ...buildBaseReport(bytesWritten),
        backupPath,
      },
      plan: outcome.plan,
    };
  });
}

export function formatPruneReport(report: PruneReport): string {
  const prefix = report.dryRun ? "[Dry Run] Session Prune Estimate" : "Session Pruned";
  const savedBytes = Math.max(0, report.originalBytes - report.prunedBytes);
  const savedPct =
    report.originalBytes > 0 ? ((savedBytes / report.originalBytes) * 100).toFixed(1) : "0.0";
  const lines = [
    `${prefix} (${report.allBranches ? "active branch only" : "active + bookmarked branches"}${report.bakeFolds ? ", bake folds" : ""}):`,
    `• Entries: ${report.originalEntryCount} -> ${report.prunedEntryCount} (-${report.originalEntryCount - report.prunedEntryCount})`,
    `• Size: ${formatBytes(report.originalBytes)} -> ${formatBytes(report.prunedBytes)} (-${formatBytes(savedBytes)}, ${savedPct}%)`,
    `• Removed side branches: ${report.removedSideBranchCount} (${report.removedSideBranchEntries} entries)`,
    `• Deduped overwrite snapshots: ${report.dedupedSnapshotCount}`,
    `• Removed orphan labels: ${report.removedOrphanLabelCount}`,
    `• Baked self-compaction folds: ${report.bakedFoldCount} (${report.bakedFoldEntryCount} entries replaced)`,
  ];
  if (report.backupPath) {
    lines.push(`• Rolling backup: ${report.backupPath}`);
  }
  return lines.join("\n");
}

export function formatDeleteSubtreeReport(report: DeleteSubtreeReport): string {
  const prefix = report.dryRun ? "[Dry Run] Delete Subtree Estimate" : "Subtree Deleted";
  const snapNote = report.snappedToToolCall
    ? ` (snapped upward from ${report.requestedEntryId} to assistant toolCall ${report.effectiveRootId})`
    : "";
  const savedBytes = Math.max(0, report.originalBytes - report.remainingBytes);
  const breakdownParts = [
    `subtree=${report.deletedSubtreeEntryCount}`,
    `orphan labels=${report.removedOrphanLabelCount}`,
  ];
  if (report.removedOrphanContextEditCount > 0) {
    breakdownParts.push(`orphan context edits=${report.removedOrphanContextEditCount}`);
  }

  let leafLine: string;
  if (report.includesCurrentLeaf) {
    leafLine = `• Active leaf rolled back: ${report.previousLeafId} -> ${report.nextLeafId} (${report.nextLeafSummary ?? "root"})`;
  } else if (report.nextLeafId !== report.previousLeafId) {
    leafLine = `• Active leaf adjusted (orphan entry removed): ${report.previousLeafId} -> ${report.nextLeafId} (${report.nextLeafSummary ?? "root"})`;
  } else {
    leafLine = `• Active leaf unchanged: ${report.nextLeafId ?? "(none)"}`;
  }

  const lines = [
    `${prefix}:`,
    `• Target root: ${report.effectiveRootId}${snapNote} — ${report.targetSummary}`,
    `• Deleted entries: ${report.totalRemovedEntries} (${breakdownParts.join(", ")})`,
    `• Remaining: ${report.originalEntryCount} -> ${report.remainingEntryCount} entries (${formatBytes(report.originalBytes)} -> ${formatBytes(report.remainingBytes)}, -${formatBytes(savedBytes)})`,
    leafLine,
  ];
  if (report.backupPath) {
    lines.push(`• Rolling backup: ${report.backupPath}`);
  }
  return lines.join("\n");
}

export interface PruneModifierAcc {
  allBranches: boolean;
  bakeFolds: boolean;
  dryRun: boolean;
  hasAll: boolean;
  hasBranch: boolean;
  hasAllBranchesFlag: boolean;
}

export function createPruneModifierAcc(): PruneModifierAcc {
  return {
    allBranches: false,
    bakeFolds: false,
    dryRun: false,
    hasAll: false,
    hasBranch: false,
    hasAllBranchesFlag: false,
  };
}

export function tryConsumePruneModifier(acc: PruneModifierAcc, token: string): boolean {
  if (token === "--all-branches") {
    acc.hasAllBranchesFlag = true;
    acc.allBranches = true;
    return true;
  }
  if (token === "--bake-folds") {
    acc.bakeFolds = true;
    return true;
  }
  if (token === "--dry-run") {
    acc.dryRun = true;
    return true;
  }

  const lower = token.toLowerCase();
  if (lower === "all") {
    acc.hasAll = true;
    acc.allBranches = true;
    return true;
  }
  if (lower === "branch") {
    acc.hasBranch = true;
    acc.allBranches = false;
    return true;
  }
  if (lower === "flatten") {
    acc.bakeFolds = true;
    return true;
  }
  if (lower === "preview") {
    acc.dryRun = true;
    return true;
  }
  return false;
}

export function validatePruneModifierConflicts(acc: PruneModifierAcc): string | undefined {
  if (acc.hasAll && acc.hasBranch && acc.hasAllBranchesFlag) {
    return 'Mutually exclusive prune scope options: cannot combine "branch" with "all" or "--all-branches".';
  }
  if (acc.hasAll && acc.hasBranch) {
    return 'Mutually exclusive prune scope options: cannot combine "all" and "branch".';
  }
  if (acc.hasBranch && acc.hasAllBranchesFlag) {
    return 'Mutually exclusive prune scope options: cannot combine "branch" with "--all-branches".';
  }
  return undefined;
}
