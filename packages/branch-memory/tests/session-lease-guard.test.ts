import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  applyHandbookUpdate,
  checkoutForBranch,
  cloneCompanionForFork,
  commitSnapshot,
  ensureCompanionInitialized,
  gcOrphanBranchMemoryDirs,
  getBranchMemoryPaths,
  getHeadCommitSha,
  HandbookCache,
  ingestBranchCompactionMetadata,
  isCompanionInitialized,
  markInteractionSummarySkipped,
  readLeafMap,
  recordAliasesAndLeafHead,
  recordInteractionSummary,
  settleNewInteraction,
  writeHandbookAndCommit,
} from "../src/index.ts";
import {
  asRecord,
  getSessionLeaseRegistry,
  getSessionLeaseState,
  isSessionWritable,
  readOnlySecondaryMessage,
  SESSION_LEASE_REGISTRY_SYMBOL,
} from "../src/session-lease-guard.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

type LeaseMode = "owner" | "secondary";

function installLease(mode: LeaseMode | undefined, ownerPid = 4242): void {
  if (mode === undefined) {
    Reflect.deleteProperty(globalThis, SESSION_LEASE_REGISTRY_SYMBOL);
    return;
  }
  Reflect.set(globalThis, SESSION_LEASE_REGISTRY_SYMBOL, {
    isSessionWritable: () => mode === "owner",
    getLeaseState: () => ({
      role: mode,
      ownerPid,
      ownerNonce: "test-nonce",
      reason: "secondary window",
    }),
    onLeaseLost: () => () => {},
  });
}

const tempDirs: string[] = [];
function makeTestDir(): string {
  const dir = makeTempDir("pi-lease-guard-test-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  installLease(undefined);
  while (tempDirs.length > 0) {
    cleanTempDir(tempDirs.pop()!);
  }
});

describe("branch-memory session lease read-only guard", () => {
  it("defaults to writable with no global registry and reports owner PID in secondary mode", () => {
    installLease(undefined);
    assert.equal(isSessionWritable(), true);
    assert.equal(getSessionLeaseState(), undefined);
    assert.match(readOnlySecondaryMessage(), /owned by PID unknown/);
    assert.match(readOnlySecondaryMessage(), /Run \/delegation takeover to claim write ownership\./);

    installLease("secondary", 9876);
    assert.equal(isSessionWritable("/tmp/any.jsonl"), false);
    assert.equal(getSessionLeaseState("/tmp/any.jsonl")?.role, "secondary");
    assert.equal(
      readOnlySecondaryMessage("/tmp/any.jsonl"),
      "Error: Session is in Read-Only Secondary Mode (owned by PID 9876). Run /delegation takeover to claim write ownership.",
    );
  });

  it("blocks every companion write, GC, git mutation, and tool write while secondary; recovers on takeover", async () => {
    const dir = makeTestDir();
    const sessionDir = join(dir, "sessions");
    const sessionFile = join(sessionDir, "active.jsonl");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, "");
    const sm = SessionManager.open(sessionFile, sessionDir);
    const paths = getBranchMemoryPaths(sessionFile);

    // Establish a real initialized companion store with one committed interaction.
    installLease("owner");
    const initHarness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
    sm.appendMessage(makeUser("lease setup intent"));
    sm.appendMessage(makeAssistantText("lease setup response"));
    await initHarness.emitEvent("agent_settled");
    assert.equal(isCompanionInitialized(paths.companionDir), true);
    const initialHead = getHeadCommitSha(paths.companionDir);
    const initialHandbook = readFileSync(paths.handbookPath, "utf8");
    const initialIndex = readFileSync(paths.indexPath, "utf8");
    const initialLeafMap = readFileSync(paths.leafMapPath, "utf8");
    const existingOrphan = join(sessionDir, "deleted-session.branch-memory");
    mkdirSync(existingOrphan, { recursive: true });
    writeFileSync(join(existingOrphan, "sentinel.txt"), "keep-me");

    installLease("secondary", 4242);
    const cache = new HandbookCache();
    cache.recordFromDisk(paths);

    // Direct write entrypoints must be no-ops without any git init/add/commit/checkout/clean.
    assert.deepEqual(ensureCompanionInitialized(paths, "# Template"), readLeafMap(paths));
    assert.deepEqual(commitSnapshot(paths, "memory: forbidden"), { commitSha: "", committedNew: false });
    assert.deepEqual(checkoutForBranch(paths, ["any-entry"]), {});
    recordAliasesAndLeafHead(paths, { alias: "target" }, "leaf-1");
    assert.deepEqual(
      cloneCompanionForFork(paths, getBranchMemoryPaths(join(sessionDir, "fork.jsonl")), []),
      { inherited: false },
    );
    assert.equal(cache.syncExternalEdit(paths, "leaf-1"), false);
    assert.equal(
      writeHandbookAndCommit(paths, "# Modified\n", "handbook: forbidden").commitSha,
      "",
    );
    const blockedUpdate = applyHandbookUpdate(
      paths,
      { action: "append_item", section: "Exploration Trail", content: "forbidden" },
      "leaf-1",
      cache,
    );
    assert.equal(blockedUpdate.ok, false);
    assert.equal(blockedUpdate.isError, true);
    assert.match(blockedUpdate.text, /owned by PID 4242/);

    assert.equal(settleNewInteraction(paths, sm.getBranch(), readLeafMap(paths)).recorded, false);
    assert.equal(recordInteractionSummary(paths, "int-0001", "forbidden summary").updated, false);
    assert.equal(markInteractionSummarySkipped(paths, "int-0001"), false);
    assert.deepEqual(
      ingestBranchCompactionMetadata(paths, sm.getBranch(), readLeafMap(paths), {
        persistIndex: true,
      }),
      { newAliases: {}, addedCompactedRanges: 0, addedStubbedToolResults: 0 },
    );
    const blockedGc = gcOrphanBranchMemoryDirs(sessionDir, { preview: false, sessionFile });
    assert.equal(blockedGc.deleted.length, 0);
    assert.equal(existsSync(join(existingOrphan, "sentinel.txt")), true);

    // Extension hooks and tools must also stay read-only.
    const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
    const toolOutcome = await harness.callTool("handbook_update", {
      action: "append_item",
      section: "Exploration Trail",
      content: "forbidden via tool",
    });
    assert.equal(toolOutcome.isError, true);
    assert.match(
      toolOutcome.content[0].text,
      /^Error: Session is in Read-Only Secondary Mode \(owned by PID 4242\)\. Run \/delegation takeover to claim write ownership\.$/,
    );

    const context = await harness.runContext([makeUser("read-only context request")]);
    assert.ok(
      context.messages.some((m) => asRecord(m)?.content && JSON.stringify(asRecord(m)?.content).includes("[Branch Handbook]")),
      "context hook should still mount HANDBOOK.md read-only",
    );

    await harness.runCommand("handbook", "gc");
    assert.equal(existsSync(join(existingOrphan, "sentinel.txt")), true);
    assert.ok(harness.notifications.some((n) => n.message.includes("owned by PID 4242")));
    await harness.runCommand("handbook", "edit");
    assert.equal(harness.customOverlayCalls, 0);

    assert.equal(getHeadCommitSha(paths.companionDir), initialHead);
    assert.equal(readFileSync(paths.handbookPath, "utf8"), initialHandbook);
    assert.equal(readFileSync(paths.indexPath, "utf8"), initialIndex);
    assert.equal(readFileSync(paths.leafMapPath, "utf8"), initialLeafMap);

    // Takeover restores full write capability.
    installLease("owner");
    const recovered = await harness.callTool("handbook_update", {
      action: "append_item",
      section: "Exploration Trail",
      content: "allowed after takeover",
    });
    assert.notEqual(recovered.isError, true);
    assert.match(readFileSync(paths.handbookPath, "utf8"), /allowed after takeover/);
    assert.notEqual(getHeadCommitSha(paths.companionDir), initialHead);
    const recoveredGc = gcOrphanBranchMemoryDirs(sessionDir, { preview: false, sessionFile });
    assert.equal(recoveredGc.deleted.length, 1);
    assert.equal(existsSync(existingOrphan), false);
  });
});

describe("session lease guard binds SessionLeaseManager instance methods to their receiver", () => {
  class ClassSessionLeaseManager {
    private readonly states = new Map<
      string,
      { role: "owner" | "secondary" | "none"; ownerPid?: number; reason?: string }
    >();
    private activeKey: string | undefined;
    private readonly lostListeners = new Set<(state: unknown) => void>();

    constructor(sessionFile: string) {
      this.activeKey = sessionFile;
      this.states.set(sessionFile, { role: "none" });
    }

    setRole(role: "owner" | "secondary" | "none", ownerPid?: number): void {
      this.states.set(this.activeKey!, {
        role,
        ...(ownerPid !== undefined ? { ownerPid } : {}),
      });
    }

    emitLost(payload: unknown): void {
      for (const listener of this.lostListeners) listener(payload);
    }

    isSessionWritable(sessionFile?: string): boolean {
      const key = sessionFile ?? this.activeKey;
      if (!key) return true;
      const local = this.states.get(key);
      return local ? local.role !== "secondary" : true;
    }

    getLeaseState(sessionFile?: string): { role: "owner" | "secondary" | "none"; sessionFile?: string; ownerPid?: number } | undefined {
      const key = sessionFile ?? this.activeKey;
      if (!key) return undefined;
      const local = this.states.get(key);
      if (!local) return { role: "none", sessionFile: key };
      return {
        role: local.role,
        sessionFile: key,
        ...(local.ownerPid !== undefined ? { ownerPid: local.ownerPid } : {}),
      };
    }

    onLeaseLost(listener: (state: unknown) => void): () => void {
      this.lostListeners.add(listener);
      return () => {
        this.lostListeners.delete(listener);
      };
    }
  }

  it("keeps this bound for owner / none (writable) and secondary (read-only) states, including getLeaseState and onLeaseLost", () => {
    installLease(undefined);
    const sessionFile = "/tmp/class-lease.jsonl";
    const manager = new ClassSessionLeaseManager(sessionFile);
    Reflect.set(globalThis, SESSION_LEASE_REGISTRY_SYMBOL, manager);

    // Role: none -> writable.
    assert.equal(isSessionWritable(sessionFile), true);
    assert.equal(getSessionLeaseState(sessionFile)?.role, "none");

    // Role: owner -> writable.
    manager.setRole("owner");
    assert.equal(isSessionWritable(sessionFile), true);
    assert.equal(getSessionLeaseState(sessionFile)?.role, "owner");
    assert.match(readOnlySecondaryMessage(sessionFile), /owned by PID unknown/);

    // Role: secondary -> read-only, ownerPid surfaced.
    manager.setRole("secondary", 7777);
    assert.equal(isSessionWritable(sessionFile), false);
    assert.equal(getSessionLeaseState(sessionFile)?.role, "secondary");
    assert.equal(
      readOnlySecondaryMessage(sessionFile),
      `Error: Session is in Read-Only Secondary Mode (owned by PID 7777). Run /delegation takeover to claim write ownership.`,
    );

    // Destructured facade methods also keep the underlying manager receiver bound.
    const reg = getSessionLeaseRegistry()!;
    const { isSessionWritable: facadeWritable, getLeaseState: facadeState, onLeaseLost } = reg;
    assert.equal(facadeWritable(sessionFile), false);
    assert.equal(facadeState(sessionFile)?.ownerPid, 7777);
    assert.ok(typeof onLeaseLost === "function");
    let received: unknown;
    const unsubscribe = onLeaseLost!((state) => {
      received = state;
    });
    manager.emitLost({ lost: true });
    assert.deepEqual(received, { lost: true });
    unsubscribe();
    received = undefined;
    manager.emitLost({ lost: false });
    assert.equal(received, undefined);
  });

  it("remains fail-closed when underlying instance methods throw", () => {
    installLease(undefined);
    const manager = new ClassSessionLeaseManager("/tmp/class-throw.jsonl");
    manager.isSessionWritable = function (this: unknown): boolean {
      void (this as ClassSessionLeaseManager & { missingField: Map<string, unknown> }).missingField.get("x");
      return true;
    };
    manager.getLeaseState = function (this: unknown): undefined {
      void (this as unknown as { missingField: Map<string, unknown> }).missingField.get("x");
      return undefined;
    };
    Reflect.set(globalThis, SESSION_LEASE_REGISTRY_SYMBOL, manager);

    assert.equal(isSessionWritable("/tmp/class-throw.jsonl"), false);
    assert.equal(getSessionLeaseState("/tmp/class-throw.jsonl"), undefined);
  });
});
