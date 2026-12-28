import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWriteJsonSync, defaultIsPidAlive } from "./runtime-profile.ts";
import { normalizeSessionPathKey } from "./session-storage.ts";
import { sessionStorageIsLegacyDir } from "./runtime-profile.ts";

/**
 * Shared cross-package session lease contract.
 * Global slot: `globalThis[Symbol.for("pi.agentSuite.sessionLease.v1")]`.
 * branch-memory / delegation-mode / intersession-bridge all read the same registry.
 */
export const SESSION_LEASE_SYMBOL = Symbol.for("pi.agentSuite.sessionLease.v1");

/** Persistent on-disk lease record: `<dir>/<stem>.pi-owner.json`. */
export interface SessionLeaseData {
  version: 1;
  sessionFile: string;
  pid: number;
  ownerNonce: string;
  hostname: string;
  acquiredAt: number;
  heartbeatAt: number;
}

/** Structural lease state snapshot returned by every registry operation. */
export interface SessionLeaseSnapshot {
  role: "owner" | "secondary" | "none";
  sessionFile?: string;
  ownerPid?: number;
  ownerNonce?: string;
  hostname?: string;
  reason?: string;
  acquiredAt?: number;
  heartbeatAt?: number;
}

export interface SessionLeaseOptions {
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  hostname?: string;
  pid?: number;
  /** Override exclusive lock contention budget (ms) for deterministic tests. */
  lockTimeoutMs?: number;
}

export interface SessionLeaseRegistry {
  acquireLease(sessionFile: string, opts?: SessionLeaseOptions): SessionLeaseSnapshot;
  getLeaseState(sessionFile?: string): SessionLeaseSnapshot | undefined;
  isSessionWritable(sessionFile?: string): boolean;
  takeoverLease(sessionFile: string, opts?: SessionLeaseOptions): SessionLeaseSnapshot;
  releaseLease(sessionFile?: string): void;
  onLeaseLost(listener: (state: SessionLeaseSnapshot) => void): () => void;
}

export interface SessionLeaseRegistryOptions extends SessionLeaseOptions {
  heartbeatMs?: number;
  staleLockMs?: number;
  lockTimeoutMs?: number;
}

interface LockContent {
  pid: number;
  createdAt: number;
  token?: string;
}

interface LocalLeaseState {
  /** The nonce this process last wrote (used for symmetric release). */
  data: SessionLeaseData;
  role: "owner" | "secondary";
  reason?: string;
  timer?: ReturnType<typeof setInterval>;
  /** Wall-clock timestamp when owner nonce was last confirmed against disk. */
  lastVerifiedAt?: number;
}

export const DEFAULT_SESSION_LEASE_HEARTBEAT_MS = 5_000;
export const DEFAULT_SESSION_LEASE_STALE_LOCK_MS = 15_000;
export const DEFAULT_SESSION_LEASE_LOCK_TIMEOUT_MS = 2_000;
export const DEFAULT_LEASE_STATE_CACHE_TTL_MS = 500;
const LEASE_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncNonBusy(ms: number): void {
  const duration = Math.max(1, Math.floor(ms));
  try {
    Atomics.wait(LEASE_SLEEP_BUF, 0, 0, duration);
  } catch {
    const until = Date.now() + duration;
    while (Date.now() < until) {
      // Bounded fallback wait.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve the canonical lease/lock paths for a persistent session file. */
export function sessionLeasePaths(sessionFile: string): {
  sessionFile: string;
  leasePath: string;
  lockPath: string;
  key: string;
} {
  const resolved = resolve(sessionFile);
  const dir = dirname(resolved);
  let stem = basename(resolved);
  if (stem.toLowerCase().endsWith(".jsonl")) stem = stem.slice(0, -".jsonl".length);
  return {
    sessionFile: resolved,
    leasePath: join(dir, `${stem}.pi-owner.json`),
    lockPath: join(dir, `${stem}.pi-owner.lock`),
    key: normalizeSessionPathKey(resolved),
  };
}

/** Parse and validate an on-disk <stem>.pi-owner.json record. */
export function readSessionLease(leasePath: string): SessionLeaseData | undefined {
  return readSessionLeaseDetailed(leasePath).data;
}

function readSessionLeaseDetailed(leasePath: string): {
  data?: SessionLeaseData;
  transient?: boolean;
  missing?: boolean;
} {
  let backoffMs = 5;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const raw = readFileSync(leasePath, "utf8");
      if (!raw.trim()) {
        if (attempt < 3) {
          sleepSyncNonBusy(backoffMs);
          backoffMs = Math.min(25, backoffMs * 2);
          continue;
        }
        return { transient: true };
      }
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return { data: undefined };
      if (parsed.version !== 1) return { data: undefined };
      if (typeof parsed.sessionFile !== "string" || !parsed.sessionFile.trim()) return { data: undefined };
      if (!Number.isInteger(parsed.pid) || (parsed.pid as number) <= 0) return { data: undefined };
      if (typeof parsed.ownerNonce !== "string" || !parsed.ownerNonce.trim()) return { data: undefined };
      if (typeof parsed.hostname !== "string") return { data: undefined };
      if (typeof parsed.acquiredAt !== "number" || !Number.isFinite(parsed.acquiredAt)) return { data: undefined };
      if (typeof parsed.heartbeatAt !== "number" || !Number.isFinite(parsed.heartbeatAt)) return { data: undefined };
      return { data: parsed as unknown as SessionLeaseData };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const isPartialJson = error instanceof SyntaxError;
      if (code === "ENOENT") {
        if (attempt < 2) {
          sleepSyncNonBusy(backoffMs);
          backoffMs = Math.min(25, backoffMs * 2);
          continue;
        }
        return { missing: true };
      }
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES" || isPartialJson) {
        if (attempt < 3) {
          sleepSyncNonBusy(backoffMs);
          backoffMs = Math.min(25, backoffMs * 2);
          continue;
        }
        return { transient: true };
      }
      return { data: undefined };
    }
  }
  return { transient: true };
}

function snapshotFromData(data: SessionLeaseData, role: "owner" | "secondary", reason?: string): SessionLeaseSnapshot {
  return {
    role,
    sessionFile: data.sessionFile,
    ownerPid: data.pid,
    ownerNonce: data.ownerNonce,
    hostname: data.hostname,
    ...(reason ? { reason } : {}),
    acquiredAt: data.acquiredAt,
    heartbeatAt: data.heartbeatAt,
  };
}

function isSessionLeaseRegistry(value: unknown): value is SessionLeaseRegistry {
  if (!isRecord(value)) return false;
  return (
    typeof value.acquireLease === "function" &&
    typeof value.getLeaseState === "function" &&
    typeof value.isSessionWritable === "function" &&
    typeof value.takeoverLease === "function" &&
    typeof value.releaseLease === "function" &&
    typeof value.onLeaseLost === "function"
  );
}

function readLockContent(lockPath: string): LockContent | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!isRecord(parsed)) return undefined;
    if (!Number.isInteger(parsed.pid) || typeof parsed.createdAt !== "number") return undefined;
    return {
      pid: parsed.pid as number,
      createdAt: parsed.createdAt,
      ...(typeof parsed.token === "string" && parsed.token ? { token: parsed.token } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Default singleton registry used by the bridge host.
 * All disk mutations are serialized by `<stem>.pi-owner.lock` using `openSync(..., "wx")`.
 * A stale lock (> 15s by mtime or owned by a dead PID) is broken automatically.
 */
export class SessionLeaseManager implements SessionLeaseRegistry {
  private readonly states = new Map<string, LocalLeaseState>();
  private activeKey: string | undefined;
  private readonly lostListeners = new Set<(state: SessionLeaseSnapshot) => void>();
  private readonly heartbeatMs: number;
  private readonly staleLockMs: number;
  private readonly lockTimeoutMs: number;
  private readonly leaseStateCacheTtlMs: number;

  constructor(private readonly defaults: SessionLeaseRegistryOptions = {}) {
    this.heartbeatMs =
      typeof defaults.heartbeatMs === "number" && defaults.heartbeatMs > 0
        ? defaults.heartbeatMs
        : DEFAULT_SESSION_LEASE_HEARTBEAT_MS;
    this.staleLockMs =
      typeof defaults.staleLockMs === "number" && defaults.staleLockMs >= 0
        ? defaults.staleLockMs
        : DEFAULT_SESSION_LEASE_STALE_LOCK_MS;
    this.lockTimeoutMs =
      typeof defaults.lockTimeoutMs === "number" && defaults.lockTimeoutMs >= 0
        ? defaults.lockTimeoutMs
        : DEFAULT_SESSION_LEASE_LOCK_TIMEOUT_MS;
    this.leaseStateCacheTtlMs = DEFAULT_LEASE_STATE_CACHE_TTL_MS;
  }

  private pid(opts?: SessionLeaseOptions): number {
    return opts?.pid ?? this.defaults.pid ?? process.pid;
  }

  private now(opts?: SessionLeaseOptions): number {
    return (opts?.now ?? this.defaults.now ?? Date.now)();
  }

  private hostname(opts?: SessionLeaseOptions): string {
    return opts?.hostname ?? this.defaults.hostname ?? "local";
  }

  private isPidAlive(opts?: SessionLeaseOptions): (pid: number) => boolean {
    return opts?.isPidAlive ?? this.defaults.isPidAlive ?? defaultIsPidAlive;
  }

  private isLockStale(lockPath: string, opts?: SessionLeaseOptions): boolean {
    try {
      const stat = statSync(lockPath);
      const mtimeAge = Date.now() - stat.mtimeMs;
      if (mtimeAge > this.staleLockMs) return true;
      const content = readLockContent(lockPath);
      if (content) {
        // Injected clocks may freeze time, so also compare the lock's recorded
        // creation timestamp against the injected clock.
        if (this.now(opts) - content.createdAt > this.staleLockMs) return true;
        if (Number.isInteger(content.pid) && content.pid > 0) {
          return !this.isPidAlive(opts)(content.pid);
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Run `fn` while holding the exclusive `<stem>.pi-owner.lock`. */
  private withExclusiveLock<T>(
    paths: ReturnType<typeof sessionLeasePaths>,
    opts: SessionLeaseOptions | undefined,
    fn: () => T,
  ): T {
    const startedAt = Date.now();
    const lockBudgetMs = opts?.lockTimeoutMs ?? this.lockTimeoutMs;
    let backoffMs = 5;
    for (;;) {
      try {
        const lockToken = randomUUID();
        const fd = openSync(paths.lockPath, "wx");
        try {
          const content: LockContent = {
            pid: this.pid(opts),
            createdAt: this.now(opts),
            token: lockToken,
          };
          writeFileSync(fd, `${JSON.stringify(content)}\n`, "utf8");
        } finally {
          closeSync(fd);
        }
        try {
          return fn();
        } finally {
          try {
            const currentLock = readLockContent(paths.lockPath);
            if (currentLock?.token === lockToken) {
              unlinkSync(paths.lockPath);
            }
          } catch {
            // Best-effort lock release; staleness breaker handles leftovers.
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") throw error;
        if (this.isLockStale(paths.lockPath, opts)) {
          try {
            unlinkSync(paths.lockPath);
          } catch {
            // Another contender may have removed it first.
          }
          continue;
        }
        const remaining = lockBudgetMs - (Date.now() - startedAt);
        if (remaining <= 0) {
          throw Object.assign(new Error(`Session lease lock busy: ${paths.lockPath}`), {
            code: "ELOCKBUSY",
          });
        }
        sleepSyncNonBusy(Math.min(backoffMs, remaining));
        backoffMs = Math.min(40, backoffMs * 2);
      }
    }
  }

  private stopTimer(key: string): void {
    const state = this.states.get(key);
    if (state?.timer) {
      clearInterval(state.timer);
      state.timer = undefined;
    }
  }

  private startHeartbeat(key: string, sessionFile: string): void {
    this.stopTimer(key);
    const timer = setInterval(() => {
      const state = this.states.get(key);
      if (!state || state.role !== "owner") {
        this.stopTimer(key);
        return;
      }
      this.checkLease(sessionFile);
      const current = this.states.get(key);
      if (!current || current.role !== "owner") {
        this.stopTimer(key);
        return;
      }
      try {
        this.withExclusiveLock(sessionLeasePaths(sessionFile), undefined, () => {
          const latest = this.states.get(key);
          if (!latest || latest.role !== "owner") return;
          const paths = sessionLeasePaths(sessionFile);
          const detail = readSessionLeaseDetailed(paths.leasePath);
          if (detail.transient) return;
          const disk = detail.data;
          if (!disk || disk.ownerNonce !== latest.data.ownerNonce) {
            this.markLost(key, paths, disk);
            return;
          }
          const refreshed: SessionLeaseData = {
            ...disk,
            heartbeatAt: this.now(),
          };
          atomicWriteJsonSync(paths.leasePath, refreshed);
          latest.data = refreshed;
          latest.lastVerifiedAt = Date.now();
        });
      } catch {
        // Transient lock/IO failure: next heartbeat or pre-write self-check retries.
      }
    }, this.heartbeatMs);
    timer.unref?.();
    const state = this.states.get(key);
    if (state) state.timer = timer;
  }

  private notifyLost(snapshot: SessionLeaseSnapshot): void {
    for (const listener of [...this.lostListeners]) {
      try {
        listener(snapshot);
      } catch {
        // A listener failure must never break lease degradation.
      }
    }
  }

  private markLost(
    key: string,
    paths: ReturnType<typeof sessionLeasePaths>,
    disk: SessionLeaseData | undefined,
  ): SessionLeaseSnapshot {
    this.stopTimer(key);
    const previous = this.states.get(key);
    const reason = "lease_lost";
    const snapshot: SessionLeaseSnapshot = disk
      ? snapshotFromData(disk, "secondary", reason)
      : {
          role: "secondary",
          sessionFile: paths.sessionFile,
          ...(previous ? { ownerNonce: previous.data.ownerNonce } : {}),
          reason,
        };
    this.states.set(key, {
      data: previous?.data ?? {
        version: 1,
        sessionFile: paths.sessionFile,
        pid: this.pid(),
        ownerNonce: "",
        hostname: this.hostname(),
        acquiredAt: this.now(),
        heartbeatAt: this.now(),
      },
      role: "secondary",
      reason,
    });
    this.activeKey = key;
    this.notifyLost(snapshot);
    return snapshot;
  }

  onLeaseLost(listener: (state: SessionLeaseSnapshot) => void): () => void {
    this.lostListeners.add(listener);
    return () => {
      this.lostListeners.delete(listener);
    };
  }

  getLeaseState(sessionFile?: string): SessionLeaseSnapshot | undefined {
    const key = sessionFile && sessionFile.trim()
      ? sessionLeasePaths(sessionFile).key
      : this.activeKey;
    if (!key) return undefined;
    const local = this.states.get(key);
    if (local?.role === "owner") {
      const nowMs = Date.now();
      if (
        local.lastVerifiedAt !== undefined &&
        nowMs - local.lastVerifiedAt < this.leaseStateCacheTtlMs
      ) {
        return snapshotFromData(local.data, "owner", local.reason);
      }
      const paths = sessionLeasePaths(local.data.sessionFile);
      const detail = readSessionLeaseDetailed(paths.leasePath);
      if (detail.transient) {
        return snapshotFromData(local.data, "owner", local.reason);
      }
      const disk = detail.data;
      if (!disk || disk.ownerNonce !== local.data.ownerNonce) {
        return this.markLost(key, paths, disk);
      }
      local.lastVerifiedAt = nowMs;
      return snapshotFromData(local.data, "owner", local.reason);
    }
    if (local) {
      return {
        role: "secondary",
        sessionFile: local.data.sessionFile,
        ...(local.reason ? { reason: local.reason } : {}),
        acquiredAt: local.data.acquiredAt,
        heartbeatAt: local.data.heartbeatAt,
      };
    }
    return undefined;
  }

  /** Pre-write self-check: detects nonce rotation and degrades to secondary. */
  checkLease(sessionFile?: string): SessionLeaseSnapshot {
    const key = sessionFile && sessionFile.trim()
      ? sessionLeasePaths(sessionFile).key
      : this.activeKey;
    if (!key) return { role: "none" };
    const local = this.states.get(key);
    if (!local) return this.getLeaseState(sessionFile) ?? { role: "none" };
    const paths = sessionLeasePaths(local.data.sessionFile);
    const detail = readSessionLeaseDetailed(paths.leasePath);
    if (local.role === "owner") {
      if (detail.transient) {
        return snapshotFromData(local.data, "owner", local.reason);
      }
      const disk = detail.data;
      if (disk && disk.ownerNonce === local.data.ownerNonce) {
        local.lastVerifiedAt = Date.now();
        return snapshotFromData(local.data, "owner", local.reason);
      }
      return this.markLost(key, paths, disk);
    }
    const disk = detail.data;
    return disk
      ? snapshotFromData(disk, "secondary", local.reason ?? "foreign_owner")
      : { role: "secondary", sessionFile: local.data.sessionFile, reason: local.reason ?? "lease_lost" };
  }

  isSessionWritable(sessionFile?: string): boolean {
    const key = sessionFile && sessionFile.trim()
      ? sessionLeasePaths(sessionFile).key
      : this.activeKey;
    // No persistent session file: nothing to contend over.
    if (!key) return true;
    const local = this.states.get(key);
    if (local) {
      if (local.role === "secondary") return false;
      return this.checkLease(sessionFile).role === "owner";
    }
    // No local lease state yet: only refuse when a live foreign process holds it.
    const paths = sessionLeasePaths(sessionFile ?? "");
    const disk = readSessionLease(paths.leasePath);
    if (!disk) return true;
    if (disk.pid === this.pid()) return true;
    return !this.isPidAlive()(disk.pid);
  }

  acquireLease(sessionFile: string, opts?: SessionLeaseOptions): SessionLeaseSnapshot {
    if (typeof sessionFile !== "string" || !sessionFile.trim()) {
      return { role: "none" };
    }
    const paths = sessionLeasePaths(sessionFile);
    const pid = this.pid(opts);
    const alive = this.isPidAlive(opts);
    const now = this.now(opts);
    this.activeKey = paths.key;

    let snapshot: SessionLeaseSnapshot;
    try {
      snapshot = this.withExclusiveLock(paths, opts, () => {
        const disk = readSessionLease(paths.leasePath);
        if (disk) {
          if (disk.pid === pid) {
            // Same-PID /reload exemption: adopt the existing lease and nonce.
            this.stopTimer(paths.key);
            this.states.set(paths.key, { data: disk, role: "owner" });
            return snapshotFromData(disk, "owner", "same_pid_reload");
          }
          if (alive(disk.pid)) {
            this.stopTimer(paths.key);
            this.states.set(paths.key, { data: disk, role: "secondary", reason: "foreign_owner" });
            return snapshotFromData(disk, "secondary", "foreign_owner");
          }
        }
        const data: SessionLeaseData = {
          version: 1,
          sessionFile: paths.sessionFile,
          pid,
          ownerNonce: randomUUID(),
          hostname: this.hostname(opts),
          acquiredAt: now,
          heartbeatAt: now,
        };
        atomicWriteJsonSync(paths.leasePath, data);
        this.stopTimer(paths.key);
        this.states.set(paths.key, { data, role: "owner", lastVerifiedAt: Date.now() });
        return snapshotFromData(data, "owner", disk ? "dead_pid_takeover" : "acquired");
      });
    } catch {
      // Lock contention exceeds budget: fail closed into secondary mode.
      const disk = readSessionLease(paths.leasePath);
      this.stopTimer(paths.key);
      this.states.set(paths.key, {
        data: disk ?? {
          version: 1,
          sessionFile: paths.sessionFile,
          pid,
          ownerNonce: "",
          hostname: this.hostname(opts),
          acquiredAt: now,
          heartbeatAt: now,
        },
        role: "secondary",
        reason: "lock_contention",
      });
      snapshot = disk
        ? snapshotFromData(disk, "secondary", "lock_contention")
        : { role: "secondary", sessionFile: paths.sessionFile, reason: "lock_contention" };
    }
    if (snapshot.role === "owner") {
      // Heartbeat starts only after the exclusive lock has been released.
      this.startHeartbeat(paths.key, paths.sessionFile);
    }
    return snapshot;
  }

  /** Explicitly rotate the owner nonce and seize the lease (used by /delegation takeover). */
  takeoverLease(sessionFile: string, opts?: SessionLeaseOptions): SessionLeaseSnapshot {
    if (typeof sessionFile !== "string" || !sessionFile.trim()) {
      return { role: "none", reason: "no_persistent_session" };
    }
    const paths = sessionLeasePaths(sessionFile);
    const pid = this.pid(opts);
    const now = this.now(opts);
    this.activeKey = paths.key;
    const snapshot = this.withExclusiveLock(paths, opts, () => {
      const data: SessionLeaseData = {
        version: 1,
        sessionFile: paths.sessionFile,
        pid,
        ownerNonce: randomUUID(),
        hostname: this.hostname(opts),
        acquiredAt: now,
        heartbeatAt: now,
      };
      atomicWriteJsonSync(paths.leasePath, data);
      this.stopTimer(paths.key);
      this.states.set(paths.key, { data, role: "owner", lastVerifiedAt: Date.now() });
      return snapshotFromData(data, "owner", "takeover");
    });
    if (snapshot.role === "owner") {
      this.startHeartbeat(paths.key, paths.sessionFile);
    }
    return snapshot;
  }

  /** Symmetric release: only delete the disk lease when its nonce matches ours. */
  releaseLease(sessionFile?: string): void {
    const key = sessionFile && sessionFile.trim()
      ? sessionLeasePaths(sessionFile).key
      : this.activeKey;
    if (!key) return;
    const local = this.states.get(key);
    const paths = sessionLeasePaths(local?.data.sessionFile ?? sessionFile ?? "");
    try {
      this.withExclusiveLock(paths, undefined, () => {
        const disk = readSessionLease(paths.leasePath);
        if (
          local &&
          local.role === "owner" &&
          disk &&
          disk.ownerNonce === local.data.ownerNonce
        ) {
          try {
            unlinkSync(paths.leasePath);
          } catch {
            // Already removed.
          }
        }
      });
    } catch {
      // Best-effort release; never crash teardown.
    }
    this.stopTimer(key);
    this.states.delete(key);
    if (this.activeKey === key) {
      this.activeKey = [...this.states.keys()].at(-1);
    }
  }

  /** Stop all heartbeat timers (teardown / tests). */
  dispose(): void {
    for (const key of [...this.states.keys()]) this.stopTimer(key);
    this.states.clear();
    this.lostListeners.clear();
    this.activeKey = undefined;
  }
}

export function getSessionLeaseRegistry(
  options?: SessionLeaseRegistryOptions,
): SessionLeaseRegistry {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[SESSION_LEASE_SYMBOL];
  if (isSessionLeaseRegistry(existing)) return existing;
  const registry = new SessionLeaseManager(options);
  g[SESSION_LEASE_SYMBOL] = registry;
  return registry;
}

export function resetSessionLeaseRegistry(): void {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[SESSION_LEASE_SYMBOL];
  if (existing instanceof SessionLeaseManager) {
    existing.dispose();
  }
  delete g[SESSION_LEASE_SYMBOL];
}

/** True when a persisted session path is protected as a policy-declared legacy directory. */
export function isSessionLeaseLegacyPath(
  sessionFile: string,
  legacySessionsDirs?: readonly string[],
): boolean {
  return sessionStorageIsLegacyDir(sessionFile, legacySessionsDirs);
}
