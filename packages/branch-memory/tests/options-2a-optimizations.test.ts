import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildEntryAliasIndex,
  expandEntryIdCandidates,
  expandEntryIdCandidatesWithIndex,
  findNearestBranchCommit,
  getBranchMemoryPaths,
  getHeadCommitSha,
  HandbookCache,
  queryMemory,
  runCompanionGit,
} from "../src/index.ts";
import { createEmptyLeafMap } from "../src/git-sync.ts";
import type { HandbookFileStamp } from "../src/handbook-store.ts";
import { writeJsonFileAtomic } from "../src/storage.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

class ProbeHandbookCache extends HandbookCache {
  injectStamp(path: string, stamp: HandbookFileStamp): void {
    this.stamps.set(path, stamp);
  }

  hasStamp(path: string): boolean {
    return this.stamps.has(path);
  }
}

const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

describe("Option 2A: linear alias expansion, single-pass resume, handbook stat short-circuit", () => {
  it("expands thousands of stacked aliases with cycles in linear time and keeps legacy output order", () => {
    // 1,500-node chain with a closing cycle + 2,500 independent pairs.
    const aliases: Record<string, string> = {};
    const chainSize = 1500;
    for (let i = 0; i < chainSize - 1; i++) {
      aliases[`c${i}`] = `c${i + 1}`;
    }
    aliases[`c${chainSize - 1}`] = "c0";
    const pairIds: string[] = [];
    for (let i = 0; i < 2500; i++) {
      aliases[`p${i}_a`] = `p${i}_b`;
      pairIds.push(`p${i}_a`);
    }
    assert.equal(Object.keys(aliases).length, 4000);

    const index = buildEntryAliasIndex(aliases);
    const chainFromLegacy = expandEntryIdCandidates("c0", aliases);
    const chainFromIndex = expandEntryIdCandidatesWithIndex("c0", index);
    assert.deepEqual(chainFromIndex, chainFromLegacy);
    assert.equal(chainFromIndex.length, chainSize);
    assert.equal(new Set(chainFromIndex).size, chainSize);

    for (const id of ["c749", "c1499", "p0_a", "p2499_a", "p0_b", "missing"]) {
      assert.deepEqual(expandEntryIdCandidatesWithIndex(id, index), expandEntryIdCandidates(id, aliases));
    }

    // The index snapshots at build time; later in-place mutations cannot pollute it.
    aliases["p0_a"] = "hijacked";
    assert.deepEqual(expandEntryIdCandidatesWithIndex("p0_a", index), ["p0_a", "p0_b"]);
    aliases["p0_a"] = "p0_b";

    // 2,500 expansions over independent pairs: an O(A) reverse-map rebuild per call
    // would perform ~10M iterations plus 2,500 Map allocations.
    const started = performance.now();
    let visited = 0;
    for (const id of pairIds) {
      visited += expandEntryIdCandidatesWithIndex(id, index).length;
    }
    const elapsed = performance.now() - started;
    assert.equal(visited, 5000);
    assert.ok(elapsed < 1500, `2,500 indexed expansions took ${elapsed.toFixed(1)}ms`);
  });

  it("resolves nearest branch commit across thousands of aliases without rebuilding the reverse map", () => {
    const state = createEmptyLeafMap("root-sha");
    for (let i = 0; i < 1500; i++) {
      state.entryAliases[`chain_${i}`] = `chain_${i + 1}`;
    }
    state.entryAliases["chain_1500"] = "chain_0"; // cycle
    for (let i = 0; i < 2500; i++) {
      state.entryAliases[`pair_${i}_old`] = `pair_${i}_new`;
    }
    state.leafToCommit["chain_777"] = { commitSha: "target-sha", updatedAt: new Date().toISOString() };

    const branchEntryIds = [
      "chain_1499",
      ...Array.from({ length: 2500 }, (_, i) => `pair_${i}_new`),
    ];
    const started = performance.now();
    const nearest = findNearestBranchCommit(state, branchEntryIds);
    const elapsed = performance.now() - started;

    assert.equal(nearest?.commitSha, "target-sha");
    assert.equal(nearest?.matchedEntryId, "chain_777");
    assert.ok(elapsed < 1500, `findNearestBranchCommit took ${elapsed.toFixed(1)}ms`);
  });

  it("matches interactions by range through a large recorded alias set in milliseconds", () => {
    const tmp = makeTempDir();
    try {
      const paths = getBranchMemoryPaths(join(tmp, "sess.jsonl"));
      mkdirSync(paths.memoryDir, { recursive: true });

      const aliases: Record<string, string> = {};
      const interactions = [];
      for (let i = 0; i < 2000; i++) {
        aliases[`id_${i}_old`] = `id_${i}_new`;
        interactions.push({
          interactionId: `int-${String(i + 1).padStart(4, "0")}`,
          startEntryId: `id_${i}_old`,
          endEntryId: `id_${i}_old`,
          entryIds: [`id_${i}_old`],
          createdAt: "2025-01-01T00:00:00.000Z",
          userIntent: `turn ${i}`,
          toolsUsed: [],
          filesTouched: [],
          summaryStatus: "complete" as const,
          shortSummary: `turn ${i}`,
        });
      }
      writeJsonFileAtomic(paths.indexPath, {
        version: 1,
        nextSeq: 2001,
        interactions,
      });

      const started = performance.now();
      const range = queryMemory(paths, { action: "range", startId: "id_1500_new", endId: "id_1502_new" }, [], aliases);
      const index = queryMemory(paths, { action: "index", entryId: "id_1999_new" }, [], aliases);
      const elapsed = performance.now() - started;

      assert.deepEqual(range.matchedIds, ["int-1501", "int-1502", "int-1503"]);
      assert.deepEqual(index.matchedIds, ["int-2000"]);
      assert.ok(elapsed < 1500, `queryMemory range+index over 2,000 aliases took ${elapsed.toFixed(1)}ms`);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("calls ingestBranchCompactionMetadata exactly once on session_start resume", async () => {
    const source = readFileSync(join(process.cwd(), "src", "index.ts"), "utf8");
    const start = source.indexOf('if (event.reason === "resume" && isCompanionInitialized(paths.companionDir))');
    const end = source.indexOf('pi.on("session_tree"', start);
    assert.ok(start >= 0 && end > start, "resume block must exist in src/index.ts");
    const resumeBlock = stripComments(source.slice(start, end));
    const calls = resumeBlock.match(/ingestBranchCompactionMetadata\s*\(/g) ?? [];
    assert.equal(calls.length, 1, `expected one ingestion in resume branch, found ${calls.length}`);

    // Behavioral guard: one pass records newId -> oldId only, without the reverse
    // alias that a second pass with the already-updated leaf map would introduce.
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      const u1 = sm.appendMessage(makeUser("root turn"));
      const a1 = sm.appendMessage(makeAssistantText("root done"));
      await harness.emitEvent("agent_settled", { aborted: false });
      const u2 = sm.appendMessage(makeUser("middle turn"));
      const a2 = sm.appendMessage(makeAssistantText("middle done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const prunedJsonl = [
        JSON.stringify({ type: "session", version: 3, id: "sess-single-pass", timestamp: new Date().toISOString(), cwd: tmp }),
        JSON.stringify({ type: "message", id: u1, parentId: null, timestamp: new Date().toISOString(), message: makeUser("root turn") }),
        JSON.stringify({ type: "message", id: a1, parentId: u1, timestamp: new Date().toISOString(), message: makeAssistantText("root done") }),
        JSON.stringify({
          type: "branch_summary",
          id: "bs-single-pass",
          parentId: a1,
          fromId: a1,
          timestamp: new Date().toISOString(),
          summary: "compacted",
          details: {
            compactedRange: { startEntryId: u2, endEntryId: a2, entryCount: 2 },
            tailIdMap: { [u2]: "u2_cloned" },
          },
        }),
      ].join("\n") + "\n";
      writeFileSync(sessionFile, prunedJsonl, "utf8");

      const reloaded = SessionManager.open(sessionFile, sessionDir);
      const reloadHarness = createBranchMemoryHarness({ sessionManager: reloaded, resetBridge: false });
      await reloadHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: sessionFile,
      });

      const leafMap = JSON.parse(readFileSync(paths.leafMapPath, "utf8")) as {
        entryAliases: Record<string, string>;
      };
      assert.equal(leafMap.entryAliases["u2_cloned"], u2);
      assert.equal(leafMap.entryAliases[u2], undefined);
      assert.ok(getHeadCommitSha(paths.companionDir));
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("skips readFileSync when handbook metadata is unchanged and still detects same-length external edits", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      const initial = "# Branch Handbook\n\n## Tacit Conventions\n\n- alpha convention\n";
      await harness.callTool("handbook_update", { action: "set_full", content: initial });
      assert.ok(existsSync(paths.handbookPath));

      const cache = new HandbookCache();
      cache.recordFromDisk(paths);
      const readsAfterPrime = cache.diskReadCount;
      assert.equal(cache.syncExternalEdit(paths), false);
      assert.equal(
        cache.diskReadCount - readsAfterPrime,
        0,
        "unchanged stat must not re-read HANDBOOK.md",
      );

      // Same byte length, different content: size alone cannot detect this edit.
      const actualInitial = readFileSync(paths.handbookPath, "utf8");
      const sameLengthEdit = actualInitial.replace("alpha", "beta!");
      assert.notEqual(sameLengthEdit, actualInitial);
      assert.equal(sameLengthEdit.length, actualInitial.length);
      writeFileSync(paths.handbookPath, sameLengthEdit, "utf8");

      const readsBeforeEdit = cache.diskReadCount;
      const commitBefore = Number(runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]));
      assert.equal(cache.syncExternalEdit(paths), true);
      assert.equal(cache.diskReadCount - readsBeforeEdit, 1, "external edit must re-read exactly once");
      const commitAfter = Number(runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]));
      assert.equal(commitAfter, commitBefore + 1);
      assert.match(readFileSync(paths.handbookPath, "utf8"), /beta! convention/);
      assert.match(runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]), /human-edit/);

      // The refreshed stamp must short-circuit an identical follow-up check.
      const readsAfterCommit = cache.diskReadCount;
      assert.equal(cache.syncExternalEdit(paths), false);
      assert.equal(cache.diskReadCount - readsAfterCommit, 0);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("falls back to a slow disk read when a legacy stamp is missing nanosecond fields", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      const initial = "# Branch Handbook\n\n## Tacit Conventions\n\n- legacy detection\n";
      await harness.callTool("handbook_update", { action: "set_full", content: initial });

      const cache = new ProbeHandbookCache();
      const stat = statSync(paths.handbookPath, { bigint: true });
      // Inject a partial stamp with matching coarse metadata but no ns fields.
      // A stale sha1 makes any accidental fast path observable as a missed edit.
      cache.injectStamp(paths.handbookPath, {
        mtimeMs: Number(stat.mtimeNs / 1_000_000n),
        ctimeMs: Number(stat.ctimeNs / 1_000_000n),
        size: Number(stat.size),
        sha1: "stale-legacy-hash",
      });

      const readsBefore = cache.diskReadCount;
      const commitBefore = Number(runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]));
      assert.equal(cache.syncExternalEdit(paths), false);
      assert.equal(cache.diskReadCount - readsBefore, 1, "missing ns fields must take the slow path and read once");
      const commitAfter = Number(runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]));
      assert.equal(commitAfter, commitBefore, "clean file must not be committed");

      // After the slow path refreshes the stamp, a same-length edit is detected.
      const current = readFileSync(paths.handbookPath, "utf8");
      const edited = current.replace("legacy detection", "LEGACY detection");
      assert.equal(edited.length, current.length);
      writeFileSync(paths.handbookPath, edited, "utf8");
      const readsBeforeEdit = cache.diskReadCount;
      assert.equal(cache.syncExternalEdit(paths), true);
      assert.equal(cache.diskReadCount - readsBeforeEdit, 1);
      assert.match(readFileSync(paths.handbookPath, "utf8"), /LEGACY detection/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("handles external HANDBOOK.md deletion without throwing in recordFromDisk or syncExternalEdit", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      const initial = "# Branch Handbook\n\n## Tacit Conventions\n\n- before deletion\n";
      await harness.callTool("handbook_update", { action: "set_full", content: initial });

      const cache = new ProbeHandbookCache();
      cache.recordFromDisk(paths);
      assert.equal(cache.hasStamp(paths.handbookPath), true);

      unlinkSync(paths.handbookPath);
      assert.equal(existsSync(paths.handbookPath), false);

      // recordFromDisk must drop the stamp and not throw on a missing file.
      cache.recordFromDisk(paths);
      assert.equal(cache.hasStamp(paths.handbookPath), false);

      // With the file gone, syncExternalEdit falls back to git status and
      // commits the deletion instead of throwing an uncaught ENOENT.
      const readsBefore = cache.diskReadCount;
      const committed = cache.syncExternalEdit(paths);
      assert.equal(cache.diskReadCount - readsBefore, 0);
      assert.equal(committed, true);
      assert.equal(existsSync(paths.handbookPath), false);
      assert.match(runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]), /human-edit/);
      assert.equal(cache.hasStamp(paths.handbookPath), false);

      // A second check is a no-op now that the deletion is committed.
      assert.equal(cache.syncExternalEdit(paths), false);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("merges new aliases and checks out the branch on an ordinary resume", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const sessionFile = sm.getSessionFile()!;
      const paths = getBranchMemoryPaths(sessionFile);

      const u1 = sm.appendMessage(makeUser("root turn"));
      const a1 = sm.appendMessage(makeAssistantText("root done"));
      await harness.emitEvent("agent_settled", { aborted: false });
      const u2 = sm.appendMessage(makeUser("branch turn"));
      const a2 = sm.appendMessage(makeAssistantText("branch done"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // Advance HEAD with a distinct HANDBOOK snapshot that is NOT mapped to
      // any leaf. checkoutForBranch must restore the branch's mapped snapshot.
      writeFileSync(paths.handbookPath, "# Branch Handbook\n\n## Tacit Conventions\n\n- distinct snapshot\n", "utf8");
      runCompanionGit(paths.companionDir, ["add", "-A", "HANDBOOK.md"]);
      runCompanionGit(paths.companionDir, ["commit", "-m", "handbook: distinct snapshot", "--no-verify"]);
      assert.match(readFileSync(paths.handbookPath, "utf8"), /distinct snapshot/);

      // A tailIdMap-only branch_summary yields new aliases without compacted
      // markers; a different previousSessionFile makes isSameSessionReload false.
      // Together these force preserveOfflineMemory === false.
      const prunedJsonl = [
        JSON.stringify({ type: "session", version: 3, id: "sess-ordinary-resume", timestamp: new Date().toISOString(), cwd: tmp }),
        JSON.stringify({ type: "message", id: u1, parentId: null, timestamp: new Date().toISOString(), message: makeUser("root turn") }),
        JSON.stringify({ type: "message", id: a1, parentId: u1, timestamp: new Date().toISOString(), message: makeAssistantText("root done") }),
        JSON.stringify({ type: "message", id: u2, parentId: a1, timestamp: new Date().toISOString(), message: makeUser("branch turn") }),
        JSON.stringify({ type: "message", id: a2, parentId: u2, timestamp: new Date().toISOString(), message: makeAssistantText("branch done") }),
        JSON.stringify({
          type: "branch_summary",
          id: "bs-ordinary-resume",
          parentId: a2,
          fromId: a2,
          timestamp: new Date().toISOString(),
          summary: "alias only",
          details: { tailIdMap: { [u2]: "u2_cloned" } },
        }),
      ].join("\n") + "\n";
      writeFileSync(sessionFile, prunedJsonl, "utf8");

      const reloaded = SessionManager.open(sessionFile, sessionDir);
      const reloadHarness = createBranchMemoryHarness({ sessionManager: reloaded, resetBridge: false });
      await reloadHarness.emitEvent("session_start", {
        reason: "resume",
        previousSessionFile: join(tmp, "a-different-session.jsonl"),
      });

      const leafMap = JSON.parse(readFileSync(paths.leafMapPath, "utf8")) as {
        entryAliases: Record<string, string>;
        leafToCommit: Record<string, { commitSha: string }>;
      };
      // Ordinary resume must still merge the newId -> oldId alias.
      assert.equal(leafMap.entryAliases["u2_cloned"], u2);
      assert.equal(leafMap.entryAliases[u2], undefined);
      // checkoutForBranch restored the branch snapshot, discarding the
      // un-mapped distinct HEAD commit.
      assert.doesNotMatch(readFileSync(paths.handbookPath, "utf8"), /distinct snapshot/);
      assert.ok(
        Object.values(leafMap.leafToCommit).some((v) => Boolean(v.commitSha)),
        "ordinary resume must map a branch leaf to a snapshot commit",
      );
      assert.ok(getHeadCommitSha(paths.companionDir));
    } finally {
      cleanTempDir(tmp);
    }
  });
});
