import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeSessionPathKey } from "./session-storage.ts";
import { asSessionManagerLike } from "./host-compat.ts";
import type {
  DelegationLiveState,
  DelegationLiveWorkerTelemetry,
  DelegationModeState,
  PersistedDelegationState,
  TaskRecord,
  TaskStatus,
  WorkerBinding,
  WorkerContextUsage,
  WorkerStatus,
} from "./types.ts";

export const DEFAULT_STATE_ENTRY_TYPE = "delegation-state";
export const SPEC_GOAL_MAX_LENGTH = 400;
export const SPEC_SCOPE_MAX_LENGTH = 600;
export const SPEC_SCOPE_TRUNCATION_SUFFIX = "...[truncated, full prompt in worker session]";
export const SPEC_ACCEPTANCE_MAX_ITEMS = 12;
export const SPEC_ACCEPTANCE_ITEM_MAX_LENGTH = 240;
export const SPEC_ACCEPTANCE_TOTAL_MAX_LENGTH = 1500;
export const SPEC_CONSTRAINTS_MAX_ITEMS = 12;
export const SPEC_CONSTRAINTS_ITEM_MAX_LENGTH = 240;
export const SPEC_CONSTRAINTS_TOTAL_MAX_LENGTH = 1000;
export const LAST_ASSISTANT_TEXT_MAX_LENGTH = 500;
export const LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX = "...[truncated, full output in worker session]";
export const MAX_PERSISTED_TERMINAL_TASKS = 30;
/** In-memory cap for terminal tasks (keeps runtime memory bounded on long-lived sessions). */
export const MAX_IN_MEMORY_TERMINAL_TASKS = 100;
export const DEFAULT_STRUCTURAL_COALESCE_MS = 200;
export const DEFAULT_LIVE_TELEMETRY_THROTTLE_MS = 1_000;
export const LIVE_TELEMETRY_FILE_SUFFIX = ".delegation-live.json";
/** Non-file key used when a reload latch is armed without a resolvable session path. */
const RELOAD_LATCH_ANONYMOUS_KEY = "\u0000reload-window";

const ONLINE_EQUIVALENT_STATUSES = new Set<string>([
  "starting",
  "waiting_llm",
  "running_tool",
  "pending_idle",
  "idle",
  "waiting_ask_tool",
]);

const VALID_LIFECYCLES = new Set(["active", "suspended", "discarded"]);
const VALID_OFFLINE_REASONS = new Set([
  "unbound",
  "suspended",
  "discarded",
  "crashed",
  "legacy_incompatible",
  "shutdown",
]);
const TERMINAL_TASK_STATUSES = new Set([
  "SETTLED",
  "BLOCKED",
  "NEED_DECISION",
  "FAILED",
  "ABORTED",
]);

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Derive `<sessionDir>/<sessionStem>.delegation-live.json` from a main session `.jsonl` path.
 * Returns `undefined` for in-memory sessions with no `sessionFile`.
 */
export function deriveLiveTelemetryPath(sessionFile?: string): string | undefined {
  const normalized = normalizeOptionalString(sessionFile);
  if (!normalized) return undefined;
  if (normalized.toLowerCase().endsWith(".jsonl")) {
    return `${normalized.slice(0, -".jsonl".length)}${LIVE_TELEMETRY_FILE_SUFFIX}`;
  }
  return `${normalized}${LIVE_TELEMETRY_FILE_SUFFIX}`;
}

export interface LiveAtomicWriteFsOps {
  mkdirSync?: typeof mkdirSync;
  writeFileSync?: typeof writeFileSync;
  renameSync?: typeof renameSync;
  existsSync?: typeof existsSync;
  unlinkSync?: typeof unlinkSync;
}

/**
 * Atomically overwrite a live telemetry sidecar file via a sibling `.tmp.<pid>.<rand>`
 * file + `renameSync`, safely retrying / falling back to direct overwrite on Windows
 * `EPERM`/`EACCES` lock errors and always removing any residual temp file.
 */
export function writeLiveTelemetryAtomicSync(
  targetPath: string,
  payload: DelegationLiveState,
  fsOps: LiveAtomicWriteFsOps = {},
): void {
  const mkdirFn = fsOps.mkdirSync ?? mkdirSync;
  const writeFn = fsOps.writeFileSync ?? writeFileSync;
  const renameFn = fsOps.renameSync ?? renameSync;
  const existsFn = fsOps.existsSync ?? existsSync;
  const unlinkFn = fsOps.unlinkSync ?? unlinkSync;

  mkdirFn(dirname(targetPath), { recursive: true });
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const rand = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  try {
    writeFn(tmpPath, json, "utf8");
    try {
      renameFn(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EACCES") {
        let renamed = false;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            renameFn(tmpPath, targetPath);
            renamed = true;
            break;
          } catch (retryErr) {
            const retryCode = (retryErr as NodeJS.ErrnoException | undefined)?.code;
            if (retryCode !== "EPERM" && retryCode !== "EACCES") throw retryErr;
          }
        }
        if (!renamed) {
          writeFn(targetPath, json, "utf8");
        }
      } else {
        throw renameErr;
      }
    }
  } finally {
    try {
      if (existsFn(tmpPath)) unlinkFn(tmpPath);
    } catch {
      // Best-effort cleanup of residual temp file.
    }
  }
}

/**
 * Asynchronously and atomically overwrite a live telemetry sidecar file via a sibling
 * `.tmp.<pid>.<rand>` file + `rename`, retrying / falling back on Windows `EPERM`/`EACCES`
 * and always cleaning up residual temp files.
 */
export async function writeLiveTelemetryAtomic(
  targetPath: string,
  payload: DelegationLiveState,
  isStale?: () => boolean,
): Promise<void> {
  if (isStale?.()) return;
  await mkdir(dirname(targetPath), { recursive: true });
  if (isStale?.()) return;
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const rand = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  try {
    await writeFile(tmpPath, json, "utf8");
    if (isStale?.()) return;
    try {
      await rename(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EACCES") {
        let renamed = false;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (isStale?.()) return;
          try {
            await rename(tmpPath, targetPath);
            renamed = true;
            break;
          } catch (retryErr) {
            const retryCode = (retryErr as NodeJS.ErrnoException | undefined)?.code;
            if (retryCode !== "EPERM" && retryCode !== "EACCES") throw retryErr;
          }
        }
        if (!renamed && !isStale?.()) {
          await writeFile(targetPath, json, "utf8");
        }
      } else {
        throw renameErr;
      }
    }
  } finally {
    try {
      await unlink(tmpPath);
    } catch {
      // Best-effort cleanup of residual temp file.
    }
  }
}

function nowMode(enabled = false, epoch = 0): DelegationModeState {
  return { enabled, epoch, updatedAt: Date.now() };
}

function emptyState(): PersistedDelegationState {
  return {
    mode: nowMode(false, 0),
    workers: {},
    tasks: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function truncateWithSuffix(value: string, maxLength: number, suffix: string): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  if (maxLength <= suffix.length) {
    let end = maxLength;
    if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1))) {
      end -= 1;
    }
    return value.slice(0, end);
  }
  let headLength = maxLength - suffix.length;
  if (headLength > 0 && isHighSurrogate(value.charCodeAt(headLength - 1))) {
    headLength -= 1;
  }
  return `${value.slice(0, headLength)}${suffix}`;
}

function slimSpecStringArray(
  rawItems: readonly unknown[],
  maxItems: number,
  maxItemLength: number,
  maxTotalLength: number,
  suffix: string,
): string[] {
  const kept: string[] = [];
  let usedChars = 0;
  for (const raw of rawItems) {
    if (kept.length >= maxItems) break;
    if (typeof raw !== "string") continue;
    const item = truncateWithSuffix(raw, maxItemLength, suffix);
    const remaining = maxTotalLength - usedChars;
    if (remaining <= 0) break;
    if (item.length <= remaining) {
      kept.push(item);
      usedChars += item.length;
    } else {
      if (kept.length > 0 && remaining <= suffix.length) break;
      const clipped = truncateWithSuffix(item, remaining, suffix);
      if (!clipped) break;
      kept.push(clipped);
      usedChars += clipped.length;
      break;
    }
  }
  return kept;
}

function taskRecencyTimestamp(task: TaskRecord): number {
  if (typeof task.settledAt === "number" && Number.isFinite(task.settledAt)) return task.settledAt;
  if (typeof task.stateUpdatedAt === "number" && Number.isFinite(task.stateUpdatedAt)) {
    return task.stateUpdatedAt;
  }
  if (typeof task.dispatchedAt === "number" && Number.isFinite(task.dispatchedAt)) {
    return task.dispatchedAt;
  }
  return 0;
}

function sanitizeContextUsage(raw: Record<string, unknown>): WorkerContextUsage {
  const usedTokens = Math.max(0, Math.round(raw.usedTokens as number));
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
  const usage: WorkerContextUsage = { usedTokens, updatedAt };
  if (
    typeof raw.contextWindow === "number" &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0
  ) {
    usage.contextWindow = Math.round(raw.contextWindow);
  }
  if (typeof raw.percent === "number" && Number.isFinite(raw.percent) && raw.percent >= 0) {
    usage.percent = raw.percent;
  }
  if (raw.estimated === true) {
    usage.estimated = true;
  }
  return usage;
}

/**
 * Build a slimmed deep clone of `state` suitable for persisting to a `delegation-state`
 * custom entry:
 * - Truncates `TaskRecord.spec.goal` (<= 400), `spec.scope` (<= 600),
 *   `spec.acceptance` (<= 12 items, <= 240/item, <= 1500 total), and
 *   `spec.constraints` (<= 12 items, <= 240/item, <= 1000 total)
 * - Truncates `TaskRecord.lastAssistantText` to <= 500 chars (including truncation suffix)
 * - Keeps all non-terminal tasks plus at most the 30 most recent terminal tasks
 * - Strips `capabilityBook` and `tools` from `discarded` worker records
 * Never mutates the in-memory runtime state.
 */
export function buildPersistedDelegationState(
  state: PersistedDelegationState,
): PersistedDelegationState {
  const mode: DelegationModeState = isRecord(state.mode) ? { ...state.mode } : nowMode(false, 0);
  const workers: Record<string, WorkerBinding> = {};
  if (isRecord(state.workers)) {
    for (const [name, worker] of Object.entries(state.workers)) {
      if (!isRecord(worker)) {
        workers[name] = worker;
        continue;
      }
      if (worker.lifecycle === "discarded" || (worker.lifecycle as string) === "retired") {
        const copy = { ...worker } as WorkerBinding;
        delete copy.capabilityBook;
        delete (copy as unknown as Record<string, unknown>).tools;
        workers[name] = copy;
      } else {
        workers[name] = { ...worker } as WorkerBinding;
      }
    }
  }

  const rawTasks = isRecord(state.tasks) ? (state.tasks as Record<string, TaskRecord>) : {};
  const entries = Object.entries(rawTasks);

  const terminalEntries: Array<{ taskId: string; recency: number; order: number }> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const [taskId, task] = entries[i]!;
    if (isRecord(task) && typeof task.status === "string" && TERMINAL_TASK_STATUSES.has(task.status)) {
      terminalEntries.push({
        taskId,
        recency: taskRecencyTimestamp(task as TaskRecord),
        order: i,
      });
    }
  }

  let keptTerminalIds: Set<string> | undefined;
  if (terminalEntries.length > MAX_PERSISTED_TERMINAL_TASKS) {
    terminalEntries.sort((a, b) => b.recency - a.recency || b.order - a.order);
    keptTerminalIds = new Set(
      terminalEntries.slice(0, MAX_PERSISTED_TERMINAL_TASKS).map((item) => item.taskId),
    );
  }

  const prunedTasks: Record<string, TaskRecord> = {};
  for (const [taskId, task] of entries) {
    if (!isRecord(task)) continue;
    const isTerminal = typeof task.status === "string" && TERMINAL_TASK_STATUSES.has(task.status);
    if (isTerminal && keptTerminalIds && !keptTerminalIds.has(taskId)) continue;

    let nextSpec = task.spec;
    if (isRecord(task.spec)) {
      const specCopy = { ...task.spec };
      if (typeof specCopy.goal === "string") {
        specCopy.goal = truncateWithSuffix(
          specCopy.goal,
          SPEC_GOAL_MAX_LENGTH,
          SPEC_SCOPE_TRUNCATION_SUFFIX,
        );
      }
      if (typeof specCopy.scope === "string") {
        specCopy.scope = truncateWithSuffix(
          specCopy.scope,
          SPEC_SCOPE_MAX_LENGTH,
          SPEC_SCOPE_TRUNCATION_SUFFIX,
        );
      }
      if (Array.isArray(specCopy.acceptance)) {
        specCopy.acceptance = slimSpecStringArray(
          specCopy.acceptance,
          SPEC_ACCEPTANCE_MAX_ITEMS,
          SPEC_ACCEPTANCE_ITEM_MAX_LENGTH,
          SPEC_ACCEPTANCE_TOTAL_MAX_LENGTH,
          SPEC_SCOPE_TRUNCATION_SUFFIX,
        );
      }
      if (Array.isArray(specCopy.constraints)) {
        specCopy.constraints = slimSpecStringArray(
          specCopy.constraints,
          SPEC_CONSTRAINTS_MAX_ITEMS,
          SPEC_CONSTRAINTS_ITEM_MAX_LENGTH,
          SPEC_CONSTRAINTS_TOTAL_MAX_LENGTH,
          SPEC_SCOPE_TRUNCATION_SUFFIX,
        );
      }
      nextSpec = specCopy as TaskRecord["spec"];
    }
    const nextTask: TaskRecord = {
      ...(task as TaskRecord),
      spec: nextSpec,
      ...(typeof task.lastAssistantText === "string"
        ? {
            lastAssistantText: truncateWithSuffix(
              task.lastAssistantText,
              LAST_ASSISTANT_TEXT_MAX_LENGTH,
              LAST_ASSISTANT_TEXT_TRUNCATION_SUFFIX,
            ),
          }
        : {}),
    };
    prunedTasks[taskId] = nextTask;
  }

  return {
    ...state,
    mode,
    workers,
    tasks: prunedTasks,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  const t = typeof value;
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value) ? String(value) : "null";
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ",";
      const item = value[i];
      out += item === undefined || typeof item === "function" || typeof item === "symbol"
        ? "null"
        : stableStringify(item);
    }
    return `${out}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    let out = "{";
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const next = obj[key];
      if (next === undefined || typeof next === "function" || typeof next === "symbol") continue;
      if (!first) out += ",";
      first = false;
      out += `${JSON.stringify(key)}:${stableStringify(next)}`;
    }
    return `${out}}`;
  }
  return "null";
}

/**
 * Compute a deterministic structural fingerprint of a delegation state snapshot.
 * Masks high-frequency telemetry and timestamp jitter (`contextUsage`, `accumulatedWorkMs`,
 * `lastLlmReplyAt`, `messageCount`, `lastSeen`, `stateUpdatedAt`, `mode.updatedAt`,
 * `task.stateUpdatedAt`) and normalizes online non-error `worker.status` flips
 * (`starting | waiting_llm | running_tool | pending_idle | idle | waiting_ask_tool` -> `"online"`),
 * while preserving `lifecycle`, `status === "error" | "offline"`, `lastError`, `offlineReason`,
 * model/thinking fields, `remoteSessionId`, `children`, `lastProcessedOutputKey`, `mode`,
 * worker membership, and task membership/status transitions.
 */
export function computeDelegationStateFingerprint(state: PersistedDelegationState): string {
  const mode: Record<string, unknown> = isRecord(state.mode) ? { ...state.mode } : {};
  delete mode.updatedAt;

  const workers: Record<string, unknown> = {};
  if (isRecord(state.workers)) {
    for (const [name, rawWorker] of Object.entries(state.workers)) {
      if (!isRecord(rawWorker)) {
        workers[name] = rawWorker;
        continue;
      }
      const workerCopy: Record<string, unknown> = { ...rawWorker };
      delete workerCopy.lastSeen;
      delete workerCopy.stateUpdatedAt;
      delete workerCopy.statusEnteredAt;
      delete workerCopy.contextUsage;
      delete workerCopy.accumulatedWorkMs;
      delete workerCopy.lastLlmReplyAt;
      delete workerCopy.lastMessagePreview;
      delete workerCopy.lastMessageAt;
      delete workerCopy.messageCount;
      if (typeof workerCopy.status === "string" && ONLINE_EQUIVALENT_STATUSES.has(workerCopy.status)) {
        workerCopy.status = "online";
      }
      if (
        (workerCopy.lifecycle === "discarded" || workerCopy.lifecycle === "retired") &&
        Array.isArray(workerCopy.tools) &&
        workerCopy.tools.length === 0
      ) {
        delete workerCopy.tools;
      }
      workers[name] = workerCopy;
    }
  }

  const tasks: Record<string, unknown> = {};
  if (isRecord(state.tasks)) {
    for (const [taskId, rawTask] of Object.entries(state.tasks)) {
      if (!isRecord(rawTask)) {
        tasks[taskId] = rawTask;
        continue;
      }
      const taskCopy: Record<string, unknown> = { ...rawTask };
      delete taskCopy.stateUpdatedAt;
      tasks[taskId] = taskCopy;
    }
  }

  return stableStringify({ mode, workers, tasks });
}

export interface DelegationStateStoreOptions {
  ledgerPath?: string;
  stateEntryType?: string;
  normalizeModelId?: (model?: string) => string | undefined;
  rootActor?: string;
  sessionId?: string;
  sessionFile?: string;
  structuralCoalesceMs?: number;
  liveThrottleMs?: number;
}

export class DelegationStateStore {
  private state: PersistedDelegationState = emptyState();
  private lastPersistedFingerprint: string | undefined;
  private structuralCooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private structuralPendingDirty = false;
  private structuralWriteSuppressionDepth = 0;
  /**
   * Path-keyed latch for a same-file in-place reload window. Unlike the scoped
   * depth counter this survives across hooks: it is armed at
   * `session_before_switch` and released only at `session_start` (new runtime),
   * or when the old session is observed to still be active after a cancelled
   * switch. Every structural write path consults it, so no async callback can
   * append a stale entry to the freshly rewritten JSONL in the two-hook gap.
   */
  private reloadSuppressionSessionKey: string | undefined;
  private readonly structuralCoalesceMs: number;
  private readonly liveThrottleMs: number;
  private sessionId?: string;
  private sessionFile?: string;
  private liveWriteTimer: ReturnType<typeof setTimeout> | undefined;
  private livePendingDirty = false;
  private liveWriteInFlight = false;
  private liveWritePending = false;
  private liveWriteEpoch = 0;
  private liveWriteChain: Promise<void> = Promise.resolve();
  private lastLiveWriteAt: number | undefined;
  private lastLiveFingerprint: string | undefined;
  /** Read-only secondary lease mode: suppresses both structural and live disk writes. */
  private sessionWritable = true;
  private readonly ledgerPath?: string;
  private stateEntryType: string;
  private normalizeModelId?: (model?: string) => string | undefined;
  private rootActor: string;

  constructor(
    private readonly pi: ExtensionAPI,
    ledgerPathOrOptions?: string | DelegationStateStoreOptions,
  ) {
    const opts: DelegationStateStoreOptions =
      typeof ledgerPathOrOptions === "string"
        ? { ledgerPath: ledgerPathOrOptions }
        : ledgerPathOrOptions ?? {};
    this.ledgerPath = opts.ledgerPath?.trim() ? opts.ledgerPath.trim() : undefined;
    this.stateEntryType = opts.stateEntryType?.trim() || DEFAULT_STATE_ENTRY_TYPE;
    this.normalizeModelId = opts.normalizeModelId;
    this.rootActor = opts.rootActor?.trim() || "proxy";
    this.sessionId = normalizeOptionalString(opts.sessionId);
    this.sessionFile = normalizeOptionalString(opts.sessionFile);
    this.structuralCoalesceMs =
      typeof opts.structuralCoalesceMs === "number" &&
      Number.isFinite(opts.structuralCoalesceMs) &&
      opts.structuralCoalesceMs >= 0
        ? Math.floor(opts.structuralCoalesceMs)
        : DEFAULT_STRUCTURAL_COALESCE_MS;
    this.liveThrottleMs =
      typeof opts.liveThrottleMs === "number" &&
      Number.isFinite(opts.liveThrottleMs) &&
      opts.liveThrottleMs >= 0
        ? Math.floor(opts.liveThrottleMs)
        : DEFAULT_LIVE_TELEMETRY_THROTTLE_MS;
  }

  setSessionWritable(writable: boolean): void {
    this.sessionWritable = writable;
    if (!writable) {
      this.liveWriteEpoch += 1;
      this.liveWritePending = false;
      this.clearStructuralTimer();
      this.clearLiveTimer();
    }
  }

  isSessionWritable(): boolean {
    return this.sessionWritable;
  }

  setStateEntryType(entryType?: string): void {
    this.stateEntryType = entryType?.trim() || DEFAULT_STATE_ENTRY_TYPE;
  }

  setNormalizeModelId(fn?: (model?: string) => string | undefined): void {
    this.normalizeModelId = fn;
  }

  setRootActor(rootActor?: string): void {
    this.rootActor = rootActor?.trim() || "proxy";
  }

  setSessionContext(sessionId?: string, sessionFile?: string): void {
    const nextId = normalizeOptionalString(sessionId);
    const nextFile = normalizeOptionalString(sessionFile);
    if (nextId === this.sessionId && nextFile === this.sessionFile) return;
    const fileChanged = nextFile !== this.sessionFile;
    this.sessionId = nextId;
    this.sessionFile = nextFile;
    if (fileChanged) {
      this.clearLiveTimer();
      this.liveWriteEpoch += 1;
      this.liveWritePending = false;
      this.lastLiveFingerprint = undefined;
      this.lastLiveWriteAt = undefined;
      if (nextFile && Object.keys(this.state.workers).length > 0) {
        this.livePendingDirty = true;
      } else {
        this.livePendingDirty = false;
      }
    }
  }

  getLiveTelemetryPath(): string | undefined {
    return deriveLiveTelemetryPath(this.sessionFile);
  }

  private clearStructuralTimer(): void {
    if (this.structuralCooldownTimer) {
      clearTimeout(this.structuralCooldownTimer);
      this.structuralCooldownTimer = undefined;
    }
  }

  /** Number of active structural-write suppression scopes (nested safe). */
  getStructuralWriteSuppressionDepth(): number {
    return this.structuralWriteSuppressionDepth;
  }

  /**
   * Drop a pending trailing-edge structural write without touching the JSONL or
   * the persisted fingerprint. Used before a same-file in-place reload so the old
   * SessionManager cannot append a stale branch entry to the freshly rewritten file.
   */
  cancelPendingStructuralWrite(): void {
    // Only disarm the trailing-edge timer so it cannot fire an appendEntry into a
    // freshly rewritten session file. Keep the dirty marker: if another extension
    // cancels the switch, a later non-suppressed flushSync() must still persist the
    // in-memory state (see flushSync's fingerprint check).
    this.clearStructuralTimer();
  }

  /**
   * Run `fn` with structural JSONL writes suppressed. The store keeps updating
   * in-memory state and the live sidecar, but never calls `pi.appendEntry` and
   * never advances `lastPersistedFingerprint` while suppressed. Scopes may nest.
   */
  async withStructuralWritesSuppressed<T>(fn: () => Promise<T> | T): Promise<T> {
    this.structuralWriteSuppressionDepth += 1;
    try {
      return await fn();
    } finally {
      this.structuralWriteSuppressionDepth = Math.max(
        0,
        this.structuralWriteSuppressionDepth - 1,
      );
    }
  }

  /** Hard reset on a fresh session start so normal structural writes resume. */
  resetStructuralWritesSuppression(): void {
    this.structuralWriteSuppressionDepth = 0;
    this.reloadSuppressionSessionKey = undefined;
  }

  /**
   * Arm the persistent reload latch for a same-file in-place reload. Keyed by
   * normalized session file path so repeated hook events with different object
   * shapes are idempotent. The trailing-edge timer is disarmed immediately;
   * the latch itself carries the window until session_start clears it.
   */
  suppressStructuralWritesForReload(sessionFile?: string): void {
    const file = sessionFile ?? this.sessionFile;
    this.reloadSuppressionSessionKey =
      typeof file === "string" && file.trim().length > 0
        ? normalizeSessionPathKey(file)
        : RELOAD_LATCH_ANONYMOUS_KEY;
    this.cancelPendingStructuralWrite();
  }

  /** True while a persistent reload latch is armed for the given session file. */
  isStructuralWritesSuppressedForReload(sessionFile?: string): boolean {
    if (!this.reloadSuppressionSessionKey) return false;
    if (sessionFile === undefined) return true;
    return normalizeSessionPathKey(sessionFile) === this.reloadSuppressionSessionKey;
  }

  /**
   * Release the reload latch when the old session turns out to still be active
   * (a switch cancelled by another extension) or when a different file is being
   * opened. With no path argument the latch is cleared unconditionally.
   */
  clearStructuralWritesSuppressionForReload(sessionFile?: string): void {
    if (sessionFile === undefined || this.isStructuralWritesSuppressedForReload(sessionFile)) {
      this.reloadSuppressionSessionKey = undefined;
    }
  }

  /** Scope depth OR the persistent cross-hook reload latch. */
  private isStructuralWriteSuppressedNow(): boolean {
    return (
      this.structuralWriteSuppressionDepth > 0 || this.reloadSuppressionSessionKey !== undefined
    );
  }

  private clearLiveTimer(): void {
    if (this.liveWriteTimer) {
      clearTimeout(this.liveWriteTimer);
      this.liveWriteTimer = undefined;
    }
  }

  private buildLiveTelemetrySnapshot(now = Date.now()): DelegationLiveState {
    const workers: Record<string, DelegationLiveWorkerTelemetry> = {};
    for (const [name, worker] of Object.entries(this.state.workers)) {
      const entry: DelegationLiveWorkerTelemetry = {
        status: worker.status,
        stateUpdatedAt: worker.stateUpdatedAt,
        lastSeen: worker.lastSeen,
      };
      if (worker.messageCount !== undefined) entry.messageCount = worker.messageCount;
      if (worker.contextUsage !== undefined) entry.contextUsage = { ...worker.contextUsage };
      if (worker.accumulatedWorkMs !== undefined) entry.accumulatedWorkMs = worker.accumulatedWorkMs;
      if (worker.lastLlmReplyAt !== undefined) entry.lastLlmReplyAt = worker.lastLlmReplyAt;
      workers[name] = entry;
    }
    return {
      version: 1,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      updatedAt: now,
      workers,
    };
  }

  private computeLiveTelemetryFingerprint(payload: {
    sessionId?: string;
    workers: unknown;
  }): string {
    return stableStringify({
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      workers: payload.workers,
    });
  }

  private writeLiveTelemetryNow(
    livePath: string,
    payload: DelegationLiveState,
    fingerprint: string,
  ): void {
    if (!this.sessionWritable) return;
    try {
      this.liveWriteEpoch += 1;
      this.liveWritePending = false;
      writeLiveTelemetryAtomicSync(livePath, payload);
      this.lastLiveWriteAt = Date.now();
      this.lastLiveFingerprint = fingerprint;
      this.livePendingDirty = false;
    } catch {
      // Best-effort telemetry write; never crash host event loop.
    }
  }

  private enqueueLiveWrite(): void {
    if (!this.sessionWritable) return;
    this.liveWritePending = true;
    if (this.liveWriteInFlight) return;
    this.liveWriteInFlight = true;
    this.liveWriteChain = this.liveWriteChain
      .then(async () => {
        // Yield one microtask so synchronous bursts ending in flushLiveSync()/dispose()
        // cancel this async write before any filesystem call touches disk.
        await Promise.resolve();
        while (this.liveWritePending && this.livePendingDirty && this.sessionWritable) {
          this.liveWritePending = false;
          const livePath = this.getLiveTelemetryPath();
          if (!livePath) {
            this.livePendingDirty = false;
            return;
          }
          const payload = this.buildLiveTelemetrySnapshot();
          const fingerprint = this.computeLiveTelemetryFingerprint(payload);
          if (fingerprint === this.lastLiveFingerprint) {
            this.livePendingDirty = false;
            continue;
          }
          const epoch = this.liveWriteEpoch;
          try {
            await writeLiveTelemetryAtomic(
              livePath,
              payload,
              () => !this.sessionWritable || epoch !== this.liveWriteEpoch,
            );
            if (epoch === this.liveWriteEpoch) {
              this.lastLiveWriteAt = Date.now();
              this.lastLiveFingerprint = fingerprint;
              this.livePendingDirty = false;
            }
          } catch {
            // Best-effort async telemetry write; never crash host event loop.
          }
        }
      })
      .finally(() => {
        this.liveWriteInFlight = false;
      });
  }

  /** Test/teardown helper: wait for any queued async live sidecar writes to finish. */
  async waitForPendingLiveWrites(): Promise<void> {
    while (this.liveWriteInFlight) {
      await this.liveWriteChain;
    }
    await this.liveWriteChain;
  }

  private maybeScheduleLiveWrite(): void {
    if (!this.sessionWritable) return;
    const livePath = this.getLiveTelemetryPath();
    if (!livePath) return;
    const now = Date.now();
    const payload = this.buildLiveTelemetrySnapshot(now);
    const fingerprint = this.computeLiveTelemetryFingerprint(payload);
    if (fingerprint === this.lastLiveFingerprint) {
      this.livePendingDirty = false;
      return;
    }
    this.livePendingDirty = true;

    const elapsed = this.lastLiveWriteAt !== undefined ? now - this.lastLiveWriteAt : this.liveThrottleMs;
    if (this.liveThrottleMs <= 0 || elapsed >= this.liveThrottleMs) {
      this.clearLiveTimer();
      this.enqueueLiveWrite();
      return;
    }

    if (!this.liveWriteTimer) {
      const delay = Math.max(1, this.liveThrottleMs - elapsed);
      this.liveWriteTimer = setTimeout(() => {
        this.liveWriteTimer = undefined;
        if (!this.livePendingDirty || !this.sessionWritable) return;
        this.enqueueLiveWrite();
      }, delay);
      this.liveWriteTimer.unref?.();
    }
  }

  flushLiveSync(): void {
    this.clearLiveTimer();
    if (!this.sessionWritable || !this.livePendingDirty) return;
    const livePath = this.getLiveTelemetryPath();
    if (!livePath) {
      this.livePendingDirty = false;
      return;
    }
    const payload = this.buildLiveTelemetrySnapshot();
    const fingerprint = this.computeLiveTelemetryFingerprint(payload);
    this.writeLiveTelemetryNow(livePath, payload, fingerprint);
  }

  private writeStructuralEntryNow(): boolean {
    if (!this.sessionWritable || this.isStructuralWriteSuppressedNow()) return false;
    const persisted = buildPersistedDelegationState(this.state);
    const nextFingerprint = computeDelegationStateFingerprint(persisted);
    if (nextFingerprint === this.lastPersistedFingerprint) {
      this.structuralPendingDirty = false;
      return false;
    }
    const now = Date.now();
    this.state.mode.updatedAt = now;
    persisted.mode.updatedAt = now;
    this.pi.appendEntry(this.stateEntryType, persisted);
    this.lastPersistedFingerprint = nextFingerprint;
    this.structuralPendingDirty = false;
    return true;
  }

  private startStructuralCooldownWindow(): void {
    if (this.structuralCoalesceMs <= 0) return;
    this.clearStructuralTimer();
    this.structuralCooldownTimer = setTimeout(() => {
      this.structuralCooldownTimer = undefined;
      if (this.structuralPendingDirty) {
        // Never clear the dirty marker before the write: writeStructuralEntryNow()
        // early-returns while suppression is active and leaves the marker set so a
        // cancelled switch can still flush the state later.
        this.writeStructuralEntryNow();
      }
    }, this.structuralCoalesceMs);
    this.structuralCooldownTimer.unref?.();
  }

  /**
   * Immediately flush any pending trailing-edge structural write and pending live
   * telemetry sidecar write, clearing active timers.
   */
  flushSync(): void {
    this.clearStructuralTimer();
    if (!this.isStructuralWriteSuppressedNow()) {
      // writeStructuralEntryNow() is a no-op when the fingerprint already matches,
      // so calling it unconditionally covers both the explicit dirty marker and a
      // stale fingerprint left behind by a cancelled same-file switch.
      this.writeStructuralEntryNow();
    }
    this.flushLiveSync();
  }

  dispose(): void {
    this.flushSync();
  }

  /**
   * Silent teardown for host replacement on /reload: clears pending timers and flushes
   * the live sidecar file without calling `pi.appendEntry` on a possibly invalidated runtime.
   */
  disposeSilently(): void {
    this.clearStructuralTimer();
    this.structuralPendingDirty = false;
    this.flushLiveSync();
  }

  private mergeLiveTelemetryFromDisk(livePath: string | undefined): void {
    this.lastLiveFingerprint = undefined;
    if (!livePath || !existsSync(livePath)) return;
    try {
      const raw = readFileSync(livePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      if (parsed.version !== undefined && parsed.version !== 1) return;
      const sidecarSessionId = normalizeOptionalString(parsed.sessionId);
      if (sidecarSessionId && this.sessionId && sidecarSessionId !== this.sessionId) {
        return;
      }
      if (!isRecord(parsed.workers)) return;
      this.lastLiveFingerprint = this.computeLiveTelemetryFingerprint({
        sessionId: sidecarSessionId,
        workers: parsed.workers,
      });

      for (const [name, worker] of Object.entries(this.state.workers)) {
        const live = parsed.workers[name];
        if (!isRecord(live)) continue;

        if (
          typeof live.accumulatedWorkMs === "number" &&
          Number.isFinite(live.accumulatedWorkMs) &&
          live.accumulatedWorkMs >= 0
        ) {
          const current =
            typeof worker.accumulatedWorkMs === "number" &&
            Number.isFinite(worker.accumulatedWorkMs) &&
            worker.accumulatedWorkMs >= 0
              ? worker.accumulatedWorkMs
              : 0;
          worker.accumulatedWorkMs = Math.max(current, Math.floor(live.accumulatedWorkMs));
        }

        if (typeof live.lastLlmReplyAt === "number" && Number.isFinite(live.lastLlmReplyAt)) {
          if (
            typeof worker.lastLlmReplyAt !== "number" ||
            !Number.isFinite(worker.lastLlmReplyAt) ||
            live.lastLlmReplyAt > worker.lastLlmReplyAt
          ) {
            worker.lastLlmReplyAt = live.lastLlmReplyAt;
          }
        }

        if (
          isRecord(live.contextUsage) &&
          typeof live.contextUsage.usedTokens === "number" &&
          Number.isFinite(live.contextUsage.usedTokens) &&
          live.contextUsage.usedTokens >= 0
        ) {
          const liveUpdatedAt =
            typeof live.contextUsage.updatedAt === "number" &&
            Number.isFinite(live.contextUsage.updatedAt)
              ? live.contextUsage.updatedAt
              : 0;
          const curUpdatedAt =
            isRecord(worker.contextUsage) &&
            typeof worker.contextUsage.updatedAt === "number" &&
            Number.isFinite(worker.contextUsage.updatedAt)
              ? worker.contextUsage.updatedAt
              : -1;
          if (!isRecord(worker.contextUsage) || liveUpdatedAt > curUpdatedAt) {
            worker.contextUsage = sanitizeContextUsage(live.contextUsage);
          }
        }

        if (
          typeof live.messageCount === "number" &&
          Number.isFinite(live.messageCount) &&
          live.messageCount >= 0
        ) {
          const current =
            typeof worker.messageCount === "number" &&
            Number.isFinite(worker.messageCount) &&
            worker.messageCount >= 0
              ? worker.messageCount
              : -1;
          const nextCount = Math.floor(live.messageCount);
          if (nextCount > current) {
            worker.messageCount = nextCount;
          }
        }

        if (typeof live.lastSeen === "number" && Number.isFinite(live.lastSeen)) {
          const current =
            typeof worker.lastSeen === "number" && Number.isFinite(worker.lastSeen)
              ? worker.lastSeen
              : 0;
          worker.lastSeen = Math.max(current, live.lastSeen);
        }

        // Never allow stale online status in the live sidecar to resurrect offline,
        // discarded, suspended, or error nodes from the structural baseline.
        const structuralOnline =
          typeof worker.status === "string" &&
          ONLINE_EQUIVALENT_STATUSES.has(worker.status) &&
          worker.lifecycle !== "discarded" &&
          worker.lifecycle !== "suspended";
        const liveOnline =
          typeof live.status === "string" && ONLINE_EQUIVALENT_STATUSES.has(live.status);
        if (structuralOnline && liveOnline) {
          const liveAt =
            typeof live.stateUpdatedAt === "number" && Number.isFinite(live.stateUpdatedAt)
              ? live.stateUpdatedAt
              : 0;
          const curAt =
            typeof worker.stateUpdatedAt === "number" && Number.isFinite(worker.stateUpdatedAt)
              ? worker.stateUpdatedAt
              : 0;
          if (liveAt >= curAt) {
            // A live sidecar heartbeat only carries statusEnteredAt when the status really
            // changed. Never refresh it on repeated heartbeats of the same status.
            if (worker.status !== live.status) {
              worker.status = live.status as WorkerStatus;
              worker.statusEnteredAt =
                typeof live.statusEnteredAt === "number" && Number.isFinite(live.statusEnteredAt)
                  ? live.statusEnteredAt
                  : liveAt > curAt
                    ? liveAt
                    : Date.now();
            }
            if (liveAt > curAt) worker.stateUpdatedAt = liveAt;
          }
        }
      }
    } catch {
      // Tolerate missing, unreadable, or corrupt sidecar JSON.
    }
  }

  /**
   * Load the newest state entry from the active branch only and safely merge
   * high-frequency telemetry from the session's live sidecar if present.
   * This anchors the delegation state table to the current branch HEAD.
   */
  load(ctx: ExtensionContext): void {
    this.clearStructuralTimer();
    this.clearLiveTimer();
    this.liveWriteEpoch += 1;
    this.liveWritePending = false;
    this.structuralPendingDirty = false;
    this.livePendingDirty = false;
    this.lastLiveWriteAt = undefined;
    this.lastLiveFingerprint = undefined;

    const sm = asSessionManagerLike(ctx.sessionManager);
    if (sm && typeof sm.getSessionId === "function") {
      this.sessionId = normalizeOptionalString(sm.getSessionId());
    }
    if (sm && typeof sm.getSessionFile === "function") {
      this.sessionFile = normalizeOptionalString(sm.getSessionFile());
    }

    const entries = ctx.sessionManager.getBranch();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.type !== "custom" || entry.customType !== this.stateEntryType) continue;
      if (!isRecord(entry.data)) continue;

      const clonedData = JSON.parse(JSON.stringify(entry.data)) as Record<string, unknown>;
      const workers = isRecord(clonedData.workers) ? clonedData.workers : {};
      const tasks = isRecord(clonedData.tasks) ? clonedData.tasks : {};
      const mode = isRecord(clonedData.mode) ? clonedData.mode : undefined;

      for (const worker of Object.values(workers)) {
        if (!isRecord(worker)) continue;
        if (!Array.isArray(worker.children)) worker.children = [];
        if (!Array.isArray(worker.tools)) {
          worker.tools = [];
        } else {
          worker.tools = worker.tools.filter((tool): tool is string => typeof tool === "string");
        }
        if (typeof worker.stateUpdatedAt !== "number") {
          worker.stateUpdatedAt = typeof worker.lastSeen === "number" ? worker.lastSeen : Date.now();
        }
        if (typeof worker.backend !== "string" || worker.backend.length === 0) {
          worker.backend = "pi-rpc";
        }
        if (typeof worker.profile !== "string" || worker.profile.length === 0) {
          worker.profile = "default";
        }
        if (worker.lastMessagePreview !== undefined && typeof worker.lastMessagePreview !== "string") {
          delete worker.lastMessagePreview;
        }
        if (
          worker.lastMessageAt !== undefined &&
          (typeof worker.lastMessageAt !== "number" || !Number.isFinite(worker.lastMessageAt))
        ) {
          delete worker.lastMessageAt;
        }
        if (typeof worker.depth !== "number" || worker.depth < 0) {
          worker.depth = 1;
        }
        if (!Array.isArray(worker.observeTargets)) worker.observeTargets = undefined;
        if (worker.archiveSessionFiles !== undefined) {
          if (!Array.isArray(worker.archiveSessionFiles)) {
            delete worker.archiveSessionFiles;
          } else {
            const archives: string[] = [];
            const seenArchives = new Set<string>();
            for (const candidate of worker.archiveSessionFiles) {
              if (typeof candidate !== "string" || candidate.trim().length === 0) continue;
              const path = candidate.trim();
              if (seenArchives.has(path)) continue;
              seenArchives.add(path);
              archives.push(path);
            }
            if (archives.length > 0) worker.archiveSessionFiles = archives;
            else delete worker.archiveSessionFiles;
          }
        }
        if (typeof worker.createdBy !== "string") worker.createdBy = undefined;
        if (
          worker.remoteSessionId !== undefined &&
          (typeof worker.remoteSessionId !== "string" || worker.remoteSessionId.trim().length === 0)
        ) {
          delete worker.remoteSessionId;
        }
        if (
          worker.lastProcessedOutputAt !== undefined &&
          typeof worker.lastProcessedOutputAt !== "number"
        ) {
          delete worker.lastProcessedOutputAt;
        }
        if (
          worker.lastProcessedOutputKey !== undefined &&
          typeof worker.lastProcessedOutputKey !== "string"
        ) {
          delete worker.lastProcessedOutputKey;
        }
        if (
          worker.timeout !== undefined &&
          (typeof worker.timeout !== "string" || worker.timeout.trim().length === 0)
        ) {
          delete worker.timeout;
        }
        if (typeof worker.model === "string" && this.normalizeModelId) {
          const normalized = this.normalizeModelId(worker.model);
          if (normalized !== undefined) worker.model = normalized;
        }
        if (worker.preferredModel !== undefined && typeof worker.preferredModel !== "string") {
          delete worker.preferredModel;
        } else if (typeof worker.preferredModel === "string" && this.normalizeModelId) {
          const normalized = this.normalizeModelId(worker.preferredModel);
          if (normalized !== undefined) worker.preferredModel = normalized;
        }
        if (
          worker.desiredThinkingLevel !== undefined &&
          typeof worker.desiredThinkingLevel !== "string"
        ) {
          delete worker.desiredThinkingLevel;
        }
        if (worker.fallbackFrom !== undefined && typeof worker.fallbackFrom !== "string") {
          delete worker.fallbackFrom;
        } else if (typeof worker.fallbackFrom === "string" && this.normalizeModelId) {
          const normalized = this.normalizeModelId(worker.fallbackFrom);
          if (normalized !== undefined) worker.fallbackFrom = normalized;
        }
        if (worker.pinnedModel !== undefined && typeof worker.pinnedModel !== "boolean") {
          delete worker.pinnedModel;
        }
        if (
          worker.pinnedThinkingLevel !== undefined &&
          typeof worker.pinnedThinkingLevel !== "boolean"
        ) {
          delete worker.pinnedThinkingLevel;
        }
        if (worker.capabilityBook !== undefined && !isRecord(worker.capabilityBook)) {
          delete worker.capabilityBook;
        }
        if (worker.contextUsage !== undefined) {
          if (
            !isRecord(worker.contextUsage) ||
            typeof worker.contextUsage.usedTokens !== "number" ||
            !Number.isFinite(worker.contextUsage.usedTokens)
          ) {
            delete worker.contextUsage;
          }
        }
        if (worker.messageCount !== undefined && typeof worker.messageCount !== "number") {
          delete worker.messageCount;
        }
        if (
          worker.statusEnteredAt !== undefined &&
          (typeof worker.statusEnteredAt !== "number" || !Number.isFinite(worker.statusEnteredAt))
        ) {
          delete worker.statusEnteredAt;
        }
        if (
          worker.accumulatedWorkMs !== undefined &&
          (typeof worker.accumulatedWorkMs !== "number" ||
            !Number.isFinite(worker.accumulatedWorkMs) ||
            worker.accumulatedWorkMs < 0)
        ) {
          delete worker.accumulatedWorkMs;
        }
        if (
          worker.lastLlmReplyAt !== undefined &&
          (typeof worker.lastLlmReplyAt !== "number" || !Number.isFinite(worker.lastLlmReplyAt))
        ) {
          delete worker.lastLlmReplyAt;
        }
        if (worker.lifecycle === "retired") {
          worker.lifecycle = "discarded";
        } else if (
          worker.lifecycle !== undefined &&
          (typeof worker.lifecycle !== "string" || !VALID_LIFECYCLES.has(worker.lifecycle))
        ) {
          delete worker.lifecycle;
        }
        if (
          worker.offlineReason !== undefined &&
          (typeof worker.offlineReason !== "string" || !VALID_OFFLINE_REASONS.has(worker.offlineReason))
        ) {
          delete worker.offlineReason;
        }
        if (
          worker.suspendReason !== undefined &&
          worker.suspendReason !== "manual" &&
          worker.suspendReason !== "lifecycle" &&
          worker.suspendReason !== "idle_timeout"
        ) {
          delete worker.suspendReason;
        }
        if (worker.discardedAt !== undefined && typeof worker.discardedAt !== "number") {
          delete worker.discardedAt;
        }
        if (worker.retiredAt !== undefined) {
          if (typeof worker.retiredAt === "number" && worker.discardedAt === undefined) {
            worker.discardedAt = worker.retiredAt;
          }
          delete worker.retiredAt;
        }
        if (worker.stoppedWaiting !== undefined) {
          if (
            !isRecord(worker.stoppedWaiting) ||
            (worker.stoppedWaiting.mode !== "soft" && worker.stoppedWaiting.mode !== "force") ||
            typeof worker.stoppedWaiting.requestedAt !== "number" ||
            !Number.isFinite(worker.stoppedWaiting.requestedAt)
          ) {
            delete worker.stoppedWaiting;
          } else {
            if (
              worker.stoppedWaiting.pendingDeliveryAfterUnfreeze !== undefined &&
              typeof worker.stoppedWaiting.pendingDeliveryAfterUnfreeze !== "boolean"
            ) {
              delete worker.stoppedWaiting.pendingDeliveryAfterUnfreeze;
            }
            if (
              worker.stoppedWaiting.reason !== undefined &&
              (typeof worker.stoppedWaiting.reason !== "string" || !worker.stoppedWaiting.reason.trim())
            ) {
              delete worker.stoppedWaiting.reason;
            }
          }
        }
      }

      const byName = workers as Record<string, WorkerBinding>;
      for (const worker of Object.values(byName)) {
        const seen = new Set<string>([worker.name]);
        let cursor = worker.parent;
        let depth = 0;
        while (cursor && cursor !== this.rootActor && byName[cursor] && !seen.has(cursor)) {
          seen.add(cursor);
          depth += 1;
          cursor = byName[cursor]?.parent;
        }
        worker.depth = worker.parent ? depth + 1 : 1;
      }

      const loadedMode: DelegationModeState = mode
        ? {
            ...(mode as unknown as DelegationModeState),
            ...(typeof mode.lastHostPid === "number" && Number.isInteger(mode.lastHostPid) && mode.lastHostPid > 0
              ? { lastHostPid: mode.lastHostPid }
              : { lastHostPid: undefined }),
            ...(typeof mode.cleanShutdown === "boolean"
              ? { cleanShutdown: mode.cleanShutdown }
              : { cleanShutdown: undefined }),
            ...(Array.isArray(mode.onlineBeforeReload)
              ? {
                  onlineBeforeReload: mode.onlineBeforeReload.filter(
                    (name): name is string => typeof name === "string" && name.trim().length > 0,
                  ),
                }
              : { onlineBeforeReload: undefined }),
          }
        : nowMode(false, 0);
      this.state = {
        mode: loadedMode,
        workers: workers as Record<string, WorkerBinding>,
        tasks: tasks as Record<string, TaskRecord>,
      };
      this.mergeLiveTelemetryFromDisk(this.getLiveTelemetryPath());
      // Anchor the fingerprint to the loaded state: already-slim snapshots suppress
      // redundant writes on telemetry/timestamp updates, while legacy oversized snapshots
      // differ from the pruned shape and auto-slim on the next persist().
      this.lastPersistedFingerprint = computeDelegationStateFingerprint(this.state);
      return;
    }
    this.state = emptyState();
    this.lastPersistedFingerprint = undefined;
  }

  persist(): boolean {
    const persisted = buildPersistedDelegationState(this.state);
    const nextFingerprint = computeDelegationStateFingerprint(persisted);
    let wroteSync = false;

    if (this.isStructuralWriteSuppressedNow()) {
      // Keep the dirty marker for a cancelled switch (the next normal write will
      // detect the unchanged fingerprint), but never touch the JSONL or the
      // persisted fingerprint while the old runtime is being replaced in place.
      if (nextFingerprint !== this.lastPersistedFingerprint) {
        this.structuralPendingDirty = true;
      }
    } else if (nextFingerprint === this.lastPersistedFingerprint) {
      this.structuralPendingDirty = false;
    } else if (this.structuralCooldownTimer) {
      this.structuralPendingDirty = true;
    } else {
      const now = Date.now();
      this.state.mode.updatedAt = now;
      persisted.mode.updatedAt = now;
      this.pi.appendEntry(this.stateEntryType, persisted);
      this.lastPersistedFingerprint = nextFingerprint;
      this.structuralPendingDirty = false;
      this.startStructuralCooldownWindow();
      wroteSync = true;
    }

    this.maybeScheduleLiveWrite();
    return wroteSync;
  }

  getSnapshot(): PersistedDelegationState {
    return JSON.parse(JSON.stringify(this.state)) as PersistedDelegationState;
  }

  getMode(): DelegationModeState {
    return { ...this.state.mode };
  }

  setMode(patch: Partial<DelegationModeState>): DelegationModeState {
    this.state.mode = { ...this.state.mode, ...patch, updatedAt: Date.now() };
    this.persist();
    return { ...this.state.mode };
  }

  renew(toolsBeforeDelegation?: string[]): DelegationModeState {
    this.state.mode = {
      enabled: true,
      epoch: this.state.mode.epoch + 1,
      toolsBeforeDelegation:
        toolsBeforeDelegation !== undefined
          ? [...toolsBeforeDelegation]
          : this.state.mode.toolsBeforeDelegation,
      updatedAt: Date.now(),
      deleted: false,
    };
    this.state.workers = {};
    this.state.tasks = {};
    this.persist();
    this.flushSync();
    return { ...this.state.mode };
  }

  /** Clear inherited live worker/task bindings on fork isolation without changing epoch. */
  clearRuntimeBindings(): DelegationModeState {
    this.state.workers = {};
    this.state.tasks = {};
    this.state.mode = { ...this.state.mode, enabled: false, updatedAt: Date.now() };
    this.persist();
    this.flushSync();
    return { ...this.state.mode };
  }

  markDeleted(): DelegationModeState {
    this.state.mode = {
      enabled: false,
      epoch: this.state.mode.epoch + 1,
      toolsBeforeDelegation: undefined,
      updatedAt: Date.now(),
      deleted: true,
    };
    this.state.workers = {};
    this.state.tasks = {};
    this.persist();
    this.flushSync();
    return { ...this.state.mode };
  }

  setWorker(name: string, binding: WorkerBinding): void {
    this.state.workers[name] = binding;
    this.persist();
  }

  updateWorker(name: string, patch: Partial<WorkerBinding>): WorkerBinding | undefined {
    const current = this.state.workers[name];
    if (!current) return undefined;
    const now = Date.now();
    const stateUpdatedAt =
      typeof patch.stateUpdatedAt === "number" ? patch.stateUpdatedAt : now;
    const statusChanged = patch.status !== undefined && patch.status !== current.status;
    const next = {
      ...current,
      ...patch,
      ...(statusChanged ? { statusEnteredAt: stateUpdatedAt } : {}),
      lastSeen: now,
      stateUpdatedAt,
    };
    this.state.workers[name] = next;
    this.persist();
    return next;
  }

  removeWorker(name: string): void {
    delete this.state.workers[name];
    this.persist();
  }

  patchWorkers(entries: Array<{ name: string; patch: Partial<WorkerBinding> }>): void {
    let changed = false;
    for (const { name, patch } of entries) {
      const current = this.state.workers[name];
      if (!current) continue;
      this.state.workers[name] = { ...current, ...patch };
      changed = true;
    }
    if (changed) this.persist();
  }

  /**
   * Atomically remove a batch of offline workers, prune dangling child references on
   * surviving workers, and optionally drop their terminal tasks with one flush.
   */
  removeWorkers(
    names: string[],
    options: { removeTasks?: boolean } = {},
  ): { workers: string[]; tasks: string[] } {
    const targets = new Set(names.filter((name) => Boolean(this.state.workers[name])));
    if (targets.size === 0) return { workers: [], tasks: [] };

    for (const name of targets) delete this.state.workers[name];
    for (const worker of Object.values(this.state.workers)) {
      if (worker.children.some((child) => targets.has(child))) {
        worker.children = worker.children.filter((child) => !targets.has(child));
      }
    }

    const removedTasks: string[] = [];
    if (options.removeTasks !== false) {
      for (const [taskId, task] of Object.entries(this.state.tasks)) {
        if (targets.has(task.worker) && TERMINAL_TASK_STATUSES.has(task.status)) {
          delete this.state.tasks[taskId];
          removedTasks.push(taskId);
        }
      }
    }

    this.persist();
    this.flushSync();
    return { workers: [...targets], tasks: removedTasks };
  }

  getWorker(name: string): WorkerBinding | undefined {
    return this.state.workers[name];
  }

  listWorkers(): WorkerBinding[] {
    return Object.values(this.state.workers);
  }

  /**
   * Bound in-memory terminal tasks to MAX_IN_MEMORY_TERMINAL_TASKS (oldest by recency evicted).
   * Non-terminal tasks are always kept.
   */
  private pruneTerminalTasksInMemory(): void {
    const entries = Object.entries(this.state.tasks);
    const terminal = entries.filter(([, task]) =>
      isRecord(task) && typeof task.status === "string" && TERMINAL_TASK_STATUSES.has(task.status),
    );
    if (terminal.length <= MAX_IN_MEMORY_TERMINAL_TASKS) return;
    terminal.sort((a, b) => taskRecencyTimestamp(a[1]) - taskRecencyTimestamp(b[1]));
    const excess = terminal.length - MAX_IN_MEMORY_TERMINAL_TASKS;
    for (let i = 0; i < excess; i += 1) {
      delete this.state.tasks[terminal[i]![0]];
    }
  }

  setTask(task: TaskRecord): void {
    this.state.tasks[task.taskId] = task;
    this.pruneTerminalTasksInMemory();
    this.persist();
  }

  updateTask(taskId: string, patch: Partial<TaskRecord>): TaskRecord | undefined {
    const current = this.state.tasks[taskId];
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.state.tasks[taskId] = next;
    this.pruneTerminalTasksInMemory();
    this.persist();
    return next;
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.state.tasks[taskId];
  }

  listTasks(): TaskRecord[] {
    return Object.values(this.state.tasks);
  }

  setTaskStatus(taskId: string, status: TaskStatus): TaskRecord | undefined {
    return this.updateTask(taskId, { status });
  }

  setWorkerStatus(name: string, status: WorkerStatus): WorkerBinding | undefined {
    return this.updateWorker(name, { status });
  }

  async appendLedger(event: string, data: Record<string, unknown>): Promise<void> {
    if (!this.ledgerPath || !this.isSessionWritable()) return;
    await mkdir(dirname(this.ledgerPath), { recursive: true });
    const line = `${JSON.stringify({ ts: Date.now(), event, ...data })}\n`;
    await appendFile(this.ledgerPath, line, "utf8");
  }
}
