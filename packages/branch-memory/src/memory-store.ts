import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildEntryAliasIndex,
  expandEntryIdCandidatesWithIndex,
  normalizeEntryAliasesRecord,
  type EntryAliasIndex,
} from "./git-sync.ts";
import { readJsonFileSafe, writeJsonFileAtomic } from "./storage.ts";
import { isSessionWritable } from "./session-lease-guard.ts";
import { stripInteractionSummaryForDisplay } from "./summary-extractor.ts";
import type {
  BranchMemoryPaths,
  CompactedRangeRecord,
  InteractionDetailRecord,
  InteractionIndexRecord,
  LeafMapState,
  MemoryIndexFile,
  StubbedToolResultRecord,
  SummaryStatus,
} from "./types.ts";
import { isIgnoredMemoryEntry } from "./ui-notices.ts";

export const MAX_USER_INTENT_CHARS = 300;
export const MAX_ASSISTANT_PREVIEW_CHARS = 400;
export const MAX_SHORT_SUMMARY_CHARS = 220;
export const DEFAULT_QUERY_LIMIT = 20;
export const MAX_QUERY_LIMIT = 50;
export const MAX_GET_INTERACTIONS = 5;
export const MAX_GET_OUTPUT_CHARS = 12_000;
export const ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE = "enhanced-tree-compaction-idmap";
export const SELF_CONTEXT_FOLD_CUSTOM_TYPE = "self-context-fold";

export interface MemoryQueryInput {
  action: "index" | "range" | "search" | "get";
  startId?: string;
  endId?: string;
  entryId?: string;
  query?: string;
  interactionIds?: string[];
  limit?: number;
}

export interface MemoryQueryOutput {
  text: string;
  matchedIds: string[];
  isError?: boolean;
}

/** M10.6: resolved offline interaction range for a session entry range. */
export interface ResolvedInteractionRange {
  interactionIds: string[];
  startInteractionId?: string;
  endInteractionId?: string;
}

/**
 * M10.6: reverse-lookup the contiguous offline interaction range covering any of the given
 * session entry IDs. Pure over the supplied index (no disk writes, no lease requirement).
 */
export function resolveInteractionRangeIds(
  index: MemoryIndexFile,
  input: { startEntryId?: string; endEntryId?: string; entryIds?: string[] },
  entryAliases: Record<string, string> = {},
): ResolvedInteractionRange {
  const items = Array.isArray(index.interactions) ? index.interactions : [];
  if (items.length === 0) return { interactionIds: [] };

  const aliasIndex = buildEntryAliasIndex(normalizeEntryAliasesRecord(entryAliases));
  const candidates = new Set<string>();
  const addCandidate = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    for (const expanded of expandEntryIdCandidatesWithIndex(trimmed, aliasIndex)) {
      candidates.add(expanded);
    }
  };
  addCandidate(input.startEntryId);
  addCandidate(input.endEntryId);
  if (Array.isArray(input.entryIds)) {
    for (const entryId of input.entryIds) addCandidate(entryId);
  }
  if (candidates.size === 0) return { interactionIds: [] };

  const matchedIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    let hit = false;
    for (const rawId of recordedEntryIdsOf(item)) {
      for (const expanded of expandEntryIdCandidatesWithIndex(rawId, aliasIndex)) {
        if (candidates.has(expanded)) {
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
    if (hit) matchedIndices.push(i);
  }
  if (matchedIndices.length === 0) return { interactionIds: [] };

  const lo = Math.min(...matchedIndices);
  const hi = Math.max(...matchedIndices);
  const slice = items.slice(lo, hi + 1);
  const interactionIds = slice
    .map((item) => item.interactionId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (interactionIds.length === 0) return { interactionIds: [] };
  return {
    interactionIds,
    startInteractionId: interactionIds[0],
    endInteractionId: interactionIds[interactionIds.length - 1],
  };
}

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep only non-empty string IDs so malformed legacy arrays can never pollute lookups. */
function normalizeEntryIdArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && id.length > 0);
}

function normalizeInteractionIndexRecord(value: unknown): InteractionIndexRecord | undefined {
  if (!isPlainRecord(value) || typeof value.interactionId !== "string" || !value.interactionId) {
    return undefined;
  }
  const summaryStatus: SummaryStatus =
    value.summaryStatus === "complete" || value.summaryStatus === "skipped"
      ? value.summaryStatus
      : "pending";
  const record: InteractionIndexRecord = {
    interactionId: value.interactionId,
    startEntryId: typeof value.startEntryId === "string" ? value.startEntryId : "",
    endEntryId: typeof value.endEntryId === "string" ? value.endEntryId : "",
    entryIds: normalizeEntryIdArray(value.entryIds),
    createdAt: typeof value.createdAt === "string" ? value.createdAt : "",
    userIntent: typeof value.userIntent === "string" ? value.userIntent : "",
    toolsUsed: normalizeEntryIdArray(value.toolsUsed),
    filesTouched: normalizeEntryIdArray(value.filesTouched),
    summaryStatus,
  };
  if (typeof value.shortSummary === "string") {
    record.shortSummary = value.shortSummary;
  }
  return record;
}

/** Read all recorded entry IDs from an interaction, tolerating malformed arrays. */
function recordedEntryIdsOf(item: InteractionIndexRecord): string[] {
  return normalizeEntryIdArray([
    item.startEntryId,
    item.endEntryId,
    ...(Array.isArray(item.entryIds) ? item.entryIds : []),
  ]);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
      const t = (item as { text?: unknown }).text;
      if (typeof t === "string" && t.length > 0) {
        parts.push(t);
      }
    }
  }
  return parts.join("\n");
}

function parseInteractionSeq(interactionId: string): number {
  const m = interactionId.match(/^int-(\d+)$/);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

/**
 * Return max `int-NNNN` found in `interactionsDir`, `0` when the directory does
 * not exist, or `undefined` when `readdirSync` fails (so callers never cache 0).
 */
function scanMaxSeqInDir(interactionsDir: string): number | undefined {
  if (!existsSync(interactionsDir)) return 0;
  try {
    let maxSeq = 0;
    for (const name of readdirSync(interactionsDir)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      maxSeq = Math.max(maxSeq, parseInteractionSeq(id));
    }
    return maxSeq;
  } catch {
    return undefined;
  }
}

interface PathStatSignature {
  mtimeMs: number;
  mtimeNs: bigint;
  ctimeMs: number;
  ctimeNs: bigint;
  size: number;
  ino: bigint;
}

interface MemoryIndexCacheEntry {
  signature: PathStatSignature;
  value: MemoryIndexFile;
}

interface InteractionSeqCacheEntry {
  maxSeq: number;
  /** `undefined` means the interactions directory did not exist when probed. */
  signature: PathStatSignature | undefined;
}

const MAX_MEMORY_INDEX_CACHE_ENTRIES = 64;
const MAX_INTERACTION_SEQ_CACHE_ENTRIES = 64;
const memoryIndexCache = new Map<string, MemoryIndexCacheEntry>();
const interactionSeqCache = new Map<string, InteractionSeqCacheEntry>();
const memoryIndexCacheStats = { hits: 0, misses: 0, reads: 0, parses: 0 };
const interactionSeqCacheStats = { hits: 0, misses: 0, scans: 0 };

export interface MemoryStoreCacheStats {
  index: { hits: number; misses: number; reads: number; parses: number; entries: number };
  interactionSeq: { hits: number; misses: number; scans: number; entries: number };
}

/** Inspect cache hit/miss counters (used by tests and diagnostics). */
export function getMemoryStoreCacheStats(): MemoryStoreCacheStats {
  return {
    index: { ...memoryIndexCacheStats, entries: memoryIndexCache.size },
    interactionSeq: { ...interactionSeqCacheStats, entries: interactionSeqCache.size },
  };
}

export function resetMemoryStoreCacheStats(): void {
  memoryIndexCacheStats.hits = 0;
  memoryIndexCacheStats.misses = 0;
  memoryIndexCacheStats.reads = 0;
  memoryIndexCacheStats.parses = 0;
  interactionSeqCacheStats.hits = 0;
  interactionSeqCacheStats.misses = 0;
  interactionSeqCacheStats.scans = 0;
}

function memoryCacheKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readPathStatSignature(path: string): PathStatSignature | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return {
      mtimeMs: Number(stat.mtimeNs / 1_000_000n),
      mtimeNs: stat.mtimeNs,
      ctimeMs: Number(stat.ctimeNs / 1_000_000n),
      ctimeNs: stat.ctimeNs,
      size: Number(stat.size),
      ino: stat.ino,
    };
  } catch {
    return undefined;
  }
}

function samePathStatSignature(a: PathStatSignature, b: PathStatSignature): boolean {
  return (
    a.mtimeMs === b.mtimeMs &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeMs === b.ctimeMs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

function createEmptyMemoryIndexFile(): MemoryIndexFile {
  return { version: 1, nextSeq: 1, interactions: [] };
}

function normalizeMemoryIndexFile(raw: Partial<MemoryIndexFile> | undefined): MemoryIndexFile {
  const source = isPlainRecord(raw) ? (raw as Partial<MemoryIndexFile>) : {};
  const interactions = (Array.isArray(source.interactions) ? source.interactions : [])
    .map(normalizeInteractionIndexRecord)
    .filter((item): item is InteractionIndexRecord => item !== undefined);
  const compactedRanges = Array.isArray(source.compactedRanges) ? source.compactedRanges : [];
  const stubbedToolResults = Array.isArray(source.stubbedToolResults)
    ? source.stubbedToolResults.filter(
        (item): item is StubbedToolResultRecord =>
          isPlainRecord(item) &&
          typeof item.batchId === "string" &&
          typeof item.originalEntryId === "string",
      )
    : [];
  let maxSeq = 0;
  for (const item of interactions) {
    if (typeof item?.interactionId === "string") {
      maxSeq = Math.max(maxSeq, parseInteractionSeq(item.interactionId));
    }
  }
  const nextSeq = Math.max(
    typeof source.nextSeq === "number" && Number.isFinite(source.nextSeq) ? source.nextSeq : 1,
    maxSeq + 1,
  );
  return {
    version: 1,
    nextSeq,
    interactions,
    ...(compactedRanges.length > 0 ? { compactedRanges } : {}),
    ...(stubbedToolResults.length > 0 ? { stubbedToolResults } : {}),
  };
}

function cloneInteractionIndexRecord(record: InteractionIndexRecord): InteractionIndexRecord {
  return {
    ...record,
    entryIds: [...record.entryIds],
    toolsUsed: [...record.toolsUsed],
    filesTouched: [...record.filesTouched],
  };
}

function cloneMemoryIndexFile(index: MemoryIndexFile): MemoryIndexFile {
  const cloned: MemoryIndexFile = {
    version: 1,
    nextSeq: index.nextSeq,
    interactions: index.interactions.map(cloneInteractionIndexRecord),
  };
  if (index.compactedRanges) {
    cloned.compactedRanges = index.compactedRanges.map((record) => ({ ...record }));
  }
  if (index.stubbedToolResults) {
    cloned.stubbedToolResults = index.stubbedToolResults.map((record) => ({ ...record }));
  }
  return cloned;
}

function evictOldestCacheEntry<T>(cache: Map<string, T>, maxEntries: number): void {
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

/**
 * Load `memory/index.json` through a stat-signature-keyed memory cache.
 * The signature compares `(mtimeMs, size)` plus `mtimeNs`/`ctimeMs`/`ctimeNs`/`ino`
 * tie-breakers so same-millisecond same-size edits are still detected.
 * Returns the shared cached object: callers must treat it as read-only
 * (public callers use `readMemoryIndex` / `getLatestPendingInteraction` which clone).
 * Transient I/O errors or JSON SyntaxError evict the key and return an uncached
 * empty fallback so they can never poison a valid on-disk signature.
 */
function loadMemoryIndexCached(paths: BranchMemoryPaths): MemoryIndexFile {
  const key = memoryCacheKey(paths.indexPath);
  const signature = readPathStatSignature(paths.indexPath);
  if (!signature) {
    memoryIndexCache.delete(key);
    memoryIndexCacheStats.misses++;
    return createEmptyMemoryIndexFile();
  }

  const cached = memoryIndexCache.get(key);
  if (cached && samePathStatSignature(cached.signature, signature)) {
    memoryIndexCacheStats.hits++;
    return cached.value;
  }

  memoryIndexCacheStats.misses++;
  let rawText: string;
  try {
    memoryIndexCacheStats.reads++;
    rawText = readFileSync(paths.indexPath, "utf8");
  } catch {
    memoryIndexCache.delete(key);
    return createEmptyMemoryIndexFile();
  }

  let raw: Partial<MemoryIndexFile>;
  try {
    raw = JSON.parse(rawText) as Partial<MemoryIndexFile>;
    memoryIndexCacheStats.parses++;
  } catch {
    memoryIndexCache.delete(key);
    return createEmptyMemoryIndexFile();
  }

  const value = normalizeMemoryIndexFile(raw);
  memoryIndexCache.set(key, { signature, value });
  evictOldestCacheEntry(memoryIndexCache, MAX_MEMORY_INDEX_CACHE_ENTRIES);
  return value;
}

export function readMemoryIndex(paths: BranchMemoryPaths): MemoryIndexFile {
  return cloneMemoryIndexFile(loadMemoryIndexCached(paths));
}

export function writeMemoryIndex(paths: BranchMemoryPaths, index: MemoryIndexFile): void {
  if (!isSessionWritable(paths.sessionFile)) return;
  writeJsonFileAtomic(paths.indexPath, index);
  const key = memoryCacheKey(paths.indexPath);
  const signature = readPathStatSignature(paths.indexPath);
  if (!signature) {
    memoryIndexCache.delete(key);
    return;
  }
  const cachedValue = normalizeMemoryIndexFile(cloneMemoryIndexFile(index));
  memoryIndexCache.set(key, { signature, value: cachedValue });
  evictOldestCacheEntry(memoryIndexCache, MAX_MEMORY_INDEX_CACHE_ENTRIES);
}

/**
 * Return the cached max `int-NNNN` sequence number for an interactions directory.
 * Directory stat-signature changes (`mtimeMs`/`mtimeNs`, `size`, `ctime`, `ino`)
 * from external file additions or branch switches trigger a single recomputation;
 * unchanged directories avoid `readdirSync` entirely. Failed scans are never cached.
 */
function getMaxInteractionSeqCached(interactionsDir: string): number {
  const key = memoryCacheKey(interactionsDir);
  const signature = readPathStatSignature(interactionsDir);
  const cached = interactionSeqCache.get(key);

  if (!signature) {
    if (cached && cached.signature === undefined) {
      interactionSeqCacheStats.hits++;
      return 0;
    }
    interactionSeqCacheStats.misses++;
    interactionSeqCache.set(key, { maxSeq: 0, signature: undefined });
    evictOldestCacheEntry(interactionSeqCache, MAX_INTERACTION_SEQ_CACHE_ENTRIES);
    return 0;
  }

  if (cached?.signature && samePathStatSignature(cached.signature, signature)) {
    interactionSeqCacheStats.hits++;
    return cached.maxSeq;
  }

  interactionSeqCacheStats.misses++;
  interactionSeqCacheStats.scans++;
  const maxSeq = scanMaxSeqInDir(interactionsDir);
  if (maxSeq === undefined) {
    interactionSeqCache.delete(key);
    return 0;
  }
  // Bind to the pre-scan signature: if files were added during the scan, the next
  // lookup sees a newer directory stat signature and rescans instead of missing them.
  interactionSeqCache.set(key, { maxSeq, signature });
  evictOldestCacheEntry(interactionSeqCache, MAX_INTERACTION_SEQ_CACHE_ENTRIES);
  return maxSeq;
}

/** Update the cached max seq after writing a new interaction detail file. */
function rememberInteractionSeq(interactionsDir: string, seq: number): void {
  const key = memoryCacheKey(interactionsDir);
  const cached = interactionSeqCache.get(key);
  const maxSeq = Math.max(cached?.maxSeq ?? 0, seq);
  const signature = readPathStatSignature(interactionsDir);
  interactionSeqCache.set(key, { maxSeq, signature });
  evictOldestCacheEntry(interactionSeqCache, MAX_INTERACTION_SEQ_CACHE_ENTRIES);
}

/** Refresh the cached directory signature after rewriting an existing detail file. */
function refreshInteractionSeqCacheDirectory(interactionsDir: string): void {
  const key = memoryCacheKey(interactionsDir);
  const cached = interactionSeqCache.get(key);
  if (!cached) return;
  const signature = readPathStatSignature(interactionsDir);
  if (!signature) {
    interactionSeqCache.delete(key);
    return;
  }
  interactionSeqCache.set(key, { maxSeq: cached.maxSeq, signature });
}

export function invalidateMemoryIndexCache(indexPath: string): void {
  memoryIndexCache.delete(memoryCacheKey(indexPath));
}

export function invalidateInteractionSeqCache(interactionsDir: string): void {
  interactionSeqCache.delete(memoryCacheKey(interactionsDir));
}

/** Drop index/sequence caches for one companion store or all stores. */
export function invalidateMemoryStoreCaches(paths?: BranchMemoryPaths): void {
  if (paths) {
    memoryIndexCache.delete(memoryCacheKey(paths.indexPath));
    interactionSeqCache.delete(memoryCacheKey(paths.interactionsDir));
    return;
  }
  memoryIndexCache.clear();
  interactionSeqCache.clear();
}


export function getInteractionDetailPath(paths: BranchMemoryPaths, interactionId: string): string {
  return join(paths.interactionsDir, `${interactionId}.json`);
}

function formatInteractionId(seq: number): string {
  return `int-${String(seq).padStart(4, "0")}`;
}

function allocateInteractionSeq(paths: BranchMemoryPaths, indexNextSeq: number): number {
  let seq = Math.max(indexNextSeq, getMaxInteractionSeqCached(paths.interactionsDir) + 1);
  // Safety net for coarse directory mtime granularity: never overwrite an
  // externally-created detail file if the cached max seq lags behind disk.
  for (let attempt = 0; attempt < 64; attempt++) {
    const detailPath = getInteractionDetailPath(paths, formatInteractionId(seq));
    if (!existsSync(detailPath)) return seq;
    invalidateInteractionSeqCache(paths.interactionsDir);
    const refreshedMax = getMaxInteractionSeqCached(paths.interactionsDir);
    const nextCandidate = Math.max(indexNextSeq, refreshedMax + 1);
    seq = nextCandidate > seq ? nextCandidate : seq + 1;
  }
  throw new Error(
    `Failed to allocate a non-conflicting interaction sequence in ${paths.interactionsDir} after 64 collision retries (nextSeq=${indexNextSeq})`,
  );
}

export function readInteractionDetail(
  paths: BranchMemoryPaths,
  interactionId: string,
): InteractionDetailRecord | undefined {
  const detailPath = getInteractionDetailPath(paths, interactionId);
  const record = readJsonFileSafe<InteractionDetailRecord | undefined>(detailPath, undefined);
  return record && typeof record.interactionId === "string" ? record : undefined;
}

export function getLatestPendingInteraction(
  paths: BranchMemoryPaths,
): InteractionIndexRecord | undefined {
  if (!existsSync(paths.indexPath)) {
    memoryIndexCache.delete(memoryCacheKey(paths.indexPath));
    return undefined;
  }
  const index = loadMemoryIndexCached(paths);
  for (let i = index.interactions.length - 1; i >= 0; i--) {
    const item = index.interactions[i]!;
    if (item.summaryStatus === "pending") {
      return cloneInteractionIndexRecord(item);
    }
  }
  return undefined;
}

function buildRecordedEntryIdSet(
  index: MemoryIndexFile,
  entryAliases: Record<string, string>,
): Set<string> {
  const known = new Set<string>();
  const aliasIndex = buildEntryAliasIndex(normalizeEntryAliasesRecord(entryAliases));
  for (const item of index.interactions) {
    for (const rawId of recordedEntryIdsOf(item)) {
      for (const candidate of expandEntryIdCandidatesWithIndex(rawId, aliasIndex)) {
        known.add(candidate);
      }
    }
  }
  return known;
}

function hasSubstantiveInteraction(entries: readonly SessionEntry[]): boolean {
  let hasUser = false;
  let hasSubstantiveAssistant = false;

  for (const entry of entries) {
    if (isIgnoredMemoryEntry(entry)) continue;
    if (entry.type === "message") {
      if (entry.message.role === "user") {
        if (extractTextFromContent(entry.message.content).trim().length > 0) {
          hasUser = true;
        }
      } else if (entry.message.role === "assistant") {
        const msg = entry.message;
        const text = extractTextFromContent(msg.content).trim();
        const hasBlocks =
          Array.isArray(msg.content) &&
          msg.content.some(
            (b) =>
              b.type === "toolCall" ||
              (b.type === "text" && b.text.trim().length > 0) ||
              (b.type === "thinking" && b.thinking.trim().length > 0),
          );
        if (text.length > 0 || hasBlocks) {
          hasSubstantiveAssistant = true;
        }
      }
    }
  }

  return hasSubstantiveAssistant || hasUser;
}

function extractFilePathFromToolArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  const raw = rec.path ?? rec.file_path ?? rec.filePath;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

/**
 * Settle any newly appended user/assistant entries since the previous recorded interaction
 * into `memory/interactions/<id>.json` and `memory/index.json`.
 */
export function settleNewInteraction(
  paths: BranchMemoryPaths,
  branchEntries: readonly SessionEntry[],
  leafMap: LeafMapState,
): { recorded: boolean; detail?: InteractionDetailRecord } {
  if (!isSessionWritable(paths.sessionFile)) return { recorded: false };
  // Visual notice entries and hold-prepend-queue bookkeeping entries are not
  // conversation content. Drop them before any recording logic so they cannot
  // contribute IDs, intents, or previews.
  const includedEntries = branchEntries.filter((entry) => !isIgnoredMemoryEntry(entry));
  if (includedEntries.length === 0) {
    return { recorded: false };
  }

  const index = readMemoryIndex(paths);
  // Merge live branch metadata aliases (idMap / tailIdMap) so entries rewritten or cloned in
  // place by a fold are recognized as already recorded instead of settling a duplicate.
  const liveAliases = collectBranchCompactionMetadata(includedEntries, index, leafMap).newAliases;
  const effectiveAliases: Record<string, string> = {
    ...normalizeEntryAliasesRecord(leafMap.entryAliases),
    ...liveAliases,
  };
  const recordedIds = buildRecordedEntryIdSet(index, effectiveAliases);

  let lastRecordedIdx = -1;
  for (let i = includedEntries.length - 1; i >= 0; i--) {
    const entry = includedEntries[i]!;
    if (recordedIds.has(entry.id)) {
      lastRecordedIdx = i;
      break;
    }
  }

  const newEntries = lastRecordedIdx >= 0 ? includedEntries.slice(lastRecordedIdx + 1) : [...includedEntries];
  if (newEntries.length === 0 || !hasSubstantiveInteraction(newEntries)) {
    return { recorded: false };
  }

  const seq = allocateInteractionSeq(paths, index.nextSeq);
  const interactionId = formatInteractionId(seq);

  let userIntent = "";
  const toolsUsedSet = new Set<string>();
  const filesTouchedSet = new Set<string>();
  let assistantPreview = "";

  for (const entry of newEntries) {
    if (entry.type === "message") {
      if (entry.message.role === "user" && !userIntent) {
        const rawText = normalizeSingleLine(extractTextFromContent(entry.message.content));
        if (rawText) {
          userIntent = truncateText(rawText, MAX_USER_INTENT_CHARS);
        }
      } else if (entry.message.role === "assistant") {
        if (Array.isArray(entry.message.content)) {
          for (const block of entry.message.content) {
            if (block.type === "toolCall") {
              toolsUsedSet.add(block.name);
              if (block.name === "read" || block.name === "edit" || block.name === "write") {
                const filePath = extractFilePathFromToolArgs(block.arguments);
                if (filePath) filesTouchedSet.add(filePath);
              }
            }
          }
        }
        const rawAssistant = stripInteractionSummaryForDisplay(
          extractTextFromContent(entry.message.content),
          false,
        );
        const normalizedAssistant = normalizeSingleLine(rawAssistant);
        if (normalizedAssistant) {
          assistantPreview = truncateText(normalizedAssistant, MAX_ASSISTANT_PREVIEW_CHARS);
        }
      } else if (entry.message.role === "toolResult") {
        if (entry.message.toolName) {
          toolsUsedSet.add(entry.message.toolName);
        }
      }
    } else if (entry.type === "custom_message" && !userIntent) {
      const rawText = normalizeSingleLine(extractTextFromContent(entry.content));
      if (rawText) {
        userIntent = truncateText(rawText, MAX_USER_INTENT_CHARS);
      }
    }
  }

  if (!userIntent) {
    userIntent = "(continuation)";
  }
  const toolsUsed = [...toolsUsedSet];
  const filesTouched = [...filesTouchedSet];
  if (!assistantPreview && toolsUsed.length > 0) {
    assistantPreview = `[tools: ${toolsUsed.join(", ")}]`;
  }

  const entryIds = [...new Set(newEntries.map((e) => e.id))];
  const startEntryId = entryIds[0]!;
  const endEntryId = entryIds[entryIds.length - 1]!;
  const createdAt = new Date().toISOString();

  const indexRecord: InteractionIndexRecord = {
    interactionId,
    startEntryId,
    endEntryId,
    entryIds,
    createdAt,
    userIntent,
    toolsUsed,
    filesTouched,
    summaryStatus: "pending",
  };

  const detailRecord: InteractionDetailRecord = {
    ...indexRecord,
    assistantPreview,
  };

  mkdirSync(paths.interactionsDir, { recursive: true });
  writeJsonFileAtomic(getInteractionDetailPath(paths, interactionId), detailRecord);
  rememberInteractionSeq(paths.interactionsDir, seq);

  index.interactions.push(indexRecord);
  index.nextSeq = seq + 1;
  writeMemoryIndex(paths, index);

  return { recorded: true, detail: detailRecord };
}

/** Update an interaction's summary (from `<interaction_summary>`) in both index and detail JSON. */
export function recordInteractionSummary(
  paths: BranchMemoryPaths,
  requestedId: string | undefined,
  summaryText: string,
): { updated: boolean; interactionId?: string } {
  if (!isSessionWritable(paths.sessionFile)) return { updated: false };
  const cleanSummary = summaryText.trim();
  if (!cleanSummary || !existsSync(paths.indexPath)) {
    return { updated: false };
  }

  const index = readMemoryIndex(paths);
  let targetRecord: InteractionIndexRecord | undefined;

  if (requestedId) {
    targetRecord = index.interactions.find((item) => item.interactionId === requestedId);
  }
  if (!targetRecord) {
    for (let i = index.interactions.length - 1; i >= 0; i--) {
      if (index.interactions[i]!.summaryStatus === "pending") {
        targetRecord = index.interactions[i]!;
        break;
      }
    }
  }
  if (!targetRecord) {
    return { updated: false };
  }

  const shortSummary = truncateText(normalizeSingleLine(cleanSummary), MAX_SHORT_SUMMARY_CHARS);
  targetRecord.summaryStatus = "complete";
  targetRecord.shortSummary = shortSummary;

  const existingDetail = readInteractionDetail(paths, targetRecord.interactionId);
  const updatedDetail: InteractionDetailRecord = {
    ...targetRecord,
    assistantPreview: existingDetail?.assistantPreview ?? "",
    summary: cleanSummary,
    summarizedAt: new Date().toISOString(),
  };

  mkdirSync(paths.interactionsDir, { recursive: true });
  writeJsonFileAtomic(getInteractionDetailPath(paths, targetRecord.interactionId), updatedDetail);
  refreshInteractionSeqCacheDirectory(paths.interactionsDir);
  writeMemoryIndex(paths, index);

  return { updated: true, interactionId: targetRecord.interactionId };
}

/** Mark a pending interaction summary as skipped after exhausting reminder attempts. */
export function markInteractionSummarySkipped(
  paths: BranchMemoryPaths,
  interactionId: string,
): boolean {
  if (!isSessionWritable(paths.sessionFile)) return false;
  if (!existsSync(paths.indexPath)) return false;
  const index = readMemoryIndex(paths);
  const targetRecord = index.interactions.find((item) => item.interactionId === interactionId);
  if (!targetRecord || targetRecord.summaryStatus !== "pending") {
    return false;
  }

  targetRecord.summaryStatus = "skipped";
  const existingDetail = readInteractionDetail(paths, interactionId);
  if (existingDetail) {
    existingDetail.summaryStatus = "skipped";
    writeJsonFileAtomic(getInteractionDetailPath(paths, interactionId), existingDetail);
    refreshInteractionSeqCacheDirectory(paths.interactionsDir);
  }
  writeMemoryIndex(paths, index);
  return true;
}

export interface IngestBranchCompactionOptions {
  persistIndex?: boolean;
}

function rangeDedupKey(summaryEntryId: string, startEntryId: string, endEntryId: string): string {
  return `${summaryEntryId}\u0000${startEntryId}\u0000${endEntryId}`;
}

function stubDedupKey(batchId: string, originalEntryId: string): string {
  return `${batchId}\u0000${originalEntryId}`;
}

function resolveFanInSpan(
  memberIds: readonly string[],
  branchEntries: readonly SessionEntry[],
  index: MemoryIndexFile,
): { startEntryId: string; endEntryId: string } | undefined {
  if (memberIds.length < 2) return undefined;
  const memberSet = new Set(memberIds);

  const positions: number[] = [];
  for (let pos = 0; pos < branchEntries.length; pos++) {
    if (memberSet.has(branchEntries[pos]!.id)) positions.push(pos);
  }
  if (positions.length >= 2) {
    return {
      startEntryId: branchEntries[Math.min(...positions)]!.id,
      endEntryId: branchEntries[Math.max(...positions)]!.id,
    };
  }

  const interactionPositions: number[] = [];
  for (let i = 0; i < index.interactions.length; i++) {
    const item = index.interactions[i]!;
    if (recordedEntryIdsOf(item).some((id) => memberSet.has(id))) interactionPositions.push(i);
  }
  if (interactionPositions.length >= 2) {
    const lo = index.interactions[Math.min(...interactionPositions)]!;
    const hi = index.interactions[Math.max(...interactionPositions)]!;
    return { startEntryId: lo.startEntryId, endEntryId: hi.endEntryId };
  }
  return undefined;
}

function collectBranchCompactionMetadata(
  branchEntries: readonly SessionEntry[],
  index: MemoryIndexFile,
  leafMap: LeafMapState,
): {
  newAliases: Record<string, string>;
  addedRanges: CompactedRangeRecord[];
  addedStubbedToolResults: StubbedToolResultRecord[];
} {
  const newAliases: Record<string, string> = {};
  const addedRanges: CompactedRangeRecord[] = [];
  const addedStubbedToolResults: StubbedToolResultRecord[] = [];

  const knownIds = buildRecordedEntryIdSet(index, leafMap.entryAliases);
  for (const k of Object.keys(leafMap.leafToCommit)) {
    knownIds.add(k);
  }

  // Composite dedup key: a same-turn multi-range fold can share one summaryEntryId across
  // different startEntryId..endEntryId spans; keying on summaryEntryId alone would drop them.
  const existingRangeKeys = new Set(
    (index.compactedRanges ?? []).map((r) =>
      rangeDedupKey(r.summaryEntryId, r.startEntryId, r.endEntryId),
    ),
  );
  const addRange = (
    summaryEntryId: string,
    startEntryId: string,
    endEntryId: string,
    entryCount?: number,
  ): void => {
    if (!summaryEntryId || !startEntryId || !endEntryId) return;
    const key = rangeDedupKey(summaryEntryId, startEntryId, endEntryId);
    if (existingRangeKeys.has(key)) return;
    existingRangeKeys.add(key);
    addedRanges.push({
      summaryEntryId,
      startEntryId,
      endEntryId,
      ...(entryCount !== undefined ? { entryCount } : {}),
      recordedAt: new Date().toISOString(),
    });
  };

  const existingStubKeys = new Set(
    (index.stubbedToolResults ?? []).map((s) => stubDedupKey(s.batchId, s.originalEntryId)),
  );
  const addStubbedToolResult = (stub: {
    batchId: string;
    originalEntryId: string;
    label?: string;
    originalTokens: number;
    summaryTokens: number;
  }): void => {
    if (!stub.batchId || !stub.originalEntryId) return;
    const key = stubDedupKey(stub.batchId, stub.originalEntryId);
    if (existingStubKeys.has(key)) return;
    existingStubKeys.add(key);
    addedStubbedToolResults.push({
      batchId: stub.batchId,
      originalEntryId: stub.originalEntryId,
      ...(stub.label ? { label: stub.label } : {}),
      originalTokens: stub.originalTokens,
      summaryTokens: stub.summaryTokens,
      recordedAt: new Date().toISOString(),
    });
  };

  for (const entry of branchEntries) {
    if (entry.type === "branch_summary" || entry.type === "compaction") {
      if (isPlainRecord(entry.details)) {
        const details = entry.details;
        const compactedRange = isPlainRecord(details.compactedRange) ? details.compactedRange : undefined;
        if (
          compactedRange &&
          typeof compactedRange.startEntryId === "string" &&
          typeof compactedRange.endEntryId === "string"
        ) {
          addRange(
            entry.id,
            compactedRange.startEntryId,
            compactedRange.endEntryId,
            typeof compactedRange.entryCount === "number" ? compactedRange.entryCount : undefined,
          );
        }

        const tailIdMap = isPlainRecord(details.tailIdMap) ? details.tailIdMap : undefined;
        if (tailIdMap) {
          const tailAliasTargets = new Map<string, string>();
          for (const [k, v] of Object.entries(tailIdMap)) {
            if (typeof k !== "string" || typeof v !== "string" || !k || !v || k === v) continue;
            // Normalize alias direction toward `newId -> oldId` when recognizable.
            const normalized = knownIds.has(k) && !knownIds.has(v);
            const newId = normalized ? v : k;
            const oldId = normalized ? k : v;
            const existing = tailAliasTargets.get(newId);
            if (existing !== undefined && existing !== oldId) {
              // Fan-in boundary protection: never alias distinct historical entries to each other.
              continue;
            }
            tailAliasTargets.set(newId, oldId);
            if (!newAliases[newId]) {
              newAliases[newId] = oldId;
            }
            knownIds.add(oldId);
            knownIds.add(newId);
          }
        }
      }
      continue;
    }

    if (entry.type === "custom") {
      if (entry.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE && isPlainRecord(entry.data)) {
        const data = entry.data;
        const summaryEntryId =
          typeof data.summaryEntryId === "string" && data.summaryEntryId
            ? data.summaryEntryId
            : undefined;
        const compactedRange = isPlainRecord(data.compactedRange) ? data.compactedRange : undefined;
        const hasCompactedRange =
          !!compactedRange &&
          typeof compactedRange.startEntryId === "string" &&
          typeof compactedRange.endEntryId === "string";

        if (summaryEntryId && hasCompactedRange) {
          addRange(
            summaryEntryId,
            compactedRange.startEntryId as string,
            compactedRange.endEntryId as string,
            typeof compactedRange.entryCount === "number" ? compactedRange.entryCount : undefined,
          );
        }

        const idMap = isPlainRecord(data.idMap) ? data.idMap : undefined;
        if (idMap) {
          // enhanced-tree-compaction-idmap specifies `oldId -> newId`; register reverse `newId -> oldId`.
          const idMapTargets = new Map<string, string[]>();
          for (const [oldId, newId] of Object.entries(idMap)) {
            if (
              typeof oldId !== "string" ||
              typeof newId !== "string" ||
              !oldId ||
              !newId ||
              oldId === newId
            ) {
              continue;
            }
            const list = idMapTargets.get(newId);
            if (list) list.push(oldId);
            else idMapTargets.set(newId, [oldId]);
          }
          for (const [newId, oldIds] of idMapTargets) {
            // Fan-in boundary protection: when several historical entries collapse into one
            // new entry, only the representative alias is registered so sibling old entries are
            // never treated as aliases of each other (which would over-merge interactions).
            if (!newAliases[newId]) {
              newAliases[newId] = oldIds[0]!;
            }
            for (const oldId of oldIds) knownIds.add(oldId);
            knownIds.add(newId);
            if (oldIds.length > 1 && !hasCompactedRange) {
              const span = resolveFanInSpan(oldIds, branchEntries, index);
              if (span) {
                addRange(newId, span.startEntryId, span.endEntryId, oldIds.length);
              }
            }
          }
        }
        continue;
      }

      if (entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE && isPlainRecord(entry.data)) {
        // Fold entries are ingested as an append-only offline audit ledger: a later
        // self-context-unfold is intentionally not replayed here, so recorded ranges and
        // stubbed tool results stay queryable after the live context was unfolded.
        const data = entry.data;
        const batchId = typeof data.batchId === "string" && data.batchId ? data.batchId : undefined;
        const ranges = Array.isArray(data.ranges) ? data.ranges : [];
        for (const range of ranges) {
          if (!isPlainRecord(range)) continue;
          const start =
            typeof range.startId === "string"
              ? range.startId
              : typeof range.startEntryId === "string"
                ? range.startEntryId
                : undefined;
          const end =
            typeof range.endId === "string"
              ? range.endId
              : typeof range.endEntryId === "string"
                ? range.endEntryId
                : undefined;
          if (!start || !end) continue;
          addRange(
            entry.id,
            start,
            end,
            typeof range.originalEntryCount === "number" ? range.originalEntryCount : undefined,
          );
        }
        if (batchId) {
          const stubToolResults = Array.isArray(data.stubToolResults) ? data.stubToolResults : [];
          for (const stub of stubToolResults) {
            if (!isPlainRecord(stub)) continue;
            const originalEntryId = typeof stub.entryId === "string" ? stub.entryId : undefined;
            if (!originalEntryId) continue;
            addStubbedToolResult({
              batchId,
              originalEntryId,
              label: typeof stub.label === "string" && stub.label ? stub.label : undefined,
              originalTokens: typeof stub.originalTokens === "number" ? stub.originalTokens : 0,
              summaryTokens: typeof stub.summaryTokens === "number" ? stub.summaryTokens : 0,
            });
          }
        }
        continue;
      }
      continue;
    }

    if (entry.type === "message" && entry.message.role === "toolResult") {
      const messageDetails = (entry.message as { details?: unknown }).details;
      if (isPlainRecord(messageDetails) && isPlainRecord(messageDetails.piStubbedToolResult)) {
        const stub = messageDetails.piStubbedToolResult;
        const batchId = typeof stub.batchId === "string" && stub.batchId ? stub.batchId : undefined;
        const originalEntryId =
          typeof stub.originalEntryId === "string" && stub.originalEntryId
            ? stub.originalEntryId
            : entry.id;
        if (batchId) {
          addStubbedToolResult({
            batchId,
            originalEntryId,
            label: typeof stub.label === "string" && stub.label ? stub.label : undefined,
            originalTokens: typeof stub.originalTokens === "number" ? stub.originalTokens : 0,
            summaryTokens: typeof stub.summaryTokens === "number" ? stub.summaryTokens : 0,
          });
        }
      }
    }
  }

  return { newAliases, addedRanges, addedStubbedToolResults };
}

/**
 * Ingest `branch_summary`/`compaction` metadata, `enhanced-tree-compaction-idmap` custom entries,
 * `self-context-fold` fold entries and in-place `piStubbedToolResult` markers.
 * Pass `{ persistIndex: false }` before `checkoutForBranch` so `.git/pi-leaf-map.json` aliases are
 * refreshed without writing into the worktree ahead of checkout.
 */
export function ingestBranchCompactionMetadata(
  paths: BranchMemoryPaths,
  branchEntries: readonly SessionEntry[],
  leafMap: LeafMapState,
  options: IngestBranchCompactionOptions = {},
): {
  newAliases: Record<string, string>;
  addedCompactedRanges: number;
  addedStubbedToolResults: number;
} {
  const persistIndex = options.persistIndex !== false;
  if (!isSessionWritable(paths.sessionFile)) return { newAliases: {}, addedCompactedRanges: 0, addedStubbedToolResults: 0 };

  if (!existsSync(paths.indexPath)) {
    const { newAliases } = collectBranchCompactionMetadata(
      branchEntries,
      { version: 1, nextSeq: 1, interactions: [] },
      leafMap,
    );
    return { newAliases, addedCompactedRanges: 0, addedStubbedToolResults: 0 };
  }

  const index = readMemoryIndex(paths);
  const { newAliases, addedRanges, addedStubbedToolResults } = collectBranchCompactionMetadata(
    branchEntries,
    index,
    leafMap,
  );

  if (persistIndex && (addedRanges.length > 0 || addedStubbedToolResults.length > 0)) {
    if (addedRanges.length > 0) {
      index.compactedRanges = [...(index.compactedRanges ?? []), ...addedRanges];
    }
    if (addedStubbedToolResults.length > 0) {
      index.stubbedToolResults = [...(index.stubbedToolResults ?? []), ...addedStubbedToolResults];
    }
    writeMemoryIndex(paths, index);
  }

  return {
    newAliases,
    addedCompactedRanges: addedRanges.length,
    addedStubbedToolResults: addedStubbedToolResults.length,
  };
}

function interactionContainsEntryId(
  item: InteractionIndexRecord,
  targetId: string,
  aliasIndex: EntryAliasIndex,
): boolean {
  const candidates = new Set(expandEntryIdCandidatesWithIndex(targetId, aliasIndex));
  for (const id of recordedEntryIdsOf(item)) {
    if (candidates.has(id)) return true;
    for (const expanded of expandEntryIdCandidatesWithIndex(id, aliasIndex)) {
      if (candidates.has(expanded)) return true;
    }
  }
  return false;
}

interface CompactedEntryRangeSpan {
  startEntryId: string;
  endEntryId: string;
}

const COMPACTED_CONTEXT_BLOCK_RE = /\[Compacted Context Block:([^\]\n]*)/g;
const COMPACTED_CONTEXT_RANGE_SEGMENT_RE = /^([^\s|]+?)\.\.([^\s|]+)$/;
const LEGACY_COMPACTED_CONTEXT_RANGE_RE = /^\s*([^\s|]+?)\.\.([^\s|]+)/;

function pushCompactedSpan(
  spans: CompactedEntryRangeSpan[],
  startEntryId: unknown,
  endEntryId: unknown,
): void {
  if (typeof startEntryId !== "string" || typeof endEntryId !== "string") return;
  const start = startEntryId.trim();
  const end = endEntryId.trim();
  if (!start || !end) return;
  if (spans.some((item) => item.startEntryId === start && item.endEntryId === end)) return;
  spans.push({ startEntryId: start, endEntryId: end });
}

/**
 * Parse every `[Compacted Context Block: a..b]` / `[Compacted Context Block: a..b | c..d]`
 * span out of a summary message. The legacy single-span format stays 100% compatible.
 */
function parseCompactedContextBlockRanges(text: string): CompactedEntryRangeSpan[] {
  const spans: CompactedEntryRangeSpan[] = [];
  if (!text.includes("[Compacted Context Block:")) return spans;

  COMPACTED_CONTEXT_BLOCK_RE.lastIndex = 0;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = COMPACTED_CONTEXT_BLOCK_RE.exec(text)) !== null) {
    const header = blockMatch[1] ?? "";
    let matchedAny = false;
    for (const segment of header.split("|")) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const rangeMatch = trimmed.match(COMPACTED_CONTEXT_RANGE_SEGMENT_RE);
      if (rangeMatch?.[1] && rangeMatch[2]) {
        pushCompactedSpan(spans, rangeMatch[1], rangeMatch[2]);
        matchedAny = true;
      }
    }
    if (!matchedAny) {
      const legacyMatch = header.match(LEGACY_COMPACTED_CONTEXT_RANGE_RE);
      if (legacyMatch?.[1] && legacyMatch[2]) {
        pushCompactedSpan(spans, legacyMatch[1], legacyMatch[2]);
      }
    }
  }
  return spans;
}

function collectCompactedSpansFromEntry(
  entry: SessionEntry | undefined,
  spans: CompactedEntryRangeSpan[],
): void {
  if (!entry) return;
  if ((entry.type === "branch_summary" || entry.type === "compaction") && isPlainRecord(entry.details)) {
    const cr = isPlainRecord(entry.details.compactedRange) ? entry.details.compactedRange : undefined;
    if (cr) pushCompactedSpan(spans, cr.startEntryId, cr.endEntryId);
    return;
  }
  if (entry.type === "custom" && entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE && isPlainRecord(entry.data)) {
    const ranges = Array.isArray(entry.data.ranges) ? entry.data.ranges : [];
    for (const range of ranges) {
      if (!isPlainRecord(range)) continue;
      pushCompactedSpan(
        spans,
        typeof range.startId === "string" ? range.startId : range.startEntryId,
        typeof range.endId === "string" ? range.endId : range.endEntryId,
      );
    }
    return;
  }
  if (entry.type === "message" && entry.message.role === "user") {
    const text = extractTextFromContent(entry.message.content);
    for (const span of parseCompactedContextBlockRanges(text)) {
      pushCompactedSpan(spans, span.startEntryId, span.endEntryId);
    }
  }
}

function resolveCompactedEntryRangeAlias(
  targetId: string,
  index: MemoryIndexFile,
  branchEntries: readonly SessionEntry[],
): CompactedEntryRangeSpan[] {
  const spans: CompactedEntryRangeSpan[] = [];

  // All recorded spans for the target: a same-turn multi-range fold can share one summary id.
  for (const recorded of index.compactedRanges ?? []) {
    if (recorded.summaryEntryId === targetId) {
      pushCompactedSpan(spans, recorded.startEntryId, recorded.endEntryId);
    }
  }

  for (const entry of branchEntries) {
    if (entry.type !== "custom" || !isPlainRecord(entry.data)) continue;
    if (entry.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE) {
      const summaryEntryId =
        typeof entry.data.summaryEntryId === "string" ? entry.data.summaryEntryId : undefined;
      const matchesTarget =
        entry.id === targetId || (summaryEntryId !== undefined && summaryEntryId === targetId);
      if (!matchesTarget) continue;
      const cr = isPlainRecord(entry.data.compactedRange) ? entry.data.compactedRange : undefined;
      if (cr) pushCompactedSpan(spans, cr.startEntryId, cr.endEntryId);
      if (summaryEntryId && summaryEntryId !== targetId) {
        collectCompactedSpansFromEntry(
          branchEntries.find((e) => e.id === summaryEntryId),
          spans,
        );
      }
      continue;
    }
    if (entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE && entry.id === targetId) {
      collectCompactedSpansFromEntry(entry, spans);
    }
  }

  collectCompactedSpansFromEntry(
    branchEntries.find((e) => e.id === targetId),
    spans,
  );

  return spans;
}

function orderInteractionsAsInIndex(
  index: MemoryIndexFile,
  matched: readonly InteractionIndexRecord[],
): InteractionIndexRecord[] {
  if (matched.length <= 1) return [...matched];
  const matchedIds = new Set(matched.map((item) => item.interactionId));
  const ordered = index.interactions.filter((item) => matchedIds.has(item.interactionId));
  return ordered.length > 0 ? ordered : [...matched];
}

function matchInteractionsByEntryId(
  index: MemoryIndexFile,
  targetId: string,
  branchEntries: readonly SessionEntry[],
  entryAliases: Record<string, string>,
): InteractionIndexRecord[] {
  const aliasIndex = buildEntryAliasIndex(entryAliases);
  const directMatches = index.interactions.filter((item) =>
    interactionContainsEntryId(item, targetId, aliasIndex),
  );
  const compactedRanges = resolveCompactedEntryRangeAlias(targetId, index, branchEntries);
  if (compactedRanges.length === 0) {
    return directMatches;
  }

  const mergedIds = new Set(directMatches.map((item) => item.interactionId));
  for (const span of compactedRanges) {
    const rangeMatches = matchInteractionsByRange(
      index,
      span.startEntryId,
      span.endEntryId,
      branchEntries,
      entryAliases,
      aliasIndex,
    );
    for (const match of rangeMatches) {
      mergedIds.add(match.interactionId);
    }
  }
  return orderInteractionsAsInIndex(
    index,
    index.interactions.filter((item) => mergedIds.has(item.interactionId)),
  );
}

function matchInteractionsByRange(
  index: MemoryIndexFile,
  startId: string | undefined,
  endId: string | undefined,
  branchEntries: readonly SessionEntry[],
  entryAliases: Record<string, string>,
  aliasIndex: EntryAliasIndex = buildEntryAliasIndex(entryAliases),
): InteractionIndexRecord[] {
  const items = index.interactions;
  if (items.length === 0) return [];

  let resolvedStart = startId?.trim() || undefined;
  let resolvedEnd = endId?.trim() || undefined;

  if (resolvedStart && !resolvedEnd) {
    const expandedSpans = resolveCompactedEntryRangeAlias(resolvedStart, index, branchEntries);
    if (expandedSpans.length > 0) {
      const expandedMatches: InteractionIndexRecord[] = [];
      for (const span of expandedSpans) {
        expandedMatches.push(
          ...matchInteractionsByRange(
            index,
            span.startEntryId,
            span.endEntryId,
            branchEntries,
            entryAliases,
            aliasIndex,
          ),
        );
      }
      return orderInteractionsAsInIndex(index, expandedMatches);
    }
    resolvedEnd = resolvedStart;
  } else if (!resolvedStart && resolvedEnd) {
    const expandedSpans = resolveCompactedEntryRangeAlias(resolvedEnd, index, branchEntries);
    if (expandedSpans.length > 0) {
      const expandedMatches: InteractionIndexRecord[] = [];
      for (const span of expandedSpans) {
        expandedMatches.push(
          ...matchInteractionsByRange(
            index,
            span.startEntryId,
            span.endEntryId,
            branchEntries,
            entryAliases,
            aliasIndex,
          ),
        );
      }
      return orderInteractionsAsInIndex(index, expandedMatches);
    }
    resolvedStart = resolvedEnd;
  }

  if (!resolvedStart && !resolvedEnd) {
    return [];
  }

  const startMatches: number[] = [];
  const endMatches: number[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (resolvedStart && interactionContainsEntryId(item, resolvedStart, aliasIndex)) {
      startMatches.push(i);
    }
    if (resolvedEnd && interactionContainsEntryId(item, resolvedEnd, aliasIndex)) {
      endMatches.push(i);
    }
  }

  // Primary: direct hit via recorded entryIds/startEntryId/endEntryId (works even after physical prune!)
  if (startMatches.length > 0 && endMatches.length > 0) {
    const lo = Math.min(...startMatches, ...endMatches);
    const hi = Math.max(...startMatches, ...endMatches);
    return items.slice(lo, hi + 1);
  }

  // Secondary: combine active branch topological ordering with index.json order
  const posById = new Map<string, number>();
  for (let pos = 0; pos < branchEntries.length; pos++) {
    const id = branchEntries[pos]!.id;
    for (const candidate of expandEntryIdCandidatesWithIndex(id, aliasIndex)) {
      if (!posById.has(candidate)) {
        posById.set(candidate, pos);
      }
    }
  }

  const lookupPos = (id: string | undefined): number | undefined => {
    if (!id) return undefined;
    for (const candidate of expandEntryIdCandidatesWithIndex(id, aliasIndex)) {
      const pos = posById.get(candidate);
      if (pos !== undefined) return pos;
    }
    return undefined;
  };

  const posA = lookupPos(resolvedStart);
  const posB = lookupPos(resolvedEnd);

  if (posA !== undefined && posB !== undefined) {
    const minPos = Math.min(posA, posB);
    const maxPos = Math.max(posA, posB);
    const matchedIndices: number[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const itemPositions: number[] = [];
      for (const eid of recordedEntryIdsOf(item)) {
        const p = lookupPos(eid);
        if (p !== undefined) itemPositions.push(p);
      }
      if (itemPositions.length > 0) {
        const iMin = Math.min(...itemPositions);
        const iMax = Math.max(...itemPositions);
        if (iMin <= maxPos && iMax >= minPos) {
          matchedIndices.push(i);
        }
      }
    }

    if (matchedIndices.length > 0) {
      return items.slice(Math.min(...matchedIndices), Math.max(...matchedIndices) + 1);
    }
  }

  // Partial fallback when only one boundary matched directly or in branchEntries
  if (startMatches.length > 0) {
    const lo = Math.min(...startMatches);
    if (posB !== undefined) {
      let hi = lo;
      for (let i = lo; i < items.length; i++) {
        const item = items[i]!;
        const positions = recordedEntryIdsOf(item)
          .map((eid) => lookupPos(eid))
          .filter((p): p is number => p !== undefined);
        if (positions.length > 0 && Math.min(...positions) <= posB) {
          hi = i;
        }
      }
      return items.slice(lo, hi + 1);
    }
    return items.slice(lo, Math.max(...startMatches) + 1);
  }

  if (endMatches.length > 0) {
    const hi = Math.max(...endMatches);
    if (posA !== undefined) {
      let lo = hi;
      for (let i = hi; i >= 0; i--) {
        const item = items[i]!;
        const positions = recordedEntryIdsOf(item)
          .map((eid) => lookupPos(eid))
          .filter((p): p is number => p !== undefined);
        if (positions.length > 0 && Math.max(...positions) >= posA) {
          lo = i;
        }
      }
      return items.slice(lo, hi + 1);
    }
    return items.slice(Math.min(...endMatches), hi + 1);
  }

  return [];
}

function formatCompactIndexRows(
  rows: readonly InteractionIndexRecord[],
  header: string,
  totalMatching: number,
): string {
  if (rows.length === 0) {
    return `${header}\nNo matching interactions found in offline branch memory.`;
  }

  const lines: string[] = [
    `${header} (showing ${rows.length} of ${totalMatching})`,
  ];

  for (const r of rows) {
    const toolsStr = r.toolsUsed.length > 0 ? r.toolsUsed.join(",") : "-";
    const filesStr = r.filesTouched.length > 0 ? r.filesTouched.slice(0, 4).join(",") + (r.filesTouched.length > 4 ? ` (+${r.filesTouched.length - 4})` : "") : "-";
    const summaryOrIntent = r.shortSummary
      ? `summary="${r.shortSummary}"`
      : `intent="${r.userIntent}"`;
    lines.push(
      `- ${r.interactionId} | entries=${r.startEntryId}..${r.endEntryId} (${r.entryIds.length}) | status=${r.summaryStatus} | ${r.createdAt} | tools=[${toolsStr}] | files=[${filesStr}] | ${summaryOrIntent}`,
    );
  }

  lines.push(
    "",
    `Next step: call memory_query({ action: "get", interactionIds: ["int-XXXX", ...] }) to inspect full details (max ${MAX_GET_INTERACTIONS} IDs per call).`,
  );

  return lines.join("\n");
}

function formatDetailBlock(
  detail: InteractionDetailRecord,
  stubbedToolResults: readonly StubbedToolResultRecord[] = [],
): string {
  const lines: string[] = [
    `=== ${detail.interactionId} ===`,
    `Range: ${detail.startEntryId}..${detail.endEntryId} (${detail.entryIds.length} entries)`,
    `Created: ${detail.createdAt}`,
    `Summary Status: ${detail.summaryStatus}`,
    `User Intent: ${detail.userIntent}`,
    `Tools Used: ${detail.toolsUsed.length > 0 ? detail.toolsUsed.join(", ") : "(none)"}`,
    `Files Touched: ${detail.filesTouched.length > 0 ? detail.filesTouched.join(", ") : "(none)"}`,
  ];
  if (stubbedToolResults.length > 0) {
    const parts = stubbedToolResults.map((stub) => {
      const label = stub.label ? ` "${stub.label}"` : "";
      return `${stub.originalEntryId}${label} batch=${stub.batchId} tokens=${stub.originalTokens}->${stub.summaryTokens}`;
    });
    lines.push(`Stubbed Tool Results: ${parts.join("; ")}`);
  }
  if (detail.summary) {
    lines.push(`Summary: ${detail.summary}`);
  }
  if (detail.assistantPreview) {
    lines.push(`Assistant Preview: ${detail.assistantPreview}`);
  }
  return lines.join("\n");
}

function enforceHardCharLimit(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const suffix = `\n...[truncated to ${limit} chars]`;
  return `${text.slice(0, Math.max(0, limit - suffix.length))}${suffix}`;
}

/**
 * Execute two-step controlled `memory_query`:
 * - `index` / `range` / `search` read ONLY `memory/index.json`
 * - `get` reads at most 5 `memory/interactions/<id>.json` files and caps output at <= 12,000 chars
 */
export function queryMemory(
  paths: BranchMemoryPaths,
  input: MemoryQueryInput,
  branchEntries: readonly SessionEntry[],
  entryAliases: Record<string, string>,
): MemoryQueryOutput {
  if (!existsSync(paths.indexPath)) {
    return {
      text: "Offline branch memory index is empty (no interactions recorded on this branch yet).",
      matchedIds: [],
    };
  }

  const rawIndex = readMemoryIndex(paths);
  const liveMeta = collectBranchCompactionMetadata(branchEntries, rawIndex, {
    version: 1,
    leafToCommit: {},
    entryAliases,
  });
  const effectiveAliases: Record<string, string> = {
    ...normalizeEntryAliasesRecord(entryAliases),
    ...liveMeta.newAliases,
  };
  const index: MemoryIndexFile = {
    ...rawIndex,
    ...(liveMeta.addedRanges.length > 0
      ? { compactedRanges: [...(rawIndex.compactedRanges ?? []), ...liveMeta.addedRanges] }
      : {}),
    ...(liveMeta.addedStubbedToolResults.length > 0
      ? {
          stubbedToolResults: [
            ...(rawIndex.stubbedToolResults ?? []),
            ...liveMeta.addedStubbedToolResults,
          ],
        }
      : {}),
  };
  const limit = Math.max(
    1,
    Math.min(MAX_QUERY_LIMIT, typeof input.limit === "number" ? Math.floor(input.limit) : DEFAULT_QUERY_LIMIT),
  );

  if (input.action === "index") {
    let matches = index.interactions;
    if (input.entryId?.trim()) {
      matches = matchInteractionsByEntryId(index, input.entryId.trim(), branchEntries, effectiveAliases);
    }
    const sliced = matches.slice(-limit);
    return {
      text: formatCompactIndexRows(sliced, "[Memory Index]", matches.length),
      matchedIds: sliced.map((r) => r.interactionId),
    };
  }

  if (input.action === "range") {
    const explicitStartId = input.startId?.trim() || undefined;
    const explicitEndId = input.endId?.trim() || undefined;
    const entryId = input.entryId?.trim() || undefined;
    if (!explicitStartId && !explicitEndId && !entryId) {
      return {
        text: "Error: action='range' requires startId/endId (or entryId).",
        matchedIds: [],
        isError: true,
      };
    }

    let labelStart = explicitStartId ?? entryId;
    let labelEnd = explicitEndId ?? entryId;
    let matched: InteractionIndexRecord[];

    if (!explicitStartId && !explicitEndId && entryId) {
      // `entryId` alone: a fold summary id must expand through its recorded compacted
      // ranges instead of collapsing into a degenerate startId=endId=entryId span, which
      // would bypass the single-sided expansion in `matchInteractionsByRange`.
      const aliasIndex = buildEntryAliasIndex(effectiveAliases);
      const expandedSpans = resolveCompactedEntryRangeAlias(entryId, index, branchEntries);
      if (expandedSpans.length > 0) {
        const expandedMatches: InteractionIndexRecord[] = [];
        for (const span of expandedSpans) {
          expandedMatches.push(
            ...matchInteractionsByRange(
              index,
              span.startEntryId,
              span.endEntryId,
              branchEntries,
              effectiveAliases,
              aliasIndex,
            ),
          );
        }
        matched = orderInteractionsAsInIndex(index, expandedMatches);
        labelStart = expandedSpans[0]!.startEntryId;
        labelEnd = expandedSpans[expandedSpans.length - 1]!.endEntryId;
      } else {
        // Plain (non-fold) entry id: keep the exact single-entry range semantics.
        matched = matchInteractionsByRange(
          index,
          entryId,
          entryId,
          branchEntries,
          effectiveAliases,
          aliasIndex,
        );
      }
    } else {
      matched = matchInteractionsByRange(
        index,
        explicitStartId ?? entryId,
        explicitEndId ?? entryId,
        branchEntries,
        effectiveAliases,
      );
    }

    const sliced = matched.slice(0, limit);
    return {
      text: formatCompactIndexRows(
        sliced,
        `[Memory Range ${labelStart ?? "?"}..${labelEnd ?? "?"}]`,
        matched.length,
      ),
      matchedIds: sliced.map((r) => r.interactionId),
    };
  }

  if (input.action === "search") {
    const q = input.query?.trim().toLowerCase() ?? "";
    let matches = index.interactions;
    if (input.entryId?.trim()) {
      matches = matchInteractionsByEntryId(index, input.entryId.trim(), branchEntries, effectiveAliases);
    }
    if (q) {
      matches = matches.filter((item) => {
        const haystack = [
          item.interactionId,
          item.userIntent,
          item.shortSummary ?? "",
          ...item.filesTouched,
          ...item.toolsUsed,
        ]
          .join("\n")
          .toLowerCase();
        return haystack.includes(q);
      });
    }
    const sliced = matches.slice(-limit);
    return {
      text: formatCompactIndexRows(
        sliced,
        `[Memory Search${q ? ` query="${input.query?.trim()}"` : ""}]`,
        matches.length,
      ),
      matchedIds: sliced.map((r) => r.interactionId),
    };
  }

  // action === "get"
  let targetIds = (input.interactionIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

  if (targetIds.length === 0 && input.entryId?.trim()) {
    targetIds = matchInteractionsByEntryId(index, input.entryId.trim(), branchEntries, effectiveAliases)
      .map((item) => item.interactionId);
  }

  if (targetIds.length === 0) {
    return {
      text: "Error: action='get' requires interactionIds (up to 5) or a matching entryId.",
      matchedIds: [],
      isError: true,
    };
  }

  const dedupedIds = [...new Set(targetIds)];
  const omittedCount = Math.max(0, dedupedIds.length - MAX_GET_INTERACTIONS);
  const selectedIds = dedupedIds.slice(0, MAX_GET_INTERACTIONS);

  const sections: string[] = [];
  if (omittedCount > 0) {
    sections.push(
      `[Note: requested ${dedupedIds.length} interactions; capped at max ${MAX_GET_INTERACTIONS} per call (${omittedCount} omitted).]`,
    );
  }

  const foundIds: string[] = [];
  const stubbedByEntryId = new Map<string, StubbedToolResultRecord[]>();
  for (const stub of index.stubbedToolResults ?? []) {
    const list = stubbedByEntryId.get(stub.originalEntryId);
    if (list) list.push(stub);
    else stubbedByEntryId.set(stub.originalEntryId, [stub]);
  }
  for (const id of selectedIds) {
    const detail = readInteractionDetail(paths, id);
    if (!detail) {
      sections.push(`=== ${id} ===\n(Not found in active branch memory)`);
      continue;
    }
    foundIds.push(id);
    const stubbed = detail.entryIds.flatMap((entryId) => stubbedByEntryId.get(entryId) ?? []);
    sections.push(formatDetailBlock(detail, stubbed));
  }

  return {
    text: enforceHardCharLimit(sections.join("\n\n"), MAX_GET_OUTPUT_CHARS),
    matchedIds: foundIds,
  };
}
