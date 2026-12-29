import { randomUUID } from "crypto";
import { getMessages } from "./i18n/index.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  applyFoldsToMessages,
  applyStubToolResults,
  checkFullFoldGuard,
  validateAndNormalizeCommitRanges,
} from "./fold-engine.ts";
import {
  applyToolRetention,
  clearRetentionKvCache,
  isToolRetentionDisabledByEnv,
} from "./tool-retention.ts";
import {
  buildTemporaryOutlineMessage,
  buildTemporaryWorkingMemoryMessage,
  DEFAULT_WORKING_MEMORY_OPTIONS,
  isT1HousekeepingPreparation,
  WORKING_MEMORY_HIGH_WATER_TOKENS,
} from "./outline.ts";
import {
  applyThinkingEvaporation,
  computeCommitThinkingEvaporationAnchor,
  isThinkingEvaporationEnabled,
} from "./thinking-evaporation.ts";
import {
  analyzeBranch,
  estimateWorkingMemory,
  findArchivableTasks,
  findArchivableSubwaveTasks,
  getCompressibleSlots,
  readBridgeTaskArchiveMetadata,
  type ArchivableTaskCandidate,
} from "./tree-analysis.ts";
import {
  buildTaskArchiveCard,
  formatTaskArchiveLabel,
  readBranchMemoryInteractionRange,
} from "./task-archive.ts";
import {
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_CONTEXT_UNFOLD_CUSTOM_TYPE,
  type ArchiveTaskInput,
  type ArmedState,
  type CommitRangeInput,
  type CommitStubInput,
  type PersistedPhaseState,
  type SelfCompactionOptions,
  type SelfContextFoldData,
  type SelfContextUnfoldData,
  type ToolRetentionOptions,
  type WorkPhase,
} from "./types.ts";
import {
  allocateBreakdownBarCells,
  buildContextBreakdownSnapshot,
  CONTEXT_BREAKDOWN_GLYPHS,
  CONTEXT_BREAKDOWN_SEGMENT_KEYS,
  formatContextBreakdownCompactStatus,
  formatContextBreakdownReport,
  registerSelfCompactionSpi,
  renderBreakdownUnicodeBar,
  resolveBreakdownBarCells,
  SELF_COMPACTION_SPI_SYMBOL,
  type ContextBreakdownOptions,
  type ContextBreakdownSegment,
  type ContextBreakdownSegmentKey,
  type ContextBreakdownSnapshot,
  type SelfCompactionReadOnlySpi,
} from "./context-breakdown.ts";
import {
  applyPhaseNodeNumbering,
  buildPhaseBacklogHint,
  buildPhaseReplacementCommitRange,
  buildPhaseReplacementSummary,
  buildPhaseStatusHudMessage,
  collectHeavyPhaseNodes,
  computePhaseNodeGroups,
  countBranchExternalTurns,
  isContextPhaseControlEnabled,
  isWorkPhase,
  rebuildPhaseStateFromBranch,
  SELF_PHASE_STATE_CUSTOM_TYPE,
  validatePhaseReplacements,
  type PhaseHeavyNodeInfo,
  type PhaseViewNodeInfo,
} from "./phase-control.ts";

export * from "./types.ts";
export {
  allocateBreakdownBarCells,
  buildContextBreakdownSnapshot,
  CONTEXT_BREAKDOWN_GLYPHS,
  CONTEXT_BREAKDOWN_SEGMENT_KEYS,
  formatContextBreakdownCompactStatus,
  formatContextBreakdownReport,
  registerSelfCompactionSpi,
  renderBreakdownUnicodeBar,
  resolveBreakdownBarCells,
  SELF_COMPACTION_SPI_SYMBOL,
  type ContextBreakdownOptions,
  type ContextBreakdownSegment,
  type ContextBreakdownSegmentKey,
  type ContextBreakdownSnapshot,
  type SelfCompactionReadOnlySpi,
};
export {
  applyPhaseNodeNumbering,
  buildPhaseBacklogHint,
  buildPhaseReplacementCommitRange,
  buildPhaseReplacementSummary,
  buildPhaseStatusHudMessage,
  buildPhaseViewNodeMap,
  collectHeavyPhaseNodes,
  computePhaseNodeGroups,
  countBranchExternalTurns,
  formatElapsedDuration,
  formatHeavyPhaseNodeIndex,
  formatPhaseStatusHud,
  PHASE_HEAVY_NODE_MAX_ITEMS,
  PHASE_HEAVY_NODE_MIN_CHARS,
  isContextPhaseControlEnabled,
  isPhaseReplacementLabel,
  isPhaseStatusHudMessage,
  isWorkPhase,
  PHASE_REPLACEMENT_LABEL_PREFIX,
  PHASE_STATUS_HUD_PREFIX,
  rebuildPhaseStateFromBranch,
  SELF_PHASE_STATE_CUSTOM_TYPE,
  validatePhaseReplacements,
  WORK_PHASES,
  type PhaseHeavyNodeInfo,
  type PhaseNodeBuildOptions,
  type PhaseReplacementInput,
  type PhaseReplacementValidationResult,
  type PhaseViewNodeGroup,
  type PhaseViewNodeInfo,
} from "./phase-control.ts";
export {
  analyzeBranch,
  estimateMessageTokens,
  estimateTextTokens,
  estimateWorkingMemory,
  extractRealUsageTokens,
  findActiveTaskStartSlotIndex,
  findArchivableTasks,
  findArchivableSubwaveTasks,
  formatToolCallCompact,
  getCompressibleSlots,
  HEAVY_OUTPUT_MIN_CHARS,
  IMAGE_TOKEN_ESTIMATE,
  isIgnoredHoldQueueEntry,
  readBridgeTaskArchiveMetadata,
  resolveActiveFolds,
  type ArchivableTaskCandidate,
  type ArchivableTaskScanOptions,
  type TaskArchiveMetadataLike,
} from "./tree-analysis.ts";
export {
  BRANCH_MEMORY_SPI_SYMBOL,
  buildTaskArchiveCard,
  formatTaskArchiveLabel,
  isTaskArchiveLabel,
  readBranchMemoryInteractionRange,
  type BranchMemoryRangeLookupInput,
  type BranchMemoryRangeLookupResult,
} from "./task-archive.ts";
export {
  applyThinkingEvaporation,
  computeCommitThinkingEvaporationAnchor,
  DEFAULT_KEEP_RECENT_ASSISTANT_TURNS,
  findActiveTaskStartMessageIndex,
  isThinkingEvaporationDisabledByEnv,
  isThinkingEvaporationEnabled,
  resolveKeepRecentAssistantTurns,
  stripThinkingBlocksFromAssistantMessage,
  type ThinkingEvaporationResult,
} from "./thinking-evaporation.ts";
export {
  buildSessionTreeOutlineText,
  buildTemporaryOutlineMessage,
  buildTemporaryWorkingMemoryMessage,
  DEFAULT_WORKING_MEMORY_OPTIONS,
  formatWorkingMemoryLine,
  HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX,
  isT1HousekeepingPreparation,
  WORKING_MEMORY_HIGH_WATER_TOKENS,
} from "./outline.ts";
export {
  applyFoldsToMessages,
  applyStubToolResults,
  checkFullFoldGuard,
  createFoldSummaryMessage,
  formatFoldedRangeSummary,
  validateAndNormalizeCommitRanges,
} from "./fold-engine.ts";
export {
  applyToolRetention,
  classifyToolResult,
  clearRetentionKvCache,
  computeBranchRetentionSavings,
  DEFAULT_CONTROL_TOOL_NAMES,
  DEFAULT_CONTROL_TOOL_PREFIXES,
  DEFAULT_EPHEMERAL_TOOL_NAMES,
  extractLineSnippets,
  extractPayloadText,
  extractVisibleAssistantText,
  formatTierACompactedText,
  formatTierARetainedText,
  getControlToolNames,
  getControlToolPrefixes,
  getEphemeralToolNames,
  getRetentionKvCacheKey,
  getRetentionKvCacheStats,
  getSyntheticUserPrefixes,
  isExternalUserMessage,
  isSyntheticUserMessage,
  isToolRetentionDisabledByEnv,
  matchesDirective,
  parseLineRanges,
  parseRetainDirectives,
  RETENTION_KV_MAX_ENTRIES_PER_SESSION,
  RETENTION_KV_MAX_SESSIONS,
  shouldKeepTierAGrace,
  SYNTHETIC_USER_HEADER_PATTERNS,
  SYNTHETIC_USER_PREFIXES,
  TIER_A_MIN_CHARS,
} from "./tool-retention.ts";

const DEFAULT_MAX_COMMIT_ATTEMPTS = 2;
export const STAGE2_TOOL_GATE_REASON = getMessages().stage2ToolGateReason;

/**
 * Pure mechanism switch: when the environment flag is `1` or `true`
 * (ignoring surrounding whitespace and case), the extension stays fully inert.
 */
export function isSelfCompactionDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.PI_SELF_COMPACTION_DISABLED;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

const SOFT_SUMMARY_HINT = getMessages().summarySoftStructure;
const SOFT_ARCHIVE_HINT = getMessages().archiveTasksSoftStructure;

const CompactPrepareParams = Type.Object({
  induction: Type.String({
    minLength: 1,
    description:
      "Natural-language induction of which earlier phases/topics should be compacted, what noise/trial-and-error can be discarded, and what key facts, file paths, or conclusions must be preserved.",
  }),
  currentGoal: Type.Optional(
    Type.String({
      description:
        "Current task goal or next step being pursued, used to keep relevant details intact.",
    }),
  ),
});

const CompactCommitStubSchema = Type.Object({
  entryId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Entry ID of a closed toolResult whose payload is replaced in place. Optional when tail or toolCallId is given.",
    }),
  ),
  tail: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        "1-based index counting backward among eligible closed non-control toolResults (1 = newest closed non-control toolResult). Enables tail stubbing without compact_prepare.",
    }),
  ),
  toolCallId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Exact toolCallId of a closed non-control toolResult to locate and stub. Enables targeted stubbing without compact_prepare.",
    }),
  ),
  toolName: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Optional safety guard: when provided, must exactly match the target toolResult's toolName or the stub is rejected.",
    }),
  ),
  summary: Type.String({
    minLength: 1,
    description: `Non-empty replacement summary for this tool result payload. ${SOFT_SUMMARY_HINT}`,
  }),
  label: Type.Optional(
    Type.String({ description: "Optional concise label shown in the stub header." }),
  ),
});

const CompactCommitRangeSchema = Type.Object({
  startId: Type.String({
    minLength: 1,
    description: "Starting entry ID of the historical range to fold (from [Session Tree Outline]).",
  }),
  endId: Type.String({
    minLength: 1,
    description: "Ending entry ID of the historical range to fold (from [Session Tree Outline]).",
  }),
  summary: Type.String({
    minLength: 1,
    description: `Self-contained replacement summary preserving key conclusions, file paths, commands, and decisions from this range. ${SOFT_SUMMARY_HINT}`,
  }),
  label: Type.Optional(
    Type.String({
      description: "Optional concise label for this folded block.",
    }),
  ),
});

const CompactCommitArchiveTaskSchema = Type.Object({
  taskId: Type.String({
    minLength: 1,
    description:
      "Terminal historical task ID from the [Working Memory] archivable list (e.g. T-ABC123).",
  }),
  status: Type.Optional(
    Type.String({
      description: "Final task status such as completed, failed, or cancelled.",
    }),
  ),
  artifacts: Type.Array(Type.String({ minLength: 1 }), {
    description: `Concrete artifacts produced by the task (paths, commits, reports). ${SOFT_ARCHIVE_HINT}`,
  }),
  keyDecisions: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: `Key decisions worth preserving in the archive card. ${SOFT_ARCHIVE_HINT}`,
    }),
  ),
  residualRisks: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: `Residual risks or follow-ups worth preserving in the archive card. ${SOFT_ARCHIVE_HINT}`,
    }),
  ),
});

const CompactCommitParams = Type.Object({
  ranges: Type.Optional(
    Type.Array(CompactCommitRangeSchema, {
      description:
        "Non-overlapping historical [startId..endId] ranges to fold. Requires a prior compact_prepare call (Stage 2). Omit when using unarmed tail stubToolResults or archiveTasks.",
    }),
  ),
  stubToolResults: Type.Optional(
    Type.Array(CompactCommitStubSchema, {
      description:
        "In-place tool-result stubs (each requires summary and at least one of entryId, tail, or toolCallId). When passed alone without ranges and while unarmed, runs immediately without compact_prepare.",
    }),
  ),
  archiveTasks: Type.Optional(
    Type.Array(CompactCommitArchiveTaskSchema, {
      description:
        `M10.6 structured task archive: archive one or more terminal historical tasks into fixed-schema archive cards with welded session/branch-memory/bridge indexes. When passed without ranges, runs immediately WITHOUT compact_prepare or Stage 2 lock (parallel tools allowed in the same turn). ${SOFT_ARCHIVE_HINT}`,
    }),
  ),
  allowFullFold: Type.Optional(
    Type.Boolean({
      description: "Explicitly override the one-shot mass-fold guard after a soft rejection.",
    }),
  ),
  cancel: Type.Optional(
    Type.Boolean({
      description: "Set true to cancel self-compaction and immediately unmount the temporary Session Tree Outline.",
    }),
  ),
});

const PhaseTransitionParams = Type.Object({
  phase: Type.Union(
    [Type.Literal("reflect_plan"), Type.Literal("execute"), Type.Literal("verify")],
    {
      description:
        "Target work phase: reflect_plan (analysis/reflection/planning), execute (execution), or verify (acceptance checks).",
    },
  ),
  reason: Type.Optional(
    Type.String({
      description: "Optional concise reason for this phase switch (e.g. backtracking after a detour, reworking after verify).",
    }),
  ),
  replacements: Type.Optional(
    Type.Array(
      Type.Object({
        startNode: Type.Integer({
          minimum: 1,
          description:
            "1-based inclusive start view node number from the [#k] projection (visible_nodes=#1..#N in [Phase Status]).",
        }),
        endNode: Type.Integer({
          minimum: 1,
          description: "1-based inclusive end view node number (startNode <= endNode).",
        }),
        summary: Type.Optional(
          Type.String({
            description: `Optional concise summary appended after the auto-generated objective operation log and memory pointers. ${SOFT_SUMMARY_HINT}`,
          }),
        ),
      }),
      {
        description:
          "Optional mutually non-overlapping view node intervals [startNode..endNode] to replace with objective operation logs + entryId/int-* pointers. On EVERY phase switch, review and prune completed task history or detour nodes from the current task. Ranges touching the active task goal header, protected current-turn tail, or unclosed tool calls are rejected atomically without side effects.",
      },
    ),
  ),
});

function formatStatusReport(
  ctx: ExtensionContext,
  armedState: ArmedState | null,
  protectedTailSteps: number,
  toolRetention?: ToolRetentionOptions,
): string {
  const analysis = analyzeBranch(ctx.sessionManager, armedState?.protectedFromEntryId, {
    protectedTailSteps,
    ...toolRetention,
  });
  const msg = getMessages();
  const lines: string[] = [];

  lines.push(msg.statusHeader);
  lines.push(msg.statusArmed(Boolean(armedState), armedState?.remainingAttempts ?? 0));
  lines.push(msg.statusActiveBatches(analysis.activeBatches.length));
  lines.push(msg.statusEffectiveFolds(analysis.effectiveRanges.length));
  lines.push(msg.statusInPlaceStubs(analysis.activeStubToolResults.length));

  const snapshot = buildContextBreakdownSnapshot(ctx.sessionManager, {
    analysis,
    contextWindow: ctx.model?.contextWindow,
    protectedTailSteps,
    toolRetention,
  });
  const uiWidth = (ctx.ui as { terminal?: { columns?: number } } | undefined)?.terminal?.columns;
  lines.push(formatContextBreakdownReport(snapshot, { width: uiWidth }));

  if (analysis.effectiveRanges.length > 0) {
    let totalOriginalTokens = 0;
    let totalSummaryTokens = 0;
    lines.push(msg.statusFoldedRanges);
    for (const r of analysis.effectiveRanges) {
      totalOriginalTokens += r.originalTokens;
      totalSummaryTokens += r.summaryTokens;
      const saved = Math.max(0, r.originalTokens - r.summaryTokens);
      const labelPart = r.label ? ` "${r.label}"` : "";
      lines.push(
        `  * [${r.batchId}] ${r.startId}..${r.endId}${labelPart} (${r.originalEntryCount} entries, ~${r.originalTokens} -> ~${r.summaryTokens} tok, saved ~${saved} tok)`,
      );
    }
    lines.push(
      msg.statusEstimatedTotalSaved(
        Math.max(0, totalOriginalTokens - totalSummaryTokens),
        totalOriginalTokens,
        totalSummaryTokens,
      ),
    );
  }

  return lines.join("\n");
}

function formatHelpText(): string {
  return getMessages().helpText;
}

export function createSelfCompactionExtension(options: SelfCompactionOptions = {}): (pi: ExtensionAPI) => void {
  const workingMemoryOptions = {
    ...DEFAULT_WORKING_MEMORY_OPTIONS,
    ...(options.workingMemory ?? {}),
  };
  const protectedTailSteps =
    typeof options.protectedTailSteps === "number" && Number.isFinite(options.protectedTailSteps) && options.protectedTailSteps > 0
      ? Math.floor(options.protectedTailSteps)
      : 4;

  const phaseControlEnabled = isContextPhaseControlEnabled(options);

  return function selfCompactionExtension(pi: ExtensionAPI): void {
  const selfCompactionDisabled = isSelfCompactionDisabledByEnv();
  const toolRetentionDisabled = isToolRetentionDisabledByEnv();

  if (selfCompactionDisabled && toolRetentionDisabled) {
    return;
  }

  if (selfCompactionDisabled) {
    // Self-compaction is disabled by env, but tool retention is NOT disabled:
    // Register ONLY the single lightweight context hook for tool retention (0 tools, 0 commands, 0 lifecycle hooks).
    pi.on("context", (event, ctx) => {
      const sessionKey =
        typeof ctx.sessionManager?.getSessionId === "function"
          ? ctx.sessionManager.getSessionId()
          : undefined;
      const retentionResult = applyToolRetention(event.messages, {
        sessionKey,
        ...options.toolRetention,
      });
      if (retentionResult.appliedCount === 0) {
        return undefined;
      }
      return { messages: retentionResult.messages };
    });
    return;
  }

  let armedState: ArmedState | null = null;
  let activeSessionManager: ExtensionContext["sessionManager"] | undefined;
  let activeContextWindow: number | undefined;
  let disposeSpi: (() => void) | undefined;

  const clearArmedState = (): void => {
    armedState = null;
  };

  const trackActiveContext = (ctx: ExtensionContext): void => {
    activeSessionManager = ctx.sessionManager;
    activeContextWindow = ctx.model?.contextWindow;
  };

  const ensureSpiRegistered = (): void => {
    if (disposeSpi) return;
    disposeSpi = registerSelfCompactionSpi(() => ({
      sessionManager: activeSessionManager,
      contextWindow: activeContextWindow,
      protectedTailSteps,
      toolRetention: activeSessionManager
        ? { sessionKey: activeSessionManager.getSessionId?.(), ...options.toolRetention }
        : options.toolRetention,
      lockedProtectedFromEntryId: armedState?.protectedFromEntryId,
    }));
  };

  const updateCompactStatus = (ctx: ExtensionContext, analysis?: ReturnType<typeof analyzeBranch>): void => {
    const ui = ctx.ui as
      | { setStatus?: (key: string, text: string | undefined) => void; terminal?: { columns?: number } }
      | undefined;
    if (!ui || typeof ui.setStatus !== "function") return;
    try {
      const snapshot = buildContextBreakdownSnapshot(ctx.sessionManager, {
        analysis,
        contextWindow: ctx.model?.contextWindow,
        protectedTailSteps,
        toolRetention: {
          sessionKey: ctx.sessionManager.getSessionId?.(),
          ...options.toolRetention,
        },
        lockedProtectedFromEntryId: armedState?.protectedFromEntryId,
      });
      const width = typeof ui.terminal?.columns === "number" ? ui.terminal.columns : undefined;
      ui.setStatus("self-compaction", formatContextBreakdownCompactStatus(snapshot, { width }));
    } catch {
      // Status bar update is best-effort and must never interrupt context projection.
    }
  };

  const clearCompactStatus = (ctx: ExtensionContext): void => {
    const ui = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
    if (!ui || typeof ui.setStatus !== "function") return;
    try {
      ui.setStatus("self-compaction", undefined);
    } catch {
      // Ignore cleanup errors.
    }
  };

  ensureSpiRegistered();

  const resolveSessionKey = (ctx: unknown): string | undefined => {
    const sessionManager = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)
      ?.sessionManager;
    if (sessionManager && typeof sessionManager.getSessionId === "function") {
      return sessionManager.getSessionId();
    }
    return undefined;
  };

  const retentionOptionsFor = (ctx: unknown): ToolRetentionOptions => ({
    sessionKey: resolveSessionKey(ctx),
    ...options.toolRetention,
  });

  const clearSessionRetentionCache = (ctx: unknown): void => {
    const resolved = resolveSessionKey(ctx);
    const configured = options.toolRetention?.sessionKey;
    if (resolved && configured && resolved !== configured) {
      clearRetentionKvCache(resolved);
      clearRetentionKvCache(configured);
      return;
    }
    clearRetentionKvCache(resolved ?? configured);
  };

  /**
   * M10.6: unarmed structured task archive fast path.
   * Never engages compact_prepare or the Stage 2 tool lock, so it can run in the
   * same turn as business tools (e.g. delegate_task).
   */
  const runArchiveTasksFastPath = (
    archiveInputs: ArchiveTaskInput[],
    ctx: ExtensionContext,
  ): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean } => {
    const analysis = analyzeBranch(ctx.sessionManager, undefined, {
      protectedTailSteps,
      ...options.toolRetention,
    });
    const retentionOptions = retentionOptionsFor(ctx);
    const historical = findArchivableTasks(analysis, { retentionOptions });
    const subwaves = findArchivableSubwaveTasks(analysis, { retentionOptions });

    // Combine both historical tasks and in-flight subwaves
    const archivable: ArchivableTaskCandidate[] = [...historical, ...subwaves];

    const archivableById = new Map<string, ArchivableTaskCandidate>();
    const archivableByLowerId = new Map<string, ArchivableTaskCandidate>();

    for (const task of archivable) {
      if (!archivableById.has(task.taskId)) archivableById.set(task.taskId, task);
      archivableByLowerId.set(task.taskId.toLowerCase(), task);
      if (task.kind === "subwave" && task.memberTaskIds) {
        for (const memberId of task.memberTaskIds) {
          if (!archivableById.has(memberId)) archivableById.set(memberId, task);
          archivableByLowerId.set(memberId.toLowerCase(), task);
        }
      }
    }

    const errors: string[] = [];
    const seenTaskIds = new Set<string>();
    const picked: Array<{ task: ArchivableTaskCandidate; input: ArchiveTaskInput }> = [];
    for (let idx = 0; idx < archiveInputs.length; idx++) {
      const item = archiveInputs[idx];
      const tag = `archiveTasks[${idx}]`;
      const taskId = typeof item?.taskId === "string" ? item.taskId.trim() : "";
      if (!taskId) {
        errors.push(`${tag}: taskId must be a non-empty string.`);
        continue;
      }
      const candidate =
        archivableById.get(taskId) ?? archivableByLowerId.get(taskId.toLowerCase());
      if (!candidate) {
        errors.push(
          `${tag}: task "${taskId}" is not an unfolded terminal historical task on this branch (it may be active, already folded, or missing).`,
        );
        continue;
      }
      const dedupeKey = candidate.taskId.toLowerCase();
      if (seenTaskIds.has(dedupeKey)) {
        errors.push(`${tag}: duplicate archiveTasks entry for task "${candidate.taskId}".`);
        continue;
      }
      seenTaskIds.add(dedupeKey);
      picked.push({ task: candidate, input: item });
    }

    if (errors.length > 0) {
      return {
        content: [
          {
            type: "text",
            text: [
              "Error: `archiveTasks` validation failed. No context changes were made, compaction was not armed, and no Stage 2 lock was engaged:",
              ...errors.map((err) => `- ${err}`),
            ].join("\n"),
          },
        ],
        details: { committed: false, reason: "validation_failed", errors, armed: false },
        isError: true,
      };
    }

    const rawRanges: CommitRangeInput[] = [];
    const archiveDetails: Array<Record<string, unknown>> = [];
    for (const { task, input } of picked) {
      const entryIds: string[] = [];
      for (let i = task.startIndex; i <= task.endIndex; i++) {
        const slot = analysis.slots[i];
        if (slot?.entry.id) entryIds.push(slot.entry.id);
      }
      const branchMemory = readBranchMemoryInteractionRange({
        startEntryId: task.startEntryId,
        endEntryId: task.endEntryId,
        entryIds,
      });
      const metadata = readBridgeTaskArchiveMetadata(task.taskId);
      const entryCount = task.endIndex - task.startIndex + 1;
      const summary = buildTaskArchiveCard({ task, input, entryCount, branchMemory, metadata });
      rawRanges.push({
        startId: task.startEntryId,
        endId: task.endEntryId,
        summary,
        label: formatTaskArchiveLabel(task.taskId),
      });
      archiveDetails.push({
        taskId: task.taskId,
        startEntryId: task.startEntryId,
        endEntryId: task.endEntryId,
        entryCount,
        estimatedTokens: task.estimatedTokens,
        ...(branchMemory
          ? {
              branchMemoryRange: {
                startInteractionId: branchMemory.startInteractionId,
                endInteractionId: branchMemory.endInteractionId,
                interactionIds: branchMemory.interactionIds,
              },
            }
          : {}),
        ...(metadata
          ? {
              bridgeStatus: metadata.status,
              subworkerCount: metadata.subworkers?.length ?? 0,
            }
          : {}),
      });
    }

    const validation = validateAndNormalizeCommitRanges(analysis, rawRanges, []);
    if (!validation.ok) {
      return {
        content: [
          {
            type: "text",
            text: [
              "Error: `archiveTasks` range validation failed. No context changes were made:",
              ...validation.errors.map((err) => `- ${err}`),
            ].join("\n"),
          },
        ],
        details: {
          committed: false,
          reason: "range_validation_failed",
          errors: validation.errors,
          armed: false,
        },
        isError: true,
      };
    }

    const beforeSnapshot = estimateWorkingMemory(
      ctx.sessionManager,
      analysis,
      ctx.model?.contextWindow,
      retentionOptions,
    );
    const beforeContextTokens = beforeSnapshot.estimatedTokens;
    const totalSavedTokens = validation.estimatedSavedTokens;
    const afterContextTokens = Math.max(0, beforeContextTokens - totalSavedTokens);

    const batchId = `fold-${randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const thinkingEvaporation = isThinkingEvaporationEnabled(options.thinkingEvaporation)
      ? computeCommitThinkingEvaporationAnchor(analysis, {
          keepRecentAssistantTurns: options.thinkingEvaporation?.keepRecentAssistantTurns,
          toolRetention: retentionOptions,
        })
      : undefined;
    // M10.6: archive cards keep version 2 + non-empty ranges and never set stubOnly,
    // so enhanced-tree physical prune strips the archived entries at the idle boundary.
    const foldData: SelfContextFoldData = {
      version: 2,
      batchId,
      createdAt,
      induction: `Structured task archive: ${picked.map((p) => p.task.taskId).join(", ")}`,
      ranges: validation.normalizedRanges,
      ...(thinkingEvaporation ? { thinkingEvaporation } : {}),
    };
    pi.appendEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, foldData);
    if (armedState) clearArmedState();

    const archivedTaskIds = picked.map((p) => p.task.taskId).join(", ");
    const receiptLines: string[] = [
      `[Self-Compaction Brief] batch=${batchId}`,
      `- Archived: ${picked.length} task(s) (${archivedTaskIds}) into ${validation.normalizedRanges.length} structured archive card(s), ${validation.totalOriginalEntries} entries folded`,
      `- Context: ~${beforeContextTokens} -> ~${afterContextTokens} tokens (freed ~${totalSavedTokens} tokens)`,
      getMessages().receiptArchiveTasksNext,
    ];

    return {
      content: [{ type: "text", text: receiptLines.join("\n") }],
      details: {
        committed: true,
        batchId,
        fastPath: "archive-tasks",
        armed: false,
        archiveTasks: archiveDetails,
        ranges: validation.normalizedRanges,
        snappedNotes: validation.snappedNotes,
        totalOriginalEntries: validation.totalOriginalEntries,
        totalOriginalTokens: validation.totalOriginalTokens,
        totalSummaryTokens: validation.totalSummaryTokens,
        estimatedSavedTokens: validation.estimatedSavedTokens,
        ...(thinkingEvaporation ? { thinkingEvaporation } : {}),
        beforeContextTokens,
        afterContextTokens,
      },
    };
  };

  // Stage 1 Tool: compact_prepare
  pi.registerTool({
    name: "compact_prepare",
    label: "Compact Prepare",
    description:
      "Stage 1 of selective self-compaction: call ALONE (never batched with other tools) to state which earlier phases/noise to fold and what conclusions to preserve. Immediately mounts a temporary [Session Tree Outline] on the next step and locks all tools except compact_commit until committed or cancelled.",
    promptSnippet:
      "Stage 1 of selective self-compaction: call alone with a natural-language induction to mount [Session Tree Outline] for compact_commit.",
    promptGuidelines: [
      "Always call compact_prepare ALONE without batching other tools in the same turn; once armed, Stage 2 blocks every tool except compact_commit.",
      "After compact_commit returns [Self-Compaction Brief] for a regular task fold, all tools unlock immediately—continue calling task tools in the same turn; during t1 settlement housekeeping, follow the housekeeping Next instruction to return quietly to idle.",
      "Pass ranges to compact_commit only after compact_prepare; tail-only stubToolResults (using tail or toolCallId without ranges) can be committed directly without compact_prepare.",
    ],
    parameters: CompactPrepareParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const induction = params.induction.trim();
      const currentGoal = params.currentGoal?.trim() || undefined;

      if (!induction) {
        return {
          content: [{ type: "text", text: "Error: `induction` must be a non-empty natural-language summary of what to compact and what to preserve." }],
          details: { armed: false, reason: "empty_induction" },
          isError: true,
        };
      }

      const analysis = analyzeBranch(ctx.sessionManager, undefined, {
        protectedTailSteps,
        ...options.toolRetention,
      });
      const compressible = getCompressibleSlots(analysis);

      if (compressible.length === 0 || !analysis.protectedFromEntryId) {
        clearArmedState();
        return {
          content: [
            {
              type: "text",
              text: "No compressible historical entries exist before the current active turn. Context is too short to self-compact; continue your task directly.",
            },
          ],
          details: {
            armed: false,
            reason: "no_compressible_entries",
            totalSlots: analysis.slots.length,
          },
        };
      }

      armedState = {
        armed: true,
        induction,
        currentGoal,
        protectedFromEntryId: analysis.protectedFromEntryId,
        remainingAttempts: DEFAULT_MAX_COMMIT_ATTEMPTS,
        armedAt: new Date().toISOString(),
      };

      const firstCompressibleId = compressible[0].entry.id;
      const lastCompressibleId = compressible[compressible.length - 1].entry.id;

      return {
        content: [
          {
            type: "text",
            text: [
              "Stage 1 induction recorded. Self-compaction is now ARMED.",
              `Compressible history window: ${firstCompressibleId} .. ${lastCompressibleId} (${compressible.length} entries before protected active-turn start ${analysis.protectedFromEntryId}).`,
              "On the next request, a temporary [Session Tree Outline] will be mounted at the end of context (not written to disk).",
              "Review that outline against your induction and call `compact_commit` with all non-overlapping `[startId..endId]` ranges and replacement summaries (or call `compact_commit({ cancel: true })` to abort).",
            ].join("\n"),
          },
        ],
        details: {
          armed: true,
          protectedFromEntryId: analysis.protectedFromEntryId,
          compressibleCount: compressible.length,
          firstCompressibleId,
          lastCompressibleId,
          remainingAttempts: armedState.remainingAttempts,
        },
      };
    },
  });

  // Stage 2 Tool: compact_commit (also exposes the B1 unarmed tail-stub fast path)
  pi.registerTool({
    name: "compact_commit",
    label: "Compact Commit",
    description:
      "Self-compaction commit with three modes: (1) Range folding via `ranges` — requires a prior `compact_prepare` call (Stage 2 locks other tools until commit/cancel; after [Self-Compaction Brief] immediately continue your task, except during settlement housekeeping which returns quietly to idle). (2) Unarmed tail light stubbing via ONLY `stubToolResults` (each item with `tail` 1-based from newest closed toolResult or `toolCallId`, plus `summary`, optional `toolName` guard; `entryId` also supported) and NO `ranges` — works immediately WITHOUT `compact_prepare`, never engages the Stage 2 lock (parallel business tools allowed in the same turn), and never writes `thinkingEvaporation` so the prefix KV-cache stays 100% intact. (3) Unarmed structured task archiving via `archiveTasks` and NO `ranges` — archives terminal historical tasks listed in [Working Memory] `archivable=[...]` into fixed-schema archive cards with welded session/branch-memory/bridge indexes; works WITHOUT `compact_prepare`, never engages the Stage 2 lock, writes version 2 non-empty ranges (never stubOnly) so physical prune runs at the next idle boundary.",
    promptSnippet:
      "Commit self-compaction: `ranges` requires prior `compact_prepare`; tail-only `stubToolResults` (`tail`/`toolCallId`) and `archiveTasks` (terminal historical tasks) run directly without `compact_prepare` or Stage 2 lock.",
    parameters: CompactCommitParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawRanges = (Array.isArray(params.ranges) ? params.ranges : []) as CommitRangeInput[];
      const rawStubs = (Array.isArray(params.stubToolResults) ? params.stubToolResults : []) as CommitStubInput[];
      const rawArchiveTasks = (Array.isArray(params.archiveTasks) ? params.archiveTasks : []) as ArchiveTaskInput[];

      // M10.6 fast path: archiveTasks without ranges — no compact_prepare, no Stage 2 lock.
      if (params.cancel !== true && rawRanges.length === 0 && rawArchiveTasks.length > 0) {
        if (rawStubs.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: "Error: `archiveTasks` cannot be combined with `stubToolResults` in the same call. Commit them separately.",
              },
            ],
            details: { committed: false, reason: "archive_conflict", armed: false },
            isError: true,
          };
        }
        return runArchiveTasksFastPath(rawArchiveTasks, ctx);
      }

      // B1 fast path: unarmed, non-cancel, no ranges, non-empty stubToolResults.
      // No armedState, no Stage 2 tool lock, and strictly no thinkingEvaporation anchor.
      const isUnarmedTailStubFastPath =
        !armedState &&
        params.cancel !== true &&
        rawRanges.length === 0 &&
        rawStubs.length > 0;

      if (isUnarmedTailStubFastPath) {
        const fastAnalysis = analyzeBranch(ctx.sessionManager, undefined, {
          protectedTailSteps,
          ...options.toolRetention,
        });
        const fastValidation = validateAndNormalizeCommitRanges(fastAnalysis, [], rawStubs, {
          allowTailStubs: true,
        });

        if (!fastValidation.ok || fastValidation.normalizedStubs.length === 0) {
          const errors = fastValidation.ok
            ? ["No eligible closed non-control toolResult resolved for stubbing."]
            : fastValidation.errors;
          return {
            content: [
              {
                type: "text",
                text: [
                  "Error: tail `compact_commit` stubToolResults validation failed. No context changes were made, compaction was not armed, and no Stage 2 lock was engaged:",
                  ...errors.map((err) => `- ${err}`),
                ].join("\n"),
              },
            ],
            details: {
              committed: false,
              reason: "validation_failed",
              errors,
              armed: false,
            },
            isError: true,
          };
        }

        const beforeSnapshot = estimateWorkingMemory(
          ctx.sessionManager,
          fastAnalysis,
          ctx.model?.contextWindow,
          retentionOptionsFor(ctx),
        );
        const beforeContextTokens = beforeSnapshot.estimatedTokens;
        const totalSavedTokens = fastValidation.stubSavedTokens;
        const afterContextTokens = Math.max(0, beforeContextTokens - totalSavedTokens);
        const isT1Housekeeping = isT1HousekeepingPreparation(fastAnalysis, null);

        const batchId = `fold-${randomUUID().slice(0, 8)}`;
        const createdAt = new Date().toISOString();
        // KV-cache red line: tail light stubs MUST NOT write thinkingEvaporation.
        const foldData: SelfContextFoldData = {
          version: 2,
          batchId,
          createdAt,
          induction: "Unarmed tail tool-result light stub",
          ranges: [],
          stubToolResults: fastValidation.normalizedStubs,
          stubOnly: true,
        };

        pi.appendEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, foldData);

        const receiptLines: string[] = [
          `[Self-Compaction Brief] batch=${batchId}`,
          `- Folded: 0 range(s) (), 0 entries -> 0 summary block(s) + ${fastValidation.normalizedStubs.length} in-place stub(s)`,
          `- Context: ~${beforeContextTokens} -> ~${afterContextTokens} tokens (freed ~${totalSavedTokens} tokens)`,
          isT1Housekeeping
            ? getMessages().receiptHousekeepingFastPath
            : "- Next: Tail tool-result stubs applied without compact_prepare or Stage 2 lock (prefix KV-cache preserved; no thinkingEvaporation written). Continue executing your current task immediately.",
        ];

        return {
          content: [{ type: "text", text: receiptLines.join("\n") }],
          details: {
            committed: true,
            batchId,
            fastPath: "tail-stub",
            stubOnly: true,
            armed: false,
            housekeeping: isT1Housekeeping,
            ranges: [],
            snappedNotes: [],
            totalOriginalEntries: 0,
            totalOriginalTokens: 0,
            totalSummaryTokens: 0,
            estimatedSavedTokens: 0,
            stubToolResults: fastValidation.normalizedStubs,
            stubSavedTokens: fastValidation.stubSavedTokens,
            beforeContextTokens,
            afterContextTokens,
          },
        };
      }

      if (!armedState) {
        return {
          content: [
            {
              type: "text",
              text: "Error: Self-compaction is not armed. Passing `ranges` requires calling `compact_prepare` first to provide your natural-language induction and mount the temporary [Session Tree Outline] before calling `compact_commit`. (Tail-only `stubToolResults` with `tail` or `toolCallId` and no `ranges` may be committed without `compact_prepare`.)",
            },
          ],
          details: { committed: false, reason: "not_armed" },
          isError: true,
        };
      }

      if (params.cancel === true) {
        clearArmedState();
        return {
          content: [
            {
              type: "text",
              text: "Self-compaction cancelled. Temporary [Session Tree Outline] has been unmounted and no context changes were made.",
            },
          ],
          details: { committed: false, cancelled: true },
        };
      }

      const analysis = analyzeBranch(ctx.sessionManager, armedState.protectedFromEntryId, {
        protectedTailSteps,
        ...options.toolRetention,
      });
      const validation = validateAndNormalizeCommitRanges(analysis, rawRanges, rawStubs);

      if (!validation.ok) {
        const remainingBefore = armedState.remainingAttempts;
        if (remainingBefore > 1) {
          armedState = {
            ...armedState,
            remainingAttempts: remainingBefore - 1,
          };
          return {
            content: [
              {
                type: "text",
                text: [
                  "Error: `compact_commit` validation failed. Please fix the issues below and retry (1 attempt remaining), or call `compact_commit({ cancel: true })`:",
                  ...validation.errors.map((err) => `- ${err}`),
                ].join("\n"),
              },
            ],
            details: {
              committed: false,
              errors: validation.errors,
              remainingAttempts: armedState.remainingAttempts,
              disarmed: false,
            },
            isError: true,
          };
        }

        clearArmedState();
        return {
          content: [
            {
              type: "text",
              text: [
                "Error: `compact_commit` validation failed and maximum retry attempts were exhausted. Self-compaction has been automatically disarmed and the temporary [Session Tree Outline] unmounted.",
                ...validation.errors.map((err) => `- ${err}`),
              ].join("\n"),
            },
          ],
          details: {
            committed: false,
            errors: validation.errors,
            remainingAttempts: 0,
            disarmed: true,
          },
          isError: true,
        };
      }

      // One-shot mass-fold guard: never consumes the arm and never exhausts attempts.
      const guard = checkFullFoldGuard(
        analysis,
        validation.normalizedRanges,
        params.allowFullFold === true,
      );
      if (guard.triggered && armedState.softRejectedOnce !== true) {
        armedState = { ...armedState, softRejectedOnce: true };
        return {
          content: [
            {
              type: "text",
              text: [
                "Soft rejection — this commit was NOT applied (self-compaction stays armed; no attempt consumed):",
                guard.message ?? "",
                "Revise with split ranges, a preserved [ANCHOR], stubToolResults, or allowFullFold: true.",
              ].join("\n"),
            },
          ],
          details: {
            committed: false,
            softRejected: true,
            reason: guard.reason,
            coveragePercent: guard.coveragePercent,
            suggestedAnchorIds: guard.survivingAnchors,
            remainingAttempts: armedState.remainingAttempts,
            disarmed: false,
          },
          isError: true,
        };
      }

      const beforeSnapshot = estimateWorkingMemory(
        ctx.sessionManager,
        analysis,
        ctx.model?.contextWindow,
        retentionOptionsFor(ctx),
      );
      const beforeContextTokens = beforeSnapshot.estimatedTokens;
      const totalSavedTokens = validation.estimatedSavedTokens + validation.stubSavedTokens;
      const afterContextTokens = Math.max(0, beforeContextTokens - totalSavedTokens);
      const goalForNext = armedState.currentGoal;

      const batchId = `fold-${randomUUID().slice(0, 8)}`;
      const createdAt = new Date().toISOString();
      const hasStubs = validation.normalizedStubs.length > 0;
      const thinkingEvaporation = isThinkingEvaporationEnabled(options.thinkingEvaporation)
        ? computeCommitThinkingEvaporationAnchor(analysis, {
            keepRecentAssistantTurns: options.thinkingEvaporation?.keepRecentAssistantTurns,
            toolRetention: retentionOptionsFor(ctx),
          })
        : undefined;
      const foldData: SelfContextFoldData = {
        version: hasStubs ? 2 : 1,
        batchId,
        createdAt,
        induction: armedState.induction,
        currentGoal: goalForNext,
        ranges: validation.normalizedRanges,
        ...(hasStubs ? { stubToolResults: validation.normalizedStubs } : {}),
        ...(thinkingEvaporation ? { thinkingEvaporation } : {}),
      };

      const isT1Housekeeping = isT1HousekeepingPreparation(analysis, armedState);
      pi.appendEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, foldData);
      clearArmedState();

      const rangeList = validation.normalizedRanges.map((r) => `${r.startId}..${r.endId}`).join(", ");
      const rangeCount = validation.normalizedRanges.length;
      const stubCount = validation.normalizedStubs.length;
      const stubPart = stubCount > 0 ? ` + ${stubCount} in-place stub(s)` : "";
      const receiptLines: string[] = [
        `[Self-Compaction Brief] batch=${batchId}`,
        `- Folded: ${rangeCount} range(s) (${rangeList}), ${validation.totalOriginalEntries} entries -> ${rangeCount} summary block(s)${stubPart}`,
        `- Context: ~${beforeContextTokens} -> ~${afterContextTokens} tokens (freed ~${totalSavedTokens} tokens)`,
      ];

      if (validation.snappedNotes.length > 0) {
        receiptLines.push(`- Aligned: ${validation.snappedNotes.join("; ")}`);
      }

      if (isT1Housekeeping) {
        receiptLines.push(getMessages().receiptHousekeepingArmed);
      } else {
        receiptLines.push(getMessages().receiptRegularContinue(goalForNext));
      }

      return {
        content: [{ type: "text", text: receiptLines.join("\n") }],
        details: {
          committed: true,
          batchId,
          housekeeping: isT1Housekeeping,
          ranges: validation.normalizedRanges,
          snappedNotes: validation.snappedNotes,
          totalOriginalEntries: validation.totalOriginalEntries,
          totalOriginalTokens: validation.totalOriginalTokens,
          totalSummaryTokens: validation.totalSummaryTokens,
          estimatedSavedTokens: validation.estimatedSavedTokens,
          stubToolResults: validation.normalizedStubs,
          stubSavedTokens: validation.stubSavedTokens,
          ...(thinkingEvaporation ? { thinkingEvaporation } : {}),
          beforeContextTokens,
          afterContextTokens,
        },
      };
    },
  });

  // M10.7: explicit three-phase state machine + #1..#N node replacement (capability gated)
  let lastPhaseNodeMap = new Map<number, PhaseViewNodeInfo>();
  let consecutiveOmittedPhaseReplacements = 0;

  if (phaseControlEnabled) {
    pi.registerTool({
      name: "phase_transition",
      label: "Phase Transition",
      description:
        "Switch the work phase (`reflect_plan` | `execute` | `verify`) and optionally replace completed or detour history nodes with compact objective operation cards. Call this tool on EVERY phase switch: review the numbered [#k] view nodes in context (range shown in the [Phase Status] tail HUD as visible_nodes=#1..#N), and pass `replacements: [{ startNode, endNode, summary? }, ...]` for completed task history or current-task detour nodes. Replacements must be mutually non-overlapping closed node intervals and never cover the active task goal header or protected/unclosed current-turn nodes. Writes self-context-fold (version 2, non-empty ranges, label phase-replacement:<phase>:<seq>) immediately without compact_prepare or Stage 2 lock — next turn renumbers all surviving and replacement nodes from #1 — and records persistent self-phase-state. At idle boundaries physical-prune bakes the replacement cards permanently.",
      promptSnippet:
        "Switch work phase (reflect_plan | execute | verify) and prune redundant/detour view nodes via replacements: [{ startNode, endNode, summary? }] (no compact_prepare needed).",
      promptGuidelines: [
        "Call phase_transition on every phase switch (reflect_plan / execute / verify), including detour backtracking (execute -> reflect_plan) and verify rework (verify -> execute or verify -> reflect_plan).",
        "When switching phases, inspect [#k] view nodes and prune completed tasks or wrong-path detours via non-overlapping replacements intervals; omit or pass [] for replacements only when there is nothing to prune.",
        "Never target the active task goal header node or nodes in the protected active-turn tail (marked protected and rejected by the tool).",
      ],
      parameters: PhaseTransitionParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const fail = (errors: string[], reason: string) => ({
          content: [
            {
              type: "text" as const,
              text: [
                `Error: phase_transition rejected (${reason}). No phase state or fold entries were written.`,
                ...errors.map((err) => `- ${err}`),
              ].join("\n"),
            },
          ],
          details: { transitioned: false, reason, errors, armed: false },
          isError: true,
        });

        if (!isWorkPhase(params.phase)) {
          return fail([`phase must be one of reflect_plan, execute, verify.`], "invalid_phase");
        }
        const targetPhase: WorkPhase = params.phase;
        const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;

        const retentionOptions = retentionOptionsFor(ctx);
        const analysis = analyzeBranch(ctx.sessionManager, undefined, {
          protectedTailSteps,
          ...retentionOptions,
        });
        const nodeOptions = { ...retentionOptions, protectedTailSteps };
        const groups = computePhaseNodeGroups(analysis, nodeOptions);

        const validation = validatePhaseReplacements(analysis, groups, params.replacements, nodeOptions);
        if (!validation.ok) {
          return fail(validation.errors, "validation_failed");
        }

        const rawCommitRanges: CommitRangeInput[] = validation.sortedItems.map((item, idx) => {
          const summary = buildPhaseReplacementSummary({
            analysis,
            groups,
            startNode: item.startNode,
            endNode: item.endNode,
            phase: targetPhase,
            seq: idx + 1,
            ...(item.summary !== undefined ? { summary: item.summary } : {}),
          });
          return buildPhaseReplacementCommitRange(
            validation.ranges[idx]!,
            summary,
            targetPhase,
            idx + 1,
          );
        });

        const foldValidation =
          rawCommitRanges.length > 0
            ? validateAndNormalizeCommitRanges(analysis, rawCommitRanges, [])
            : undefined;
        if (foldValidation && !foldValidation.ok) {
          return fail(foldValidation.errors, "fold_validation_failed");
        }

        const previousState = rebuildPhaseStateFromBranch(ctx.sessionManager, {
          ...nodeOptions,
          analysis,
        });
        const turnCountAtUpdate = countBranchExternalTurns(ctx.sessionManager, retentionOptions);
        const batchId = `fold-${randomUUID().slice(0, 8)}`;
        const updatedAt = new Date().toISOString();
        const hasRanges = Boolean(
          foldValidation && foldValidation.normalizedRanges.length > 0,
        );

        // Persist fold first, then phase state. Neither custom entry enters LLM context directly,
        // and no Stage 2 lock or compact_prepare arming is engaged.
        if (hasRanges && foldValidation) {
          const foldData: SelfContextFoldData = {
            version: 2,
            batchId,
            createdAt: updatedAt,
            induction: `Phase transition to ${targetPhase}${reason ? `: ${reason}` : ""}`,
            ranges: foldValidation.normalizedRanges,
          };
          pi.appendEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, foldData);
        }

        const phaseData: PersistedPhaseState = {
          version: 1,
          phase: targetPhase,
          updatedAt,
          ...(reason ? { reason } : {}),
          turnCountAtUpdate,
        };
        pi.appendEntry(SELF_PHASE_STATE_CUSTOM_TYPE, phaseData);

        // Deterministically compute the next-turn node map for cache and reporting.
        const postAnalysis = analyzeBranch(ctx.sessionManager, undefined, {
          protectedTailSteps,
          ...retentionOptions,
        });
        const postGroups = computePhaseNodeGroups(postAnalysis, nodeOptions);
        lastPhaseNodeMap = new Map(postGroups.map((g) => [g.node, g.info]));

        const rangeList = hasRanges && foldValidation
          ? foldValidation.normalizedRanges.map((r) => r.label ?? `${r.startId}..${r.endId}`).join(", ")
          : "none";
        const savedTokens = hasRanges && foldValidation ? foldValidation.estimatedSavedTokens : 0;
        const heavyNodes = collectHeavyPhaseNodes(analysis, groups);
        if (validation.sortedItems.length > 0) {
          consecutiveOmittedPhaseReplacements = 0;
        } else {
          consecutiveOmittedPhaseReplacements++;
        }
        const backlogHint = buildPhaseBacklogHint({
          analysis,
          groups,
          consecutiveOmittedReplacements: consecutiveOmittedPhaseReplacements,
          estimatedTokens: estimateWorkingMemory(ctx.sessionManager, analysis).estimatedTokens,
          heavyNodes,
        });
        const receiptLines = [
          `[Phase Transition] ${previousState.phase} -> ${targetPhase}`,
          `- Phase state recorded at ${updatedAt}${reason ? ` (reason: ${reason})` : ""}`,
          `- Replacements: ${rawCommitRanges.length} interval(s) (${rangeList}), ~${savedTokens} tokens logically saved`,
          `- Next: view nodes renumbered #1..#${postGroups.length} from next request. No compact_prepare or Stage 2 lock engaged; continue your ${targetPhase} phase now. Physical prune bakes these cards at the next idle boundary.`,
          ...(backlogHint ? [backlogHint] : []),
        ];

        return {
          content: [{ type: "text", text: receiptLines.join("\n") }],
          details: {
            transitioned: true,
            phase: targetPhase,
            previousPhase: previousState.phase,
            updatedAt,
            reason,
            turnCountAtUpdate,
            batchId: hasRanges ? batchId : undefined,
            ranges: foldValidation?.normalizedRanges ?? [],
            estimatedSavedTokens: savedTokens,
            maxVisibleNode: postGroups.length,
            armed: false,
            ...(backlogHint ? { backlogHint } : {}),
          },
        };
      },
    });

    pi.on("session_start", (_event, ctx) => {
      const analysis = analyzeBranch(ctx.sessionManager, undefined, {
        protectedTailSteps,
        ...retentionOptionsFor(ctx),
      });
      rebuildPhaseStateFromBranch(ctx.sessionManager, {
        ...retentionOptionsFor(ctx),
        protectedTailSteps,
        analysis,
      });
      lastPhaseNodeMap = new Map(
        computePhaseNodeGroups(analysis, { ...retentionOptionsFor(ctx), protectedTailSteps }).map(
          (g) => [g.node, g.info],
        ),
      );
      consecutiveOmittedPhaseReplacements = 0;
    });
    pi.on("session_tree", (_event, ctx) => {
      const analysis = analyzeBranch(ctx.sessionManager, undefined, {
        protectedTailSteps,
        ...retentionOptionsFor(ctx),
      });
      rebuildPhaseStateFromBranch(ctx.sessionManager, {
        ...retentionOptionsFor(ctx),
        protectedTailSteps,
        analysis,
      });
      lastPhaseNodeMap = new Map(
        computePhaseNodeGroups(analysis, { ...retentionOptionsFor(ctx), protectedTailSteps }).map(
          (g) => [g.node, g.info],
        ),
      );
    });
    pi.on("session_shutdown", () => {
      lastPhaseNodeMap = new Map();
    });
  }

  // Stage 2 local hard gate: block any non-compact_commit tool without mutating top-level active tools (preserves KV Cache)
  pi.on("tool_call", (event, _ctx) => {
    if (armedState?.armed === true && event.toolName !== "compact_commit") {
      return {
        block: true,
        reason: STAGE2_TOOL_GATE_REASON,
      };
    }
    return undefined;
  });

  // Context projection hook: Duty A (apply active folds) + Duty B (temporarily append Session Tree Outline or Working Memory)
  pi.on("context", (event, ctx) => {
    trackActiveContext(ctx);
    ensureSpiRegistered();
    let currentMessages = event.messages;
    let retentionApplied = false;
    const retentionOptions = retentionOptionsFor(ctx);

    if (!isToolRetentionDisabledByEnv()) {
      const retentionResult = applyToolRetention(currentMessages, retentionOptions);
      currentMessages = retentionResult.messages;
      retentionApplied = retentionResult.appliedCount > 0;
    }

    const analysis = analyzeBranch(ctx.sessionManager, armedState?.protectedFromEntryId, {
      protectedTailSteps,
      ...retentionOptions,
    });
    updateCompactStatus(ctx, analysis);
    const stubbed = applyStubToolResults(currentMessages, analysis);
    const { messages: foldedMessages, appliedCount } = applyFoldsToMessages(stubbed.messages, analysis);
    const stubApplied = stubbed.appliedCount;

    const thinkingResult = applyThinkingEvaporation(foldedMessages, analysis, {
      thinkingEvaporation: options.thinkingEvaporation,
      toolRetention: retentionOptions,
    });
    const projectedMessages = thinkingResult.messages;
    const thinkingApplied = thinkingResult.appliedCount > 0;

    const workingMemoryMsg =
      !armedState && workingMemoryOptions.enabled !== false
        ? buildTemporaryWorkingMemoryMessage(
            ctx.sessionManager,
            analysis,
            ctx.model?.contextWindow,
            workingMemoryOptions,
            retentionOptions,
            projectedMessages,
            thinkingApplied ? thinkingResult : undefined,
          )
        : undefined;

    const runPhaseOverlay = phaseControlEnabled && !armedState;

    if (
      !armedState &&
      !runPhaseOverlay &&
      appliedCount === 0 &&
      stubApplied === 0 &&
      !retentionApplied &&
      !thinkingApplied &&
      !workingMemoryMsg
    ) {
      return undefined;
    }

    if (runPhaseOverlay) {
      const numbered = applyPhaseNodeNumbering(projectedMessages, analysis, {
        ...retentionOptions,
        protectedTailSteps,
      });
      lastPhaseNodeMap = numbered.nodeMap;
      const phaseSnapshot = rebuildPhaseStateFromBranch(ctx.sessionManager, {
        ...retentionOptions,
        protectedTailSteps,
        analysis,
      });
      const nodeOptions = { ...retentionOptions, protectedTailSteps };
      const heavyNodes = collectHeavyPhaseNodes(
        analysis,
        computePhaseNodeGroups(analysis, nodeOptions),
      );
      const wmSnapshot = estimateWorkingMemory(
        ctx.sessionManager,
        analysis,
        ctx.model?.contextWindow,
        retentionOptions,
        projectedMessages,
        thinkingApplied ? thinkingResult : undefined,
      );
      const phaseHudMsg = buildPhaseStatusHudMessage(
        phaseSnapshot,
        numbered.nodeMap.size,
        Date.now(),
        heavyNodes,
        {
          estimatedTokens: wmSnapshot.estimatedTokens,
          heavyOutputCount: wmSnapshot.heavyOutputCount,
        },
      );
      const resultMessages = numbered.messages.slice();
      if (workingMemoryMsg) resultMessages.push(workingMemoryMsg);
      resultMessages.push(phaseHudMsg);
      return { messages: resultMessages };
    }

    const resultMessages = projectedMessages.slice();
    if (armedState) {
      resultMessages.push(buildTemporaryOutlineMessage(analysis, armedState));
    } else if (workingMemoryMsg) {
      resultMessages.push(workingMemoryMsg);
    }

    return { messages: resultMessages };
  });

  // Lifecycle cleanup hooks: ensure armed state never leaks across runs, aborts, tree jumps, or session switches
  pi.on("agent_settled", () => {
    clearArmedState();
  });
  pi.on("session_start", (_event, ctx) => {
    clearArmedState();
    trackActiveContext(ctx);
    ensureSpiRegistered();
    updateCompactStatus(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    clearArmedState();
    trackActiveContext(ctx);
    updateCompactStatus(ctx);
  });
  pi.on("session_before_switch", (_event, ctx) => {
    clearArmedState();
    clearSessionRetentionCache(ctx);
    activeSessionManager = undefined;
    activeContextWindow = undefined;
    consecutiveOmittedPhaseReplacements = 0;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clearArmedState();
    clearSessionRetentionCache(ctx);
    clearCompactStatus(ctx);
    activeSessionManager = undefined;
    activeContextWindow = undefined;
    if (disposeSpi) {
      disposeSpi();
      disposeSpi = undefined;
    }
  });

  // Lightweight human-facing slash command for status & unfold
  pi.registerCommand("self-compact", {
    description:
      "Inspect or undo selective self-compaction folds on this branch (status | unfold [last|all|<batchId>] | help)",
    getArgumentCompletions(argumentPrefix: string) {
      const lower = argumentPrefix.trim().toLowerCase();
      if (lower.startsWith("unfold ")) {
        const sub = lower.slice("unfold ".length).trim();
        const unfoldItems = [
          {
            value: "unfold last",
            label: "unfold last",
            description: "Undo the most recent fold batch on this branch",
          },
          {
            value: "unfold all",
            label: "unfold all",
            description: "Undo all active fold batches on this branch",
          },
        ];
        const filtered = unfoldItems.filter((item) => item.value.slice("unfold ".length).startsWith(sub));
        return filtered.length > 0 ? filtered : null;
      }
      const items = [
        {
          value: "status",
          label: "status",
          description: "Show active folded blocks and estimated token savings",
        },
        {
          value: "unfold",
          label: "unfold",
          description: "Undo the most recent fold batch (or: unfold all / unfold <batchId>)",
        },
        {
          value: "unfold last",
          label: "unfold last",
          description: "Undo the most recent fold batch on this branch",
        },
        {
          value: "unfold all",
          label: "unfold all",
          description: "Undo all active fold batches on this branch",
        },
        {
          value: "help",
          label: "help",
          description: "Show /self-compact usage, subcommands, and examples",
        },
        {
          value: "--help",
          label: "--help",
          description: "Show /self-compact usage, subcommands, and examples",
        },
        {
          value: "-h",
          label: "-h",
          description: "Show /self-compact usage, subcommands, and examples",
        },
      ];
      const filtered = items.filter((item) => item.value.startsWith(lower));
      return filtered.length > 0 ? filtered : null;
    },
    async handler(args: string, ctx: ExtensionCommandContext) {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const subcommand = (tokens[0] ?? "status").toLowerCase();

      const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
        if (ctx.ui && typeof ctx.ui.notify === "function") {
          ctx.ui.notify(msg, level);
        }
      };

      if (subcommand === "help" || subcommand === "-h" || subcommand === "--help") {
        notify(formatHelpText(), "info");
        return;
      }

      if (subcommand === "status") {
        notify(formatStatusReport(ctx, armedState, protectedTailSteps, options.toolRetention), "info");
        return;
      }

      if (subcommand === "unfold") {
        const target = tokens[1] ?? "last";
        const analysis = analyzeBranch(ctx.sessionManager, armedState?.protectedFromEntryId, {
          protectedTailSteps,
          ...options.toolRetention,
        });

        if (analysis.activeBatches.length === 0) {
          notify("No active self-compaction folds on the current branch.", "info");
          return;
        }

        let unfoldedBatchIds: string[] = [];
        if (target === "all") {
          unfoldedBatchIds = analysis.activeBatches.map((b) => b.batchId);
        } else if (target === "last") {
          unfoldedBatchIds = [analysis.activeBatches[analysis.activeBatches.length - 1].batchId];
        } else {
          const matched = analysis.activeBatches.find((b) => b.batchId === target);
          if (!matched) {
            notify(
              `Batch "${target}" is not active on this branch. Active batches: ${analysis.activeBatches.map((b) => b.batchId).join(", ")}`,
              "warning",
            );
            return;
          }
          unfoldedBatchIds = [matched.batchId];
        }

        const unfoldData: SelfContextUnfoldData = {
          version: 1,
          createdAt: new Date().toISOString(),
          target,
          unfoldedBatchIds,
        };
        pi.appendEntry(SELF_CONTEXT_UNFOLD_CUSTOM_TYPE, unfoldData);
        const restoredSnapshot = buildContextBreakdownSnapshot(ctx.sessionManager, {
          contextWindow: ctx.model?.contextWindow,
          protectedTailSteps,
          toolRetention: {
            sessionKey: ctx.sessionManager.getSessionId?.(),
            ...options.toolRetention,
          },
        });
        const uiWidth = (ctx.ui as { terminal?: { columns?: number } } | undefined)?.terminal?.columns;
        const confirmLine = formatContextBreakdownCompactStatus(restoredSnapshot, { width: uiWidth });
        updateCompactStatus(ctx);
        notify(`${getMessages().unfoldConfirmed(unfoldedBatchIds.length, unfoldedBatchIds)}\n${confirmLine}`, "info");
        return;
      }

      notify(`Unknown subcommand "${subcommand}".\n${formatHelpText()}`, "warning");
    },
  });
  };
}

export default function selfCompactionExtension(pi: ExtensionAPI): void {
  createSelfCompactionExtension()(pi);
}
