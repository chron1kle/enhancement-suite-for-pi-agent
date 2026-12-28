import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  getCurrentSystemMessage,
  getCurrentTools,
  type AssistantMessage,
  type JsonObject,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  parseSessionEntries,
  SessionManager,
  type ExtensionCommandContext,
  type SessionEntry,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { commitRangeCompactionAndReload, parseCommandArgs } from "../src/index.ts";
import { parsePruneCliArgs } from "../src/prune-cli.ts";
import {
  deleteSubtreeFromSessionFile,
  ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
  formatDeleteSubtreeReport,
  formatPruneReport,
  getRollingBackupPath,
  planDeleteSubtree,
  pruneSessionEntries,
  pruneSessionFile,
  serializeSessionJsonl,
  validateSessionTree,
} from "../src/prune.ts";

function makeUsage(totalTokens = 500, costTotal = 0.01): Usage {
  return {
    input: totalTokens - 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: {
      input: costTotal / 2,
      output: costTotal / 2,
      cacheRead: 0,
      cacheWrite: 0,
      total: costTotal,
    },
  };
}

function makeAssistantText(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeAssistantToolCall(
  text: string,
  toolCallId: string,
  toolName: string,
  args: JsonObject,
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      { type: "toolCall" as const, id: toolCallId, name: toolName, arguments: args },
    ],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(),
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

test("pruneSessionEntries keeps active branch & bookmarked branches by default, and drops bookmarks with --all-branches", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prune-branches-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const rootUser = sm.appendMessage({ role: "user", content: "Shared root", timestamp: Date.now() });
    const rootAsst = sm.appendMessage(makeAssistantText("Shared ack"));

    // Unlabeled abandoned side branch
    const deadUser = sm.appendMessage({ role: "user", content: "Dead end", timestamp: Date.now() });
    const deadAsst = sm.appendMessage(makeAssistantText("Dead reply"));

    // Labeled (bookmarked) side branch
    sm.branch(rootAsst);
    const savedUser = sm.appendMessage({ role: "user", content: "Saved experiment", timestamp: Date.now() });
    const savedAsst = sm.appendMessage(makeAssistantText("Saved result"));
    sm.appendLabelChange(savedAsst, "keep-me");

    // Active main branch (including stale/cleared orphan labels targeting deadUser before mainLeaf)
    sm.branch(rootAsst);
    const mainUser = sm.appendMessage({ role: "user", content: "Main path", timestamp: Date.now() });
    sm.appendLabelChange(deadUser, "stale-label");
    sm.appendLabelChange(deadUser, undefined); // cleared label
    const mainLeaf = sm.appendMessage(makeAssistantText("Main leaf"));

    const sessionFile = sm.getSessionFile()!;
    const parsed = parseSessionEntries(readFileSync(sessionFile, "utf8"));

    // Default prune: keep active branch + bookmarked branch, drop unlabeled side branch
    const defaultOutcome = pruneSessionEntries(parsed, {
      allBranches: false,
      currentLeafId: mainLeaf,
    });
    const defaultIds = new Set(defaultOutcome.entries.map((e) => e.id));
    assert.ok(defaultIds.has(rootUser));
    assert.ok(defaultIds.has(mainUser));
    assert.ok(defaultIds.has(mainLeaf));
    assert.ok(defaultIds.has(savedUser));
    assert.ok(defaultIds.has(savedAsst));
    assert.ok(!defaultIds.has(deadUser));
    assert.ok(!defaultIds.has(deadAsst));
    assert.equal(defaultOutcome.report.removedSideBranchCount, 1);
    assert.equal(defaultOutcome.report.removedOrphanLabelCount, 2);
    assert.ok(defaultOutcome.report.reparentedCount >= 1);
    assert.equal(defaultOutcome.report.currentLeafId, mainLeaf);
    assert.equal(defaultOutcome.entries.find((e) => e.id === mainLeaf)?.parentId, mainUser);

    // --all-branches: keep ONLY active branch [root .. mainLeaf]
    const allOutcome = pruneSessionEntries(parsed, {
      allBranches: true,
      currentLeafId: mainLeaf,
    });
    const allIds = new Set(allOutcome.entries.map((e) => e.id));
    assert.ok(allIds.has(rootUser));
    assert.ok(allIds.has(mainUser));
    assert.ok(allIds.has(mainLeaf));
    assert.ok(!allIds.has(savedUser));
    assert.ok(!allIds.has(savedAsst));
    assert.ok(!allIds.has(deadUser));
    assert.ok(!allOutcome.entries.some((e) => e.type === "label" && !allIds.has(e.targetId)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneSessionEntries deduplicates delegation-state & delegation-bg-state per kept path while protecting unbaked fold anchors", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prune-dedup-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Start", timestamp: Date.now() });

    const ds1 = sm.appendCustomEntry("delegation-state", { seq: 1 });
    const bg1 = sm.appendCustomEntry("delegation-bg-state", { bgSeq: 1 });
    const u2 = sm.appendMessage({ role: "user", content: "Step 2", timestamp: Date.now() });
    const ds2 = sm.appendCustomEntry("delegation-state", { seq: 2 }); // will be referenced as fold anchor!
    const a2 = sm.appendMessage(makeAssistantText("Step 2 done"));
    const ds3 = sm.appendCustomEntry("delegation-state", { seq: 3 });
    const bg2 = sm.appendCustomEntry("delegation-bg-state", { bgSeq: 2 });
    const ds4 = sm.appendCustomEntry("delegation-state", { seq: 4 }); // latest on branch

    // Active self-context-fold referencing ds2 as startId
    sm.appendCustomEntry("self-context-fold", {
      version: 1,
      batchId: "batch_anchor",
      createdAt: new Date().toISOString(),
      induction: "Fold step 2",
      ranges: [
        {
          startId: ds2,
          endId: a2,
          summary: "Folded step 2",
          originalEntryCount: 2,
          originalTokens: 100,
          summaryTokens: 10,
        },
      ],
    });
    const leaf = sm.appendMessage({ role: "user", content: "Latest prompt", timestamp: Date.now() });

    const parsed = parseSessionEntries(readFileSync(sm.getSessionFile()!, "utf8"));
    const outcome = pruneSessionEntries(parsed, {
      allBranches: true,
      bakeFolds: false,
      currentLeafId: leaf,
    });

    const keptIds = new Set(outcome.entries.map((e) => e.id));
    // Latest snapshots kept
    assert.ok(keptIds.has(ds4));
    assert.ok(keptIds.has(bg2));
    // Protected fold anchor ds2 kept even though superseded by ds4
    assert.ok(keptIds.has(ds2));
    // Superseded non-anchor snapshots physically removed
    assert.ok(!keptIds.has(ds1));
    assert.ok(!keptIds.has(ds3));
    assert.ok(!keptIds.has(bg1));
    assert.equal(outcome.report.dedupedSnapshotCount, 3);
    assert.ok(keptIds.has(u2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneSessionEntries with bakeFolds=true bakes active self-context-fold ranges (excluding unfolded ones) into summary messages", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prune-bake-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const u1 = sm.appendMessage({ role: "user", content: "Folded turn 1", timestamp: Date.now() });
    const a1 = sm.appendMessage(makeAssistantText("Long noise 1 ".repeat(30)));
    const u2 = sm.appendMessage({ role: "user", content: "Unfolded turn 2", timestamp: Date.now() });
    const a2 = sm.appendMessage(makeAssistantText("Kept after unfold"));

    // Batch 1 (stays active)
    sm.appendCustomEntry("self-context-fold", {
      version: 1,
      batchId: "b1",
      createdAt: "2026-01-01T00:00:00.000Z",
      induction: "Fold turn 1",
      ranges: [
        {
          startId: u1,
          endId: a1,
          summary: "Summary of turn 1 findings.",
          label: "phase-1",
          originalEntryCount: 2,
          originalTokens: 400,
          summaryTokens: 20,
        },
      ],
    });
    // Batch 2 (later unfolded)
    sm.appendCustomEntry("self-context-fold", {
      version: 1,
      batchId: "b2",
      createdAt: "2026-01-01T00:01:00.000Z",
      induction: "Fold turn 2",
      ranges: [
        {
          startId: u2,
          endId: a2,
          summary: "Should be unfolded",
          originalEntryCount: 2,
          originalTokens: 200,
          summaryTokens: 10,
        },
      ],
    });
    sm.appendCustomEntry("self-context-unfold", {
      version: 1,
      createdAt: "2026-01-01T00:02:00.000Z",
      target: "b2",
      unfoldedBatchIds: ["b2"],
    });
    const finalUser = sm.appendMessage({ role: "user", content: "Current turn", timestamp: Date.now() });

    const parsed = parseSessionEntries(readFileSync(sm.getSessionFile()!, "utf8"));

    // Without bakeFolds: all original entries and control entries remain intact
    const unbaked = pruneSessionEntries(parsed, { bakeFolds: false, currentLeafId: finalUser });
    assert.equal(unbaked.report.bakedFoldCount, 0);
    assert.ok(unbaked.entries.some((e) => e.id === u1));
    assert.ok(unbaked.entries.some((e) => e.type === "custom" && e.customType === "self-context-fold"));

    // With bakeFolds: b1 replaced with summary message, b2 kept intact (unfolded), control entries removed
    const baked = pruneSessionEntries(parsed, { bakeFolds: true, currentLeafId: finalUser });
    assert.equal(baked.report.bakedFoldCount, 1);
    assert.ok(!baked.entries.some((e) => e.id === u1 || e.id === a1));
    assert.ok(baked.entries.some((e) => e.id === u2));
    assert.ok(baked.entries.some((e) => e.id === a2));
    assert.ok(baked.entries.some((e) => e.id === finalUser));
    assert.ok(
      !baked.entries.some(
        (e) =>
          e.type === "custom" &&
          (e.customType === "self-context-fold" || e.customType === "self-context-unfold"),
      ),
    );
    const summaryMsg = baked.entries.find(
      (e) =>
        e.type === "message" &&
        e.message.role === "user" &&
        Array.isArray(e.message.content) &&
        e.message.content.some(
          (b) => b.type === "text" && b.text.includes("Summary of turn 1 findings."),
        ),
    );
    assert.ok(summaryMsg, "Expected baked summary user message");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneSessionFile supports dry-run, single rolling backup in os.tmpdir(), atomic replacement, and SessionManager.open reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prune-file-"));
  let backupPath: string | undefined;
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const u1 = sm.appendMessage({ role: "user", content: "Root", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Side branch noise ".repeat(50), timestamp: Date.now() });
    sm.branch(u1);
    sm.appendCustomEntry("delegation-state", { seq: 1 });
    sm.appendCustomEntry("delegation-state", { seq: 2 });
    const leaf = sm.appendMessage(makeAssistantText("Active leaf"));

    const sessionFile = sm.getSessionFile()!;
    const rawBefore = readFileSync(sessionFile, "utf8");

    // 1. Dry run must not mutate the file or create backup
    const dryReport = await pruneSessionFile(sessionFile, {
      allBranches: true,
      dryRun: true,
      currentLeafId: leaf,
    });
    assert.equal(dryReport.dryRun, true);
    assert.equal(readFileSync(sessionFile, "utf8"), rawBefore);
    assert.match(formatPruneReport(dryReport), /\[Dry Run\] Session Prune Estimate/);

    // 2. Real prune writes rolling backup in os.tmpdir()/pi-enhanced-tree-backups/<sessionId>.bak.jsonl
    const liveReport = await pruneSessionFile(sessionFile, {
      allBranches: true,
      dryRun: false,
      currentLeafId: leaf,
    });
    assert.equal(liveReport.dryRun, false);
    assert.ok(liveReport.backupPath);
    backupPath = liveReport.backupPath;
    assert.equal(resolve(backupPath), resolve(getRollingBackupPath(liveReport.sessionId)));
    assert.ok(existsSync(backupPath));
    assert.equal(readFileSync(backupPath, "utf8"), rawBefore);

    // Original session dir must NOT contain any backup or leftover .tmp files
    const sessionDirFiles = readdirSync(dirname(sessionFile));
    assert.equal(sessionDirFiles.length, 1);

    // Reloading via SessionManager.open succeeds cleanly with exact active leaf
    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getLeafId(), leaf);
    assert.equal(reloaded.getEntries().length, liveReport.prunedEntryCount);
    assert.equal(
      reloaded.getEntries().filter((e) => e.type === "custom" && e.customType === "delegation-state").length,
      1,
    );
  } finally {
    if (backupPath && existsSync(backupPath)) {
      rmSync(backupPath, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete-subtree: deleting a side-branch subtree keeps currentLeaf unchanged and cleans orphan labels", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-del-side-"));
  let backupPath: string | undefined;
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const rootU = sm.appendMessage({ role: "user", content: "Base", timestamp: Date.now() });

    // Side branch to delete
    const sideU = sm.appendMessage({ role: "user", content: "Side start", timestamp: Date.now() });
    const sideA = sm.appendMessage(makeAssistantText("Side reply"));

    // Active branch (contains a label targeting sideA -> must be cleaned as orphan)
    sm.branch(rootU);
    const mainU = sm.appendMessage({ role: "user", content: "Main turn", timestamp: Date.now() });
    sm.appendLabelChange(sideA, "side-bookmark");
    const mainLeaf = sm.appendMessage(makeAssistantText("Main leaf"));

    const sessionFile = sm.getSessionFile()!;
    const res = await deleteSubtreeFromSessionFile(sessionFile, sideU, {
      currentLeafId: mainLeaf,
      dryRun: false,
    });
    assert.equal(res.valid, true);
    if (!res.valid) return;
    backupPath = res.report.backupPath;

    assert.equal(res.report.includesCurrentLeaf, false);
    assert.equal(res.report.nextLeafId, mainLeaf);
    assert.equal(res.report.deletedSubtreeEntryCount, 2);
    assert.equal(res.report.removedOrphanLabelCount, 1);
    assert.match(formatDeleteSubtreeReport(res.report), /Active leaf unchanged/);

    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getLeafId(), mainLeaf);
    assert.equal(reloaded.getEntry(sideU), undefined);
    assert.equal(reloaded.getEntry(sideA), undefined);
    assert.ok(reloaded.getEntry(mainU));
    assert.equal(reloaded.getEntries().filter((e) => e.type === "label").length, 0);
  } finally {
    if (backupPath && existsSync(backupPath)) {
      rmSync(backupPath, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete-subtree: deleting active-branch subtree containing currentLeaf rolls back active leaf to parentId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-del-active-"));
  let backupPath: string | undefined;
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const keepU = sm.appendMessage({ role: "user", content: "Keep premise", timestamp: Date.now() });
    const keepA = sm.appendMessage(makeAssistantText("Keep ack"));
    const delU = sm.appendMessage({ role: "user", content: "Bad direction", timestamp: Date.now() });
    const delLeaf = sm.appendMessage(makeAssistantText("Bad reply"));

    const sessionFile = sm.getSessionFile()!;
    const res = await deleteSubtreeFromSessionFile(sessionFile, delU, {
      currentLeafId: delLeaf,
      dryRun: false,
    });
    assert.equal(res.valid, true);
    if (!res.valid) return;
    backupPath = res.report.backupPath;

    assert.equal(res.report.includesCurrentLeaf, true);
    assert.equal(res.report.previousLeafId, delLeaf);
    assert.equal(res.report.nextLeafId, keepA);
    assert.equal(res.report.deletedSubtreeEntryCount, 2);

    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getLeafId(), keepA);
    assert.ok(reloaded.getEntry(keepU));
    assert.equal(reloaded.getEntry(delU), undefined);
  } finally {
    if (backupPath && existsSync(backupPath)) {
      rmSync(backupPath, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete-subtree: selecting a toolResult snaps upward to its assistant(toolCall) and rejects root system deletion", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-del-toolsnap-"));
  try {
    const sm = SessionManager.create(dir, dir);
    const sysId = sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const u1 = sm.appendMessage({ role: "user", content: "Run tool", timestamp: Date.now() });
    const callAsst = sm.appendMessage(
      makeAssistantToolCall("Calling read", "tc_1", "read", { path: "foo.ts" }),
    );
    const toolRes = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_1",
      toolName: "read",
      content: [{ type: "text", text: "file content" }],
      isError: false,
      timestamp: Date.now(),
    });
    const afterAsst = sm.appendMessage(makeAssistantText("Done reading"));

    const parsed = parseSessionEntries(readFileSync(sm.getSessionFile()!, "utf8"));

    // Selecting toolResult must snap up to callAsst and roll back active leaf to u1
    const snapped = planDeleteSubtree(parsed, toolRes, { currentLeafId: afterAsst });
    assert.equal(snapped.plan.valid, true);
    assert.equal(snapped.plan.snappedToToolCall, true);
    assert.equal(snapped.plan.effectiveRootId, callAsst);
    assert.equal(snapped.plan.deletedSubtreeEntryCount, 3); // callAsst + toolRes + afterAsst
    assert.equal(snapped.plan.nextLeafId, u1);
    assert.ok(!snapped.entries.some((e) => e.id === callAsst || e.id === toolRes || e.id === afterAsst));

    // Root system entry deletion must be rejected
    const rootAttempt = planDeleteSubtree(parsed, sysId, { currentLeafId: afterAsst });
    assert.equal(rootAttempt.plan.valid, false);
    assert.match(rootAttempt.plan.reason ?? "", /root system initialization/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateSessionTree detects broken parent links, cycles, missing leaf, and orphan labels", () => {
  const header: SessionHeader = {
    type: "session",
    version: 3,
    id: "sess_validate",
    timestamp: new Date().toISOString(),
    cwd: "/project",
  };
  const baseEntry = (id: string, parentId: string | null): SessionEntry => ({
    type: "model_change",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  });

  // Broken link
  assert.throws(
    () => validateSessionTree(header, [baseEntry("a", null), baseEntry("b", "missing")], "b"),
    /broken parent link/,
  );

  // Cycle
  assert.throws(
    () => validateSessionTree(header, [baseEntry("a", "b"), baseEntry("b", "a")], "a"),
    /no root entry|cycle/,
  );

  // Missing expected leaf
  assert.throws(
    () => validateSessionTree(header, [baseEntry("a", null)], "nonexistent"),
    /expected leaf/,
  );

  // Orphan label
  assert.throws(
    () =>
      validateSessionTree(
        header,
        [
          baseEntry("a", null),
          {
            type: "label",
            id: "lbl1",
            parentId: "a",
            timestamp: new Date().toISOString(),
            targetId: "gone",
            label: "orphan",
          },
        ],
        "lbl1",
      ),
    /orphan label/,
  );
});

test("parseCommandArgs parses prune, delete-subtree, prune --subtree, and compact --prune forms", () => {
  assert.deepEqual(parseCommandArgs("prune --all-branches --bake-folds --dry-run"), {
    mode: "prune",
    allBranches: true,
    bakeFolds: true,
    dryRun: true,
  });

  assert.deepEqual(parseCommandArgs("delete-subtree abc12345 --dry-run"), {
    mode: "delete-subtree",
    targetEntryId: "abc12345",
    dryRun: true,
  });

  assert.deepEqual(parseCommandArgs("prune --subtree deadbeef --dry-run"), {
    mode: "delete-subtree",
    targetEntryId: "deadbeef",
    dryRun: true,
  });

  assert.deepEqual(parseCommandArgs("compact s1 e1 --prune keep API contracts"), {
    mode: "compact",
    startId: "s1",
    endId: "e1",
    instructions: "keep API contracts",
    pruneAfter: true,
  });

  // P2: incomplete compact / delete-subtree return help
  assert.deepEqual(parseCommandArgs("compact onlyOne"), { mode: "help" });
  assert.deepEqual(parseCommandArgs("delete-subtree"), { mode: "help" });
});

test("parseCommandArgs & parsePruneCliArgs support order-independent prune positional words, preserve defaults/legacy flags, and reject mutually exclusive options", () => {
  // Default behavior preserved when neither all nor branch is passed
  assert.deepEqual(parseCommandArgs("prune"), {
    mode: "prune",
    allBranches: false,
    bakeFolds: false,
    dryRun: false,
  });

  // Positional modifiers in arbitrary order
  assert.deepEqual(parseCommandArgs("prune all flatten preview"), {
    mode: "prune",
    allBranches: true,
    bakeFolds: true,
    dryRun: true,
  });
  assert.deepEqual(parseCommandArgs("prune preview flatten all"), {
    mode: "prune",
    allBranches: true,
    bakeFolds: true,
    dryRun: true,
  });
  assert.deepEqual(parseCommandArgs("prune flatten branch preview"), {
    mode: "prune",
    allBranches: false,
    bakeFolds: true,
    dryRun: true,
  });
  assert.deepEqual(parseCommandArgs("prune branch"), {
    mode: "prune",
    allBranches: false,
    bakeFolds: false,
    dryRun: false,
  });

  // Mixing positional words and legacy --* flags
  assert.deepEqual(parseCommandArgs("prune branch --bake-folds --dry-run"), {
    mode: "prune",
    allBranches: false,
    bakeFolds: true,
    dryRun: true,
  });
  assert.deepEqual(parseCommandArgs("prune all --all-branches"), {
    mode: "prune",
    allBranches: true,
    bakeFolds: false,
    dryRun: false,
  });
  assert.deepEqual(parseCommandArgs("prune --subtree deadbeef preview"), {
    mode: "delete-subtree",
    targetEntryId: "deadbeef",
    dryRun: true,
  });

  // Mutual exclusion & invalid prune options
  const conflict1 = parseCommandArgs("prune all branch");
  assert.equal(conflict1.mode, "error");
  if (conflict1.mode === "error") {
    assert.match(conflict1.message, /mutually exclusive|cannot combine/i);
    assert.match(conflict1.message, /all/i);
    assert.match(conflict1.message, /branch/i);
  }

  const conflict2 = parseCommandArgs("prune branch --all-branches");
  assert.equal(conflict2.mode, "error");
  if (conflict2.mode === "error") {
    assert.match(conflict2.message, /branch/i);
    assert.match(conflict2.message, /--all-branches/i);
  }

  const conflict3 = parseCommandArgs("prune --all-branches branch preview");
  assert.equal(conflict3.mode, "error");

  const unknownOpt = parseCommandArgs("prune unknownword");
  assert.equal(unknownOpt.mode, "error");
  if (unknownOpt.mode === "error") {
    assert.match(unknownOpt.message, /unknown prune option/i);
  }

  const missingSubtree = parseCommandArgs("prune --subtree");
  assert.equal(missingSubtree.mode, "error");

  // Offline CLI parser (src/prune-cli.ts)
  const cliDefault = parsePruneCliArgs(["prune", "sess.jsonl"]);
  assert.equal(cliDefault.allBranches, false);
  assert.equal(cliDefault.bakeFolds, false);
  assert.equal(cliDefault.dryRun, false);

  const cliPositional = parsePruneCliArgs(["prune", "sess.jsonl", "preview", "flatten", "all"]);
  assert.equal(cliPositional.sessionFile, "sess.jsonl");
  assert.equal(cliPositional.allBranches, true);
  assert.equal(cliPositional.bakeFolds, true);
  assert.equal(cliPositional.dryRun, true);

  const cliMixedOrder = parsePruneCliArgs(["prune", "preview", "branch", "sess.jsonl", "--bake-folds"]);
  assert.equal(cliMixedOrder.sessionFile, "sess.jsonl");
  assert.equal(cliMixedOrder.allBranches, false);
  assert.equal(cliMixedOrder.bakeFolds, true);
  assert.equal(cliMixedOrder.dryRun, true);

  const cliLegacy = parsePruneCliArgs(["prune", "sess.jsonl", "--all-branches", "--bake-folds", "--dry-run"]);
  assert.equal(cliLegacy.allBranches, true);
  assert.equal(cliLegacy.bakeFolds, true);
  assert.equal(cliLegacy.dryRun, true);

  assert.throws(
    () => parsePruneCliArgs(["prune", "sess.jsonl", "all", "branch"]),
    /cannot combine "all" and "branch"/i,
  );
  assert.throws(
    () => parsePruneCliArgs(["prune", "sess.jsonl", "branch", "--all-branches"]),
    /cannot combine "branch" with "--all-branches"/i,
  );
  assert.throws(
    () => parsePruneCliArgs(["prune", "sess.jsonl", "extra-arg"]),
    /unknown prune argument/i,
  );
});

test("P0-1: EOF leaf anchor preserves exact user targetLeaf across SessionManager.open reload when retained child branches exist, and dedups on re-prune", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p0-1-anchor-"));
  const backupsToClean: string[] = [];
  try {
    // 1. delete-subtree rolling back to a user message that still has a retained sibling child branch
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const keepUser = sm.appendMessage({ role: "user", content: "Keep this user prompt", timestamp: Date.now() });

    // Retained sibling branch under keepUser
    const sideAsst = sm.appendMessage(makeAssistantText("Retained sibling reply"));
    sm.appendLabelChange(sideAsst, "saved-sibling");

    // Active branch under keepUser that will be deleted
    sm.branch(keepUser);
    const delAsst = sm.appendMessage(makeAssistantText("Bad branch reply"));

    const sessionFile = sm.getSessionFile()!;
    const delRes = await deleteSubtreeFromSessionFile(sessionFile, delAsst, {
      currentLeafId: delAsst,
      dryRun: false,
    });
    assert.equal(delRes.valid, true);
    if (!delRes.valid) return;
    if (delRes.report.backupPath) backupsToClean.push(delRes.report.backupPath);

    assert.equal(delRes.report.nextLeafId, keepUser);
    assert.ok(delRes.report.leafAnchorId, "Expected EOF leaf anchor when keepUser has retained sibling");
    assert.equal(delRes.report.persistedLeafId, delRes.report.leafAnchorId);

    // Simulate hot reload AND cold restart / /resume via SessionManager.open
    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getLeafId(), delRes.report.leafAnchorId);
    const activeBranchIds = reloaded.getBranch().map((e) => e.id);
    assert.ok(activeBranchIds.includes(keepUser));
    assert.ok(!activeBranchIds.includes(sideAsst));

    // Context must preserve the user message itself (never stepped back like navigateTree would)
    const nonSysMsgs = reloaded.buildSessionContext().messages.filter((m) => m.role !== "system");
    assert.equal(nonSysMsgs.length, 1);
    assert.equal(nonSysMsgs[0]?.role, "user");

    // 2. Repeated prune (keep bookmarks) must NOT accumulate anchors
    const prune1 = await pruneSessionFile(sessionFile, {
      allBranches: false,
      currentLeafId: reloaded.getLeafId(),
      dryRun: false,
    });
    if (prune1.backupPath) backupsToClean.push(prune1.backupPath);
    const reloadedAfterPrune1 = SessionManager.open(sessionFile, dir);
    const anchors1 = reloadedAfterPrune1
      .getEntries()
      .filter((e) => e.type === "custom" && e.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE);
    assert.equal(anchors1.length, 1);
    assert.equal(prune1.currentLeafId, keepUser);

    const prune2 = await pruneSessionFile(sessionFile, {
      allBranches: false,
      currentLeafId: reloadedAfterPrune1.getLeafId(),
      dryRun: false,
    });
    if (prune2.backupPath) backupsToClean.push(prune2.backupPath);
    const reloadedAfterPrune2 = SessionManager.open(sessionFile, dir);
    const anchors2 = reloadedAfterPrune2
      .getEntries()
      .filter((e) => e.type === "custom" && e.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE);
    assert.equal(anchors2.length, 1);

    // 3. Pruning with --all-branches drops the sibling branch and eliminates the anchor completely
    const pruneAll = await pruneSessionFile(sessionFile, {
      allBranches: true,
      currentLeafId: reloadedAfterPrune2.getLeafId(),
      dryRun: false,
    });
    if (pruneAll.backupPath) backupsToClean.push(pruneAll.backupPath);
    assert.equal(pruneAll.leafAnchorId, undefined);
    assert.equal(pruneAll.persistedLeafId, keepUser);
    const reloadedAll = SessionManager.open(sessionFile, dir);
    assert.equal(reloadedAll.getLeafId(), keepUser);
    assert.equal(
      reloadedAll
        .getEntries()
        .filter((e) => e.type === "custom" && e.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE).length,
      0,
    );
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2: delete-subtree preserves active main branch when currentLeaf is an orphan label or context_edit targeting deleted side branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p0-2-orphan-leaf-"));
  const backupsToClean: string[] = [];
  try {
    // Case A: currentLeaf is an orphan label on main branch targeting a side-branch node
    const sm1 = SessionManager.create(dir, dir);
    sm1.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const shared = sm1.appendMessage({ role: "user", content: "Shared root", timestamp: Date.now() });

    // Side branch to delete
    const sideU = sm1.appendMessage({ role: "user", content: "Side branch", timestamp: Date.now() });
    const sideA = sm1.appendMessage(makeAssistantText("Side reply"));

    // Active main branch ending with a label targeting sideA
    sm1.branch(shared);
    const mainU = sm1.appendMessage({ role: "user", content: "Important main turn", timestamp: Date.now() });
    const mainA = sm1.appendMessage(makeAssistantText("Important main reply"));
    const orphanLabelLeaf = sm1.appendLabelChange(sideA, "bookmark-on-side");

    const file1 = sm1.getSessionFile()!;
    const res1 = await deleteSubtreeFromSessionFile(file1, sideU, {
      currentLeafId: orphanLabelLeaf,
      dryRun: false,
    });
    assert.equal(res1.valid, true);
    if (!res1.valid) return;
    if (res1.report.backupPath) backupsToClean.push(res1.report.backupPath);

    // Must NOT roll back to `shared`! Must keep mainU -> mainA and land on mainA.
    assert.equal(res1.report.includesCurrentLeaf, false);
    assert.equal(res1.report.nextLeafId, mainA);
    assert.equal(res1.report.removedOrphanLabelCount, 1);
    const reloaded1 = SessionManager.open(file1, dir);
    assert.equal(reloaded1.getLeafId(), mainA);
    assert.ok(reloaded1.getEntry(mainU));
    assert.ok(reloaded1.getEntry(mainA));
    assert.equal(reloaded1.getEntry(sideU), undefined);

    // Case B: currentLeaf is an orphan context_edit on main branch targeting a side-branch node in JSONL
    const sm2 = SessionManager.create(dir, dir);
    sm2.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const shared2 = sm2.appendMessage({ role: "user", content: "Shared 2", timestamp: Date.now() });
    const side2 = sm2.appendMessage({ role: "user", content: "Side 2", timestamp: Date.now() });

    sm2.branch(shared2);
    const main2 = sm2.appendMessage({ role: "user", content: "Main 2", timestamp: Date.now() });
    const file2 = sm2.getSessionFile()!;
    const orphanEditLeaf = "ce_orpha";
    const orphanEditEntry: SessionEntry = {
      type: "context_edit",
      id: orphanEditLeaf,
      parentId: main2,
      timestamp: new Date().toISOString(),
      targetId: side2,
      replacement: null,
    };
    const existingRaw = readFileSync(file2, "utf8");
    writeFileSync(file2, `${existingRaw}${JSON.stringify(orphanEditEntry)}\n`, "utf8");

    const res2 = await deleteSubtreeFromSessionFile(file2, side2, {
      currentLeafId: orphanEditLeaf,
      dryRun: false,
    });
    assert.equal(res2.valid, true);
    if (!res2.valid) return;
    if (res2.report.backupPath) backupsToClean.push(res2.report.backupPath);

    assert.equal(res2.report.includesCurrentLeaf, false);
    assert.equal(res2.report.nextLeafId, main2);
    assert.equal(res2.report.removedOrphanContextEditCount, 1);
    assert.match(formatDeleteSubtreeReport(res2.report), /orphan context edits=1/);
    const reloaded2 = SessionManager.open(file2, dir);
    assert.equal(reloaded2.getLeafId(), main2);
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3: commitRangeCompactionAndReload aligns diskManager to in-memory active leafId and handles errors gracefully", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p0-3-commit-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const rootU = sm.appendMessage({ role: "user", content: "Root", timestamp: Date.now() });

    // Branch 1 (earlier in file)
    const b1MidU = sm.appendMessage({ role: "user", content: "Branch 1 mid", timestamp: Date.now() });
    const b1MidA = sm.appendMessage(makeAssistantText("Branch 1 mid reply"));
    const b1TailU = sm.appendMessage({ role: "user", content: "Branch 1 tail", timestamp: Date.now() });
    const b1Leaf = sm.appendMessage(makeAssistantText("Branch 1 tail reply"));

    // Branch 2 (written AFTER branch 1 so disk EOF is b2Leaf!)
    sm.branch(rootU);
    sm.appendMessage({ role: "user", content: "Branch 2", timestamp: Date.now() });
    sm.appendMessage(makeAssistantText("Branch 2 reply"));

    // In memory, switch active leaf back to Branch 1 (`b1Leaf`)
    sm.branch(b1Leaf);
    assert.equal(sm.getLeafId(), b1Leaf);

    const notifications: Array<{ message: string; level: string }> = [];
    let switchedPath: string | undefined;
    const mockCtx = {
      sessionManager: sm,
      isIdle: () => true,
      waitForIdle: async () => {},
      ui: {
        notify: (message: string, level: string) => notifications.push({ message, level }),
      },
      switchSession: async (sessionPath: string, opts?: { withSession?: (nextCtx: unknown) => Promise<void> }) => {
        switchedPath = sessionPath;
        await opts?.withSession?.({ ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } });
        return { cancelled: false };
      },
    } as unknown as ExtensionCommandContext;

    const ok = await commitRangeCompactionAndReload(
      mockCtx,
      b1MidU,
      b1MidA,
      { summary: "Compacted branch 1 middle", readFiles: [], modifiedFiles: [] },
      "b1-compact",
    );
    assert.equal(ok, true);
    assert.equal(switchedPath, sm.getSessionFile());

    // Reloaded disk session must have branch 1 grafted cleanly with b1TailU preserved
    const reloaded = SessionManager.open(sm.getSessionFile()!, dir);
    const msgs = reloaded.buildSessionContext().messages.filter((m) => m.role !== "system");
    assert.equal(msgs.some((m) => m.role === "branchSummary"), true);
    assert.equal(
      msgs.some((m) => m.role === "user" && m.content === "Branch 1 tail"),
      true,
    );
    void b1TailU;

    // Error path: invalid entry IDs must NOT throw unhandled; must notify error & return false
    notifications.length = 0;
    const failed = await commitRangeCompactionAndReload(
      mockCtx,
      "missing_start",
      "missing_end",
      { summary: "Should fail", readFiles: [], modifiedFiles: [] },
    );
    assert.equal(failed, false);
    assert.ok(notifications.some((n) => n.level === "error" && /Range compaction failed/.test(n.message)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: delete-subtree snaps upward to assistant(toolCall) even when selecting intermediate custom/label nodes before toolResult", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p1-1-mid-toolspan-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const u1 = sm.appendMessage({ role: "user", content: "Run read tool", timestamp: Date.now() });
    const callAsst = sm.appendMessage(
      makeAssistantToolCall("Calling read", "tc_mid_1", "read", { path: "foo.ts" }),
    );
    const customBetween = sm.appendCustomEntry("delegation-state", { seq: 1 });
    const labelBetween = sm.appendLabelChange(u1, "marker");
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc_mid_1",
      toolName: "read",
      content: [{ type: "text", text: "result" }],
      isError: false,
      timestamp: Date.now(),
    });
    const afterAsst = sm.appendMessage(makeAssistantText("Finished"));

    const parsed = parseSessionEntries(readFileSync(sm.getSessionFile()!, "utf8"));

    for (const midId of [customBetween, labelBetween]) {
      const outcome = planDeleteSubtree(parsed, midId, { currentLeafId: afterAsst });
      assert.equal(outcome.plan.valid, true);
      assert.equal(outcome.plan.snappedToToolCall, true);
      assert.equal(outcome.plan.effectiveRootId, callAsst);
      assert.equal(outcome.plan.nextLeafId, u1);
      assert.equal(outcome.plan.deletedSubtreeEntryCount, 5);
      assert.ok(!outcome.entries.some((e) => e.id === callAsst));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-2: bakeFolds preserves mid-slice system/model/thinking/custom/edit/label linearly without forks, protects side-branch fold anchors, remaps CompactionEntry.firstKeptEntryId, and preserves first timestamp", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p1-2-bake-state-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({
      role: "system",
      content: "Base system prompt",
      sections: { mode: "base" },
      toolsAdded: [{ name: "read", description: "Read", parameters: {} as never }],
      timestamp: Date.now(),
    });
    const headU = sm.appendMessage({ role: "user", content: "Head premise", timestamp: Date.now() });
    const headA = sm.appendMessage(makeAssistantText("Head ack"));

    // Retained bookmarked side branch with its own unbaked self-context-fold anchored on a superseded delegation-state
    const sideDs1 = sm.appendCustomEntry("delegation-state", { sideSeq: 1 });
    const sideU = sm.appendMessage({ role: "user", content: "Side fold end", timestamp: Date.now() });
    sm.appendCustomEntry("delegation-state", { sideSeq: 2 });
    sm.appendCustomEntry("self-context-fold", {
      version: 1,
      batchId: "side_unbaked",
      createdAt: "2026-01-01T00:00:10.000Z",
      induction: "Side fold",
      ranges: [
        {
          startId: sideDs1,
          endId: sideU,
          summary: "Side folded",
          originalEntryCount: 2,
          originalTokens: 100,
          summaryTokens: 10,
        },
      ],
    });
    const sideLeaf = sm.appendMessage(makeAssistantText("Bookmarked side leaf"));
    sm.appendLabelChange(sideLeaf, "side-keep");

    // Active branch with rich state inside the folded interval [foldStart .. foldEnd]
    sm.branch(headA);
    const foldStart = sm.appendMessage({ role: "user", content: "Start folded phase", timestamp: Date.now() });
    const midSystem = sm.appendMessage({
      role: "system",
      content: "",
      sections: { mode: "delegation" },
      toolsAdded: [{ name: "delegate_task", description: "Delegate", parameters: {} as never }],
      timestamp: Date.now(),
    });
    const midModel = sm.appendModelChange("openai", "gpt-5");
    const midThinking = sm.appendThinkingLevelChange("high");
    const midInfo = sm.appendSessionInfo("Baked Session Title");
    const midCustom = sm.appendCustomEntry("my-plugin-state", { version: 42 });
    const midEditHead = sm.appendContextEdit(headU, { content: "Edited head premise" });
    const midLabelHead = sm.appendLabelChange(headU, "head-bookmark");
    const foldEnd = sm.appendMessage({
      ...makeAssistantText("Folded phase complete"),
      provider: "openai",
      model: "gpt-5",
    });

    // CompactionEntry whose firstKeptEntryId points to foldStart (which will be baked!)
    const compId = sm.appendCompaction("Older compaction", foldStart, 5000);
    // Superseded delegation-state snapshot BEFORE a second CompactionEntry pointing to it
    const dsOld = sm.appendCustomEntry("delegation-state", { seq: 1 });
    const afterDsUser = sm.appendMessage({ role: "user", content: "After snapshot", timestamp: Date.now() });
    const comp2Id = sm.appendCompaction("Second compaction", dsOld, 6000);
    sm.appendCustomEntry("delegation-state", { seq: 2 });

    sm.appendCustomEntry("self-context-fold", {
      version: 1,
      batchId: "active_bake",
      createdAt: "2026-01-01T00:05:00.000Z",
      induction: "Fold phase",
      ranges: [
        {
          startId: foldStart,
          endId: foldEnd,
          summary: "Baked phase summary.",
          originalEntryCount: 9,
          originalTokens: 1000,
          summaryTokens: 20,
        },
      ],
    });
    const finalLeaf = sm.appendMessage({ role: "user", content: "Next user turn", timestamp: Date.now() });

    const parsed = parseSessionEntries(readFileSync(sm.getSessionFile()!, "utf8"));
    const originalFoldStartTimestamp = parsed.find(
      (e): e is SessionEntry => e.type !== "session" && e.id === foldStart,
    )!.timestamp;

    const outcome = pruneSessionEntries(parsed, {
      allBranches: false,
      bakeFolds: true,
      currentLeafId: finalLeaf,
    });

    const byId = new Map(outcome.entries.map((e) => [e.id, e]));
    // 1. Folded conversation messages replaced, side-branch fold anchor sideDs1 STILL protected!
    assert.ok(!byId.has(foldStart));
    assert.ok(!byId.has(foldEnd));
    assert.ok(byId.has(sideDs1), "Bookmarked side branch fold anchor must stay protected during bakeFolds");

    // 2. Preserved net state entries exist and are chained linearly with ZERO forks along the active path
    assert.ok(byId.has(midSystem));
    assert.ok(byId.has(midModel));
    assert.ok(byId.has(midThinking));
    assert.ok(byId.has(midInfo));
    assert.ok(byId.has(midCustom));
    assert.ok(byId.has(midEditHead));
    assert.ok(byId.has(midLabelHead));

    const summaryEntry = outcome.entries.find(
      (e) =>
        e.type === "message" &&
        e.message.role === "user" &&
        Array.isArray(e.message.content) &&
        e.message.content.some((b) => b.type === "text" && b.text.includes("Baked phase summary.")),
    );
    assert.ok(summaryEntry, "Expected baked summary entry");
    // P2: summary reuses first folded entry timestamp
    assert.equal(summaryEntry.timestamp, originalFoldStartTimestamp);

    // Verify linear active chain from finalLeaf back to headA includes summaryEntry AND midSystem AND midModel AND midThinking
    const activeChainIds: string[] = [];
    let curr: string | null = finalLeaf;
    while (curr !== null) {
      activeChainIds.push(curr);
      curr = byId.get(curr)?.parentId ?? null;
    }
    assert.ok(activeChainIds.includes(summaryEntry.id));
    assert.ok(activeChainIds.includes(midSystem));
    assert.ok(activeChainIds.includes(midModel));
    assert.ok(activeChainIds.includes(midThinking));

    // Verify no node inside the replacement segment forked into multiple children
    const childrenCount = new Map<string, number>();
    for (const e of outcome.entries) {
      if (e.parentId) childrenCount.set(e.parentId, (childrenCount.get(e.parentId) ?? 0) + 1);
    }
    assert.equal(childrenCount.get(summaryEntry.id), 1);
    assert.equal(childrenCount.get(midSystem), 1);

    // 3. CompactionEntry.firstKeptEntryId remapped cleanly (for both baked entry and deduped snapshot)
    const comp1 = byId.get(compId);
    assert.equal(comp1?.type, "compaction");
    if (comp1?.type === "compaction") {
      assert.equal(comp1.firstKeptEntryId, summaryEntry.id);
    }
    const comp2 = byId.get(comp2Id);
    assert.equal(comp2?.type, "compaction");
    if (comp2?.type === "compaction") {
      assert.equal(comp2.firstKeptEntryId, afterDsUser);
    }

    // 4. Reloaded SessionManager context preserves model, thinkingLevel, tools, and system sections
    const tempFile = join(dir, "baked-check.jsonl");
    writeFileSync(tempFile, serializeSessionJsonl(outcome.header, outcome.entries), "utf8");
    const reloaded = SessionManager.open(tempFile, dir);
    const ctx = reloaded.buildSessionContext();
    assert.deepEqual(ctx.model, { provider: "openai", modelId: "gpt-5" });
    assert.equal(ctx.thinkingLevel, "high");
    assert.ok(getCurrentTools(ctx.messages).some((t) => t.name === "delegate_task"));
    assert.equal(getCurrentSystemMessage(ctx.messages)?.sections?.mode, "delegation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-3: delete-subtree rejects deleting setup ancestors (thinking_level_change / model_change) of root system entry, while allowing mid-conversation system deltas", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p1-3-root-setup-"));
  try {
    const sm = SessionManager.create(dir, dir);
    const t0 = sm.appendThinkingLevelChange("medium");
    const m0 = sm.appendModelChange("anthropic", "claude-sonnet-4-5");
    sm.appendMessage({ role: "system", content: "Root system prompt", timestamp: Date.now() });
    const u1 = sm.appendMessage({ role: "user", content: "Turn 1", timestamp: Date.now() });
    const midSys = sm.appendMessage({ role: "system", content: "Mid tool delta", timestamp: Date.now() });
    const leaf = sm.appendMessage({ role: "user", content: "Turn 2", timestamp: Date.now() });

    const parsed = parseSessionEntries(readFileSync(sm.getSessionFile()!, "utf8"));

    for (const setupId of [t0, m0]) {
      const attempt = planDeleteSubtree(parsed, setupId, { currentLeafId: leaf });
      assert.equal(attempt.plan.valid, false);
      assert.match(attempt.plan.reason ?? "", /root system initialization/i);
    }

    // Deleting mid-conversation system delta after u1 must still be allowed
    const midAttempt = planDeleteSubtree(parsed, midSys, { currentLeafId: leaf });
    assert.equal(midAttempt.plan.valid, true);
    assert.equal(midAttempt.plan.nextLeafId, u1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P2: validateSessionTree rejects orphan context_edit, dangling compaction.firstKeptEntryId, and missing fold anchors; unsaved session returns friendly error", async () => {
  const header: SessionHeader = {
    type: "session",
    version: 3,
    id: "sess_p2",
    timestamp: new Date().toISOString(),
    cwd: "/project",
  };
  const root: SessionEntry = {
    type: "model_change",
    id: "root",
    parentId: null,
    timestamp: new Date().toISOString(),
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  };

  assert.throws(
    () =>
      validateSessionTree(
        header,
        [
          root,
          {
            type: "context_edit",
            id: "ce1",
            parentId: "root",
            timestamp: new Date().toISOString(),
            targetId: "gone",
            replacement: null,
          },
        ],
        "ce1",
      ),
    /orphan context_edit/,
  );

  assert.throws(
    () =>
      validateSessionTree(
        header,
        [
          root,
          {
            type: "compaction",
            id: "c1",
            parentId: "root",
            timestamp: new Date().toISOString(),
            summary: "s",
            firstKeptEntryId: "gone",
            tokensBefore: 100,
          },
        ],
        "c1",
      ),
    /dangling firstKeptEntryId/,
  );

  assert.throws(
    () =>
      validateSessionTree(
        header,
        [
          root,
          {
            type: "custom",
            id: "f1",
            parentId: "root",
            timestamp: new Date().toISOString(),
            customType: "self-context-fold",
            data: {
              version: 1,
              batchId: "b_bad",
              createdAt: new Date().toISOString(),
              ranges: [{ startId: "root", endId: "missing_end", summary: "x" }],
            },
          },
        ],
        "f1",
        { validateActiveFolds: true },
      ),
    /missing endId/,
  );

  // Unsaved session file friendly errors (no raw ENOENT)
  const missingFile = join(tmpdir(), `nonexistent-pi-session-${Date.now()}.jsonl`);
  await assert.rejects(
    () => pruneSessionFile(missingFile, { dryRun: true }),
    /not been persisted to disk yet/i,
  );
  const delMissing = await deleteSubtreeFromSessionFile(missingFile, "abc", { dryRun: true });
  assert.equal(delMissing.valid, false);
  if (!delMissing.valid) {
    assert.match(delMissing.reason, /not been persisted to disk yet/i);
  }
});
