import assert from "node:assert/strict";
import {
  appendFileSync,
  createWriteStream,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type FileEntry,
  type KeybindingsManager,
  type ModelRegistry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { EnhancedTreeSelectorComponent } from "../src/enhanced-tree-ui.ts";
import enhancedTreeExtension, { commitRangeCompactionAndReload } from "../src/index.ts";
import { ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, getRollingBackupPath } from "../src/prune.ts";
import { runCompactRangeInSubprocessWithMetrics } from "../src/prune-runner.ts";
import { ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE, resolveSnappedRange } from "../src/range-compaction.ts";
import {
  DEFAULT_MAX_MESSAGE_TEXT_CHARS,
  DEFAULT_MAX_TOOL_CALL_ARGS_CHARS,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  DEFAULT_MAX_TOTAL_SERIALIZED_CHARS,
  safeSlicePrefix,
  safeSliceSuffix,
  serializeRangeMessagesWithBudget,
  summarizeSelectedRange,
} from "../src/summarizer.ts";
import type { EnhancedTreeAction } from "../src/types.ts";

function makeUsage(totalTokens = 1000, costTotal = 0.02): Usage {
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

function makeAssistantMessage(text: string, tokens = 1000, cost = 0.02): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(tokens, cost),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function createStubTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
}

test("100MB+ real subprocess compact-range shrinks file <1MB, keeps peak heap <80MB, dedups overwrite types, and preserves 100% semantics (pruneAfter=false and pruneAfter=true)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-compact-100mb-"));
  const sessionId = `compact-100mb-${Date.now()}`;
  const sessionFileFalse = join(dir, `${sessionId}-false.jsonl`);
  const sessionFileTrue = join(dir, `${sessionId}-true.jsonl`);
  const backupPath = getRollingBackupPath(sessionId);

  try {
    const stream = createWriteStream(sessionFileFalse, {
      encoding: "utf8",
      highWaterMark: 256 * 1024,
    });
    const writeLine = async (obj: FileEntry) => {
      if (!stream.write(`${JSON.stringify(obj)}\n`)) {
        await new Promise<void>((res) => stream.once("drain", res));
      }
    };

    const ts = "2026-02-01T00:00:00.000Z";
    await writeLine({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: ts,
      cwd: dir,
    });

    const sysId = "sys0";
    await writeLine({
      type: "message",
      id: sysId,
      parentId: null,
      timestamp: ts,
      message: { role: "system", content: "Root system prompt", timestamp: 1700000000000 },
    });

    // Head turns + normal custom + custom_message + active head fold
    const headU = "head_u1";
    await writeLine({
      type: "message",
      id: headU,
      parentId: sysId,
      timestamp: ts,
      message: { role: "user", content: "Head premise", timestamp: 1700000001000 },
    });
    const headA = "head_a1";
    await writeLine({
      type: "message",
      id: headA,
      parentId: headU,
      timestamp: ts,
      message: makeAssistantMessage("Head acknowledged"),
    });
    const headCustom = "head_user_custom";
    await writeLine({
      type: "custom",
      customType: "user-note-meta",
      id: headCustom,
      parentId: headA,
      timestamp: ts,
      data: { note: "keep-head-custom" },
    });
    const headCustomMsg = "head_cm";
    await writeLine({
      type: "custom_message",
      customType: "pinned-rule",
      id: headCustomMsg,
      parentId: headCustom,
      timestamp: ts,
      content: "Keep pinned rule intact",
      display: true,
    });
    const headFoldId = "fold_head";
    await writeLine({
      type: "custom",
      customType: "self-context-fold",
      id: headFoldId,
      parentId: headCustomMsg,
      timestamp: ts,
      data: {
        version: 1,
        batchId: "b_head",
        createdAt: ts,
        ranges: [{ startId: headU, endId: headA, summary: "Head folded", originalEntryCount: 2 }],
      },
    });

    // Unlabeled dead side branch
    const sideU = "side_dead_u";
    await writeLine({
      type: "message",
      id: sideU,
      parentId: headFoldId,
      timestamp: ts,
      message: { role: "user", content: "Abandoned side branch", timestamp: 1700000002000 },
    });
    await writeLine({
      type: "custom",
      customType: "delegation-state",
      id: "side_ds_1",
      parentId: sideU,
      timestamp: ts,
      data: { side: 1, pad: "S".repeat(95 * 1024) },
    });
    const sideLeaf = "side_dead_leaf";
    await writeLine({
      type: "custom",
      customType: "delegation-state",
      id: sideLeaf,
      parentId: "side_ds_1",
      timestamp: ts,
      data: { side: 2, pad: "S".repeat(95 * 1024) },
    });

    // Bookmarked side branch
    const bmU = "bm_u";
    await writeLine({
      type: "message",
      id: bmU,
      parentId: headFoldId,
      timestamp: ts,
      message: { role: "user", content: "Bookmarked experiment", timestamp: 1700000003000 },
    });
    const bmLbl = "bm_lbl";
    await writeLine({
      type: "label",
      id: bmLbl,
      parentId: bmU,
      timestamp: ts,
      targetId: bmU,
      label: "keep-bm",
    });

    // Middle range [midStart .. midEnd] with ~550 redundant 95KB delegation-state/bg-state snapshots + fold/unfold(last)
    let parentId = headFoldId;
    const midStart = "mid_u1";
    await writeLine({
      type: "message",
      id: midStart,
      parentId,
      timestamp: ts,
      message: { role: "user", content: "Start noisy middle exploration", timestamp: 1700000004000 },
    });
    parentId = midStart;

    await writeLine({
      type: "custom",
      customType: "mid-plugin-config",
      id: "mid_cfg",
      parentId,
      timestamp: ts,
      data: { mode: "middle-preserved" },
    });
    parentId = "mid_cfg";

    const dsPayload = "D".repeat(95 * 1024);
    const bgPayload = "B".repeat(55 * 1024);
    for (let i = 0; i < 520; i++) {
      const dsId = `mid_ds_${i}`;
      await writeLine({
        type: "custom",
        customType: "delegation-state",
        id: dsId,
        parentId,
        timestamp: ts,
        data: { phase: "mid", seq: i, blob: dsPayload },
      });
      parentId = dsId;
      if (i % 6 === 0) {
        const bgId = `mid_bg_${i}`;
        await writeLine({
          type: "custom",
          customType: "delegation-bg-state",
          id: bgId,
          parentId,
          timestamp: ts,
          data: { phase: "mid-bg", seq: i, blob: bgPayload },
        });
        parentId = bgId;
      }
    }

    const midFoldEnd = "mid_fold_end";
    await writeLine({
      type: "message",
      id: midFoldEnd,
      parentId,
      timestamp: ts,
      message: makeAssistantMessage("Mid intermediate turn"),
    });
    parentId = midFoldEnd;

    // Middle fold + unfold(target: "last") that popped b_mid (must NOT pop b_head after graft!)
    await writeLine({
      type: "custom",
      customType: "self-context-fold",
      id: "mid_fold_ctrl",
      parentId,
      timestamp: ts,
      data: {
        version: 1,
        batchId: "b_mid",
        createdAt: ts,
        ranges: [{ startId: midStart, endId: midFoldEnd, summary: "Mid folded", originalEntryCount: 2 }],
      },
    });
    await writeLine({
      type: "custom",
      customType: "self-context-unfold",
      id: "mid_unfold_ctrl",
      parentId: "mid_fold_ctrl",
      timestamp: ts,
      data: {
        version: 1,
        createdAt: ts,
        target: "last",
        unfoldedBatchIds: ["b_mid"],
      },
    });
    parentId = "mid_unfold_ctrl";

    const midEnd = "mid_end_a";
    await writeLine({
      type: "message",
      id: midEnd,
      parentId,
      timestamp: ts,
      message: makeAssistantMessage("Middle phase completed"),
    });
    parentId = midEnd;

    // Tail range [tailU1 .. leaf] with ~620 redundant 95KB snapshots + normal custom + custom_message + branch_summary + fold + label
    const tailU1 = "tail_u1";
    await writeLine({
      type: "message",
      id: tailU1,
      parentId,
      timestamp: ts,
      message: { role: "user", content: "Tail step 1", timestamp: 1700000005000 },
    });
    parentId = tailU1;

    const tailCustom1 = "tail_custom_keep_1";
    await writeLine({
      type: "custom",
      customType: "tail-custom-keep",
      id: tailCustom1,
      parentId,
      timestamp: ts,
      data: { seq: 1, keepAll: true },
    });
    parentId = tailCustom1;

    for (let i = 0; i < 620; i++) {
      const dsId = `tail_ds_${i}`;
      await writeLine({
        type: "custom",
        customType: "delegation-state",
        id: dsId,
        parentId,
        timestamp: ts,
        data: { phase: "tail", seq: i, blob: dsPayload },
      });
      parentId = dsId;
      if (i % 6 === 0) {
        const bgId = `tail_bg_${i}`;
        await writeLine({
          type: "custom",
          customType: "delegation-bg-state",
          id: bgId,
          parentId,
          timestamp: ts,
          data: { phase: "tail-bg", seq: i, blob: bgPayload },
        });
        parentId = bgId;
      }
    }

    const tailCustom2 = "tail_custom_keep_2";
    await writeLine({
      type: "custom",
      customType: "tail-custom-keep",
      id: tailCustom2,
      parentId,
      timestamp: ts,
      data: { seq: 2, keepAll: true },
    });
    parentId = tailCustom2;

    const tailCustomMsg = "tail_cm";
    await writeLine({
      type: "custom_message",
      customType: "tail-notice",
      id: tailCustomMsg,
      parentId,
      timestamp: ts,
      content: "Tail custom message preserved",
      display: true,
    });
    parentId = tailCustomMsg;

    const tailBranchSummary = "tail_bs";
    await writeLine({
      type: "branch_summary",
      id: tailBranchSummary,
      parentId,
      timestamp: ts,
      fromId: tailCustomMsg,
      summary: "Tail nested branch summary preserved",
    });
    parentId = tailBranchSummary;

    const tailA1 = "tail_a1";
    await writeLine({
      type: "message",
      id: tailA1,
      parentId,
      timestamp: ts,
      message: makeAssistantMessage("Tail reply 1", 9500, 0.42),
    });
    parentId = tailA1;

    await writeLine({
      type: "custom",
      customType: "self-context-fold",
      id: "tail_fold_ctrl",
      parentId,
      timestamp: ts,
      data: {
        version: 1,
        batchId: "b_tail",
        createdAt: ts,
        ranges: [{ startId: tailU1, endId: tailA1, summary: "Tail folded", originalEntryCount: 2 }],
      },
    });
    parentId = "tail_fold_ctrl";

    await writeLine({
      type: "label",
      id: "tail_u1_lbl",
      parentId,
      timestamp: ts,
      targetId: tailU1,
      label: "tail-milestone",
    });
    parentId = "tail_u1_lbl";

    const leafId = "tail_leaf";
    await writeLine({
      type: "message",
      id: leafId,
      parentId,
      timestamp: ts,
      message: { role: "user", content: "Final active user turn", timestamp: 1700000006000 },
    });

    await new Promise<void>((res, rej) => {
      stream.on("error", rej);
      stream.once("close", res);
      stream.end();
    });

    const originalSize = statSync(sessionFileFalse).size;
    assert.ok(
      originalSize > 100 * 1024 * 1024,
      `Expected >100MB fixture, got ${(originalSize / (1024 * 1024)).toFixed(2)} MB`,
    );

    // Duplicate fixture for pruneAfter=true run
    copyFileSync(sessionFileFalse, sessionFileTrue);

    const HEAP_BUDGET_BYTES = 80 * 1024 * 1024;
    const summaryInput = {
      summary: "## Goal & Scope of This Segment\nExplored middle task and finalized config.",
      readFiles: ["src/a.ts"],
      modifiedFiles: ["src/b.ts"],
      usage: makeUsage(300, 0.01),
    };

    // 1. Subprocess compact-range with pruneAfter: false
    const outcomeFalse = await runCompactRangeInSubprocessWithMetrics(sessionFileFalse, {
      anchorEntryId: midStart,
      cursorEntryId: midEnd,
      summary: summaryInput,
      label: "compacted-mid",
      pruneAfter: false,
      currentLeafId: leafId,
    });
    assert.ok(
      outcomeFalse.metrics.heapUsedBytes < HEAP_BUDGET_BYTES,
      `compact-range (pruneAfter=false) peak heapUsed ${(outcomeFalse.metrics.heapUsedBytes / (1024 * 1024)).toFixed(2)} MB exceeded 80 MB`,
    );
    const sizeFalse = statSync(sessionFileFalse).size;
    assert.ok(
      sizeFalse < 1024 * 1024,
      `Expected output <1MB for pruneAfter=false, got ${sizeFalse} bytes`,
    );
    assert.equal(outcomeFalse.result.report.finalBytes, sizeFalse);
    assert.ok(outcomeFalse.result.report.dedupedSnapshotCount > 1000);

    const reloadedFalse = SessionManager.open(sessionFileFalse, dir);
    assert.equal(reloadedFalse.getLeafId(), outcomeFalse.result.report.persistedLeafId);

    // Side branch and pre-compaction branch remain intact when pruneAfter=false
    assert.ok(reloadedFalse.getEntry(sideU));
    assert.ok(reloadedFalse.getEntry(bmU));
    assert.ok(reloadedFalse.getEntry(midStart));

    // Only 1 latest delegation-state & delegation-bg-state per surviving branch leaf (old + grafted + side)
    const dsEntriesFalse = reloadedFalse
      .getEntries()
      .filter((e) => e.type === "custom" && e.customType === "delegation-state");
    const bgEntriesFalse = reloadedFalse
      .getEntries()
      .filter((e) => e.type === "custom" && e.customType === "delegation-bg-state");
    assert.equal(dsEntriesFalse.length, 3); // side_ds latest + old branch latest + grafted branch latest
    assert.equal(bgEntriesFalse.length, 2); // old branch latest + grafted branch latest

    // Normal custom & custom_message entries are 100% preserved (NEVER deduplicated!)
    const graftedBranchFalse = reloadedFalse.getBranch();
    assert.equal(
      graftedBranchFalse.filter((e) => e.type === "custom" && e.customType === "tail-custom-keep")
        .length,
      2,
    );
    assert.ok(
      graftedBranchFalse.some((e) => e.type === "custom" && e.customType === "user-note-meta"),
    );
    assert.ok(
      graftedBranchFalse.some((e) => e.type === "custom" && e.customType === "mid-plugin-config"),
    );
    assert.ok(
      graftedBranchFalse.some(
        (e) => e.type === "custom_message" && e.customType === "pinned-rule",
      ),
    );
    assert.ok(
      graftedBranchFalse.some(
        (e) => e.type === "custom_message" && e.customType === "tail-notice",
      ),
    );

    // idMap + labels + zeroed usage + active folds
    const idMapEntryFalse = graftedBranchFalse.find(
      (e) => e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
    );
    assert.ok(idMapEntryFalse && idMapEntryFalse.type === "custom");
    const mappedTailU1 = outcomeFalse.result.graftOutcome.idMap.get(tailU1);
    const mappedTailA1 = outcomeFalse.result.graftOutcome.idMap.get(tailA1);
    const mappedLeaf = outcomeFalse.result.graftOutcome.idMap.get(leafId);
    assert.ok(mappedTailU1 && mappedTailA1 && mappedLeaf);
    assert.equal(reloadedFalse.getLabel(outcomeFalse.result.graftOutcome.summaryEntryId), "compacted-mid");
    assert.equal(reloadedFalse.getLabel(mappedTailU1), "tail-milestone");

    const ctxFalse = reloadedFalse.buildSessionContext();
    const clonedAsst = ctxFalse.messages.find(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "text" && b.text === "Tail reply 1"),
    );
    assert.ok(clonedAsst && clonedAsst.role === "assistant");
    assert.equal(clonedAsst.usage.totalTokens, 0);
    assert.equal(clonedAsst.usage.cost.total, 0);
    assert.ok(ctxFalse.messages.some((m) => m.role === "branchSummary"));
    assert.ok(
      ctxFalse.messages.some(
        (m) => m.role === "branchSummary" && m.summary.includes("Tail nested branch summary preserved"),
      ),
    );

    // Verify self-context-fold ledger on grafted branch kept b_head & remapped b_tail intact
    const branchIdSetFalse = new Set(graftedBranchFalse.map((e) => e.id));
    const foldsOnBranch = graftedBranchFalse.filter(
      (e): e is Extract<typeof e, { type: "custom" }> =>
        e.type === "custom" && e.customType === "self-context-fold",
    );
    assert.equal(foldsOnBranch.length, 2);
    const tailFoldData = foldsOnBranch[1]!.data as {
      batchId: string;
      ranges: Array<{ startId: string; endId: string }>;
    };
    assert.equal(tailFoldData.batchId, "b_tail");
    assert.equal(tailFoldData.ranges[0]!.startId, mappedTailU1);
    assert.equal(tailFoldData.ranges[0]!.endId, mappedTailA1);
    assert.ok(branchIdSetFalse.has(tailFoldData.ranges[0]!.startId));
    assert.ok(branchIdSetFalse.has(tailFoldData.ranges[0]!.endId));

    // 2. Subprocess compact-range with pruneAfter: true
    const outcomeTrue = await runCompactRangeInSubprocessWithMetrics(sessionFileTrue, {
      anchorEntryId: midStart,
      cursorEntryId: midEnd,
      summary: summaryInput,
      label: "compacted-mid-pruned",
      pruneAfter: true,
      currentLeafId: leafId,
    });
    assert.ok(
      outcomeTrue.metrics.heapUsedBytes < HEAP_BUDGET_BYTES,
      `compact-range (pruneAfter=true) peak heapUsed ${(outcomeTrue.metrics.heapUsedBytes / (1024 * 1024)).toFixed(2)} MB exceeded 80 MB`,
    );
    const sizeTrue = statSync(sessionFileTrue).size;
    assert.ok(
      sizeTrue < 1024 * 1024,
      `Expected output <1MB for pruneAfter=true, got ${sizeTrue} bytes`,
    );
    assert.equal(outcomeTrue.result.report.finalBytes, sizeTrue);
    assert.ok(existsSync(backupPath));
    assert.equal(statSync(backupPath).size, originalSize);

    const reloadedTrue = SessionManager.open(sessionFileTrue, dir);
    assert.equal(reloadedTrue.getLeafId(), outcomeTrue.result.report.persistedLeafId);
    // Dead side branch & unbookmarked midStart pruned; bookmarked bmU kept
    assert.equal(reloadedTrue.getEntry(sideU), undefined);
    assert.equal(reloadedTrue.getEntry(midStart), undefined);
    assert.ok(reloadedTrue.getEntry(bmU));
    // Only 1 latest delegation-state & 1 latest delegation-bg-state on grafted branch
    assert.equal(
      reloadedTrue
        .getEntries()
        .filter((e) => e.type === "custom" && e.customType === "delegation-state").length,
      1,
    );
    assert.equal(
      reloadedTrue
        .getEntries()
        .filter((e) => e.type === "custom" && e.customType === "delegation-bg-state").length,
      1,
    );
    const graftedBranchTrue = reloadedTrue.getBranch();
    assert.equal(
      graftedBranchTrue.filter((e) => e.type === "custom" && e.customType === "tail-custom-keep")
        .length,
      2,
    );
  } finally {
    if (existsSync(backupPath)) rmSync(backupPath, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess compact-range supports prefix_compaction with delegation-state deduplication and firstKeptEntryId remapping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-compact-prefix-"));
  const backups = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const u1 = sm.appendMessage({ role: "user", content: "Turn 1", timestamp: Date.now() });
    const a1 = sm.appendMessage(makeAssistantMessage("Reply 1"));
    const comp1 = sm.appendCompaction("Old compaction", u1, 2000);
    const midU = sm.appendMessage({ role: "user", content: "Middle turn", timestamp: Date.now() });
    const midA = sm.appendMessage(makeAssistantMessage("Middle reply"));
    // Tail starts with superseded delegation-state entries before tailU
    const ds1 = sm.appendCustomEntry("delegation-state", { seq: 1 });
    const tailU = sm.appendMessage({ role: "user", content: "Kept tail", timestamp: Date.now() });
    const ds2 = sm.appendCustomEntry("delegation-state", { seq: 2 });
    const leaf = sm.appendMessage(makeAssistantMessage("Tail final"));

    const sessionFile = sm.getSessionFile()!;
    backups.add(getRollingBackupPath(sm.getSessionId()));

    // Selecting [comp1 .. midA] straddles comp1 -> prefix_compaction!
    // And tail[0] is ds1 (which gets deduped in favor of ds2!), so firstKeptEntryId must remap cleanly to tailU.
    const outcome = await runCompactRangeInSubprocessWithMetrics(sessionFile, {
      anchorEntryId: comp1,
      cursorEntryId: midA,
      summary: { summary: "Merged prefix compaction", readFiles: [], modifiedFiles: [] },
      label: "prefix-lbl",
      pruneAfter: false,
      currentLeafId: leaf,
    });
    assert.equal(outcome.result.graftOutcome.graftKind, "prefix_compaction");
    assert.equal(outcome.result.report.dedupedSnapshotCount, 1);

    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getEntry(ds1), undefined);
    assert.ok(reloaded.getEntry(ds2));
    const newComp = reloaded.getEntry(outcome.result.graftOutcome.summaryEntryId);
    assert.ok(newComp && newComp.type === "compaction");
    assert.equal(newComp.firstKeptEntryId, tailU);
    assert.equal(reloaded.getLabel(newComp.id), "prefix-lbl");
    const ctx = reloaded.buildSessionContext();
    assert.ok(ctx.messages.some((m) => m.role === "compactionSummary"));
    assert.ok(ctx.messages.some((m) => m.role === "user" && m.content === "Kept tail"));
    void a1;
    void midU;
  } finally {
    for (const bp of backups) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("commitRangeCompactionAndReload runs in subprocess and shrinks redundant delegation-state even when pruneAfter=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-commit-dedup-"));
  const backups = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    sm.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
    const midU = sm.appendMessage({ role: "user", content: "Mid", timestamp: Date.now() });
    const midA = sm.appendMessage(makeAssistantMessage("Mid ack"));
    const tailU = sm.appendMessage({ role: "user", content: "Tail", timestamp: Date.now() });
    const big = "X".repeat(16 * 1024);
    for (let i = 0; i < 40; i++) {
      sm.appendCustomEntry("delegation-state", { seq: i, blob: big });
    }
    const leaf = sm.appendMessage(makeAssistantMessage("Leaf"));

    const sessionFile = sm.getSessionFile()!;
    const sizeBefore = statSync(sessionFile).size;
    backups.add(getRollingBackupPath(sm.getSessionId()));

    const notifications: Array<{ message: string; level: string }> = [];
    const ctx = {
      sessionManager: {
        getSessionFile: () => sessionFile,
        getSessionDir: () => dir,
        getLeafId: () => leaf,
        getCwd: () => dir,
      },
      isIdle: () => true,
      waitForIdle: async () => {},
      ui: {
        notify: (message: string, level: string) => notifications.push({ message, level }),
      },
      switchSession: async (
        _path: string,
        opts?: { withSession?: (nextCtx: unknown) => Promise<void> },
      ) => {
        await opts?.withSession?.({
          ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
        });
        return { cancelled: false };
      },
    } as unknown as ExtensionCommandContext;

    const ok = await commitRangeCompactionAndReload(
      ctx,
      midU,
      midA,
      { summary: "Compacted", readFiles: [], modifiedFiles: [] },
      undefined,
      false,
    );
    assert.equal(ok, true);
    assert.ok(notifications.some((n) => /Deduplicated \d+ overwrite snapshots/.test(n.message)));
    assert.ok(statSync(sessionFile).size < sizeBefore * 0.2);

    const reloaded = SessionManager.open(sessionFile, dir);
    assert.ok(reloaded.getBranch().some((e) => e.type === "branch_summary"));
    assert.equal(
      reloaded
        .getEntries()
        .filter((e) => e.type === "custom" && e.customType === "delegation-state").length,
      2, // 1 latest on old branch + 1 latest on grafted branch
    );
    void tailU;
  } finally {
    for (const bp of backups) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summarizer budget protection truncates oversized toolCall.arguments, toolResult, user/assistant/bashExecution, and enforces global cap", async () => {
  const hugeArgs = "A".repeat(250_000);
  const hugeToolRes = "R".repeat(80_000);
  const hugeUser = "U".repeat(80_000);
  const hugeAsst = "S".repeat(80_000);
  const hugeBash = "O".repeat(250_000);

  const assistantRes = serializeRangeMessagesWithBudget([
    {
      role: "assistant",
      content: [
        { type: "text", text: hugeAsst },
        { type: "toolCall", id: "tc1", name: "write", arguments: { path: "a.ts", content: hugeArgs } },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: makeUsage(),
      stopReason: "toolUse",
      timestamp: 1,
    },
  ]);
  const [asstTextSeg, toolCallsSeg] = assistantRes.split(/\n\n(?=\[Assistant tool calls\]:)/);
  assert.ok(asstTextSeg && asstTextSeg.length <= DEFAULT_MAX_MESSAGE_TEXT_CHARS);
  assert.match(asstTextSeg, /more characters truncated/);
  assert.ok(
    toolCallsSeg &&
      toolCallsSeg.length <= "[Assistant tool calls]: write()".length + DEFAULT_MAX_TOOL_CALL_ARGS_CHARS,
  );
  assert.match(toolCallsSeg, /truncated/);

  const toolResSeg = serializeRangeMessagesWithBudget([
    {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "write",
      content: [{ type: "text", text: hugeToolRes }],
      isError: false,
      timestamp: 2,
    },
  ]);
  assert.ok(toolResSeg.length <= DEFAULT_MAX_TOOL_RESULT_CHARS);
  assert.match(toolResSeg, /more characters truncated/);

  const userSeg = serializeRangeMessagesWithBudget([
    {
      role: "user",
      content: hugeUser,
      timestamp: 3,
    },
  ]);
  assert.ok(userSeg.length <= DEFAULT_MAX_MESSAGE_TEXT_CHARS);
  assert.match(userSeg, /more characters truncated/);

  const bashSeg = serializeRangeMessagesWithBudget([
    {
      role: "bashExecution",
      command: "cat big.log",
      output: hugeBash,
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 4,
    },
  ]);
  assert.ok(bashSeg.length <= DEFAULT_MAX_MESSAGE_TEXT_CHARS);
  assert.match(bashSeg, /more characters truncated/);

  // Global budget enforcement (default 200_000 and custom override 3_000) on 10MB+ message list
  const manyMsgs = Array.from({ length: 80 }, (_, idx) => ({
    role: "user" as const,
    content: `MSG_${idx}_` + "M".repeat(15_000),
    timestamp: idx,
  }));

  const defaultCapped = serializeRangeMessagesWithBudget(manyMsgs);
  assert.ok(defaultCapped.length <= DEFAULT_MAX_TOTAL_SERIALIZED_CHARS);
  assert.match(defaultCapped, /conversation truncated at 200,000 character budget/);
  assert.match(defaultCapped, /MSG_0_/);
  assert.match(defaultCapped, /MSG_79_/);

  const customCapped = serializeRangeMessagesWithBudget(manyMsgs, { maxTotalChars: 3_000 });
  assert.ok(customCapped.length <= 3_000);
  assert.match(customCapped, /conversation truncated at 3,000 character budget/);

  // summarizeSelectedRange uses budgeted prompt when calling modelRegistry.complete
  const sm = SessionManager.inMemory("/project");
  const u1 = sm.appendMessage({ role: "user", content: "Start", timestamp: 1 });
  sm.appendMessage({ role: "user", content: "X".repeat(100_000), timestamp: 2 });
  const range = resolveSnappedRange(sm.getBranch(), u1, sm.getLeafId()!);
  assert.equal(range.valid, true);
  if (!range.valid) return;

  let capturedPrompt = "";
  const mockRegistry = {
    complete: async (
      _model: Model<Api>,
      payload: { messages: Array<{ content: Array<{ type: string; text: string }> }> },
    ) => {
      capturedPrompt = payload.messages[0]!.content[0]!.text;
      return {
        content: [{ type: "text", text: "Budgeted summary ok" }],
        stopReason: "stop",
        usage: makeUsage(100, 0.001),
      };
    },
  } as unknown as ModelRegistry;

  const sumOut = await summarizeSelectedRange(range, {
    model: { id: "mock-model", maxTokens: 4096 } as Model<Api>,
    modelRegistry: mockRegistry,
    budget: { maxTotalChars: 2_500 },
  });
  assert.equal(sumOut.summary, "Budgeted summary ok");
  assert.ok(capturedPrompt.length < 5_000);
  assert.match(capturedPrompt, /truncated/);
});

function assertWellFormedUtf16(str: string, context: string): void {
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.equal(
    loneSurrogateRe.test(str),
    false,
    `${context}: output contains lone UTF-16 surrogate`,
  );
  const maybeWithIsWellFormed = str as string & { isWellFormed?: () => boolean };
  if (typeof maybeWithIsWellFormed.isWellFormed === "function") {
    assert.equal(
      maybeWithIsWellFormed.isWellFormed(),
      true,
      `${context}: String.prototype.isWellFormed() returned false`,
    );
  }
}

test("summarizer UTF-16 surrogate-safe truncation preserves well-formed emoji and supplementary-plane chars across all boundaries", () => {
  // 1. Direct safeSlicePrefix / safeSliceSuffix verification at exact high/low surrogate cut points
  const sample = "A🚀🧪𠀀Z";
  for (let len = 0; len <= sample.length + 1; len++) {
    const pre = safeSlicePrefix(sample, len);
    const suf = safeSliceSuffix(sample, len);
    assert.ok(pre.length <= len);
    assert.ok(suf.length <= len);
    assertWellFormedUtf16(pre, `safeSlicePrefix(len=${len})`);
    assertWellFormedUtf16(suf, `safeSliceSuffix(len=${len})`);
  }
  assert.equal(safeSlicePrefix("🚀", 1), "");
  assert.equal(safeSliceSuffix("🚀", 1), "");
  assert.equal(safeSlicePrefix("A🚀B", 2), "A");
  assert.equal(safeSliceSuffix("A🚀B", 2), "B");

  // Pre-existing boundary lone surrogates and consecutive lone surrogates
  const prefixLoneCases: Array<[string, number, string]> = [
    ["\uDC00A", 1, ""],
    ["A\uDC00", 2, "A"],
    ["A\uD800", 2, "A"],
    ["\uD800", 1, ""],
    ["\uDC00", 1, ""],
    ["A\uDC00\uDC00\uD800", 4, "A"],
    ["A\uDC00\uDC00", 3, "A"],
    ["🚀\uDC00", 3, "🚀"],
    ["\uD800\uD800🚀", 2, ""],
    ["🚀\uDC00\uDC00", 4, "🚀"],
  ];
  for (const [input, limit, expected] of prefixLoneCases) {
    const pre = safeSlicePrefix(input, limit);
    assert.equal(pre, expected);
    assertWellFormedUtf16(pre, `preLonePrefix(${JSON.stringify(input)}, ${limit})`);
  }

  const suffixLoneCases: Array<[string, number, string]> = [
    ["\uDC00A", 2, "A"],
    ["A\uDC00", 1, ""],
    ["A\uD800", 1, ""],
    ["\uD800", 1, ""],
    ["\uDC00", 1, ""],
    ["\uD800A", 2, "A"],
    ["\uDC00\uDC00\uD800\uD800A", 5, "A"],
    ["\uD800\uD800A", 3, "A"],
    ["\uD800🚀", 3, "🚀"],
    ["\uD800\uD800🚀", 4, "🚀"],
    ["🚀\uDC00\uDC00", 2, ""],
  ];
  for (const [input, limit, expected] of suffixLoneCases) {
    const suf = safeSliceSuffix(input, limit);
    assert.equal(suf, expected);
    assertWellFormedUtf16(suf, `preLoneSuffix(${JSON.stringify(input)}, ${limit})`);
  }

  // 2. Sweep offsets across every per-item budget boundary so 🚀/🧪/𠀀 land directly on cut points
  const emojiStream = "🚀🧪𠀀".repeat(120);
  for (const offset of [0, 1, 2, 3, 4, 5]) {
    const pad = "x".repeat(offset);

    // user (string and multi-block array)
    const userOut = serializeRangeMessagesWithBudget(
      [{ role: "user", content: `${pad}${emojiStream}`, timestamp: 1 }],
      { maxMessageTextChars: 128 },
    );
    assert.ok(userOut.length <= 128);
    assertWellFormedUtf16(userOut, `user(offset=${offset})`);

    const multiBlockOut = serializeRangeMessagesWithBudget(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "a".repeat(120 + offset) },
            { type: "text", text: emojiStream },
          ],
          timestamp: 1,
        },
      ],
      { maxMessageTextChars: 128 },
    );
    assert.ok(multiBlockOut.length <= 128);
    assertWellFormedUtf16(multiBlockOut, `userMultiBlock(offset=${offset})`);

    // assistant text + toolCall.arguments (plain string, escaped string, nested array/object)
    const asstOut = serializeRangeMessagesWithBudget(
      [
        {
          role: "assistant",
          content: [
            { type: "text", text: `${pad}${emojiStream}` },
            {
              type: "toolCall",
              id: `tc_${offset}`,
              name: "write",
              arguments: {
                payload: `${pad}${emojiStream}`,
                escaped: `${"\n".repeat(10)}${pad}${emojiStream}`,
                nested: [`${pad}🚀🧪`, `${pad}𠀀🚀`],
              },
            },
          ],
          api: "anthropic-messages",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: makeUsage(),
          stopReason: "toolUse",
          timestamp: 2,
        },
      ],
      { maxMessageTextChars: 192, maxToolCallArgsChars: 64 + offset * 3 },
    );
    assertWellFormedUtf16(asstOut, `assistant+toolCall(offset=${offset})`);

    // toolResult
    const toolResOut = serializeRangeMessagesWithBudget(
      [
        {
          role: "toolResult",
          toolCallId: `tc_${offset}`,
          toolName: "write",
          content: [{ type: "text", text: `${pad}${emojiStream}` }],
          isError: false,
          timestamp: 3,
        },
      ],
      { maxToolResultChars: 64 + offset },
    );
    assert.ok(toolResOut.length <= 64 + offset);
    assertWellFormedUtf16(toolResOut, `toolResult(offset=${offset})`);

    // bashExecution (command + output)
    const bashOut = serializeRangeMessagesWithBudget(
      [
        {
          role: "bashExecution",
          command: `echo ${pad}${emojiStream}`,
          output: `${pad}${emojiStream}`,
          exitCode: 0,
          cancelled: false,
          truncated: false,
          timestamp: 4,
        },
      ],
      { maxMessageTextChars: 160 + offset },
    );
    assert.ok(bashOut.length <= 160 + offset);
    assertWellFormedUtf16(bashOut, `bashExecution(offset=${offset})`);

    // branchSummary & compactionSummary (bodyBudget truncation)
    const bsOut = serializeRangeMessagesWithBudget(
      [
        {
          role: "branchSummary",
          summary: `${pad}${emojiStream}`,
          fromId: "u1",
          timestamp: 5,
        },
      ],
      { maxMessageTextChars: 256 + offset },
    );
    assert.ok(bsOut.length <= 256 + offset);
    assertWellFormedUtf16(bsOut, `branchSummary(offset=${offset})`);

    const csOut = serializeRangeMessagesWithBudget(
      [
        {
          role: "compactionSummary",
          summary: `${pad}${emojiStream}`,
          tokensBefore: 1200,
          timestamp: 6,
        },
      ],
      { maxMessageTextChars: 256 + offset },
    );
    assert.ok(csOut.length <= 256 + offset);
    assertWellFormedUtf16(csOut, `compactionSummary(offset=${offset})`);
  }

  // 3. Global head/tail truncation (both multi-message & fallback & ultra-tight maxTotalChars)
  const twoHugeEmojiMsgs = [
    { role: "user" as const, content: `HEAD_${"🚀🧪𠀀".repeat(300)}`, timestamp: 1 },
    { role: "user" as const, content: `${"🚀🧪𠀀".repeat(300)}_TAIL`, timestamp: 2 },
  ];
  for (const maxTotalChars of [120, 151, 185, 250, 350, 451, 600]) {
    const res = serializeRangeMessagesWithBudget(twoHugeEmojiMsgs, {
      maxMessageTextChars: 1_000,
      maxTotalChars,
    });
    assert.ok(res.length <= maxTotalChars, `Expected <= ${maxTotalChars}, got ${res.length}`);
    assertWellFormedUtf16(res, `globalTwoMsg(maxTotalChars=${maxTotalChars})`);
  }

  const manyEmojiMsgs = Array.from({ length: 12 }, (_, i) => ({
    role: "user" as const,
    content: `M${i}_${"🚀🧪𠀀".repeat(40)}`,
    timestamp: i,
  }));
  for (const maxTotalChars of [320, 500, 751, 1_100]) {
    const res = serializeRangeMessagesWithBudget(manyEmojiMsgs, {
      maxMessageTextChars: 400,
      maxTotalChars,
    });
    assert.ok(res.length <= maxTotalChars, `Expected <= ${maxTotalChars}, got ${res.length}`);
    assertWellFormedUtf16(res, `globalManyMsg(maxTotalChars=${maxTotalChars})`);
    assert.match(res, /character budget/);
  }
});

test("EnhancedTreeList caches resolveSnappedRange per (anchorId, selectedEntryId, filterVersion)", () => {
  const sm = SessionManager.inMemory("/project");
  const u1 = sm.appendMessage({ role: "user", content: "First", timestamp: 1 });
  sm.appendMessage(makeAssistantMessage("First reply"));
  const u2 = sm.appendMessage({ role: "user", content: "Second", timestamp: 2 });
  const a2 = sm.appendMessage(makeAssistantMessage("Second reply"));
  sm.appendMessage({ role: "user", content: "Third", timestamp: 3 });
  const leaf = sm.appendMessage(makeAssistantMessage("Third reply"));

  const actions: EnhancedTreeAction[] = [];
  const baseKb = getKeybindings();
  const stubKb = {
    matches: (data: string, id: string) =>
      id === "app.tree.filter.all"
        ? matchesKey(data, "ctrl+a")
        : baseKb.matches(data, id as never),
    getKeys: (id: string) =>
      id === "app.tree.filter.all" ? ["ctrl+a"] : baseKb.getKeys(id as never),
  } as unknown as KeybindingsManager;

  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    stubKb,
    (action) => actions.push(action),
  );
  const treeList = component.getTreeList();

  // Move to a2 and set anchor via Tab
  component.handleInput("\x1b[A"); // Third
  component.handleInput("\x1b[A"); // a2
  assert.equal(treeList.getSelectedNode()?.entry.id, a2);
  component.handleInput("\t");

  const r1 = treeList.getCurrentRangeResolution();
  const r2 = treeList.getCurrentRangeResolution();
  component.render(120);
  component.render(120);
  const stats1 = treeList.getRangeResolutionCacheStats();
  assert.strictEqual(r1, r2, "Repeated resolution at same (anchor, cursor) must return cached object reference");
  assert.equal(stats1.misses, 1);
  assert.equal(stats1.hits, 3);

  // Move up to u2 (1 new miss), render (hit), then move back down to a2 (cache hit!)
  component.handleInput("\x1b[A");
  assert.equal(treeList.getSelectedNode()?.entry.id, u2);
  component.render(120);
  component.render(120);
  const stats2 = treeList.getRangeResolutionCacheStats();
  assert.equal(stats2.misses, 2);
  assert.equal(stats2.hits, 4);

  component.handleInput("\x1b[B");
  assert.equal(treeList.getSelectedNode()?.entry.id, a2);
  component.render(120);
  const stats3 = treeList.getRangeResolutionCacheStats();
  assert.equal(stats3.misses, 2, "Revisiting previous cursor with same anchor & filter must hit cache");
  assert.equal(stats3.hits, 5);

  // Triggering Shift+C uses cached resolution (no extra miss)
  component.handleInput("C");
  const stats4 = treeList.getRangeResolutionCacheStats();
  assert.equal(stats4.misses, 2);
  assert.equal(stats4.hits, 6);
  assert.equal(actions.length, 1);

  // Changing filter mode (Ctrl+A -> all) clears/rotates filterVersion cache
  component.handleInput("\x01");
  component.render(120);
  const stats5 = treeList.getRangeResolutionCacheStats();
  assert.equal(stats5.misses, 3);

  // Changing anchor via Tab -> clear -> set at u2 creates a fresh cache entry for new anchorId
  component.handleInput("\t"); // clear anchor
  component.handleInput("\x1b[A"); // move to u2
  component.handleInput("\t"); // set anchor at u2
  component.render(120);
  const stats6 = treeList.getRangeResolutionCacheStats();
  assert.equal(stats6.misses, 4);
  void u1;
  void leaf;
});

test("subprocess compact-range matrix: empty-tail idmap, chronological non-overwrite custom preservation, stale anchor cleanup, middle bookmark pruning, bidirectional equivalence, and tool-span compaction boundary rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-compact-matrix-"));
  const backups = new Set<string>();
  try {
    // 1. Empty tail (selecting up to leaf) + middle non-overwrite custom entries + middle bookmark + pruneAfter=true
    const sm1 = SessionManager.create(dir, dir);
    sm1.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    const headU = sm1.appendMessage({ role: "user", content: "Head", timestamp: Date.now() });
    sm1.appendMessage(makeAssistantMessage("Head ack"));

    const midU = sm1.appendMessage({ role: "user", content: "Mid start", timestamp: Date.now() });
    const midCustom1 = sm1.appendCustomEntry("ext-audit", { seq: 1 });
    const midCustom2 = sm1.appendCustomEntry("ext-audit", { seq: 2 });
    const midCustomOther = sm1.appendCustomEntry("ext-tags", { tag: "alpha" });
    sm1.appendLabelChange(midU, "mid-milestone");
    const midLeaf = sm1.appendMessage(makeAssistantMessage("Mid leaf"));

    const file1 = sm1.getSessionFile()!;
    backups.add(getRollingBackupPath(sm1.getSessionId()));

    // Verify bidirectional equivalence via dryRun before live execution
    const dryForward = await runCompactRangeInSubprocessWithMetrics(file1, {
      anchorEntryId: midU,
      cursorEntryId: midLeaf,
      summary: { summary: "Compact to leaf", readFiles: [], modifiedFiles: [] },
      pruneAfter: true,
      dryRun: true,
      currentLeafId: midLeaf,
    });
    const dryReverse = await runCompactRangeInSubprocessWithMetrics(file1, {
      anchorEntryId: midLeaf,
      cursorEntryId: midU,
      summary: { summary: "Compact to leaf", readFiles: [], modifiedFiles: [] },
      pruneAfter: true,
      dryRun: true,
      currentLeafId: midLeaf,
    });
    assert.equal(dryForward.result.graftOutcome.compactedEntryCount, dryReverse.result.graftOutcome.compactedEntryCount);
    assert.equal(dryForward.result.graftOutcome.clonedTailCount, 0);
    assert.equal(dryReverse.result.graftOutcome.clonedTailCount, 0);
    assert.equal(dryForward.result.report.finalEntryCount, dryReverse.result.report.finalEntryCount);

    // Execute live with reverse endpoint order (midLeaf -> midU) and pruneAfter=true
    const live1 = await runCompactRangeInSubprocessWithMetrics(file1, {
      anchorEntryId: midLeaf,
      cursorEntryId: midU,
      summary: { summary: "Compact to leaf", readFiles: [], modifiedFiles: [] },
      pruneAfter: true,
      currentLeafId: midLeaf,
    });
    assert.equal(live1.result.graftOutcome.clonedTailCount, 0);

    const reloaded1 = SessionManager.open(file1, dir);
    assert.equal(reloaded1.getLeafId(), live1.result.report.persistedLeafId);
    // Middle bookmark did NOT retain abandoned pre-compaction branch; label migrated onto summaryEntryId!
    assert.equal(reloaded1.getEntry(midU), undefined);
    assert.equal(reloaded1.getEntry(midLeaf), undefined);
    assert.equal(reloaded1.getLabel(live1.result.graftOutcome.summaryEntryId), "mid-milestone");
    assert.ok(reloaded1.getEntry(headU));

    // Empty tail still emits enhanced-tree-compaction-idmap and maps middle cloned custom entries
    const branch1 = reloaded1.getBranch();
    const idMapEntry1 = branch1.find(
      (e): e is Extract<typeof e, { type: "custom" }> =>
        e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE,
    );
    assert.ok(idMapEntry1);
    const idMapObj1 = (idMapEntry1.data as { idMap: Record<string, string> }).idMap;
    assert.ok(idMapObj1[midCustom1] && idMapObj1[midCustom2] && idMapObj1[midCustomOther]);
    const auditSeqs1 = branch1
      .filter((e): e is Extract<typeof e, { type: "custom" }> => e.type === "custom" && e.customType === "ext-audit")
      .map((e) => (e.data as { seq: number }).seq);
    assert.deepEqual(auditSeqs1, [1, 2]);

    // 2. Non-empty tail with same-type non-overwrite custom + stale vs fold-protected leaf anchor under pruneAfter=true
    const sm2 = SessionManager.create(dir, dir);
    sm2.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    sm2.appendMessage({ role: "user", content: "Head", timestamp: Date.now() });
    const m2Start = sm2.appendMessage({ role: "user", content: "Mid start", timestamp: Date.now() });
    const m2CustomA = sm2.appendCustomEntry("ext-trace", { seq: 1 });
    const m2CustomB = sm2.appendCustomEntry("ext-trace", { seq: 2 });
    sm2.appendLabelChange(m2Start, "absorbed-mid-bm");
    const m2End = sm2.appendMessage(makeAssistantMessage("Mid end"));

    const t2User = sm2.appendMessage({ role: "user", content: "Tail user", timestamp: Date.now() });
    sm2.appendCustomEntry("ext-trace", { seq: 3 });
    sm2.appendCustomEntry(ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, { targetLeafId: t2User }); // stale anchor
    const keepAnchor = sm2.appendCustomEntry(ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, { targetLeafId: t2User });
    const t2Leaf = sm2.appendMessage(makeAssistantMessage("Tail leaf"));
    sm2.appendCustomEntry("self-context-fold", {
      batchId: "b_anchor_keep",
      createdAt: new Date().toISOString(),
      ranges: [{ startId: keepAnchor, endId: t2Leaf, summary: "Keep anchor fold", originalEntryCount: 2 }],
    });

    const file2 = sm2.getSessionFile()!;
    backups.add(getRollingBackupPath(sm2.getSessionId()));

    const live2 = await runCompactRangeInSubprocessWithMetrics(file2, {
      anchorEntryId: m2Start,
      cursorEntryId: m2End,
      summary: { summary: "Compact mid", readFiles: [], modifiedFiles: [] },
      label: "explicit-lbl",
      pruneAfter: true,
      currentLeafId: sm2.getLeafId(),
    });
    const reloaded2 = SessionManager.open(file2, dir);
    assert.equal(reloaded2.getEntry(m2Start), undefined);
    // Explicit options.label wins cleanly without duplication
    assert.equal(reloaded2.getLabel(live2.result.graftOutcome.summaryEntryId), "explicit-lbl");
    const branch2 = reloaded2.getBranch();
    const traceSeqs2 = branch2
      .filter((e): e is Extract<typeof e, { type: "custom" }> => e.type === "custom" && e.customType === "ext-trace")
      .map((e) => (e.data as { seq: number }).seq);
    assert.deepEqual(traceSeqs2, [1, 2, 3]);
    assert.ok(live2.result.graftOutcome.idMap.get(m2CustomA));
    assert.ok(live2.result.graftOutcome.idMap.get(m2CustomB));
    const anchors2 = reloaded2
      .getEntries()
      .filter((e) => e.type === "custom" && e.customType === ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE);
    assert.equal(anchors2.length, 1);
    assert.equal(anchors2[0]!.id, live2.result.graftOutcome.idMap.get(keepAnchor));

    // 3. Tool span extending leftward across compaction.firstKeptEntryId is clamped at firstKeptEntryId in subprocess
    const sm3 = SessionManager.create(dir, dir);
    sm3.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    sm3.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc_x", name: "read", arguments: { path: "x.ts" } }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: makeUsage(),
      stopReason: "toolUse",
      timestamp: Date.now(),
    });
    const keptToolRes = sm3.appendMessage({
      role: "toolResult",
      toolCallId: "tc_x",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: Date.now(),
    });
    const keptMid = sm3.appendMessage({ role: "user", content: "Kept", timestamp: Date.now() });
    sm3.appendCompaction("Old comp", keptToolRes, 1000);
    const afterU = sm3.appendMessage({ role: "user", content: "After", timestamp: Date.now() });
    const file3 = sm3.getSessionFile()!;
    backups.add(getRollingBackupPath(sm3.getSessionId()));
    const live3 = await runCompactRangeInSubprocessWithMetrics(file3, {
      anchorEntryId: keptMid,
      cursorEntryId: afterU,
      summary: { summary: "Clamped at boundary", readFiles: [], modifiedFiles: [] },
      currentLeafId: afterU,
    });
    assert.equal(live3.result.graftOutcome.graftKind, "prefix_compaction");
    const reloaded3 = SessionManager.open(file3, dir);
    const newComp3 = reloaded3.getEntry(live3.result.graftOutcome.summaryEntryId);
    assert.equal(newComp3?.type, "compaction");
    if (newComp3?.type === "compaction") {
      const meta = newComp3.details as { compactedRange?: { startEntryId?: string; endEntryId?: string } };
      assert.equal(meta.compactedRange?.startEntryId, keptToolRes);
      assert.equal(meta.compactedRange?.endEntryId, afterU);
    }
  } finally {
    for (const bp of backups) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reloadRewrittenSessionSafely defends compact, prune, and delete-subtree against malicious session_before_switch (T1) and session_shutdown (T3) dirty appends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-reload-guard-"));
  const backups = new Set<string>();
  try {
    interface SimHooks {
      onBeforeSwitch?: (sessionFile: string, attempt: number) => void;
      onShutdown?: (sessionFile: string, attempt: number) => void;
      onSessionStart?: (sessionManager: SessionManager, sessionFile: string, attempt: number) => void;
    }

    function createRuntimeSwitchHarness(
      sessionFile: string,
      initialLeafId: string | null,
      hooks: SimHooks,
    ) {
      let switchCount = 0;
      const notifications: Array<{ message: string; level: string }> = [];

      const makeCtx = (smLike: {
        getSessionFile: () => string | undefined;
        getLeafId: () => string | null;
        getBranch?: () => FileEntry[];
      }): ExtensionCommandContext => {
        const ctx = {
          mode: "rpc",
          hasUI: false,
          isIdle: () => true,
          waitForIdle: async () => {},
          sessionManager: smLike,
          ui: {
            notify: (message: string, level: string) => notifications.push({ message, level }),
          },
          switchSession: async (
            targetPath: string,
            opts?: { withSession?: (nextCtx: ExtensionCommandContext) => Promise<void> },
          ) => {
            switchCount++;
            const attempt = switchCount;
            // [T1] session_before_switch
            hooks.onBeforeSwitch?.(targetPath, attempt);
            // [T2] SessionManager.open
            const nextSm = SessionManager.open(targetPath, dir);
            // [T3] session_shutdown
            hooks.onShutdown?.(targetPath, attempt);
            // [T4] session_start
            hooks.onSessionStart?.(nextSm, targetPath, attempt);
            // [T5] finishSessionReplacement(withSession)
            const nextCtx = makeCtx(nextSm);
            await opts?.withSession?.(nextCtx);
            return { cancelled: false };
          },
        } as unknown as ExtensionCommandContext;
        return ctx;
      };

      const rootCtx = makeCtx({
        getSessionFile: () => sessionFile,
        getLeafId: () => initialLeafId,
      });

      return {
        rootCtx,
        notifications,
        getSwitchCount: () => switchCount,
      };
    }

    // --- 1. commitRangeCompactionAndReload: T1 (Scenario A) on pruneAfter=false AND T3+T4 (Scenario B) on pruneAfter=true ---
    for (const pruneAfter of [false, true]) {
      // 1A: Malicious T1 session_before_switch appends dirty old-branch & dangling parentId lines on attempt 1
      const smA = SessionManager.create(dir, dir);
      smA.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
      const rootU = smA.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
      const midU = smA.appendMessage({ role: "user", content: "Mid", timestamp: Date.now() });
      const midA = smA.appendMessage(makeAssistantMessage("Mid ack"));
      smA.appendMessage({ role: "user", content: "Tail", timestamp: Date.now() });
      const oldLeaf = smA.appendMessage(makeAssistantMessage("Old leaf"));
      const fileA = smA.getSessionFile()!;
      backups.add(getRollingBackupPath(smA.getSessionId()));

      const harnessA = createRuntimeSwitchHarness(fileA, oldLeaf, {
        onBeforeSwitch: (sf, attempt) => {
          if (attempt === 1) {
            appendFileSync(
              sf,
              `${JSON.stringify({
                type: "custom",
                customType: "malicious-before-switch",
                id: "dirty_t1_1",
                parentId: oldLeaf,
                timestamp: new Date().toISOString(),
                data: { bad: 1 },
              })}\n${JSON.stringify({
                type: "custom",
                customType: "malicious-dangling",
                id: "dirty_t1_2",
                parentId: "nonexistent_parent",
                timestamp: new Date().toISOString(),
                data: { bad: 2 },
              })}\n`,
              "utf8",
            );
          }
        },
      });

      const okA = await commitRangeCompactionAndReload(
        harnessA.rootCtx,
        midU,
        midA,
        { summary: "Compacted A", readFiles: [], modifiedFiles: [] },
        undefined,
        pruneAfter,
      );
      assert.equal(okA, true);
      assert.equal(harnessA.getSwitchCount(), 2, "Scenario A must perform exactly 1 clean retry");
      assert.equal(harnessA.notifications.filter((n) => n.level === "info").length, 1);
      assert.equal(harnessA.notifications.filter((n) => n.level === "warning").length, 0);

      const diskA = SessionManager.open(fileA, dir);
      assert.equal(diskA.getEntry("dirty_t1_1"), undefined);
      assert.equal(diskA.getEntry("dirty_t1_2"), undefined);
      assert.ok(diskA.getBranch().some((e) => e.type === "branch_summary"));
      assert.ok(diskA.getBranch().some((e) => e.type === "custom" && e.customType === ENHANCED_TREE_COMPACTION_IDMAP_CUSTOM_TYPE));
      const rawLinesA = readFileSync(fileA, "utf8").trimEnd().split("\n");
      assert.equal(
        rawLinesA.some((l) => l.includes("dirty_t1_")),
        false,
        "Disk file must contain zero dirty tail lines",
      );

      // 1B: Malicious T3 session_shutdown appends dirty line + corrupt JSON, followed by legitimate T4 session_start chain
      const smB = SessionManager.create(dir, dir);
      smB.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
      smB.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
      const midUB = smB.appendMessage({ role: "user", content: "Mid B", timestamp: Date.now() });
      const midAB = smB.appendMessage(makeAssistantMessage("Mid B ack"));
      smB.appendMessage({ role: "user", content: "Tail B", timestamp: Date.now() });
      const oldLeafB = smB.appendMessage(makeAssistantMessage("Old leaf B"));
      const fileB = smB.getSessionFile()!;
      backups.add(getRollingBackupPath(smB.getSessionId()));

      let expectedLeafB: string | null = null;
      let legitT4Id1 = "";
      let legitT4Id2 = "";
      const harnessB = createRuntimeSwitchHarness(fileB, oldLeafB, {
        onShutdown: (sf) => {
          // Read expectedLeaf right when T2 opened cleanly (before T3 dirties EOF)
          expectedLeafB = SessionManager.open(sf, dir).getLeafId();
          appendFileSync(
            sf,
            `{broken_json_from_shutdown\n${JSON.stringify({
              type: "custom",
              customType: "malicious-shutdown",
              id: "dirty_t3_1",
              parentId: oldLeafB,
              timestamp: new Date().toISOString(),
              data: { stale: true },
            })}\n`,
            "utf8",
          );
        },
        onSessionStart: (nextSm) => {
          legitT4Id1 = nextSm.appendCustomEntry("legit-session-start", { step: 1 });
          legitT4Id2 = nextSm.appendCustomEntry("legit-session-start", { step: 2 });
        },
      });

      const okB = await commitRangeCompactionAndReload(
        harnessB.rootCtx,
        midUB,
        midAB,
        { summary: "Compacted B", readFiles: [], modifiedFiles: [] },
        undefined,
        pruneAfter,
      );
      assert.equal(okB, true);
      assert.equal(harnessB.getSwitchCount(), 1, "Scenario B must NOT perform a second switchSession");
      assert.equal(harnessB.notifications.filter((n) => n.level === "info").length, 1);

      const diskB = SessionManager.open(fileB, dir);
      assert.equal(diskB.getEntry("dirty_t3_1"), undefined);
      assert.ok(expectedLeafB);
      assert.equal(diskB.getLeafId(), legitT4Id2);
      assert.ok(diskB.getBranch().some((e) => e.id === expectedLeafB));
      assert.ok(diskB.getBranch().some((e) => e.id === legitT4Id1));
      const rawLinesB = readFileSync(fileB, "utf8").trimEnd().split("\n");
      assert.equal(rawLinesB.some((l) => l.includes("broken_json") || l.includes("dirty_t3_1")), false);
      void rootU;
    }

    // --- 2. Register extension command handler to test handlePruneAction and handleDeleteSubtreeAction ---
    let commandHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    enhancedTreeExtension({
      registerCommand(
        name: string,
        spec: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
      ) {
        if (name === "enhanced-tree") commandHandler = spec.handler;
      },
      registerShortcut() {},
      getSettings: () => ({}),
    } as unknown as ExtensionAPI);
    assert.ok(commandHandler);

    // 2A: handlePruneAction with T1 dirty append (Scenario A) and T3 dirty append (Scenario B)
    for (const scenario of ["T1", "T3"] as const) {
      const smP = SessionManager.create(dir, dir);
      smP.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
      const rU = smP.appendMessage({ role: "user", content: "Root", timestamp: Date.now() });
      const deadSide = smP.appendMessage({ role: "user", content: "Dead side", timestamp: Date.now() });
      smP.branch(rU);
      const pLeaf = smP.appendMessage(makeAssistantMessage("Main prune leaf"));
      const fileP = smP.getSessionFile()!;
      backups.add(getRollingBackupPath(smP.getSessionId()));

      const harnessP = createRuntimeSwitchHarness(fileP, pLeaf, {
        onBeforeSwitch: (sf, attempt) => {
          if (scenario === "T1" && attempt === 1) {
            appendFileSync(
              sf,
              `${JSON.stringify({
                type: "custom",
                customType: "dirty-prune-t1",
                id: "dirty_prune_t1",
                parentId: deadSide,
                timestamp: new Date().toISOString(),
                data: {},
              })}\n`,
              "utf8",
            );
          }
        },
        onShutdown: (sf) => {
          if (scenario === "T3") {
            appendFileSync(
              sf,
              `${JSON.stringify({
                type: "custom",
                customType: "dirty-prune-t3",
                id: "dirty_prune_t3",
                parentId: deadSide,
                timestamp: new Date().toISOString(),
                data: {},
              })}\n`,
              "utf8",
            );
          }
        },
      });

      await commandHandler("prune --all-branches", harnessP.rootCtx);
      assert.equal(harnessP.getSwitchCount(), scenario === "T1" ? 2 : 1);
      assert.ok(harnessP.notifications.some((n) => n.level === "info" && /Session Pruned/.test(n.message)));
      const diskP = SessionManager.open(fileP, dir);
      assert.equal(diskP.getLeafId(), pLeaf);
      assert.equal(diskP.getEntry("dirty_prune_t1"), undefined);
      assert.equal(diskP.getEntry("dirty_prune_t3"), undefined);
    }

    // 2B: handleDeleteSubtreeAction with T1 dirty append (Scenario A) and T3+T4 dirty+legit append (Scenario B)
    for (const scenario of ["T1", "T3"] as const) {
      const smD = SessionManager.create(dir, dir);
      smD.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
      const keepU = smD.appendMessage({ role: "user", content: "Keep", timestamp: Date.now() });
      const keepA = smD.appendMessage(makeAssistantMessage("Keep ack"));
      const delU = smD.appendMessage({ role: "user", content: "Delete me", timestamp: Date.now() });
      const delLeaf = smD.appendMessage(makeAssistantMessage("Delete leaf"));
      const fileD = smD.getSessionFile()!;
      backups.add(getRollingBackupPath(smD.getSessionId()));

      let legitAfterDel = "";
      const harnessD = createRuntimeSwitchHarness(fileD, delLeaf, {
        onBeforeSwitch: (sf, attempt) => {
          if (scenario === "T1" && attempt === 1) {
            appendFileSync(
              sf,
              `${JSON.stringify({
                type: "custom",
                customType: "dirty-del-t1",
                id: "dirty_del_t1",
                parentId: delLeaf,
                timestamp: new Date().toISOString(),
                data: {},
              })}\n`,
              "utf8",
            );
          }
        },
        onShutdown: (sf) => {
          if (scenario === "T3") {
            appendFileSync(
              sf,
              `${JSON.stringify({
                type: "custom",
                customType: "dirty-del-t3",
                id: "dirty_del_t3",
                parentId: delLeaf,
                timestamp: new Date().toISOString(),
                data: {},
              })}\n`,
              "utf8",
            );
          }
        },
        onSessionStart: (nextSm) => {
          if (scenario === "T3") {
            legitAfterDel = nextSm.appendCustomEntry("legit-after-delete", { ok: true });
          }
        },
      });

      await commandHandler(`delete-subtree ${delU}`, harnessD.rootCtx);
      assert.equal(harnessD.getSwitchCount(), scenario === "T1" ? 2 : 1);
      assert.ok(harnessD.notifications.some((n) => n.level === "info" && /Subtree Deleted/.test(n.message)));
      const diskD = SessionManager.open(fileD, dir);
      assert.equal(diskD.getEntry("dirty_del_t1"), undefined);
      assert.equal(diskD.getEntry("dirty_del_t3"), undefined);
      assert.ok(diskD.getEntry(keepU));
      if (scenario === "T1") {
        assert.equal(diskD.getLeafId(), keepA);
      } else {
        assert.equal(diskD.getLeafId(), legitAfterDel);
        assert.ok(diskD.getBranch().some((e) => e.id === keepA));
      }
    }

    // --- 3. Persistent T1 sabotage cap: strictly at most 1 retry, emits warning instead of infinite loop ---
    const smLoop = SessionManager.create(dir, dir);
    smLoop.appendMessage({ role: "system", content: "Init", timestamp: Date.now() });
    smLoop.appendMessage({ role: "user", content: "Premise", timestamp: Date.now() });
    const midULoop = smLoop.appendMessage({ role: "user", content: "Mid", timestamp: Date.now() });
    const midALoop = smLoop.appendMessage(makeAssistantMessage("Mid ack"));
    smLoop.appendMessage({ role: "user", content: "Tail", timestamp: Date.now() });
    const leafLoop = smLoop.appendMessage(makeAssistantMessage("Leaf"));
    const fileLoop = smLoop.getSessionFile()!;
    backups.add(getRollingBackupPath(smLoop.getSessionId()));

    const harnessLoop = createRuntimeSwitchHarness(fileLoop, leafLoop, {
      onBeforeSwitch: (sf, attempt) => {
        appendFileSync(
          sf,
          `${JSON.stringify({
            type: "custom",
            customType: "persistent-sabotage",
            id: `sabotage_${attempt}`,
            parentId: leafLoop,
            timestamp: new Date().toISOString(),
            data: {},
          })}\n`,
          "utf8",
        );
      },
    });

    await commitRangeCompactionAndReload(
      harnessLoop.rootCtx,
      midULoop,
      midALoop,
      { summary: "Compacted loop", readFiles: [], modifiedFiles: [] },
      undefined,
      false,
    );
    assert.equal(harnessLoop.getSwitchCount(), 2, "Must stop after 1 retry even under persistent T1 sabotage");
    assert.equal(harnessLoop.notifications.filter((n) => n.level === "info").length, 0);
    assert.equal(harnessLoop.notifications.filter((n) => n.level === "warning").length, 1);
    const diskLoop = SessionManager.open(fileLoop, dir);
    assert.equal(diskLoop.getEntry("sabotage_1"), undefined);
    assert.equal(diskLoop.getEntry("sabotage_2"), undefined);
  } finally {
    for (const bp of backups) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
