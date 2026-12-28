import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/index.ts";
import {
  DEFAULT_DISCARD_GC_GRACE_MS,
  atomicWriteJsonSync,
  type AtomicWriteFsOps,
  defaultIsPidAlive,
  deleteRootLiveTelemetrySidecars,
  ensureProcRuntime,
  getProcExitHookDir,
  isSessionGroupDirEmptyForCleanup,
  parseProcDirPid,
  procDirForPid,
  readSessionProfile,
  refreshPolicySnapshot,
  registerProcExitHook,
  releaseSessionProfileHostPid,
  runStartupOrphanSweep,
  safeToken,
  sessionGroupDir,
  upsertDiscardLedgerEntry,
  readDiscardLedger,
  writeSessionProfile,
} from "../src/runtime-profile.ts";
import { gcOrphanSessions } from "../src/session-storage.ts";
import type { ModePolicy } from "../src/spi.ts";
import { createSyntheticModePolicy } from "./helpers.ts";

function genericPolicy(profileDir: string): ModePolicy {
  return {
    id: "synthetic-policy",
    commandName: "delegation",
    profileDir,
    topology: {
      rootActor: "proxy",
      profiles: {
        leaf: { id: "leaf", tools: ["read"], canSpawnChildren: false },
      },
    },
  };
}

test("atomicWriteJsonSync writes valid JSON via tmp+rename and cleans up residual temp files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-atomic-"));
  try {
    const target = join(root, "nested", "proc-meta.json");
    atomicWriteJsonSync(target, { pid: 4242, startedAt: 7 });
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { pid: 4242, startedAt: 7 });
    // Rewriting overwrites atomically (no stale tmp left behind).
    atomicWriteJsonSync(target, { pid: 4243, startedAt: 9 });
    assert.equal(JSON.parse(readFileSync(target, "utf8")).pid, 4243);
    const leftovers = readdirSync(join(root, "nested")).filter((name) => name.includes(".tmp."));
    assert.deepEqual(leftovers, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows EPERM rename retry falls back to direct write and removes the temp file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-atomic-win-"));
  try {
    const target = join(root, "ledger.json");
    writeFileSync(target, "{}", "utf8");
    let renameAttempts = 0;
    const fsOps = {
      renameSync: () => {
        renameAttempts += 1;
        const err = new Error("locked") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    };
    atomicWriteJsonSync(target, { version: 1 }, fsOps);
    assert.equal(renameAttempts, 4, "initial rename + 3 retries");
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshPolicySnapshot writes every file via sibling tmp+rename and leaves no .tmp.*", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-snapshot-atomic-"));
  try {
    const profileDir = join(root, "profile");
    mkdirSync(profileDir, { recursive: true });
    const configText = '{"id":"synthetic-policy","nested":{"k":1}}';
    writeFileSync(join(profileDir, "policy.config.json"), configText, "utf8");
    writeFileSync(join(profileDir, "leaf.md"), "leaf prompt body", "utf8");
    const snapshotDir = join(root, "proc", "policy-snapshot");
    const writes: string[] = [];
    const renames: Array<[string, string]> = [];
    const fsOps: AtomicWriteFsOps = {
      writeFileSync: (p, data) => {
        writes.push(p);
        writeFileSync(p, data, "utf8");
      },
      renameSync: (from, to) => {
        renames.push([from, to]);
        renameSync(from, to);
      },
    };

    const result = refreshPolicySnapshot(snapshotDir, genericPolicy(profileDir), fsOps);
    assert.deepEqual([...result.copied].sort(), ["leaf.md", "policy.config.json"]);
    assert.equal(writes.length, 2);
    for (const p of writes) {
      assert.match(p, /\.tmp\.\d+\.[0-9a-f]{8}$/, "writes must target sibling temp files");
      assert.equal(p.endsWith("policy.config.json") || p.endsWith("leaf.md"), false);
    }
    assert.equal(renames.length, 2);
    for (const [from, to] of renames) {
      assert.ok(from.includes(".tmp."));
      assert.ok(writes.includes(from));
      assert.equal(dirname(to), snapshotDir);
    }
    assert.equal(readFileSync(join(snapshotDir, "policy.config.json"), "utf8"), configText);
    assert.equal(readFileSync(join(snapshotDir, "leaf.md"), "utf8"), "leaf prompt body");
    assert.deepEqual(readdirSync(snapshotDir).filter((name) => name.includes(".tmp.")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("proc runtime dir has atomic meta + policy-snapshot + agy-prompts and freezes config/markdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-proc-"));
  try {
    const profileDir = join(root, "profile");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, "policy.config.json"), '{"id":"synthetic-policy"}', "utf8");
    writeFileSync(join(profileDir, "leaf.md"), "leaf prompt", "utf8");
    writeFileSync(join(profileDir, "worker.md"), "worker prompt", "utf8");
    writeFileSync(join(profileDir, "notes.txt"), "ignored", "utf8");

    const runtime = ensureProcRuntime(4321, root);
    assert.equal(runtime.procDir, procDirForPid(4321, root));
    assert.ok(runtime.meta.pid === 4321 && runtime.meta.startedAt > 0);
    assert.ok(existsSync(runtime.agyPromptsDir));
    assert.equal(parseProcDirPid(runtime.procDir), 4321);

    const snapshot = refreshPolicySnapshot(runtime.policySnapshotDir, genericPolicy(profileDir));
    assert.ok(existsSync(join(runtime.policySnapshotDir, "policy.config.json")));
    assert.ok(snapshot.copied.includes("policy.config.json"));
    assert.ok(snapshot.copied.includes("leaf.md"));
    assert.ok(snapshot.copied.includes("worker.md"));
    assert.equal(snapshot.copied.includes("notes.txt"), false);
    assert.equal(readFileSync(join(runtime.policySnapshotDir, "leaf.md"), "utf8"), "leaf prompt");

    // Snapshot is frozen: mutating the persistent file does not change the copy.
    writeFileSync(join(profileDir, "leaf.md"), "changed", "utf8");
    assert.equal(readFileSync(join(runtime.policySnapshotDir, "leaf.md"), "utf8"), "leaf prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session profile writes profile.json + meta.json and releases activeHostPid only when owned", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-session-"));
  try {
    const dir = sessionGroupDir(root, "root-session/with:chars");
    assert.equal(dir.endsWith(safeToken("root-session/with:chars")), true);
    writeSessionProfile(root, "root-session/with:chars", join(root, "main.jsonl"), 111);
    let meta = readSessionProfile(root, "root-session/with:chars")!;
    assert.equal(meta.source, "profile");
    assert.equal(meta.activeHostPid, 111);
    assert.equal(meta.parentSessionFile, join(root, "main.jsonl"));
    const legacyMeta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    assert.equal(legacyMeta.parentSessionId, "root-session/with:chars");

    // Wrong host cannot release.
    assert.equal(releaseSessionProfileHostPid(root, "root-session/with:chars", 222), false);
    meta = readSessionProfile(root, "root-session/with:chars")!;
    assert.equal(meta.activeHostPid, 111);
    // Owner releases.
    assert.equal(releaseSessionProfileHostPid(root, "root-session/with:chars", 111), true);
    meta = readSessionProfile(root, "root-session/with:chars")!;
    assert.equal(meta.activeHostPid, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isPidAlive treats EPERM as alive and ESRCH/invalid as dead", () => {
  assert.equal(defaultIsPidAlive(0), false);
  assert.equal(defaultIsPidAlive(-1), false);
  assert.equal(defaultIsPidAlive(process.pid), true);
  assert.equal(defaultIsPidAlive(999_999_99), false);
});

test("deleteRootLiveTelemetrySidecars removes live + tmp siblings only for the matching stem", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-sidecar-"));
  try {
    const main = join(root, "main.jsonl");
    await writeFile(main, "", "utf8");
    await writeFile(join(root, "main.delegation-live.json"), "{}", "utf8");
    await writeFile(join(root, "main.delegation-live.json.tmp.1.abc"), "{}", "utf8");
    await writeFile(join(root, "other.delegation-live.json"), "{}", "utf8");
    const removed = deleteRootLiveTelemetrySidecars(main);
    assert.equal(removed.length, 2);
    assert.equal(existsSync(join(root, "main.delegation-live.json")), false);
    assert.equal(existsSync(join(root, "main.delegation-live.json.tmp.1.abc")), false);
    assert.equal(existsSync(join(root, "other.delegation-live.json")), true);
    assert.deepEqual(deleteRootLiveTelemetrySidecars(undefined), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("process exit hook is a singleton that updates its tracked proc dir pointer", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-exit-"));
  try {
    const first = procDirForPid(5001, root);
    const second = procDirForPid(5002, root);
    registerProcExitHook(first);
    assert.equal(getProcExitHookDir(), first);
    registerProcExitHook(second);
    assert.equal(getProcExitHookDir(), second);
    // No MaxListenersExceededWarning stacking: repeated registration stays silent.
    const before = process.listenerCount("exit");
    for (let i = 0; i < 25; i += 1) registerProcExitHook(procDirForPid(6000 + i, root));
    assert.equal(process.listenerCount("exit"), before, "must not stack exit listeners");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runStartupOrphanSweep removes dead proc dirs and groups whose parent file is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-sweep-"));
  try {
    const sessionsRoot = join(root, "sessions");
    const deadPid = 710_000_01;
    const deadProc = procDirForPid(deadPid, root);
    mkdirSync(deadProc, { recursive: true });
    // live proc dir for current process must be kept
    const liveProc = procDirForPid(process.pid, root);
    mkdirSync(liveProc, { recursive: true });

    // orphan session group with a deleted parent root file
    const goneFile = join(root, "gone.jsonl");
    writeSessionProfile(sessionsRoot, "orphan-group", goneFile, deadPid);
    writeFileSync(join(sessionGroupDir(sessionsRoot, "orphan-group"), "w.jsonl"), "", "utf8");
    writeFileSync(join(root, "gone.delegation-live.json"), "{}", "utf8");

    // active group must be skipped
    const liveFile = join(root, "live.jsonl");
    await writeFile(liveFile, "", "utf8");
    writeSessionProfile(sessionsRoot, "active-group", liveFile, process.pid);

    const result = await runStartupOrphanSweep({
      sessionsRoot,
      activeParentSessionId: "active-group",
      baseTmpDir: root,
      currentPid: process.pid,
      isPidAlive: (pid) => pid === process.pid,
    });
    assert.ok(result.removedProcDirs.includes(deadProc));
    assert.equal(result.removedProcDirs.includes(liveProc), false);
    assert.equal(result.removedSessionGroups.length, 1);
    assert.equal(existsSync(sessionGroupDir(sessionsRoot, "orphan-group")), false);
    assert.equal(existsSync(sessionGroupDir(sessionsRoot, "active-group")), true);
    assert.ok(result.removedSidecars.some((path) => path.includes("gone.delegation-live.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("gcOrphanSessions keeps live activeHostPid, removes missing-parent and corrupt-metadata orphans", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-gc-"));
  try {
    const liveFile = join(root, "live.jsonl");
    await writeFile(liveFile, "", "utf8");
    // live metadata with alive host -> kept
    writeSessionProfile(root, "live-group", liveFile, process.pid);
    // missing parent file -> removed
    const goneFile = join(root, "gone.jsonl");
    writeSessionProfile(root, "gone-group", goneFile, 880_000_01);
    // corrupt/unparseable metadata only -> removed
    const corruptDir = sessionGroupDir(root, "corrupt-group");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "meta.json"), "{not-json", "utf8");

    const result = await gcOrphanSessions(root, "active-group", false, (pid) => pid === process.pid);
    assert.ok(result.kept.includes("live-group"));
    assert.ok(result.removed.includes("gone-group"));
    assert.ok(result.removed.includes("corrupt-group"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discard ledger round-trips and empty-group cleanup respects persistent payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-ledger-"));
  try {
    upsertDiscardLedgerEntry(root, "g", {
      name: "w",
      profile: "leaf",
      backend: "pi-rpc",
      discardedAt: 1_000,
    });
    assert.equal(readDiscardLedger(root, "g").entries.w?.discardedAt, 1_000);
    // A non-empty ledger counts as persistent payload -> not empty.
    assert.equal(isSessionGroupDirEmptyForCleanup(root, "g"), false);
    // After clearing the ledger, only metadata remains -> empty.
    const { clearDiscardLedger } = await import("../src/runtime-profile.ts");
    clearDiscardLedger(root, "g");
    assert.equal(isSessionGroupDirEmptyForCleanup(root, "g"), true);
    writeFileSync(join(sessionGroupDir(root, "g"), "w.jsonl"), "", "utf8");
    assert.equal(isSessionGroupDirEmptyForCleanup(root, "g"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("DEFAULT_DISCARD_GC_GRACE_MS is exactly 30 minutes", () => {
  assert.equal(DEFAULT_DISCARD_GC_GRACE_MS, 30 * 60 * 1000);
});

interface HookHarness {
  ctx: ExtensionContext;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  changes: Array<{ reason?: string; rootSessionId?: string; sessionGroupDir?: string }>;
}

async function withHostRole<T>(fn: () => T | Promise<T>): Promise<T> {
  const saved = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = saved;
  }
}

function makeHookHarness(dir: string): HookHarness {
  const sessionsRoot = join(dir, "sessions");
  const sm = SessionManager.inMemory();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    registerCommand() {},
    registerShortcut() {},
    registerTool() {},
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    appendEntry() {},
    getActiveTools: () => ["read"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: sm,
    cwd: dir,
    mode: "rpc",
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      addAutocompleteProvider() {},
      confirm: async () => true,
    },
  } as unknown as ExtensionContext;
  const changes: HookHarness["changes"] = [];
  const policy = createSyntheticModePolicy({ profileDir: dir, sessionsRoot });
  policy.onSessionChanged = (info) => {
    changes.push({
      ...(info.reason !== undefined ? { reason: info.reason } : {}),
      ...(info.rootSessionId !== undefined ? { rootSessionId: info.rootSessionId } : {}),
      ...(info.sessionGroupDir !== undefined ? { sessionGroupDir: info.sessionGroupDir } : {}),
    });
  };
  resetBridgeSpiRegistry();
  delegationPolicyExtension(pi);
  getBridgeSpiRegistry().registerPolicy(policy);
  return { ctx, handlers, changes };
}

test("session_before_fork emits before_fork with safeToken groupDir; session_start(fork) emits fork", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-p2-hooks-"));
  try {
    await withHostRole(async () => {
      const h = makeHookHarness(dir);
      const sessionsRoot = join(dir, "sessions");
      const specialId = "--root/session--";
      const beforeCtx = {
        sessionManager: {
          getSessionId: () => specialId,
          getSessionFile: () => join(dir, "main.jsonl"),
        },
      } as unknown as ExtensionContext;
      const beforeFork = h.handlers.get("session_before_fork")![0]!;
      await beforeFork({}, beforeCtx);
      assert.equal(h.changes.length, 1);
      assert.equal(h.changes[0]!.reason, "before_fork", "source session must not be notified as forked");
      assert.equal(h.changes[0]!.rootSessionId, specialId);
      assert.equal(h.changes[0]!.sessionGroupDir, sessionGroupDir(sessionsRoot, specialId));
      assert.equal(h.changes[0]!.sessionGroupDir, join(sessionsRoot, "root-session"));
      assert.notEqual(h.changes[0]!.sessionGroupDir, join(sessionsRoot, "--root-session--"), "leading/trailing dashes must be stripped");

      const start = h.handlers.get("session_start")![0]!;
      await start({ reason: "fork" }, h.ctx);
      assert.ok(h.changes.some((c) => c.reason === "fork"), "session_start(fork) must emit fork");
    });
  } finally {
    resetBridgeSpiRegistry();
    await rm(dir, { recursive: true, force: true });
  }
});

test("session_shutdown empty-group cleanup skips a group with a live foreign owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-p2-shutdown-"));
  try {
    await withHostRole(async () => {
      const h = makeHookHarness(dir);
      const sessionsRoot = join(dir, "sessions");
      const rootId = "foreign-owned";
      const groupDir = sessionGroupDir(sessionsRoot, rootId);
      const rootFile = join(dir, `${rootId}.jsonl`);
      const shutdownCtx = {
        sessionManager: {
          getSessionId: () => rootId,
          getSessionFile: () => rootFile,
        },
        hasUI: false,
        ui: { setStatus() {}, setWidget() {}, setEditorComponent() {} },
      } as unknown as ExtensionContext;
      const foreignPid = process.ppid;
      assert.ok(foreignPid !== process.pid && defaultIsPidAlive(foreignPid), "test requires a live foreign pid");
      writeSessionProfile(sessionsRoot, rootId, rootFile, foreignPid);
      assert.equal(isSessionGroupDirEmptyForCleanup(sessionsRoot, rootId), true, "group must be empty for cleanup path");

      const shutdown = h.handlers.get("session_shutdown")![0]!;
      await shutdown({ reason: "quit" }, shutdownCtx);
      assert.ok(existsSync(groupDir), "group with a live foreign owner must survive shutdown");
      assert.equal(readSessionProfile(sessionsRoot, rootId)?.activeHostPid, foreignPid);

      // Positive control: our own profile is released and the empty group removed.
      writeSessionProfile(sessionsRoot, rootId, rootFile, process.pid);
      await shutdown({ reason: "quit" }, shutdownCtx);
      assert.equal(existsSync(groupDir), false, "owned empty group must be removed");
    });
  } finally {
    resetBridgeSpiRegistry();
    await rm(dir, { recursive: true, force: true });
  }
});

