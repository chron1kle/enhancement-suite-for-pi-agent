import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { getMessages, type BuildLocale } from "./i18n/index.ts";
import { extractMessageRecord } from "./record-guards.ts";
import { computeBranchRetentionSavings, extractPayloadText } from "./tool-retention.ts";
import {
  analyzeBranch,
  estimateMessageTokens,
  estimateTextTokens,
  estimateWorkingMemory,
  extractRealUsageTokens,
  HEAVY_OUTPUT_MIN_CHARS,
  isSlotProtected,
} from "./tree-analysis.ts";
import type {
  BranchAnalysis,
  PersistedStubToolResult,
  ResolvedFoldRange,
  ToolRetentionOptions,
} from "./types.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

/**
 * Global read-only SPI symbol exposed by `self-compaction`.
 * Consumers (e.g. `enhanced-tree`) probe this symbol weakly via `globalThis` with zero
 * cross-package imports and gracefully fall back when absent.
 */
export const SELF_COMPACTION_SPI_SYMBOL = Symbol.for("pi.selfCompaction.spi.v1");

export const CONTEXT_BREAKDOWN_SEGMENT_KEYS = [
  "system_tools",
  "folded",
  "selected_or_heavy",
  "normal_history",
  "active_tail",
] as const;

export type ContextBreakdownSegmentKey = (typeof CONTEXT_BREAKDOWN_SEGMENT_KEYS)[number];

/** Distinct monochrome Unicode block glyphs (1 column each in standard terminals). */
export const CONTEXT_BREAKDOWN_GLYPHS: Readonly<Record<ContextBreakdownSegmentKey, string>> = {
  system_tools: "█",
  folded: "▓",
  selected_or_heavy: "▒",
  normal_history: "░",
  active_tail: "·",
};

/** Pure JSON representation of one request-body segment. */
export interface ContextBreakdownSegment {
  key: ContextBreakdownSegmentKey;
  labelKey: ContextBreakdownSegmentKey;
  label: string;
  tokens: number;
  ratio: number;
}

/** Optional parameters accepted by `getContextBreakdownSnapshot(options?)`. */
export interface ContextBreakdownOptions {
  /** Override context window size (defaults to the active model contextWindow). */
  contextWindow?: number;
  /** Optional explicit entry IDs to isolate in `selected_or_heavy`. */
  selectedEntryIds?: readonly string[];
  /** Optional start/end entry IDs along the active branch to isolate in `selected_or_heavy`. */
  selectedRange?: { startId: string; endId: string };
  /** Optional locale override for human-readable labels ("en" | "zh"). */
  locale?: BuildLocale;
  /** Optional protected tail step override (default: 4). */
  protectedTailSteps?: number;
}

/** Pure JSON snapshot returned by `getContextBreakdownSnapshot(options?)`. */
export interface ContextBreakdownSnapshot {
  version: 1;
  totalTokens: number;
  rawSegmentSum: number;
  contextWindow: number | null;
  percent: number | null;
  usedProviderUsage: boolean;
  isEstimatedAfterFold: boolean;
  calibrationDeltaTokens: number;
  hasSelection: boolean;
  protectedFromIndex: number;
  protectedFromEntryId: string | null;
  heavyOutputCount: number;
  heavyOutputTokens: number;
  selectedTokens: number;
  segments: ContextBreakdownSegment[];
}

/** Read-only SPI object registered on `globalThis[SELF_COMPACTION_SPI_SYMBOL]`. */
export interface SelfCompactionReadOnlySpi {
  readonly version: 1;
  getContextBreakdownSnapshot?(options?: ContextBreakdownOptions): ContextBreakdownSnapshot | undefined;
}

function getSegmentLabel(
  key: ContextBreakdownSegmentKey,
  hasSelection: boolean,
  locale?: BuildLocale,
): string {
  const msg = getMessages(locale);
  switch (key) {
    case "system_tools":
      return msg.breakdownSegmentSystemTools;
    case "folded":
      return msg.breakdownSegmentFolded;
    case "selected_or_heavy":
      return hasSelection ? msg.breakdownSegmentSelected : msg.breakdownSegmentSelectedOrHeavy;
    case "normal_history":
      return msg.breakdownSegmentNormalHistory;
    case "active_tail":
      return msg.breakdownSegmentActiveTail;
  }
}

function estimateCompactionSystemMessageTokens(entry: SessionEntry): number {
  const raw = extractMessageRecord(entry).systemMessage;
  if (typeof raw === "string") {
    return raw.length > 0 ? estimateTextTokens(raw) : 0;
  }
  if (raw && typeof raw === "object") {
    return estimateMessageTokens(raw as AgentMessage);
  }
  return 0;
}

function collectSelectedEntryIds(
  branch: SessionEntry[],
  analysis: BranchAnalysis,
  options: ContextBreakdownOptions,
): Set<string> {
  const selected = new Set<string>();
  if (Array.isArray(options.selectedEntryIds)) {
    for (const id of options.selectedEntryIds) {
      if (typeof id === "string" && id.length > 0) selected.add(id);
    }
  }
  if (options.selectedRange && typeof options.selectedRange === "object") {
    const { startId, endId } = options.selectedRange;
    if (typeof startId === "string" && typeof endId === "string") {
      const startSlot = analysis.indexById.get(startId);
      const endSlot = analysis.indexById.get(endId);
      if (startSlot !== undefined && endSlot !== undefined) {
        const lo = Math.min(startSlot, endSlot);
        const hi = Math.max(startSlot, endSlot);
        for (let i = lo; i <= hi; i++) {
          const slot = analysis.slots[i];
          if (slot) selected.add(slot.entry.id);
        }
      } else {
        const branchIndexById = new Map<string, number>();
        for (let i = 0; i < branch.length; i++) {
          branchIndexById.set(branch[i]!.id, i);
        }
        const bi = branchIndexById.get(startId);
        const bj = branchIndexById.get(endId);
        if (bi !== undefined && bj !== undefined) {
          const lo = Math.min(bi, bj);
          const hi = Math.max(bi, bj);
          for (let i = lo; i <= hi; i++) {
            selected.add(branch[i]!.id);
          }
        }
      }
    }
  }
  return selected;
}

/**
 * Offline, zero-LLM 5-segment breakdown of the active branch request body.
 * Reuses `tree-analysis.ts` estimation helpers and calibrates positive `usedProviderUsage`
 * deltas into `system_tools` so `totalTokens` stays aligned with the HUD watermark.
 */
export function buildContextBreakdownSnapshot(
  sessionManager: ReadonlySessionManager,
  options: ContextBreakdownOptions & {
    analysis?: BranchAnalysis;
    toolRetention?: ToolRetentionOptions;
    lockedProtectedFromEntryId?: string;
  } = {},
): ContextBreakdownSnapshot {
  const analysis =
    options.analysis ??
    analyzeBranch(sessionManager, options.lockedProtectedFromEntryId, {
      protectedTailSteps: options.protectedTailSteps ?? 4,
      ...options.toolRetention,
    });
  const branch = sessionManager.getBranch();
  const savingsMap = computeBranchRetentionSavings(analysis, options.toolRetention);
  const wm = estimateWorkingMemory(
    sessionManager,
    analysis,
    options.contextWindow,
    options.toolRetention,
  );

  // Locate the latest compaction entry that carries an explicit systemMessage so older
  // root system prompts superseded by compaction are never double-counted.
  let latestCompactionBranchIndex = -1;
  let latestCompactionSystemTokens = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "compaction") {
      const sysTokens = estimateCompactionSystemMessageTokens(entry);
      if (sysTokens > 0) {
        latestCompactionBranchIndex = i;
        latestCompactionSystemTokens = sysTokens;
      }
      break;
    }
  }

  const branchIndexById = new Map<string, number>();
  for (let i = 0; i < branch.length; i++) {
    branchIndexById.set(branch[i]!.id, i);
  }

  const selectedIds = collectSelectedEntryIds(branch, analysis, options);
  const hasSelection = selectedIds.size > 0;

  const foldByStart = new Map<number, ResolvedFoldRange>();
  for (const range of analysis.effectiveRanges) {
    foldByStart.set(range.startIndex, range);
  }
  const stubById = new Map<string, PersistedStubToolResult>();
  for (const stub of analysis.activeStubToolResults) {
    stubById.set(stub.entryId, stub);
  }

  let systemToolsTokens = latestCompactionSystemTokens;
  let foldedTokens = 0;
  let selectedOrHeavyTokens = 0;
  let normalHistoryTokens = 0;
  let activeTailTokens = 0;
  let heavyOutputCount = 0;
  let heavyOutputTokens = 0;
  let selectedTokens = 0;

  for (let i = 0; i < analysis.slots.length; i++) {
    const activeFold = foldByStart.get(i);
    if (activeFold) {
      let foldSelected = false;
      if (hasSelection) {
        for (let k = activeFold.startIndex; k <= activeFold.endIndex; k++) {
          const slot = analysis.slots[k];
          if (slot && selectedIds.has(slot.entry.id)) {
            foldSelected = true;
            break;
          }
        }
      }
      if (foldSelected) {
        selectedOrHeavyTokens += activeFold.summaryTokens;
        selectedTokens += activeFold.summaryTokens;
      } else {
        foldedTokens += activeFold.summaryTokens;
      }
      i = activeFold.endIndex;
      continue;
    }

    const slot = analysis.slots[i]!;
    if (slot.isSystemEntry) {
      const slotBranchIdx = branchIndexById.get(slot.entry.id) ?? -1;
      if (latestCompactionBranchIndex >= 0 && slotBranchIdx < latestCompactionBranchIndex) {
        continue;
      }
      systemToolsTokens += slot.estimatedTokens;
      continue;
    }

    const stub = stubById.get(slot.entry.id);
    const logicalStub = stub && !slot.isBakedStub ? stub : undefined;
    let currentTokens = logicalStub
      ? (logicalStub.summaryTokens > 0 ? logicalStub.summaryTokens : estimateTextTokens(logicalStub.summary))
      : slot.estimatedTokens;
    const saved = !logicalStub && !slot.isBakedStub ? savingsMap.get(slot.entry.id) : undefined;
    if (saved !== undefined && saved > 0) {
      currentTokens = Math.max(1, slot.estimatedTokens - saved);
    }

    if (hasSelection && selectedIds.has(slot.entry.id)) {
      selectedOrHeavyTokens += currentTokens;
      selectedTokens += currentTokens;
      continue;
    }

    if (isSlotProtected(analysis, i)) {
      activeTailTokens += currentTokens;
      continue;
    }

    if (
      slot.entry.type === "branch_summary" ||
      slot.entry.type === "compaction" ||
      slot.isBakedStub
    ) {
      foldedTokens += currentTokens;
      continue;
    }

    if (!hasSelection && !logicalStub && !slot.isBakedStub) {
      const residualTokens = saved !== undefined && saved > 0
        ? Math.max(1, slot.estimatedTokens - saved)
        : undefined;
      let slotHeavyUsed = 0;
      for (const msg of slot.visibleMessages) {
        if (msg.role !== "toolResult") continue;
        const payloadText = extractPayloadText(extractMessageRecord(msg).content);
        const effectiveChars =
          residualTokens !== undefined
            ? Math.min(payloadText.length, residualTokens * 4)
            : payloadText.length;
        if (effectiveChars > HEAVY_OUTPUT_MIN_CHARS) {
          heavyOutputCount++;
          const hTok = residualTokens !== undefined ? residualTokens : estimateTextTokens(payloadText);
          const bounded = Math.min(hTok, Math.max(0, currentTokens - slotHeavyUsed));
          slotHeavyUsed += bounded;
          heavyOutputTokens += hTok;
        }
      }
      if (slotHeavyUsed > 0) {
        selectedOrHeavyTokens += slotHeavyUsed;
        normalHistoryTokens += Math.max(0, currentTokens - slotHeavyUsed);
        continue;
      }
    }

    normalHistoryTokens += currentTokens;
  }

  const rawSegmentSum =
    systemToolsTokens +
    foldedTokens +
    selectedOrHeavyTokens +
    normalHistoryTokens +
    activeTailTokens;

  // Keep `extractRealUsageTokens` in the verification path while aligning with the HUD watermark:
  // when provider usage is active and exceeds raw segment sum, absorb the positive delta into `system_tools`.
  let latestUsageTokens: number | undefined;
  if (wm.usedProviderUsage) {
    latestUsageTokens = wm.estimatedTokens;
  } else {
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i]!;
      if (entry.type === "compaction") break;
      const tok = extractRealUsageTokens(entry);
      if (tok !== undefined) {
        latestUsageTokens = tok;
        break;
      }
    }
  }

  const calibrationDeltaTokens =
    wm.usedProviderUsage && latestUsageTokens !== undefined && latestUsageTokens > rawSegmentSum
      ? Math.round(latestUsageTokens - rawSegmentSum)
      : 0;
  systemToolsTokens += calibrationDeltaTokens;

  const totalTokens =
    systemToolsTokens +
    foldedTokens +
    selectedOrHeavyTokens +
    normalHistoryTokens +
    activeTailTokens;

  const rawBuckets: Record<ContextBreakdownSegmentKey, number> = {
    system_tools: systemToolsTokens,
    folded: foldedTokens,
    selected_or_heavy: selectedOrHeavyTokens,
    normal_history: normalHistoryTokens,
    active_tail: activeTailTokens,
  };

  const segments: ContextBreakdownSegment[] = CONTEXT_BREAKDOWN_SEGMENT_KEYS.map((key) => ({
    key,
    labelKey: key,
    label: getSegmentLabel(key, hasSelection, options.locale),
    tokens: rawBuckets[key],
    ratio: totalTokens > 0 ? rawBuckets[key] / totalTokens : 0,
  }));

  const validWindow =
    typeof wm.contextWindow === "number" && Number.isFinite(wm.contextWindow) && wm.contextWindow > 0
      ? wm.contextWindow
      : null;
  const percent = validWindow !== null ? (totalTokens / validWindow) * 100 : null;

  return {
    version: 1,
    totalTokens,
    rawSegmentSum,
    contextWindow: validWindow,
    percent,
    usedProviderUsage: wm.usedProviderUsage,
    isEstimatedAfterFold: wm.isEstimatedAfterFold,
    calibrationDeltaTokens,
    hasSelection,
    protectedFromIndex: analysis.protectedFromIndex,
    protectedFromEntryId: analysis.protectedFromEntryId ?? null,
    heavyOutputCount: hasSelection ? wm.heavyOutputCount : heavyOutputCount,
    heavyOutputTokens: hasSelection ? wm.heavyOutputTokens : heavyOutputTokens,
    selectedTokens,
    segments,
  };
}

/**
 * Register a frozen read-only SPI handle on `globalThis[SELF_COMPACTION_SPI_SYMBOL]`.
 * Returns an idempotent disposer that only removes the handle if it is still the active one.
 */
export function registerSelfCompactionSpi(
  provider: () => {
    sessionManager: ReadonlySessionManager | undefined;
    contextWindow?: number;
    protectedTailSteps?: number;
    toolRetention?: ToolRetentionOptions;
    lockedProtectedFromEntryId?: string;
  },
): () => void {
  const registry = globalThis as Record<symbol, unknown>;
  const handle: SelfCompactionReadOnlySpi = Object.freeze({
    version: 1 as const,
    getContextBreakdownSnapshot(options?: ContextBreakdownOptions): ContextBreakdownSnapshot | undefined {
      const state = provider();
      if (!state.sessionManager) return undefined;
      return buildContextBreakdownSnapshot(state.sessionManager, {
        ...options,
        contextWindow: options?.contextWindow ?? state.contextWindow,
        protectedTailSteps: options?.protectedTailSteps ?? state.protectedTailSteps,
        toolRetention: state.toolRetention,
        lockedProtectedFromEntryId: state.lockedProtectedFromEntryId,
      });
    },
  });
  registry[SELF_COMPACTION_SPI_SYMBOL] = handle;
  return () => {
    if (registry[SELF_COMPACTION_SPI_SYMBOL] === handle) {
      delete registry[SELF_COMPACTION_SPI_SYMBOL];
    }
  };
}

function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return `${n}`;
  return `${(n / 1000).toFixed(1)}k`;
}

/** Compute plain display width without pulling in pi-tui (ASCII & block glyphs = 1, CJK = 2). */
function approxDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x1100 && (
      (code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd)
    )) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function truncatePlain(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (approxDisplayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return text.slice(0, maxWidth);
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = approxDisplayWidth(ch);
    if (w + cw + 1 > maxWidth) return `${out}…`;
    out += ch;
    w += cw;
  }
  return out;
}

/**
 * Resolve Unicode block-bar width (12~20 cells) from terminal width.
 * Returns 0 on narrow viewports (< 40 cols) to trigger text-only fallback.
 */
export function resolveBreakdownBarCells(availableWidth?: number): number {
  if (availableWidth === undefined || !Number.isFinite(availableWidth)) return 20;
  if (availableWidth < 40) return 0;
  if (availableWidth < 56) return 12;
  if (availableWidth < 80) return 16;
  return 20;
}

/** Allocate integer cell widths summing exactly to `barCells` using the largest-remainder method. */
export function allocateBreakdownBarCells(
  segments: readonly ContextBreakdownSegment[],
  barCells: number,
): number[] {
  const width = Math.max(0, Math.floor(barCells));
  if (width === 0 || segments.length === 0) return segments.map(() => 0);

  const total = segments.reduce((sum, seg) => sum + Math.max(0, seg.tokens), 0);
  if (total <= 0) return segments.map(() => 0);

  const exact = segments.map((seg) => (Math.max(0, seg.tokens) / total) * width);
  const floors = exact.map((v) => Math.floor(v));
  const remainders = exact.map((v, idx) => ({ idx, rem: v - floors[idx]!, tokens: Math.max(0, segments[idx]!.tokens) }));
  let assigned = floors.reduce((sum, v) => sum + v, 0);

  // Ensure tiny non-zero segments remain visible when the bar has enough capacity.
  const nonZeroIndices = remainders.filter((r) => r.tokens > 0);
  if (width >= nonZeroIndices.length) {
    for (const item of nonZeroIndices) {
      if (floors[item.idx] === 0) {
        floors[item.idx] = 1;
        assigned++;
      }
    }
    while (assigned > width) {
      let largestIdx = -1;
      let largestVal = 1;
      for (let i = 0; i < floors.length; i++) {
        if (floors[i]! > largestVal) {
          largestVal = floors[i]!;
          largestIdx = i;
        }
      }
      if (largestIdx < 0) break;
      floors[largestIdx] = floors[largestIdx]! - 1;
      assigned--;
    }
  }

  if (assigned < width) {
    const order = remainders.slice().sort((a, b) => b.rem - a.rem || b.tokens - a.tokens || a.idx - b.idx);
    let cursor = 0;
    while (assigned < width && order.length > 0) {
      const target = order[cursor % order.length]!;
      floors[target.idx] = floors[target.idx]! + 1;
      assigned++;
      cursor++;
    }
  }

  return floors;
}

/** Render a plain monochrome Unicode block bar of exact length `barCells`. */
export function renderBreakdownUnicodeBar(
  snapshot: ContextBreakdownSnapshot,
  barCells: number,
): string {
  const width = Math.max(0, Math.floor(barCells));
  if (width === 0) return "";
  if (snapshot.totalTokens <= 0) return "░".repeat(width);

  const counts = allocateBreakdownBarCells(snapshot.segments, width);
  let bar = "";
  for (let i = 0; i < snapshot.segments.length; i++) {
    const seg = snapshot.segments[i]!;
    const count = counts[i] ?? 0;
    if (count > 0) {
      bar += CONTEXT_BREAKDOWN_GLYPHS[seg.key].repeat(count);
    }
  }
  return bar.length < width ? bar + "░".repeat(width - bar.length) : bar.slice(0, width);
}

/**
 * Format a compact single-line status bar string with a 12~20 cell Unicode block bar
 * (or graceful text-only fallback on narrow viewports < 40 cols).
 */
export function formatContextBreakdownCompactStatus(
  snapshot: ContextBreakdownSnapshot,
  options: { width?: number; locale?: BuildLocale } = {},
): string {
  const msg = getMessages(options.locale);
  const sourceTag = snapshot.usedProviderUsage ? msg.breakdownSourceUsage : msg.breakdownSourceEst;
  const totalStr = formatCompactTokens(snapshot.totalTokens);
  const summary =
    snapshot.contextWindow !== null && snapshot.percent !== null
      ? `~${totalStr}/${formatCompactTokens(snapshot.contextWindow)} (${snapshot.percent.toFixed(0)}% ${sourceTag})`
      : `~${totalStr} ${sourceTag}`;

  const barCells = resolveBreakdownBarCells(options.width);
  const line =
    barCells > 0
      ? `[${renderBreakdownUnicodeBar(snapshot, barCells)}] ${summary}`
      : `SC ${summary}`;

  return options.width !== undefined ? truncatePlain(line, Math.max(1, options.width)) : line;
}

/**
 * Format a multi-line 5-segment breakdown block for `/self-compact status` and confirmation views.
 */
export function formatContextBreakdownReport(
  snapshot: ContextBreakdownSnapshot,
  options: { width?: number; locale?: BuildLocale } = {},
): string {
  const msg = getMessages(options.locale);
  const sourceTag = snapshot.usedProviderUsage ? msg.breakdownSourceUsage : msg.breakdownSourceEst;
  const barCells = resolveBreakdownBarCells(options.width);
  const totalStr = formatCompactTokens(snapshot.totalTokens);
  const windowPart =
    snapshot.contextWindow !== null && snapshot.percent !== null
      ? `~${totalStr}/${formatCompactTokens(snapshot.contextWindow)} (${snapshot.percent.toFixed(1)}% ${sourceTag})`
      : `~${totalStr} (${sourceTag})`;

  const lines: string[] = [];
  const barPart = barCells > 0 ? `[${renderBreakdownUnicodeBar(snapshot, barCells)}] ` : "";
  lines.push(`${msg.breakdownHeader} ${barPart}${windowPart}`);

  if (snapshot.calibrationDeltaTokens > 0) {
    lines.push(`  (${msg.breakdownCalibratedNote(snapshot.calibrationDeltaTokens)})`);
  }

  for (const seg of snapshot.segments) {
    const label = getSegmentLabel(seg.key, snapshot.hasSelection, options.locale);
    const pct = snapshot.totalTokens > 0 ? `${(seg.ratio * 100).toFixed(1)}%` : "0.0%";
    const glyph = CONTEXT_BREAKDOWN_GLYPHS[seg.key];
    lines.push(`  ${glyph} ${label}: ~${formatCompactTokens(seg.tokens)} tok (${pct})`);
  }

  return options.width !== undefined
    ? lines.map((l) => truncatePlain(l, Math.max(1, options.width!))).join("\n")
    : lines.join("\n");
}
