/**
 * Pure-mechanism pseudo stop-the-world soft pause gate.
 *
 * A single writer (the host process) publishes the authoritative gate state to
 * `<sessionGroupDir>/stw-pause.json`; every process in the tree reads it. Cross-process
 * resume staggering uses its own lock + slot file so children never contend with the
 * host's state writes. All filesystem anomalies fail open to "not paused".
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { atomicWriteJsonSync, defaultIsPidAlive } from "./runtime-profile.ts";
import { asHostEventLike } from "./host-compat.ts";
import type { PauseStateSnapshot } from "./spi.ts";

export type { PauseStateSnapshot };

export const DEFAULT_STW_RESUME_STAGGER_MS = 2_500;
export const MIN_STW_STAGGER_MS = 1_000;
export const MAX_STW_STAGGER_MS = 15_000;
export const STW_POLL_INTERVAL_MS = 250;
export const STW_LOCK_STALE_MS = 5_000;
export const STW_LOCK_RETRY_LIMIT_MS = 2_000;
export const STW_LOCK_MAX_ATTEMPTS = 24;
export const STW_WAITERS_CACHE_TTL_MS = 500;
export const STW_TICKET_TTL_MS = 5_000;
const STW_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncNonBusy(ms: number): void {
  const duration = Math.max(1, Math.floor(ms));
  try {
    Atomics.wait(STW_SLEEP_BUF, 0, 0, duration);
  } catch {
    const until = Date.now() + duration;
    while (Date.now() < until) {
      // Bounded fallback wait.
    }
  }
}
export const STW_PAUSE_FILE_NAME = "stw-pause.json";
export const STW_STAGGER_FILE_NAME = "stw-stagger.json";
export const STW_STAGGER_LOCK_NAME = "stw-stagger.lock";
export const STW_WAITERS_DIR = "stw-waiters";
export const STW_WAITER_MAX_AGE_MS = 300_000;

export const STW_PAUSE_FILE_ENV = "PI_DELEGATION_STW_PAUSE_FILE";
export const STW_SESSION_GROUP_DIR_ENV = "PI_DELEGATION_SESSION_GROUP_DIR";

export interface StwPauseFileState {
  paused: boolean;
  epoch: number;
  pausedAt?: number;
  resumedAt?: number;
  accumulatedPausedMs: number;
  staggerMs: number;
  reason?: string;
  updatedAt: number;
  ownerPid: number;
}

export interface StwStaggerFileState {
  resumeEpoch: number;
  nextReleaseAtMs: number;
  grantedCount: number;
  /** Start of this unfreeze's stagger wave (keeps slot 0 open for late arrivals). */
  waveStartedAtMs?: number;
  updatedAt?: number;
}

export interface StwWaiterRecord {
  actor: string;
  pid: number;
  phase: "paused" | "staggering";
  enteredAt: number;
  releaseAt?: number;
  epoch: number;
}

export interface PauseClock {
  isPaused(): boolean;
  getPausedOffsetMs(now?: number): number;
  /** Wall-clock timestamp of the current pause segment, when paused. */
  getPausedAt?(): number | undefined;
  now?(): number;
}

export interface StwPauseControllerOptions {
  /** Explicit path to the shared state file (highest precedence after the env var). */
  pauseFile?: string;
  /** Session group directory used when no explicit pause file is available. */
  sessionGroupDir?: string;
  /** Actor identity written into `stw-waiters/<safeActor>.json`. */
  actor?: string;
  /** Whether this process is the authoritative single writer of `stw-pause.json`. */
  isWriter?: boolean;
  /** Poll interval for reading the state file (default 250ms). */
  pollIntervalMs?: number;
  /** Default stagger interval when the file carries no explicit value. */
  staggerMs?: number;
  /** PID liveness predicate (defaults to `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable clock (primarily for deterministic tests). */
  now?: () => number;
  /** Runtime counts supplied by the host process for `getPauseState()`. */
  getRuntimeCounts?: () => { inFlightCount: number; frozenWaiterCount: number };
  /** Optional notification when a session switch resets the gate. */
  onPauseStateChanged?: (snapshot: PauseStateSnapshot) => void | Promise<void>;
}

/** Process-local active pause clock used by generic kernel modules. */
let activePauseClock: PauseClock | undefined;

/** Single process exit hook owns waiter cleanup for every controller in this process. */
const activeControllers = new Set<StwPauseController>();
let exitHookRegistered = false;
function registerExitHook(controller: StwPauseController): () => void {
  activeControllers.add(controller);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      for (const active of [...activeControllers]) active.clearWaiter();
    });
  }
  return () => {
    activeControllers.delete(controller);
  };
}

export function setActivePauseClock(clock?: PauseClock): void {
  activePauseClock = clock;
}

export function getActivePauseClock(): PauseClock | undefined {
  return activePauseClock;
}

export function isGloballyPaused(): boolean {
  return activePauseClock?.isPaused() ?? false;
}

export function getGlobalPausedOffsetMs(now?: number): number {
  return activePauseClock?.getPausedOffsetMs(now) ?? 0;
}

/** Await the active process's pause gate, including cross-process stagger slot allocation. */
export async function awaitActivePauseRelease(signal?: AbortSignal): Promise<void> {
  const controller = activePauseClock instanceof StwPauseController ? activePauseClock : undefined;
  if (controller) {
    await controller.awaitRelease(signal);
    return;
  }
  while (isGloballyPaused() && !signal?.aborted) {
    await raceWithAbort(delay(STW_POLL_INTERVAL_MS), signal);
  }
}

export function clampStaggerMs(raw: unknown, fallback = DEFAULT_STW_RESUME_STAGGER_MS): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(MIN_STW_STAGGER_MS, Math.min(MAX_STW_STAGGER_MS, Math.round(raw)));
}

export function parseStaggerSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)$/);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < MIN_STW_STAGGER_MS / 1_000 || seconds > MAX_STW_STAGGER_MS / 1_000) {
    return undefined;
  }
  return Math.round(seconds * 1_000);
}

export interface GateWaitResult {
  /** True when the gate opened normally (not aborted, not disposed). */
  released: boolean;
  /** True when the caller's AbortSignal fired or the controller was disposed. */
  aborted: boolean;
  /** Total wall-clock milliseconds spent parked at the gate. */
  waitedMs: number;
  /** True when the request actually entered a blocking wait (paused or staggered). */
  blocked: boolean;
}

export interface StwGateHooks {
  onBlockedEnter?: () => void;
  onBlockedExit?: () => void;
}

export function safeWaiterActor(raw: string | undefined): string {
  const cleaned = (raw ?? "actor").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  return cleaned || "actor";
}

function localIsPidAlive(pid: number): boolean {
  return defaultIsPidAlive(pid);
}

function defaultPauseState(staggerMs: number): StwPauseFileState {
  return {
    paused: false,
    epoch: 0,
    accumulatedPausedMs: 0,
    staggerMs,
    updatedAt: 0,
    ownerPid: 0,
  };
}

function parsePauseFile(raw: string, fallbackStaggerMs: number): StwPauseFileState | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.paused !== "boolean") return undefined;
    const state: StwPauseFileState = {
      paused: obj.paused,
      epoch: typeof obj.epoch === "number" && Number.isFinite(obj.epoch) ? obj.epoch : 0,
      accumulatedPausedMs:
        typeof obj.accumulatedPausedMs === "number" && Number.isFinite(obj.accumulatedPausedMs)
          ? Math.max(0, obj.accumulatedPausedMs)
          : 0,
      staggerMs: clampStaggerMs(obj.staggerMs, fallbackStaggerMs),
      updatedAt: typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
      ownerPid: typeof obj.ownerPid === "number" && Number.isFinite(obj.ownerPid) ? obj.ownerPid : 0,
    };
    if (typeof obj.pausedAt === "number" && Number.isFinite(obj.pausedAt)) state.pausedAt = obj.pausedAt;
    if (typeof obj.resumedAt === "number" && Number.isFinite(obj.resumedAt)) state.resumedAt = obj.resumedAt;
    if (typeof obj.reason === "string" && obj.reason.trim()) state.reason = obj.reason.trim();
    return state;
  } catch {
    // Windows half-written JSON / permission anomalies fail open.
    return undefined;
  }
}

function parseStaggerFile(raw: string): StwStaggerFileState | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.resumeEpoch !== "number" || typeof obj.nextReleaseAtMs !== "number") return undefined;
    if (!Number.isFinite(obj.resumeEpoch) || !Number.isFinite(obj.nextReleaseAtMs)) return undefined;
    return {
      resumeEpoch: obj.resumeEpoch,
      nextReleaseAtMs: obj.nextReleaseAtMs,
      grantedCount:
        typeof obj.grantedCount === "number" && Number.isFinite(obj.grantedCount)
          ? obj.grantedCount
          : 0,
      ...(typeof obj.waveStartedAtMs === "number" ? { waveStartedAtMs: obj.waveStartedAtMs } : {}),
      ...(typeof obj.updatedAt === "number" ? { updatedAt: obj.updatedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Resolves on abort (never rejects), removing its listener in all cases. */
export function waitForAbort(signal?: AbortSignal): Promise<undefined> {
  if (!signal) return new Promise<undefined>(() => {});
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<undefined>((resolve) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Race `promise` against `signal`, always detaching the abort listener in `finally`. */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (!signal) return await promise;
  if (signal.aborted) return undefined;
  let onAbort!: () => void;
  const abortPromise = new Promise<undefined>((resolve) => {
    onAbort = (): void => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function plainAbortableSleep(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    let onAbort: (() => void) | undefined;
    const finish = (ok: boolean): void => {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      resolvePromise(ok);
    };
    onAbort = (): void => {
      clearTimeout(timer);
      finish(false);
    };
    const timer = setTimeout(() => {
      finish(!signal?.aborted);
    }, delayMs);
    timer.unref?.();
    if (signal?.aborted) {
      clearTimeout(timer);
      finish(false);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Active (unpaused) milliseconds elapsed between `startAt` and `now`. */
export function elapsedActiveMs(startAt: number, now: number, clock?: PauseClock): number {
  if (!clock) return Math.max(0, now - startAt);
  const offsetNow = clock.getPausedOffsetMs(now);
  const offsetStart = clock.getPausedOffsetMs(startAt);
  return Math.max(0, now - startAt - Math.max(0, offsetNow - offsetStart));
}

/**
 * Sleep for `delayMs` of unpaused time, suspending across any pause segment. Never rejects.
 * When a pause clock is active, polls at <= STW_POLL_INTERVAL_MS so a mid-sleep `/freeze on`
 * stops the clock immediately; without a clock it uses a single abortable timer.
 */
export async function pauseAwareSleep(
  delayMs: number,
  signal?: AbortSignal,
  clock?: PauseClock,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const clockToUse = clock ?? activePauseClock;
  if (delayMs <= 0) return !signal?.aborted;
  if (!clockToUse) return plainAbortableSleep(delayMs, signal);
  const startedAt = Date.now();
  const startedOffset = clockToUse.getPausedOffsetMs(startedAt) ?? 0;
  let remaining = Math.max(0, delayMs);
  for (;;) {
    if (signal?.aborted) return false;
    if (clockToUse.isPaused()) {
      await raceWithAbort(delay(STW_POLL_INTERVAL_MS), signal);
      continue;
    }
    if (remaining <= 0) return !signal?.aborted;
    await raceWithAbort(delay(Math.min(STW_POLL_INTERVAL_MS, remaining)), signal);
    if (signal?.aborted) return false;
    // Wake-up re-check: a freeze that landed during the segment must suspend before progress.
    if (clockToUse.isPaused()) continue;
    const now = Date.now();
    const offset = clockToUse.getPausedOffsetMs(now) ?? 0;
    remaining = Math.max(0, delayMs - ((now - startedAt) - Math.max(0, offset - startedOffset)));
  }
}

interface PauseAwareTimerClock extends PauseClock {}

/**
 * A timeout whose remaining duration is frozen whenever the soft pause gate closes.
 * Self-recovering: even when used locally without external pause()/resume() calls,
 * it rechecks the active clock at expiry and suspends across an active freeze.
 */
export class PauseAwareTimer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private remainingMs: number;
  private armedActiveAt = 0;
  private paused = false;
  private readonly clock: PauseAwareTimerClock;

  constructor(
    private readonly onExpire: () => void,
    delayMs: number,
    clock?: PauseAwareTimerClock,
  ) {
    this.clock = clock ?? activePauseClock ?? { isPaused: () => false, getPausedOffsetMs: () => 0 };
    this.remainingMs = Math.max(0, delayMs);
    if (!this.clock.isPaused()) {
      this.arm();
    } else {
      this.paused = true;
      this.armedActiveAt = this.activeNow();
      this.waitForUnfreeze();
    }
  }

  private activeNow(): number {
    const wall = Date.now();
    return wall - this.clock.getPausedOffsetMs(wall);
  }

  get remaining(): number {
    if (this.paused || this.timer === undefined) return this.remainingMs;
    return Math.max(0, this.remainingMs - Math.max(0, this.activeNow() - this.armedActiveAt));
  }

  private arm(): void {
    if (this.timer !== undefined || this.paused) return;
    this.armedActiveAt = this.activeNow();
    const fireIn = Math.max(0, this.remainingMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // P2-2: settle active time consumed before this freeze so a later pause()
      // cannot refund it; activeNow() then stays frozen during waitForUnfreeze().
      if (this.clock.isPaused()) {
        this.remainingMs = Math.max(0, this.remainingMs - Math.max(0, this.activeNow() - this.armedActiveAt));
        this.armedActiveAt = this.activeNow();
        this.waitForUnfreeze();
        return;
      }
      const elapsedActive = Math.max(0, this.activeNow() - this.armedActiveAt);
      const left = this.remainingMs - elapsedActive;
      if (left > 5) {
        // A freeze occurred and lifted during the wall-clock wait: re-arm for the remainder.
        this.remainingMs = left;
        this.arm();
        return;
      }
      this.remainingMs = 0;
      this.onExpire();
    }, fireIn);
    this.timer.unref?.();
  }

  private waitForUnfreeze(): void {
    if (this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => {
      if (this.clock.isPaused()) return;
      this.clearTimers();
      const elapsedActive = Math.max(0, this.activeNow() - this.armedActiveAt);
      const left = this.remainingMs - elapsedActive;
      if (left > 0) {
        this.remainingMs = left;
        this.arm();
      } else {
        this.remainingMs = 0;
        this.onExpire();
      }
    }, STW_POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  pause(): void {
    if (this.paused) return;
    this.remainingMs = this.remaining;
    this.paused = true;
    this.clearTimers();
  }

  resume(): void {
    if (!this.paused) return;
    this.clearTimers();
    this.paused = false;
    this.arm();
  }

  cancel(): void {
    this.paused = false;
    this.remainingMs = 0;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }
}

export interface PendingHeaderTicket {
  pauseEpoch: number;
  signal?: AbortSignal;
  modelId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface StwProviderHookOptions {
  onGateEnter?: () => void;
  onGateExit?: () => void;
  onCacheWarmingDecision?: () => void;
}

export interface StwProviderHookTarget {
  isPaused(): boolean;
  awaitProviderHeaders(signal?: AbortSignal, modelId?: string, hooks?: StwGateHooks): Promise<GateWaitResult>;
  awaitProviderRequest(signal?: AbortSignal, modelId?: string, hooks?: StwGateHooks): Promise<GateWaitResult>;
}

/** Register the dual provider hooks + cache warming stop decision on either root or worker Pi. */
export function registerStwProviderHooks(
  pi: ExtensionAPI,
  target: StwProviderHookTarget | (() => StwProviderHookTarget),
  options: StwProviderHookOptions = {},
): void {
  const resolve = (): StwProviderHookTarget =>
    typeof target === "function" ? target() : target;
  const hooks: StwGateHooks = {
    onBlockedEnter: options.onGateEnter,
    onBlockedExit: options.onGateExit,
  };
  pi.on("before_provider_headers", async (event, ctx: ExtensionContext) => {
    const signal = ctx?.signal;
    const modelId = asHostEventLike(event)?.modelId;
    await resolve().awaitProviderHeaders(signal, modelId, hooks);
    return undefined;
  });
  pi.on("before_provider_request", async (event, ctx: ExtensionContext) => {
    const signal = ctx?.signal;
    const modelId = asHostEventLike(event)?.modelId;
    await resolve().awaitProviderRequest(signal, modelId, hooks);
    return undefined;
  });
  pi.on("cache_warming_decision", () => {
    options.onCacheWarmingDecision?.();
    return resolve().isPaused() ? { action: "stop" as const } : undefined;
  });
}

export function formatPauseBanner(snapshot?: PauseStateSnapshot): string | undefined {
  if (!snapshot) return undefined;
  const queued = snapshot.frozenWaiterCount > 0 ? ` · ${snapshot.frozenWaiterCount} queued` : "";
  if (snapshot.paused) {
    return snapshot.inFlightCount > 0
      ? `❄ FROZEN (draining: ${snapshot.inFlightCount} in-flight)${queued}`
      : `❄ FROZEN (0 in-flight · safe to switch network)${queued}`;
  }
  if (snapshot.staggering) {
    return `❄ UNFREEZING (staggering release)${queued}`;
  }
  return undefined;
}

export class StwPauseController implements PauseClock {
  readonly pauseFile: string;
  readonly staggerFile: string;
  readonly staggerLockFile: string;
  readonly waitersDir: string;
  private readonly actor: string;
  private readonly isWriter: boolean;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly nowMs: () => number;
  private readonly getRuntimeCounts?: () => { inFlightCount: number; frozenWaiterCount: number };
  private readonly onPauseStateChanged?: (snapshot: PauseStateSnapshot) => void | Promise<void>;
  private readonly fallbackStaggerMs: number;
  private readonly pollTimer?: ReturnType<typeof setInterval>;
  private readonly pendingHeaderTickets: PendingHeaderTicket[] = [];
  private readonly unregisterExitHook: () => void;
  private cachedState: StwPauseFileState;
  private lastStatSig = "";
  private cachedStaggerState: StwStaggerFileState = {
    resumeEpoch: -1,
    nextReleaseAtMs: 0,
    grantedCount: 0,
  };
  private lastStaggerStatSig = "";
  private cachedWaiters: StwWaiterRecord[] | undefined;
  private cachedWaitersAt = 0;
  private cachedWaitersDirSig = "";
  private cachedWaitersEpoch = -1;
  private currentWaiter:
    | { file: string; phase: "paused" | "staggering"; releaseAt?: number; epoch: number; writtenAt: number }
    | undefined;
  private disposed = false;

  constructor(options: StwPauseControllerOptions = {}) {
    const envPauseFile = process.env[STW_PAUSE_FILE_ENV]?.trim() || undefined;
    const envGroupDir = process.env[STW_SESSION_GROUP_DIR_ENV]?.trim() || undefined;
    const groupDir = options.sessionGroupDir ?? envGroupDir;
    this.pauseFile =
      envPauseFile ??
      options.pauseFile ??
      (groupDir ? join(groupDir, STW_PAUSE_FILE_NAME) : "");
    const dir = this.pauseFile ? dirname(this.pauseFile) : groupDir;
    this.staggerFile = dir ? join(dir, STW_STAGGER_FILE_NAME) : "";
    this.staggerLockFile = dir ? join(dir, STW_STAGGER_LOCK_NAME) : "";
    this.waitersDir = dir ? join(dir, STW_WAITERS_DIR) : "";
    this.actor = safeWaiterActor(
      options.actor ?? process.env.PI_DELEGATION_WORKER_NAME ?? "root",
    );
    this.isWriter = options.isWriter === true;
    this.isPidAlive = options.isPidAlive ?? localIsPidAlive;
    this.nowMs = options.now ?? (() => Date.now());
    this.getRuntimeCounts = options.getRuntimeCounts;
    this.onPauseStateChanged = options.onPauseStateChanged;
    this.fallbackStaggerMs = clampStaggerMs(options.staggerMs);
    this.cachedState = defaultPauseState(this.fallbackStaggerMs);
    this.refresh(true);

    if (!this.isWriter && this.pauseFile) {
      const interval = Math.max(50, options.pollIntervalMs ?? STW_POLL_INTERVAL_MS);
      this.pollTimer = setInterval(() => {
        if (!this.disposed) this.refresh();
      }, interval);
      this.pollTimer.unref?.();
    }
    this.unregisterExitHook = registerExitHook(this);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.unregisterExitHook();
    this.clearWaiter();
    this.pendingHeaderTickets.length = 0;
    if (getActivePauseClock() === this) setActivePauseClock(undefined);
  }

  /** Refresh cached state via `statSync` (mtimeMs + size + ino); force=true always re-reads. */
  refresh(force = false): StwPauseFileState {
    if (!this.pauseFile || this.disposed) return this.cachedState;
    try {
      const stat = statSync(this.pauseFile);
      const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (!force && sig === this.lastStatSig) return this.cachedState;
      const raw = readFileSync(this.pauseFile, "utf8");
      const parsed = parsePauseFile(raw, this.fallbackStaggerMs);
      if (parsed) {
        this.cachedState = parsed;
        this.lastStatSig = sig;
      } else {
        // Transient partial JSON mid-write: preserve previous cachedState rather than
        // falsely unpausing active freeze timers.
        this.lastStatSig = "";
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        this.cachedState = defaultPauseState(this.fallbackStaggerMs);
        this.lastStatSig = "";
      }
      // Transient Windows sharing violation (EBUSY/EPERM/EACCES): keep cachedState.
    }
    return this.cachedState;
  }

  isPaused(): boolean {
    return this.refresh().paused;
  }

  getEpoch(): number {
    return this.refresh().epoch;
  }

  getStaggerMs(): number {
    return this.refresh().staggerMs;
  }

  now(): number {
    return this.nowMs();
  }

  /** Cumulative frozen milliseconds as of `now` (including the active segment). */
  getPausedOffsetMs(now = this.nowMs()): number {
    const state = this.refresh();
    const ongoing = state.paused ? Math.max(0, now - (state.pausedAt ?? now)) : 0;
    return Math.max(0, state.accumulatedPausedMs + ongoing);
  }

  getPausedAt(): number | undefined {
    const state = this.refresh();
    return state.paused ? state.pausedAt : undefined;
  }

  private isStaggering(state: StwPauseFileState, now = this.nowMs()): boolean {
    if (state.paused) return false;
    const stagger = this.readStaggerState();
    return (
      stagger.resumeEpoch === state.epoch &&
      now < Math.max(stagger.nextReleaseAtMs, (stagger.waveStartedAtMs ?? 0) + state.staggerMs)
    );
  }

  private invalidateWaitersCache(): void {
    this.cachedWaiters = undefined;
    this.cachedWaitersAt = 0;
    this.cachedWaitersDirSig = "";
    this.cachedWaitersEpoch = -1;
  }

  readStaggerState(): StwStaggerFileState {
    const empty: StwStaggerFileState = { resumeEpoch: -1, nextReleaseAtMs: 0, grantedCount: 0 };
    if (!this.staggerFile) return empty;
    try {
      const stat = statSync(this.staggerFile);
      const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (sig === this.lastStaggerStatSig) return this.cachedStaggerState;
      const parsed = parseStaggerFile(readFileSync(this.staggerFile, "utf8"));
      this.cachedStaggerState = parsed ?? empty;
      this.lastStaggerStatSig = sig;
      return this.cachedStaggerState;
    } catch {
      this.cachedStaggerState = empty;
      this.lastStaggerStatSig = "";
      return empty;
    }
  }

  /** Authoritative single-writer state transition. Returns the resulting public snapshot. */
  setPaused(
    paused: boolean,
    options?: { staggerMs?: number; reason?: string; now?: number },
  ): PauseStateSnapshot {
    if (!this.isWriter || !this.pauseFile) {
      return this.getPauseState();
    }
    const now = options?.now ?? this.nowMs();
    const prev = this.refresh(true);
    const accumulatedPausedMs = prev.paused
      ? prev.accumulatedPausedMs + Math.max(0, now - (prev.pausedAt ?? now))
      : prev.accumulatedPausedMs;
    const next: StwPauseFileState = {
      paused,
      epoch: prev.epoch + 1,
      ...(paused ? { pausedAt: now } : { resumedAt: now }),
      accumulatedPausedMs,
      staggerMs: clampStaggerMs(options?.staggerMs ?? prev.staggerMs, this.fallbackStaggerMs),
      ...(options?.reason?.trim() ? { reason: options.reason.trim() } : {}),
      updatedAt: now,
      ownerPid: process.pid,
    };
    if (!paused) {
      // P0-2: land the stagger wave BEFORE publishing paused:false so waiters
      // never observe an unprotected window to bypass staggering.
      if (!this.initStaggerWave(next.epoch, now)) {
        try {
          atomicWriteJsonSync(this.staggerFile, {
            resumeEpoch: next.epoch,
            nextReleaseAtMs: now,
            waveStartedAtMs: now,
            grantedCount: 0,
            updatedAt: now,
          });
        } catch {
          // Best-effort fallback when the slot lock is unavailable.
        }
      }
    }
    try {
      atomicWriteJsonSync(this.pauseFile, next);
      this.cachedState = next;
      this.lastStatSig = "";
      this.lastStaggerStatSig = "";
      this.invalidateWaitersCache();
    } catch {
      // P0-2: never advance cached state if the authoritative write failed.
      return this.getPauseState(true);
    }
    this.refresh(true);
    return this.getPauseState(true);
  }

  private initStaggerWave(epoch: number, now: number): boolean {
    if (!this.staggerFile || !this.staggerLockFile) return false;
    const startedAt = this.nowMs();
    const wallStartedAt = Date.now();
    let backoffMs = 5;
    let attempts = 0;
    while (
      attempts < STW_LOCK_MAX_ATTEMPTS &&
      this.nowMs() - startedAt < STW_LOCK_RETRY_LIMIT_MS &&
      Date.now() - wallStartedAt < STW_LOCK_RETRY_LIMIT_MS
    ) {
      attempts += 1;
      try {
        const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const fd = openSync(this.staggerLockFile, "wx");
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: now, token: lockToken }));
        } finally {
          closeSync(fd);
        }
        try {
          atomicWriteJsonSync(this.staggerFile, {
            resumeEpoch: epoch,
            nextReleaseAtMs: now,
            waveStartedAtMs: now,
            grantedCount: 0,
            updatedAt: now,
          });
          this.lastStaggerStatSig = "";
        } finally {
          try {
            const rawLock = JSON.parse(readFileSync(this.staggerLockFile, "utf8")) as { token?: unknown };
            if (rawLock?.token === lockToken) {
              unlinkSync(this.staggerLockFile);
            }
          } catch {
            // Stale lock breaker handles leftovers.
          }
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
        if (this.isLockStale(this.staggerLockFile)) {
          try {
            unlinkSync(this.staggerLockFile);
          } catch {
            // Another contender may have removed it first.
          }
          continue;
        }
        const remaining = STW_LOCK_RETRY_LIMIT_MS - Math.max(0, Date.now() - wallStartedAt);
        if (remaining <= 0) break;
        sleepSyncNonBusy(Math.min(backoffMs, remaining));
        backoffMs = Math.min(40, backoffMs * 2);
      }
    }
    return false;
  }

  /** Clear the pause state when switching session groups, disabling the mode, or shutting down. */
  resetForSessionSwitch(options?: { now?: number }): void {
    if (!this.isWriter || !this.pauseFile) {
      this.clearWaiter();
      return;
    }
    const wasPaused = this.refresh(true).paused;
    if (wasPaused) {
      this.setPaused(false, { ...options, reason: undefined });
    }
    this.clearWaiter();
    try {
      if (this.staggerFile && existsSync(this.staggerFile)) unlinkSync(this.staggerFile);
      if (this.staggerLockFile && existsSync(this.staggerLockFile)) unlinkSync(this.staggerLockFile);
    } catch {
      // Best-effort cleanup.
    }
    this.lastStaggerStatSig = "";
    this.invalidateWaitersCache();
    this.pendingHeaderTickets.length = 0;
    if (wasPaused && this.onPauseStateChanged) {
      try {
        void this.onPauseStateChanged(this.getPauseState(true));
      } catch {
        // Policy hook failures are non-fatal.
      }
    }
  }

  getPauseState(force = false): PauseStateSnapshot {
    const state = this.refresh(force);
    const stagger = this.readStaggerState();
    const now = this.nowMs();
    const staggering =
      !state.paused &&
      stagger.resumeEpoch === state.epoch &&
      now < Math.max(stagger.nextReleaseAtMs, (stagger.waveStartedAtMs ?? 0) + state.staggerMs);
    const counts = this.getRuntimeCounts?.() ?? {
      inFlightCount: 0,
      frozenWaiterCount: state.paused || staggering ? this.listActiveWaiters().length : 0,
    };
    return {
      paused: state.paused,
      epoch: state.epoch,
      ...(state.pausedAt !== undefined ? { pausedAt: state.pausedAt } : {}),
      ...(state.resumedAt !== undefined ? { resumedAt: state.resumedAt } : {}),
      pausedOffsetMs:
        state.accumulatedPausedMs + (state.paused ? Math.max(0, now - (state.pausedAt ?? now)) : 0),
      staggerMs: state.staggerMs,
      inFlightCount: counts.inFlightCount,
      frozenWaiterCount: counts.frozenWaiterCount,
      staggering,
      ...(state.reason ? { reason: state.reason } : {}),
    };
  }

  private waiterFilePath(actor = this.actor): string | undefined {
    return this.waitersDir ? join(this.waitersDir, `${safeWaiterActor(actor)}.json`) : undefined;
  }

  /** Write the waiter entry when phase/releaseAt/epoch changes or on a low-frequency heartbeat. */
  private writeWaiterIfNeeded(
    phase: "paused" | "staggering",
    epoch: number,
    releaseAt?: number,
  ): void {
    const file = this.waiterFilePath();
    if (!file) return;
    const now = this.nowMs();
    const cur = this.currentWaiter;
    if (
      cur &&
      cur.file === file &&
      cur.phase === phase &&
      cur.epoch === epoch &&
      cur.releaseAt === releaseAt &&
      now - cur.writtenAt < 1_000
    ) {
      return;
    }
    this.writeWaiter(phase, epoch, releaseAt);
  }

  writeWaiter(
    phase: "paused" | "staggering",
    epoch: number,
    releaseAt?: number,
    actor = this.actor,
  ): void {
    const file = this.waiterFilePath(actor);
    if (!file) return;
    try {
      mkdirSync(this.waitersDir, { recursive: true });
      const record: StwWaiterRecord = {
        actor: safeWaiterActor(actor),
        pid: process.pid,
        phase,
        enteredAt: this.nowMs(),
        ...(releaseAt !== undefined ? { releaseAt } : {}),
        epoch,
      };
      atomicWriteJsonSync(file, record);
      this.currentWaiter = { file, phase, releaseAt, epoch, writtenAt: this.nowMs() };
      this.invalidateWaitersCache();
    } catch {
      // Waiter bookkeeping is best-effort and never blocks a request.
    }
  }

  clearWaiter(actor = this.actor): void {
    const file = this.waiterFilePath(actor);
    if (!file) return;
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      // Best-effort cleanup.
    }
    if (this.currentWaiter?.file === file) this.currentWaiter = undefined;
    this.invalidateWaitersCache();
  }

  listActiveWaiters(): StwWaiterRecord[] {
    if (!this.waitersDir) return [];
    const now = this.nowMs();
    const state = this.refresh();
    // Non-paused and non-staggering: zero waitersDir disk I/O.
    if (!state.paused && !this.isStaggering(state, now)) {
      this.invalidateWaitersCache();
      return [];
    }
    const currentEpoch = state.epoch;
    let dirSig = "";
    try {
      const dirStat = statSync(this.waitersDir);
      dirSig = `${dirStat.mtimeMs}:${dirStat.ctimeMs}:${dirStat.ino}`;
    } catch {
      this.cachedWaiters = [];
      this.cachedWaitersAt = now;
      this.cachedWaitersDirSig = "";
      this.cachedWaitersEpoch = currentEpoch;
      return [];
    }
    if (
      this.cachedWaiters &&
      this.cachedWaitersEpoch === currentEpoch &&
      this.cachedWaitersDirSig === dirSig &&
      now - this.cachedWaitersAt < STW_WAITERS_CACHE_TTL_MS
    ) {
      return this.cachedWaiters;
    }
    const result: StwWaiterRecord[] = [];
    try {
      for (const name of readdirSync(this.waitersDir)) {
        if (!name.endsWith(".json")) continue;
        const filePath = join(this.waitersDir, name);
        try {
          const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const rec = parsed as Record<string, unknown>;
          const epoch = typeof rec.epoch === "number" ? rec.epoch : currentEpoch;
          const stale =
            typeof rec.pid !== "number" ||
            !this.isPidAlive(rec.pid) ||
            typeof rec.enteredAt !== "number" ||
            now - rec.enteredAt > STW_WAITER_MAX_AGE_MS ||
            (rec.phase !== "paused" && rec.phase !== "staggering") ||
            epoch < currentEpoch;
          if (stale) {
            try {
              unlinkSync(filePath);
            } catch {
              // Best-effort stale waiter cleanup.
            }
            continue;
          }
          result.push({
            actor: typeof rec.actor === "string" ? rec.actor : name.slice(0, -5),
            pid: rec.pid as number,
            phase: rec.phase as "paused" | "staggering",
            enteredAt: rec.enteredAt as number,
            ...(typeof rec.releaseAt === "number" ? { releaseAt: rec.releaseAt } : {}),
            epoch,
          });
        } catch {
          // Ignore half-written waiter files.
        }
      }
    } catch {
      // Directory absent or unreadable: no waiters.
    }
    this.cachedWaiters = result;
    this.cachedWaitersAt = now;
    this.cachedWaitersDirSig = dirSig;
    this.cachedWaitersEpoch = currentEpoch;
    return result;
  }

  /**
   * P0-3: a fresh 0-byte lock or transient read/parse error must NEVER be broken.
   * Only a lock whose stat mtime genuinely exceeds the grace window may be broken.
   */
  private isLockStale(lockFile: string): boolean {
    let stat;
    try {
      stat = statSync(lockFile);
    } catch {
      return false;
    }
    const age = this.nowMs() - stat.mtimeMs;
    if (age <= STW_LOCK_STALE_MS) return false;
    try {
      const raw = readFileSync(lockFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      const pid = typeof obj.pid === "number" ? obj.pid : -1;
      if (this.isPidAlive(pid)) return false;
    } catch {
      // Aged transient read error: allow breaking only because age > grace period.
    }
    return true;
  }

  /** Allocate the next stagger slot under an exclusive lock. Returns undefined on fail-open. */
  private async allocateStaggerSlot(state: StwPauseFileState, signal?: AbortSignal): Promise<number | undefined> {
    if (!this.staggerFile || !this.staggerLockFile) return undefined;
    const startedAt = this.nowMs();
    for (;;) {
      if (signal?.aborted) return undefined;
      if (this.nowMs() - startedAt >= STW_LOCK_RETRY_LIMIT_MS) return undefined;
      let acquired = false;
      try {
        const fd = openSync(this.staggerLockFile, "wx");
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: this.nowMs() }));
        } finally {
          closeSync(fd);
        }
        acquired = true;
        try {
          const now = this.nowMs();
          const stagger = this.readStaggerState();
          const base =
            stagger.resumeEpoch === state.epoch && Number.isFinite(stagger.nextReleaseAtMs)
              ? stagger
              : { resumeEpoch: state.epoch, nextReleaseAtMs: now, grantedCount: 0 };
          const assignedAt = Math.max(now, base.nextReleaseAtMs);
          atomicWriteJsonSync(this.staggerFile, {
            resumeEpoch: state.epoch,
            nextReleaseAtMs: assignedAt + state.staggerMs,
            ...(base.waveStartedAtMs !== undefined ? { waveStartedAtMs: base.waveStartedAtMs } : {}),
            grantedCount: base.grantedCount + 1,
            updatedAt: now,
          });
          return assignedAt;
        } finally {
          try {
            unlinkSync(this.staggerLockFile);
          } catch {
            // Lock release is best-effort; stale lock breaker handles leftovers.
          }
        }
      } catch (error) {
        if (acquired) {
          try {
            unlinkSync(this.staggerLockFile);
          } catch {
            // Ignore.
          }
        }
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") return undefined;
        if (this.isLockStale(this.staggerLockFile)) {
          try {
            unlinkSync(this.staggerLockFile);
          } catch {
            // Another contender may have broken the lock first.
          }
          continue;
        }
        await raceWithAbort(delay(25), signal);
      }
    }
  }

  /**
   * Park the current request at the gate until unfreeze + staggered release.
   * Resolves on both release and abort; never rejects.
   */
  async awaitRelease(signal?: AbortSignal, hooks?: StwGateHooks, modelId?: string): Promise<GateWaitResult> {
    if (signal?.aborted) return { released: false, aborted: true, waitedMs: 0, blocked: false };
    if (this.disposed) return { released: false, aborted: true, waitedMs: 0, blocked: false };
    const gate = this.awaitGateInternal(signal, hooks);
    const result = await raceWithAbort(gate, signal);
    if (signal?.aborted) this.clearWaiter();
    return result ?? { released: false, aborted: true, waitedMs: 0, blocked: false };
  }

  private async awaitGateInternal(signal?: AbortSignal, hooks?: StwGateHooks): Promise<GateWaitResult> {
    const startedAt = this.nowMs();
    let blocked = false;
    const setBlocked = (value: boolean): void => {
      if (blocked === value) return;
      blocked = value;
      if (value) {
        hooks?.onBlockedEnter?.();
      } else {
        hooks?.onBlockedExit?.();
      }
    };
    try {
      for (;;) {
        if (this.disposed || signal?.aborted) {
          this.clearWaiter();
          return { released: false, aborted: true, waitedMs: this.nowMs() - startedAt, blocked };
        }
        const state = this.refresh(true);
        if (state.paused) {
          setBlocked(true);
          this.writeWaiterIfNeeded("paused", state.epoch);
          await raceWithAbort(delay(STW_POLL_INTERVAL_MS), signal);
          continue;
        }
        const stagger = this.readStaggerState();
        const now = this.nowMs();
        const inWave =
          stagger.resumeEpoch === state.epoch &&
          now < Math.max(stagger.nextReleaseAtMs, (stagger.waveStartedAtMs ?? 0) + state.staggerMs);
        if (!inWave) {
          setBlocked(false);
          this.clearWaiter();
          return { released: true, aborted: false, waitedMs: now - startedAt, blocked };
        }
        // Still inside this unfreeze's stagger wave: queue for the next slot.
        setBlocked(true);
        this.writeWaiterIfNeeded("staggering", state.epoch);
        const assignedAt = await this.allocateStaggerSlot(state, signal);
        if (assignedAt === undefined || this.disposed || signal?.aborted) {
          // Lock timeout / filesystem anomaly: fail open with local jitter only.
          this.clearWaiter();
          return {
            released: assignedAt !== undefined && !this.disposed && !signal?.aborted,
            aborted: this.disposed || signal?.aborted === true,
            waitedMs: this.nowMs() - startedAt,
            blocked,
          };
        }
        this.writeWaiterIfNeeded("staggering", state.epoch, assignedAt);
        for (;;) {
          if (this.disposed || signal?.aborted) {
            this.clearWaiter();
            return { released: false, aborted: true, waitedMs: this.nowMs() - startedAt, blocked };
          }
          const current = this.refresh(true);
          if (current.paused || current.epoch !== state.epoch) {
            // A second freeze (or new wave) landed mid-countdown: re-arm the main loop.
            break;
          }
          const remaining = assignedAt - this.nowMs();
          if (remaining <= 0) {
            setBlocked(false);
            this.clearWaiter();
            return { released: true, aborted: false, waitedMs: this.nowMs() - startedAt, blocked };
          }
          await raceWithAbort(delay(Math.min(STW_POLL_INTERVAL_MS, remaining)), signal);
        }
      }
    } finally {
      if (blocked) hooks?.onBlockedExit?.();
    }
  }

  /** `before_provider_headers` hook: park at the gate, then issue a one-shot ticket. */
  async awaitProviderHeaders(
    signal?: AbortSignal,
    modelId?: string,
    hooks?: StwGateHooks,
  ): Promise<GateWaitResult> {
    if (signal?.aborted || this.disposed) return { released: false, aborted: true, waitedMs: 0, blocked: false };
    let result = await this.awaitRelease(signal, hooks, modelId);
    if (result.aborted) return result;
    // A re-freeze may have landed between release and ticket issuance.
    const state = this.refresh(true);
    if (state.paused) {
      const second = await this.awaitRelease(signal, hooks, modelId);
      result = {
        released: second.released,
        aborted: second.aborted,
        waitedMs: result.waitedMs + second.waitedMs,
        blocked: result.blocked || second.blocked,
      };
      if (second.aborted) return result;
    }
    const now = this.nowMs();
    this.pruneTickets(now);
    this.pendingHeaderTickets.push({
      pauseEpoch: this.refresh().epoch,
      signal,
      modelId,
      createdAt: now,
      expiresAt: now + STW_TICKET_TTL_MS,
    });
    return result;
  }

  /**
   * `before_provider_request` hook: consume the single-use ticket from the paired
   * `before_provider_headers` call. Never take a second stagger slot for the same request.
   */
  async awaitProviderRequest(
    signal?: AbortSignal,
    modelId?: string,
    hooks?: StwGateHooks,
  ): Promise<GateWaitResult> {
    if (signal?.aborted || this.disposed) return { released: false, aborted: true, waitedMs: 0, blocked: false };
    const now = this.nowMs();
    this.pruneTickets(now);
    const index = this.findTicketIndex(signal, modelId);
    if (index < 0) {
      return this.awaitRelease(signal, hooks, modelId);
    }
    const ticket = this.pendingHeaderTickets[index]!;
    const state = this.refresh(true);
    if (state.paused || state.epoch !== ticket.pauseEpoch) {
      this.pendingHeaderTickets.splice(index, 1);
      return this.awaitRelease(signal, hooks, modelId);
    }
    this.pendingHeaderTickets.splice(index, 1);
    return { released: true, aborted: false, waitedMs: 0, blocked: false };
  }

  /**
   * P1-13: never wildcard-match across signal presence. A signal-less compaction
   * ticket can only be consumed by a signal-less request with a matching modelId.
   */
  private findTicketIndex(signal?: AbortSignal, modelId?: string): number {
    for (let i = this.pendingHeaderTickets.length - 1; i >= 0; i -= 1) {
      const ticket = this.pendingHeaderTickets[i]!;
      if (Boolean(signal) !== Boolean(ticket.signal)) continue;
      if (signal && ticket.signal !== signal) continue;
      if (modelId !== undefined && ticket.modelId !== undefined && ticket.modelId !== modelId) continue;
      return i;
    }
    return -1;
  }

  private pruneTickets(now: number): void {
    for (let i = this.pendingHeaderTickets.length - 1; i >= 0; i -= 1) {
      const ticket = this.pendingHeaderTickets[i]!;
      if (ticket.expiresAt <= now || ticket.signal?.aborted) {
        this.pendingHeaderTickets.splice(i, 1);
      }
    }
    if (this.pendingHeaderTickets.length > 16) {
      this.pendingHeaderTickets.splice(0, this.pendingHeaderTickets.length - 16);
    }
  }
}
