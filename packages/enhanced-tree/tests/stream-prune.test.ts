import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionCommandContext,
  type FileEntry,
  type SessionEntry,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { commitRangeCompactionAndReload } from "../src/index.ts";
import {
  appendSessionEntriesStream,
  backupAndAtomicallyReplaceSessionFile,
  deleteSubtreeFromSessionFile,
  getRollingBackupPath,
  measureSessionEntriesBytes,
  measureSessionJsonlBytes,
  planDeleteSubtree,
  previewPruneModesFromSessionFile,
  pruneSessionEntries,
  pruneSessionFile,
  readSessionEntriesStream,
  SELF_CONTEXT_FOLD_CUSTOM_TYPE,
  serializeSessionJsonl,
  writeSessionJsonlStream,
} from "../src/prune.ts";

function makeUsage(totalTokens = 100): Usage {
  return {
    input: totalTokens - 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: {
      input: 0.001,
      output: 0.001,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.002,
    },
  };
}

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: makeUsage(),
    stopReason: "stop",
    timestamp: 1700000000000,
  };
}

function makeHeader(id: string, cwd: string): SessionHeader {
  return {
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd,
  };
}

function makeUserEntry(id: string, parentId: string | null, content: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "user",
      content,
      timestamp: 1700000001000,
    },
  };
}

function makeAssistantEntry(id: string, parentId: string | null, text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:02.000Z",
    message: makeAssistantMessage(text),
  };
}

async function withBlockedSessionManagerOpen<T>(fn: () => Promise<T>): Promise<T> {
  const originalOpen = SessionManager.open;
  (SessionManager as unknown as { open: typeof SessionManager.open }).open = (() => {
    throw new Error("SessionManager.open() must not be called before pruning completes!");
  }) as typeof SessionManager.open;
  try {
    return await fn();
  } finally {
    (SessionManager as unknown as { open: typeof SessionManager.open }).open = originalOpen;
  }
}

test("readSessionEntriesStream handles BOM, UTF-8 multibyte splits, CRLF, blank/malformed lines, and large single lines across tiny chunk sizes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-stream-read-"));
  try {
    const header = makeHeader("sess_stream_utf8", dir);
    const e1 = makeUserEntry("u1", null, "Café résumé 中文流式读取测试 🚀🔥🧪 \"quoted\" \\n line");
    const e2 = makeAssistantEntry("a1", "u1", "多字节边界验证: こんにちは世界 🌍✨ " + "数据块-".repeat(6000));
    const e3 = makeUserEntry("u2", "a1", "Final entry without trailing newline — 结束标记 🎯");

    const filePath = join(dir, "tricky.jsonl");
    const rawContent =
      "\uFEFF" +
      JSON.stringify(header) +
      "\r\n" +
      "\r\n" +
      "   \t  \r\n" +
      "  " +
      JSON.stringify(e1) +
      "\n" +
      "{broken truncated json line\n" +
      "null\n" +
      "42\n" +
      "[1, 2, 3]\n" +
      JSON.stringify(e2) +
      "\r\n" +
      "\n" +
      JSON.stringify(e3); // intentionally no trailing LF

    const rawBuf = Buffer.from(rawContent, "utf8");
    writeFileSync(filePath, rawBuf);

    // Test across extreme highWaterMarks (including 7 and 13 bytes which slice BOM, CRLF, and UTF-8 mid-codepoint)
    for (const hwm of [1, 7, 13, 64, 4096, 65536]) {
      // Skip hwm=1 on the 60KB line to keep the test blazing fast; test hwm=1 on a compact BOM+UTF-8 file below
      if (hwm === 1) continue;
      const result = await readSessionEntriesStream(filePath, { highWaterMark: hwm });
      assert.equal(result.rawBytes, rawBuf.length, `rawBytes mismatch for hwm=${hwm}`);
      assert.equal(result.endsWithNewline, false, `endsWithNewline mismatch for hwm=${hwm}`);
      assert.equal(result.entries.length, 4, `entry count mismatch for hwm=${hwm}`);
      assert.deepEqual(result.entries[0], header);
      assert.deepEqual(result.entries[1], e1);
      assert.deepEqual(result.entries[2], e2);
      assert.deepEqual(result.entries[3], e3);
    }

    // Dedicated 1-byte chunk test splitting the 3-byte UTF-8 BOM, CRLF, and 4-byte emoji byte-by-byte
    const tinyPath = join(dir, "tiny-bom.jsonl");
    const tinyBuf = Buffer.from(
      `\uFEFF${JSON.stringify(header)}\r\n${JSON.stringify(e1)}\r\n`,
      "utf8",
    );
    writeFileSync(tinyPath, tinyBuf);
    const oneByteRes = await readSessionEntriesStream(tinyPath, { highWaterMark: 1 });
    assert.equal(oneByteRes.rawBytes, tinyBuf.length);
    assert.equal(oneByteRes.endsWithNewline, true);
    assert.deepEqual(oneByteRes.entries, [header, e1]);

    // Empty file and BOM-only file
    const emptyPath = join(dir, "empty.jsonl");
    writeFileSync(emptyPath, "");
    const emptyRes = await readSessionEntriesStream(emptyPath);
    assert.deepEqual(emptyRes, { entries: [], rawBytes: 0, endsWithNewline: false });

    const bomOnlyPath = join(dir, "bom-only.jsonl");
    writeFileSync(bomOnlyPath, Buffer.from([0xef, 0xbb, 0xbf]));
    const bomOnlyRes = await readSessionEntriesStream(bomOnlyPath, { highWaterMark: 1 });
    assert.deepEqual(bomOnlyRes, { entries: [], rawBytes: 3, endsWithNewline: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("measureSessionJsonlBytes matches serializeSessionJsonl byte-for-byte without joining, and prune/delete honor pre-measured originalBytes", () => {
  const header = makeHeader("sess_measure", "/tmp/project");
  const sys: SessionEntry = {
    type: "message",
    id: "sys1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.100Z",
    message: { role: "system", content: "System init 系统初始化", timestamp: 1700000000100 },
  };
  const u1 = makeUserEntry("u1", "sys1", "Hello 世界 🌍\nwith newline & \"quotes\"");
  const side = makeUserEntry("side1", "u1", "Abandoned side branch 垃圾分支 ".repeat(40));
  const main = makeAssistantEntry("a1", "u1", "Main active leaf ✅");
  const entries: SessionEntry[] = [sys, u1, side, main];
  const fileEntries: FileEntry[] = [header, ...entries];

  const serializedBytes = Buffer.byteLength(serializeSessionJsonl(header, entries), "utf8");
  assert.equal(measureSessionJsonlBytes(header, entries), serializedBytes);
  assert.equal(measureSessionEntriesBytes(fileEntries), serializedBytes);
  assert.equal(
    measureSessionJsonlBytes(header, []),
    Buffer.byteLength(serializeSessionJsonl(header, []), "utf8"),
  );

  // Explicit pre-measured originalBytes is honored directly without re-measuring unpruned entries
  const preMeasured = 999_888_777;
  const pruneOutcome = pruneSessionEntries(fileEntries, {
    allBranches: true,
    currentLeafId: "a1",
    originalBytes: preMeasured,
  });
  assert.equal(pruneOutcome.report.originalBytes, preMeasured);
  assert.equal(
    pruneOutcome.report.prunedBytes,
    Buffer.byteLength(serializeSessionJsonl(pruneOutcome.header, pruneOutcome.entries), "utf8"),
  );

  const deleteOutcome = planDeleteSubtree(fileEntries, "side1", {
    currentLeafId: "a1",
    originalBytes: preMeasured,
  });
  assert.equal(deleteOutcome.plan.valid, true);
  assert.equal(deleteOutcome.plan.originalBytes, preMeasured);
  assert.equal(
    deleteOutcome.plan.remainingBytes,
    Buffer.byteLength(serializeSessionJsonl(deleteOutcome.header, deleteOutcome.entries), "utf8"),
  );
});

test("writeSessionJsonlStream & appendSessionEntriesStream handle strict drain backpressure and write exact bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-stream-write-"));
  try {
    const header = makeHeader("sess_write_bp", dir);
    const entries: SessionEntry[] = [];
    let parentId: string | null = null;
    const payload = "Backpressure-中文-🚀-".repeat(250); // ~5.5KB per entry
    for (let i = 0; i < 180; i++) {
      const id = `e_${String(i).padStart(4, "0")}`;
      entries.push(makeUserEntry(id, parentId, `${i}:${payload}`));
      parentId = id;
    }

    const outFile = join(dir, "backpressure.jsonl");
    // Tiny 256-byte highWaterMark forces backpressure (`stream.write() === false` -> drain) on every line
    const writtenBytes = await writeSessionJsonlStream(outFile, header, entries, {
      highWaterMark: 256,
    });
    const expectedBytes = measureSessionJsonlBytes(header, entries);
    assert.equal(writtenBytes, expectedBytes);
    assert.equal(statSync(outFile).size, expectedBytes);

    const readBack = await readSessionEntriesStream(outFile, { highWaterMark: 1024 });
    assert.equal(readBack.rawBytes, expectedBytes);
    assert.equal(readBack.endsWithNewline, true);
    assert.equal(readBack.entries.length, entries.length + 1);
    assert.deepEqual(readBack.entries[0], header);
    assert.deepEqual(readBack.entries[readBack.entries.length - 1], entries[entries.length - 1]);

    // Test appendSessionEntriesStream with prependNewline on a file missing trailing LF
    const appendFile = join(dir, "no-trailing-lf.jsonl");
    writeFileSync(appendFile, `${JSON.stringify(header)}\n${JSON.stringify(entries[0])}`, "utf8");
    const extraEntry = makeAssistantEntry("extra_1", entries[0]!.id, "Appended cleanly");
    await appendSessionEntriesStream(appendFile, [extraEntry], {
      highWaterMark: 32,
      prependNewline: true,
    });
    const afterAppend = await readSessionEntriesStream(appendFile);
    assert.equal(afterAppend.endsWithNewline, true);
    assert.deepEqual(afterAppend.entries, [header, entries[0], extraEntry]);

    // Error path: writing into non-existent directory rejects cleanly without unhandled error
    await assert.rejects(
      () => writeSessionJsonlStream(join(dir, "missing-subdir", "fail.jsonl"), header, entries),
      /ENOENT/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backupAndAtomicallyReplaceSessionFile performs raw byte-for-byte copyFile backup and cleans .tmp on write failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-stream-backup-"));
  let backupPath: string | undefined;
  try {
    const header = makeHeader("sess_copyfile_atomic", dir);
    const e1 = makeUserEntry("u1", null, "Keep me");
    const e2 = makeUserEntry("u2", "u1", "Remove me");
    const sessionFile = join(dir, "session.jsonl");

    // Deliberately include UTF-8 BOM + CRLF + blank line so raw bytes differ from normalized serialization
    const rawOriginal = Buffer.from(
      `\uFEFF${JSON.stringify(header)}\r\n\r\n${JSON.stringify(e1)}\r\n${JSON.stringify(e2)}\r\n`,
      "utf8",
    );
    writeFileSync(sessionFile, rawOriginal);

    // 1. Successful replacement: backup in os.tmpdir() must be byte-for-byte identical to rawOriginal
    backupPath = await backupAndAtomicallyReplaceSessionFile(sessionFile, header, [e1]);
    assert.equal(resolve(backupPath), resolve(getRollingBackupPath(header.id)));
    assert.ok(existsSync(backupPath));
    assert.equal(
      Buffer.compare(readFileSync(backupPath), rawOriginal),
      0,
      "Rolling backup must be an exact OS-level copyFile byte match of the original raw file",
    );
    assert.deepEqual(readdirSync(dir), ["session.jsonl"]);
    assert.equal(statSync(sessionFile).size, measureSessionJsonlBytes(header, [e1]));

    // 2. Mid-write failure (circular entry throws in JSON.stringify after header line is written):
    //    must clean up .tmp file and leave sessionFile completely untouched
    const beforeFailure = readFileSync(sessionFile);
    const circularData: Record<string, unknown> = {};
    circularData.self = circularData;
    const badEntry: SessionEntry = {
      type: "custom",
      customType: "broken-circular",
      id: "bad1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:05.000Z",
      data: circularData,
    };

    await assert.rejects(
      () => backupAndAtomicallyReplaceSessionFile(sessionFile, header, [e1, badEntry]),
      /circular/i,
    );
    assert.deepEqual(readdirSync(dir), ["session.jsonl"], "No leftover .tmp files allowed after error");
    assert.equal(
      Buffer.compare(readFileSync(sessionFile), beforeFailure),
      0,
      "Original session file must remain intact if streaming write fails",
    );
  } finally {
    if (backupPath && existsSync(backupPath)) {
      rmSync(backupPath, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large-payload end-to-end streaming prune --dry-run, previewPruneModesFromSessionFile, physical prune, and delete-subtree never call SessionManager.open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-stream-large-"));
  const backupsToClean = new Set<string>();
  try {
    const sessionId = `sess_large_${Date.now()}`;
    const header = makeHeader(sessionId, dir);
    const entries: SessionEntry[] = [];

    const sysEntry: SessionEntry = {
      type: "message",
      id: "sys0",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "system", content: "System init", timestamp: 1700000000000 },
    };
    const rootUser = makeUserEntry("root_u", "sys0", "Shared root prompt");
    const rootAsst = makeAssistantEntry("root_a", "root_u", "Shared root ack");
    entries.push(sysEntry, rootUser, rootAsst);

    // Build ~18 MB of unlabeled side-branch entries (180 entries x ~100 KB)
    const bigBlock = "SideBranchNoise-中文载荷-🚀-".repeat(3800); // ~100 KB UTF-8
    let sideParent = "root_a";
    const sideRootId = "side_000";
    for (let i = 0; i < 180; i++) {
      const id = `side_${String(i).padStart(3, "0")}`;
      entries.push(makeUserEntry(id, sideParent, `${i}:${bigBlock}`));
      sideParent = id;
    }

    // Build a bookmarked side branch (~2 MB)
    let bmParent = "root_a";
    for (let i = 0; i < 20; i++) {
      const id = `bm_${String(i).padStart(3, "0")}`;
      entries.push(makeUserEntry(id, bmParent, `bm:${i}:${bigBlock}`));
      bmParent = id;
    }
    entries.push({
      type: "label",
      id: "lbl_bm",
      parentId: bmParent,
      timestamp: "2026-01-01T00:01:00.000Z",
      targetId: bmParent,
      label: "keep-bookmark",
    });

    // Build active main branch with superseded delegation-state snapshots (~3 MB) + active fold (~2 MB)
    let mainParent = "root_a";
    for (let i = 0; i < 30; i++) {
      const id = `ds_${String(i).padStart(3, "0")}`;
      entries.push({
        type: "custom",
        customType: "delegation-state",
        id,
        parentId: mainParent,
        timestamp: "2026-01-01T00:02:00.000Z",
        data: { seq: i, blob: bigBlock },
      });
      mainParent = id;
    }

    const foldStartId = "fold_000";
    let foldEndId = foldStartId;
    for (let i = 0; i < 20; i++) {
      const id = `fold_${String(i).padStart(3, "0")}`;
      entries.push(makeUserEntry(id, mainParent, `folded:${i}:${bigBlock}`));
      mainParent = id;
      foldEndId = id;
    }
    entries.push({
      type: "custom",
      customType: SELF_CONTEXT_FOLD_CUSTOM_TYPE,
      id: "fold_ctrl",
      parentId: mainParent,
      timestamp: "2026-01-01T00:03:00.000Z",
      data: {
        version: 1,
        batchId: "batch_large_1",
        createdAt: "2026-01-01T00:03:00.000Z",
        ranges: [
          {
            startId: foldStartId,
            endId: foldEndId,
            summary: "Baked summary of 20 large folded entries.",
            label: "big-phase",
            originalEntryCount: 20,
          },
        ],
      },
    });
    mainParent = "fold_ctrl";

    const leafId = "main_leaf";
    entries.push(makeAssistantEntry(leafId, mainParent, "Final active response"));

    const sessionFile = join(dir, `${sessionId}.jsonl`);
    const writtenBytes = await writeSessionJsonlStream(sessionFile, header, entries);
    assert.ok(writtenBytes > 20 * 1024 * 1024, `Expected >20MB test fixture, got ${writtenBytes}`);

    // Make a second copy for delete-subtree testing
    const delSessionId = `${sessionId}_del`;
    const delHeader = makeHeader(delSessionId, dir);
    const delSessionFile = join(dir, `${delSessionId}.jsonl`);
    const delWrittenBytes = await writeSessionJsonlStream(delSessionFile, delHeader, entries);

    // Execute ALL dry-run, preview, physical prune, and delete-subtree operations with SessionManager.open BLOCKED
    await withBlockedSessionManagerOpen(async () => {
      // 1. prune --all-branches --bake-folds --dry-run
      const dryReport = await pruneSessionFile(sessionFile, {
        allBranches: true,
        bakeFolds: true,
        dryRun: true,
        currentLeafId: leafId,
      });
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.originalBytes, writtenBytes);
      assert.equal(statSync(sessionFile).size, writtenBytes, "Dry-run must not modify file");
      assert.ok(dryReport.prunedBytes < 500 * 1024, "Expected >97% size reduction");
      assert.equal(dryReport.bakedFoldCount, 1);
      assert.equal(dryReport.dedupedSnapshotCount, 29);

      // 2. Single-read 4-mode interactive menu preview
      const previews = await previewPruneModesFromSessionFile(sessionFile, {
        currentLeafId: leafId,
      });
      assert.equal(previews.keepBookmarks.originalBytes, writtenBytes);
      assert.equal(previews.allBranches.originalBytes, writtenBytes);
      assert.equal(previews.bakeFolds.originalBytes, writtenBytes);
      assert.equal(previews.allBranchesAndBakeFolds.originalBytes, writtenBytes);
      assert.equal(previews.allBranchesAndBakeFolds.prunedBytes, dryReport.prunedBytes);
      assert.equal(previews.allBranchesAndBakeFolds.prunedEntryCount, dryReport.prunedEntryCount);
      assert.ok(previews.keepBookmarks.prunedBytes > previews.allBranches.prunedBytes);
      assert.ok(previews.allBranches.prunedBytes > previews.allBranchesAndBakeFolds.prunedBytes);

      // 3. Physical prune --all-branches --bake-folds
      const liveReport = await pruneSessionFile(sessionFile, {
        allBranches: true,
        bakeFolds: true,
        dryRun: false,
        currentLeafId: leafId,
      });
      assert.equal(liveReport.dryRun, false);
      assert.ok(liveReport.backupPath);
      backupsToClean.add(liveReport.backupPath);
      assert.equal(statSync(liveReport.backupPath).size, writtenBytes);
      assert.equal(statSync(sessionFile).size, liveReport.prunedBytes);
      assert.equal(liveReport.prunedBytes, dryReport.prunedBytes);

      // 4. delete-subtree dry-run + physical delete on the ~18MB side branch
      const delDry = await deleteSubtreeFromSessionFile(delSessionFile, sideRootId, {
        currentLeafId: leafId,
        dryRun: true,
      });
      assert.equal(delDry.valid, true);
      if (!delDry.valid) return;
      assert.equal(delDry.report.originalBytes, delWrittenBytes);
      assert.equal(delDry.report.deletedSubtreeEntryCount, 180);
      assert.equal(statSync(delSessionFile).size, delWrittenBytes);

      const delLive = await deleteSubtreeFromSessionFile(delSessionFile, sideRootId, {
        currentLeafId: leafId,
        dryRun: false,
      });
      assert.equal(delLive.valid, true);
      if (!delLive.valid) return;
      assert.ok(delLive.report.backupPath);
      backupsToClean.add(delLive.report.backupPath);
      assert.equal(statSync(delLive.report.backupPath).size, delWrittenBytes);
      assert.equal(statSync(delSessionFile).size, delLive.report.remainingBytes);
      assert.equal(delLive.report.remainingBytes, delDry.report.remainingBytes);
    });

    // Zero leftover .tmp or backup files inside original session directory
    assert.deepEqual(readdirSync(dir).sort(), [`${sessionId}.jsonl`, `${delSessionId}.jsonl`].sort());

    // After pruning completes, SessionManager.open cleanly reloads both shrunk files
    const reloadedPruned = SessionManager.open(sessionFile, dir);
    assert.equal(reloadedPruned.getLeafId(), leafId);
    const prunedContext = reloadedPruned.buildSessionContext();
    assert.ok(
      prunedContext.messages.some(
        (m) =>
          m.role === "user" &&
          Array.isArray(m.content) &&
          m.content.some(
            (b) => b.type === "text" && b.text.includes("Baked summary of 20 large folded entries."),
          ),
      ),
    );

    const reloadedDeleted = SessionManager.open(delSessionFile, dir);
    assert.equal(reloadedDeleted.getLeafId(), leafId);
    assert.equal(reloadedDeleted.getEntry(sideRootId), undefined);
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("commitRangeCompactionAndReload avoids SessionManager.open on both compact and compact --prune paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-stream-compact-prune-"));
  const backupsToClean = new Set<string>();
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "system", content: "System init", timestamp: Date.now() });
    const rootU = sm.appendMessage({ role: "user", content: "Root premise", timestamp: Date.now() });

    // Unlabeled side branch to be pruned when pruneAfter=true
    const sideU = sm.appendMessage({
      role: "user",
      content: "Dead side branch noise ".repeat(500),
      timestamp: Date.now(),
    });
    sm.appendMessage(makeAssistantMessage("Dead side reply ".repeat(500)));

    // Main branch with middle range [midU .. midA] and kept tail [tailU .. tailA]
    sm.branch(rootU);
    const midU = sm.appendMessage({
      role: "user",
      content: "Middle noisy phase ".repeat(500),
      timestamp: Date.now(),
    });
    const midA = sm.appendMessage(makeAssistantMessage("Middle noisy output ".repeat(500)));
    const tailU = sm.appendMessage({ role: "user", content: "Recent kept tail", timestamp: Date.now() });
    const tailA = sm.appendMessage(makeAssistantMessage("Recent kept reply"));

    const sessionFile = sm.getSessionFile()!;
    const sizeBefore = statSync(sessionFile).size;

    // Duplicate session file for compact-without-prune test
    const appendOnlyFile = join(dir, "compact-append-only.jsonl");
    copyFileSync(sessionFile, appendOnlyFile);
    // Strip trailing LF on appendOnlyFile to also verify prependNewline handling
    const rawAppendBefore = readFileSync(appendOnlyFile);
    if (rawAppendBefore[rawAppendBefore.length - 1] === 0x0a) {
      writeFileSync(appendOnlyFile, rawAppendBefore.subarray(0, rawAppendBefore.length - 1));
    }

    const makeMockCtx = (file: string) => {
      const notifications: Array<{ message: string; level: string }> = [];
      const ctx = {
        sessionManager: {
          getSessionFile: () => file,
          getSessionDir: () => dir,
          getLeafId: () => tailA,
          getCwd: () => dir,
        },
        isIdle: () => true,
        waitForIdle: async () => {},
        ui: {
          notify: (message: string, level: string) => notifications.push({ message, level }),
        },
        switchSession: async (
          _sessionPath: string,
          opts?: { withSession?: (nextCtx: unknown) => Promise<void> },
        ) => {
          await opts?.withSession?.({
            ui: {
              notify: (message: string, level: string) => notifications.push({ message, level }),
            },
          });
          return { cancelled: false };
        },
      } as unknown as ExtensionCommandContext;
      return { ctx, notifications };
    };

    await withBlockedSessionManagerOpen(async () => {
      // 1. compact --prune (pruneAfter = true) must graft + prune + backup + atomic replace without SessionManager.open
      const pruneRun = makeMockCtx(sessionFile);
      const okPrune = await commitRangeCompactionAndReload(
        pruneRun.ctx,
        midU,
        midA,
        { summary: "Compacted middle phase summary", readFiles: [], modifiedFiles: [] },
        "compact-label",
        true,
      );
      assert.equal(okPrune, true);
      assert.ok(pruneRun.notifications.some((n) => /Pruned session:/.test(n.message)));
      const backupPath = getRollingBackupPath(sm.getSessionId());
      backupsToClean.add(backupPath);
      assert.ok(existsSync(backupPath));
      assert.equal(statSync(backupPath).size, sizeBefore);

      // 2. compact without --prune (pruneAfter = false) must graft + atomic replace in subprocess without SessionManager.open
      const appendRun = makeMockCtx(appendOnlyFile);
      const okAppend = await commitRangeCompactionAndReload(
        appendRun.ctx,
        midU,
        midA,
        { summary: "Appended middle phase summary", readFiles: [], modifiedFiles: [] },
        undefined,
        false,
      );
      assert.equal(okAppend, true);
      assert.ok(appendRun.notifications.some((n) => /Compacted 2 entries/.test(n.message)));
    });

    // Verify compact --prune shrunk file on disk, removed unlabeled branches, and kept tail
    assert.ok(statSync(sessionFile).size < sizeBefore, "compact --prune should shrink session file");
    const backupPath = getRollingBackupPath(sm.getSessionId());
    assert.ok(existsSync(backupPath));
    assert.equal(statSync(backupPath).size, sizeBefore - 1);

    const reloadedPruned = SessionManager.open(sessionFile, dir);
    assert.equal(reloadedPruned.getEntry(sideU), undefined);
    assert.equal(reloadedPruned.getEntry(midU), undefined);
    const prunedMsgs = reloadedPruned.buildSessionContext().messages;
    assert.ok(prunedMsgs.some((m) => m.role === "branchSummary"));
    assert.ok(prunedMsgs.some((m) => m.role === "user" && m.content === "Recent kept tail"));

    // Verify compact without --prune preserved side branch AND rewrote clean valid JSONL after missing LF
    const reloadedAppended = SessionManager.open(appendOnlyFile, dir);
    assert.ok(reloadedAppended.getEntry(sideU));
    const appendedMsgs = reloadedAppended.buildSessionContext().messages;
    assert.ok(appendedMsgs.some((m) => m.role === "branchSummary"));
    assert.ok(appendedMsgs.some((m) => m.role === "user" && m.content === "Recent kept tail"));
    void tailU;
  } finally {
    for (const bp of backupsToClean) {
      if (existsSync(bp)) rmSync(bp, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

test("static guard: production src/ files eliminate whole-file readFileSync/writeFileSync, SessionManager.open, and serializeSessionJsonl calls", () => {
  const pruneSrc = stripComments(readFileSync(resolve("src/prune.ts"), "utf8"));
  const indexSrc = stripComments(readFileSync(resolve("src/index.ts"), "utf8"));
  const cliSrc = stripComments(readFileSync(resolve("src/prune-cli.ts"), "utf8"));
  const runnerSrc = stripComments(readFileSync(resolve("src/prune-runner.ts"), "utf8"));
  const rangeSrc = stripComments(readFileSync(resolve("src/range-compaction.ts"), "utf8"));
  const uiSrc = stripComments(readFileSync(resolve("src/enhanced-tree-ui.ts"), "utf8"));

  for (const [name, src] of [
    ["src/prune.ts", pruneSrc],
    ["src/index.ts", indexSrc],
    ["src/prune-cli.ts", cliSrc],
    ["src/prune-runner.ts", runnerSrc],
    ["src/range-compaction.ts", rangeSrc],
  ] as const) {
    assert.doesNotMatch(src, /\breadFileSync\b/, `${name} must not use readFileSync`);
    assert.doesNotMatch(src, /\breadFile\s*\(/, `${name} must not use whole-file readFile`);
    assert.doesNotMatch(src, /\bwriteFileSync\b/, `${name} must not use writeFileSync`);
    assert.doesNotMatch(src, /\bwriteFile\s*\(/, `${name} must not use whole-file writeFile`);
    assert.doesNotMatch(src, /\bparseSessionEntries\s*\(/, `${name} must not call parseSessionEntries`);
    assert.doesNotMatch(src, /\bSessionManager\.open\s*\(/, `${name} must not call SessionManager.open`);
  }

  // serializeSessionJsonl must remain exported for compatibility, but must NOT be called anywhere in src/
  assert.match(pruneSrc, /export function serializeSessionJsonl\(/);
  const serializeCallMatches = pruneSrc.match(/(?<!function\s)\bserializeSessionJsonl\s*\(/g) ?? [];
  assert.equal(
    serializeCallMatches.length,
    0,
    `src/prune.ts must not call serializeSessionJsonl in production paths (found ${serializeCallMatches.length})`,
  );
  assert.doesNotMatch(indexSrc, /\bserializeSessionJsonl\s*\(/);
  assert.doesNotMatch(rangeSrc, /\bserializeSessionJsonl\s*\(/);

  // readSessionEntriesStream must remain exported for compatibility, but must NOT be called by
  // previewPruneModesFromSessionFile / pruneSessionFile / deleteSubtreeFromSessionFile / index.ts
  assert.match(pruneSrc, /export async function readSessionEntriesStream\(/);
  const readStreamCallsInPrune =
    pruneSrc.match(/(?<!function\s)\breadSessionEntriesStream\s*\(/g) ?? [];
  assert.equal(
    readStreamCallsInPrune.length,
    0,
    `src/prune.ts must not call readSessionEntriesStream inside prune/preview/delete paths (found ${readStreamCallsInPrune.length})`,
  );

  // Host src/index.ts must delegate prune/preview/delete-subtree/compact-range to subprocess runner
  assert.doesNotMatch(indexSrc, /\bpruneSessionFile\s*\(/);
  assert.doesNotMatch(indexSrc, /\bpreviewPruneModesFromSessionFile\s*\(/);
  assert.doesNotMatch(indexSrc, /\bdeleteSubtreeFromSessionFile\s*\(/);
  assert.doesNotMatch(indexSrc, /\bpruneSessionEntries\s*\(/);
  assert.doesNotMatch(indexSrc, /\breadSessionEntriesStream\s*\(/);
  assert.doesNotMatch(indexSrc, /\bSessionManager\.inMemory\s*\(/);
  assert.doesNotMatch(indexSrc, /\bgraftCompactedRange\s*\(/);

  // EnhancedTreeUI must never serialize toolCall.arguments or CustomEntry.data via JSON.stringify
  assert.doesNotMatch(uiSrc, /\bJSON\.stringify\b/, "src/enhanced-tree-ui.ts must not call JSON.stringify");
});
