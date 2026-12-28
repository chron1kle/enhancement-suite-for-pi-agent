import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { afterEach, describe, it } from "node:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  applyHandbookUpdateAsync,
  clearCompanionGitQueueFailures,
  commitSnapshotAsync,
  DEFAULT_HANDBOOK_TEMPLATE,
  enqueueCompanionGitTask,
  ensureCompanionInitialized,
  flushCompanionGitQueue,
  getBranchMemoryPaths,
  getCompanionGitQueueFailures,
  getHeadCommitSha,
  getLatestPendingInteraction,
  getMemoryStoreCacheStats,
  HandbookCache,
  hasPendingCompanionGit,
  invalidateInteractionSeqCache,
  readLeafMap,
  readMemoryIndex,
  recordInteractionSummary,
  resetMemoryStoreCacheStats,
  runCompanionGit,
  runCompanionGitAsync,
  settleNewInteraction,
  writeHandbookAndCommitAsync,
  writeMemoryIndex,
} from "../src/index.ts";
import {
  SESSION_LEASE_REGISTRY_SYMBOL,
} from "../src/session-lease-guard.ts";
import { writeJsonFileAtomic, writeTextFileAtomic } from "../src/storage.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  createIdentityTheme,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

function makeCompanionRepo(tmp: string, name = "sess") {
  const sessionDir = join(tmp, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, `${name}.jsonl`);
  const paths = getBranchMemoryPaths(sessionFile);
  ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE);
  return paths;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class ProbeCache extends HandbookCache {
  recordCalls = 0;

  override recordFromDisk(paths: Parameters<HandbookCache["recordFromDisk"]>[0]): void {
    this.recordCalls++;
    super.recordFromDisk(paths);
  }

  hasStamp(path: string): boolean {
    return this.stamps.has(path);
  }

  stampContent(path: string): string | undefined {
    return this.stamps.get(path)?.content;
  }
}

const activeLeaseRestorers: Array<() => void> = [];

afterEach(() => {
  while (activeLeaseRestorers.length > 0) {
    activeLeaseRestorers.pop()!();
  }
  clearCompanionGitQueueFailures();
});

function installControllableLease(initiallyWritable = true) {
  let writable = initiallyWritable;
  const prev = Reflect.get(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
  Reflect.set(globalThis, SESSION_LEASE_REGISTRY_SYMBOL, {
    isSessionWritable: () => writable,
    getLeaseState: () => ({
      role: writable ? "owner" : "secondary",
      ownerPid: 4321,
      ownerNonce: "track2-test-nonce",
    }),
    onLeaseLost: () => () => {},
  });
  const restore = () => {
    if (prev === undefined) Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
    else Reflect.set(globalThis, SESSION_LEASE_REGISTRY_SYMBOL, prev);
  };
  activeLeaseRestorers.push(restore);
  return {
    setWritable(next: boolean) {
      writable = next;
    },
    restore,
  };
}

describe("M10.5a Track 2: async companion-git queue & memory-store caches", () => {
  it("serializes concurrent companion-git tasks FIFO and flush drains to a clean worktree", async () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp);
      const logBefore = Number(runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]));
      const order: string[] = [];

      // Interleave writes and snapshot commits without awaiting: the queue must
      // execute them strictly in enqueue order so commit #1 sees snapshot A and
      // commit #2 sees snapshot B.
      const writeA = enqueueCompanionGitTask(paths.companionDir, "write-a", async () => {
        order.push("start-a");
        await sleep(35);
        writeFileSync(
          paths.handbookPath,
          `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- async snapshot A\n`,
          "utf8",
        );
        order.push("end-a");
        return "a";
      });
      const commitA = commitSnapshotAsync(paths, "memory: async snapshot A");
      const writeB = enqueueCompanionGitTask(paths.companionDir, "write-b", async () => {
        order.push("start-b");
        writeFileSync(
          paths.handbookPath,
          `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- async snapshot B\n`,
          "utf8",
        );
        order.push("end-b");
        return "b";
      });
      const commitB = commitSnapshotAsync(paths, "memory: async snapshot B", "leaf-b");

      assert.equal(hasPendingCompanionGit(paths.companionDir), true);
      const [aResult, aCommit, bResult, bCommit] = await Promise.all([
        writeA,
        commitA,
        writeB,
        commitB,
      ]);
      await flushCompanionGitQueue(paths.companionDir);

      assert.equal(aResult, "a");
      assert.equal(bResult, "b");
      assert.deepEqual(order, ["start-a", "end-a", "start-b", "end-b"]);
      assert.equal(hasPendingCompanionGit(paths.companionDir), false);
      assert.equal(aCommit.committedNew, true);
      assert.equal(bCommit.committedNew, true);
      assert.notEqual(aCommit.commitSha, bCommit.commitSha);
      assert.equal(bCommit.commitSha, runCompanionGit(paths.companionDir, ["rev-parse", "HEAD"]));

      const logAfter = Number(runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]));
      assert.equal(logAfter, logBefore + 2);
      const subjects = runCompanionGit(paths.companionDir, ["log", "-2", "--pretty=%s"]).split(
        /\r?\n/,
      );
      assert.deepEqual(subjects, ["memory: async snapshot B", "memory: async snapshot A"]);
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md", "memory"]),
        "",
      );
      assert.equal(readLeafMap(paths).leafToCommit["leaf-b"]?.commitSha, bCommit.commitSha);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("awaits in-flight commits on flushCompanionGitQueue and drains them on session_shutdown", async () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp, "flush");
      let slowFinished = false;
      const slow = enqueueCompanionGitTask(paths.companionDir, "slow-write", async () => {
        await sleep(50);
        writeTextFileAtomic(
          paths.handbookPath,
          `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- flushed snapshot\n`,
        );
        slowFinished = true;
      });
      const queuedCommit = commitSnapshotAsync(paths, "memory: flushed snapshot");
      await flushCompanionGitQueue(paths.companionDir);
      assert.equal(slowFinished, true);
      const commitResult = await queuedCommit;
      await slow;
      assert.equal(commitResult.committedNew, true);
      assert.equal(hasPendingCompanionGit(paths.companionDir), false);
      assert.match(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /memory: flushed snapshot/,
      );
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md", "memory"]),
        "",
      );

      // session_shutdown must await the async queue before the process exits.
      const sessionDir = join(tmp, "shutdown-sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const shutdownPaths = getBranchMemoryPaths(sm.getSessionFile()!);
      ensureCompanionInitialized(shutdownPaths, DEFAULT_HANDBOOK_TEMPLATE);

      let shutdownWriteFinished = false;
      const pendingWrite = enqueueCompanionGitTask(
        shutdownPaths.companionDir,
        "shutdown-write",
        async () => {
          await sleep(40);
          writeTextFileAtomic(
            shutdownPaths.handbookPath,
            `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- shutdown drain\n`,
          );
          shutdownWriteFinished = true;
        },
      );
      const shutdownCommit = commitSnapshotAsync(shutdownPaths, "memory: shutdown drain");

      await harness.emitEvent("session_shutdown", { reason: "quit" });
      assert.equal(shutdownWriteFinished, true);
      const shutdownResult = await shutdownCommit;
      await pendingWrite;
      assert.equal(shutdownResult.committedNew, true);
      assert.match(
        runCompanionGit(shutdownPaths.companionDir, ["log", "-1", "--pretty=%s"]),
        /memory: shutdown drain/,
      );
      assert.equal(
        runCompanionGit(shutdownPaths.companionDir, [
          "status",
          "--porcelain",
          "--",
          "HANDBOOK.md",
          "memory",
        ]),
        "",
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("isolates and records queue failures without poisoning subsequent tasks", async () => {
    const tmp = makeTempDir();
    try {
      clearCompanionGitQueueFailures();
      const paths = makeCompanionRepo(tmp, "failures");

      const failing = enqueueCompanionGitTask(paths.companionDir, "failing-task", async () => {
        throw new Error("simulated queue failure");
      });
      const afterFailure = enqueueCompanionGitTask(
        paths.companionDir,
        "after-failure",
        async () => "recovered",
      );
      await assert.rejects(failing, /simulated queue failure/);
      assert.equal(await afterFailure, "recovered");
      await flushCompanionGitQueue(paths.companionDir);
      assert.equal(hasPendingCompanionGit(paths.companionDir), false);

      const failures = getCompanionGitQueueFailures();
      assert.equal(
        failures.some(
          (item) => item.label === "failing-task" && /simulated queue failure/.test(item.message),
        ),
        true,
      );

      // A real git failure (missing companion repo) must reject only that task.
      const missingPaths = getBranchMemoryPaths(join(tmp, "missing-repo", "sess.jsonl"));
      const brokenCommit = commitSnapshotAsync(missingPaths, "memory: must fail");
      await assert.rejects(brokenCommit);
      const recoveryTask = enqueueCompanionGitTask(
        missingPaths.companionDir,
        "recover-after-git-failure",
        async () => "ok",
      );
      assert.equal(await recoveryTask, "ok");
      await assert.rejects(runCompanionGitAsync(missingPaths.companionDir, ["rev-parse", "HEAD"]));
      await flushCompanionGitQueue(missingPaths.companionDir);
      assert.equal(hasPendingCompanionGit(missingPaths.companionDir), false);
      assert.equal(
        getCompanionGitQueueFailures().some((item) =>
          item.label.includes("commitSnapshot: memory: must fail"),
        ),
        true,
      );

      // The healthy repository remains fully usable after unrelated failures.
      writeTextFileAtomic(
        paths.handbookPath,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- healthy after failures\n`,
      );
      const healthyCommit = await commitSnapshotAsync(paths, "memory: healthy after failures");
      assert.equal(healthyCommit.committedNew, true);
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md", "memory"]),
        "",
      );
    } finally {
      clearCompanionGitQueueFailures();
      cleanTempDir(tmp);
    }
  });

  it("caches memory/index.json by stat signature (mtimeMs/size plus mtimeNs/ctime/ino) with zero re-reads and refreshes on writes/external edits", () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp, "index-cache");
      resetMemoryStoreCacheStats();

      const initial = readMemoryIndex(paths);
      assert.equal(initial.interactions.length, 0);
      const statsAfterFirst = getMemoryStoreCacheStats();
      assert.equal(statsAfterFirst.index.reads, 1);
      assert.equal(statsAfterFirst.index.parses, 1);

      const second = readMemoryIndex(paths);
      assert.deepEqual(second, initial);
      const statsAfterSecond = getMemoryStoreCacheStats();
      assert.equal(statsAfterSecond.index.reads, statsAfterFirst.index.reads);
      assert.equal(statsAfterSecond.index.parses, statsAfterFirst.index.parses);
      assert.equal(statsAfterSecond.index.hits, statsAfterFirst.index.hits + 1);

      // External index replacement is picked up via the changed stat signature.
      const baseRecord = {
        startEntryId: "e1",
        endEntryId: "e2",
        entryIds: ["e1", "e2"],
        createdAt: "2025-01-01T00:00:00.000Z",
        userIntent: "turn",
        toolsUsed: [] as string[],
        filesTouched: [] as string[],
      };
      writeJsonFileAtomic(paths.indexPath, {
        version: 1,
        nextSeq: 3,
        interactions: [
          {
            ...baseRecord,
            interactionId: "int-0001",
            summaryStatus: "complete",
            shortSummary: "done",
          },
          {
            ...baseRecord,
            interactionId: "int-0002",
            summaryStatus: "pending",
          },
        ],
      });

      const pending = getLatestPendingInteraction(paths);
      assert.equal(pending?.interactionId, "int-0002");
      const statsAfterPending = getMemoryStoreCacheStats();
      assert.equal(statsAfterPending.index.reads, statsAfterSecond.index.reads + 1);
      assert.equal(statsAfterPending.index.parses, statsAfterSecond.index.parses + 1);

      const pendingAgain = getLatestPendingInteraction(paths);
      assert.equal(pendingAgain?.interactionId, "int-0002");
      const statsAfterPendingAgain = getMemoryStoreCacheStats();
      assert.equal(statsAfterPendingAgain.index.reads, statsAfterPending.index.reads);
      assert.equal(statsAfterPendingAgain.index.parses, statsAfterPending.index.parses);
      assert.equal(statsAfterPendingAgain.index.hits, statsAfterPending.index.hits + 1);

      // Writing through writeMemoryIndex updates the cache and cannot be poisoned
      // by later mutations of the caller's local object.
      const mutableIndex = readMemoryIndex(paths);
      mutableIndex.interactions[1]!.summaryStatus = "complete";
      mutableIndex.interactions[1]!.shortSummary = "summarized-token";
      writeMemoryIndex(paths, mutableIndex);
      mutableIndex.interactions.push({
        ...mutableIndex.interactions[0]!,
        interactionId: "int-0099",
      });

      const statsAfterWrite = getMemoryStoreCacheStats();
      const afterWriteRead = readMemoryIndex(paths);
      assert.equal(afterWriteRead.interactions.length, 2);
      assert.equal(afterWriteRead.interactions[1]!.shortSummary, "summarized-token");
      const statsAfterWriteRead = getMemoryStoreCacheStats();
      assert.equal(statsAfterWriteRead.index.reads, statsAfterWrite.index.reads);
      assert.equal(statsAfterWriteRead.index.parses, statsAfterWrite.index.parses);
      assert.equal(statsAfterWriteRead.index.hits, statsAfterWrite.index.hits + 1);

      // Same byte length, changed content + mtime: the cache must penetrate/refresh.
      const rawBefore = readFileSync(paths.indexPath, "utf8");
      const sameLengthEdit = rawBefore.replace("summarized-token", "SUMMARIZED-TOKEN");
      assert.notEqual(sameLengthEdit, rawBefore);
      assert.equal(sameLengthEdit.length, rawBefore.length);
      writeFileSync(paths.indexPath, sameLengthEdit, "utf8");
      const future = new Date(Date.now() + 5000);
      utimesSync(paths.indexPath, future, future);

      const statsBeforeExternalEdit = getMemoryStoreCacheStats();
      const refreshed = readMemoryIndex(paths);
      assert.equal(refreshed.interactions[1]!.shortSummary, "SUMMARIZED-TOKEN");
      const statsAfterExternalEdit = getMemoryStoreCacheStats();
      assert.equal(statsAfterExternalEdit.index.reads, statsBeforeExternalEdit.index.reads + 1);
      assert.equal(statsAfterExternalEdit.index.parses, statsBeforeExternalEdit.index.parses + 1);

      // Deleting the index file invalidates the cached entry instead of serving stale data.
      unlinkSync(paths.indexPath);
      const afterDelete = readMemoryIndex(paths);
      assert.equal(afterDelete.interactions.length, 0);
      assert.equal(existsSync(paths.indexPath), false);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("caches interactionsDir max sequence across settles and recomputes on external directory changes", () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp, "seq-cache");
      mkdirSync(paths.interactionsDir, { recursive: true });
      // Pre-existing external detail file: the first scan must honor it.
      writeFileSync(join(paths.interactionsDir, "int-0007.json"), "{}\n", "utf8");
      invalidateInteractionSeqCache(paths.interactionsDir);
      resetMemoryStoreCacheStats();

      const sm = SessionManager.inMemory(tmp);
      const settle = () => {
        const settled = settleNewInteraction(paths, sm.getBranch(), readLeafMap(paths));
        assert.equal(settled.recorded, true);
        return settled.detail?.interactionId;
      };

      sm.appendMessage(makeUser("cached settle 1"));
      sm.appendMessage(makeAssistantText("reply 1"));
      assert.equal(settle(), "int-0008");
      let stats = getMemoryStoreCacheStats();
      assert.equal(stats.interactionSeq.scans, 1, "first settle scans the directory once");
      const scansAfterFirst = stats.interactionSeq.scans;

      sm.appendMessage(makeUser("cached settle 2"));
      sm.appendMessage(makeAssistantText("reply 2"));
      assert.equal(settle(), "int-0009");
      stats = getMemoryStoreCacheStats();
      assert.equal(
        stats.interactionSeq.scans,
        scansAfterFirst,
        "unchanged interactionsDir must reuse the cached max seq without readdirSync",
      );
      assert.ok(stats.interactionSeq.hits >= 1);

      // Rewriting an existing detail file refreshes the cached dir signature so
      // the next settle still hits the cache.
      const summary = recordInteractionSummary(paths, "int-0009", "cached dir summary");
      assert.equal(summary.updated, true);
      sm.appendMessage(makeUser("cached settle 3"));
      sm.appendMessage(makeAssistantText("reply 3"));
      assert.equal(settle(), "int-0010");
      stats = getMemoryStoreCacheStats();
      assert.equal(stats.interactionSeq.scans, scansAfterFirst);

      // External directory change: one recomputation, then cached again.
      writeFileSync(join(paths.interactionsDir, "int-0015.json"), "{}\n", "utf8");
      const future = new Date(Date.now() + 5000);
      utimesSync(paths.interactionsDir, future, future);

      sm.appendMessage(makeUser("external dir settle 4"));
      sm.appendMessage(makeAssistantText("reply 4"));
      assert.equal(settle(), "int-0016");
      stats = getMemoryStoreCacheStats();
      assert.equal(
        stats.interactionSeq.scans,
        scansAfterFirst + 1,
        "external interactionsDir change must trigger exactly one recomputation",
      );
      const scansAfterExternalChange = stats.interactionSeq.scans;

      sm.appendMessage(makeUser("cached settle 5"));
      sm.appendMessage(makeAssistantText("reply 5"));
      assert.equal(settle(), "int-0017");
      assert.equal(getMemoryStoreCacheStats().interactionSeq.scans, scansAfterExternalChange);

      // Explicit invalidation (branch switch/fork hook) forces a fresh scan.
      invalidateInteractionSeqCache(paths.interactionsDir);
      sm.appendMessage(makeUser("after invalidation settle 6"));
      sm.appendMessage(makeAssistantText("reply 6"));
      assert.equal(settle(), "int-0018");
      assert.equal(
        getMemoryStoreCacheStats().interactionSeq.scans,
        scansAfterExternalChange + 1,
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("P1-1: concurrent writeHandbookAndCommitAsync calls run write+commit atomically in FIFO order", async () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp, "fifo-write");
      const cache = new ProbeCache();

      // Queue a blocker first so all 5 concurrent writes land in the queue together.
      const blocker = enqueueCompanionGitTask(paths.companionDir, "pre-blocker", () => sleep(40));
      const bodies = Array.from(
        { length: 5 },
        (_, i) => `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- fifo-item-${i}\n`,
      );
      const promises = bodies.map((body, i) =>
        writeHandbookAndCommitAsync(paths, body, `handbook: fifo-${i}`, `leaf-${i}`, cache),
      );
      await blocker;
      const results = await Promise.all(promises);
      await flushCompanionGitQueue(paths.companionDir);

      for (const res of results) {
        assert.equal(res.skippedReadOnly, false);
        assert.equal(res.status, "committed");
        assert.equal(res.committedNew, true);
        assert.ok(res.commitSha.length > 0);
      }
      assert.equal(cache.recordCalls, 5);

      const subjects = runCompanionGit(paths.companionDir, ["log", "-5", "--pretty=%s"]).split(/\r?\n/);
      assert.deepEqual(subjects, [
        "handbook: fifo-4",
        "handbook: fifo-3",
        "handbook: fifo-2",
        "handbook: fifo-1",
        "handbook: fifo-0",
      ]);

      // Each commit must snapshot its own write without absorbing a later queued write.
      for (let i = 0; i < results.length; i++) {
        const fileAtCommit = runCompanionGit(paths.companionDir, [
          "show",
          `${results[i]!.commitSha}:HANDBOOK.md`,
        ]);
        assert.match(fileAtCommit, new RegExp(`fifo-item-${i}`));
        for (let j = i + 1; j < bodies.length; j++) {
          assert.doesNotMatch(fileAtCommit, new RegExp(`fifo-item-${j}`));
        }
      }

      assert.match(readFileSync(paths.handbookPath, "utf8"), /fifo-item-4/);
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md", "memory"]),
        "",
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("P1-1: lease loss during queue wait skips disk write, commit and cache update and reports committed:false", async () => {
    const tmp = makeTempDir();
    const lease = installControllableLease(true);
    try {
      const paths = makeCompanionRepo(tmp, "lease-write");
      const initialBody = `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- original committed rule\n`;
      await writeHandbookAndCommitAsync(paths, initialBody, "handbook: initial rule");
      const diskBefore = readFileSync(paths.handbookPath, "utf8");
      const headBefore = getHeadCommitSha(paths.companionDir);

      const spyCache = new ProbeCache();
      const blocker = enqueueCompanionGitTask(paths.companionDir, "lease-blocker", () => sleep(70));
      const writeP = writeHandbookAndCommitAsync(
        paths,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- must-never-be-written\n`,
        "handbook: must-not-commit",
        "leaf-r",
        spyCache,
      );
      const updateP = applyHandbookUpdateAsync(
        paths,
        { action: "append_item", section: "Exploration Trail", content: "must-not-land" },
        "leaf-r",
        spyCache,
      );
      // Both tasks are now queued behind the 70ms blocker; drop lease before they run.
      lease.setWritable(false);

      const [writeRes, updateRes] = await Promise.all([writeP, updateP]);
      await blocker;

      assert.equal(writeRes.skippedReadOnly, true);
      assert.equal(writeRes.status, "skipped_readonly");
      assert.equal(writeRes.commitSha, "");
      assert.equal(writeRes.committedNew, false);
      assert.equal(spyCache.recordCalls, 0, "cache.recordFromDisk must not run on skipped write");

      assert.equal(updateRes.ok, false);
      assert.equal(updateRes.committed, false);
      assert.equal(updateRes.isError, true);
      assert.match(updateRes.text, /Read-Only Secondary Mode/);
      assert.doesNotMatch(updateRes.text, /commit [0-9a-f]{7}/);

      assert.equal(readFileSync(paths.handbookPath, "utf8"), diskBefore, "disk handbook untouched");
      assert.equal(getHeadCommitSha(paths.companionDir), headBefore, "HEAD unchanged");
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md", "memory"]),
        "",
        "no dirty working tree left behind",
      );

      // /handbook edit overlay onSave must surface the failure via errorBanner and
      // must NOT call done(text) nor emit a misleading "committed snapshot" notice.
      // Restore writable lease to open /handbook edit; the test then drops it during onSave.
      lease.setWritable(true);
      const sessionDir = join(tmp, "tui-sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const tuiPaths = getBranchMemoryPaths(sm.getSessionFile()!);
      let doneCalls = 0;
      let errorBanner: string | undefined;
      const harness = createBranchMemoryHarness({
        sessionManager: sm,
        mode: "tui",
        resetBridge: true,
        customUiHandler: async (factory: any) => {
          await ensureCompanionInitialized(tuiPaths, DEFAULT_HANDBOOK_TEMPLATE);
          const onSaveBlocker = enqueueCompanionGitTask(
            tuiPaths.companionDir,
            "overlay-blocker",
            () => sleep(60),
          );
          const comp = factory(
            { requestRender: () => {}, terminal: { rows: 24, columns: 100 } },
            createIdentityTheme(),
            {},
            () => {
              doneCalls++;
            },
          );
          comp.handleInput("\r- overlay lease lost edit");
          comp.handleInput("\x13");
          lease.setWritable(false);
          await sleep(220);
          await onSaveBlocker;
          errorBanner = (comp as { errorBanner?: string }).errorBanner;
          return undefined;
        },
      });

      await harness.runCommand("handbook", "edit", "tui");
      assert.equal(doneCalls, 0, "overlay must not finish as saved when commit was skipped");
      assert.match(errorBanner ?? "", /Read-Only Secondary Mode/);
      assert.equal(
        harness.notifications.some((n) => /and committed snapshot\./.test(n.message)),
        false,
        "must not notify committed snapshot when skipped",
      );
      assert.doesNotMatch(readFileSync(tuiPaths.handbookPath, "utf8"), /overlay lease lost edit/);
    } finally {
      lease.restore();
      cleanTempDir(tmp);
    }
  });

  it("P1-2: syncExternalEditAsync losing lease in queue never stamps uncommitted edits and recaptures after takeover", async () => {
    const tmp = makeTempDir();
    const lease = installControllableLease(true);
    try {
      const paths = makeCompanionRepo(tmp, "stamp-lease");
      const cache = new ProbeCache();
      cache.recordFromDisk(paths);
      assert.equal(cache.hasStamp(paths.handbookPath), true);

      const humanEdit = `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- precious unsaved human edit\n`;
      writeFileSync(paths.handbookPath, humanEdit, "utf8");

      const blocker = enqueueCompanionGitTask(paths.companionDir, "stamp-blocker", () => sleep(70));
      const syncP = cache.syncExternalEditAsync(paths, "leaf-1", "handbook: human-edit");
      lease.setWritable(false);

      assert.equal(await syncP, false);
      await blocker;

      assert.equal(
        cache.hasStamp(paths.handbookPath),
        false,
        "stamp must not be populated with uncommitted human edit",
      );
      assert.equal(readFileSync(paths.handbookPath, "utf8"), humanEdit, "human edit still on disk");
      assert.notEqual(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md"]),
        "",
        "git still sees the uncommitted external edit",
      );

      // Lease recovers: next sync must detect and commit the still-pending edit.
      lease.setWritable(true);
      assert.equal(await cache.syncExternalEditAsync(paths, "leaf-1", "handbook: human-edit"), true);
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md"]),
        "",
      );
      assert.match(
        runCompanionGit(paths.companionDir, ["show", "HEAD:HANDBOOK.md"]),
        /precious unsaved human edit/,
      );
      assert.match(cache.stampContent(paths.handbookPath) ?? "", /precious unsaved human edit/);
    } finally {
      lease.restore();
      cleanTempDir(tmp);
    }
  });

  it("P1-3: transient read errors and malformed JSON never bind an empty index to a valid signature", () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp, "io-fail");
      const baseRecord = {
        startEntryId: "e1",
        endEntryId: "e2",
        entryIds: ["e1", "e2"],
        createdAt: "2025-01-01T00:00:00.000Z",
        userIntent: "kept turn",
        toolsUsed: ["read"],
        filesTouched: [] as string[],
      };
      writeJsonFileAtomic(paths.indexPath, {
        version: 1,
        nextSeq: 3,
        interactions: [
          { ...baseRecord, interactionId: "int-0001", summaryStatus: "complete" },
          { ...baseRecord, interactionId: "int-0002", summaryStatus: "pending" },
        ],
      });
      assert.equal(readMemoryIndex(paths).interactions.length, 2, "cache primed with valid index");
      const validRaw = readFileSync(paths.indexPath, "utf8");

      // 1) SyntaxError path: malformed JSON returns empty fallback without caching it.
      resetMemoryStoreCacheStats();
      writeFileSync(paths.indexPath, "{ broken json", "utf8");
      const firstBad = readMemoryIndex(paths);
      const statsAfterFirstBad = getMemoryStoreCacheStats().index;
      assert.equal(firstBad.interactions.length, 0);
      assert.equal(statsAfterFirstBad.reads, 1);
      assert.equal(statsAfterFirstBad.parses, 0);

      // Unchanged malformed file signature: a second read must hit disk again,
      // proving the empty fallback was never stored under that signature.
      const secondBad = readMemoryIndex(paths);
      assert.equal(secondBad.interactions.length, 0);
      const statsAfterSecondBad = getMemoryStoreCacheStats().index;
      assert.equal(statsAfterSecondBad.reads, 2);
      assert.equal(statsAfterSecondBad.hits, statsAfterFirstBad.hits, "no cache hits on malformed file");
      assert.equal(getLatestPendingInteraction(paths), undefined);
      assert.equal(getMemoryStoreCacheStats().index.reads, 3);

      writeFileSync(paths.indexPath, validRaw, "utf8");
      assert.equal(readMemoryIndex(paths).interactions.length, 2);

      // 2) Transient I/O read error path: a directory at indexPath yields a valid
      // stat signature but readFileSync throws EISDIR. Must evict + never cache.
      const backupPath = join(paths.memoryDir, "index-backup.json");
      renameSync(paths.indexPath, backupPath);
      mkdirSync(paths.indexPath);
      try {
        const readsBeforeIoErr = getMemoryStoreCacheStats().index.reads;
        assert.equal(readMemoryIndex(paths).interactions.length, 0);
        assert.equal(readMemoryIndex(paths).interactions.length, 0);
        assert.equal(
          getMemoryStoreCacheStats().index.reads,
          readsBeforeIoErr + 2,
          "EISDIR failures must re-read each time rather than caching an empty index",
        );
      } finally {
        rmSync(paths.indexPath, { recursive: true, force: true });
        renameSync(backupPath, paths.indexPath);
      }

      // Restored valid index is still intact and settling appends rather than wiping history.
      assert.equal(readMemoryIndex(paths).interactions.length, 2);
      const sm = SessionManager.inMemory(tmp);
      sm.appendMessage(makeUser("new turn after io error"));
      sm.appendMessage(makeAssistantText("new reply after io error"));
      const settled = settleNewInteraction(paths, sm.getBranch(), readLeafMap(paths));
      assert.equal(settled.recorded, true);
      assert.equal(settled.detail?.interactionId, "int-0003");
      const afterSettle = readMemoryIndex(paths);
      assert.deepEqual(
        afterSettle.interactions.map((item) => item.interactionId),
        ["int-0001", "int-0002", "int-0003"],
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("readMemoryIndex and getLatestPendingInteraction return defensive copies immune to caller mutation", () => {
    const tmp = makeTempDir();
    try {
      const paths = makeCompanionRepo(tmp, "clone");
      writeJsonFileAtomic(paths.indexPath, {
        version: 1,
        nextSeq: 2,
        interactions: [
          {
            interactionId: "int-0001",
            startEntryId: "e1",
            endEntryId: "e2",
            entryIds: ["e1", "e2"],
            createdAt: "2025-01-01T00:00:00.000Z",
            userIntent: "original intent",
            toolsUsed: ["read"],
            filesTouched: ["src/a.ts"],
            summaryStatus: "pending",
          },
        ],
        compactedRanges: [
          {
            summaryEntryId: "s1",
            startEntryId: "e1",
            endEntryId: "e2",
            recordedAt: "2025-01-01T00:00:00.000Z",
          },
        ],
        stubbedToolResults: [
          {
            batchId: "batch-1",
            originalEntryId: "e9",
            originalTokens: 10,
            summaryTokens: 2,
            recordedAt: "2025-01-01T00:00:00.000Z",
          },
        ],
      });

      const first = readMemoryIndex(paths);
      first.nextSeq = 999;
      first.interactions[0]!.userIntent = "mutated";
      first.interactions[0]!.entryIds.push("evil-id");
      first.interactions[0]!.toolsUsed.push("evil-tool");
      first.interactions[0]!.filesTouched.push("evil-file");
      first.compactedRanges![0]!.startEntryId = "mutated-start";
      first.stubbedToolResults![0]!.batchId = "mutated-batch";
      first.interactions.push({ ...first.interactions[0]!, interactionId: "int-0099" });

      const second = readMemoryIndex(paths);
      assert.equal(second.nextSeq, 2);
      assert.equal(second.interactions.length, 1);
      assert.equal(second.interactions[0]!.userIntent, "original intent");
      assert.deepEqual(second.interactions[0]!.entryIds, ["e1", "e2"]);
      assert.deepEqual(second.interactions[0]!.toolsUsed, ["read"]);
      assert.deepEqual(second.interactions[0]!.filesTouched, ["src/a.ts"]);
      assert.equal(second.compactedRanges![0]!.startEntryId, "e1");
      assert.equal(second.stubbedToolResults![0]!.batchId, "batch-1");

      const pending1 = getLatestPendingInteraction(paths)!;
      assert.ok(pending1);
      pending1.userIntent = "mutated-pending";
      pending1.entryIds.push("evil-id");
      pending1.toolsUsed.push("evil-tool");

      const pending2 = getLatestPendingInteraction(paths)!;
      assert.equal(pending2.userIntent, "original intent");
      assert.deepEqual(pending2.entryIds, ["e1", "e2"]);
      assert.deepEqual(pending2.toolsUsed, ["read"]);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("session_before_fork, session_before_switch and session_tree drain in-flight companion-git work", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      sm.appendMessage(makeUser("Turn 1 intent"));
      const leaf1 = sm.appendMessage(makeAssistantText("Turn 1 reply"));
      await harness.emitEvent("agent_settled");
      const u2 = sm.appendMessage(makeUser("Turn 2 intent"));
      const leaf2 = sm.appendMessage(makeAssistantText("Turn 2 reply"));
      await harness.emitEvent("agent_settled");

      // 1) session_before_fork must await in-flight queued commits before returning.
      const f1 = writeHandbookAndCommitAsync(
        paths,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- pre-fork A\n`,
        "handbook: pre-fork A",
      );
      const f2 = writeHandbookAndCommitAsync(
        paths,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- pre-fork B\n`,
        "handbook: pre-fork B",
      );
      assert.equal(hasPendingCompanionGit(paths.companionDir), true);
      await harness.emitEvent("session_before_fork", { entryId: u2, position: "before" });
      assert.equal(
        hasPendingCompanionGit(paths.companionDir),
        false,
        "session_before_fork must flush queue before returning",
      );
      const forkResults = await Promise.all([f1, f2]);
      assert.equal(forkResults.every((r) => r.committedNew), true);
      assert.deepEqual(
        runCompanionGit(paths.companionDir, ["log", "-2", "--pretty=%s"]).split(/\r?\n/),
        ["handbook: pre-fork B", "handbook: pre-fork A"],
      );

      // 2) session_before_switch must also drain queued snapshots.
      const s1 = writeHandbookAndCommitAsync(
        paths,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- pre-switch C\n`,
        "handbook: pre-switch C",
      );
      assert.equal(hasPendingCompanionGit(paths.companionDir), true);
      await harness.emitEvent("session_before_switch", {
        targetSessionFile: join(sessionDir, "next-session.jsonl"),
        reason: "resume",
      });
      assert.equal(
        hasPendingCompanionGit(paths.companionDir),
        false,
        "session_before_switch must flush queue before returning",
      );
      await s1;
      assert.equal(runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]), "handbook: pre-switch C");

      // 3) session_tree drains queued commits, then checks out target branch and refreshes caches.
      const t1 = writeHandbookAndCommitAsync(
        paths,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Notes\n- pre-tree edit\n`,
        "handbook: pre-tree edit",
      );
      assert.equal(hasPendingCompanionGit(paths.companionDir), true);
      sm.branch(leaf1);
      await harness.emitEvent("session_tree", { oldLeafId: leaf2, newLeafId: leaf1 });
      const t1Result = await t1;
      assert.equal(hasPendingCompanionGit(paths.companionDir), false);
      assert.equal(
        runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", "HANDBOOK.md", "memory"]),
        "",
      );
      assert.equal(readMemoryIndex(paths).interactions.length, 1);
      assert.equal(existsSync(join(paths.interactionsDir, "int-0002.json")), false);
      // The pre-tree commit is preserved as a commit object in git history even though
      // HEAD is now detached at the target branch's snapshot commit.
      assert.equal(runCompanionGit(paths.companionDir, ["cat-file", "-t", t1Result.commitSha]), "commit");
      assert.equal(
        runCompanionGit(paths.companionDir, ["show", "-s", "--pretty=%s", t1Result.commitSha]),
        "handbook: pre-tree edit",
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("P2-5: /handbook path skips git rev-parse when read-only and uninitialized", async () => {
    const tmp = makeTempDir();
    const lease = installControllableLease(true);
    try {
      const sessionDir = join(tmp, "ro-sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sessionFile = join(sessionDir, "ro-uninit.jsonl");
      writeFileSync(sessionFile, "", "utf8");
      const sm = SessionManager.open(sessionFile, sessionDir);
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);
      assert.equal(existsSync(paths.companionDir), false);

      lease.setWritable(false);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      await harness.runCommand("handbook", "path");

      assert.equal(harness.notifications.length, 1);
      assert.match(harness.notifications[0]!.message, /Git HEAD: uninitialized/);
      assert.match(harness.notifications[0]!.message, /Interactions: 0/);
      assert.equal(existsSync(paths.companionDir), false, "must not lazily initialize in read-only mode");
    } finally {
      lease.restore();
      cleanTempDir(tmp);
    }
  });
});
