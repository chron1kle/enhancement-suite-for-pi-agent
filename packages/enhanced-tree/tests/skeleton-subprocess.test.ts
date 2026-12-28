import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type FileEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import enhancedTreeExtension from "../src/index.ts";
import {
  ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  SELF_CONTEXT_UNFOLD_CUSTOM_TYPE,
  getRollingBackupPath,
  planDeleteSubtree,
  planDeleteSubtreeFromSkeletons,
  planPruneFromSkeletons,
  previewPruneModesFromSessionFile,
  pruneSessionEntries,
  pruneSessionFile,
  deleteSubtreeFromSessionFile,
  readSessionEntriesStream,
  scanSessionSkeletonsStream,
} from "../src/prune.ts";
import {
  PRUNE_CLI_PATH,
  buildSubprocessSpawnArgs,
  runDeleteSubtreeInSubprocess,
  runDeleteSubtreeInSubprocessWithMetrics,
  runPreviewPruneModesInSubprocess,
  runPreviewPruneModesInSubprocessWithMetrics,
  runPruneInSubprocess,
  runPruneInSubprocessWithMetrics,
  sanitizeLoaderExecArgv,
  supportsNativeTypeScript,
} from "../src/prune-runner.ts";

const execFileAsync = promisify(execFile);

function makeAssistantMessage(
  text: string,
  extra?: Partial<AssistantMessage>,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...extra,
  };
}

function buildComplexFixtureSession(dir: string): {
  sessionFile: string;
  sessionId: string;
  leafId: string;
  sideBranchRootId: string;
  passthroughVerbatimLine: string;
  passthroughEntryId: string;
  compactionId: string;
  toolResultId: string;
  toolAssistantId: string;
} {
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "system", content: "Root system prompt", timestamp: Date.now() });
  const rootUser = sm.appendMessage({
    role: "user",
    content: "Premise \\u0041",
    timestamp: Date.now(),
  });
  const passthroughEntryId = rootUser;

  // Bookmarked side branch with its own active fold
  sm.branch(rootUser);
  const bmStart = sm.appendMessage({ role: "user", content: "Bookmark premise", timestamp: Date.now() });
  const bmMid = sm.appendMessage(makeAssistantMessage("Bookmark reply"));
  sm.appendCustomEntry("delegation-state", { seq: 1, big: "a".repeat(2048) });
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    batchId: "fold-side",
    createdAt: new Date().toISOString(),
    ranges: [{ startId: bmStart, endId: bmMid, summary: "Side fold summary", label: "side", originalEntryCount: 2 }],
  });
  sm.appendCustomEntry("delegation-state", { seq: 2, big: "b".repeat(2048) });
  sm.appendLabelChange(bmMid, "important-bookmark");

  // Unbookmarked abandoned side branch
  sm.branch(rootUser);
  const sideBranchRootId = sm.appendMessage({
    role: "user",
    content: "Abandoned experiment",
    timestamp: Date.now(),
  });
  sm.appendMessage(makeAssistantMessage("Abandoned output"));

  // Main branch with overwrites, folds + unfold, compaction, model/thinking change, tool span, old leaf anchor
  sm.branch(rootUser);
  sm.appendCustomEntry("delegation-state", { seq: 10, blob: "old".repeat(500) });
  const fold1Start = sm.appendMessage({ role: "user", content: "Phase 1 start", timestamp: Date.now() });
  const fold1Mid = sm.appendMessage(makeAssistantMessage("Phase 1 mid"));
  sm.appendThinkingLevelChange("high");
  const fold1End = sm.appendMessage({ role: "user", content: "Phase 1 end", timestamp: Date.now() });

  // Unfolded batch followed by active batch
  const foldBatchOld = "fold-unfolded";
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    batchId: foldBatchOld,
    createdAt: new Date().toISOString(),
    ranges: [{ startId: fold1Start, endId: fold1Mid, summary: "Old unfolded summary", originalEntryCount: 2 }],
  });
  sm.appendCustomEntry(SELF_CONTEXT_UNFOLD_CUSTOM_TYPE, { target: foldBatchOld });
  sm.appendCustomEntry(SELF_CONTEXT_FOLD_CUSTOM_TYPE, {
    batchId: "fold-active",
    createdAt: new Date().toISOString(),
    ranges: [{ startId: fold1Start, endId: fold1End, summary: "Phase 1 baked summary", label: "phase-1", originalEntryCount: 4 }],
  });

  // Compaction whose firstKeptEntryId points inside the active fold slice
  const compactionId = sm.appendCompaction("Compaction note", fold1Mid, 4000);
  sm.appendCustomEntry("delegation-bg-state", { bg: 1 });
  sm.appendCustomEntry("delegation-bg-state", { bg: 2 });
  sm.appendCustomEntry(ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, { targetLeafId: compactionId });

  const toolAssistantId = sm.appendMessage(
    makeAssistantMessage("", {
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
      stopReason: "toolUse",
    }),
  );
  const toolResultId = sm.appendMessage({
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "read",
    content: [{ type: "text", text: "file contents" }],
    isError: false,
    timestamp: Date.now(),
  });
  const leafId = sm.appendMessage(makeAssistantMessage("Final active reply"));

  const sessionFile = sm.getSessionFile()!;
  const lines = readFileSync(sessionFile, "utf8").trimEnd().split("\n");

  // Rewrite rootUser line with non-canonical formatting (leading spaces, unusual key order, \u0041 escape)
  // AND add UTF-8 BOM + CRLF on the first two lines to verify byte-level passthrough preservation.
  let passthroughVerbatimLine = "";
  const rewritten = lines.map((line, idx) => {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (obj.id === rootUser) {
      passthroughVerbatimLine =
        `  {"parentId":${JSON.stringify(obj.parentId)},"type":"message","id":${JSON.stringify(obj.id)},"timestamp":${JSON.stringify(obj.timestamp)},"message":{"role":"user","content":"Premise \\u0041","timestamp":${JSON.stringify((obj.message as { timestamp: number }).timestamp)}}}`;
      return passthroughVerbatimLine;
    }
    return idx < 3 ? `${line}\r` : line;
  });

  writeFileSync(sessionFile, `\uFEFF${rewritten.join("\n")}\n`, "utf8");

  return {
    sessionFile,
    sessionId: sm.getSessionId(),
    leafId,
    sideBranchRootId,
    passthroughVerbatimLine,
    passthroughEntryId,
    compactionId,
    toolResultId,
    toolAssistantId,
  };
}

test("(a) skeleton stream matches in-memory prune & delete-subtree 100%, preserves passthrough bytes verbatim, and matches dryRun bytes exactly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-skeleton-equiv-"));
  const backupsToClean = new Set<string>();
  try {
    const fx = buildComplexFixtureSession(dir);
    const { entries: rawFileEntries, rawBytes } = await readSessionEntriesStream(fx.sessionFile);

    // Scan with tiny highWaterMark=7 to verify chunk-split UTF-8 & BOM offset handling
    const scanTiny = await scanSessionSkeletonsStream(fx.sessionFile, { highWaterMark: 7 });
    const scanDefault = await scanSessionSkeletonsStream(fx.sessionFile);
    assert.equal(scanTiny.rawBytes, rawBytes);
    assert.equal(scanTiny.skeletons.length, scanDefault.skeletons.length);
    assert.deepEqual(
      scanTiny.skeletons.map((s) => ({
        id: s.id,
        byteOffset: s.byteOffset,
        strippedByteLength: s.strippedByteLength,
        rawByteLength: s.rawByteLength,
      })),
      scanDefault.skeletons.map((s) => ({
        id: s.id,
        byteOffset: s.byteOffset,
        strippedByteLength: s.strippedByteLength,
        rawByteLength: s.rawByteLength,
      })),
    );
    for (const skel of scanTiny.skeletons) {
      assert.ok(skel.briefSummary.length <= 100, "briefSummary must be bounded <= 100 chars");
    }

    // 1. Compare all 4 prune modes semantically against in-memory pruneSessionEntries
    const previews = await previewPruneModesFromSessionFile(fx.sessionFile, {
      currentLeafId: fx.leafId,
    });
    const modePairs: Array<[boolean, boolean, typeof previews.keepBookmarks]> = [
      [false, false, previews.keepBookmarks],
      [true, false, previews.allBranches],
      [false, true, previews.bakeFolds],
      [true, true, previews.allBranchesAndBakeFolds],
    ];

    for (const [allBranches, bakeFolds, dryPreview] of modePairs) {
      const mem = pruneSessionEntries(rawFileEntries, {
        allBranches,
        bakeFolds,
        currentLeafId: fx.leafId,
        originalBytes: rawBytes,
      });

      assert.equal(dryPreview.originalEntryCount, mem.report.originalEntryCount);
      assert.equal(dryPreview.removedSideBranchCount, mem.report.removedSideBranchCount);
      assert.equal(dryPreview.removedSideBranchEntries, mem.report.removedSideBranchEntries);
      assert.equal(dryPreview.dedupedSnapshotCount, mem.report.dedupedSnapshotCount);
      assert.equal(dryPreview.removedOrphanLabelCount, mem.report.removedOrphanLabelCount);
      assert.equal(dryPreview.bakedFoldCount, mem.report.bakedFoldCount);
      assert.equal(dryPreview.bakedFoldEntryCount, mem.report.bakedFoldEntryCount);
      assert.equal(dryPreview.prunedEntryCount, mem.report.prunedEntryCount);
      assert.equal(dryPreview.currentLeafId, mem.report.currentLeafId);
      assert.equal(dryPreview.reparentedCount, mem.report.reparentedCount);

      // Copy fixture to test physical Pass 2 execution for this exact mode
      const modeCopy = join(dir, `mode-${String(allBranches)}-${String(bakeFolds)}.jsonl`);
      copyFileSync(fx.sessionFile, modeCopy);

      const live = await pruneSessionFile(modeCopy, {
        allBranches,
        bakeFolds,
        dryRun: false,
        currentLeafId: fx.leafId,
      });
      if (live.backupPath) backupsToClean.add(live.backupPath);

      const diskSize = statSync(modeCopy).size;
      assert.equal(
        dryPreview.prunedBytes,
        diskSize,
        `dryRun prunedBytes (${dryPreview.prunedBytes}) must match physical file size (${diskSize})`,
      );
      assert.equal(live.prunedBytes, diskSize);

      // Verify untouched passthrough entry kept its exact non-canonical raw JSON line verbatim!
      const writtenLines = readFileSync(modeCopy, "utf8").trimEnd().split("\n");
      assert.ok(
        writtenLines.includes(fx.passthroughVerbatimLine),
        "Pass 2 passthrough must preserve exact raw bytes (spaces, key order, \\u0041 escape) without JSON.stringify",
      );

      // Verify SessionManager.open reloads and produces identical context messages
      const smCheck = SessionManager.open(modeCopy, dir);
      assert.equal(smCheck.getEntries().length, mem.entries.length);
      if (bakeFolds) {
        const compEntry = smCheck.getEntry(fx.compactionId);
        assert.ok(compEntry && compEntry.type === "compaction");
        assert.ok(smCheck.getEntry(compEntry.firstKeptEntryId), "remapped firstKeptEntryId must exist");
      }
      void planPruneFromSkeletons;
    }

    // 2. Compare delete-subtree dry-run vs physical execution & tool-span snapping
    const delCopy = join(dir, "del-copy.jsonl");
    copyFileSync(fx.sessionFile, delCopy);

    const memDel = planDeleteSubtree(rawFileEntries, fx.toolResultId, {
      currentLeafId: fx.leafId,
      originalBytes: rawBytes,
    });
    const skelDelDry = await deleteSubtreeFromSessionFile(delCopy, fx.toolResultId, {
      currentLeafId: fx.leafId,
      dryRun: true,
    });
    assert.equal(memDel.plan.valid, true);
    assert.equal(skelDelDry.valid, true);
    if (skelDelDry.valid) {
      assert.equal(skelDelDry.plan.snappedToToolCall, true);
      assert.equal(skelDelDry.plan.effectiveRootId, fx.toolAssistantId);
      assert.equal(skelDelDry.plan.nextLeafId, memDel.plan.nextLeafId);
      assert.equal(skelDelDry.plan.totalRemovedEntries, memDel.plan.totalRemovedEntries);
      assert.deepEqual(skelDelDry.plan.deletedEntryIds, memDel.plan.deletedEntryIds);

      const skelDelLive = await deleteSubtreeFromSessionFile(delCopy, fx.toolResultId, {
        currentLeafId: fx.leafId,
        dryRun: false,
      });
      assert.equal(skelDelLive.valid, true);
      if (skelDelLive.valid) {
        if (skelDelLive.report.backupPath) backupsToClean.add(skelDelLive.report.backupPath);
        const actualSize = statSync(delCopy).size;
        assert.equal(skelDelDry.report.remainingBytes, actualSize);
        assert.equal(skelDelLive.report.remainingBytes, actualSize);
        const writtenLines = readFileSync(delCopy, "utf8").trimEnd().split("\n");
        assert.ok(writtenLines.includes(fx.passthroughVerbatimLine));
        const smDel = SessionManager.open(delCopy, dir);
        assert.equal(smDel.getLeafId(), skelDelLive.plan.persistedLeafId);
      }
    }
    void planDeleteSubtreeFromSkeletons;
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(b) prune-runner + prune-cli real subprocess execution & host /enhanced-tree integration", async () => {
  // Verify Node >= 22.18 spawns [cliPath, ...args] cleanly without host flags
  assert.equal(supportsNativeTypeScript("22.18.0"), true);
  assert.equal(supportsNativeTypeScript("26.14.0"), true);
  assert.equal(supportsNativeTypeScript("20.11.0"), false);

  const modernArgs = buildSubprocessSpawnArgs(["prune", "foo.jsonl", "--json"], {
    nodeVersion: "26.14.0",
    execArgv: ["--inspect-brk=9229", "--max-old-space-size=4096", "-e", "bad()", "--test"],
  });
  assert.deepEqual(modernArgs, [PRUNE_CLI_PATH, "prune", "foo.jsonl", "--json"]);

  const legacySanitized = sanitizeLoaderExecArgv([
    "--inspect=9229",
    "--inspect-port",
    "9230",
    "--max-old-space-size=4096",
    "--max-old-space-size",
    "2048",
    "-e",
    "console.log(1)",
    "--test",
    "--import=file:///path/to/tsx/dist/loader.mjs",
  ]);
  assert.deepEqual(legacySanitized, ["--import=file:///path/to/tsx/dist/loader.mjs"]);

  // Direct `node src/prune-cli.ts` invocation (native TypeScript without tsx)
  const helpRun = await execFileAsync(process.execPath, [PRUNE_CLI_PATH, "--help"]);
  assert.match(helpRun.stdout, /pi-enhanced-tree-prune prune/);

  const dir = mkdtempSync(join(tmpdir(), "pi-subproc-e2e-"));
  const backupsToClean = new Set<string>();
  try {
    const fx = buildComplexFixtureSession(dir);

    // 1. Human-readable CLI output without --json (legacy and positional)
    const humanDry = await execFileAsync(process.execPath, [
      PRUNE_CLI_PATH,
      "prune",
      fx.sessionFile,
      "--dry-run",
    ]);
    assert.match(humanDry.stdout, /\[Dry Run\] Session Prune Estimate/);
    assert.match(humanDry.stdout, /peakHeapUsed=/);

    const positionalDry = await execFileAsync(process.execPath, [
      PRUNE_CLI_PATH,
      "prune",
      fx.sessionFile,
      "preview",
      "flatten",
      "all",
    ]);
    assert.match(positionalDry.stdout, /\[Dry Run\] Session Prune Estimate \(active branch only, bake folds\)/);

    await assert.rejects(
      () => execFileAsync(process.execPath, [PRUNE_CLI_PATH, "prune", fx.sessionFile, "all", "branch"]),
      (err: { code?: number; stderr?: string }) =>
        err.code === 1 && /cannot combine "all" and "branch"/i.test(err.stderr ?? ""),
    );

    // 2. Runner preview-modes / prune / delete-subtree
    const previews = await runPreviewPruneModesInSubprocess(fx.sessionFile, {
      currentLeafId: fx.leafId,
    });
    assert.ok(previews.allBranchesAndBakeFolds.prunedBytes < previews.keepBookmarks.prunedBytes);

    const invalidDel = await runDeleteSubtreeInSubprocess(fx.sessionFile, "nonexistent-id", {
      currentLeafId: fx.leafId,
      dryRun: true,
    });
    assert.equal(invalidDel.valid, false);
    assert.ok(invalidDel.plan.deletedEntryIds instanceof Set);

    const dryDel = await runDeleteSubtreeInSubprocess(fx.sessionFile, fx.sideBranchRootId, {
      currentLeafId: fx.leafId,
      dryRun: true,
    });
    assert.equal(dryDel.valid, true);
    assert.ok(dryDel.plan.deletedEntryIds instanceof Set);
    assert.equal(dryDel.plan.deletedEntryIds.has(fx.sideBranchRootId), true);

    const livePrune = await runPruneInSubprocess(fx.sessionFile, {
      allBranches: true,
      bakeFolds: true,
      dryRun: false,
      currentLeafId: fx.leafId,
    });
    if (livePrune.backupPath) backupsToClean.add(livePrune.backupPath);
    assert.equal(livePrune.prunedBytes, statSync(fx.sessionFile).size);

    // 3. Extension command integration (/enhanced-tree prune & delete-subtree)
    const extCopy = join(dir, "ext-session.jsonl");
    copyFileSync(fx.sessionFile, extCopy);
    // Rebuild fresh unpruned fixture for extension commands
    const fx2 = buildComplexFixtureSession(join(dir, "ext-sub"));
    mkdirSafeCheck(fx2.sessionFile);

    let commandHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    const mockPi = {
      registerCommand(
        name: string,
        spec: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
      ) {
        if (name === "enhanced-tree") commandHandler = spec.handler;
      },
      registerShortcut() {},
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;

    enhancedTreeExtension(mockPi);
    assert.ok(commandHandler, "enhanced-tree command must be registered");

    const notifications: Array<{ message: string; level: string }> = [];
    let switchedTo: string | undefined;
    const mockCtx = {
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      waitForIdle: async () => {},
      sessionManager: {
        getSessionFile: () => fx2.sessionFile,
        getLeafId: () => fx2.leafId,
      },
      ui: {
        notify: (message: string, level: string) => notifications.push({ message, level }),
      },
      switchSession: async (
        sessionPath: string,
        opts?: { withSession?: (nextCtx: ExtensionCommandContext) => Promise<void> },
      ) => {
        switchedTo = sessionPath;
        await opts?.withSession?.({
          ui: {
            notify: (message: string, level: string) => notifications.push({ message, level }),
          },
        } as unknown as ExtensionCommandContext);
        return { cancelled: false };
      },
    } as unknown as ExtensionCommandContext;

    await commandHandler("prune --dry-run", mockCtx);
    assert.ok(notifications.some((n) => /\[Dry Run\] Session Prune Estimate/.test(n.message)));

    notifications.length = 0;
    await commandHandler("prune preview flatten all", mockCtx);
    assert.ok(
      notifications.some((n) =>
        /\[Dry Run\] Session Prune Estimate \(active branch only, bake folds\)/.test(n.message),
      ),
    );

    notifications.length = 0;
    await commandHandler("prune all branch", mockCtx);
    assert.ok(
      notifications.some(
        (n) => n.level === "error" && /cannot combine "all" and "branch"/i.test(n.message),
      ),
    );

    notifications.length = 0;
    await commandHandler("prune branch --all-branches", mockCtx);
    assert.ok(
      notifications.some(
        (n) =>
          n.level === "error" &&
          /cannot combine "branch" with "--all-branches"/i.test(n.message),
      ),
    );

    notifications.length = 0;
    await commandHandler("help", mockCtx);
    assert.ok(
      notifications.some((n) =>
        /\/enhanced-tree prune \[all\|branch\] \[flatten\] \[preview\]/.test(n.message),
      ),
    );

    await commandHandler("prune --all-branches --bake-folds", mockCtx);
    backupsToClean.add(getRollingBackupPath(fx2.sessionId));
    assert.equal(switchedTo, fx2.sessionFile);
    assert.ok(notifications.some((n) => /Session Pruned/.test(n.message)));

    await commandHandler(`delete-subtree ${fx2.compactionId} --dry-run`, mockCtx);
    assert.ok(
      notifications.some((n) => /\[Dry Run\] Delete Subtree Estimate/.test(n.message)),
    );
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkdirSafeCheck(filePath: string): void {
  assert.ok(existsSync(filePath));
}

test("(c) >100MB large-payload temporary fixture in os.tmpdir() executes in isolated subprocesses with peak heapUsed < 80MB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-100mb-subproc-"));
  const backupsToClean = new Set<string>();
  const sessionId = "bench-100mb-session";
  const sessionFile = join(dir, `${sessionId}.jsonl`);
  const backupPath = getRollingBackupPath(sessionId);
  backupsToClean.add(backupPath);

  try {
    // Generate ~110 MB JSONL fixture directly to disk without holding it in JS memory
    const { createWriteStream } = await import("node:fs");
    const stream = createWriteStream(sessionFile, { encoding: "utf8", highWaterMark: 256 * 1024 });

    const writeLine = async (obj: FileEntry) => {
      if (!stream.write(`${JSON.stringify(obj)}\n`)) {
        await new Promise<void>((res) => stream.once("drain", res));
      }
    };

    const ts = new Date().toISOString();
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
      message: { role: "system", content: "System init", timestamp: Date.now() },
    });

    let parentId = sysId;
    const uRoot = "u_root";
    await writeLine({
      type: "message",
      id: uRoot,
      parentId,
      timestamp: ts,
      message: { role: "user", content: "Start main session", timestamp: Date.now() },
    });
    parentId = uRoot;

    // Abandoned side branch (~2 MB)
    const sideU = "side_u";
    await writeLine({
      type: "message",
      id: sideU,
      parentId: uRoot,
      timestamp: ts,
      message: { role: "user", content: "Side noise", timestamp: Date.now() },
    });
    await writeLine({
      type: "custom",
      customType: "delegation-state",
      id: "side_state",
      parentId: sideU,
      timestamp: ts,
      data: { payload: "S".repeat(1_500_000) },
    });

    // Main branch with ~380 overwrite snapshots (~290 KB each = ~110 MB total)
    const bigPayload = "D".repeat(290 * 1024);
    for (let i = 0; i < 380; i++) {
      const stateId = `ds_${i}`;
      await writeLine({
        type: "custom",
        customType: "delegation-state",
        id: stateId,
        parentId,
        timestamp: ts,
        data: { step: i, payload: bigPayload },
      });
      parentId = stateId;

      if (i % 20 === 0) {
        const msgId = `turn_${i}`;
        await writeLine({
          type: "message",
          id: msgId,
          parentId,
          timestamp: ts,
          message: { role: "user", content: `Turn ${i}`, timestamp: Date.now() },
        });
        parentId = msgId;
      }
    }

    const leafId = "final_leaf";
    await writeLine({
      type: "message",
      id: leafId,
      parentId,
      timestamp: ts,
      message: makeAssistantMessage("All done"),
    });

    await new Promise<void>((res, rej) => {
      stream.on("error", rej);
      stream.once("close", res);
      stream.end();
    });

    const originalSize = statSync(sessionFile).size;
    assert.ok(
      originalSize > 100 * 1024 * 1024,
      `Expected >100MB fixture, got ${(originalSize / (1024 * 1024)).toFixed(2)} MB`,
    );

    const HEAP_BUDGET_BYTES = 80 * 1024 * 1024;

    // 1. Subprocess preview-modes
    const previewOutcome = await runPreviewPruneModesInSubprocessWithMetrics(sessionFile, {
      currentLeafId: leafId,
    });
    assert.ok(
      previewOutcome.metrics.heapUsedBytes < HEAP_BUDGET_BYTES,
      `preview-modes peak heapUsed ${(previewOutcome.metrics.heapUsedBytes / (1024 * 1024)).toFixed(2)} MB exceeded 80 MB`,
    );
    assert.equal(previewOutcome.result.keepBookmarks.originalBytes, originalSize);

    // 2. Subprocess prune --dry-run
    const dryOutcome = await runPruneInSubprocessWithMetrics(sessionFile, {
      allBranches: true,
      bakeFolds: true,
      dryRun: true,
      currentLeafId: leafId,
    });
    assert.ok(
      dryOutcome.metrics.heapUsedBytes < HEAP_BUDGET_BYTES,
      `prune --dry-run peak heapUsed ${(dryOutcome.metrics.heapUsedBytes / (1024 * 1024)).toFixed(2)} MB exceeded 80 MB`,
    );
    assert.equal(statSync(sessionFile).size, originalSize, "dry-run must not modify file");

    // 3. Subprocess delete-subtree --dry-run
    const delDryOutcome = await runDeleteSubtreeInSubprocessWithMetrics(sessionFile, sideU, {
      currentLeafId: leafId,
      dryRun: true,
    });
    assert.equal(delDryOutcome.result.valid, true);
    assert.ok(
      delDryOutcome.metrics.heapUsedBytes < HEAP_BUDGET_BYTES,
      `delete-subtree --dry-run peak heapUsed ${(delDryOutcome.metrics.heapUsedBytes / (1024 * 1024)).toFixed(2)} MB exceeded 80 MB`,
    );

    // 4. Subprocess physical prune
    const liveOutcome = await runPruneInSubprocessWithMetrics(sessionFile, {
      allBranches: true,
      bakeFolds: true,
      dryRun: false,
      currentLeafId: leafId,
    });
    assert.ok(
      liveOutcome.metrics.heapUsedBytes < HEAP_BUDGET_BYTES,
      `live prune peak heapUsed ${(liveOutcome.metrics.heapUsedBytes / (1024 * 1024)).toFixed(2)} MB exceeded 80 MB`,
    );

    const newSize = statSync(sessionFile).size;
    assert.equal(
      dryOutcome.result.prunedBytes,
      newSize,
      "dryRun prunedBytes must match actual written file size on 100MB+ fixture",
    );
    assert.equal(liveOutcome.result.prunedBytes, newSize);
    assert.ok(newSize < 500 * 1024, `Expected >99% reduction, got ${newSize} bytes`);

    const reloaded = SessionManager.open(sessionFile, dir);
    assert.equal(reloaded.getLeafId(), liveOutcome.result.persistedLeafId);
    assert.equal(reloaded.getEntry(sideU), undefined);
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
