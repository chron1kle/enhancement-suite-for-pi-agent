/**
 * Pure-mechanism stop-gate overlay controller (single writer on host, readers on workers).
 *
 * Mirrors `stw-pause.ts`: the host process is the authoritative writer of
 * `<sessionGroupDir>/stw-stop.json`; worker processes read it via `statSync`
 * signature checks and fail open to "not stopped" on filesystem anomalies.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { atomicWriteJsonSync } from "./runtime-profile.ts";
import type { StoppedWaitingMode } from "./types.ts";

export const STW_STOP_FILE_NAME = "stw-stop.json";
export const STW_STOP_FILE_ENV = "PI_DELEGATION_STW_STOP_FILE";
export const STW_STOP_POLL_INTERVAL_MS = 250;

export interface StwStopWorkerEntry {
  mode: StoppedWaitingMode;
  requestedAt: number;
  reason?: string;
  epoch: number;
}

export interface StwStopFileState {
  version: 1;
  epoch: number;
  workers: Record<string, StwStopWorkerEntry>;
  updatedAt: number;
  ownerPid: number;
}

export interface StwStopControllerOptions {
  /** Explicit path to the shared stop-gate file (highest precedence after env var). */
  stopFile?: string;
  /** Session group directory used when no explicit stop file is supplied. */
  sessionGroupDir?: string;
  /** Whether this process is the authoritative single writer of `stw-stop.json`. */
  isWriter?: boolean;
  /** Injectable clock (primarily for deterministic tests). */
  now?: () => number;
}

let activeStopController: StwStopController | undefined;

export function setActiveStopController(controller?: StwStopController): void {
  activeStopController = controller;
}

export function getActiveStopController(): StwStopController | undefined {
  return activeStopController;
}

function emptyStopState(): StwStopFileState {
  return {
    version: 1,
    epoch: 0,
    workers: {},
    updatedAt: 0,
    ownerPid: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStopFile(raw: string): StwStopFileState | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const workers: Record<string, StwStopWorkerEntry> = {};
    if (isRecord(parsed.workers)) {
      for (const [name, entry] of Object.entries(parsed.workers)) {
        if (!name || !isRecord(entry)) continue;
        if (entry.mode !== "soft" && entry.mode !== "force") continue;
        if (typeof entry.requestedAt !== "number" || !Number.isFinite(entry.requestedAt)) continue;
        workers[name] = {
          mode: entry.mode,
          requestedAt: entry.requestedAt,
          epoch: typeof entry.epoch === "number" && Number.isFinite(entry.epoch) ? entry.epoch : 0,
          ...(typeof entry.reason === "string" && entry.reason.trim()
            ? { reason: entry.reason.trim() }
            : {}),
        };
      }
    }
    return {
      version: 1,
      epoch: typeof parsed.epoch === "number" && Number.isFinite(parsed.epoch) ? parsed.epoch : 0,
      workers,
      updatedAt:
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
      ownerPid:
        typeof parsed.ownerPid === "number" && Number.isFinite(parsed.ownerPid)
          ? parsed.ownerPid
          : 0,
    };
  } catch {
    // Windows half-written JSON / sharing anomalies fail open to "not stopped".
    return undefined;
  }
}

export class StwStopController {
  readonly stopFile: string;
  private readonly isWriter: boolean;
  private readonly nowMs: () => number;
  private readonly listeners = new Set<() => void>();
  private cachedState: StwStopFileState = emptyStopState();
  private lastStatSig = "";
  private disposed = false;

  constructor(options: StwStopControllerOptions = {}) {
    const envStopFile = process.env[STW_STOP_FILE_ENV]?.trim() || undefined;
    const envGroupDir = process.env.PI_DELEGATION_SESSION_GROUP_DIR?.trim() || undefined;
    const groupDir = options.sessionGroupDir ?? envGroupDir;
    this.stopFile =
      envStopFile ??
      options.stopFile ??
      (groupDir ? join(groupDir, STW_STOP_FILE_NAME) : "");
    this.isWriter = options.isWriter === true;
    this.nowMs = options.now ?? (() => Date.now());
    this.refresh(true);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener failures must never disrupt stop-gate writes.
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    if (getActiveStopController() === this) setActiveStopController(undefined);
  }

  refresh(force = false): StwStopFileState {
    if (!this.stopFile || this.disposed) return this.cachedState;
    try {
      const stat = statSync(this.stopFile);
      const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (!force && sig === this.lastStatSig) return this.cachedState;
      const parsed = parseStopFile(readFileSync(this.stopFile, "utf8"));
      if (parsed) {
        this.cachedState = parsed;
        this.lastStatSig = sig;
      } else {
        this.cachedState = emptyStopState();
        this.lastStatSig = "";
      }
    } catch {
      // In-memory writer state stays authoritative when no file exists yet;
      // readers fail open to empty when the file is missing or unreadable.
      if (!this.isWriter) {
        this.cachedState = emptyStopState();
        this.lastStatSig = "";
      }
    }
    return this.cachedState;
  }

  getWorkerStop(workerName: string): StwStopWorkerEntry | undefined {
    const key = workerName.trim();
    if (!key) return undefined;
    return this.refresh().workers[key];
  }

  isWorkerStopped(workerName: string): boolean {
    return Boolean(this.getWorkerStop(workerName));
  }

  isWorkerForceStopped(workerName: string): boolean {
    return this.getWorkerStop(workerName)?.mode === "force";
  }

  getActiveWorkers(): Record<string, StwStopWorkerEntry> {
    return { ...this.refresh().workers };
  }

  private persist(next: StwStopFileState): void {
    this.cachedState = next;
    this.lastStatSig = "";
    if (!this.stopFile) {
      this.notifyListeners();
      return;
    }
    try {
      atomicWriteJsonSync(this.stopFile, next);
      this.refresh(true);
    } catch {
      // Keep in-memory state updated for same-process enforcement; disk errors are non-fatal.
    }
    this.notifyListeners();
  }

  setWorkerStop(
    workerName: string,
    entry: { mode: StoppedWaitingMode; requestedAt?: number; reason?: string },
  ): StwStopWorkerEntry | undefined {
    const key = workerName.trim();
    if (!this.isWriter || !key) return undefined;
    const prev = this.refresh(true);
    const epoch = prev.epoch + 1;
    const now = this.nowMs();
    const record: StwStopWorkerEntry = {
      mode: entry.mode,
      requestedAt: entry.requestedAt ?? now,
      epoch,
      ...(entry.reason?.trim() ? { reason: entry.reason.trim() } : {}),
    };
    const next: StwStopFileState = {
      version: 1,
      epoch,
      workers: { ...prev.workers, [key]: record },
      updatedAt: now,
      ownerPid: process.pid,
    };
    this.persist(next);
    return record;
  }

  clearWorkerStop(workerName: string): boolean {
    const key = workerName.trim();
    if (!this.isWriter || !key) return false;
    const prev = this.refresh(true);
    if (!(key in prev.workers)) return false;
    const nextWorkers = { ...prev.workers };
    delete nextWorkers[key];
    const next: StwStopFileState = {
      version: 1,
      epoch: prev.epoch + 1,
      workers: nextWorkers,
      updatedAt: this.nowMs(),
      ownerPid: process.pid,
    };
    this.persist(next);
    return true;
  }

  clearAll(): void {
    if (!this.isWriter) return;
    const prev = this.refresh(true);
    if (Object.keys(prev.workers).length === 0) return;
    this.persist({
      version: 1,
      epoch: prev.epoch + 1,
      workers: {},
      updatedAt: this.nowMs(),
      ownerPid: process.pid,
    });
  }
}

export interface RegisterWorkerForceStopHookOptions {
  workerName: string;
  stopController?: StwStopController;
}

/**
 * Register the worker-side force-stop `tool_call` interceptor.
 *
 * Call this FIRST during worker extension initialization so Pi's short-circuiting
 * `emitToolCall` runner executes it before any other `tool_call` hook. Returning
 * `{ block: true, reason, terminate: true }` preserves 100% `tool_use / tool_result`
 * pairing and terminates the agent loop immediately after the current tool batch.
 */
export function registerWorkerForceStopHook(
  pi: ExtensionAPI,
  options: RegisterWorkerForceStopHookOptions,
): void {
  const resolveController = (): StwStopController | undefined =>
    options.stopController ?? getActiveStopController();
  pi.on("tool_call", () => {
    const controller = resolveController();
    const workerName = options.workerName.trim();
    if (!controller || !workerName) return undefined;
    const entry = controller.getWorkerStop(workerName);
    if (!entry || entry.mode !== "force") return undefined;
    return {
      block: true,
      reason: `[FORCE_STOPPED] ${entry.reason ?? "Hard stop requested via /stop force; awaiting steer or /stop clear."}`,
      terminate: true,
    };
  });
}
