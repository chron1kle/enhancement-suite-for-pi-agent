import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SESSION_LEASE_HEARTBEAT_MS,
  DEFAULT_SESSION_LEASE_STALE_LOCK_MS,
  getSessionLeaseRegistry,
  readSessionLease,
  resetSessionLeaseRegistry,
  SESSION_LEASE_SYMBOL,
  SessionLeaseManager,
  sessionLeasePaths,
  type SessionLeaseData,
  type SessionLeaseSnapshot,
} from "../src/session-lease.ts";
import { refreshPolicySnapshot, runStartupOrphanSweep } from "../src/runtime-profile.ts";
import { gcOrphanSessionFiles, gcOrphanSessions } from "../src/session-storage.ts";
import { findDefaultPruneCliPath } from "../src/worker-manager.ts";
import { PassThroughModelStrategy } from "../src/model-priority.ts";
import { asHostThinkingLevelApi, asSessionManagerLike, asTuiLayoutInternals } from "../src/host-compat.ts";
import { createSyntheticModePolicy } from "./helpers.ts";

function removeTempDirWithRetry(dir: string): void {
  const sleepSync = (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
      sleepSync(150);
    }
  }
}

describe("single-owner session lease", () => {
  let root: string;
  let sessionFile: string;

  beforeEach(() => {
    resetSessionLeaseRegistry();
    root = mkdtempSync(join(tmpdir(), "pi-session-lease-"));
    sessionFile = join(root, "main-session.jsonl");
    writeFileSync(sessionFile, "", "utf8");
  });

  afterEach(() => {
    resetSessionLeaseRegistry();
    removeTempDirWithRetry(root);
  });

  it("registers the shared globalThis symbol and writes the versioned lease under exclusive lock", () => {
    const registry = getSessionLeaseRegistry();
    assert.equal((globalThis as Record<symbol, unknown>)[SESSION_LEASE_SYMBOL], registry);
    assert.equal(DEFAULT_SESSION_LEASE_HEARTBEAT_MS, 5_000);
    assert.equal(DEFAULT_SESSION_LEASE_STALE_LOCK_MS, 15_000);

    const snapshot = registry.acquireLease(sessionFile, { pid: 101, hostname: "host-a" });
    assert.equal(snapshot.role, "owner");
    assert.equal(snapshot.ownerPid, 101);
    assert.equal(snapshot.hostname, "host-a");
    assert.ok(snapshot.ownerNonce && snapshot.ownerNonce.length > 0);

    const paths = sessionLeasePaths(sessionFile);
    assert.equal(paths.leasePath, join(root, "main-session.pi-owner.json"));
    assert.equal(paths.lockPath, join(root, "main-session.pi-owner.lock"));
    assert.equal(existsSync(paths.lockPath), false, "exclusive lock is released after write");

    const disk = readSessionLease(paths.leasePath) as SessionLeaseData;
    assert.equal(disk.version, 1);
    assert.equal(disk.sessionFile, paths.sessionFile);
    assert.equal(disk.pid, 101);
    assert.equal(disk.ownerNonce, snapshot.ownerNonce);
    assert.equal(disk.hostname, "host-a");
    assert.equal(typeof disk.acquiredAt, "number");
    assert.equal(typeof disk.heartbeatAt, "number");
    assert.equal(registry.isSessionWritable(sessionFile), true);
    assert.equal(registry.getLeaseState(sessionFile)?.role, "owner");
  });

  it("no persistent session file is always writable", () => {
    const registry = getSessionLeaseRegistry();
    const snapshot = registry.acquireLease("");
    assert.equal(snapshot.role, "none");
    assert.equal(registry.isSessionWritable(), true);
    assert.equal(registry.isSessionWritable(sessionFile), true);
  });

  it("same-PID /reload exemption adopts the existing nonce without lease loss", () => {
    const first = new SessionLeaseManager({ pid: 202, hostname: "host-a" });
    const original = first.acquireLease(sessionFile);
    const lost: SessionLeaseSnapshot[] = [];
    first.onLeaseLost((s) => lost.push(s));

    const afterReload = new SessionLeaseManager({ pid: 202, hostname: "host-a" });
    const adopted = afterReload.acquireLease(sessionFile);
    assert.equal(adopted.role, "owner");
    assert.equal(adopted.ownerNonce, original.ownerNonce);
    assert.equal(afterReload.isSessionWritable(sessionFile), true);

    // First instance's heartbeat/pre-write self-check must also accept same-PID disk nonce.
    assert.equal(first.isSessionWritable(sessionFile), true);
    assert.equal(lost.length, 0);
    first.dispose();
    afterReload.dispose();
  });

  it("live foreign PID enters read-only secondary mode without touching the lease file", () => {
    const isPidAlive = (pid: number) => pid === 301 || pid === 302;
    const owner = new SessionLeaseManager({ pid: 301, hostname: "host-a", isPidAlive });
    const owned = owner.acquireLease(sessionFile);
    const nonceBefore = readSessionLease(sessionLeasePaths(sessionFile).leasePath)?.ownerNonce;

    const secondary = new SessionLeaseManager({ pid: 302, hostname: "host-b", isPidAlive });
    const snapshot = secondary.acquireLease(sessionFile);
    assert.equal(snapshot.role, "secondary");
    assert.equal(snapshot.ownerPid, 301);
    assert.equal(snapshot.ownerNonce, owned.ownerNonce);
    assert.equal(secondary.isSessionWritable(sessionFile), false);
    assert.equal(secondary.getLeaseState(sessionFile)?.role, "secondary");
    assert.equal(readSessionLease(sessionLeasePaths(sessionFile).leasePath)?.ownerNonce, nonceBefore);
    owner.dispose();
    secondary.dispose();
  });

  it("dead PID lease is auto-taken over with a rotated nonce", () => {
    const alive = new Set([401]);
    const isPidAlive = (pid: number) => alive.has(pid);
    const stale = new SessionLeaseManager({ pid: 401, isPidAlive });
    const original = stale.acquireLease(sessionFile);

    alive.delete(401);
    const successor = new SessionLeaseManager({ pid: 402, isPidAlive });
    const next = successor.acquireLease(sessionFile);
    assert.equal(next.role, "owner");
    assert.equal(next.ownerPid, 402);
    assert.notEqual(next.ownerNonce, original.ownerNonce);
    assert.equal(successor.isSessionWritable(sessionFile), true);
    stale.dispose();
    successor.dispose();
  });

  it("takeoverLease rotates nonce; old owner degrades on pre-write self-check and cannot delete the new lease", () => {
    const alive = new Set([501, 502]);
    const isPidAlive = (pid: number) => alive.has(pid);
    const oldOwner = new SessionLeaseManager({ pid: 501, isPidAlive });
    const newOwner = new SessionLeaseManager({ pid: 502, isPidAlive });
    const original = oldOwner.acquireLease(sessionFile);
    const lost: SessionLeaseSnapshot[] = [];
    oldOwner.onLeaseLost((s) => lost.push(s));

    const taken = newOwner.takeoverLease(sessionFile);
    assert.equal(taken.role, "owner");
    assert.equal(taken.ownerPid, 502);
    assert.notEqual(taken.ownerNonce, original.ownerNonce);

    // Pre-write self-check detects the rotation and degrades smoothly.
    assert.equal(oldOwner.isSessionWritable(sessionFile), false);
    assert.equal(lost.length, 1);
    assert.equal(lost[0]!.role, "secondary");
    assert.equal(lost[0]!.reason, "lease_lost");
    assert.equal(lost[0]!.ownerNonce, taken.ownerNonce);

    // Symmetric release: old owner's releaseLease must not delete the new owner's file.
    oldOwner.releaseLease(sessionFile);
    assert.equal(readSessionLease(sessionLeasePaths(sessionFile).leasePath)?.ownerNonce, taken.ownerNonce);
    newOwner.releaseLease(sessionFile);
    assert.equal(existsSync(sessionLeasePaths(sessionFile).leasePath), false);
    oldOwner.dispose();
    newOwner.dispose();
  });

  it("heartbeat refreshes heartbeatAt and detects nonce rotation even without a pre-write check", async () => {
    let clock = 1_000_000;
    const isPidAlive = (pid: number) => pid === 601 || pid === 602;
    const owner = new SessionLeaseManager({
      pid: 601,
      now: () => clock,
      heartbeatMs: 25,
      isPidAlive,
    });
    const challenger = new SessionLeaseManager({ pid: 602, now: () => clock, isPidAlive });
    const initial = owner.acquireLease(sessionFile);
    const lost: SessionLeaseSnapshot[] = [];
    owner.onLeaseLost((s) => lost.push(s));

    clock += 30;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      readSessionLease(sessionLeasePaths(sessionFile).leasePath)?.heartbeatAt,
      clock,
    );

    challenger.takeoverLease(sessionFile);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(lost.length, 1);
    assert.equal(owner.getLeaseState(sessionFile)?.role, "secondary");
    assert.equal(owner.isSessionWritable(sessionFile), false);
    owner.dispose();
    challenger.dispose();
  });

  it("breaks stale exclusive locks (aged >15s or dead PID) and preserves young locks", () => {
    const paths = sessionLeasePaths(sessionFile);
    let clock = 2_000_000;
    const isPidAlive = (pid: number) => pid === 701;
    const registry = new SessionLeaseManager({ pid: 701, now: () => clock, isPidAlive });

    // Young 0-byte lock must not be broken; acquisition falls closed to secondary.
    writeFileSync(paths.lockPath, "", "utf8");
    const contended = registry.acquireLease(sessionFile, { lockTimeoutMs: 20 });
    assert.equal(contended.role, "secondary");
    assert.equal(existsSync(paths.lockPath), true);

    // Dead PID lock is broken automatically.
    writeFileSync(paths.lockPath, JSON.stringify({ pid: 999_999, createdAt: clock }), "utf8");
    const afterDeadLock = registry.acquireLease(sessionFile);
    assert.equal(afterDeadLock.role, "owner");
    assert.equal(existsSync(paths.lockPath), false);

    // Aged (>15s) lock is broken automatically.
    writeFileSync(paths.lockPath, JSON.stringify({ pid: 701, createdAt: clock }), "utf8");
    clock += DEFAULT_SESSION_LEASE_STALE_LOCK_MS + 1_000;
    const aged = new Date(Date.now() - DEFAULT_SESSION_LEASE_STALE_LOCK_MS - 1_000);
    utimesSync(paths.lockPath, aged, aged);
    const afterAgedLock = registry.takeoverLease(sessionFile);
    assert.equal(afterAgedLock.role, "owner");
    assert.equal(existsSync(paths.lockPath), false);
    registry.dispose();
  });
});

describe("SPI extensions", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-lease-spi-"));
  });

  afterEach(() => {
    removeTempDirWithRetry(root);
  });

  it("extraSnapshotDirs mirrors *.md/*.json with traversal protection and skips dot/node_modules", () => {
    const snapshotDir = join(root, "proc-1", "policy-snapshot");
    const profileDir = join(root, "profile");
    const extraDir = join(root, "external");
    mkdirSync(join(extraDir, "nested"), { recursive: true });
    mkdirSync(join(extraDir, "node_modules"), { recursive: true });
    mkdirSync(join(extraDir, ".hidden"), { recursive: true });
    writeFileSync(join(extraDir, "role.md"), "ROLE", "utf8");
    writeFileSync(join(extraDir, "config.json"), "{}", "utf8");
    writeFileSync(join(extraDir, "ignore.txt"), "NO", "utf8");
    writeFileSync(join(extraDir, "nested", "deep.md"), "DEEP", "utf8");
    writeFileSync(join(extraDir, "node_modules", "secret.md"), "NO", "utf8");
    writeFileSync(join(extraDir, ".hidden", "secret.json"), "NO", "utf8");

    const policy = createSyntheticModePolicy({
      profileDir,
      extraSnapshotDirs: [
        { sourceDir: extraDir, targetSubdir: "external" },
        { sourceDir: extraDir, targetSubdir: "../escape" },
      ],
    });
    const result = refreshPolicySnapshot(snapshotDir, policy);
    assert.ok(result.copied.includes("external/role.md"));
    assert.ok(result.copied.includes("external/config.json"));
    assert.ok(result.copied.includes("external/nested/deep.md"));
    assert.equal(existsSync(join(snapshotDir, "external", "ignore.txt")), false);
    assert.equal(existsSync(join(snapshotDir, "external", "node_modules")), false);
    assert.equal(existsSync(join(snapshotDir, "external", ".hidden")), false);
    assert.equal(existsSync(join(root, "proc-1", "escape")), false);
  });

  it("legacySessionsDirs protects historical session directories and files from GC", async () => {
    const sessionsRoot = join(root, "sessions");
    const legacyRoot = join(sessionsRoot, "legacy-root");
    const activeGroup = join(sessionsRoot, "active-session");
    const legacyGroup = join(legacyRoot, "old-session");
    const orphanGroup = join(sessionsRoot, "orphan-session");
    mkdirSync(activeGroup, { recursive: true });
    mkdirSync(legacyGroup, { recursive: true });
    mkdirSync(orphanGroup, { recursive: true });
    writeFileSync(join(activeGroup, "orphan.jsonl"), "", "utf8");
    writeFileSync(join(legacyGroup, "historical.jsonl"), "", "utf8");

    const sweep = await runStartupOrphanSweep({
      sessionsRoot,
      activeParentSessionId: "active-session",
      legacySessionsDirs: [legacyRoot],
    });
    assert.equal(sweep.removedSessionGroups.includes(join(legacyRoot, "old-session")), false);

    const groupResult = await gcOrphanSessions(sessionsRoot, "active-session", false, undefined, [legacyRoot]);
    assert.equal(groupResult.removed.includes("orphan-session"), true);
    assert.equal(groupResult.removed.includes("legacy-root"), false, "declared legacy root must be kept");

    // Files inside a legacy dir declared under the active group are also protected.
    const legacyInside = join(activeGroup, "legacy-history");
    mkdirSync(legacyInside, { recursive: true });
    writeFileSync(join(legacyInside, "recoverable.jsonl"), "", "utf8");
    const removedFiles = await gcOrphanSessionFiles(
      sessionsRoot,
      "active-session",
      new Set(),
      false,
      undefined,
      [legacyInside],
    );
    assert.equal(removedFiles.includes(join(legacyInside, "recoverable.jsonl")), false);
  });

  it("selectDefaultModel keeps the 4th concurrency context optional", () => {
    const strategy = new PassThroughModelStrategy();
    assert.deepEqual(strategy.selectDefaultModel(), {});
    assert.deepEqual(
      strategy.selectDefaultModel([], "proxy", "pi-rpc", {
        activeCountsByModel: { "synth/alpha-pro": 2 },
        activeTotalByProfile: { proxy: 2 },
      }),
      {},
    );
  });

  it("findDefaultPruneCliPath resolves the sibling enhanced-tree prune-cli.js", () => {
    const cli = findDefaultPruneCliPath();
    // Monorepo layout: packages/enhanced-tree/(dist|dist-dev|src)/prune-cli.*
    // Standalone extension layout: pi-enhanced-tree-extension/src/prune-cli.ts
    assert.match(cli, /(?:enhanced-tree|pi-enhanced-tree-extension)[\\/](dist|dist-dev|src)[\\/]prune-cli\.(js|ts)$/);
    assert.equal(existsSync(cli), true);
  });

  it("host-compat type guards safely probe optional host capabilities", () => {
    assert.equal(asHostThinkingLevelApi({ getThinkingLevel: () => "high" })?.getThinkingLevel?.(), "high");
    assert.equal(asHostThinkingLevelApi(null), undefined);
    assert.equal(asSessionManagerLike({ getSessionId: () => "s1" })?.getSessionId?.(), "s1");
    assert.equal(asSessionManagerLike(42), undefined);
    assert.deepEqual(asTuiLayoutInternals({ children: [] })?.children, []);
    assert.equal(asTuiLayoutInternals({ children: "bad" }), undefined);
  });
});
