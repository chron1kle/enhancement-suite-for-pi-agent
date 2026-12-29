import type { SelfCompactionMessages } from "./types.ts";

/** English non-protocol display / guidance copy for self-compaction. */
export const en: SelfCompactionMessages = {
  outlineMountNotice:
    "This outline is temporarily mounted for Stage 2 of self-compaction and is NOT persisted to disk.",
  outlineActiveBranch: (shown, tokens) =>
    `Active branch entries shown: ${shown} | Estimated context tokens: ~${tokens} tok`,
  outlineCompressibleWindow: (start, end, count) =>
    `Compressible window: ${start} .. ${end} (${count} selectable items)`,
  outlineCompressibleWindowNone: "Compressible window: none",
  outlineProtectedActiveTurn: (id) =>
    `Protected active-turn start: ${id} (this entry and everything after it MUST NOT be selected)`,
  outlineRemainingAttempts: (attempts) => `Remaining commit attempts: ${attempts}`,
  outlineStage1Induction: "Stage 1 Induction:",
  outlineCurrentGoal: "Current Goal:",
  outlineEntriesHeader: "Entries (oldest -> newest):",
  outlineActionRequired: "Action required NOW:",
  outlineActionItems: [
    "- STRICT STAGE 2 GATE: Calling any tool other than `compact_commit` is blocked in this step.",
    "- Call `compact_commit` with `ranges: [{ startId, endId, summary, label? }, ...]` covering all non-overlapping historical spans you want to fold.",
    "- For oversized toolResult payloads, use `stubToolResults: [{ entryId | tail | toolCallId, summary, label?, toolName? }]` to keep the protocol shell in place while replacing the payload.",
    "- Select whole `[atomicSpan: start..end]` tool-call groups together (partial tool spans will be expanded outward automatically, and will fail if expansion touches a protected entry).",
    "- NEVER select entries marked `[PROTECTED - DO NOT SELECT]`.",
    "- Preserve the active `[ANCHOR]` (latest `[TASK-PROMPT]`) node; folding every protected anchor in one batch is soft-rejected (pass `allowFullFold: true` to override).",
    "- You may also include an already `[FOLDED a..b]` block inside a wider range to merge it into a new summary.",
    "- Or call `compact_commit({ cancel: true })` to abort without modifying context.",
  ],
  outlineHousekeepingItem:
    "- Settlement housekeeping preparation: once `compact_commit` returns `[Self-Compaction Brief]`, housekeeping preparation is complete — you may quietly end this turn and return to idle. Do NOT continue old business actions or repeat status reports.",
  outlineRegularItem:
    "- Immediately after `compact_commit` returns `[Self-Compaction Brief]`, continue executing your original task in the same turn (do not stop to report compaction alone).",
  workingMemoryWarning: "warning=limited headroom for new output",
  workingMemoryHighWaterZeroHeavy:
    "note=many medium history entries (heavy_outputs=0); prefer=archiveTasks on completed subwaves or interval-wide folding/replacement, not single-heavy-output search",
  phaseStatusHighWaterZeroHeavy:
    "note=high water with heavy_outputs=0 (many medium entries); prefer=archiveTasks on completed subwaves or interval-wide replacements",
  phaseBacklogPureHighHint: (ctxK) =>
    `high context (~${ctxK}k) with heavy_outputs=0: many medium-sized history entries accumulated rather than one oversized output; prefer archiveTasks on completed subwaves or interval-wide replacements via phase_transition instead of hunting a single heavy output`,
  summarySoftStructure:
    "Soft structure (no hard gate): ① file:line or command coordinate ② hard facts & key decisions ③ falsified paths & root cause ④ open items / residual risks; avoid vague 'done/investigated' prose.",
  archiveTasksSoftStructure:
    "Four-element soft structure (no hard gate): ① artifacts = file:line/command coordinates ② keyDecisions = hard facts & key decisions ③ falsified paths & root cause ④ residualRisks = open items / residual risks; avoid vague 'done/investigated' prose.",
  receiptHousekeepingFastPath:
    "- Next: Settlement housekeeping preparation complete. Tools were never locked by Stage 2; quietly end this turn and return to idle now. Do NOT continue old business actions or repeat status reports.",
  receiptHousekeepingArmed:
    "- Next: Settlement housekeeping preparation complete. Session Tree Outline unmounted and all tools unlocked; quietly end this turn and return to idle now. Do NOT continue old business actions or repeat status reports.",
  receiptRegularContinue: (goal) =>
    `- Next: Session Tree Outline unmounted and all tools unlocked. Continue executing ${goal || "your current task"} immediately.`,
  receiptArchiveTasksNext:
    "- Next: archive cards written to self-context-fold (version 2, non-empty ranges, not stubOnly). No compact_prepare or Stage 2 lock was engaged; continue your task or call delegate_task in the same turn. Physical prune strips the archived entries at the next idle boundary.",
  stage2ToolGateReason:
    "Self-compaction Stage 2 is active: only compact_commit is allowed in this step. Call compact_commit with selected ranges (or cancel: true) before invoking any other tool.",
  statusHeader: "Self-Compaction Status:",
  statusArmed: (armed, remaining) =>
    `- Armed (Stage 2 pending): ${armed ? `yes (remaining attempts: ${remaining})` : "no"}`,
  statusActiveBatches: (count) => `- Active fold batches on branch: ${count}`,
  statusEffectiveFolds: (count) => `- Effective folded blocks: ${count}`,
  statusInPlaceStubs: (count) => `- In-place tool stubs: ${count}`,
  statusFoldedRanges: "- Folded ranges:",
  statusEstimatedTotalSaved: (saved, before, after) =>
    `- Estimated total tokens saved: ~${saved} tok (~${before} -> ~${after} tok)`,
  breakdownHeader: "- Breakdown:",
  breakdownSourceUsage: "usage",
  breakdownSourceEst: "est.",
  breakdownCalibratedNote: (deltaTokens) => `calibrated +~${deltaTokens} tok into System + Tools`,
  breakdownSegmentSystemTools: "System + Tools",
  breakdownSegmentFolded: "Folded / Compacted",
  breakdownSegmentSelectedOrHeavy: "Selected / Heavy Range",
  breakdownSegmentSelected: "Selected Range",
  breakdownSegmentNormalHistory: "Normal History",
  breakdownSegmentActiveTail: "Active Tail (Protected)",
  unfoldConfirmed: (count, batchIds) =>
    `Unfolded ${count} self-compaction batch(es): ${batchIds.join(", ")}. Original messages restored in context projection.`,
  helpText: [
    "Self-Compaction (/self-compact)",
    "Inspect or undo selective self-compaction folds recorded on the current branch.",
    "",
    "Syntax: /self-compact [status | unfold [last|all|<batchId>] | help]",
    "  status                      Show active fold batches, in-place tool stubs, and estimated token savings",
    "  unfold [last]               Undo the most recent fold batch on this branch (default target: last)",
    "  unfold all                  Undo all active fold batches on this branch",
    "  unfold <batchId>            Undo a specific fold batch by batchId",
    "  help, --help, -h            Show this help",
    "",
    "Examples:",
    "  /self-compact status        Inspect active folds and savings",
    "  /self-compact unfold last   Restore the most recent folded range",
    "  /self-compact unfold all    Restore every folded range on this branch",
    "",
    "Notes:",
    "  - Safe to run while the model is streaming or the session is read-only secondary; unfold only appends a self-context-unfold entry.",
    "  - Model tools: compact_prepare (Stage 1), compact_commit (ranges / tail stubs / archiveTasks fast paths).",
    "  - While Stage 2 is armed, every tool except compact_commit is blocked until commit or cancel.",
  ].join("\n"),
};
