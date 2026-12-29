import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
  truncateSync,
  unlinkSync,
} from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  BorderedLoader,
  copyToClipboard,
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import {
  createEnhancedTreeAutocompleteWrapper,
  getEnhancedCompactArgumentCompletions,
  getEnhancedTreeArgumentCompletions,
} from "./autocomplete.ts";
import {
  EnhancedTreeSelectorComponent,
  isHiddenTailMetadataEntry,
  resolveEffectiveNavigationTarget,
} from "./enhanced-tree-ui.ts";
export { isHiddenTailMetadataEntry, resolveEffectiveNavigationTarget };
import {
  createPruneModifierAcc,
  DEFAULT_OVERWRITE_CUSTOM_TYPES,
  formatBytes,
  isContextPhaseControlEnabled,
  formatDeleteSubtreeReport,
  formatPruneReport,
  getRollingBackupPath,
  tryConsumePruneModifier,
  validatePruneModifierConflicts,
} from "./prune.ts";
import {
  runCompactRangeInSubprocess,
  runDeleteSubtreeInSubprocess,
  runPreviewPruneModesInSubprocess,
  runPruneInSubprocess,
  type DeleteSubtreeSubprocessResult,
} from "./prune-runner.ts";
import {
  appendPseudoCompactMarker,
  computePseudoCompactMarkers,
  extractPseudoCompactRecords,
  formatPendingPseudoCompactAboveEditor,
  hasUnsentDraft,
  PSEUDO_COMPACT_CUSTOM_TYPE,
  PSEUDO_COMPACT_DEBOUNCE_MS,
  readLinkedBridgeActivity,
  validatePseudoCompactSelection,
  type PendingPseudoCompactNotice,
  type PseudoCompactRecord,
} from "./pseudo-compact.ts";
import { resolveSnappedRange } from "./range-compaction.ts";
import { summarizeSelectedRange } from "./summarizer.ts";
import type {
  EnhancedTreeAction,
  FilterMode,
  RangeCompactionSummary,
  SnappedRangeSuccess,
} from "./types.ts";

const FILTER_MODES: readonly FilterMode[] = [
  "default",
  "no-tools",
  "user-only",
  "labeled-only",
  "all",
];

function isFilterMode(value: string): value is FilterMode {
  return (FILTER_MODES as readonly string[]).includes(value);
}

function isUserOrCustomEntry(entry: SessionEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.type === "custom_message") return true;
  return entry.type === "message" && entry.message.role === "user";
}

export type ParsedCommandArgs =
  | { mode: "ui"; filterMode?: FilterMode }
  | { mode: "help" }
  | {
      mode: "compact";
      startId: string;
      endId: string;
      instructions?: string;
      pruneAfter: boolean;
    }
  | {
      mode: "prune";
      allBranches: boolean;
      bakeFolds: boolean;
      dryRun: boolean;
    }
  | {
      mode: "delete-subtree";
      targetEntryId: string;
      dryRun: boolean;
    }
  | {
      mode: "error";
      message: string;
    };

export function parseCommandArgs(raw: string): ParsedCommandArgs {
  const trimmed = raw.trim();
  if (!trimmed) return { mode: "ui" };

  const tokens = trimmed.split(/\s+/);
  const first = tokens[0]?.toLowerCase() ?? "";

  if (first === "help" || first === "--help" || first === "-h") {
    return { mode: "help" };
  }

  if (isFilterMode(first)) {
    return { mode: "ui", filterMode: first };
  }

  if (first === "prune") {
    const pruneAcc = createPruneModifierAcc();
    let subtreeTarget: string | undefined;

    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tryConsumePruneModifier(pruneAcc, tok)) {
        continue;
      }
      if (tok === "--subtree") {
        const next = tokens[i + 1];
        if (!next || next.startsWith("-")) {
          return { mode: "error", message: "Missing <entryId> after --subtree." };
        }
        subtreeTarget = next;
        i++;
        continue;
      }
      if (tok.startsWith("--subtree=")) {
        const target = tok.slice("--subtree=".length).trim();
        if (!target) {
          return { mode: "error", message: "Missing <entryId> for --subtree=." };
        }
        subtreeTarget = target;
        continue;
      }
      return {
        mode: "error",
        message: `Unknown prune option "${tok}". Expected: [all|branch] [flatten] [preview] (or --all-branches, --bake-folds, --dry-run, --subtree <entryId>).`,
      };
    }

    const conflictError = validatePruneModifierConflicts(pruneAcc);
    if (conflictError) {
      return { mode: "error", message: conflictError };
    }

    if (subtreeTarget) {
      return { mode: "delete-subtree", targetEntryId: subtreeTarget, dryRun: pruneAcc.dryRun };
    }
    return {
      mode: "prune",
      allBranches: pruneAcc.allBranches,
      bakeFolds: pruneAcc.bakeFolds,
      dryRun: pruneAcc.dryRun,
    };
  }

  if (first === "delete-subtree") {
    let dryRun = false;
    let targetEntryId: string | undefined;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--dry-run") {
        dryRun = true;
      } else if (!targetEntryId && !tok.startsWith("-")) {
        targetEntryId = tok;
      }
    }
    if (targetEntryId) {
      return { mode: "delete-subtree", targetEntryId, dryRun };
    }
    return { mode: "help" };
  }

  if (first === "compact") {
    let pruneAfter = false;
    const positional: string[] = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--prune") {
        pruneAfter = true;
      } else {
        positional.push(tok);
      }
    }
    if (positional.length >= 2) {
      const startId = positional[0]!;
      const endId = positional[1]!;
      const instructions = positional.slice(2).join(" ").trim() || undefined;
      return { mode: "compact", startId, endId, instructions, pruneAfter };
    }
    return { mode: "help" };
  }

  return { mode: "ui" };
}

async function runSummarizationWithLoader(
  ctx: ExtensionCommandContext,
  range: SnappedRangeSuccess,
  customInstructions: string | undefined,
): Promise<{ status: "ok"; result: RangeCompactionSummary } | { status: "cancelled" } | { status: "error"; message: string }> {
  const model = ctx.model;
  if (!model) {
    return { status: "error", message: "No active model selected for range summarization." };
  }

  const label = `Compacting ${range.rangeEntries.length} entries (~${range.estimatedTokens.toLocaleString()} tokens) with ${model.id}...`;

  if (ctx.mode !== "tui") {
    try {
      const result = await summarizeSelectedRange(range, {
        model,
        modelRegistry: ctx.modelRegistry,
        customInstructions,
      });
      return { status: "ok", result };
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return ctx.ui.custom((tui, theme, _keybindings, done) => {
    const loader = new BorderedLoader(tui, theme, label, { cancellable: true });
    let finished = false;
    const finish = (
      outcome:
        | { status: "ok"; result: RangeCompactionSummary }
        | { status: "cancelled" }
        | { status: "error"; message: string },
    ) => {
      if (finished) return;
      finished = true;
      loader.dispose();
      done(outcome);
    };

    loader.onAbort = () => finish({ status: "cancelled" });

    void summarizeSelectedRange(range, {
      model,
      modelRegistry: ctx.modelRegistry,
      customInstructions,
      signal: loader.signal,
    })
      .then((result) => finish({ status: "ok", result }))
      .catch((error) => {
        if (loader.signal.aborted) {
          finish({ status: "cancelled" });
          return;
        }
        finish({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return loader;
  });
}

async function runSubprocessWithLoader<T>(
  ctx: ExtensionCommandContext,
  label: string,
  cancellable: boolean,
  fn: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<{ status: "ok"; result: T } | { status: "cancelled" } | { status: "error"; message: string }> {
  if (ctx.mode !== "tui") {
    try {
      const result = await fn(undefined);
      return { status: "ok", result };
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return ctx.ui.custom((tui, theme, _keybindings, done) => {
    const loader = new BorderedLoader(tui, theme, label, { cancellable });
    let finished = false;
    const finish = (
      outcome:
        | { status: "ok"; result: T }
        | { status: "cancelled" }
        | { status: "error"; message: string },
    ) => {
      if (finished) return;
      finished = true;
      loader.dispose();
      done(outcome);
    };

    if (cancellable) {
      loader.onAbort = () => finish({ status: "cancelled" });
    }

    void fn(loader.signal)
      .then((result) => finish({ status: "ok", result }))
      .catch((error) => {
        if (cancellable && loader.signal.aborted) {
          finish({ status: "cancelled" });
          return;
        }
        finish({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return loader;
  });
}

interface AppendedTailAnalysis {
  actualSize: number;
  hasDirtyLines: boolean;
  legitRawLines: string[];
}

function inspectAppendedTail(
  sessionFile: string,
  expectedByteSize: number,
  expectedLeafId: string | null,
): AppendedTailAnalysis {
  if (!existsSync(sessionFile)) {
    return { actualSize: 0, hasDirtyLines: false, legitRawLines: [] };
  }

  const fd = openSync(sessionFile, "r");
  let actualSize = 0;
  let tailText = "";
  try {
    actualSize = fstatSync(fd).size;
    if (actualSize <= expectedByteSize) {
      return { actualSize, hasDirtyLines: false, legitRawLines: [] };
    }

    const delta = actualSize - expectedByteSize;
    const tailBuf = Buffer.allocUnsafe(delta);
    let offset = 0;
    while (offset < delta) {
      const bytesRead = readSync(fd, tailBuf, offset, delta - offset, expectedByteSize + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    tailText = tailBuf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }

  const validChainParentIds = new Set<string | null>([expectedLeafId]);
  const seenLegitIds = new Set<string>();
  const legitRawLines: string[] = [];
  let hasDirtyLines = false;

  for (const raw of tailText.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim().length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      hasDirtyLines = true;
      continue;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      hasDirtyLines = true;
      continue;
    }

    const record = parsed as Record<string, unknown>;
    if (
      typeof record.type !== "string" ||
      record.type === "session" ||
      typeof record.id !== "string" ||
      record.id.length === 0
    ) {
      hasDirtyLines = true;
      continue;
    }

    const entryId = record.id;
    if (entryId === expectedLeafId || seenLegitIds.has(entryId)) {
      hasDirtyLines = true;
      continue;
    }

    const parentId =
      record.parentId === null || record.parentId === undefined
        ? null
        : typeof record.parentId === "string"
          ? record.parentId
          : undefined;
    if (parentId === undefined || !validChainParentIds.has(parentId)) {
      hasDirtyLines = true;
      continue;
    }

    validChainParentIds.add(entryId);
    seenLegitIds.add(entryId);
    legitRawLines.push(line);
  }

  return { actualSize, hasDirtyLines, legitRawLines };
}

function stripDirtyTailBytes(
  sessionFile: string,
  expectedByteSize: number,
  legitRawLines: readonly string[],
): void {
  truncateSync(sessionFile, expectedByteSize);
  if (legitRawLines.length === 0) {
    return;
  }

  let needsLeadingNewline = false;
  if (expectedByteSize > 0) {
    const fd = openSync(sessionFile, "r");
    try {
      const lastByteBuf = Buffer.allocUnsafe(1);
      const bytesRead = readSync(fd, lastByteBuf, 0, 1, expectedByteSize - 1);
      needsLeadingNewline = bytesRead === 1 && lastByteBuf[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  }

  const prefix = needsLeadingNewline ? "\n" : "";
  appendFileSync(sessionFile, `${prefix}${legitRawLines.join("\n")}\n`, "utf8");
}

function isSessionOnExpectedChain(
  sessionManager: ExtensionCommandContext["sessionManager"] | undefined,
  expectedLeafId: string | null,
): boolean | undefined {
  if (!sessionManager) return undefined;
  const actualLeafId = sessionManager.getLeafId();
  if (expectedLeafId === null) {
    return actualLeafId === null;
  }
  if (actualLeafId === expectedLeafId) {
    return true;
  }
  if (typeof sessionManager.getBranch === "function") {
    return sessionManager.getBranch().some((entry) => entry.id === expectedLeafId);
  }
  return false;
}

function readSessionFileFingerprint(sessionFile: string): { size: number; mtimeMs: number } {
  const stat = statSync(sessionFile);
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

function isSessionFileUnchanged(
  sessionFile: string,
  fingerprint: { size: number; mtimeMs: number },
): boolean {
  try {
    const now = statSync(sessionFile);
    return now.size === fingerprint.size && now.mtimeMs === fingerprint.mtimeMs;
  } catch {
    return false;
  }
}

function readSessionHeaderId(sessionFile: string): string | undefined {
  const fd = openSync(sessionFile, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(fstatSync(fd).size, 8192));
    const read = readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, read).toString("utf8").split("\n")[0]?.trim();
    if (!firstLine) return undefined;
    const parsed = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
    return parsed.type === "session" && typeof parsed.id === "string" ? parsed.id : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function readLastSessionEntryId(sessionFile: string): string | undefined {
  const fd = openSync(sessionFile, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return undefined;
    const chunkSize = Math.min(size, 64 * 1024);
    const offset = size - chunkSize;
    const buf = Buffer.allocUnsafe(chunkSize);
    let read = 0;
    while (read < chunkSize) {
      const n = readSync(fd, buf, read, chunkSize - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    const text = buf.subarray(0, read).toString("utf8");
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { id?: unknown };
        return typeof parsed.id === "string" ? parsed.id : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

interface SafeReloadOptions {
  ctx: ExtensionCommandContext;
  sessionFile: string;
  expectedByteSize: number;
  expectedLeafId: string | null;
  successMessage: string;
  cancelledMessage: string;
}

type ReplacedCtx = Parameters<
  NonNullable<NonNullable<Parameters<ExtensionCommandContext["switchSession"]>[1]>["withSession"]>
>[0];

async function reloadRewrittenSessionSafely(
  options: SafeReloadOptions,
): Promise<{ cancelled: boolean }> {
  const {
    ctx,
    sessionFile,
    expectedByteSize,
    expectedLeafId,
    successMessage,
    cancelledMessage,
  } = options;

  let replacedCtx: ReplacedCtx | undefined;
  const firstSwitchResult = await ctx.switchSession(sessionFile, {
    withSession: async (nextCtx) => {
      replacedCtx = nextCtx;
    },
  });

  if (firstSwitchResult.cancelled) {
    ctx.ui.notify(cancelledMessage, "warning");
    return { cancelled: true };
  }

  let onExpectedChain = isSessionOnExpectedChain(replacedCtx?.sessionManager, expectedLeafId);
  let needCleanRetry = false;

  await withFileMutationQueue(sessionFile, async () => {
    const tail = inspectAppendedTail(sessionFile, expectedByteSize, expectedLeafId);
    if (tail.actualSize <= expectedByteSize) {
      return;
    }

    if (onExpectedChain === false) {
      // Scenario A: external session_before_switch appended dirty lines before SessionManager.open
      if (tail.hasDirtyLines || expectedLeafId === null) {
        truncateSync(sessionFile, expectedByteSize);
        needCleanRetry = true;
      }
      return;
    }

    if (tail.hasDirtyLines) {
      // Scenario B: external session_shutdown appended dirty lines after SessionManager.open
      stripDirtyTailBytes(sessionFile, expectedByteSize, tail.legitRawLines);
    }
  });

  if (needCleanRetry && typeof replacedCtx?.switchSession === "function") {
    let retriedCtx: ReplacedCtx | undefined;
    const retryResult = await replacedCtx.switchSession(sessionFile, {
      withSession: async (nextCtx) => {
        retriedCtx = nextCtx;
      },
    });
    if (retriedCtx) {
      replacedCtx = retriedCtx;
    }

    if (retryResult.cancelled) {
      (replacedCtx?.ui ?? ctx.ui).notify(cancelledMessage, "warning");
      return { cancelled: true };
    }

    onExpectedChain = isSessionOnExpectedChain(replacedCtx?.sessionManager, expectedLeafId);

    // Strip any dirty tail appended during the single clean retry without triggering another reload
    await withFileMutationQueue(sessionFile, async () => {
      const tailAfterRetry = inspectAppendedTail(sessionFile, expectedByteSize, expectedLeafId);
      if (tailAfterRetry.actualSize > expectedByteSize && tailAfterRetry.hasDirtyLines) {
        if (onExpectedChain === false) {
          truncateSync(sessionFile, expectedByteSize);
        } else {
          stripDirtyTailBytes(sessionFile, expectedByteSize, tailAfterRetry.legitRawLines);
        }
      }
    });
  }

  const notifyUi = replacedCtx?.ui ?? ctx.ui;
  if (onExpectedChain === false) {
    const actualLeaf = replacedCtx?.sessionManager?.getLeafId() ?? null;
    notifyUi.notify(
      `Session rewritten on disk, but active leaf (${String(actualLeaf)}) did not land on expected target (${String(expectedLeafId)}). Run /resume to refresh.`,
      "warning",
    );
    return { cancelled: false };
  }

  notifyUi.notify(successMessage, "info");
  return { cancelled: false };
}

export async function commitRangeCompactionAndReload(
  ctx: ExtensionCommandContext,
  anchorEntryId: string,
  cursorEntryId: string,
  summaryResult: RangeCompactionSummary,
  label?: string,
  pruneAfter = false,
): Promise<boolean> {
  if (readLinkedBridgeActivity().hasNonIdleOnlineWorkers()) {
    ctx.ui.notify(
      "Active child agents detected: direct physical compaction is disabled; " +
        "record a pseudo-compact via /enhanced-compact instead.",
      "warning",
    );
    return false;
  }
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) {
    ctx.ui.notify(
      "Range compaction requires a persisted session file (unavailable with --no-session).",
      "error",
    );
    return false;
  }

  if (!existsSync(sessionFile)) {
    ctx.ui.notify(
      "Session file has not been persisted to disk yet (send at least one message first).",
      "warning",
    );
    return false;
  }

  if (pruneAfter) {
    await ctx.waitForIdle();
    if (!ctx.isIdle() || readLinkedBridgeActivity().hasNonIdleOnlineWorkers()) {
      ctx.ui.notify("Session must be idle before physically pruning after compaction.", "warning");
      return false;
    }
  }

  const activeLeafId = ctx.sessionManager.getLeafId();

  try {
    const loaderOutcome = await runSubprocessWithLoader(
      ctx,
      "Compacting session JSONL in isolated worker...",
      false,
      () =>
        withFileMutationQueue(sessionFile, () =>
          runCompactRangeInSubprocess(sessionFile, {
            anchorEntryId,
            cursorEntryId,
            summary: summaryResult,
            label,
            pruneAfter,
            allBranches: false,
            bakeFolds: false,
            dryRun: false,
            currentLeafId: activeLeafId,
          }),
        ),
    );

    if (loaderOutcome.status === "cancelled") {
      return false;
    }
    if (loaderOutcome.status === "error") {
      throw new Error(loaderOutcome.message);
    }

    const { graftOutcome, report } = loaderOutcome.result;
    const expectedByteSize = statSync(sessionFile).size;
    const expectedLeafId = report.persistedLeafId ?? graftOutcome.newLeafId;

    const pruneSummaryNote = report.pruneAfter
      ? `\nPruned session: ${report.originalEntryCount} -> ${report.finalEntryCount} entries ` +
        `(${formatBytes(report.originalBytes)} -> ${formatBytes(report.finalBytes)}).`
      : report.dedupedSnapshotCount > 0
        ? `\nDeduplicated ${report.dedupedSnapshotCount} overwrite snapshots (${formatBytes(report.originalBytes)} -> ${formatBytes(report.finalBytes)}).`
        : "";

    const compactedCount = graftOutcome.compactedEntryCount;
    const tailCount = graftOutcome.clonedTailCount;
    const tokensBefore = graftOutcome.estimatedTokensBefore;

    const { cancelled } = await reloadRewrittenSessionSafely({
      ctx,
      sessionFile,
      expectedByteSize,
      expectedLeafId,
      successMessage: `Compacted ${compactedCount} entries (~${tokensBefore.toLocaleString()} tokens) into summary node and preserved ${tailCount} later entries.${pruneSummaryNote}`,
      cancelledMessage:
        "Session reload was cancelled by another extension; run /resume to refresh the grafted branch.",
    });

    return !cancelled;
  } catch (error) {
    ctx.ui.notify(
      `Range compaction failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    return false;
  }
}

async function runNavigateTreeWithLoader(
  ctx: ExtensionCommandContext,
  targetEntryId: string,
  customInstructions: string | undefined,
): Promise<
  | { status: "ok"; cancelled: boolean; editorTextAfter?: string }
  | { status: "error"; message: string }
> {
  const modelLabel = ctx.model ? ` with ${ctx.model.id}` : "";
  const label = `Summarizing branch${modelLabel}...`;

  if (ctx.mode !== "tui") {
    try {
      const result = await ctx.navigateTree(targetEntryId, {
        summarize: true,
        customInstructions,
      });
      return { status: "ok", cancelled: result.cancelled };
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return ctx.ui.custom((tui, theme, _keybindings, done) => {
    const loader = new BorderedLoader(tui, theme, label, { cancellable: false });
    let finished = false;
    const finish = (
      outcome:
        | { status: "ok"; cancelled: boolean; editorTextAfter?: string }
        | { status: "error"; message: string },
    ) => {
      if (finished) return;
      finished = true;
      loader.dispose();
      done(outcome);
    };

    void ctx
      .navigateTree(targetEntryId, {
        summarize: true,
        customInstructions,
      })
      .then((result) => {
        const editorTextAfter = ctx.ui.getEditorText();
        finish({ status: "ok", cancelled: result.cancelled, editorTextAfter });
      })
      .catch((error) => {
        finish({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return loader;
  });
}

export default function enhancedTreeExtension(pi: ExtensionAPI): void {
  let autocompleteProviderMounted = false;
  const linkedBridge = readLinkedBridgeActivity();
  let pendingRecords: PseudoCompactRecord[] = [];
  let convergenceInFlight = false;
  let convergenceFailureCount = 0;
  let convergenceBlocked = false;
  let convergenceBackoffUntil = 0;
  let rootStreaming = false;
  let deferredByDraft = false;
  let deferredByHold = false;
  let lastSyncedHeldQueueCount = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let draftPollTimer: ReturnType<typeof setInterval> | undefined;
  let latestUiCtx: ExtensionContext | undefined;
  let pendingAboveEditorMounted = false;
  let unsubscribeBridgeActivity: (() => void) | undefined;
  let unsubscribeHoldQueueChanged: (() => void) | undefined;
  let lastPublishedAboveEditorLine: string | undefined;
  let sessionGeneration = 0;
  let isShutdown = false;

  const PENDING_ABOVE_EDITOR_KEY = "enhanced-tree-pending-prune";
  const MAX_CONVERGENCE_FAILURES = 3;

  function resetConvergenceFailureState(): void {
    convergenceFailureCount = 0;
    convergenceBlocked = false;
    convergenceBackoffUntil = 0;
  }

  function getPendingNotice(): PendingPseudoCompactNotice {
    const heldQueueCount = linkedBridge.getHoldQueueCount();
    const hasHeldQueue = linkedBridge.hasPendingHoldQueue();
    const effectiveHeldQueueCount = Math.max(heldQueueCount, hasHeldQueue ? 1 : 0);
    return {
      pendingCount: pendingRecords.length,
      deferredByDraft: pendingRecords.length > 0 && deferredByDraft,
      ...(effectiveHeldQueueCount > 0 ? { heldQueueCount: effectiveHeldQueueCount } : {}),
      ...(pendingRecords.length > 0 && deferredByDraft && deferredByHold
        ? { deferredByHold: true }
        : {}),
    };
  }

  function clearDebounceTimer(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  function readEditorDraft(ctx: ExtensionContext): string | undefined {
    const ui = ctx.ui as unknown as { getEditorText?: () => string };
    if (typeof ui?.getEditorText !== "function") return undefined;
    try {
      return ui.getEditorText();
    } catch {
      return undefined;
    }
  }

  function syncPendingNotice(ctx: ExtensionContext): void {
    if (isShutdown) return;
    latestUiCtx = ctx;
    if (!ctx.ui?.setWidget && !ctx.sessionManager) return;
    const notice = getPendingNotice();
    lastSyncedHeldQueueCount = notice.heldQueueCount ?? 0;
    linkedBridge.setPendingPseudoCompactNotice(notice);

    const setWidget = typeof ctx.ui?.setWidget === "function" ? ctx.ui.setWidget : undefined;
    const aboveEditorLine = formatPendingPseudoCompactAboveEditor(notice);
    const bridgeOwnsAboveEditor = linkedBridge.hasAboveEditorStatusWidget();
    const needsOwnWidget = Boolean(setWidget) && Boolean(aboveEditorLine) && !bridgeOwnsAboveEditor;
    const publishedLine = needsOwnWidget ? aboveEditorLine : undefined;
    if (publishedLine !== lastPublishedAboveEditorLine) {
      lastPublishedAboveEditorLine = publishedLine;
      if (needsOwnWidget) {
        pendingAboveEditorMounted = true;
        setWidget!(PENDING_ABOVE_EDITOR_KEY, [aboveEditorLine!], {
          placement: "aboveEditor",
        });
      } else if (pendingAboveEditorMounted) {
        pendingAboveEditorMounted = false;
        setWidget?.(PENDING_ABOVE_EDITOR_KEY, undefined);
      }
    }

    if (pendingRecords.length > 0 && !draftPollTimer) {
      draftPollTimer = setInterval(() => {
        linkedBridge.hasNonIdleOnlineWorkers();
        if (latestUiCtx) evaluateConvergence(latestUiCtx);
      }, 250);
      draftPollTimer.unref?.();
    } else if (pendingRecords.length === 0 && draftPollTimer) {
      clearInterval(draftPollTimer);
      draftPollTimer = undefined;
    }
  }

  function convergencePreconditionsMet(ctx: ExtensionContext): boolean {
    return (
      pendingRecords.length > 0 &&
      !linkedBridge.hasNonIdleOnlineWorkers() &&
      !rootStreaming &&
      ctx.isIdle() &&
      !hasUnsentDraft(readEditorDraft(ctx)) &&
      !linkedBridge.hasPendingHoldQueue()
    );
  }

  function evaluateConvergence(ctx: ExtensionContext): void {
    if (isShutdown) return;
    latestUiCtx = ctx;
    if (pendingRecords.length === 0 || convergenceInFlight) {
      clearDebounceTimer();
      if (deferredByDraft || deferredByHold) {
        deferredByDraft = false;
        deferredByHold = false;
        syncPendingNotice(ctx);
      }
      return;
    }

    // P1-1: reconcile aboveEditor ownership on every evaluation, before any
    // debounce / blocked / backoff early return. Bridge takeover (false -> true)
    // must unmount our fallback immediately, and bridge host.dispose()
    // (true -> false) must restore it without waiting for an activity change.
    const expectedAboveEditorMounted =
      typeof ctx.ui?.setWidget === "function" &&
      !linkedBridge.hasAboveEditorStatusWidget() &&
      Boolean(formatPendingPseudoCompactAboveEditor(getPendingNotice()));
    if (pendingAboveEditorMounted !== expectedAboveEditorMounted) {
      syncPendingNotice(ctx);
    }

    if (convergenceBlocked) {
      clearDebounceTimer();
      return;
    }
    if (Date.now() < convergenceBackoffUntil) {
      if (!debounceTimer) {
        debounceTimer = setTimeout(() => {
          debounceTimer = undefined;
          if (latestUiCtx) evaluateConvergence(latestUiCtx);
        }, convergenceBackoffUntil - Date.now());
        debounceTimer.unref?.();
      }
      return;
    }

    const workersBusy = linkedBridge.hasNonIdleOnlineWorkers();
    const mainStreaming = rootStreaming || !ctx.isIdle();
    const hasHeldQueue = linkedBridge.hasPendingHoldQueue();
    const draftBlocked = hasUnsentDraft(readEditorDraft(ctx)) || hasHeldQueue;
    const nextDeferredByDraft = !workersBusy && !mainStreaming && draftBlocked;
    const nextDeferredByHold = !workersBusy && !mainStreaming && hasHeldQueue;
    const nextHeldQueueCount = getPendingNotice().heldQueueCount ?? 0;

    if (workersBusy || mainStreaming || draftBlocked) {
      clearDebounceTimer();
      if (workersBusy || mainStreaming) resetConvergenceFailureState();
      if (
        nextDeferredByDraft !== deferredByDraft ||
        nextDeferredByHold !== deferredByHold ||
        nextHeldQueueCount !== lastSyncedHeldQueueCount ||
        pendingAboveEditorMounted
      ) {
        deferredByDraft = nextDeferredByDraft;
        deferredByHold = nextDeferredByHold;
        syncPendingNotice(ctx);
      } else {
        deferredByDraft = nextDeferredByDraft;
        deferredByHold = nextDeferredByHold;
      }
      return;
    }

    if (deferredByDraft || deferredByHold) {
      deferredByDraft = false;
      deferredByHold = false;
      syncPendingNotice(ctx);
    } else if (nextHeldQueueCount !== lastSyncedHeldQueueCount) {
      syncPendingNotice(ctx);
    }
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (latestUiCtx) {
        if (convergencePreconditionsMet(latestUiCtx)) {
          void runAutoConvergence(latestUiCtx as ExtensionCommandContext);
        } else {
          evaluateConvergence(latestUiCtx);
        }
      }
    }, PSEUDO_COMPACT_DEBOUNCE_MS);
    debounceTimer.unref?.();
  }

  function registerPendingPseudoCompact(
    ctx: ExtensionContext,
    record: PseudoCompactRecord,
  ): void {
    appendPseudoCompactMarker(pi, record);
    pendingRecords = extractPseudoCompactRecords(ctx.sessionManager.getBranch());
    deferredByDraft = false;
    deferredByHold = false;
    resetConvergenceFailureState();
    syncPendingNotice(ctx);
    ctx.ui.notify(
      `Pseudo-compact recorded (Pending prune: ${pendingRecords.length}). ` +
        `Context was not replaced; automatic physical compact+prune & reload will run once ` +
        `all online workers and the main session are complete idle.`,
      "info",
    );
    evaluateConvergence(ctx);
  }

  function convergenceStillSafe(ctx: ExtensionContext): boolean {
    return (
      !hasUnsentDraft(readEditorDraft(ctx)) &&
      !linkedBridge.hasPendingHoldQueue() &&
      !linkedBridge.hasNonIdleOnlineWorkers() &&
      !rootStreaming &&
      ctx.isIdle()
    );
  }

  async function runAutoConvergence(ctx: ExtensionCommandContext): Promise<void> {
    if (convergenceInFlight || isShutdown) return;
    convergenceInFlight = true;
    const runGeneration = sessionGeneration;
    const isStaleRun = () => isShutdown || runGeneration !== sessionGeneration;
    clearDebounceTimer();
    deferredByDraft = false;
    deferredByHold = false;
    syncPendingNotice(ctx);

    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile || !existsSync(sessionFile)) {
      convergenceInFlight = false;
      if (!isStaleRun()) evaluateConvergence(ctx);
      return;
    }

    // P1-A staging transaction: all N compact rounds + final prune run on a same-directory
    // staging copy; the live session file is untouched until the single atomic commit.
    let baseFingerprint: { size: number; mtimeMs: number } | undefined;
    const stagingFile = join(
      dirname(sessionFile),
      `${basename(sessionFile)}.m1034-staging-${process.pid}-${Date.now()}-${randomUUID().slice(0, 6)}.tmp`,
    );
    let committed = false;
    const canContinue = (): boolean =>
      !isStaleRun() &&
      convergenceStillSafe(ctx) &&
      baseFingerprint !== undefined &&
      isSessionFileUnchanged(sessionFile, baseFingerprint);

    try {
      baseFingerprint = readSessionFileFingerprint(sessionFile);
      if (isStaleRun() || !convergencePreconditionsMet(ctx)) {
        return;
      }
      await ctx.waitForIdle();
      if (isStaleRun() || !convergencePreconditionsMet(ctx)) {
        return;
      }

      const records = extractPseudoCompactRecords(ctx.sessionManager.getBranch());
      if (records.length === 0) {
        pendingRecords = [];
        syncPendingNotice(ctx);
        return;
      }

      copyFileSync(sessionFile, stagingFile);

      let idMap = new Map<string, string>();
      const remap = (id: string): string => idMap.get(id) ?? id;
      let currentLeafId: string | null =
        ctx.sessionManager.getLeafId() ?? readLastSessionEntryId(stagingFile) ?? null;
      let settledCount = 0;

      for (const record of records) {
        if (!canContinue()) {
          return;
        }
        const startId = remap(record.startId);
        const endId = remap(record.endId);
        const outcome = await runSubprocessWithLoader(
          ctx,
          `Settling pseudo-compact (${settledCount + 1}/${records.length})...`,
          false,
          () =>
            withFileMutationQueue(stagingFile, () =>
              runCompactRangeInSubprocess(stagingFile, {
                anchorEntryId: startId,
                cursorEntryId: endId,
                summary: record.summaryResult,
                label: record.label,
                pruneAfter: false,
                allBranches: false,
                bakeFolds: false,
                dryRun: false,
                currentLeafId,
              }),
            ),
        );
        if (isStaleRun()) return;
        if (outcome.status === "cancelled") return;
        if (outcome.status === "error") throw new Error(outcome.message);
        const { graftOutcome } = outcome.result;
        if (!graftOutcome?.summaryEntryId || !graftOutcome?.newLeafId) {
          throw new Error(
            `Pseudo-compact interval ${startId}..${endId} produced no valid graft result`,
          );
        }

        const nextMap = graftOutcome.idMap;
        const composed = new Map<string, string>();
        for (const [oldId] of idMap) {
          composed.set(oldId, nextMap.get(idMap.get(oldId)!) ?? idMap.get(oldId)!);
        }
        for (const [oldId, newId] of nextMap) {
          composed.set(oldId, newId);
        }
        idMap = composed;
        currentLeafId = graftOutcome.newLeafId ?? readLastSessionEntryId(stagingFile) ?? currentLeafId;
        settledCount++;
      }

      // Final physical prune on the staging copy: drop all side branches, keep latest
      // delegation-state, and remove converged pseudo-compact marker entries.
      if (!canContinue()) return;
      const finalLeafId = readLastSessionEntryId(stagingFile) ?? currentLeafId;
      const pruneReport = await runSubprocessWithLoader(
        ctx,
        "Settling pseudo-compact: physically pruning session JSONL...",
        false,
        () =>
          withFileMutationQueue(stagingFile, () =>
            runPruneInSubprocess(stagingFile, {
              allBranches: true,
              // When PI_CONTEXT_PHASE_CONTROL=1, idle auto convergence physically bakes
              // self-context-fold (including phase-replacement:*) cards; otherwise false.
              bakeFolds: isContextPhaseControlEnabled(),
              dryRun: false,
              currentLeafId: finalLeafId,
              overwriteCustomTypes: DEFAULT_OVERWRITE_CUSTOM_TYPES,
              // Keep enhanced-tree-compaction-idmap entries: branch-memory and other
              // consumers rely on the persisted oldId -> newId map after physical prune.
              removeCustomTypes: [PSEUDO_COMPACT_CUSTOM_TYPE],
            }),
          ),
      );
      if (isStaleRun()) return;
      if (pruneReport.status === "cancelled") return;
      if (pruneReport.status === "error") throw new Error(pruneReport.message);

      const expectedByteSize = statSync(stagingFile).size;
      const persistedLeafId = pruneReport.result.persistedLeafId ?? finalLeafId;
      const { originalBytes, prunedBytes } = pruneReport.result;
      const settledRecordsLength = records.length;

      // Atomic commit: single final safety check + original-file unchanged check inside
      // the live file's mutation queue, rolling backup, then atomic rename.
      await withFileMutationQueue(sessionFile, async () => {
        if (!canContinue()) return;
        const sessionId = readSessionHeaderId(sessionFile);
        if (sessionId) {
          const backupPath = getRollingBackupPath(sessionId);
          await mkdir(dirname(backupPath), { recursive: true });
          if (isStaleRun() || !convergenceStillSafe(ctx)) return;
          copyFileSync(sessionFile, backupPath);
        }
        if (isStaleRun() || !convergenceStillSafe(ctx)) return;
        await rename(stagingFile, sessionFile);
        committed = true;
      });
      if (!committed || isStaleRun()) return;

      // Once commit succeeded, never early-return: clear pending state and reload unconditionally.
      pendingRecords = [];
      deferredByDraft = false;
      deferredByHold = false;
      resetConvergenceFailureState();
      syncPendingNotice(ctx);

      await reloadRewrittenSessionSafely({
        ctx,
        sessionFile,
        expectedByteSize,
        expectedLeafId: persistedLeafId,
        successMessage:
          `Pseudo-compact settled: ${settledRecordsLength} interval(s) physically compacted+pruned ` +
          `(${formatBytes(originalBytes)} -> ${formatBytes(prunedBytes)}); ` +
          `Pending prune: 0.`,
        cancelledMessage:
          "Pseudo-compact settled on disk, but hot reload was cancelled; run /resume to refresh.",
      });
    } catch (error) {
      if (isStaleRun()) return;
      convergenceFailureCount++;
      const reason = error instanceof Error ? error.message : String(error);
      if (convergenceFailureCount >= MAX_CONVERGENCE_FAILURES) {
        convergenceBlocked = true;
        ctx.ui.notify(
          `Pseudo-compact auto-settlement paused after ${convergenceFailureCount} failures (${reason}). ` +
            `Pending markers are preserved; will retry on the next activity change or manual /enhanced-compact. ` +
            `Pending prune: ${pendingRecords.length}.`,
          "error",
        );
      } else {
        convergenceBackoffUntil = Date.now() + PSEUDO_COMPACT_DEBOUNCE_MS * 2 ** convergenceFailureCount;
        ctx.ui.notify(
          `Pseudo-compact auto-settlement failed (${convergenceFailureCount}/${MAX_CONVERGENCE_FAILURES}, ${reason}); ` +
            `pending markers preserved, retrying after backoff.`,
          "warning",
        );
      }
      pendingRecords = ctx.sessionManager?.getBranch
        ? extractPseudoCompactRecords(ctx.sessionManager.getBranch())
        : pendingRecords;
      syncPendingNotice(ctx);
    } finally {
      convergenceInFlight = false;
      try {
        if (!committed && existsSync(stagingFile)) unlinkSync(stagingFile);
      } catch {
        // Best-effort staging cleanup.
      }
      if (!isStaleRun()) evaluateConvergence(ctx);
    }
  }

  if (typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      const generation = ++sessionGeneration;
      isShutdown = false;
      latestUiCtx = ctx;
      pendingRecords = ctx.sessionManager?.getBranch
        ? extractPseudoCompactRecords(ctx.sessionManager.getBranch())
        : [];
      deferredByDraft = false;
      deferredByHold = false;
      rootStreaming = false;
      pendingAboveEditorMounted = false;
      lastPublishedAboveEditorLine = undefined;
      lastSyncedHeldQueueCount = 0;
      resetConvergenceFailureState();
      unsubscribeBridgeActivity?.();
      unsubscribeBridgeActivity = linkedBridge.subscribeOnlineActivityChanged(() => {
        if (isShutdown || generation !== sessionGeneration) return;
        resetConvergenceFailureState();
        if (latestUiCtx) evaluateConvergence(latestUiCtx);
      });
      unsubscribeHoldQueueChanged?.();
      unsubscribeHoldQueueChanged = linkedBridge.subscribeHoldQueueChanged(() => {
        if (isShutdown || generation !== sessionGeneration) return;
        if (latestUiCtx) evaluateConvergence(latestUiCtx);
      });
      if (
        ctx.hasUI &&
        !autocompleteProviderMounted &&
        typeof ctx.ui?.addAutocompleteProvider === "function"
      ) {
        autocompleteProviderMounted = true;
        ctx.ui.addAutocompleteProvider((current) =>
          createEnhancedTreeAutocompleteWrapper(current),
        );
      }
      syncPendingNotice(ctx);
      evaluateConvergence(ctx);
    });
    pi.on("session_tree", (_event, ctx) => {
      if (isShutdown) return;
      latestUiCtx = ctx;
      pendingRecords = ctx.sessionManager?.getBranch
        ? extractPseudoCompactRecords(ctx.sessionManager.getBranch())
        : [];
      deferredByDraft = false;
      deferredByHold = false;
      resetConvergenceFailureState();
      syncPendingNotice(ctx);
      evaluateConvergence(ctx);
    });
    pi.on("agent_start", () => {
      if (isShutdown) return;
      rootStreaming = true;
      clearDebounceTimer();
      resetConvergenceFailureState();
      if (latestUiCtx) evaluateConvergence(latestUiCtx);
    });
    pi.on("agent_end", () => {
      if (isShutdown) return;
      rootStreaming = false;
      resetConvergenceFailureState();
      if (latestUiCtx) evaluateConvergence(latestUiCtx);
    });
    pi.on("session_shutdown", () => {
      isShutdown = true;
      sessionGeneration++;
      linkedBridge.setPendingPseudoCompactNotice({ pendingCount: 0, deferredByDraft: false });
      clearDebounceTimer();
      if (draftPollTimer) {
        clearInterval(draftPollTimer);
        draftPollTimer = undefined;
      }
      unsubscribeBridgeActivity?.();
      unsubscribeBridgeActivity = undefined;
      unsubscribeHoldQueueChanged?.();
      unsubscribeHoldQueueChanged = undefined;
      if (pendingAboveEditorMounted && latestUiCtx?.ui?.setWidget) {
        latestUiCtx.ui.setWidget(PENDING_ABOVE_EDITOR_KEY, undefined);
        pendingAboveEditorMounted = false;
      }
      lastPublishedAboveEditorLine = undefined;
      latestUiCtx = undefined;
      pendingRecords = [];
      rootStreaming = false;
      deferredByDraft = false;
      deferredByHold = false;
      lastSyncedHeldQueueCount = 0;
      resetConvergenceFailureState();
    });
  }

  async function handleNavigateAction(
    ctx: ExtensionCommandContext,
    targetEntryId: string,
  ): Promise<"done" | "reopen"> {
    const currentLeafId = ctx.sessionManager.getLeafId();
    const entry = ctx.sessionManager.getEntry(targetEntryId);

    if (targetEntryId === currentLeafId && !isUserOrCustomEntry(entry)) {
      ctx.ui.notify("Already at this point", "info");
      return "done";
    }

    const settings = pi.getSettings() as {
      branchSummary?: { skipPrompt?: boolean };
    };
    const skipPrompt = settings.branchSummary?.skipPrompt === true;

    let wantsSummary = false;
    let customInstructions: string | undefined;

    if (!skipPrompt && ctx.hasUI) {
      while (true) {
        const choice = await ctx.ui.select("Summarize branch being left?", [
          "No summary",
          "Summarize",
          "Summarize with custom prompt",
        ]);
        if (choice === undefined) {
          return "reopen";
        }
        wantsSummary = choice !== "No summary";
        if (choice === "Summarize with custom prompt") {
          const edited = await ctx.ui.editor("Custom summarization instructions:", "");
          if (edited === undefined) continue;
          customInstructions = edited.trim() || undefined;
        }
        break;
      }
    }

    if (wantsSummary) {
      const editorTextBefore = ctx.ui.getEditorText();
      const outcome = await runNavigateTreeWithLoader(ctx, targetEntryId, customInstructions);
      if (outcome.status === "error") {
        ctx.ui.notify(`Tree navigation failed: ${outcome.message}`, "error");
        return "done";
      }
      if (outcome.cancelled) {
        ctx.ui.notify("Tree navigation cancelled", "info");
        return "done";
      }
      if (outcome.editorTextAfter && outcome.editorTextAfter !== editorTextBefore) {
        ctx.ui.setEditorText(outcome.editorTextAfter);
      }
      return "done";
    }

    try {
      const result = await ctx.navigateTree(targetEntryId, {
        summarize: false,
      });
      if (result.cancelled) {
        ctx.ui.notify("Tree navigation cancelled", "info");
      }
    } catch (error) {
      ctx.ui.notify(
        `Tree navigation failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }

    return "done";
  }

  async function handleCompactRangeAction(
    ctx: ExtensionCommandContext,
    anchorEntryId: string,
    cursorEntryId: string,
    directCustomInstructions?: string,
    skipConfirmMenu = false,
    pruneAfter = false,
    alreadyWarnedActive = false,
  ): Promise<"done" | "reopen"> {
    if (!ctx.sessionManager.getSessionFile()) {
      ctx.ui.notify(
        "Range compaction requires a persisted session file (not started with --no-session).",
        "error",
      );
      return "done";
    }

    if (!ctx.model) {
      ctx.ui.notify("No model selected for range summarization.", "error");
      return "done";
    }

    const activeWorkers = linkedBridge.hasNonIdleOnlineWorkers();
    if (activeWorkers && !alreadyWarnedActive) {
      ctx.ui.notify(
        "Active child agents detected: direct physical prune is disabled. This compaction will be " +
          "recorded as a pseudo-compact (no immediate context replacement, no Delegation Mode reload); " +
          "automatic physical compact+prune will run once all online workers and the main session " +
          "are complete idle.",
        "warning",
      );
    }

    const selectionCheck = validatePseudoCompactSelection(
      pendingRecords,
      ctx.sessionManager.getBranch(),
      anchorEntryId,
      cursorEntryId,
    );
    if (!selectionCheck.valid) {
      ctx.ui.notify(`Pseudo-compact bypass rule: ${selectionCheck.reason}`, "warning");
      return "reopen";
    }

    const range = resolveSnappedRange(ctx.sessionManager.getBranch(), anchorEntryId, cursorEntryId);
    if (!range.valid) {
      ctx.ui.notify(`Invalid range: ${range.reason}`, "warning");
      return "reopen";
    }

    // Tool-call/toolResult boundary snapping can widen the range into an existing
    // pseudo-compact interval; re-validate the snapped endpoints.
    const snappedSelectionCheck = validatePseudoCompactSelection(
      pendingRecords,
      ctx.sessionManager.getBranch(),
      range.startEntryId,
      range.endEntryId,
    );
    if (!snappedSelectionCheck.valid) {
      ctx.ui.notify(`Pseudo-compact bypass rule: ${snappedSelectionCheck.reason}`, "warning");
      return "reopen";
    }

    let customInstructions = directCustomInstructions;
    let label: string | undefined;

    if (!skipConfirmMenu && ctx.hasUI) {
      const snapNote = range.clampedToCompactionBoundary
        ? " [clamped to compaction boundary]"
        : range.snapped
          ? " [turn-aligned]"
          : "";
      const title =
        `Compact selected range: ${range.rangeEntries.length} entries ` +
        `(~${range.estimatedTokens.toLocaleString()} tokens)${snapNote}, ` +
        `keep ${range.headEntries.length} earlier & ${range.tailEntries.length} recent?` +
        (range.notice ? ` ${range.notice}` : "");

      while (true) {
        const choice = await ctx.ui.select(title, [
          "Compact range",
          "Compact range with custom prompt",
          "Compact range & add bookmark label",
          "Back to tree",
        ]);

        if (choice === undefined || choice === "Back to tree") {
          return "reopen";
        }

        if (choice === "Compact range with custom prompt") {
          const edited = await ctx.ui.editor(
            "Custom instructions for range summary (e.g. facts/interfaces to preserve):",
            customInstructions ?? "",
          );
          if (edited === undefined) continue;
          customInstructions = edited.trim() || undefined;
        } else if (choice === "Compact range & add bookmark label") {
          const enteredLabel = await ctx.ui.input("Bookmark label for compacted node:", "range-summary");
          if (enteredLabel === undefined) continue;
          label = enteredLabel.trim() || undefined;
        }
        break;
      }
    }

    const summaryOutcome = await runSummarizationWithLoader(ctx, range, customInstructions);
    if (summaryOutcome.status === "cancelled") {
      ctx.ui.notify("Range compaction cancelled", "info");
      return "reopen";
    }
    if (summaryOutcome.status === "error") {
      ctx.ui.notify(summaryOutcome.message, "error");
      return "reopen";
    }

    // Active state may change while the summary is being generated; re-check before committing.
    const activeAfterSummary = linkedBridge.hasNonIdleOnlineWorkers();
    if (activeWorkers || activeAfterSummary) {
      if (activeAfterSummary && !activeWorkers) {
        ctx.ui.notify(
          "Active child agents appeared during summarization: downgraded to pseudo-compact " +
            "(no immediate context replacement or reload).",
          "warning",
        );
      }
      registerPendingPseudoCompact(ctx, {
        startId: range.startEntryId,
        endId: range.endEntryId,
        summaryResult: summaryOutcome.result,
        ...(label ? { label } : {}),
        createdAt: new Date().toISOString(),
        estimatedTokensBefore: range.estimatedTokens,
        compactedEntryCount: range.rangeEntries.length,
      });
      return "done";
    }

    await commitRangeCompactionAndReload(
      ctx,
      anchorEntryId,
      cursorEntryId,
      summaryOutcome.result,
      label,
      pruneAfter,
    );
    return "done";
  }

  async function handlePruneAction(
    ctx: ExtensionCommandContext,
    options: {
      allBranches: boolean;
      bakeFolds: boolean;
      dryRun: boolean;
      interactiveMenu: boolean;
    },
  ): Promise<"done" | "reopen"> {
    if (linkedBridge.hasNonIdleOnlineWorkers()) {
      ctx.ui.notify(
        "Active child agents detected: direct physical prune is disabled. " +
          "Use /enhanced-compact to record a pseudo-compact (automatic physical compact+prune " +
          "when all online workers reach complete idle) or wait until all online workers are complete idle.",
        "warning",
      );
      return "done";
    }

    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      ctx.ui.notify(
        "Session pruning requires a persisted session file (unavailable with --no-session).",
        "error",
      );
      return "done";
    }
    if (!existsSync(sessionFile)) {
      ctx.ui.notify(
        "Session file has not been persisted to disk yet (send at least one message before pruning).",
        "warning",
      );
      return "done";
    }

    const currentLeafId = ctx.sessionManager.getLeafId();
    let { allBranches, bakeFolds } = options;

    if (options.dryRun) {
      const outcome = await runSubprocessWithLoader(
        ctx,
        "Analyzing session prune estimate in isolated worker...",
        true,
        (signal) =>
          runPruneInSubprocess(sessionFile, {
            allBranches,
            bakeFolds,
            dryRun: true,
            currentLeafId,
            signal,
          }),
      );
      if (outcome.status === "cancelled") {
        ctx.ui.notify("Prune dry-run cancelled", "info");
      } else if (outcome.status === "error") {
        ctx.ui.notify(`Prune dry-run failed: ${outcome.message}`, "error");
      } else {
        ctx.ui.notify(formatPruneReport(outcome.result), "info");
      }
      return "done";
    }

    if (options.interactiveMenu && ctx.hasUI) {
      try {
        const previewOutcome = await runSubprocessWithLoader(
          ctx,
          "Scanning session skeleton in isolated worker...",
          true,
          (signal) =>
            runPreviewPruneModesInSubprocess(sessionFile, { currentLeafId, signal }),
        );
        if (previewOutcome.status === "cancelled") {
          return "reopen";
        }
        if (previewOutcome.status === "error") {
          ctx.ui.notify(`Failed to preview prune: ${previewOutcome.message}`, "error");
          return "reopen";
        }

        const {
          keepBookmarks: keepBookmarksPreview,
          allBranches: allBranchesPreview,
          bakeFolds: bakePreview,
          allBranchesAndBakeFolds: allBakePreview,
        } = previewOutcome.result;

        const optDefault = `Prune side branches & dedup snapshots (keep bookmarks) -> ${keepBookmarksPreview.prunedEntryCount} entries (${formatBytes(keepBookmarksPreview.prunedBytes)})`;
        const optAll = `Prune ALL side branches (active branch only) -> ${allBranchesPreview.prunedEntryCount} entries (${formatBytes(allBranchesPreview.prunedBytes)})`;
        const optBake = `Prune + bake self-compaction folds (keep bookmarks) -> ${bakePreview.prunedEntryCount} entries (${formatBytes(bakePreview.prunedBytes)})`;
        const optAllBake = `Prune ALL + bake self-compaction folds -> ${allBakePreview.prunedEntryCount} entries (${formatBytes(allBakePreview.prunedBytes)})`;

        const modeChoice = await ctx.ui.select(
          `Physical prune (${keepBookmarksPreview.originalEntryCount} entries, ${formatBytes(keepBookmarksPreview.originalBytes)}) — choose mode:`,
          [optDefault, optAll, optBake, optAllBake, "Back to tree"],
        );

        if (!modeChoice || modeChoice === "Back to tree") {
          return "reopen";
        }

        let selectedPreview = keepBookmarksPreview;
        if (modeChoice === optAll) {
          allBranches = true;
          bakeFolds = false;
          selectedPreview = allBranchesPreview;
        } else if (modeChoice === optBake) {
          allBranches = false;
          bakeFolds = true;
          selectedPreview = bakePreview;
        } else if (modeChoice === optAllBake) {
          allBranches = true;
          bakeFolds = true;
          selectedPreview = allBakePreview;
        } else {
          allBranches = false;
          bakeFolds = false;
        }

        const confirmChoice = await ctx.ui.select(
          `Confirm physical prune? ${selectedPreview.originalEntryCount} -> ${selectedPreview.prunedEntryCount} entries ` +
            `(${formatBytes(selectedPreview.originalBytes)} -> ${formatBytes(selectedPreview.prunedBytes)}, ` +
            `branches -${selectedPreview.removedSideBranchCount}, snapshots -${selectedPreview.dedupedSnapshotCount}, folds baked ${selectedPreview.bakedFoldCount}). ` +
            `A rolling backup will be written to temp dir.`,
          ["Confirm physical prune", "Back to tree"],
        );

        if (confirmChoice !== "Confirm physical prune") {
          return "reopen";
        }
      } catch (error) {
        ctx.ui.notify(
          `Failed to preview prune: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
        return "reopen";
      }
    }

    await ctx.waitForIdle();
    if (!ctx.isIdle() || readLinkedBridgeActivity().hasNonIdleOnlineWorkers()) {
      ctx.ui.notify("Session must be idle before physically pruning the session file.", "warning");
      return "reopen";
    }

    const pruneOutcome = await runSubprocessWithLoader(
      ctx,
      "Pruning session JSONL in isolated worker...",
      false,
      () =>
        withFileMutationQueue(sessionFile, () =>
          runPruneInSubprocess(sessionFile, {
            allBranches,
            bakeFolds,
            dryRun: false,
            currentLeafId: ctx.sessionManager.getLeafId(),
          }),
        ),
    );

    if (pruneOutcome.status === "cancelled") {
      return "reopen";
    }
    if (pruneOutcome.status === "error") {
      ctx.ui.notify(`Physical prune failed: ${pruneOutcome.message}`, "error");
      return "reopen";
    }

    const report = pruneOutcome.result;
    const expectedByteSize = statSync(sessionFile).size;
    const expectedLeafId = report.persistedLeafId;
    try {
      await reloadRewrittenSessionSafely({
        ctx,
        sessionFile,
        expectedByteSize,
        expectedLeafId,
        successMessage: formatPruneReport(report),
        cancelledMessage:
          "Session pruned on disk, but hot reload was cancelled; run /resume to refresh.",
      });
    } catch (error) {
      ctx.ui.notify(
        `Physical prune reload failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return "reopen";
    }

    return "done";
  }

  async function handleDeleteSubtreeAction(
    ctx: ExtensionCommandContext,
    targetEntryId: string,
    options: { dryRun: boolean; skipConfirmMenu: boolean },
  ): Promise<"done" | "reopen"> {
    if (linkedBridge.hasNonIdleOnlineWorkers()) {
      ctx.ui.notify(
        "Active child agents detected: deleting a subtree is disabled while online workers are not idle. " +
          "Wait until all online workers reach complete idle and retry.",
        "warning",
      );
      return "done";
    }

    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      ctx.ui.notify(
        "Deleting a subtree requires a persisted session file (unavailable with --no-session).",
        "error",
      );
      return "done";
    }
    if (!existsSync(sessionFile)) {
      ctx.ui.notify(
        "Session file has not been persisted to disk yet (send at least one message before deleting a subtree).",
        "warning",
      );
      return "done";
    }

    const currentLeafId = ctx.sessionManager.getLeafId();
    const needsPreview = options.dryRun || (!options.skipConfirmMenu && ctx.hasUI);

    if (needsPreview) {
      const previewOutcome = await runSubprocessWithLoader<DeleteSubtreeSubprocessResult>(
        ctx,
        "Analyzing subtree deletion in isolated worker...",
        true,
        (signal) =>
          runDeleteSubtreeInSubprocess(sessionFile, targetEntryId, {
            currentLeafId,
            dryRun: true,
            signal,
          }),
      );
      if (previewOutcome.status === "cancelled") {
        return options.dryRun ? "done" : "reopen";
      }
      if (previewOutcome.status === "error") {
        ctx.ui.notify(`Delete subtree preview failed: ${previewOutcome.message}`, "error");
        return options.dryRun ? "done" : "reopen";
      }

      const preview = previewOutcome.result;
      if (!preview.valid) {
        ctx.ui.notify(`Cannot delete subtree: ${preview.reason}`, "warning");
        return options.dryRun ? "done" : "reopen";
      }

      if (options.dryRun) {
        ctx.ui.notify(formatDeleteSubtreeReport(preview.report), "info");
        return "done";
      }

      const p = preview.plan;
      const snapNote = p.snappedToToolCall
        ? ` [tool-span snapped to ${p.effectiveRootId}]`
        : "";
      const leafNote = p.includesCurrentLeaf
        ? ` Active leaf will roll back to ${p.nextLeafId} (${p.nextLeafSummary ?? "root"}).`
        : p.nextLeafId !== p.previousLeafId
          ? ` Active leaf will adjust from removed orphan entry to ${p.nextLeafId} (${p.nextLeafSummary ?? "root"}).`
          : " Current active leaf unchanged.";
      const orphanExtra =
        p.removedOrphanContextEditCount > 0
          ? `, orphan context edits=${p.removedOrphanContextEditCount}`
          : "";
      const title =
        `Delete subtree at ${p.effectiveRootId}${snapNote} (${p.targetSummary})? ` +
        `Removes ${p.totalRemovedEntries} entries (subtree=${p.deletedSubtreeEntryCount}, orphan labels=${p.removedOrphanLabelCount}${orphanExtra}).` +
        leafNote;

      const confirmChoice = await ctx.ui.select(title, [
        "Confirm delete subtree",
        "Back to tree",
      ]);
      if (confirmChoice !== "Confirm delete subtree") {
        return "reopen";
      }
    }

    await ctx.waitForIdle();
    if (!ctx.isIdle()) {
      ctx.ui.notify("Session must be idle before physically deleting a subtree.", "warning");
      return "reopen";
    }

    const deleteOutcome = await runSubprocessWithLoader<DeleteSubtreeSubprocessResult>(
      ctx,
      "Deleting subtree in isolated worker...",
      false,
      () =>
        withFileMutationQueue(sessionFile, () =>
          runDeleteSubtreeInSubprocess(sessionFile, targetEntryId, {
            currentLeafId: ctx.sessionManager.getLeafId(),
            dryRun: false,
          }),
        ),
    );
    if (deleteOutcome.status === "cancelled") {
      return "reopen";
    }
    if (deleteOutcome.status === "error") {
      ctx.ui.notify(`Delete subtree failed: ${deleteOutcome.message}`, "error");
      return "reopen";
    }

    const result = deleteOutcome.result;
    if (!result.valid) {
      ctx.ui.notify(`Cannot delete subtree: ${result.reason}`, "warning");
      return "reopen";
    }

    const report = result.report;
    const expectedByteSize = statSync(sessionFile).size;
    const expectedLeafId = report.persistedLeafId;
    try {
      await reloadRewrittenSessionSafely({
        ctx,
        sessionFile,
        expectedByteSize,
        expectedLeafId,
        successMessage: formatDeleteSubtreeReport(report),
        cancelledMessage:
          "Subtree deleted on disk, but hot reload was cancelled; run /resume to refresh.",
      });
    } catch (error) {
      ctx.ui.notify(
        `Delete subtree reload failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return "reopen";
    }

    return "done";
  }

  async function openEnhancedTreeInteractive(
    ctx: ExtensionCommandContext,
    initialSelectedId?: string,
    filterOverride?: FilterMode,
  ): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify(
        "Interactive /enhanced-tree UI requires TUI mode. Use `/enhanced-tree compact <startId> <endId>` in non-TUI modes.",
        "warning",
      );
      return;
    }

    await ctx.waitForIdle();

    let selectedCursorId = initialSelectedId;
    const settings = pi.getSettings() as { treeFilterMode?: FilterMode };
    const initialFilter: FilterMode = filterOverride ?? settings.treeFilterMode ?? "default";

    while (true) {
      const tree = ctx.sessionManager.getTree();
      if (tree.length === 0) {
        ctx.ui.notify("No entries in session", "info");
        return;
      }

      const currentLeafId = ctx.sessionManager.getLeafId();
      const activeBranchEntries = ctx.sessionManager.getBranch();

      const action = await ctx.ui.custom<EnhancedTreeAction>((tui, theme, keybindings, done) => {
        const selector = new EnhancedTreeSelectorComponent(
          tree,
          currentLeafId,
          activeBranchEntries,
          tui.terminal.rows,
          theme,
          keybindings,
          (chosenAction) => done(chosenAction),
          (entryId, nextLabel) => {
            pi.setLabel(entryId, nextLabel);
            tui.requestRender();
          },
          selectedCursorId,
          initialFilter,
          computePseudoCompactMarkers(pendingRecords, activeBranchEntries),
          ctx.model?.contextWindow,
        );

        selector.onCopy = async (text) => {
          if (!text) {
            ctx.ui.notify("Selected entry has no text to copy", "warning");
            return;
          }
          try {
            await copyToClipboard(text);
            ctx.ui.notify("Copied selected message to clipboard", "info");
          } catch (error) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          }
        };

        return selector;
      });

      if (!action || action.type === "cancel") {
        return;
      }

      if (action.type === "navigate") {
        selectedCursorId = action.targetEntryId;
        const next = await handleNavigateAction(ctx, action.targetEntryId);
        if (next === "done") return;
        continue;
      }

      if (action.type === "compact-range") {
        selectedCursorId = action.cursorEntryId;
        const next = await handleCompactRangeAction(ctx, action.anchorEntryId, action.cursorEntryId);
        if (next === "done") return;
        continue;
      }

      if (action.type === "prune-session") {
        const next = await handlePruneAction(ctx, {
          allBranches: false,
          bakeFolds: false,
          dryRun: false,
          interactiveMenu: true,
        });
        if (next === "done") return;
        continue;
      }

      if (action.type === "delete-subtree") {
        selectedCursorId = action.targetEntryId;
        const next = await handleDeleteSubtreeAction(ctx, action.targetEntryId, {
          dryRun: false,
          skipConfirmMenu: false,
        });
        if (next === "done") return;
      }
    }
  }

  pi.registerCommand("enhanced-tree", {
    description:
      "Navigate, compact, prune, or delete subtrees in the session tree (compact | prune | delete-subtree | filters | help)",
    getArgumentCompletions: (prefix: string) => getEnhancedTreeArgumentCompletions(prefix),
    handler: async (args, ctx) => {
      const parsed = parseCommandArgs(args);

      if (parsed.mode === "error") {
        ctx.ui.notify(parsed.message, "error");
        return;
      }

      if (parsed.mode === "help") {
        ctx.ui.notify(
          [
            "Enhanced Session Tree (/enhanced-tree | shortcut Ctrl+Alt+T)",
            "Navigate the session tree and compact, prune, or delete subtrees.",
            "",
            "Syntax: /enhanced-tree [compact | prune | delete-subtree | filter | help]",
            "  (no args)                      Open the interactive TUI tree navigator",
            "  default | no-tools | user-only | labeled-only | all   Open tree with a filter",
            "  /enhanced-tree compact <startId> <endId> [--prune] [instructions]   Compact a range directly",
            "  /enhanced-tree prune [all|branch] [flatten] [preview]              Prune side branches (aliases: --all-branches, --bake-folds, --dry-run)",
            "  /enhanced-tree prune --subtree <entryId> [--dry-run]               Delete a subtree (alias for delete-subtree)",
            "  /enhanced-tree delete-subtree <entryId> [--dry-run]                Physically delete a node and all descendants",
            "  help, --help, -h                                    Show this help",
            "",
            "Hotkeys in the interactive tree:",
            "  ↑/↓ Move  ·  Ctrl/Alt+←/→ fold/jump branch  ·  type to search  ·  Ctrl+D/T/U/L/A filters  ·  Ctrl+O more filters",
            "  Tab (or Shift+M) mark range anchor  ·  Shift+C / Enter summarize & compact  ·  Shift+L label  ·  Ctrl+X copy",
            "  Alt+P / Shift+P prune  ·  Del / Shift+D delete subtree  ·  Esc cancel",
            "",
            "Examples:",
            "  /enhanced-tree                             Open the interactive tree",
            "  /enhanced-tree no-tools                    Open the tree hiding tool results",
            "  /enhanced-tree compact e12 e34 --prune     Compact e12..e34 and prune afterwards",
            "  /enhanced-tree prune branch preview        Dry-run preview of branch-preserving prune",
            "  /enhanced-tree delete-subtree e20 --dry-run  Preview subtree deletion",
            "",
            "Notes:",
            "  - Opening the interactive tree requires an idle session in TUI mode; direct CLI forms work in other modes.",
            "  - Active child agents: direct prune/delete are disabled; /enhanced-compact records a pseudo-compact and defers physical compact+prune until all online workers and the main session are completely idle.",
            "  - Help output is safe to view while streaming or read-only.",
          ].join("\n"),
          "info",
        );
        return;
      }

      if (parsed.mode === "compact") {
        await ctx.waitForIdle();
        await handleCompactRangeAction(
          ctx,
          parsed.startId,
          parsed.endId,
          parsed.instructions,
          true,
          parsed.pruneAfter,
        );
        return;
      }

      if (parsed.mode === "prune") {
        await handlePruneAction(ctx, {
          allBranches: parsed.allBranches,
          bakeFolds: parsed.bakeFolds,
          dryRun: parsed.dryRun,
          interactiveMenu: false,
        });
        return;
      }

      if (parsed.mode === "delete-subtree") {
        await handleDeleteSubtreeAction(ctx, parsed.targetEntryId, {
          dryRun: parsed.dryRun,
          skipConfirmMenu: true,
        });
        return;
      }

      await openEnhancedTreeInteractive(ctx, undefined, parsed.filterMode);
    },
  });

  pi.registerCommand("enhanced-compact", {
    description:
      "Compact a range and prune afterwards; defers physical compact+prune as a pseudo-compact while child agents are active (help | --help | -h for usage)",
    getArgumentCompletions: (prefix: string) => getEnhancedCompactArgumentCompletions(prefix),
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const lower = trimmed.toLowerCase();
      if (lower === "help" || lower === "--help" || lower === "-h") {
        ctx.ui.notify(
          [
            "Enhanced Compact (/enhanced-compact)",
            "Summarize a selected entry range into a summary node, then physically prune (or defer while child agents are active).",
            "",
            "Syntax: /enhanced-compact <startId> <endId> [--no-prune] [custom instructions]",
            "  <startId> <endId>     Entry IDs on the active branch (tool spans snap automatically)",
            "  --no-prune            Keep side branches (skip the physical prune; default is --prune)",
            "  [custom instructions] Facts, interfaces, or files the summary must preserve",
            "  help, --help, -h      Show this help",
            "",
            "Examples:",
            "  /enhanced-compact e12 e34                         Compact e12..e34 and prune",
            "  /enhanced-compact e12 e34 --no-prune              Compact without pruning side branches",
            "  /enhanced-compact e12 e34 keep API signatures     Compact with custom summary instructions",
            "",
            "Notes:",
            "  - Requires a persisted session file and an active model for summarization.",
            "  - Active child agents: direct physical prune is disabled; the compaction is recorded as a pseudo-compact and automatic physical compact+prune runs once all online workers and the main session are completely idle.",
            "  - Shortcut Ctrl+Alt+T opens the interactive /enhanced-tree where ranges can be selected visually.",
          ].join("\n"),
          "info",
        );
        return;
      }
      const tokens = trimmed ? trimmed.split(/\s+/) : [];
      let pruneAfter = true;
      const positional: string[] = [];
      for (const tok of tokens) {
        if (tok === "--prune") {
          pruneAfter = true;
        } else if (tok === "--no-prune") {
          pruneAfter = false;
        } else {
          positional.push(tok);
        }
      }
      if (positional.length < 2) {
        ctx.ui.notify(
          "Usage: /enhanced-compact <startId> <endId> [--no-prune] [custom instructions]  (or /enhanced-compact help)",
          "warning",
        );
        return;
      }
      const activeWorkers = linkedBridge.hasNonIdleOnlineWorkers();
      if (activeWorkers) {
        ctx.ui.notify(
          "Active child agents detected: direct physical prune is disabled. " +
            "This compaction is recorded as a pseudo-compact (no immediate context replacement, " +
            "no Delegation Mode reload); automatic physical compact+prune (no side branches) " +
            "will run once all online workers and the main session are complete idle. " +
            "Do not leave unsent drafts in the input editor.",
          "warning",
        );
      }
      await ctx.waitForIdle();
      await handleCompactRangeAction(
        ctx,
        positional[0]!,
        positional[1]!,
        positional.slice(2).join(" ").trim() || undefined,
        true,
        pruneAfter,
        activeWorkers,
      );
    },
  });

  pi.registerShortcut(Key.ctrlAlt("t"), {
    description: "Open Enhanced Session Tree (navigation & range compaction)",
    handler: async (ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response to settle before opening /enhanced-tree", "warning");
        return;
      }
      pi.sendUserMessage("/enhanced-tree", { expandPromptTemplates: true });
    },
  });
}
