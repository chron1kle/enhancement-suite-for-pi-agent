import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { existsSync } from "node:fs";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  checkoutForBranch,
  cloneCompanionForFork,
  commitSnapshotAsync,
  createEmptyLeafMap,
  ensureCompanionInitialized,
  flushCompanionGitQueue,
  getHeadShortShaAsync,
  normalizePathKey,
  readLeafMap,
  recordAliasesAndLeafHead,
} from "./git-sync.ts";
import { createHandbookEditorOverlay } from "./handbook-editor-overlay.ts";
import {
  buildTransientContextMessages,
  DEFAULT_HANDBOOK_TEMPLATE,
  HandbookCache,
  readHandbookContent,
  writeHandbookAndCommitAsync,
} from "./handbook-store.ts";
import {
  ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
  getLatestPendingInteraction,
  ingestBranchCompactionMetadata,
  invalidateMemoryStoreCaches,
  markInteractionSummarySkipped,
  readMemoryIndex,
  recordInteractionSummary,
  resolveInteractionRangeIds,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  settleNewInteraction,
} from "./memory-store.ts";
import {
  gcOrphanBranchMemoryDirs,
  getBranchMemoryPaths,
  isCompanionInitialized,
} from "./storage.ts";
import {
  extractAndStripInteractionSummary,
  stripInteractionSummaryForDisplay,
} from "./summary-extractor.ts";
import { registerBranchMemoryTools } from "./tools.ts";
import {
  ACTIVE_DECISIONS_SECTION,
  EXPLORATION_TRAIL_COLD_THRESHOLD,
  LEGACY_ACTIVE_DECISIONS_SECTION,
  MAX_HANDBOOK_CHARS,
  SCHEDULING_POLICY_SECTION,
  USER_AMENDED_SECTION,
  type BranchMemoryExtensionOptions,
  type PendingForkContext,
} from "./types.ts";
import {
  isIgnoredMemoryEntry,
  isIgnoredMemoryMessage,
} from "./ui-notices.ts";
import { mountBranchMemorySpi } from "./spi.ts";
import { asRecord, isSessionWritable, readOnlySecondaryMessage } from "./session-lease-guard.ts";

export * from "./types.ts";
export {
  HOLD_PREPEND_QUEUE_CUSTOM_TYPE,
  IGNORED_UI_NOTICE_CUSTOM_TYPES,
  isIgnoredHoldQueueEntry,
  isIgnoredHoldQueueMessage,
  isIgnoredMemoryEntry,
  isIgnoredMemoryMessage,
  isIgnoredUiNoticeEntry,
  isIgnoredUiNoticeMessage,
} from "./ui-notices.ts";
export {
  BRANCH_MEMORY_SPI_SYMBOL,
  getMountedBranchMemorySpi,
  mountBranchMemorySpi,
  type BranchMemorySpi,
  type ResolveInteractionRangeInput,
  type ResolveInteractionRangeResult,
} from "./spi.ts";
export {
  BRANCH_MEMORY_SUFFIX,
  gcOrphanBranchMemoryDirs,
  getBranchMemoryPaths,
  getCompanionDir,
  isCompanionInitialized,
  scanOrphanBranchMemoryDirs,
} from "./storage.ts";
export {
  buildEntryAliasIndex,
  buildIsolatedGitEnv,
  checkoutForBranch,
  clearCompanionGitQueueFailures,
  cloneCompanionForFork,
  commitSnapshot,
  commitSnapshotAsync,
  COMPANION_GIT_TIMEOUT_MS,
  enqueueCompanionGitTask,
  ensureCompanionInitialized,
  expandEntryIdCandidates,
  expandEntryIdCandidatesWithIndex,
  findNearestBranchCommit,
  flushCompanionGitQueue,
  getCompanionGitQueueFailures,
  getHeadCommitSha,
  getHeadCommitShaAsync,
  getHeadShortSha,
  getHeadShortShaAsync,
  hasCompanionChangesAsync,
  hasPendingCompanionGit,
  normalizePathKey,
  readLeafMap,
  recordAliasesAndLeafHead,
  runCompanionGit,
  runCompanionGitAsync,
  runCompanionGitRawAsync,
  type CompanionGitQueueFailure,
  type CommitSnapshotAsyncOptions,
  type CommitSnapshotAsyncResult,
  type CommitSnapshotAsyncStatus,
  type EntryAliasIndex,
} from "./git-sync.ts";
export {
  extractAndStripInteractionSummary,
  stripInteractionSummaryForDisplay,
} from "./summary-extractor.ts";
export {
  ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
  getLatestPendingInteraction,
  getMemoryStoreCacheStats,
  ingestBranchCompactionMetadata,
  invalidateInteractionSeqCache,
  invalidateMemoryIndexCache,
  invalidateMemoryStoreCaches,
  markInteractionSummarySkipped,
  MAX_ASSISTANT_PREVIEW_CHARS,
  MAX_GET_INTERACTIONS,
  MAX_GET_OUTPUT_CHARS,
  MAX_USER_INTENT_CHARS,
  queryMemory,
  readInteractionDetail,
  readMemoryIndex,
  recordInteractionSummary,
  resetMemoryStoreCacheStats,
  resolveInteractionRangeIds,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  settleNewInteraction,
  writeMemoryIndex,
  type MemoryStoreCacheStats,
} from "./memory-store.ts";
export {
  applyHandbookUpdate,
  applyHandbookUpdateAsync,
  buildOfflineSummaryRequestMessage,
  buildTransientContextMessages,
  buildTransientContextTailMessage,
  buildTransientHandbookMessage,
  DEFAULT_HANDBOOK_TEMPLATE,
  EMPTY_BRANCH_HANDBOOK_NOTICE,
  extractHandbookMetadata,
  formatLocalDateYYYYMMDD,
  HandbookCache,
  hasSubstantiveHandbookContent,
  parseHandbookMarkdown,
  projectHandbookForContext,
  readHandbookContent,
  resolveCanonicalHandbookSection,
  writeHandbookAndCommit,
  writeHandbookAndCommitAsync,
  type HandbookMetadata,
  type WriteHandbookCommitAsyncResult,
  type ParsedHandbook,
  type ProjectedHandbook,
} from "./handbook-store.ts";
export {
  createHandbookEditorOverlay,
  HandbookEditorOverlay,
} from "./handbook-editor-overlay.ts";

const MAX_SUMMARY_PROMPT_ATTEMPTS = 2;

export const BRANCH_HANDBOOK_PROTOCOL_MARKER = "[Branch Handbook Protocol]";

export const BRANCH_HANDBOOK_PROTOCOL = [
  BRANCH_HANDBOOK_PROTOCOL_MARKER,
  "- Tail-recency & focus guardrail: `[Branch Handbook]` is mounted near the request tail strictly as background reference and standing constraints. Never let its tail position hijack, override, or shift your primary focus away from the user's current task.",
  "- Triggered reference & opportunistic correction: Continuously consult `[Branch Handbook]` and update it via `handbook_update` only when substantive changes occur—a new convention or decision is established, an existing note is falsified by facts, critical directories/paths/terminology/baselines are discovered, or an open question is resolved/superseded. Skip no-op writes on pure Q&A or unchanged turns.",
  `- Six-section capture guide (concise, <= ${MAX_HANDBOOK_CHARS} chars total; hot/cold attention tiers):`,
  "  - `Tacit Conventions` (hot): frequently used project directories and key file paths, definitions of high-frequency domain/codebase terms, and tacit reasoning or collaboration habits.",
  `  - \`${ACTIVE_DECISIONS_SECTION}\` (hot; legacy alias \`${LEGACY_ACTIVE_DECISIONS_SECTION}\` accepted): active firm decisions (scheduling policy lives in \`${SCHEDULING_POLICY_SECTION}\`).`,
  `  - \`Exploration Trail\` (cold-folded to first-line summaries when > ${EXPLORATION_TRAIL_COLD_THRESHOLD} chars; \`[P0]\` entries remain full/hot; disk full text always preserved): concise verified exploration baselines and factual findings.`,
  "  - `Open / Suspended Questions` (hot): unresolved or deferred questions pending closure.",
  `  - \`${USER_AMENDED_SECTION}\` (hot, protected): user-amended standing rules/preferences. NEVER modify or delete entries here (including via \`set_full\` or cross-section \`remove_item\`) without first asking the user and receiving explicit approval; only then call \`handbook_update\` with \`allowUserAmended: true\` (logged with \`user-authorized\`). \`/handbook\` direct human edits remain unrestricted.`,
  `  - \`${SCHEDULING_POLICY_SECTION}\` (hot, agent-editable): natural-language scheduling policy rules. Modify this section with caution (no \`allowUserAmended\` hard lock, but avoid unintended policy churn).`,
  "- Optional inline tags & patrol: `[P0]` (pin hot), `[user]` (user-originated), and `[until: YYYY-MM-DD]` (review date). When a `[Patrol Hint]` flags expired `[until: ...]` tags or non-empty `Amended by user` entries, verify with the user (directly or via `ask_user`) at milestone closure or on factual conflict—never silently alter them.",
  '- Direct write without pre-read: The live handbook state (single-line empty-state notice or hot/cold projected content) is always mounted at `[Branch Handbook]` near the request tail. Update directly using `replace_section`, `append_item`, `remove_item` (or `set_full`); never call `handbook_update({ action: "read" })` before updating (reserve on-demand `read` strictly for cold-folded `Exploration Trail` details).',
].join("\n");

// Module-level cross-session handoff state so fork/switch survive extension factory re-instantiation.
let pendingForkContext: PendingForkContext | undefined;
let lastKnownSwitchSource:
  | {
      sessionFile?: string;
      targetSessionFile?: string;
      reason?: string;
    }
  | undefined;

export function resetProcessSessionBridge(): void {
  pendingForkContext = undefined;
  lastKnownSwitchSource = undefined;
}

/**
 * M10.7 Track 2 capability switch precedence:
 * - env.PI_BRANCH_MEMORY_LIGHT_MODE === "1" -> light mode enabled
 * - env.PI_BRANCH_MEMORY_LIGHT_MODE set to another non-empty value -> disabled (env wins)
 * - otherwise fall back to `options.lightMode === true` (for programmatic callers/tests).
 */
export function isBranchMemoryLightMode(
  options: { lightMode?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PI_BRANCH_MEMORY_LIGHT_MODE;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim() === "1";
  }
  return options.lightMode === true;
}

/**
 * M10.7.1 pure capability / env / options enabling gate (zero role literals):
 * 1) `PI_BRANCH_MEMORY_DISABLED === "1"` -> false (highest-priority explicit disable)
 * 2) `isBranchMemoryLightMode(options, env)` -> true (lightweight memory-only mode)
 * 3) `PI_BRANCH_MEMORY_ENABLED` non-empty -> `=== "1"` (explicit managed-child switch)
 * 4) `options.enabled !== undefined` -> `options.enabled === true`
 * 5) default (foreground independent root session with no managed switches) -> true (full mode)
 */
export function shouldEnableBranchMemory(
  env: NodeJS.ProcessEnv = process.env,
  lightMode?: boolean,
  options: { enabled?: boolean; lightMode?: boolean } = {},
): boolean {
  const effectiveLightMode = lightMode ?? isBranchMemoryLightMode(options, env);
  if (env.PI_BRANCH_MEMORY_DISABLED === "1") {
    return false;
  }
  if (effectiveLightMode) {
    return true;
  }
  const enabled = env.PI_BRANCH_MEMORY_ENABLED;
  if (typeof enabled === "string" && enabled.trim().length > 0) {
    return enabled.trim() === "1";
  }
  if (options.enabled !== undefined) {
    return options.enabled === true;
  }
  return true;
}

function extractPlainTextFromMessage(msg: AgentMessage): string {
  const rec = asRecord(msg);
  const content = rec?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const block = asRecord(item);
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

const SESSION_TREE_OUTLINE_PREFIX = "[Session Tree Outline]";
const WORKING_MEMORY_PREFIX = "[Working Memory]";

function isSessionTreeOutlineMessage(msg: AgentMessage): boolean {
  if (isIgnoredMemoryMessage(msg)) return false;
  if (msg.role !== "user" && msg.role !== "custom") return false;
  return extractPlainTextFromMessage(msg).trimStart().startsWith(SESSION_TREE_OUTLINE_PREFIX);
}

function isTrailingHudMessage(msg: AgentMessage): boolean {
  if (isIgnoredMemoryMessage(msg)) return false;
  if (msg.role !== "user" && msg.role !== "custom") return false;
  const trimmed = extractPlainTextFromMessage(msg).trimStart();
  return (
    trimmed.startsWith(SESSION_TREE_OUTLINE_PREFIX) ||
    trimmed.startsWith(WORKING_MEMORY_PREFIX)
  );
}

/**
 * Locate the earliest trailing HUD message (`[Session Tree Outline]` or
 * `[Working Memory]`) so `[Branch Handbook]` mounts before it regardless of
 * extension load order.
 */
function findTrailingOutlineIndex(messages: readonly AgentMessage[]): number {
  let earliestIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (isIgnoredMemoryMessage(msg)) continue;
    if (msg.role === "user" || msg.role === "custom") {
      if (isTrailingHudMessage(msg)) {
        earliestIdx = i;
      }
      continue;
    }
    if (msg.role === "assistant" || msg.role === "toolResult") {
      break;
    }
  }
  return earliestIdx;
}

/** True only when a genuine Stage 2 `[Session Tree Outline]` is mounted at the tail. */
function hasTrailingSessionTreeOutline(messages: readonly AgentMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (isIgnoredMemoryMessage(msg)) continue;
    if (msg.role === "user" || msg.role === "custom") {
      if (isSessionTreeOutlineMessage(msg)) {
        return true;
      }
      continue;
    }
    if (msg.role === "assistant" || msg.role === "toolResult") {
      break;
    }
  }
  return false;
}

function isTrailingTransientTailMessage(msg: AgentMessage): boolean {
  if (isIgnoredMemoryMessage(msg)) {
    return true;
  }
  if (msg.role === "custom") {
    return true;
  }
  if (msg.role === "user") {
    const firstLine = extractPlainTextFromMessage(msg).trimStart().split(/\r?\n/, 1)[0] ?? "";
    return /^\[[A-Z][^\]]+\]/.test(firstLine);
  }
  return false;
}

function getToolResultDetailsRecord(msg: AgentMessage): Record<string, unknown> | undefined {
  return asRecord(asRecord(msg)?.details);
}

/**
 * Detect whether Stage 2 self-compaction is currently armed in the active turn's message stream
 * (`compact_prepare` toolResult not yet disarmed/committed by `compact_commit`), skipping any
 * trailing transient context mounts appended by earlier extensions.
 */
export function isStage2CompactionArmedInMessages(messages: readonly AgentMessage[]): boolean {
  let i = messages.length - 1;
  while (i >= 0 && isTrailingTransientTailMessage(messages[i]!)) {
    i--;
  }

  for (; i >= 0; i--) {
    const msg = messages[i]!;
    if (isIgnoredMemoryMessage(msg)) continue;
    if (msg.role === "assistant") {
      continue;
    }
    if (msg.role !== "toolResult") {
      break;
    }

    if (msg.toolName === "compact_commit") {
      const details = getToolResultDetailsRecord(msg);
      const text = extractPlainTextFromMessage(msg).toLowerCase();

      // Exhausted retries / automatic disarm always ends Stage 2 arming.
      if (
        details?.disarmed === true ||
        details?.armed === false ||
        text.includes("automatically disarmed")
      ) {
        return false;
      }

      // A single soft-reject (or explicit keep-armed / still-armed flag) must keep Stage 2
      // armed: a non-error compact_commit result is not proof that compaction committed.
      if (
        details?.softRejected === true ||
        details?.keepArmed === true ||
        details?.armed === true ||
        details?.disarmed === false
      ) {
        return true;
      }

      if (!msg.isError) {
        return false;
      }
      continue;
    }

    if (msg.toolName === "compact_prepare") {
      const details = getToolResultDetailsRecord(msg);
      return !msg.isError && details?.armed !== false;
    }
  }

  return false;
}

function branchHasCompactedOrBakedMarkers(entries: readonly SessionEntry[]): boolean {
  for (const entry of entries) {
    if (
      entry.type === "custom" &&
      entry.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE
    ) {
      return true;
    }
    if (entry.type === "custom" && entry.customType === SELF_CONTEXT_FOLD_CUSTOM_TYPE) {
      return true;
    }
    if (
      (entry.type === "branch_summary" || entry.type === "compaction") &&
      typeof entry.details === "object" &&
      entry.details !== null &&
      "compactedRange" in entry.details
    ) {
      return true;
    }
    if (entry.type === "message" && entry.message.role === "user") {
      const txt = extractPlainTextFromMessage(entry.message);
      if (txt.includes("[Compacted Context Block:")) {
        return true;
      }
    }
    if (entry.type === "message" && entry.message.role === "toolResult") {
      if (asRecord(asRecord(entry.message)?.details)?.piStubbedToolResult !== undefined) {
        return true;
      }
    }
  }
  return false;
}

function hasSubstantiveBranchMessages(entries: readonly SessionEntry[]): boolean {
  for (const entry of entries) {
    if (isIgnoredMemoryEntry(entry)) continue;
    if (entry.type === "message") {
      if (entry.message.role === "user") {
        if (extractPlainTextFromMessage(entry.message).trim().length > 0) return true;
      } else if (entry.message.role === "assistant") {
        const content = entry.message.content;
        if (
          Array.isArray(content) &&
          content.some(
            (b) =>
              b.type === "toolCall" ||
              (b.type === "text" && b.text.trim().length > 0) ||
              (b.type === "thinking" && b.thinking.trim().length > 0),
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function formatHandbookHelpText(): string {
  return [
    "Branch Handbook & Offline Memory (/handbook)",
    "Inspect, edit, or clean up the branch-synchronized HANDBOOK.md and its companion memory store.",
    "",
    "Syntax: /handbook [edit | path | gc [preview] | help]",
    "  edit (default)     Open the TUI editor to view/edit HANDBOOK.md and commit a snapshot",
    "  path               Show companion directory, HANDBOOK.md path, git HEAD, and interaction count",
    "  gc [preview]       Delete (or preview) orphan .branch-memory directories with missing session files",
    "  help, --help, -h   Show this help",
    "",
    "Examples:",
    "  /handbook                 Open the HANDBOOK.md editor (TUI)",
    "  /handbook path            Print companion paths and memory stats",
    "  /handbook gc preview      List orphan companion directories without deleting",
    "  /handbook gc              Delete orphan companion directories",
    "",
    "Notes:",
    "  - Read-only secondary sessions can still show help, path, and gc preview; edit and gc are blocked until write ownership is held.",
    "  - Live HANDBOOK.md is mounted automatically near the request tail as [Branch Handbook]; agents update it via handbook_update.",
  ].join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** True for an assistant message that is an intermediate tool-calling step of a turn. */
function isToolStepAssistantMessage(message: AgentMessage): boolean {
  const rec = asRecord(message);
  if (!rec) return false;
  if (rec.stopReason === "toolUse" || rec.stopReason === "tool_use") return true;
  const content = rec.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => asRecord(block)?.type === "toolCall");
}

export function createBranchMemoryExtension(
  options: BranchMemoryExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  return function branchMemoryExtension(pi: ExtensionAPI): void {
    const env = options.env ?? process.env;
    const lightMode = isBranchMemoryLightMode(options, env);
    if (!shouldEnableBranchMemory(env, lightMode, options)) {
      return;
    }

    const handbookCache = new HandbookCache();
    const promptAttempts = new Map<string, number>();
    let activePromptedInteractionId: string | undefined;
    let activeSessionFile: string | undefined;
    let unmountBranchMemorySpi: (() => void) | undefined;

    const ensureBranchMemorySpiMounted = (): void => {
      if (unmountBranchMemorySpi) return;
      unmountBranchMemorySpi = mountBranchMemorySpi((input) => {
        if (!activeSessionFile) return { interactionIds: [], count: 0 };
        const paths = getBranchMemoryPaths(activeSessionFile);
        if (!isCompanionInitialized(paths.companionDir)) {
          return { interactionIds: [], count: 0 };
        }
        const index = readMemoryIndex(paths);
        let entryAliases: Record<string, string> = {};
        try {
          entryAliases = readLeafMap(paths).entryAliases;
        } catch {
          entryAliases = {};
        }
        const resolved = resolveInteractionRangeIds(index, input, entryAliases);
        return { ...resolved, count: resolved.interactionIds.length };
      });
    };

    const unmountBranchMemorySpiSafely = (): void => {
      if (!unmountBranchMemorySpi) return;
      try {
        unmountBranchMemorySpi();
      } catch {
        // Best-effort cleanup of the read-only global SPI reference.
      }
      unmountBranchMemorySpi = undefined;
    };

    const commitSnapshotSafely = async (
      paths: ReturnType<typeof getBranchMemoryPaths>,
      message: string,
      leafId?: string | null,
      interactionId?: string,
    ): Promise<{ commitSha: string; committedNew: boolean } | undefined> => {
      try {
        return await commitSnapshotAsync(paths, message, leafId, interactionId, { lightMode });
      } catch {
        // Single failures are isolated/recorded inside the queue and never break hooks.
        return undefined;
      }
    };

    const recordHandbookCacheFromDisk = (paths: ReturnType<typeof getBranchMemoryPaths>): void => {
      // M10.7: lightweight mode never reads or caches HANDBOOK.md.
      if (lightMode) return;
      handbookCache.recordFromDisk(paths);
    };

    const syncHandbookExternalEditSafely = async (
      paths: ReturnType<typeof getBranchMemoryPaths>,
      leafId?: string | null,
      commitReason?: string,
    ): Promise<boolean> => {
      if (lightMode) return false;
      try {
        return await handbookCache.syncExternalEditAsync(paths, leafId, commitReason);
      } catch {
        // Failure is isolated/recorded by the companion-git queue.
        return false;
      }
    };

    const resetPromptGatingState = (): void => {
      promptAttempts.clear();
      activePromptedInteractionId = undefined;
    };

    const settleCurrentBranch = async (ctx: ExtensionContext): Promise<void> => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) return;
      activeSessionFile = sessionFile;
      if (!isSessionWritable(sessionFile)) return;

      const branchEntries = ctx.sessionManager.getBranch();
      if (branchEntries.length === 0 || !hasSubstantiveBranchMessages(branchEntries)) {
        return;
      }

      const paths = getBranchMemoryPaths(sessionFile);
      // Drain any in-flight async companion-git work before reading/writing snapshots.
      await flushCompanionGitQueue(paths.companionDir);
      const alreadyInit = isCompanionInitialized(paths.companionDir);
      const preLeafMap = alreadyInit
        ? readLeafMap(paths)
        : createEmptyLeafMap(undefined, sessionFile);

      // Avoid initializing companion dir if all entries are already recorded (e.g. duplicate settle).
      if (alreadyInit && !lightMode) {
        await syncHandbookExternalEditSafely(paths, ctx.sessionManager.getLeafId());
        // Ensure any async snapshot enqueued by external-edit sync has finished
        // before settleNewInteraction writes index.json / interaction detail files.
        await flushCompanionGitQueue(paths.companionDir);
      }
      const leafMap = ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE, { lightMode });
      const settled = settleNewInteraction(paths, branchEntries, leafMap ?? preLeafMap);

      if (settled.recorded && settled.detail) {
        const snapshot = await commitSnapshotSafely(
          paths,
          `memory: record ${settled.detail.interactionId}`,
          settled.detail.endEntryId,
          settled.detail.interactionId,
        );
        const currentLeafId = ctx.sessionManager.getLeafId();
        if (currentLeafId && currentLeafId !== settled.detail.endEntryId) {
          recordAliasesAndLeafHead(
            paths,
            {},
            currentLeafId,
            snapshot?.commitSha || undefined,
          );
        }
      }
      recordHandbookCacheFromDisk(paths);
    };

    // Idempotent system prompt injection of universal [Branch Handbook Protocol]
    pi.on("before_agent_start", (event: BeforeAgentStartEvent): BeforeAgentStartEventResult | undefined => {
      if (lightMode) return undefined;
      const currentPrompt = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      if (currentPrompt.includes(BRANCH_HANDBOOK_PROTOCOL_MARKER)) {
        return undefined;
      }
      const base = currentPrompt.trimEnd();
      const systemPrompt = base.length > 0 ? `${base}\n\n${BRANCH_HANDBOOK_PROTOCOL}` : BRANCH_HANDBOOK_PROTOCOL;
      return { systemPrompt };
    });

    // Tools: memory_query (+ handbook_update outside lightweight mode)
    registerBranchMemoryTools(pi, handbookCache, { lightMode });

    // Streaming zero-flicker hiding of <interaction_summary>
    pi.registerMarkdownTransformer(
      (markdown, mdCtx) => stripInteractionSummaryForDisplay(markdown, mdCtx.isStreaming),
      { messageTypes: ["assistant"] },
    );

    // Session & tree lifecycle synchronization
    pi.on("session_before_fork", async (event, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) return;

      const paths = getBranchMemoryPaths(sessionFile);
      await flushCompanionGitQueue(paths.companionDir);
      if (isCompanionInitialized(paths.companionDir) && isSessionWritable(sessionFile)) {
        await syncHandbookExternalEditSafely(
          paths,
          ctx.sessionManager.getLeafId(),
          "handbook: human-edit before fork",
        );
      }

      const selectedEntry = ctx.sessionManager.getEntry(event.entryId);
      const targetLeafId =
        event.position === "before" && selectedEntry
          ? selectedEntry.parentId
          : event.entryId;

      pendingForkContext = {
        sourceSessionFile: sessionFile,
        sourceCompanionDir: paths.companionDir,
        forkEntryId: event.entryId,
        position: event.position,
        targetLeafId,
      };
    });

    pi.on("session_before_switch", async (event, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) {
        const paths = getBranchMemoryPaths(sessionFile);
        await flushCompanionGitQueue(paths.companionDir);
        if (isCompanionInitialized(paths.companionDir) && isSessionWritable(sessionFile)) {
          await syncHandbookExternalEditSafely(
            paths,
            ctx.sessionManager.getLeafId(),
            "handbook: human-edit before session switch",
          );
        }
      }
      lastKnownSwitchSource = {
        sessionFile,
        targetSessionFile: event.targetSessionFile,
        reason: event.reason,
      };
    });

    pi.on("session_shutdown", async () => {
      unmountBranchMemorySpiSafely();
      activeSessionFile = undefined;
      // Drain all in-flight async companion-git commits before the session exits.
      await flushCompanionGitQueue();
    });

    pi.on("session_start", async (event, ctx) => {
      resetPromptGatingState();
      handbookCache.clear();
      await flushCompanionGitQueue();

      const sessionFile = ctx.sessionManager.getSessionFile();
      activeSessionFile = sessionFile;
      if (!sessionFile) {
        unmountBranchMemorySpiSafely();
        return;
      }
      ensureBranchMemorySpiMounted();

      const paths = getBranchMemoryPaths(sessionFile);
      const writable = isSessionWritable(sessionFile);

      if (event.reason === "fork") {
        const headerParent = ctx.sessionManager.getHeader()?.parentSession;
        const sourceSessionFile =
          event.previousSessionFile ??
          pendingForkContext?.sourceSessionFile ??
          headerParent ??
          lastKnownSwitchSource?.sessionFile;
        const forkCtxSnapshot = pendingForkContext;
        pendingForkContext = undefined;

        let branchIds = ctx.sessionManager.getBranch().map((e) => e.id);
        if (
          branchIds.length === 0 &&
          forkCtxSnapshot &&
          forkCtxSnapshot.sourceSessionFile === sourceSessionFile
        ) {
          if (forkCtxSnapshot.position === "at") {
            branchIds = [forkCtxSnapshot.forkEntryId];
          } else if (forkCtxSnapshot.targetLeafId) {
            branchIds = [forkCtxSnapshot.targetLeafId];
          }
        }

        if (
          sourceSessionFile &&
          normalizePathKey(sourceSessionFile) !== normalizePathKey(sessionFile) &&
          writable
        ) {
          const sourcePaths = getBranchMemoryPaths(sourceSessionFile);
          if (isCompanionInitialized(sourcePaths.companionDir)) {
            cloneCompanionForFork(sourcePaths, paths, branchIds);
            invalidateMemoryStoreCaches(paths);
            recordHandbookCacheFromDisk(paths);
            return;
          }
        }

        if (writable && isCompanionInitialized(paths.companionDir)) {
          ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE, { lightMode });
          recordHandbookCacheFromDisk(paths);
        }
        return;
      }

      if (event.reason === "resume" && isCompanionInitialized(paths.companionDir)) {
        if (!writable) {
          recordHandbookCacheFromDisk(paths);
          return;
        }
        const leafMap = ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE, { lightMode });
        const branchEntries = ctx.sessionManager.getBranch();
        const leafId = ctx.sessionManager.getLeafId();

        // Preserve offline MEMORY during in-place physical prune / range-compaction reloads.
        const isSameSessionReload =
          (event.previousSessionFile !== undefined &&
            normalizePathKey(event.previousSessionFile) === normalizePathKey(sessionFile)) ||
          (event.previousSessionFile === undefined &&
            leafMap.lastSessionFile !== undefined &&
            normalizePathKey(leafMap.lastSessionFile) === normalizePathKey(sessionFile));
        const hasCompactedMarkers = branchHasCompactedOrBakedMarkers(branchEntries);
        const preserveOfflineMemory = isSameSessionReload || hasCompactedMarkers;

        await syncHandbookExternalEditSafely(
          paths,
          leafId,
          "handbook: human-edit before resume",
        );

        // Single ingestion pass: refresh aliases in .git/pi-leaf-map.json before any
        // checkoutForBranch lookup, and persist compactedRanges only when this resume
        // needs to preserve offline MEMORY across a physical prune / compaction reload.
        const ingested = ingestBranchCompactionMetadata(paths, branchEntries, leafMap, {
          persistIndex: preserveOfflineMemory,
        });

        if (preserveOfflineMemory) {
          let metadataCommitSha: string | undefined;
          if (ingested.addedCompactedRanges > 0 || ingested.addedStubbedToolResults > 0) {
            const snapshot = await commitSnapshotSafely(
              paths,
              "memory: sync compacted range metadata",
              leafId,
            );
            metadataCommitSha = snapshot?.commitSha || undefined;
          }
          recordAliasesAndLeafHead(paths, ingested.newAliases, leafId, metadataCommitSha);
          recordHandbookCacheFromDisk(paths);
          return;
        }

        if (Object.keys(ingested.newAliases).length > 0) {
          recordAliasesAndLeafHead(paths, ingested.newAliases, undefined);
        }

        const refreshedMap = readLeafMap(paths);
        const branchIds = branchEntries.map((e) => e.id);
        if (branchIds.length > 0 && Object.keys(refreshedMap.leafToCommit).length > 0) {
          checkoutForBranch(paths, branchIds);
          invalidateMemoryStoreCaches(paths);
        } else if (leafId) {
          recordAliasesAndLeafHead(paths, {}, leafId);
        }
        recordHandbookCacheFromDisk(paths);
        return;
      }

      // Lazy initialization: only load existing companion dirs on startup/new/reload.
      if (isCompanionInitialized(paths.companionDir)) {
        if (writable) {
          ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE, { lightMode });
        }
        recordHandbookCacheFromDisk(paths);
      } else if (!lightMode && writable && existsSync(paths.handbookPath)) {
        // M10.15 U3-A P1-1: a pre-seeded HANDBOOK.md on disk (e.g. an inherited
        // Scheduling Policy for a fresh orchestrator) must initialize the companion
        // repo on Turn 1 even when `.git/HEAD` does not exist yet. The existing
        // HANDBOOK.md is preserved (template is only written when absent).
        ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE, { lightMode });
        recordHandbookCacheFromDisk(paths);
      }
    });

    pi.on("session_tree", async (event, ctx) => {
      resetPromptGatingState();
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) return;

      const paths = getBranchMemoryPaths(sessionFile);
      await flushCompanionGitQueue(paths.companionDir);
      if (!isCompanionInitialized(paths.companionDir) || !isSessionWritable(sessionFile)) return;

      await syncHandbookExternalEditSafely(
        paths,
        event.oldLeafId,
        "handbook: human-edit before tree switch",
      );

      const branchEntries =
        event.newLeafId === null ? [] : ctx.sessionManager.getBranch(event.newLeafId);
      const leafMap = readLeafMap(paths);
      // Update .git/pi-leaf-map.json entryAliases without mutating worktree before checkoutForBranch.
      const preIngest = ingestBranchCompactionMetadata(paths, branchEntries, leafMap, {
        persistIndex: false,
      });
      if (Object.keys(preIngest.newAliases).length > 0) {
        recordAliasesAndLeafHead(paths, preIngest.newAliases, undefined);
      }

      const branchIds = branchEntries.map((e) => e.id);
      try {
        checkoutForBranch(paths, branchIds);
      } finally {
        invalidateMemoryStoreCaches(paths);
        handbookCache.recordFromDisk(paths);
      }
    });

    // Dynamic transient tail mounting: [Branch Handbook] + next-turn <interaction_summary> solicitation
    pi.on("context", async (event, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) return undefined;
      activeSessionFile = sessionFile;
      ensureBranchMemorySpiMounted();

      // M10.7: lightweight mode keeps read-only SPI + offline trajectory recording only;
      // it never mounts [Branch Handbook], patrol hints, or summary prompts, and never reads HANDBOOK.md.
      if (lightMode) {
        return undefined;
      }

      const paths = getBranchMemoryPaths(sessionFile);
      const initialized = isCompanionInitialized(paths.companionDir);
      const writable = isSessionWritable(sessionFile);
      // M10.15 U3-A P1-1: a pre-seeded HANDBOOK.md on disk (e.g. inherited Scheduling Policy)
      // mounts on Turn 1 even when the companion repo has no `.git/HEAD` yet.
      const preSeededHandbook = !initialized && existsSync(paths.handbookPath);
      // Read-only mount: never trigger syncExternalEdit (which writes git) in secondary mode.
      if (initialized && writable) {
        await syncHandbookExternalEditSafely(paths, ctx.sessionManager.getLeafId());
      }

      const cachedHandbook =
        initialized || preSeededHandbook ? handbookCache.readCached(paths) : undefined;
      const handbookText = cachedHandbook?.text;
      const handbookTimestamp = cachedHandbook?.mtimeMs ?? 0;

      const hudInsertIdx = findTrailingOutlineIndex(event.messages);
      const stage2OutlinePresent = hasTrailingSessionTreeOutline(event.messages);
      const stage2Armed = stage2OutlinePresent || isStage2CompactionArmedInMessages(event.messages);

      let pendingInteraction = undefined;
      if (initialized && !stage2Armed) {
        const candidate = getLatestPendingInteraction(paths);
        if (candidate) {
          const attempts = promptAttempts.get(candidate.interactionId) ?? 0;
          if (attempts < MAX_SUMMARY_PROMPT_ATTEMPTS) {
            pendingInteraction = candidate;
            promptAttempts.set(candidate.interactionId, attempts + 1);
            activePromptedInteractionId = candidate.interactionId;
          }
        }
      }

      const tailMessages = buildTransientContextMessages({
        handbookText,
        handbookTimestamp,
        mountEmptyHandbook: true,
        pendingInteraction,
      });

      if (tailMessages.length === 0) {
        return undefined;
      }

      if (hudInsertIdx !== -1) {
        const nextMessages = [...event.messages];
        nextMessages.splice(hudInsertIdx, 0, ...tailMessages);
        return { messages: nextMessages };
      }

      return { messages: [...event.messages, ...tailMessages] };
    });

    // Pre-persistence extraction & clean stripping of <interaction_summary>
    pi.on("message_end", async (event, ctx) => {
      if (isIgnoredMemoryMessage(event.message)) return undefined;
      if (event.message.role !== "assistant") return undefined;

      const result = extractAndStripInteractionSummary(event.message);
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) activeSessionFile = sessionFile;
      const paths = sessionFile ? getBranchMemoryPaths(sessionFile) : undefined;
      const initialized = paths ? isCompanionInitialized(paths.companionDir) : false;

      if (result.extracted?.summary) {
        if (paths && initialized && isSessionWritable(sessionFile)) {
          // Drain in-flight companion-git tasks before writing memory/ files so
          // `git add -A` in queued snapshots never interleaves with our writes.
          await flushCompanionGitQueue(paths.companionDir);
          const updated = recordInteractionSummary(
            paths,
            result.extracted.interactionId,
            result.extracted.summary,
          );
          if (updated.updated && updated.interactionId) {
            promptAttempts.delete(updated.interactionId);
            if (activePromptedInteractionId === updated.interactionId) {
              activePromptedInteractionId = undefined;
            }
            await commitSnapshotSafely(
              paths,
              `memory: summarize ${updated.interactionId}`,
              ctx.sessionManager.getLeafId(),
              updated.interactionId,
            );
          }
        }
      } else if (activePromptedInteractionId && !isToolStepAssistantMessage(event.message)) {
        const targetPendingId = activePromptedInteractionId;
        const attempts = promptAttempts.get(targetPendingId) ?? 0;
        if (attempts >= MAX_SUMMARY_PROMPT_ATTEMPTS) {
          if (paths && initialized && isSessionWritable(sessionFile)) {
            await flushCompanionGitQueue(paths.companionDir);
            const marked = markInteractionSummarySkipped(paths, targetPendingId);
            if (marked) {
              await commitSnapshotSafely(
                paths,
                `memory: skip summary ${targetPendingId}`,
                ctx.sessionManager.getLeafId(),
                targetPendingId,
              );
            }
          }
          promptAttempts.delete(targetPendingId);
          activePromptedInteractionId = undefined;
        }
      }

      if (result.stripped && result.cleanedMessage) {
        return { message: result.cleanedMessage };
      }
      return undefined;
    });

    // Primary interaction settlement at true end of agent run
    pi.on("agent_settled", async (_event, ctx) => {
      await settleCurrentBranch(ctx);
    });

    // /handbook slash command (edit | path | gc [preview] | help) — omitted in light mode
    if (!lightMode) {
    pi.registerCommand("handbook", {
      description:
        "Manage the branch-synchronized HANDBOOK.md and offline interaction memory (edit | path | gc [preview] | help)",
      getArgumentCompletions(argumentPrefix) {
        const raw = argumentPrefix;
        const lower = raw.toLowerCase();
        const trimmedLower = lower.trim();
        if (trimmedLower.startsWith("-")) {
          const flags = [
            {
              value: "--help",
              label: "--help",
              description: "Show /handbook usage, subcommands, and examples",
            },
            {
              value: "-h",
              label: "-h",
              description: "Show /handbook usage, subcommands, and examples",
            },
          ];
          const matchedFlags = flags.filter((item) => item.value.startsWith(trimmedLower));
          return matchedFlags.length > 0 ? matchedFlags : null;
        }
        if (lower.startsWith("gc ")) {
          const sub = lower.slice(3).trim();
          if ("preview".startsWith(sub)) {
            return [
              {
                value: "gc preview",
                label: "gc preview",
                description: "List orphan .branch-memory directories without deleting",
              },
            ];
          }
          return null;
        }

        const items = [
          {
            value: "edit",
            label: "edit",
            description: "Open central TUI editor for HANDBOOK.md (default)",
          },
          {
            value: "path",
            label: "path",
            description: "Show companion directory, HANDBOOK.md path, HEAD SHA, and interaction count",
          },
          {
            value: "gc",
            label: "gc",
            description: "Delete orphan .branch-memory directories with missing .jsonl files",
          },
          {
            value: "gc preview",
            label: "gc preview",
            description: "Preview orphan .branch-memory directories without deleting",
          },
          {
            value: "help",
            label: "help",
            description: "Show /handbook usage, subcommands, and examples",
          },
        ];

        const filtered = items.filter((item) => item.value.startsWith(trimmedLower));
        return filtered.length > 0 ? filtered : null;
      },
      async handler(args, ctx) {
        const trimmed = args.trim();
        const tokens = trimmed ? trimmed.split(/\s+/) : [];
        const subcommand = (tokens[0] ?? "edit").toLowerCase();

        if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
          ctx.ui.notify(formatHandbookHelpText(), "info");
          return;
        }

        if (subcommand === "gc") {
          const modifier = tokens[1]?.toLowerCase();
          if (modifier && modifier !== "preview" && modifier !== "--dry-run") {
            ctx.ui.notify(`Unknown /handbook gc option "${tokens[1]}". Expected: /handbook gc [preview]`, "warning");
            return;
          }
          const preview = modifier === "preview" || modifier === "--dry-run";
          const sessionDir = ctx.sessionManager.getSessionDir();
          const sessionFile = ctx.sessionManager.getSessionFile();
          if (!preview && !isSessionWritable(sessionFile)) {
            ctx.ui.notify(readOnlySecondaryMessage(sessionFile), "warning");
            return;
          }
          const report = gcOrphanBranchMemoryDirs(sessionDir, { preview, sessionFile });

          if (report.orphans.length === 0) {
            ctx.ui.notify(`No orphan .branch-memory directories found in ${sessionDir}.`, "info");
            return;
          }

          const totalBytes = report.orphans.reduce((sum, o) => sum + o.sizeBytes, 0);
          const lines = [
            preview
              ? `Preview: found ${report.orphans.length} orphan .branch-memory directory(ies) (${formatBytes(totalBytes)}):`
              : `Deleted ${report.deleted.length}/${report.orphans.length} orphan .branch-memory directory(ies) (${formatBytes(totalBytes)}):`,
            ...report.orphans.map((o) => `  - ${o.dirName} (${formatBytes(o.sizeBytes)})`),
          ];
          if (report.errors.length > 0) {
            lines.push(...report.errors.map((e) => `  ! Error removing ${e.dirPath}: ${e.message}`));
          }
          ctx.ui.notify(lines.join("\n"), report.errors.length > 0 ? "warning" : "info");
          return;
        }

        const sessionFile = ctx.sessionManager.getSessionFile();
        if (!sessionFile) {
          ctx.ui.notify(
            "Current session has no persistent session file (--no-session); companion HANDBOOK.md is unavailable.",
            "warning",
          );
          return;
        }

        const paths = getBranchMemoryPaths(sessionFile);

        if (subcommand === "path") {
          const writable = isSessionWritable(sessionFile);
          await flushCompanionGitQueue(paths.companionDir);
          const initialized = isCompanionInitialized(paths.companionDir);
          if (writable) {
            ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE);
            await syncHandbookExternalEditSafely(paths, ctx.sessionManager.getLeafId());
          }
          let headShort = "uninitialized";
          if (writable || initialized) {
            try {
              headShort = await getHeadShortShaAsync(paths.companionDir);
            } catch {
              headShort = "unavailable";
            }
          }
          const index = readMemoryIndex(paths);
          ctx.ui.notify(
            [
              `Companion dir: ${paths.companionDir}`,
              `HANDBOOK.md: ${paths.handbookPath}`,
              `Git HEAD: ${headShort}`,
              `Interactions: ${index.interactions.length}`,
            ].join("\n"),
            "info",
          );
          return;
        }

        if (subcommand === "edit" || subcommand === "") {
          if (!isSessionWritable(sessionFile)) {
            ctx.ui.notify(readOnlySecondaryMessage(sessionFile), "warning");
            return;
          }
          await flushCompanionGitQueue(paths.companionDir);
          ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE);
          await syncHandbookExternalEditSafely(paths, ctx.sessionManager.getLeafId());

          if (ctx.mode !== "tui") {
            ctx.ui.notify(`HANDBOOK.md path: ${paths.handbookPath}`, "info");
            return;
          }

          const initialText = readHandbookContent(paths);
          const savedText = await ctx.ui.custom<string | undefined>(
            (tui, theme, _kb, done) =>
              createHandbookEditorOverlay({
                tui,
                theme,
                initialText,
                maxChars: MAX_HANDBOOK_CHARS,
                onSave: async (nextText) => {
                  const result = await writeHandbookAndCommitAsync(
                    paths,
                    nextText,
                    "handbook: edit via /handbook",
                    ctx.sessionManager.getLeafId(),
                    handbookCache,
                  );
                  if (result.skippedReadOnly || result.status === "skipped_readonly") {
                    throw new Error(readOnlySecondaryMessage(sessionFile));
                  }
                  if (!result.commitSha) {
                    throw new Error(
                      "HANDBOOK.md snapshot was not committed (no commit SHA produced).",
                    );
                  }
                },
                done,
              }),
            {
              overlay: true,
              overlayOptions: {
                width: "85%",
                maxHeight: "82%",
                minWidth: 56,
                margin: 1,
              },
            },
          );

          if (savedText !== undefined) {
            ctx.ui.notify(
              `Saved HANDBOOK.md (${savedText.length}/${MAX_HANDBOOK_CHARS} chars) and committed snapshot.`,
              "info",
            );
          }
          return;
        }

        ctx.ui.notify(
          `Unknown /handbook subcommand "${tokens[0]}". Usage: /handbook [edit | path | gc [preview]]`,
          "warning",
        );
      },
    });
    }
  };
}

export default function branchMemoryExtension(pi: ExtensionAPI): void {
  createBranchMemoryExtension()(pi);
}
