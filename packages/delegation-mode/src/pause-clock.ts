/**
 * M9.8 STW (`/freeze`) pure-mechanism logical clock.
 *
 * The bridge owns the authoritative pause state (`BridgeHost.isPaused` /
 * `getPausedOffsetMs` / `getPauseState`). When the host does not implement those optional SPI
 * methods (legacy host / standalone unit tests), this module keeps a local pause bookkeeping
 * state driven by `ModePolicy.onPauseStateChanged` so the policy package freezes its own
 * physical timers and logical deadlines with 100% backward compatibility.
 *
 * Core invariant: `localClosedOffsetMs` ONLY stores the total milliseconds of CLOSED historical
 * pause segments. The in-progress segment is tracked separately by `localPausedAt` and never
 * folded into `localClosedOffsetMs` until the pause closes. This makes repeated pause snapshots,
 * `switchSession` / `refreshPolicyWithOverrides` snapshot re-feeding, and delayed host
 * notifications (`pausedAt < wallNow`) mathematically immune to offset amplification or Δ
 * over-shift.
 */
import type { PauseStateSnapshot } from "./index.ts";

export type PauseClockHostLike = {
  isPaused?(): boolean;
  getPausedOffsetMs?(now?: number): number;
  getPauseState?(): PauseStateSnapshot;
};

export const DEFAULT_PAUSE_STAGGER_MS = 2500;

let hostProvider: () => PauseClockHostLike | undefined = () => undefined;
let localPaused = false;
let localPausedAt: number | undefined;
let localClosedOffsetMs = 0;
let lastSnapshot: PauseStateSnapshot = {
  paused: false,
  epoch: 0,
  pausedOffsetMs: 0,
  staggerMs: DEFAULT_PAUSE_STAGGER_MS,
  inFlightCount: 0,
  frozenWaiterCount: 0,
  staggering: false,
};

/** Register a lazy host accessor (called once by `daemon-runtime.ts`). */
export function setPauseHostProvider(provider: () => PauseClockHostLike | undefined): void {
  hostProvider = provider ?? (() => undefined);
}

export function getPauseClockHost(): PauseClockHostLike | undefined {
  try {
    return hostProvider();
  } catch {
    return undefined;
  }
}

function finiteOffset(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function readHostOffset(wallNow: number, host?: PauseClockHostLike): number | undefined {
  const source = host ?? getPauseClockHost();
  if (typeof source?.getPausedOffsetMs !== "function") return undefined;
  try {
    return finiteOffset(source.getPausedOffsetMs(wallNow));
  } catch {
    return undefined;
  }
}

/** Cumulative frozen milliseconds as of `wallNow` (host SPI first, local closed+ongoing second). */
export function getPausedOffsetMs(wallNow = Date.now(), host?: PauseClockHostLike): number {
  const fromHost = readHostOffset(wallNow, host);
  if (fromHost !== undefined) return fromHost;
  const ongoing =
    localPaused && localPausedAt !== undefined ? Math.max(0, wallNow - localPausedAt) : 0;
  return localClosedOffsetMs + ongoing;
}

/** `logicalNow(wallNow = baseNow()) => wallNow - Math.max(0, getPausedOffsetMs(wallNow))` */
export function logicalNow(wallNow = Date.now(), host?: PauseClockHostLike): number {
  return wallNow - getPausedOffsetMs(wallNow, host);
}

/** True when the host or local pause bookkeeping reports an active STW pause. */
export function isStwPaused(host?: PauseClockHostLike): boolean {
  const source = host ?? getPauseClockHost();
  if (typeof source?.isPaused === "function") {
    try {
      return Boolean(source.isPaused());
    } catch {
      // Host pause-state failure falls back to local bookkeeping.
    }
  }
  return localPaused;
}

/** Full pause snapshot: host SPI first, normalized local snapshot fallback. */
export function getPauseStateSnapshot(
  wallNow?: number,
  host?: PauseClockHostLike,
): PauseStateSnapshot {
  const source = host ?? getPauseClockHost();
  if (typeof source?.getPauseState === "function") {
    try {
      const reported = source.getPauseState();
      if (reported && typeof reported === "object") return reported;
    } catch {
      // Fall through to local snapshot.
    }
  }
  const at = wallNow ?? Date.now();
  return {
    ...lastSnapshot,
    paused: isStwPaused(source),
    pausedOffsetMs: getPausedOffsetMs(at, source),
    ...(localPaused && localPausedAt !== undefined ? { pausedAt: localPausedAt } : {}),
  };
}

export interface PauseTransition {
  wasPaused: boolean;
  /** True when this notification actually entered or exited a pause (not a duplicate). */
  transitioned: boolean;
  paused: boolean;
  /** Cumulative closed logical-clock offset at the moment of this transition. */
  offsetMs: number;
  /** Milliseconds of logical time frozen by this pause segment (0 on entry / no-op). */
  pauseDurationMs: number;
  /** Effective pause-entry wall clock (set on pause entry, undefined on resume). */
  pausedAt?: number;
  snapshot: PauseStateSnapshot;
}

/**
 * Apply a `ModePolicy.onPauseStateChanged` notification and return the exact frozen duration so
 * downstream timers / TTLs / cooldowns can be shifted by the same delta exactly once.
 *
 * Reads only the EXPLICIT `snapshot.pausedOffsetMs` or the external host SPI — never feeds the
 * locally computed offset back into the closed-offset invariant.
 */
export function applyPauseStateSnapshot(
  snapshot: PauseStateSnapshot,
  wallNow = Date.now(),
  host?: PauseClockHostLike,
): PauseTransition {
  const source = host ?? getPauseClockHost();
  const wasPaused = localPaused;
  const nextPaused = Boolean(snapshot?.paused);
  const reported = finiteOffset(snapshot?.pausedOffsetMs) ?? readHostOffset(wallNow, source);
  let pauseDurationMs = 0;
  let transitioned = false;

  if (nextPaused) {
    const anchorWall =
      (typeof snapshot?.pausedAt === "number" ? snapshot.pausedAt : undefined) ??
      (localPaused ? localPausedAt : undefined) ??
      wallNow;
    const elapsedSinceAnchor = Math.max(0, wallNow - anchorWall);
    if (reported !== undefined) {
      // The reported cumulative offset contains the ongoing segment's elapsed time; subtract it
      // to recover the historical CLOSED offset. Repeated snapshots with growing `reported` yield
      // the same implied closed offset, so amplification is impossible.
      const impliedClosed = Math.max(0, reported - elapsedSinceAnchor);
      if (impliedClosed > localClosedOffsetMs) localClosedOffsetMs = impliedClosed;
    }
    localPaused = true;
    if (localPausedAt === undefined) localPausedAt = anchorWall;
    transitioned = !wasPaused;
  } else {
    const ongoingEnd =
      localPaused && localPausedAt !== undefined
        ? localClosedOffsetMs + Math.max(0, wallNow - localPausedAt)
        : localClosedOffsetMs;
    const cumulative = Math.max(localClosedOffsetMs, reported ?? 0, ongoingEnd);
    pauseDurationMs = Math.max(0, cumulative - localClosedOffsetMs);
    localClosedOffsetMs = cumulative;
    localPaused = false;
    localPausedAt = undefined;
    transitioned = wasPaused || pauseDurationMs > 0;
  }
  const offsetMs = getPausedOffsetMs(wallNow, source);
  lastSnapshot = {
    paused: nextPaused,
    epoch: typeof snapshot?.epoch === "number" ? snapshot.epoch : lastSnapshot.epoch,
    pausedOffsetMs: offsetMs,
    staggerMs:
      typeof snapshot?.staggerMs === "number" && Number.isFinite(snapshot.staggerMs)
        ? Math.max(0, snapshot.staggerMs)
        : DEFAULT_PAUSE_STAGGER_MS,
    inFlightCount: typeof snapshot?.inFlightCount === "number" ? snapshot.inFlightCount : 0,
    frozenWaiterCount:
      typeof snapshot?.frozenWaiterCount === "number" ? snapshot.frozenWaiterCount : 0,
    staggering: snapshot?.staggering === true,
    ...(localPaused && localPausedAt !== undefined ? { pausedAt: localPausedAt } : {}),
    ...(typeof snapshot?.resumedAt === "number" ? { resumedAt: snapshot.resumedAt } : {}),
    ...(typeof snapshot?.reason === "string" ? { reason: snapshot.reason } : {}),
  };

  return {
    wasPaused,
    transitioned,
    paused: nextPaused,
    offsetMs,
    pauseDurationMs,
    ...(localPaused && localPausedAt !== undefined ? { pausedAt: localPausedAt } : {}),
    snapshot: lastSnapshot,
  };
}

/** Wall-clock timestamp at pause entry (host `pausedAt` first, local bookkeeping second). */
export function getPausedAtWall(now = Date.now()): number | undefined {
  const host = getPauseClockHost();
  if (typeof host?.getPauseState === "function") {
    try {
      const state = host.getPauseState();
      if (state?.paused && typeof state.pausedAt === "number") return state.pausedAt;
    } catch {
      // Fall through to local bookkeeping.
    }
  }
  if (localPaused && localPausedAt !== undefined) return localPausedAt;
  const snapshot = getPauseStateSnapshot(now);
  return snapshot.paused && typeof snapshot.pausedAt === "number" ? snapshot.pausedAt : undefined;
}

/** Test-only reset of local pause bookkeeping (never touches a mounted host). */
export function resetPauseClockForTests(): void {
  localPaused = false;
  localPausedAt = undefined;
  localClosedOffsetMs = 0;
  lastSnapshot = {
    paused: false,
    epoch: 0,
    pausedOffsetMs: 0,
    staggerMs: DEFAULT_PAUSE_STAGGER_MS,
    inFlightCount: 0,
    frozenWaiterCount: 0,
    staggering: false,
  };
}
