/**
 * Daemon Pulse Engine v3 (1A + 2A + 3A).
 *
 * - 1A `daemon_triggers`: one-shot / periodic timers + cross-agent output-stream watchers
 *   (static anti-ReDoS regex validation, 4096-char runtime truncation, cooldown/maxHits/TTL),
 *   persisted to `<stateDir>/triggers.json` via `atomicWriteFileSync` inside the
 *   `resolveDaemonPath` sandbox.
 * - Coalescing Wakeup Inbox: timers / watcher hits / high-priority L1 patrol wakeups are merged
 *   (cap 32, overflow counter, per-watch hitCount merge + <=300-char latest sample) and delivered
 *   as a single `[Daemon Pulse Wakeup]` advisory: 350ms debounce when the daemon is idle, queued
 *   (never interrupting reasoning) when busy, flushed at the `turn_settled` / `worker_error`
 *   boundary.
 * - 2A zero-extra-call pulse memory: `<stateDir>/pulse-memory.json` carries explicit pins
 *   (`daemon_memory_pin`, <=12 pins / <=4000 chars / default TTL 120m), a rolling 40-line mixed
 *   single-line pulse ledger, and `pendingTurnNote` (<=160 chars).
 * - 3A `agy-cli` boundary: `onWorkerOutputFrame` never filters agy-cli frames, but every wakeup
 *   entry that originates from an agy-cli worker is annotated `backend=agy-cli, parent=...` with
 *   an explicit warning not to `advisory_steer` the exempt node directly.
 * - `projectDaemonPulseContext`: pure reverse-default traceless context projection used by the
 *   daemon-only `pi.on("context")` hook.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { atomicWriteFileSync, withFileLockSync } from "./atomic-fs.ts";
import { assertSafeRootDir, resolveDaemonPath } from "./daemon-path.ts";
import {
  isFreeQuotaProtectedModel,
  isQuotaOrBillingExhaustedError,
  QUOTA_EXHAUSTED_HALT_MARKER,
  type BridgeKernelEventLike,
} from "./model-strategy.ts";
import type { PauseStateSnapshot } from "./index.ts";
import {
  applyPauseStateSnapshot,
  getPausedOffsetMs as readPausedOffsetMs,
  getPauseStateSnapshot,
  isStwPaused,
  logicalNow as readLogicalNow,
  type PauseTransition,
} from "./pause-clock.ts";

// ---------------------------------------------------------------------------
// Limits & defaults
// ---------------------------------------------------------------------------

export const DAEMON_PULSE_MAX_TIMERS = 32;
export const DAEMON_PULSE_MAX_WATCHES = 32;
export const DAEMON_PULSE_MAX_METRIC_WATCHES = 32;
/** M9.5 1A: agy-cli 3 retries exhausted -> structured escalation to the parent orchestrator. */
export const AGY_CLI_RETRY_ESCALATION_THRESHOLD = 3;
export const DAEMON_PULSE_MAX_PINS = 12;
export const DAEMON_PULSE_PIN_CHAR_BUDGET = 4000;
export const DAEMON_PULSE_LEDGER_LIMIT = 40;
export const DAEMON_PULSE_TURN_NOTE_MAX = 160;
export const DAEMON_PULSE_PROMPT_MAX = 500;
export const DAEMON_PULSE_SAMPLE_MAX = 300;
export const DAEMON_PULSE_TEXT_TRUNCATE = 4096;
export const DAEMON_PULSE_DEBOUNCE_MS = 350;
export const DAEMON_PULSE_INBOX_LIMIT = 32;
export const DAEMON_PULSE_MIN_ONE_SHOT_DELAY_SEC = 5;
export const DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC = 15;
export const DAEMON_PULSE_MIN_COOLDOWN_SEC = 5;
export const DAEMON_PULSE_DEFAULT_MAX_RUNS = 20;
export const DAEMON_PULSE_HARD_MAX_RUNS = 100;
export const DAEMON_PULSE_DEFAULT_TTL_MINUTES = 60;
export const DAEMON_PULSE_MAX_TTL_MINUTES = 1440;
export const DAEMON_PULSE_DEFAULT_COOLDOWN_SEC = 30;
export const DAEMON_PULSE_DEFAULT_MAX_HITS = 20;
export const DAEMON_PULSE_HARD_MAX_HITS = 100;
export const DAEMON_PULSE_DEFAULT_PIN_TTL_MINUTES = 120;
export const DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS = 5000;
export const DAEMON_SILENT_DEADLOCK_THRESHOLD_MS = 15_000;
export const DAEMON_SILENT_DEADLOCK_COOLDOWN_MS = 60_000;
export const DAEMON_SILENT_DEADLOCK_CHECK_INTERVAL_MS = 5_000;
/** M10.6: built-in /freeze-aware `tool_dwell_sec` tiered long-dwell watchdog defaults. */
export const DAEMON_TOOL_DWELL_WARN_MS = 300_000;
export const DAEMON_TOOL_DWELL_ESCALATE_MS = 900_000;
export const DAEMON_TOOL_DWELL_COOLDOWN_MS = 300_000;
/** M10.5a: remind parent orchestrator once after >3 consecutive direct-inspect turns post-SETTLED. */
export const DAEMON_DIRECT_INSPECT_TURN_THRESHOLD = 3;
export const DAEMON_DIRECT_INSPECT_COOLDOWN_MS = 10 * 60_000;
const DIRECT_INSPECT_GOVERNANCE_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "worker_bind",
  "worker_unbind",
  "worker_answer",
  "task_steer",
  "task_abort",
  "ask_user",
  "context_guidance",
  "worker_model",
]);
const DIRECT_INSPECT_READONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "worker_history",
  "task_status",
]);
const DIRECT_INSPECT_BOUNDARY_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "pending_idle",
  "settled",
  "completed",
  "complete",
]);
export const DAEMON_PULSE_DEFAULT_METRIC_COOLDOWN_SEC = 60;
export const DAEMON_PULSE_MIN_METRIC_COOLDOWN_SEC = 10;
export const DAEMON_PULSE_MAX_METRIC_COOLDOWN_SEC = 3600;
export const DAEMON_PULSE_DEFAULT_METRIC_MAX_HITS = 20;
export const DAEMON_PULSE_HARD_MAX_METRIC_HITS = 100;
export const DAEMON_PULSE_DEFAULT_METRIC_TTL_MINUTES = 60;
export const DAEMON_PULSE_MAX_AUTO_ACTIONS = 8;
export const DAEMON_PULSE_MAX_DELAY_SEC = 7 * 24 * 3600;
export const DAEMON_PULSE_MAX_INTERVAL_SEC = 24 * 3600;
export const DAEMON_PULSE_WATCH_REGEX_MAX_LENGTH = 160;
export const DAEMON_PULSE_WATCH_SOURCES: readonly WorkerOutputSource[] = [
  "assistant",
  "tool_call",
  "tool_result",
  "stderr",
];
export const DAEMON_PULSE_DEFAULT_WATCH_SOURCES: readonly WorkerOutputSource[] = [
  "assistant",
  "tool_result",
  "stderr",
];
export const DAEMON_PULSE_ROTATE_OPTIONS = {
  minBytes: 8 * 1024 * 1024,
  minEntries: 400,
  maxArchiveShards: 2,
  reason: "daemon_pulse_rotation",
} as const;
export const DAEMON_PULSE_BUSY_STATUSES: ReadonlySet<string> = new Set([
  "waiting_llm",
  "running_tool",
  "waiting_ask_tool",
]);
/** Statuses considered active / busy / unsettled for the metric-watch tree-idle auto-pause. */
export const DAEMON_PULSE_METRIC_ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "waiting_llm",
  "running_tool",
  "waiting_ask_tool",
  "pending_idle",
]);
export const DAEMON_PULSE_METRIC_METRICS: readonly MetricWatchMetric[] = [
  "ctx_tokens",
  "ctx_pct",
  "status_dwell_sec",
  "tool_dwell_sec",
  "stream_silence_sec",
  "reply_delta_sec",
  "error_streak",
  "retry_streak",
];
export const DAEMON_PULSE_METRIC_OPS: readonly MetricCompareOp[] = [">=", ">", "<=", "<", "=="];
export const DAEMON_PULSE_METRIC_ACTION_TYPES: readonly MetricAutoActionType[] = [
  "switch_model",
  "advisory_steer",
  "prefetch_history",
  "ui_notice",
  "record_observation",
];
export const DAEMON_PULSE_METRIC_WAKE_MODES: readonly MetricWatchWakeMode[] = [
  "always",
  "on_action_error",
  "never",
];
export const DAEMON_PULSE_AGY_CLI_HINT =
  "该节点为 agy-cli 信任豁免节点，严禁直发 advisory_steer，请改向其父级 orchestrator 发送提醒";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WorkerOutputSource = "assistant" | "tool_call" | "tool_result" | "stderr";

/** Cross-repo SPI frame emitted by the bridge for every watched worker output chunk. */
export interface WorkerOutputFrame {
  worker: string;
  profile?: string;
  backend?: string;
  parent?: string;
  taskId?: string;
  source: WorkerOutputSource;
  text: string;
  toolName?: string;
  isError?: boolean;
  at: number;
}

export interface PulseTimer {
  id: string;
  kind: "one_shot" | "periodic";
  prompt: string;
  label?: string;
  targetWorker?: string;
  delaySec?: number;
  intervalSec?: number;
  maxRuns: number;
  runs: number;
  ttlMinutes: number;
  autoPauseWhenTreeIdle: boolean;
  createdAt: number;
  expiresAt: number;
  nextRunAt: number;
  lastRunAt?: number;
}

export interface PulseWatch {
  id: string;
  targetWorker: string;
  targetProfile?: string;
  sources: WorkerOutputSource[];
  keywords?: string[];
  matchMode: "any" | "all";
  caseSensitive: boolean;
  excludeKeywords?: string[];
  regex?: string;
  once: boolean;
  cooldownSec: number;
  ttlMinutes: number;
  maxHits: number;
  hits: number;
  createdAt: number;
  expiresAt: number;
  lastHitAt?: number;
  label?: string;
  note?: string;
}

// ---------------------------------------------------------------------------
// M9.4 metric-watch & zero-token declarative autoActions types
// ---------------------------------------------------------------------------

export type MetricWatchMetric =
  | "ctx_tokens"
  | "ctx_pct"
  | "status_dwell_sec"
  | "tool_dwell_sec"
  | "stream_silence_sec"
  | "reply_delta_sec"
  | "error_streak"
  | "retry_streak";

export type MetricCompareOp = ">=" | ">" | "<=" | "<" | "==";

export type MetricAutoActionType =
  | "switch_model"
  | "advisory_steer"
  | "prefetch_history"
  | "ui_notice"
  | "record_observation";

export type MetricWatchWakeMode = "always" | "on_action_error" | "never";

export interface MetricAutoActionSwitchModel {
  type: "switch_model";
  model?: string;
  thinkingLevel?: string;
  interrupt?: boolean;
  recover?: boolean;
  reason?: string;
}

export interface MetricAutoActionAdvisorySteer {
  type: "advisory_steer";
  message: string;
  urgent?: boolean;
}

export interface MetricAutoActionPrefetchHistory {
  type: "prefetch_history";
  limit?: number;
  tail?: boolean;
  onlyErrors?: boolean;
  includeTools?: boolean;
  grep?: string;
}

export interface MetricAutoActionUiNotice {
  type: "ui_notice";
  title?: string;
  message: string;
  level?: "info" | "warning" | "error";
  dedupeKey?: string;
}

export interface MetricAutoActionRecordObservation {
  type: "record_observation";
  category?: string;
  summary: string;
}

export type MetricAutoAction =
  | MetricAutoActionSwitchModel
  | MetricAutoActionAdvisorySteer
  | MetricAutoActionPrefetchHistory
  | MetricAutoActionUiNotice
  | MetricAutoActionRecordObservation;

export interface MetricWatch {
  id: string;
  metric: MetricWatchMetric;
  op: MetricCompareOp;
  threshold: number;
  targetWorker: string;
  targetProfile?: string;
  targetStatus?: string[];
  toolName?: string;
  requireZeroProcessActivity: boolean;
  cooldownSec: number;
  once: boolean;
  maxHits: number;
  hits: number;
  ttlMinutes: number;
  createdAt: number;
  expiresAt: number;
  autoPauseWhenTreeIdle: boolean;
  wakeDaemon: MetricWatchWakeMode;
  autoActions: MetricAutoAction[];
  label?: string;
  prompt?: string;
  lastTriggeredAt?: number;
}

/** Host-provided active-tool descriptor in a health snapshot (BR_WT SPI 100% aligned). */
export interface WorkerHealthActiveTool {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  /** Host may omit this; the sampler computes a fallback from `startedAt` before use. */
  dwellMs: number;
}

/** Host-provided read-only health snapshot (zero LLM tokens) sampled every 5s. */
export interface WorkerHealthSnapshot {
  name: string;
  profile?: string;
  backend?: string;
  parent?: string;
  /** P1-C: optional self-compaction capability exposed by the bridge (false = route to parent). */
  selfCompaction?: boolean;
  status: string;
  lifecycle?: string;
  model?: string;
  thinkingLevel?: string;
  resident?: boolean;
  statusEnteredAt?: number;
  statusDwellMs?: number;
  activeToolCount: number;
  oldestActiveTool?: WorkerHealthActiveTool;
  contextTokens?: number;
  contextWindow?: number;
  contextPct?: number;
  lastDeltaAt?: number;
  streamSilenceMs?: number;
  lastLlmReplyAt?: number;
  replyDeltaMs?: number;
  errorStreak: number;
  retryStreak: number;
  pid?: number;
  /** Optional halt markers surfaced by the host (e.g. `[QUOTA_EXHAUSTED_HALTED]`). */
  haltMarker?: string;
  quotaHalted?: boolean;
  lastError?: string;
  /** M10.4b: true (or overlay object) when the worker carries an active `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean | { mode?: string; requestedAt?: number };
  /** Optional non-terminal task / live bg job telemetry for silent deadlock detection. */
  activeTaskId?: string;
  activeTaskStatus?: string;
  pendingTaskCount?: number;
  hasActiveTask?: boolean;
  hasNonTerminalTasks?: boolean;
  hasNonTerminalTask?: boolean;
  liveBgJobCount?: number;
  activeBgJobCount?: number;
  pendingJobs?: readonly unknown[];
  bgJobs?: readonly unknown[];
  [key: string]: unknown;
}

export interface WorkerProcessActivity {
  worker: string;
  backend?: string;
  pid?: number;
  alive: boolean;
  childPids: number[];
  cpuTimeMs: number;
  ioBytes: number;
  /** `false` marks a probe fallback (e.g. win32_fallback) with unreliable CPU/IO counters. */
  probeOk?: boolean;
  detail?: string;
}

export interface WorkerHistorySliceQuery {
  limit?: number;
  tail?: boolean;
  onlyErrors?: boolean;
  includeTools?: boolean;
  grep?: string;
  entryId?: string;
  raw?: boolean;
}

export interface PulseTriggersFile {
  version: 1;
  updatedAt: number;
  timers: PulseTimer[];
  watches: PulseWatch[];
  /** M9.4 metric watches (optional for backward compatibility with older files/tests). */
  metricWatches?: MetricWatch[];
}

export interface PulsePin {
  id: string;
  content: string;
  label?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface PulseMemoryFile {
  version: 1;
  updatedAt: number;
  pins: PulsePin[];
  ledger: string[];
  pendingTurnNote?: string;
}

export interface DaemonPulseSnapshot {
  timers: PulseTimer[];
  watches: PulseWatch[];
  metricWatches?: MetricWatch[];
  pins: PulsePin[];
  ledger: string[];
  generatedAt?: number;
}

export interface DaemonPulseListedWorker {
  name: string;
  profile?: string;
  backend?: string;
  parent?: string;
  /** P1-C: optional self-compaction capability exposed by listWorkers. */
  selfCompaction?: boolean;
  status: string;
  lifecycle: string;
  sessionFile?: string;
  contextTokens?: number;
  contextWindow?: number;
  resident?: boolean;
  /** M10.5a: optional spawn capability exposed by listWorkers (zero hardcoded role literals). */
  canSpawnChildren?: boolean;
  /** Optional non-terminal task / live bg job telemetry for silent deadlock & idle-skip checks. */
  activeTaskId?: string;
  activeTaskStatus?: string;
  pendingTaskCount?: number;
  hasActiveTask?: boolean;
  hasNonTerminalTasks?: boolean;
  hasNonTerminalTask?: boolean;
  liveBgJobCount?: number;
  activeBgJobCount?: number;
  pendingJobs?: readonly unknown[];
  bgJobs?: readonly unknown[];
  quotaHalted?: boolean;
  haltMarker?: string;
  lastError?: string;
  /** M10.4b: true (or overlay object) when the worker carries an active `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean | { mode?: string; requestedAt?: number };
}

export interface DaemonPulseHostLike {
  deliverAdvisory?: (
    target: string,
    message: string,
    options?: { urgent?: boolean; caller?: string },
  ) => unknown;
  emitUiNotice?: (notice: {
    title?: string;
    message: string;
    level?: string;
    dedupeKey?: string;
  }) => unknown;
  sendAdvisory?: (message: string, target?: string) => unknown;
  advisorySteer?: (message: string, target?: string) => unknown;
  listWorkers?: () => DaemonPulseListedWorker[];
  rotateWorkerSession?: (
    target: string,
    options?: {
      maxArchiveShards?: number;
      minBytes?: number;
      minEntries?: number;
      reason?: string;
    },
  ) => Promise<{
    rotated: boolean;
    reason?: string;
    worker: string;
    archiveFile?: string;
    nextSessionFile?: string;
    prunedArchives?: string[];
    bytesBefore?: number;
    entriesBefore?: number;
  }>;
  /** M9.4 optional host capability: zero-token read-only worker health snapshot. */
  getWorkersHealthSnapshot?: () => WorkerHealthSnapshot[];
  /** M9.4 optional host capability: declarative model switch (agy-cli trust-exempt). */
  switchWorkerModel?: (
    target: string,
    model?: string,
    options?: { thinkingLevel?: string; reason?: string; interrupt?: boolean; recover?: boolean },
  ) => Promise<unknown>;
  /** M9.4 optional host capability: bounded worker history slice for prefetch_history actions. */
  getWorkerHistorySlice?: (target: string, query?: WorkerHistorySliceQuery) => Promise<unknown>;
  /** M9.4 optional host capability: OS process-tree CPU/IO activity probe. */
  probeWorkerProcessActivity?: (target: string) => Promise<WorkerProcessActivity>;
  /** M10.2 optional duck-typed bridge reconciliation for pending_idle trees before alerting. */
  reconcilePendingIdleTree?: () => unknown | Promise<unknown>;
  /** M9.5 optional host capability: one-shot diagnostic escalation to the parent orchestrator. */
  escalateWorkerError?: (
    workerName: string,
    payload: {
      worker: string;
      taskId?: string;
      errorMessage?: string;
      reason?: string;
      summary?: string;
      diagnostic?: Record<string, unknown>;
      at?: number;
      /** M9.5: escalate workers without a deferred record (agy-cli never defers). */
      allowNonDeferred?: boolean;
    },
  ) => unknown;
}

export interface DaemonPulseWakeupEntry {
  kind: "timer" | "watch" | "patrol" | "metric" | "report" | "error";
  id: string;
  label?: string;
  hitCount: number;
  firstAt: number;
  lastAt: number;
  prompt?: string;
  targetWorker?: string;
  worker?: string;
  profile?: string;
  backend?: string;
  parent?: string;
  model?: string;
  source?: string;
  toolName?: string;
  sample?: string;
  note?: string;
  summary?: string;
  /** M9.4 metric wakeup payload. */
  metric?: string;
  op?: string;
  value?: number;
  threshold?: number;
  actions?: string;
  actionErrors?: string;
  historySummary?: string;
  /** M9.4 Item 5 `session_report` alert payload. */
  reportCategory?: string;
  reportMode?: string;
  taskId?: string;
  status?: string;
  contextTokens?: number;
  rateLimited?: boolean;
}

export interface DaemonPulseActionRequest {
  worker: string;
  profile?: string;
  action: string;
  payload?: Record<string, unknown>;
}

export interface PulseActionResult {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function clipText(value: string, maxChars: number): string {
  const text = typeof value === "string" ? value : "";
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** First non-empty line, whitespace-collapsed, clipped to `maxChars` (single line guaranteed). */
export function sanitizeSingleLine(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const lines = value.split(/\r?\n/);
  let picked = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      picked = trimmed;
      break;
    }
  }
  if (!picked) return "";
  const collapsed = picked.replace(/\s+/g, " ").trim();
  return clipText(collapsed, maxChars);
}

function formatLedgerTimestamp(at: number): string {
  const ms = Number.isFinite(at) ? at : Date.now();
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

function newId(prefix: string): string {
  const rand = createHash("sha1")
    .update(`${prefix}:${Date.now()}:${Math.random()}:${process.pid}`)
    .digest("hex")
    .slice(0, 8);
  return `${prefix}-${rand}`;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function resolveNewId(
  raw: unknown,
  prefix: string,
  taken: readonly string[],
): { ok: true; value: string } | { ok: false; error?: string } {
  const explicit = optionalString(raw);
  if (explicit !== undefined) {
    if (!ID_PATTERN.test(explicit)) return { ok: false, error: "invalid_id" };
    if (taken.includes(explicit)) return { ok: false, error: "duplicate_id" };
    return { ok: true, value: explicit };
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = newId(prefix);
    if (!taken.includes(candidate)) return { ok: true, value: candidate };
  }
  return { ok: false, error: "id_generation_failed" };
}

// ---------------------------------------------------------------------------
// Static anti-ReDoS regex validation
// ---------------------------------------------------------------------------

export interface WatchRegexValidation {
  ok: boolean;
  reason?: string;
  regex?: RegExp;
}

interface RegexQuantifier {
  kind: "quantifier";
  end: number;
  unbounded: boolean;
  /** Upper repetition bound (`?` -> 1, `*`/`+`/`{n,}` -> Infinity, `{n,m}` -> m). */
  max: number;
}

function readQuantifier(source: string, index: number): RegexQuantifier | undefined {
  const ch = source[index];
  if (ch === "*" || ch === "+") {
    return { kind: "quantifier", end: index + 1, unbounded: true, max: Infinity };
  }
  if (ch === "?") {
    return { kind: "quantifier", end: index + 1, unbounded: false, max: 1 };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(index));
    if (!match) return undefined;
    const min = Number(match[1]);
    const hasComma = match[2] !== undefined;
    const upper = match[3] ?? "";
    // P1-3a: `{n,}` is unbounded for every n — including `{0,}`.
    const unbounded = hasComma && upper === "";
    const max = unbounded ? Infinity : hasComma ? Number(upper) : min;
    return { kind: "quantifier", end: index + match[0].length, unbounded, max };
  }
  return undefined;
}

interface RegexGroupFrame {
  containsQuantifier: boolean;
  hasAlternation: boolean;
  hasWildcardQuantifier: boolean;
  containsUnboundedQuantifier: boolean;
  maxBoundedMultiplier: number;
  endsWithUnboundedWildcardKind?: string;
}

/** Bounded nesting above this combined repetition multiplier is treated as a backtracking risk. */
const NESTED_QUANTIFIER_MAX_MULTIPLIER = 64;

function newRegexGroupFrame(): RegexGroupFrame {
  return {
    containsQuantifier: false,
    hasAlternation: false,
    hasWildcardQuantifier: false,
    containsUnboundedQuantifier: false,
    maxBoundedMultiplier: 1,
  };
}

/**
 * Reject nested / overlapping unbounded quantifiers that enable catastrophic backtracking:
 * `(a+)+`, `([a-z]+)*`, `(.*a){2,}`, `(a|b+)+`, `(\w+)+`, `(a|aa)+`, `.*.*`, `\w+\w+`, ...
 * Safe bounded nesting (`(\d{1,3}\.){3}\d{1,3}`, `(?:[0-9]{2}:){2}[0-9]{2}`) stays allowed
 * while its combined repetition multiplier stays <= 64.
 */
function detectDangerousQuantifiers(source: string): string | undefined {
  const stack: RegexGroupFrame[] = [newRegexGroupFrame()];
  let i = 0;
  let lastAtomWasWildcard = false;
  let lastWildcardKind: string | undefined;
  let prevUnboundedWildcardKind: string | undefined;
  const wildcardKindsOverlap = (a: string, b: string): boolean => {
    if (a === b) return true;
    if (a === "." || b === ".") return true;
    if (a === "b" || b === "b") return true;
    return false;
  };

  while (i < source.length) {
    const ch = source[i]!;

    if (ch === "\\") {
      const next = source[i + 1] ?? "";
      i += 2;
      const isClass = /[wWdDsS]/.test(next);
      lastAtomWasWildcard = isClass;
      lastWildcardKind = isClass ? next.toLowerCase() : undefined;
      if (!isClass) prevUnboundedWildcardKind = undefined;
      const frame = stack[stack.length - 1];
      if (frame) frame.endsWithUnboundedWildcardKind = undefined;
      continue;
    }

    if (ch === "[") {
      let j = i + 1;
      if (source[j] === "^") j += 1;
      if (source[j] === "]") j += 1;
      while (j < source.length && source[j] !== "]") {
        if (source[j] === "\\") j += 1;
        j += 1;
      }
      i = Math.min(source.length, j + 1);
      lastAtomWasWildcard = true;
      lastWildcardKind = "b";
      const frame = stack[stack.length - 1];
      if (frame) frame.endsWithUnboundedWildcardKind = undefined;
      continue;
    }

    if (ch === "(") {
      let j = i + 1;
      if (source[j] === "?") {
        const c2 = source[j + 1];
        if (c2 === ":" || c2 === "=" || c2 === "!") {
          j += 2;
        } else if (c2 === "<") {
          const c3 = source[j + 2];
          if (c3 === "=" || c3 === "!") {
            j += 3;
          } else {
            const close = source.indexOf(">", j + 2);
            j = close >= 0 ? close + 1 : j + 2;
          }
        } else {
          const colon = source.indexOf(":", j);
          j = colon >= 0 ? colon + 1 : j + 1;
        }
      }
      stack.push(newRegexGroupFrame());
      i = j;
      lastAtomWasWildcard = false;
      lastWildcardKind = undefined;
      prevUnboundedWildcardKind = undefined;
      continue;
    }

    if (ch === "|") {
      const frame = stack[stack.length - 1]!;
      frame.hasAlternation = true;
      frame.endsWithUnboundedWildcardKind = undefined;
      i += 1;
      lastAtomWasWildcard = false;
      lastWildcardKind = undefined;
      prevUnboundedWildcardKind = undefined;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return "regex_invalid";
      const frame = stack.pop();
      i += 1;
      const q = readQuantifier(source, i);
      if (q) {
        // P1-3: an alternation group repeated (unbounded or >= 2 times) backtracks badly
        // (`(a|a)+`, `(a|aa){2,10}`, `(\w|\d)+`, `(.|.)+`). Bare `(error|warn|fatal)` stays valid.
        if (frame && frame.hasAlternation && (q.unbounded || (q.max ?? 1) >= 2)) {
          return "regex_nested_quantifier_not_allowed";
        }
        // P2-2: only unbounded inner repetition, an unbounded outer quantifier, or a combined
        // bounded multiplier > 64 is rejected; bounded nesting (`(\d{1,3}\.){3}`) stays allowed.
        if (
          frame &&
          (frame.containsUnboundedQuantifier ||
            q.unbounded ||
            frame.maxBoundedMultiplier * (q.max ?? 1) > NESTED_QUANTIFIER_MAX_MULTIPLIER)
        ) {
          return "regex_nested_quantifier_not_allowed";
        }
        i = q.end;
        if (source[i] === "?") i += 1;
        const parent = stack[stack.length - 1];
        if (parent) {
          parent.containsQuantifier = true;
          if (frame?.containsUnboundedQuantifier || q.unbounded) {
            parent.containsUnboundedQuantifier = true;
          }
          const multiplied =
            (frame?.maxBoundedMultiplier ?? 1) * (q.unbounded ? Infinity : (q.max ?? 1));
          if (multiplied > parent.maxBoundedMultiplier) parent.maxBoundedMultiplier = multiplied;
          if (q.unbounded && frame?.hasWildcardQuantifier) parent.hasWildcardQuantifier = true;
          // P1 (Round 2): propagate alternation to the parent so `((a|aa)){2,10}` / `((a|aa)?)+`
          // cannot hide behind an extra bracket layer.
          if (frame?.hasAlternation) parent.hasAlternation = true;
          // `{1}`/`?` on a closed group keeps its trailing-unbounded-wildcard marker so an
          // immediately following overlapping wildcard (`([a-z]+){1}[a-z]+`) is still caught.
          parent.endsWithUnboundedWildcardKind =
            !q.unbounded && (q.max ?? 1) === 1 ? frame?.endsWithUnboundedWildcardKind : undefined;
        }
        prevUnboundedWildcardKind = undefined;
      } else if (frame) {
        const parent = stack[stack.length - 1];
        if (parent) {
          if (frame.containsQuantifier) parent.containsQuantifier = true;
          if (frame.containsUnboundedQuantifier) parent.containsUnboundedQuantifier = true;
          if (frame.maxBoundedMultiplier > parent.maxBoundedMultiplier) {
            parent.maxBoundedMultiplier = frame.maxBoundedMultiplier;
          }
          if (frame.hasWildcardQuantifier) parent.hasWildcardQuantifier = true;
          // P1 (Round 2): alternation and the trailing unbounded wildcard kind both survive
          // nested bracket layers (`((a|a))+`, `((?:[a-z]+))[a-z]+`, `((.*)).*`).
          if (frame.hasAlternation) parent.hasAlternation = true;
          parent.endsWithUnboundedWildcardKind = frame.endsWithUnboundedWildcardKind;
        }
        // P1-3c: a closed group whose tail is an unbounded wildcard keeps the overlap marker,
        // so `([a-z]+)[a-z]+` / `(.*).*` are still caught by the overlap rule below.
        prevUnboundedWildcardKind = frame.endsWithUnboundedWildcardKind;
      } else {
        prevUnboundedWildcardKind = undefined;
      }
      lastAtomWasWildcard = false;
      lastWildcardKind = undefined;
      continue;
    }

    const q = readQuantifier(source, i);
    if (q && (ch === "*" || ch === "+" || ch === "?" || ch === "{")) {
      const frame = stack[stack.length - 1]!;
      const wildcard = lastAtomWasWildcard;
      const wildcardKind = lastWildcardKind;
      if (
        q.unbounded &&
        wildcard &&
        prevUnboundedWildcardKind !== undefined &&
        wildcardKindsOverlap(prevUnboundedWildcardKind, wildcardKind ?? "b")
      ) {
        return "regex_overlapping_unbounded_quantifiers";
      }
      frame.containsQuantifier = true;
      if (q.unbounded) {
        frame.containsUnboundedQuantifier = true;
        if (wildcard) frame.hasWildcardQuantifier = true;
      } else if ((q.max ?? 1) > frame.maxBoundedMultiplier) {
        frame.maxBoundedMultiplier = q.max ?? 1;
      }
      frame.endsWithUnboundedWildcardKind =
        q.unbounded && wildcard ? wildcardKind ?? "b" : undefined;
      i = q.end;
      if (source[i] === "?") i += 1;
      prevUnboundedWildcardKind = q.unbounded && wildcard ? wildcardKind : undefined;
      lastAtomWasWildcard = false;
      lastWildcardKind = undefined;
      continue;
    }

    if (ch === ".") {
      lastAtomWasWildcard = true;
      lastWildcardKind = ".";
      const frame = stack[stack.length - 1];
      if (frame) frame.endsWithUnboundedWildcardKind = undefined;
      i += 1;
      continue;
    }

    lastAtomWasWildcard = false;
    lastWildcardKind = undefined;
    prevUnboundedWildcardKind = undefined;
    const frame = stack[stack.length - 1];
    if (frame) frame.endsWithUnboundedWildcardKind = undefined;
    i += 1;
  }

  return undefined;
}

/** Strict static anti-ReDoS validation for watcher `regex` (<=160 chars, no nested quantifiers). */
export function validateWatchRegex(pattern: unknown, caseSensitive = false): WatchRegexValidation {
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    return { ok: false, reason: "regex_empty" };
  }
  if (pattern.length > DAEMON_PULSE_WATCH_REGEX_MAX_LENGTH) {
    return { ok: false, reason: "regex_too_long" };
  }
  if (/\\[1-9]|\\k</.test(pattern)) {
    return { ok: false, reason: "regex_backreference_not_allowed" };
  }
  const dangerous = detectDangerousQuantifiers(pattern);
  if (dangerous) return { ok: false, reason: dangerous };
  try {
    const regex = new RegExp(pattern, caseSensitive ? "" : "i");
    return { ok: true, regex };
  } catch (error) {
    return {
      ok: false,
      reason: `regex_invalid_syntax: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const compiledRegexCache = new Map<string, RegExp | null>();

function compileWatchRegex(pattern: string, caseSensitive: boolean): RegExp | null {
  const key = `${caseSensitive ? "1" : "0"}:${pattern}`;
  if (compiledRegexCache.has(key)) return compiledRegexCache.get(key) ?? null;
  let compiled: RegExp | null = null;
  try {
    compiled = new RegExp(pattern, caseSensitive ? "" : "i");
  } catch {
    compiled = null;
  }
  if (compiledRegexCache.size > 256) compiledRegexCache.clear();
  compiledRegexCache.set(key, compiled);
  return compiled;
}

// ---------------------------------------------------------------------------
// Persistence (atomic + sandboxed)
// ---------------------------------------------------------------------------

function stateRoot(stateDir: string): string {
  return assertSafeRootDir(stateDir, "daemon stateDir");
}

export function triggersFilePath(stateDir: string): string {
  return resolveDaemonPath("triggers.json", stateRoot(stateDir));
}

export function pulseMemoryFilePath(stateDir: string): string {
  return resolveDaemonPath("pulse-memory.json", stateRoot(stateDir));
}

function emptyTriggers(): PulseTriggersFile {
  return { version: 1, updatedAt: 0, timers: [], watches: [], metricWatches: [] };
}

function emptyPulseMemory(): PulseMemoryFile {
  return { version: 1, updatedAt: 0, pins: [], ledger: [] };
}

function normalizeTimer(raw: unknown): PulseTimer | undefined {
  const record = asRecord(raw);
  const id = optionalString(record.id);
  const kind = record.kind === "periodic" ? "periodic" : record.kind === "one_shot" ? "one_shot" : undefined;
  const prompt = optionalString(record.prompt);
  if (!id || !kind || !prompt) return undefined;
  const createdAt = typeof record.createdAt === "number" ? record.createdAt : 0;
  const expiresAt = typeof record.expiresAt === "number" ? record.expiresAt : 0;
  const nextRunAt = typeof record.nextRunAt === "number" ? record.nextRunAt : expiresAt;
  const timer: PulseTimer = {
    id,
    kind,
    prompt,
    maxRuns:
      typeof record.maxRuns === "number"
        ? Math.min(DAEMON_PULSE_HARD_MAX_RUNS, Math.max(1, record.maxRuns))
        : DAEMON_PULSE_DEFAULT_MAX_RUNS,
    runs: typeof record.runs === "number" && record.runs >= 0 ? record.runs : 0,
    ttlMinutes:
      typeof record.ttlMinutes === "number"
        ? Math.min(DAEMON_PULSE_MAX_TTL_MINUTES, Math.max(1, record.ttlMinutes))
        : DAEMON_PULSE_DEFAULT_TTL_MINUTES,
    autoPauseWhenTreeIdle: record.autoPauseWhenTreeIdle !== false,
    createdAt,
    expiresAt,
    nextRunAt,
  };
  const label = optionalString(record.label);
  if (label) timer.label = clipText(label, 120);
  const targetWorker = optionalString(record.targetWorker);
  if (targetWorker) timer.targetWorker = targetWorker;
  if (typeof record.delaySec === "number") timer.delaySec = record.delaySec;
  if (typeof record.intervalSec === "number") timer.intervalSec = record.intervalSec;
  if (typeof record.lastRunAt === "number") timer.lastRunAt = record.lastRunAt;
  return timer;
}

function normalizeWatch(raw: unknown): PulseWatch | undefined {
  const record = asRecord(raw);
  const id = optionalString(record.id);
  if (!id) return undefined;
  const sources = Array.isArray(record.sources)
    ? record.sources.filter((s): s is WorkerOutputSource =>
        DAEMON_PULSE_WATCH_SOURCES.includes(s as WorkerOutputSource),
      )
    : [];
  const keywords = Array.isArray(record.keywords)
    ? record.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    : undefined;
  const excludeKeywords = Array.isArray(record.excludeKeywords)
    ? record.excludeKeywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    : undefined;
  const regex = optionalString(record.regex);
  const once = record.once === true;
  const watch: PulseWatch = {
    id,
    targetWorker: optionalString(record.targetWorker) ?? "*",
    sources: sources.length > 0 ? sources : [...DAEMON_PULSE_DEFAULT_WATCH_SOURCES],
    matchMode: record.matchMode === "all" ? "all" : "any",
    caseSensitive: record.caseSensitive === true,
    once,
    cooldownSec:
      typeof record.cooldownSec === "number"
        ? Math.max(0, record.cooldownSec)
        : once
          ? 0
          : DAEMON_PULSE_DEFAULT_COOLDOWN_SEC,
    ttlMinutes:
      typeof record.ttlMinutes === "number"
        ? Math.min(DAEMON_PULSE_MAX_TTL_MINUTES, Math.max(1, record.ttlMinutes))
        : DAEMON_PULSE_DEFAULT_TTL_MINUTES,
    maxHits:
      typeof record.maxHits === "number"
        ? Math.min(DAEMON_PULSE_HARD_MAX_HITS, Math.max(1, record.maxHits))
        : DAEMON_PULSE_DEFAULT_MAX_HITS,
    hits: typeof record.hits === "number" && record.hits >= 0 ? record.hits : 0,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
  };
  const targetProfile = optionalString(record.targetProfile);
  if (targetProfile) watch.targetProfile = targetProfile;
  if (keywords && keywords.length > 0) watch.keywords = keywords;
  if (excludeKeywords && excludeKeywords.length > 0) watch.excludeKeywords = excludeKeywords;
  if (regex) watch.regex = regex;
  if (typeof record.lastHitAt === "number") watch.lastHitAt = record.lastHitAt;
  const label = optionalString(record.label);
  if (label) watch.label = clipText(label, 120);
  const note = optionalString(record.note);
  if (note) watch.note = clipText(note, 240);
  return watch;
}

function normalizeMetricAutoAction(raw: unknown): MetricAutoAction | undefined {
  const record = asRecord(raw);
  const type = optionalString(record.type) as MetricAutoActionType | undefined;
  if (!type || !DAEMON_PULSE_METRIC_ACTION_TYPES.includes(type)) return undefined;
  switch (type) {
    case "switch_model": {
      const action: MetricAutoActionSwitchModel = { type };
      const model = optionalString(record.model);
      const thinkingLevel = optionalString(record.thinkingLevel);
      const reason = optionalString(record.reason);
      if (model) action.model = clipText(model, 160);
      if (thinkingLevel) action.thinkingLevel = clipText(thinkingLevel, 40);
      if (reason) action.reason = clipText(reason, 200);
      if (typeof record.interrupt === "boolean") action.interrupt = record.interrupt;
      if (typeof record.recover === "boolean") action.recover = record.recover;
      return action;
    }
    case "advisory_steer": {
      const message = typeof record.message === "string" ? record.message.trim() : "";
      if (!message) return undefined;
      return {
        type,
        message: clipText(message, 1200),
        ...(record.urgent === true ? { urgent: true } : {}),
      };
    }
    case "prefetch_history": {
      const action: MetricAutoActionPrefetchHistory = { type };
      if (typeof record.limit === "number" && Number.isFinite(record.limit)) {
        action.limit = Math.min(200, Math.max(1, Math.floor(record.limit)));
      }
      if (typeof record.tail === "boolean") action.tail = record.tail;
      if (typeof record.onlyErrors === "boolean") action.onlyErrors = record.onlyErrors;
      if (typeof record.includeTools === "boolean") action.includeTools = record.includeTools;
      const grep = optionalString(record.grep);
      if (grep) action.grep = clipText(grep, 160);
      return action;
    }
    case "ui_notice": {
      const message = typeof record.message === "string" ? record.message.trim() : "";
      if (!message) return undefined;
      const action: MetricAutoActionUiNotice = { type, message: clipText(message, 600) };
      const title = optionalString(record.title);
      if (title) action.title = clipText(title, 120);
      if (record.level === "warning" || record.level === "error" || record.level === "info") {
        action.level = record.level;
      }
      const dedupeKey = optionalString(record.dedupeKey);
      if (dedupeKey) action.dedupeKey = clipText(dedupeKey, 160);
      return action;
    }
    case "record_observation": {
      const summary = typeof record.summary === "string" ? record.summary.trim() : "";
      if (!summary) return undefined;
      const action: MetricAutoActionRecordObservation = { type, summary: clipText(summary, 600) };
      const category = optionalString(record.category);
      if (category) action.category = clipText(category, 80);
      return action;
    }
    default:
      return undefined;
  }
}

function normalizeMetricWatch(raw: unknown): MetricWatch | undefined {
  const record = asRecord(raw);
  const id = optionalString(record.id);
  if (!id) return undefined;
  const metric = optionalString(record.metric) as MetricWatchMetric | undefined;
  if (!metric || !DAEMON_PULSE_METRIC_METRICS.includes(metric)) return undefined;
  const opRaw = optionalString(record.op) as MetricCompareOp | undefined;
  const op: MetricCompareOp = opRaw && DAEMON_PULSE_METRIC_OPS.includes(opRaw) ? opRaw : ">=";
  const threshold =
    typeof record.threshold === "number" && Number.isFinite(record.threshold) ? record.threshold : 0;
  const targetStatusRaw = record.targetStatus;
  const targetStatus = Array.isArray(targetStatusRaw)
    ? targetStatusRaw.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : typeof targetStatusRaw === "string" && targetStatusRaw.trim()
      ? [targetStatusRaw.trim()]
      : undefined;
  const autoActions = Array.isArray(record.autoActions)
    ? record.autoActions
        .map(normalizeMetricAutoAction)
        .filter((a): a is MetricAutoAction => Boolean(a))
        .slice(0, DAEMON_PULSE_MAX_AUTO_ACTIONS)
    : [];
  const wakeRaw = optionalString(record.wakeDaemon) as MetricWatchWakeMode | undefined;
  // P2-15: mirror the add_metric_watch default policy for watches loaded from disk.
  const wakeDaemon: MetricWatchWakeMode =
    wakeRaw && DAEMON_PULSE_METRIC_WAKE_MODES.includes(wakeRaw)
      ? wakeRaw
      : defaultWakeDaemonFor(autoActions);
  const watch: MetricWatch = {
    id,
    metric,
    op,
    threshold,
    targetWorker: optionalString(record.targetWorker) ?? "*",
    requireZeroProcessActivity: record.requireZeroProcessActivity === true,
    cooldownSec:
      typeof record.cooldownSec === "number"
        ? Math.min(
            DAEMON_PULSE_MAX_METRIC_COOLDOWN_SEC,
            Math.max(DAEMON_PULSE_MIN_METRIC_COOLDOWN_SEC, record.cooldownSec),
          )
        : DAEMON_PULSE_DEFAULT_METRIC_COOLDOWN_SEC,
    once: record.once === true,
    maxHits:
      typeof record.maxHits === "number"
        ? Math.min(DAEMON_PULSE_HARD_MAX_METRIC_HITS, Math.max(1, record.maxHits))
        : DAEMON_PULSE_DEFAULT_METRIC_MAX_HITS,
    hits: typeof record.hits === "number" && record.hits >= 0 ? record.hits : 0,
    ttlMinutes:
      typeof record.ttlMinutes === "number"
        ? Math.min(DAEMON_PULSE_MAX_TTL_MINUTES, Math.max(1, record.ttlMinutes))
        : DAEMON_PULSE_DEFAULT_METRIC_TTL_MINUTES,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
    autoPauseWhenTreeIdle: record.autoPauseWhenTreeIdle !== false,
    wakeDaemon,
    autoActions,
  };
  const targetProfile = optionalString(record.targetProfile);
  if (targetProfile) watch.targetProfile = targetProfile;
  if (targetStatus && targetStatus.length > 0) watch.targetStatus = targetStatus;
  const toolName = optionalString(record.toolName);
  if (toolName) watch.toolName = toolName;
  const label = optionalString(record.label);
  if (label) watch.label = clipText(label, 120);
  const prompt = optionalString(record.prompt);
  if (prompt) watch.prompt = clipText(prompt, DAEMON_PULSE_PROMPT_MAX);
  if (typeof record.lastTriggeredAt === "number") watch.lastTriggeredAt = record.lastTriggeredAt;
  return watch;
}

function normalizeTriggersFile(raw: unknown): PulseTriggersFile {
  const record = asRecord(raw);
  const timers = Array.isArray(record.timers)
    ? record.timers.map(normalizeTimer).filter((t): t is PulseTimer => Boolean(t))
    : [];
  const watches = Array.isArray(record.watches)
    ? record.watches.map(normalizeWatch).filter((w): w is PulseWatch => Boolean(w))
    : [];
  const metricWatches = Array.isArray(record.metricWatches)
    ? record.metricWatches
        .map(normalizeMetricWatch)
        .filter((w): w is MetricWatch => Boolean(w))
    : [];
  return {
    version: 1,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    timers: timers.slice(0, DAEMON_PULSE_MAX_TIMERS),
    watches: watches.slice(0, DAEMON_PULSE_MAX_WATCHES),
    metricWatches: metricWatches.slice(0, DAEMON_PULSE_MAX_METRIC_WATCHES),
  };
}

export function readTriggersFile(stateDir: string): PulseTriggersFile {
  const file = triggersFilePath(stateDir);
  if (!existsSync(file)) return emptyTriggers();
  try {
    return normalizeTriggersFile(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return emptyTriggers();
  }
}

export function writeTriggersFile(stateDir: string, file: PulseTriggersFile): void {
  const target = triggersFilePath(stateDir);
  const payload = {
    version: 1,
    updatedAt: Number.isFinite(file.updatedAt) ? file.updatedAt : Date.now(),
    timers: file.timers,
    watches: file.watches,
    metricWatches: file.metricWatches ?? [],
  };
  atomicWriteFileSync(target, `${JSON.stringify(payload, null, 2)}\n`);
}

function normalizePin(raw: unknown): PulsePin | undefined {
  const record = asRecord(raw);
  const id = optionalString(record.id);
  const content = typeof record.content === "string" ? record.content.trim() : "";
  if (!id || !content) return undefined;
  const pin: PulsePin = {
    id,
    content,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
  };
  const label = optionalString(record.label);
  if (label) pin.label = clipText(label, 120);
  return pin;
}

function normalizePulseMemoryFile(raw: unknown): PulseMemoryFile {
  const record = asRecord(raw);
  const pins = Array.isArray(record.pins)
    ? record.pins.map(normalizePin).filter((p): p is PulsePin => Boolean(p))
    : [];
  const ledger = Array.isArray(record.ledger)
    ? record.ledger
        .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
        .map((line) => line.replace(/\s+/g, " ").trim())
        .slice(-DAEMON_PULSE_LEDGER_LIMIT)
    : [];
  const memory: PulseMemoryFile = {
    version: 1,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    pins: pins.slice(0, DAEMON_PULSE_MAX_PINS),
    ledger,
  };
  const note = optionalString(record.pendingTurnNote);
  if (note) memory.pendingTurnNote = clipText(note.replace(/\s+/g, " "), DAEMON_PULSE_TURN_NOTE_MAX);
  return memory;
}

export function readPulseMemoryFile(stateDir: string): PulseMemoryFile {
  const file = pulseMemoryFilePath(stateDir);
  if (!existsSync(file)) return emptyPulseMemory();
  try {
    return normalizePulseMemoryFile(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return emptyPulseMemory();
  }
}

export function writePulseMemoryFile(stateDir: string, memory: PulseMemoryFile): void {
  const target = pulseMemoryFilePath(stateDir);
  const pending = optionalString(memory.pendingTurnNote);
  const payload: Record<string, unknown> = {
    version: 1,
    updatedAt: Number.isFinite(memory.updatedAt) ? memory.updatedAt : Date.now(),
    pins: memory.pins.slice(0, DAEMON_PULSE_MAX_PINS),
    ledger: memory.ledger.map((line) => line.replace(/\s+/g, " ").trim()).slice(-DAEMON_PULSE_LEDGER_LIMIT),
  };
  if (pending) payload.pendingTurnNote = clipText(pending, DAEMON_PULSE_TURN_NOTE_MAX);
  atomicWriteFileSync(target, `${JSON.stringify(payload, null, 2)}\n`);
}

export interface PruneResult<T> {
  file: T;
  changed: boolean;
}

/** Drop TTL-expired / exhausted timers, watches & metric watches. */
export function pruneExpiredTriggers(
  file: PulseTriggersFile,
  now: number,
): PruneResult<PulseTriggersFile> {
  const timers = file.timers.filter((t) => t.expiresAt > now && t.runs < t.maxRuns);
  const watches = file.watches.filter((w) => w.expiresAt > now && w.hits < w.maxHits);
  const metricWatchesBefore = file.metricWatches ?? [];
  const metricWatches = metricWatchesBefore.filter(
    (w) => w.expiresAt > now && w.hits < w.maxHits && !(w.once && w.hits >= 1),
  );
  const changed =
    timers.length !== file.timers.length ||
    watches.length !== file.watches.length ||
    metricWatches.length !== metricWatchesBefore.length;
  return {
    file: changed ? { ...file, timers, watches, metricWatches } : file,
    changed,
  };
}

function pruneExpiredPins(memory: PulseMemoryFile, now: number): PulseMemoryFile {
  const pins = memory.pins.filter((p) => p.expiresAt > now);
  if (pins.length === memory.pins.length) return memory;
  return { ...memory, pins };
}

const TRIGGERS_LOCK_SUFFIX = ".lock";
const PULSE_MEMORY_LOCK_SUFFIX = ".lock";

function withTriggersLock<T>(stateDir: string, fn: () => T): T {
  const target = triggersFilePath(stateDir);
  return withFileLockSync(`${target}${TRIGGERS_LOCK_SUFFIX}`, fn);
}

function withPulseMemoryLock<T>(stateDir: string, fn: () => T): T {
  const target = pulseMemoryFilePath(stateDir);
  return withFileLockSync(`${target}${PULSE_MEMORY_LOCK_SUFFIX}`, fn);
}

/** Append a single-line ledger record (rolling cap 40) and return the new ledger. */
export function appendPulseLedger(stateDir: string, line: string, now = Date.now()): string[] {
  return withPulseMemoryLock(stateDir, () => {
    const memory = readPulseMemoryFile(stateDir);
    const clean = line.replace(/\s+/g, " ").trim();
    const ledger = clean
      ? [...memory.ledger, clipText(clean, 400)].slice(-DAEMON_PULSE_LEDGER_LIMIT)
      : memory.ledger.slice(-DAEMON_PULSE_LEDGER_LIMIT);
    writePulseMemoryFile(stateDir, {
      version: 1,
      updatedAt: now,
      pins: pruneExpiredPins(memory, now).pins,
      ledger,
      ...(memory.pendingTurnNote ? { pendingTurnNote: memory.pendingTurnNote } : {}),
    });
    return ledger;
  });
}

/** Read active timers/watches/pins + rolling ledger for the daemon working-set snapshot. */
export function buildDaemonPulseSnapshot(stateDir: string, now = Date.now()): DaemonPulseSnapshot {
  const triggers = pruneExpiredTriggers(readTriggersFile(stateDir), now).file;
  const memory = pruneExpiredPins(readPulseMemoryFile(stateDir), now);
  return {
    timers: triggers.timers,
    watches: triggers.watches,
    metricWatches: triggers.metricWatches ?? [],
    pins: memory.pins,
    ledger: memory.ledger.slice(-DAEMON_PULSE_LEDGER_LIMIT),
    generatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Action handlers shared by the frontstage engine (IPC) and degraded disk fallback
// ---------------------------------------------------------------------------

function normalizeKeywordList(
  raw: unknown,
  field: string,
): { ok: boolean; value?: string[]; error?: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, error: `${field}_must_be_array` };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return { ok: false, error: `${field}_invalid_entry` };
    }
    out.push(item);
  }
  return { ok: true, value: out };
}

function normalizeSources(
  raw: unknown,
): { ok: true; value: WorkerOutputSource[] } | { ok: false; error?: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [...DAEMON_PULSE_DEFAULT_WATCH_SOURCES] };
  }
  if (!Array.isArray(raw)) return { ok: false, error: "sources_must_be_array" };
  const out: WorkerOutputSource[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !DAEMON_PULSE_WATCH_SOURCES.includes(item as WorkerOutputSource)) {
      return { ok: false, error: `invalid_source:${String(item)}` };
    }
    if (!out.includes(item as WorkerOutputSource)) out.push(item as WorkerOutputSource);
  }
  if (out.length === 0) return { ok: false, error: "sources_empty" };
  return { ok: true, value: out };
}

/** Strict validation for one declarative metric-watch autoAction. */
function validateMetricAutoAction(
  raw: unknown,
): { ok: boolean; value?: MetricAutoAction; error?: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "auto_action_must_be_object" };
  }
  const record = raw as Record<string, unknown>;
  const type = optionalString(record.type);
  if (!type || !DAEMON_PULSE_METRIC_ACTION_TYPES.includes(type as MetricAutoActionType)) {
    return { ok: false, error: `invalid_auto_action_type:${String(type ?? "missing")}` };
  }
  switch (type as MetricAutoActionType) {
    case "switch_model": {
      const action: MetricAutoActionSwitchModel = { type: "switch_model" };
      const model = optionalString(record.model);
      const thinkingLevel = optionalString(record.thinkingLevel);
      const reason = optionalString(record.reason);
      if (record.model !== undefined && typeof record.model !== "string") {
        return { ok: false, error: "switch_model_model_invalid" };
      }
      if (record.thinkingLevel !== undefined && typeof record.thinkingLevel !== "string") {
        return { ok: false, error: "switch_model_thinkingLevel_invalid" };
      }
      if (model) action.model = clipText(model, 160);
      if (thinkingLevel) action.thinkingLevel = clipText(thinkingLevel, 40);
      if (reason) action.reason = clipText(reason, 200);
      if (typeof record.interrupt === "boolean") action.interrupt = record.interrupt;
      if (typeof record.recover === "boolean") action.recover = record.recover;
      return { ok: true, value: action };
    }
    case "advisory_steer": {
      const message = typeof record.message === "string" ? record.message.trim() : "";
      if (!message) return { ok: false, error: "advisory_steer_message_required" };
      return {
        ok: true,
        value: {
          type: "advisory_steer",
          message: clipText(message, 1200),
          ...(record.urgent === true ? { urgent: true } : {}),
        },
      };
    }
    case "prefetch_history": {
      const action: MetricAutoActionPrefetchHistory = { type: "prefetch_history" };
      if (record.limit !== undefined) {
        if (typeof record.limit !== "number" || !Number.isFinite(record.limit) || record.limit < 1) {
          return { ok: false, error: "prefetch_history_limit_invalid" };
        }
        action.limit = Math.min(200, Math.max(1, Math.floor(record.limit)));
      }
      if (typeof record.tail === "boolean") action.tail = record.tail;
      if (typeof record.onlyErrors === "boolean") action.onlyErrors = record.onlyErrors;
      if (typeof record.includeTools === "boolean") action.includeTools = record.includeTools;
      if (record.grep !== undefined && typeof record.grep !== "string") {
        return { ok: false, error: "prefetch_history_grep_invalid" };
      }
      const grep = optionalString(record.grep);
      if (grep) action.grep = clipText(grep, 160);
      return { ok: true, value: action };
    }
    case "ui_notice": {
      const message = typeof record.message === "string" ? record.message.trim() : "";
      if (!message) return { ok: false, error: "ui_notice_message_required" };
      const action: MetricAutoActionUiNotice = {
        type: "ui_notice",
        message: clipText(message, 600),
      };
      const title = optionalString(record.title);
      if (title) action.title = clipText(title, 120);
      if (record.level !== undefined) {
        if (record.level !== "info" && record.level !== "warning" && record.level !== "error") {
          return { ok: false, error: "ui_notice_level_invalid" };
        }
        action.level = record.level;
      }
      const dedupeKey = optionalString(record.dedupeKey);
      if (dedupeKey) action.dedupeKey = clipText(dedupeKey, 160);
      return { ok: true, value: action };
    }
    case "record_observation": {
      const summary = typeof record.summary === "string" ? record.summary.trim() : "";
      if (!summary) return { ok: false, error: "record_observation_summary_required" };
      const action: MetricAutoActionRecordObservation = {
        type: "record_observation",
        summary: clipText(summary, 600),
      };
      const category = optionalString(record.category);
      if (category) action.category = clipText(category, 80);
      return { ok: true, value: action };
    }
    default:
      return { ok: false, error: `invalid_auto_action_type:${type}` };
  }
}

function defaultWakeDaemonFor(actions: readonly MetricAutoAction[]): MetricWatchWakeMode {
  return actions.some((action) => action.type === "switch_model" || action.type === "advisory_steer")
    ? "on_action_error"
    : "always";
}

/**
 * Apply one `daemon_triggers` action to `<stateDir>/triggers.json`. Pure disk semantics so it
 * serves both the frontstage engine (IPC path) and the degraded fallback inside the daemon
 * subprocess (old host without `/ipc/policy-action`).
 */
export function applyTriggerAction(
  stateDir: string,
  rawParams: Record<string, unknown>,
  now = Date.now(),
): PulseActionResult {
  const root = stateRoot(stateDir);
  const params = asRecord(rawParams);
  const action = String(params.action ?? "").trim();
  let triggers = readTriggersFile(root);
  const pruned = pruneExpiredTriggers(triggers, now);
  triggers = pruned.file;
  let changed = pruned.changed;
  const finish = (result: PulseActionResult): PulseActionResult => {
    if (changed) writeTriggersFile(root, { ...triggers, updatedAt: now });
    return result;
  };

  switch (action) {
    case "add_timer": {
      const kindRaw = String(params.kind ?? "").trim();
      if (kindRaw !== "one_shot" && kindRaw !== "periodic") {
        return finish({ ok: false, error: "invalid_timer_kind" });
      }
      if (triggers.timers.length >= DAEMON_PULSE_MAX_TIMERS) {
        return finish({ ok: false, error: "timer_limit_reached" });
      }
      const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
      if (!prompt) return finish({ ok: false, error: "prompt_required" });
      if (prompt.length > DAEMON_PULSE_PROMPT_MAX) {
        return finish({ ok: false, error: "prompt_too_long", max: DAEMON_PULSE_PROMPT_MAX });
      }
      const taken = [...triggers.timers.map((t) => t.id), ...triggers.watches.map((w) => w.id)];
      const idResult = resolveNewId(params.id, "t", taken);
      if (!idResult.ok) return finish({ ok: false, error: idResult.error ?? "invalid_id" });
      const label = optionalString(params.label);
      const targetWorker = optionalString(params.targetWorker);
      const ttlMinutes = clampNumber(
        params.ttlMinutes,
        DAEMON_PULSE_DEFAULT_TTL_MINUTES,
        1,
        DAEMON_PULSE_MAX_TTL_MINUTES,
      );
      const ttlMs = ttlMinutes * 60_000;

      if (kindRaw === "one_shot") {
        const delaySec = typeof params.delaySec === "number" ? params.delaySec : Number.NaN;
        if (!Number.isFinite(delaySec) || delaySec < DAEMON_PULSE_MIN_ONE_SHOT_DELAY_SEC) {
          return finish({
            ok: false,
            error: `delaySec must be >= ${DAEMON_PULSE_MIN_ONE_SHOT_DELAY_SEC}`,
          });
        }
        if (delaySec > DAEMON_PULSE_MAX_DELAY_SEC) {
          return finish({ ok: false, error: "delaySec_too_large" });
        }
        const nextRunAt = now + Math.round(delaySec * 1000);
        const timer: PulseTimer = {
          id: idResult.value,
          kind: "one_shot",
          prompt,
          ...(label ? { label: clipText(label, 120) } : {}),
          ...(targetWorker ? { targetWorker } : {}),
          delaySec: Math.round(delaySec),
          maxRuns: 1,
          runs: 0,
          ttlMinutes,
          autoPauseWhenTreeIdle: false,
          createdAt: now,
          // P1-4: a one_shot with delaySec >= ttlMinutes * 60 must never expire before it fires.
          // Give it a 60s grace window after its scheduled fire time.
          expiresAt: Math.max(now + ttlMs, nextRunAt + 60_000),
          nextRunAt,
        };
        triggers = { ...triggers, timers: [...triggers.timers, timer] };
        changed = true;
        return finish({ ok: true, timer });
      }

      const intervalSec = typeof params.intervalSec === "number" ? params.intervalSec : Number.NaN;
      if (!Number.isFinite(intervalSec) || intervalSec < DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC) {
        return finish({
          ok: false,
          error: `intervalSec must be >= ${DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC}`,
        });
      }
      if (intervalSec > DAEMON_PULSE_MAX_INTERVAL_SEC) {
        return finish({ ok: false, error: "intervalSec_too_large" });
      }
      const maxRuns = Math.round(
        clampNumber(params.maxRuns, DAEMON_PULSE_DEFAULT_MAX_RUNS, 1, DAEMON_PULSE_HARD_MAX_RUNS),
      );
      const autoPauseWhenTreeIdle = params.autoPauseWhenTreeIdle !== false;
      const timer: PulseTimer = {
        id: idResult.value,
        kind: "periodic",
        prompt,
        ...(label ? { label: clipText(label, 120) } : {}),
        ...(targetWorker ? { targetWorker } : {}),
        intervalSec: Math.round(intervalSec),
        maxRuns,
        runs: 0,
        ttlMinutes,
        autoPauseWhenTreeIdle,
        createdAt: now,
        expiresAt: now + ttlMs,
        nextRunAt: now + Math.round(intervalSec * 1000),
      };
      triggers = { ...triggers, timers: [...triggers.timers, timer] };
      changed = true;
      return finish({ ok: true, timer });
    }

    case "add_watch": {
      if (triggers.watches.length >= DAEMON_PULSE_MAX_WATCHES) {
        return finish({ ok: false, error: "watch_limit_reached" });
      }
      const targetWorker = optionalString(params.targetWorker) ?? "*";
      const targetProfile = optionalString(params.targetProfile);
      const sources = normalizeSources(params.sources);
      if (!sources.ok) return finish({ ok: false, error: sources.error ?? "sources_invalid" });
      const keywords = normalizeKeywordList(params.keywords, "keywords");
      if (!keywords.ok) return finish({ ok: false, error: keywords.error ?? "keywords_invalid" });
      const excludeKeywords = normalizeKeywordList(params.excludeKeywords, "excludeKeywords");
      if (!excludeKeywords.ok) {
        return finish({ ok: false, error: excludeKeywords.error ?? "excludeKeywords_invalid" });
      }
      const regexRaw = typeof params.regex === "string" && params.regex.trim() ? params.regex : undefined;
      const hasKeywords = Boolean(keywords.value && keywords.value.length > 0);
      if (!hasKeywords && !regexRaw) {
        return finish({ ok: false, error: "keywords_or_regex_required" });
      }
      const caseSensitive = params.caseSensitive === true;
      if (regexRaw) {
        const validation = validateWatchRegex(regexRaw, caseSensitive);
        if (!validation.ok) {
          return finish({ ok: false, error: validation.reason ?? "regex_invalid" });
        }
      }
      const taken = [...triggers.timers.map((t) => t.id), ...triggers.watches.map((w) => w.id)];
      const idResult = resolveNewId(params.id, "w", taken);
      if (!idResult.ok) return finish({ ok: false, error: idResult.error ?? "invalid_id" });
      const once = params.once === true;
      const cooldownSec = once
        ? 0
        : clampNumber(
            params.cooldownSec,
            DAEMON_PULSE_DEFAULT_COOLDOWN_SEC,
            DAEMON_PULSE_MIN_COOLDOWN_SEC,
            3600,
          );
      const ttlMinutes = clampNumber(
        params.ttlMinutes,
        DAEMON_PULSE_DEFAULT_TTL_MINUTES,
        1,
        DAEMON_PULSE_MAX_TTL_MINUTES,
      );
      const maxHits = Math.round(
        clampNumber(params.maxHits, DAEMON_PULSE_DEFAULT_MAX_HITS, 1, DAEMON_PULSE_HARD_MAX_HITS),
      );
      const label = optionalString(params.label);
      const note = optionalString(params.note);
      const watch: PulseWatch = {
        id: idResult.value,
        targetWorker,
        ...(targetProfile ? { targetProfile } : {}),
        sources: sources.value,
        ...(hasKeywords ? { keywords: keywords.value } : {}),
        matchMode: params.matchMode === "all" ? "all" : "any",
        caseSensitive,
        ...(excludeKeywords.value && excludeKeywords.value.length > 0
          ? { excludeKeywords: excludeKeywords.value }
          : {}),
        ...(regexRaw ? { regex: regexRaw } : {}),
        once,
        cooldownSec,
        ttlMinutes,
        maxHits,
        hits: 0,
        createdAt: now,
        expiresAt: now + ttlMinutes * 60_000,
        ...(label ? { label: clipText(label, 120) } : {}),
        ...(note ? { note: clipText(note, 240) } : {}),
      };
      triggers = { ...triggers, watches: [...triggers.watches, watch] };
      changed = true;
      return finish({ ok: true, watch });
    }

    case "add_metric_watch": {
      const metricWatches = triggers.metricWatches ?? [];
      if (metricWatches.length >= DAEMON_PULSE_MAX_METRIC_WATCHES) {
        return finish({ ok: false, error: "metric_watch_limit_reached" });
      }
      const metric = optionalString(params.metric) as MetricWatchMetric | undefined;
      if (!metric || !DAEMON_PULSE_METRIC_METRICS.includes(metric)) {
        return finish({ ok: false, error: "invalid_metric" });
      }
      const opRaw = optionalString(params.op) as MetricCompareOp | undefined;
      const op: MetricCompareOp = opRaw ?? ">=";
      if (!DAEMON_PULSE_METRIC_OPS.includes(op)) {
        return finish({ ok: false, error: "invalid_metric_op" });
      }
      if (
        typeof params.threshold !== "number" ||
        !Number.isFinite(params.threshold)
      ) {
        return finish({ ok: false, error: "threshold_must_be_finite_number" });
      }
      const threshold = params.threshold;
      let targetStatus: string[] | undefined;
      if (params.targetStatus !== undefined && params.targetStatus !== null) {
        if (typeof params.targetStatus === "string") {
          const trimmed = params.targetStatus.trim();
          if (trimmed) targetStatus = [trimmed];
        } else if (Array.isArray(params.targetStatus)) {
          const list: string[] = [];
          for (const item of params.targetStatus) {
            if (typeof item !== "string" || item.trim().length === 0) {
              return finish({ ok: false, error: "invalid_target_status" });
            }
            if (!list.includes(item.trim())) list.push(item.trim());
          }
          if (list.length > 0) targetStatus = list;
        } else {
          return finish({ ok: false, error: "invalid_target_status" });
        }
      }
      let autoActions: MetricAutoAction[] = [];
      if (params.autoActions !== undefined && params.autoActions !== null) {
        if (!Array.isArray(params.autoActions)) {
          return finish({ ok: false, error: "autoActions_must_be_array" });
        }
        if (params.autoActions.length > DAEMON_PULSE_MAX_AUTO_ACTIONS) {
          return finish({ ok: false, error: "too_many_auto_actions", max: DAEMON_PULSE_MAX_AUTO_ACTIONS });
        }
        const parsed: MetricAutoAction[] = [];
        for (const rawAction of params.autoActions) {
          const result = validateMetricAutoAction(rawAction);
          if (!result.ok || !result.value) {
            return finish({ ok: false, error: result.error ?? "invalid_auto_action" });
          }
          parsed.push(result.value);
        }
        autoActions = parsed;
      }
      let wakeDaemon: MetricWatchWakeMode;
      if (params.wakeDaemon !== undefined && params.wakeDaemon !== null) {
        const wakeRaw = optionalString(params.wakeDaemon) as MetricWatchWakeMode | undefined;
        if (!wakeRaw || !DAEMON_PULSE_METRIC_WAKE_MODES.includes(wakeRaw)) {
          return finish({ ok: false, error: "invalid_wakeDaemon" });
        }
        wakeDaemon = wakeRaw;
      } else {
        wakeDaemon = defaultWakeDaemonFor(autoActions);
      }
      const taken = [
        ...triggers.timers.map((t) => t.id),
        ...triggers.watches.map((w) => w.id),
        ...metricWatches.map((w) => w.id),
      ];
      const idResult = resolveNewId(params.id, "mw", taken);
      if (!idResult.ok) return finish({ ok: false, error: idResult.error ?? "invalid_id" });
      const ttlMinutes = clampNumber(
        params.ttlMinutes,
        DAEMON_PULSE_DEFAULT_METRIC_TTL_MINUTES,
        1,
        DAEMON_PULSE_MAX_TTL_MINUTES,
      );
      const cooldownSec = clampNumber(
        params.cooldownSec,
        DAEMON_PULSE_DEFAULT_METRIC_COOLDOWN_SEC,
        DAEMON_PULSE_MIN_METRIC_COOLDOWN_SEC,
        3600,
      );
      const maxHits = Math.round(
        clampNumber(
          params.maxHits,
          DAEMON_PULSE_DEFAULT_METRIC_MAX_HITS,
          1,
          DAEMON_PULSE_HARD_MAX_METRIC_HITS,
        ),
      );
      const label = optionalString(params.label);
      const prompt = optionalString(params.prompt);
      const targetProfile = optionalString(params.targetProfile);
      const toolName = optionalString(params.toolName);
      const watch: MetricWatch = {
        id: idResult.value,
        metric,
        op,
        threshold,
        targetWorker: optionalString(params.targetWorker) ?? "*",
        ...(targetProfile ? { targetProfile } : {}),
        ...(targetStatus ? { targetStatus } : {}),
        ...(toolName ? { toolName } : {}),
        requireZeroProcessActivity: params.requireZeroProcessActivity === true,
        cooldownSec,
        once: params.once === true,
        maxHits,
        hits: 0,
        ttlMinutes,
        createdAt: now,
        expiresAt: now + ttlMinutes * 60_000,
        autoPauseWhenTreeIdle: params.autoPauseWhenTreeIdle !== false,
        wakeDaemon,
        autoActions,
        ...(label ? { label: clipText(label, 120) } : {}),
        ...(prompt ? { prompt: clipText(prompt, DAEMON_PULSE_PROMPT_MAX) } : {}),
      };
      triggers = { ...triggers, metricWatches: [...metricWatches, watch] };
      changed = true;
      return finish({ ok: true, metricWatch: watch });
    }

    case "remove": {
      const id = optionalString(params.id);
      if (!id) return finish({ ok: false, error: "id_required" });
      const timers = triggers.timers.filter((t) => t.id !== id);
      const watches = triggers.watches.filter((w) => w.id !== id);
      const metricWatchesBefore = triggers.metricWatches ?? [];
      const metricWatches = metricWatchesBefore.filter((w) => w.id !== id);
      const removedTimer = timers.length !== triggers.timers.length;
      const removedWatch = watches.length !== triggers.watches.length;
      const removedMetricWatch = metricWatches.length !== metricWatchesBefore.length;
      if (!removedTimer && !removedWatch && !removedMetricWatch) {
        return finish({ ok: false, error: "trigger_not_found", id });
      }
      triggers = { ...triggers, timers, watches, metricWatches };
      changed = true;
      return finish({
        ok: true,
        removed: true,
        kind: removedTimer ? "timer" : removedWatch ? "watch" : "metric_watch",
        id,
      });
    }

    case "list": {
      return finish({
        ok: true,
        timers: triggers.timers,
        watches: triggers.watches,
        metricWatches: triggers.metricWatches ?? [],
      });
    }

    case "clear": {
      const kind = String(params.kind ?? "all").trim();
      if (
        kind !== "all" &&
        kind !== "timers" &&
        kind !== "watches" &&
        kind !== "metric_watches"
      ) {
        return finish({ ok: false, error: "invalid_clear_kind" });
      }
      const metricWatchesBefore = triggers.metricWatches ?? [];
      const timers = kind === "watches" || kind === "metric_watches" ? triggers.timers : [];
      const watches = kind === "timers" || kind === "metric_watches" ? triggers.watches : [];
      const metricWatches =
        kind === "all" || kind === "metric_watches" ? [] : metricWatchesBefore;
      const removedTimers = triggers.timers.length - timers.length;
      const removedWatches = triggers.watches.length - watches.length;
      const removedMetricWatches = metricWatchesBefore.length - metricWatches.length;
      triggers = { ...triggers, timers, watches, metricWatches };
      changed = true;
      return finish({ ok: true, kind, removedTimers, removedWatches, removedMetricWatches });
    }

    default:
      return finish({ ok: false, error: `unknown_daemon_triggers_action:${action}` });
  }
}

/** Apply one `daemon_memory_pin` action to `<stateDir>/pulse-memory.json`. */
export function applyMemoryPinAction(
  stateDir: string,
  rawParams: Record<string, unknown>,
  now = Date.now(),
): PulseActionResult {
  const root = stateRoot(stateDir);
  const params = asRecord(rawParams);
  const action = String(params.action ?? "").trim();
  const memory = readPulseMemoryFile(root);
  const activeMemory = pruneExpiredPins(memory, now);
  let pins = activeMemory.pins;
  let pendingTurnNote = activeMemory.pendingTurnNote;
  let changed = activeMemory !== memory;
  const finish = (result: PulseActionResult): PulseActionResult => {
    if (changed) {
      writePulseMemoryFile(root, {
        version: 1,
        updatedAt: now,
        pins,
        ledger: activeMemory.ledger,
        ...(pendingTurnNote ? { pendingTurnNote } : {}),
      });
    }
    return result;
  };
  const totalCharsWith = (overrideId: string | undefined, overrideContent: string): number => {
    const base = pins.reduce(
      (sum, pin) => sum + (pin.id === overrideId ? overrideContent.length : pin.content.length),
      0,
    );
    // For a brand-new pin (`overrideId === undefined`) no existing entry is replaced, so the
    // new content must be added on top of the current total.
    return overrideId === undefined ? base + overrideContent.length : base;
  };

  switch (action) {
    case "pin": {
      const content = typeof params.content === "string" ? params.content.trim() : "";
      if (!content) return finish({ ok: false, error: "content_required" });
      if (pins.length >= DAEMON_PULSE_MAX_PINS) {
        return finish({ ok: false, error: "pin_limit_reached", max: DAEMON_PULSE_MAX_PINS });
      }
      const idResult = resolveNewId(
        params.id,
        "p",
        pins.map((pin) => pin.id),
      );
      if (!idResult.ok) return finish({ ok: false, error: idResult.error ?? "invalid_id" });
      const totalChars = totalCharsWith(undefined, content);
      if (totalChars > DAEMON_PULSE_PIN_CHAR_BUDGET) {
        return finish({
          ok: false,
          error: "pin_char_budget_exceeded",
          totalChars,
          budget: DAEMON_PULSE_PIN_CHAR_BUDGET,
        });
      }
      const ttlMinutes = clampNumber(
        params.ttlMinutes,
        DAEMON_PULSE_DEFAULT_PIN_TTL_MINUTES,
        1,
        DAEMON_PULSE_MAX_TTL_MINUTES,
      );
      const label = optionalString(params.label);
      const pin: PulsePin = {
        id: idResult.value,
        content,
        ...(label ? { label: clipText(label, 120) } : {}),
        createdAt: now,
        updatedAt: now,
        expiresAt: now + ttlMinutes * 60_000,
      };
      pins = [...pins, pin];
      changed = true;
      return finish({ ok: true, pin });
    }

    case "update_pin": {
      const id = optionalString(params.id);
      if (!id) return finish({ ok: false, error: "id_required" });
      const index = pins.findIndex((pin) => pin.id === id);
      if (index < 0) return finish({ ok: false, error: "pin_not_found", id });
      const existing = pins[index]!;
      const content =
        typeof params.content === "string" && params.content.trim()
          ? params.content.trim()
          : existing.content;
      const totalChars = totalCharsWith(id, content);
      if (totalChars > DAEMON_PULSE_PIN_CHAR_BUDGET) {
        return finish({
          ok: false,
          error: "pin_char_budget_exceeded",
          totalChars,
          budget: DAEMON_PULSE_PIN_CHAR_BUDGET,
        });
      }
      const ttlMinutes =
        typeof params.ttlMinutes === "number" && Number.isFinite(params.ttlMinutes)
          ? clampNumber(params.ttlMinutes, DAEMON_PULSE_DEFAULT_PIN_TTL_MINUTES, 1, DAEMON_PULSE_MAX_TTL_MINUTES)
          : undefined;
      const label = typeof params.label === "string" ? params.label.trim() : existing.label;
      const next: PulsePin = {
        ...existing,
        content,
        updatedAt: now,
        ...(ttlMinutes !== undefined ? { expiresAt: now + ttlMinutes * 60_000 } : {}),
        ...(label ? { label: clipText(label, 120) } : {}),
      };
      if (!label) delete next.label;
      pins = pins.map((pin, i) => (i === index ? next : pin));
      changed = true;
      return finish({ ok: true, pin: next });
    }

    case "unpin": {
      const id = optionalString(params.id);
      if (!id) return finish({ ok: false, error: "id_required" });
      const next = pins.filter((pin) => pin.id !== id);
      if (next.length === pins.length) return finish({ ok: false, error: "pin_not_found", id });
      pins = next;
      changed = true;
      return finish({ ok: true, removed: true, id });
    }

    case "list_pins": {
      return finish({ ok: true, pins });
    }

    case "clear_pins": {
      const removed = pins.length;
      pins = [];
      changed = true;
      return finish({ ok: true, removed });
    }

    case "set_turn_note": {
      const raw =
        typeof params.note === "string"
          ? params.note
          : typeof params.content === "string"
            ? params.content
            : typeof params.text === "string"
              ? params.text
              : "";
      const normalized = raw.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
      if (normalized.length > DAEMON_PULSE_TURN_NOTE_MAX) {
        return finish({
          ok: false,
          error: "turn_note_too_long",
          max: DAEMON_PULSE_TURN_NOTE_MAX,
          length: normalized.length,
        });
      }
      pendingTurnNote = normalized || undefined;
      changed = true;
      return finish({ ok: true, note: normalized });
    }

    default:
      return finish({ ok: false, error: `unknown_daemon_memory_pin_action:${action}` });
  }
}

// ---------------------------------------------------------------------------
// IPC helper: POST ${PI_DELEGATION_IPC_URL}/ipc/policy-action
// ---------------------------------------------------------------------------

export interface PolicyActionIpcOptions {
  ipcUrl?: string;
  ipcToken?: string;
  timeoutMs?: number;
}

export interface PolicyActionIpcResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  status?: number;
  notFound?: boolean;
  transport?: boolean;
}

/**
 * Forward a policy action to the frontstage host over the bridge IPC route.
 * Old hosts without `/ipc/policy-action` answer 404 (`notFound: true`); the caller then degrades
 * to direct atomic disk access instead of failing the tool call.
 */
export async function callPolicyAction(
  action: string,
  payload: Record<string, unknown>,
  options: PolicyActionIpcOptions = {},
): Promise<PolicyActionIpcResult> {
  const url = (options.ipcUrl ?? process.env.PI_DELEGATION_IPC_URL ?? "").trim();
  const token = (options.ipcToken ?? process.env.PI_DELEGATION_IPC_TOKEN ?? "").trim();
  if (!url || !token) {
    return { ok: false, error: "ipc_env_unset", transport: true };
  }
  try {
    const response = await fetch(`${url.replace(/\/+$/, "")}/ipc/policy-action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action, payload }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (response.status === 404) {
      return { ok: false, status: 404, error: "ipc_policy_action_not_found", notFound: true };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    const record = asRecord(body);
    if (response.ok && record.ok !== false) {
      return { ok: true, result: record.result };
    }
    return {
      ok: false,
      status: response.status,
      error: typeof record.error === "string" && record.error ? record.error : `http_${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      transport: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Watch matching & wakeup formatting
// ---------------------------------------------------------------------------

export function watchMatchesFrame(
  watch: PulseWatch,
  frame: WorkerOutputFrame,
  source: WorkerOutputSource,
  text: string,
): boolean {
  if (watch.targetWorker !== "*" && watch.targetWorker !== frame.worker) return false;
  if (watch.targetProfile && (frame.profile ?? "") !== watch.targetProfile) return false;
  if (!watch.sources.includes(source)) return false;
  const caseSensitive = watch.caseSensitive === true;
  const haystack = caseSensitive ? text : text.toLowerCase();
  for (const exclude of watch.excludeKeywords ?? []) {
    if (!exclude) continue;
    const needle = caseSensitive ? exclude : exclude.toLowerCase();
    if (haystack.includes(needle)) return false;
  }
  let keywordMatched: boolean | undefined;
  const keywords = watch.keywords ?? [];
  if (keywords.length > 0) {
    const results = keywords.map((keyword) =>
      haystack.includes(caseSensitive ? keyword : keyword.toLowerCase()),
    );
    keywordMatched = watch.matchMode === "all" ? results.every(Boolean) : results.some(Boolean);
  }
  let regexMatched: boolean | undefined;
  if (watch.regex) {
    const compiled = compileWatchRegex(watch.regex, caseSensitive);
    regexMatched = compiled ? compiled.test(text) : false;
  }
  if (keywordMatched !== undefined && regexMatched !== undefined) {
    return keywordMatched && regexMatched;
  }
  return Boolean(keywordMatched ?? regexMatched);
}

function buildWatchSample(frame: WorkerOutputFrame, text: string): string {
  const prefix = frame.toolName ? `[${frame.toolName}] ` : "";
  const body = sanitizeSingleLine(text, Math.max(0, DAEMON_PULSE_SAMPLE_MAX - prefix.length));
  return clipText(`${prefix}${body}`, DAEMON_PULSE_SAMPLE_MAX);
}

// ---------------------------------------------------------------------------
// M9.4 metric-watch evaluation (pure helpers)
// ---------------------------------------------------------------------------

/** Compact numeric formatting for metric values / thresholds in logs and wakeups. */
export function formatMetricValue(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

/** True when `value op threshold` holds. */
export function compareMetricValue(
  value: number,
  op: MetricCompareOp,
  threshold: number,
): boolean {
  switch (op) {
    case ">=":
      return value >= threshold;
    case ">":
      return value > threshold;
    case "<=":
      return value <= threshold;
    case "<":
      return value < threshold;
    case "==":
      return value === threshold;
    default:
      return false;
  }
}

/**
 * Normalize a host snapshot so `oldestActiveTool.dwellMs` is always a finite number (BR_WT SPI
 * 100% alignment): when the host omits it, derive it from `startedAt`/`now`. Never mutates input.
 */
export function normalizeWorkerHealthSnapshot(
  worker: WorkerHealthSnapshot,
  now: number,
): WorkerHealthSnapshot {
  const tool = worker.oldestActiveTool;
  if (!tool) return worker;
  const dwellMs =
    typeof tool.dwellMs === "number" && Number.isFinite(tool.dwellMs)
      ? tool.dwellMs
      : typeof tool.startedAt === "number" && Number.isFinite(tool.startedAt)
        ? Math.max(0, now - tool.startedAt)
        : 0;
  return { ...worker, oldestActiveTool: { ...tool, dwellMs } };
}

/** True when the health snapshot matches the watch's worker/profile/status/tool filters. */
export function metricWatchMatchesWorker(watch: MetricWatch, worker: WorkerHealthSnapshot): boolean {
  if (!worker || typeof worker.name !== "string" || !worker.name) return false;
  if (watch.targetWorker !== "*" && watch.targetWorker !== worker.name) return false;
  if (watch.targetProfile && (worker.profile ?? "") !== watch.targetProfile) return false;
  if (watch.targetStatus && watch.targetStatus.length > 0) {
    if (!watch.targetStatus.includes(String(worker.status ?? ""))) return false;
  }
  if (watch.metric === "tool_dwell_sec") {
    const tool = worker.oldestActiveTool;
    if (!tool) return false;
    if (watch.toolName && tool.toolName !== watch.toolName) return false;
  }
  return true;
}

/** Extract the numeric metric for a watch from a worker health snapshot (undefined = skip). */
export function metricValueForWatch(
  watch: MetricWatch,
  worker: WorkerHealthSnapshot,
  now: number,
): number | undefined {
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  switch (watch.metric) {
    case "ctx_tokens":
      return finite(worker.contextTokens) ? worker.contextTokens : undefined;
    case "ctx_pct": {
      if (finite(worker.contextPct)) return worker.contextPct;
      if (finite(worker.contextTokens) && finite(worker.contextWindow) && worker.contextWindow > 0) {
        return (worker.contextTokens / worker.contextWindow) * 100;
      }
      return undefined;
    }
    case "status_dwell_sec": {
      if (finite(worker.statusDwellMs)) return Math.max(0, worker.statusDwellMs) / 1000;
      if (finite(worker.statusEnteredAt)) return Math.max(0, now - worker.statusEnteredAt) / 1000;
      return undefined;
    }
    case "tool_dwell_sec": {
      const tool = worker.oldestActiveTool;
      if (!tool) return undefined;
      if (watch.toolName && tool.toolName !== watch.toolName) return undefined;
      if (finite(tool.dwellMs)) return Math.max(0, tool.dwellMs) / 1000;
      if (finite(tool.startedAt)) return Math.max(0, now - tool.startedAt) / 1000;
      return undefined;
    }
    case "stream_silence_sec": {
      if (finite(worker.streamSilenceMs)) return Math.max(0, worker.streamSilenceMs) / 1000;
      if (finite(worker.lastDeltaAt)) return Math.max(0, now - worker.lastDeltaAt) / 1000;
      return undefined;
    }
    case "reply_delta_sec": {
      if (finite(worker.replyDeltaMs)) return Math.max(0, worker.replyDeltaMs) / 1000;
      if (finite(worker.lastLlmReplyAt)) return Math.max(0, now - worker.lastLlmReplyAt) / 1000;
      return undefined;
    }
    case "error_streak":
      return finite(worker.errorStreak) ? worker.errorStreak : 0;
    case "retry_streak":
      return finite(worker.retryStreak) ? worker.retryStreak : 0;
    default:
      return undefined;
  }
}

/** True when at least one non-resident worker is in an active/busy/unsettled state. */
export function hasActiveMetricTree(workers: readonly WorkerHealthSnapshot[]): boolean {
  return workers.some((worker) => {
    if (!worker || worker.resident) return false;
    const lifecycle = String(worker.lifecycle ?? "active");
    if (lifecycle === "discarded" || lifecycle === "suspended") return false;
    return DAEMON_PULSE_METRIC_ACTIVE_STATUSES.has(String(worker.status ?? ""));
  });
}

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  "settled",
  "completed",
  "complete",
  "done",
  "failed",
  "error",
  "aborted",
  "cancelled",
  "canceled",
  "terminated",
  "idle",
  "offline",
]);

const TERMINAL_BG_JOB_STATUSES: ReadonlySet<string> = new Set([
  "exited",
  "completed",
  "complete",
  "done",
  "failed",
  "error",
  "stopped",
  "killed",
  "cancelled",
  "canceled",
  "terminated",
  "detached",
]);

const EXECUTING_STREAM_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "waiting_llm",
  "running_tool",
]);

const DEADLOCK_OFFLINE_STATUSES: ReadonlySet<string> = new Set([
  "offline",
  "stopped",
  "dead",
  "terminated",
]);

export interface DeadlockWorkerLike {
  name?: string;
  profile?: string;
  backend?: string;
  parent?: string;
  status?: string;
  lifecycle?: string;
  resident?: boolean;
  statusDwellMs?: number;
  streamSilenceMs?: number;
  lastDeltaAt?: number;
  activeToolCount?: number;
  oldestActiveTool?: Partial<WorkerHealthActiveTool> & { detach?: boolean; detached?: boolean };
  activeTaskId?: string;
  activeTaskStatus?: string;
  pendingTaskCount?: number;
  hasActiveTask?: boolean;
  hasNonTerminalTasks?: boolean;
  hasNonTerminalTask?: boolean;
  liveBgJobCount?: number;
  activeBgJobCount?: number;
  pendingJobs?: readonly unknown[];
  bgJobs?: readonly unknown[];
  quotaHalted?: boolean;
  haltMarker?: string;
  lastError?: string;
  model?: string;
  /** M10.4b: true (or overlay object) when the worker carries an active `stoppedWaiting` overlay. */
  stoppedWaiting?: boolean | { mode?: string; requestedAt?: number };
}

function isWorkerStoppedWaiting(worker: DeadlockWorkerLike): boolean {
  const sw = worker.stoppedWaiting;
  return sw === true || (typeof sw === "object" && sw !== null);
}

function isWorkerNonTerminalTask(worker: DeadlockWorkerLike): boolean {
  const status = String(worker.status ?? "").trim().toLowerCase();
  if (status === "pending_idle") return true;
  if (
    worker.hasNonTerminalTasks === true ||
    worker.hasNonTerminalTask === true ||
    worker.hasActiveTask === true
  ) {
    return true;
  }
  if (typeof worker.pendingTaskCount === "number" && worker.pendingTaskCount > 0) return true;
  if (typeof worker.activeTaskId === "string" && worker.activeTaskId.trim().length > 0) {
    const taskStatus = String(worker.activeTaskStatus ?? "").trim().toLowerCase();
    if (!taskStatus || !TERMINAL_TASK_STATUSES.has(taskStatus)) return true;
  }
  return false;
}

function isAliveBgJob(job: unknown): boolean {
  if (job === null || job === undefined) return false;
  if (typeof job === "string") return job.trim().length > 0;
  if (typeof job !== "object") return false;
  const record = job as Record<string, unknown>;
  if (record.detach === true || record.detached === true) return false;
  if (record.alive === false || record.running === false) return false;
  const status = typeof record.status === "string" ? record.status.trim().toLowerCase() : "";
  if (status === "detached" || (status && TERMINAL_BG_JOB_STATUSES.has(status))) return false;
  return true;
}

function hasLiveBgJobs(worker: DeadlockWorkerLike): boolean {
  if (typeof worker.liveBgJobCount === "number" && worker.liveBgJobCount > 0) return true;
  if (typeof worker.activeBgJobCount === "number" && worker.activeBgJobCount > 0) return true;
  if (Array.isArray(worker.pendingJobs) && worker.pendingJobs.some(isAliveBgJob)) return true;
  if (Array.isArray(worker.bgJobs) && worker.bgJobs.some(isAliveBgJob)) return true;
  return false;
}

function isDetachedBgJob(job: unknown): boolean {
  if (!job || typeof job !== "object") return false;
  const record = job as Record<string, unknown>;
  const status = typeof record.status === "string" ? record.status.trim().toLowerCase() : "";
  return record.detach === true || record.detached === true || status === "detached";
}

function hasDetachedOnlyBgJobs(worker: DeadlockWorkerLike): boolean {
  const jobs = [
    ...(Array.isArray(worker.pendingJobs) ? worker.pendingJobs : []),
    ...(Array.isArray(worker.bgJobs) ? worker.bgJobs : []),
  ];
  return jobs.length > 0 && jobs.some(isDetachedBgJob) && !hasLiveBgJobs(worker);
}

function isDetachedActiveTool(worker: DeadlockWorkerLike): boolean {
  const tool = worker.oldestActiveTool;
  if (!tool) return false;
  return tool.detach === true || tool.detached === true;
}

function extractWorkerToolDwellMs(worker: DeadlockWorkerLike): number | undefined {
  if (typeof worker.streamSilenceMs === "number" && Number.isFinite(worker.streamSilenceMs) && worker.streamSilenceMs >= 0) {
    return worker.streamSilenceMs;
  }
  const toolDwell = worker.oldestActiveTool?.dwellMs;
  if (typeof toolDwell === "number" && Number.isFinite(toolDwell) && toolDwell >= 0) {
    return toolDwell;
  }
  if (typeof worker.statusDwellMs === "number" && Number.isFinite(worker.statusDwellMs) && worker.statusDwellMs >= 0) {
    return worker.statusDwellMs;
  }
  return undefined;
}

export interface SilentDeadlockEvaluation {
  deadlocked: boolean;
  reason: string;
  nonTerminalWorkers: string[];
  pendingIdleWorkers: string[];
  executingWorkers: string[];
  stalledToolWorkers: string[];
  bgJobWorkers: string[];
  waitingAskWorkers: string[];
  quotaHaltedWorkers: string[];
  stoppedWaitingWorkers: string[];
}

/**
 * Pure predicate for full-tree zero-execution silent deadlock (including ultra-long stalled
 * `running_tool` blindspot detection):
 * - at least one non-resident active worker holds a non-terminal task (incl. `pending_idle`)
 *   or a stalled `running_tool` whose zero-progress dwell >= `stalledToolThresholdMs` (default 900s),
 * - zero healthy workers are executing (`starting` / `waiting_llm` / non-stalled `running_tool`),
 * - zero real alive non-detached `bg` jobs exist,
 * - zero workers are in `waiting_ask_tool` or `quotaHalted`.
 * Workers under an active `stoppedWaiting` overlay or detached-only `bg_run` are exempted.
 */
export function evaluateSilentDeadlockState(
  workers: readonly DeadlockWorkerLike[],
  options: {
    isProtectedModel?: (model?: string) => boolean;
    stalledToolThresholdMs?: number;
  } = {},
): SilentDeadlockEvaluation {
  const nonTerminalWorkers: string[] = [];
  const pendingIdleWorkers: string[] = [];
  const executingWorkers: string[] = [];
  const stalledToolWorkers: string[] = [];
  const bgJobWorkers: string[] = [];
  const waitingAskWorkers: string[] = [];
  const quotaHaltedWorkers: string[] = [];
  const stoppedWaitingWorkers: string[] = [];
  const stalledToolThresholdMs =
    typeof options.stalledToolThresholdMs === "number" &&
    Number.isFinite(options.stalledToolThresholdMs) &&
    options.stalledToolThresholdMs > 0
      ? options.stalledToolThresholdMs
      : DAEMON_TOOL_DWELL_ESCALATE_MS;

  for (const worker of workers) {
    if (!worker || worker.resident) continue;
    const lifecycle = String(worker.lifecycle ?? "active").trim().toLowerCase();
    if (
      lifecycle === "discarded" ||
      lifecycle === "suspended" ||
      lifecycle === "retired" ||
      DEADLOCK_OFFLINE_STATUSES.has(lifecycle)
    ) {
      continue;
    }
    const status = String(worker.status ?? "").trim().toLowerCase();
    if (DEADLOCK_OFFLINE_STATUSES.has(status)) continue;
    const name = String(worker.name ?? "").trim() || "unknown";
    if (isWorkerStoppedWaiting(worker)) {
      stoppedWaitingWorkers.push(name);
      continue;
    }

    if (status === "running_tool") {
      if (isDetachedActiveTool(worker) || (hasDetachedOnlyBgJobs(worker) && (worker.activeToolCount ?? 0) === 0)) {
        continue;
      }
      const dwellMs = extractWorkerToolDwellMs(worker);
      if (dwellMs !== undefined && dwellMs >= stalledToolThresholdMs) {
        stalledToolWorkers.push(name);
        if (!nonTerminalWorkers.includes(name)) nonTerminalWorkers.push(name);
      } else {
        executingWorkers.push(name);
      }
    } else if (EXECUTING_STREAM_STATUSES.has(status)) {
      executingWorkers.push(name);
    }
    if (status === "waiting_ask_tool") waitingAskWorkers.push(name);
    if (
      isWorkerQuotaHalted(
        {
          name,
          status,
          activeToolCount: 0,
          errorStreak: 0,
          retryStreak: 0,
          ...(worker as Partial<WorkerHealthSnapshot>),
        },
        options.isProtectedModel,
      )
    ) {
      quotaHaltedWorkers.push(name);
    }
    if (hasLiveBgJobs(worker)) bgJobWorkers.push(name);
    if (status === "pending_idle") pendingIdleWorkers.push(name);
    if (isWorkerNonTerminalTask(worker) && !nonTerminalWorkers.includes(name)) {
      nonTerminalWorkers.push(name);
    }
  }

  if (nonTerminalWorkers.length === 0) {
    return {
      deadlocked: false,
      reason: stoppedWaitingWorkers.length > 0 ? "all_stopped_waiting" : "no_non_terminal_tasks",
      nonTerminalWorkers,
      pendingIdleWorkers,
      executingWorkers,
      stalledToolWorkers,
      bgJobWorkers,
      waitingAskWorkers,
      quotaHaltedWorkers,
      stoppedWaitingWorkers,
    };
  }
  if (executingWorkers.length > 0) {
    return {
      deadlocked: false,
      reason: "has_executing_workers",
      nonTerminalWorkers,
      pendingIdleWorkers,
      executingWorkers,
      stalledToolWorkers,
      bgJobWorkers,
      waitingAskWorkers,
      quotaHaltedWorkers,
      stoppedWaitingWorkers,
    };
  }
  if (bgJobWorkers.length > 0) {
    return {
      deadlocked: false,
      reason: "has_live_bg_jobs",
      nonTerminalWorkers,
      pendingIdleWorkers,
      executingWorkers,
      stalledToolWorkers,
      bgJobWorkers,
      waitingAskWorkers,
      quotaHaltedWorkers,
      stoppedWaitingWorkers,
    };
  }
  if (waitingAskWorkers.length > 0 || quotaHaltedWorkers.length > 0) {
    return {
      deadlocked: false,
      reason: waitingAskWorkers.length > 0 ? "has_waiting_ask_tool" : "has_quota_halted",
      nonTerminalWorkers,
      pendingIdleWorkers,
      executingWorkers,
      stalledToolWorkers,
      bgJobWorkers,
      waitingAskWorkers,
      quotaHaltedWorkers,
      stoppedWaitingWorkers,
    };
  }
  return {
    deadlocked: true,
    reason:
      stalledToolWorkers.length > 0
        ? "stalled_running_tool_deadlock"
        : "full_tree_zero_execution_deadlock",
    nonTerminalWorkers,
    pendingIdleWorkers,
    executingWorkers,
    stalledToolWorkers,
    bgJobWorkers,
    waitingAskWorkers,
    quotaHaltedWorkers,
    stoppedWaitingWorkers,
  };
}

/** Format one `[Auto-Metric]` single-line pulse ledger record. */
export function formatAutoMetricLedgerLine(input: {
  at: number;
  watchId: string;
  worker: string;
  metric: string;
  op: string;
  threshold: number;
  value: number;
  actions?: string[];
  actionErrors?: string[];
  wakeDaemon?: string;
  label?: string;
  prompt?: string;
}): string {
  const parts: string[] = [
    `[${formatLedgerTimestamp(input.at)}]`,
    `[Auto-Metric] id=${input.watchId}`,
    `worker=${input.worker}`,
    `metric=${input.metric}`,
    `op=${input.op}`,
    `threshold=${formatMetricValue(input.threshold)}`,
    `value=${formatMetricValue(input.value)}`,
  ];
  if (input.actions && input.actions.length > 0) parts.push(`actions=${input.actions.join(",")}`);
  if (input.actionErrors && input.actionErrors.length > 0) {
    parts.push(`errors=${input.actionErrors.join(",")}`);
  }
  if (input.wakeDaemon) parts.push(`wake=${input.wakeDaemon}`);
  if (input.label) parts.push(`label=${sanitizeSingleLine(input.label, 80)}`);
  if (input.prompt) parts.push(`note=${sanitizeSingleLine(input.prompt, 120)}`);
  return clipText(parts.join(" ").replace(/\s+/g, " ").trim(), 400);
}

function isAgyCliWorker(worker: WorkerHealthSnapshot): boolean {
  return (worker.backend ?? "").trim().toLowerCase() === "agy-cli";
}

function collectWorkerErrorText(worker: WorkerHealthSnapshot): string {
  const candidates: unknown[] = [
    worker.haltMarker,
    worker.lastError,
    worker.error,
    worker.errorMessage,
    worker.haltReason,
    worker.haltedReason,
    worker.lastErrorPreview,
    worker.recentErrorPreview,
    worker.statusDetail,
    worker.detail,
  ];
  return candidates
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");
}

function isQuotaHaltFailureText(
  text: string,
  model?: string,
  isProtectedModel: (model?: string) => boolean = (m) => isFreeQuotaProtectedModel(m),
): boolean {
  if (!text) return false;
  // P1-9: host rejections such as `is quota-halted` or `[QUOTA_EXHAUSTED_HALTED]` must always
  // normalize to `quota_exhausted_halted`, regardless of the worker's model.
  if (text.includes(QUOTA_EXHAUSTED_HALT_MARKER) || /quota[-_\s]?halted/i.test(text)) return true;
  return isProtectedModel(model) && isQuotaOrBillingExhaustedError(text);
}

function isWorkerQuotaHalted(
  worker: WorkerHealthSnapshot,
  isProtectedModel?: (model?: string) => boolean,
): boolean {
  if (worker.quotaHalted === true) return true;
  const text = collectWorkerErrorText(worker);
  return isQuotaHaltFailureText(text, worker.model, isProtectedModel);
}

/** Detect host callback semantic failures (`false`, `{ok:false}`, `{delivered:false}`, `{error}`). */
export function detectActionResultFailure(result: unknown): string | undefined {
  if (result === false) return "host_returned_false";
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, unknown>;
  const nested =
    record.result && typeof record.result === "object"
      ? (record.result as Record<string, unknown>)
      : undefined;
  if (
    record.ok === false ||
    record.delivered === false ||
    nested?.delivered === false ||
    nested?.ok === false
  ) {
    const reason = record.error ?? record.reason ?? nested?.error ?? nested?.reason;
    return typeof reason === "string" && reason.trim() ? reason.trim() : "host_rejected";
  }
  if (typeof record.error === "string" && record.error.trim()) return record.error.trim();
  return undefined;
}

function summarizeProcessProbe(result: unknown): string {
  if (result === undefined || result === null) return "none";
  if (typeof result === "string") return sanitizeSingleLine(result, 300) || "none";
  const record = asRecord(result);
  const parts: string[] = [];
  if (typeof record.alive === "boolean") parts.push(`alive=${record.alive}`);
  if (typeof record.probeOk === "boolean") parts.push(`probeOk=${record.probeOk}`);
  if (typeof record.pid === "number") parts.push(`pid=${record.pid}`);
  if (Array.isArray(record.childPids)) parts.push(`children=${record.childPids.length}`);
  if (typeof record.detail === "string" && record.detail.trim()) {
    parts.push(`detail="${sanitizeSingleLine(record.detail, 160)}"`);
  }
  if (parts.length === 0) {
    try {
      return sanitizeSingleLine(JSON.stringify(record), 300) || "none";
    } catch {
      return "none";
    }
  }
  return parts.join(" ");
}

function summarizeHistorySlice(result: unknown): string {
  if (result === undefined || result === null) return "none";
  if (typeof result === "string") return sanitizeSingleLine(result, 600) || "none";
  const record = asRecord(result);
  if (typeof record.summary === "string" && record.summary.trim()) {
    return sanitizeSingleLine(record.summary, 600);
  }
  let text: string;
  try {
    text = JSON.stringify(result) ?? "";
  } catch {
    text = String(result);
  }
  return sanitizeSingleLine(text, 600) || "none";
}

function formatPulseWakeupEntry(entry: DaemonPulseWakeupEntry): string {
  if (entry.kind === "report") {
    return (
      `[report:${entry.id}] from=${entry.worker ?? "-"}${entry.profile ? `(${entry.profile})` : ""}` +
      `${entry.reportCategory ? ` category=${entry.reportCategory}` : ""}` +
      `${entry.taskId ? ` task=${entry.taskId}` : ""}` +
      `${entry.status ? ` status=${entry.status}` : ""}` +
      `${typeof entry.contextTokens === "number" ? ` ctx=${entry.contextTokens}` : ""}` +
      `${entry.hitCount > 1 ? ` hits=${entry.hitCount}` : ""}` +
      ` — ${entry.summary ?? entry.sample ?? ""}`
    );
  }
  const parts: string[] = [`[${entry.kind}] id=${entry.id}`];
  if (entry.label) parts.push(`label=${entry.label}`);
  if (entry.kind === "timer") {
    if (entry.prompt) parts.push(`prompt="${clipText(entry.prompt, 300)}"`);
    if (entry.targetWorker) parts.push(`target=${entry.targetWorker}`);
  } else if (entry.kind === "watch") {
    if (entry.worker) parts.push(`worker=${entry.worker}`);
    if (entry.profile) parts.push(`profile=${entry.profile}`);
    if (entry.backend) parts.push(`backend=${entry.backend}`);
    if (entry.source) parts.push(`source=${entry.source}`);
    if (entry.toolName) parts.push(`tool=${entry.toolName}`);
    parts.push(`hitCount=${entry.hitCount}`);
    if (entry.sample) parts.push(`sample="${entry.sample}"`);
    if (entry.note) parts.push(`note="${clipText(entry.note, 200)}"`);
  } else if (entry.kind === "metric") {
    if (entry.worker) parts.push(`worker=${entry.worker}`);
    if (entry.profile) parts.push(`profile=${entry.profile}`);
    if (entry.backend) parts.push(`backend=${entry.backend}`);
    if (entry.metric) parts.push(`metric=${entry.metric}`);
    if (entry.op) parts.push(`op=${entry.op}`);
    if (typeof entry.threshold === "number") parts.push(`threshold=${formatMetricValue(entry.threshold)}`);
    if (typeof entry.value === "number") parts.push(`value=${formatMetricValue(entry.value)}`);
    if (entry.hitCount > 1) parts.push(`hitCount=${entry.hitCount}`);
    if (entry.actions) parts.push(`actions=${clipText(entry.actions, 200)}`);
    if (entry.actionErrors) parts.push(`actionErrors="${clipText(entry.actionErrors, 240)}"`);
    if (entry.historySummary) parts.push(`history="${clipText(entry.historySummary, 600)}"`);
    if (entry.prompt) parts.push(`prompt="${clipText(entry.prompt, 300)}"`);
    if (entry.note) parts.push(`note="${clipText(entry.note, 200)}"`);
  } else if (entry.kind === "error") {
    if (entry.worker) parts.push(`worker=${entry.worker}`);
    if (entry.profile) parts.push(`profile=${entry.profile}`);
    if (entry.backend) parts.push(`backend=${entry.backend}`);
    if (entry.parent) parts.push(`parent=${entry.parent}`);
    if (entry.taskId) parts.push(`task=${entry.taskId}`);
    if (entry.model) parts.push(`model=${entry.model}`);
    if (entry.summary) parts.push(`summary="${clipText(entry.summary, 300)}"`);
    if (entry.hitCount > 1) parts.push(`hitCount=${entry.hitCount}`);
    if (entry.note) parts.push(`note="${clipText(entry.note, 200)}"`);
  } else {
    if (entry.summary) parts.push(`summary="${clipText(entry.summary, 400)}"`);
    if (entry.hitCount > 1) parts.push(`hitCount=${entry.hitCount}`);
  }
  let line = parts.join(" ");
  if (
    (entry.kind === "watch" || entry.kind === "metric") &&
    (entry.backend ?? "").trim().toLowerCase() === "agy-cli"
  ) {
    line += `\n   ⚠ backend=agy-cli, parent=${entry.parent ?? "unknown"} — ${DAEMON_PULSE_AGY_CLI_HINT}`;
  }
  return line;
}

/** Assemble the single `[Daemon Pulse Wakeup]` advisory delivered to the daemon worker. */
export function formatPulseWakeupMessage(
  entries: readonly DaemonPulseWakeupEntry[],
  overflowCount: number,
  now = Date.now(),
): string {
  const totalHits = entries.reduce((sum, entry) => sum + Math.max(1, entry.hitCount), 0);
  const lines: string[] = [
    `[Daemon Pulse Wakeup] at=${formatLedgerTimestamp(now)} entries=${entries.length} hits=${totalHits}` +
      (overflowCount > 0 ? ` overflow=${overflowCount}（超出 32 条上限已合并）` : "") +
      "：",
  ];
  entries.forEach((entry, index) => {
    lines.push(`${index + 1}) ${formatPulseWakeupEntry(entry)}`);
  });
  lines.push(
    "请按脉冲诊断循环处理：先用 task_status / worker_history 核实事实，再最小干预；处理完成后用 daemon_memory_pin(set_turn_note) 记录一句结论。",
  );
  return lines.join("\n");
}

/** Assemble one mixed single-line pulse ledger record. */
export function formatPulseLedgerLine(input: {
  at: number;
  sources?: string[];
  toolCallCount?: number;
  recentToolSummary?: string;
  actions?: string[];
  note?: string;
  eventType?: string;
}): string {
  const parts: string[] = [`[${formatLedgerTimestamp(input.at)}]`];
  if (input.eventType === "worker_error") parts.push("event=worker_error");
  if (input.sources && input.sources.length > 0) parts.push(`wake=${input.sources.join("+")}`);
  parts.push(`tools=${Math.max(0, Math.floor(input.toolCallCount ?? 0))}`);
  if (input.recentToolSummary) parts.push(`recent=${clipText(input.recentToolSummary, 100)}`);
  if (input.actions && input.actions.length > 0) parts.push(`actions=${input.actions.join(",")}`);
  if (input.note) parts.push(`note=${input.note}`);
  return clipText(parts.join(" | ").replace(/\s+/g, " ").trim(), 400);
}

// ---------------------------------------------------------------------------
// Coalescing Wakeup Inbox + Pulse Engine
// ---------------------------------------------------------------------------

function defaultScheduleTimer(delayMs: number, onFire: () => void): unknown {
  const handle = setTimeout(onFire, Math.max(0, delayMs));
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function defaultCancelTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

const MIN_PAUSE_REARM_MS = 100;
const PAUSE_REARM_STAGGER_MS = 10;

interface PausableTimerEntry {
  onFire: () => void;
  remainingMs: number;
  fireAt: number;
  handle?: unknown;
}

/**
 * M9.8 STW: pause-aware wrapper around injected physical timers. On pause every physical
 * handle is cancelled and its `remainingMs = max(0, fireAt - wallNow)` is saved; on resume
 * timers are rearmed by their saved remaining time with a positive minimum + micro stagger so
 * no zero-delay thundering herd detonates at unfreeze.
 */
class PausableTimerBag {
  private readonly entries = new Map<string, PausableTimerEntry>();
  private readonly frozen = new Map<string, { onFire: () => void; remainingMs: number }>();
  private paused = false;

  constructor(
    private readonly scheduleFn: (delayMs: number, onFire: () => void) => unknown,
    private readonly cancelFn: (handle: unknown) => void,
    private readonly now: () => number,
    initialPaused = false,
  ) {
    // M9.8 STW P1-2: bags constructed while paused never arm physical timers.
    this.paused = initialPaused;
  }

  schedule(key: string, delayMs: number, onFire: () => void): void {
    this.cancel(key);
    const remainingMs = Math.max(0, delayMs);
    const fireAt = this.now() + remainingMs;
    if (this.paused) {
      this.frozen.set(key, { onFire, remainingMs });
      return;
    }
    const handle = this.scheduleFn(remainingMs, () => {
      if (this.entries.get(key)?.handle === handle) this.entries.delete(key);
      onFire();
    });
    this.entries.set(key, { onFire, remainingMs, fireAt, handle });
  }

  cancel(key: string): void {
    const entry = this.entries.get(key);
    if (entry?.handle !== undefined) {
      try {
        this.cancelFn(entry.handle);
      } catch {
        // ignore
      }
    }
    this.entries.delete(key);
    this.frozen.delete(key);
  }

  has(key: string): boolean {
    return this.entries.has(key) || this.frozen.has(key);
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.handle === undefined) continue;
      try {
        this.cancelFn(entry.handle);
      } catch {
        // ignore
      }
    }
    this.entries.clear();
    this.frozen.clear();
    // Preserve `paused`: a rearm triggered during a pause must not unpause the bag.
  }

  pauseAll(): void {
    if (this.paused) return;
    this.paused = true;
    const wallNow = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.handle !== undefined) {
        try {
          this.cancelFn(entry.handle);
        } catch {
          // ignore
        }
      }
      this.frozen.set(key, {
        onFire: entry.onFire,
        remainingMs: Math.max(0, entry.fireAt - wallNow),
      });
    }
    this.entries.clear();
  }

  resumeAll(): void {
    if (!this.paused) return;
    this.paused = false;
    const entries = [...this.frozen.entries()];
    this.frozen.clear();
    let spreadIndex = 0;
    for (const [key, entry] of entries) {
      const delay = Math.max(entry.remainingMs, MIN_PAUSE_REARM_MS) + spreadIndex * PAUSE_REARM_STAGGER_MS;
      spreadIndex += 1;
      this.schedule(key, delay, entry.onFire);
    }
  }
}

export interface DaemonPulseEngineOptions {
  stateDir: string;
  now?: () => number;
  /** Resident daemon worker name (default `daemon`). */
  daemonWorker?: string;
  /** Lazy host accessor (BridgeHost duck type). */
  host?: () => DaemonPulseHostLike | undefined;
  /**
   * Advisory sink bound to the daemon worker. Returning `false` (sync or resolved Promise),
   * throwing or rejecting marks the delivery as failed so `daemonInFlight` resets immediately.
   * Any other return value is treated as success.
   */
  deliver?: (message: string, target?: string) => unknown;
  /** Metrics sink (`metrics.jsonl`). */
  metrics?: (event: Record<string, unknown>) => void;
  /** M9.4 optional structured observation sink for `record_observation` autoActions. */
  recordObservation?: (input: Record<string, unknown>) => unknown;
  scheduleTimer?: (delayMs: number, onFire: () => void) => unknown;
  cancelTimer?: (handle: unknown) => void;
  debounceMs?: number;
  ledgerLimit?: number;
  /** M9.8 STW: optional pause-state overrides for isolated unit tests (defaults to shared clock). */
  isPaused?: () => boolean;
  getPausedOffsetMs?: (now?: number) => number;
  /** Optional data-driven free-quota protection predicate (defaults to the neutral helper). */
  isFreeQuotaProtectedModel?: (model?: string) => boolean;
  /** M10.2: enable the background 5s silent-deadlock watcher (default false for unit isolation). */
  enableSilentDeadlockWatch?: boolean;
  /** M10.2: logical-clock threshold before reconciling & alerting a zero-execution tree (default 15_000ms). */
  deadlockThresholdMs?: number;
  /** M10.2: minimum logical-clock interval between repeated deadlock alerts (default 60_000ms). */
  deadlockCooldownMs?: number;
  /** M10.2: dynamic root actor used when a deadlocked worker has no live non-agy-cli parent. */
  rootActor?: string;
  /** M10.6: enable background `/freeze`-aware `tool_dwell_sec` tiered watchdog (defaults to `enableSilentDeadlockWatch`). */
  enableToolDwellWatch?: boolean;
  /** M10.6: logical-clock threshold before warning the worker's parent (default 300_000ms). */
  toolDwellWarnMs?: number;
  /** M10.6: logical-clock threshold before escalating to parent + rootActor (default 900_000ms). */
  toolDwellEscalateMs?: number;
  /** M10.6: per-(worker, toolCall/stage) logical-clock cooldown between repeated alerts (default 300_000ms). */
  toolDwellCooldownMs?: number;
  /** M10.5a: optional policy-derived spawn capability lookup (avoids hardcoded role names). */
  canSpawnChildren?: (profile?: string) => boolean;
  /** M10.5a: remind when consecutive direct-inspect turns exceed this threshold (default 3 -> 4th turn). */
  directInspectThreshold?: number;
  /** M10.5a: logical-clock cooldown between direct-inspect memos per parent (default 10m). */
  directInspectCooldownMs?: number;
}

interface ToolDwellState {
  worker: string;
  toolKey: string;
  toolName?: string;
  lastProgressLogicalMs: number;
  lastDeltaAt?: number;
  lastWarnLogicalMs?: number;
  lastEscalateLogicalMs?: number;
  stage: "none" | "warn" | "escalate";
}

interface DirectInspectAnchor {
  parent: string;
  childWorker: string;
  taskId?: string;
  settledAt: number;
  consecutiveDirectInspectTurns: number;
  reminded: boolean;
}

export class DaemonPulseEngine {
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly daemonName: string;
  private readonly host?: () => DaemonPulseHostLike | undefined;
  private readonly deliver?: (message: string, target?: string) => unknown;
  private readonly metrics?: (event: Record<string, unknown>) => void;
  private readonly recordObservationSink?: (input: Record<string, unknown>) => unknown;
  private readonly scheduleTimerFn: (delayMs: number, onFire: () => void) => unknown;
  private readonly cancelTimerFn: (handle: unknown) => void;
  private readonly debounceMs: number;
  private readonly ledgerLimit: number;

  private timers: PulseTimer[] = [];
  private watches: PulseWatch[] = [];
  private metricWatches: MetricWatch[] = [];
  private readonly userTimerBag: PausableTimerBag;
  private readonly debounceBag: PausableTimerBag;
  private readonly metricBag: PausableTimerBag;
  private readonly deadlockBag: PausableTimerBag;
  private readonly isPausedFn: () => boolean;
  private readonly getPausedOffsetFn: (now?: number) => number;
  private readonly isFreeQuotaProtected: (model?: string) => boolean;
  private readonly enableSilentDeadlockWatch: boolean;
  private readonly enableToolDwellWatch: boolean;
  private readonly toolDwellExplicitlyDisabled: boolean;
  private readonly toolDwellWarnMs: number;
  private readonly toolDwellEscalateMs: number;
  private readonly toolDwellCooldownMs: number;
  private readonly toolDwellStates = new Map<string, ToolDwellState>();
  private toolDwellCheckInFlight = false;
  private readonly deadlockThresholdMs: number;
  private readonly deadlockCooldownMs: number;
  private readonly rootActor: string;
  private readonly canSpawnChildrenFn?: (profile?: string) => boolean;
  private readonly directInspectThreshold: number;
  private readonly directInspectCooldownMs: number;
  /** M10.5a: in-memory post-SETTLED direct-inspect friction anchors (never persisted to pulse-memory.json). */
  private readonly directInspectAnchors = new Map<string, DirectInspectAnchor>();
  private readonly directInspectLastRemindLogicalMs = new Map<string, number>();
  private deadlockSinceLogicalMs: number | undefined;
  private lastDeadlockAlertLogicalMs: number | undefined;
  private deadlockCheckInFlight = false;
  private pausedAtWall: number | undefined;
  private metricResumeDelayMs = 0;
  private metricSampling = false;
  private readonly processBaselines = new Map<
    string,
    { pid?: number; cpuTimeMs: number; ioBytes: number; at: number }
  >();
  private inbox: DaemonPulseWakeupEntry[] = [];
  private overflowCount = 0;
  private daemonInFlight = false;
  /** P1-1: true while `host.rotateWorkerSession` is settling; blocks debounce flushes. */
  private rotationPending = false;
  /** P1-1: in-flight rotation promise; concurrent turn_settled events share it instead of re-rotating. */
  private rotationPromise: Promise<boolean> | null = null;
  /** P1-2: monotonic delivery epoch guarding async `daemonInFlight` resets. */
  private wakeupEpoch = 0;
  private disposed = false;
  private lastWakeupSources: string[] = [];
  private turnActions: string[] = [];
  private lastTriggersSignature = "";
  private lastSyncAt = 0;
  /** M9.5 1A: agy-cli failure accumulation (stderr samples) until 3 retries are exhausted. */
  private readonly agyCliFailures = new Map<
    string,
    { count: number; samples: string[]; lastAt: number }
  >();
  /** M9.5 1A: one-shot escalation dedupe (worker:task). */
  private readonly agyCliEscalated = new Set<string>();

  constructor(options: DaemonPulseEngineOptions) {
    this.stateDir = stateRoot(options.stateDir);
    this.now = options.now ?? (() => Date.now());
    this.daemonName = options.daemonWorker?.trim() || "daemon";
    this.host = options.host;
    this.deliver = options.deliver;
    this.metrics = options.metrics;
    this.recordObservationSink = options.recordObservation;
    this.scheduleTimerFn = options.scheduleTimer ?? defaultScheduleTimer;
    this.cancelTimerFn = options.cancelTimer ?? defaultCancelTimer;
    this.debounceMs = options.debounceMs ?? DAEMON_PULSE_DEBOUNCE_MS;
    this.ledgerLimit = options.ledgerLimit ?? DAEMON_PULSE_LEDGER_LIMIT;
    this.isPausedFn = options.isPaused ?? (() => isStwPaused());
    this.getPausedOffsetFn = options.getPausedOffsetMs ?? ((now) => readPausedOffsetMs(now));
    this.isFreeQuotaProtected = options.isFreeQuotaProtectedModel ?? ((m) => isFreeQuotaProtectedModel(m));
    this.enableSilentDeadlockWatch = options.enableSilentDeadlockWatch === true;
    this.toolDwellExplicitlyDisabled = options.enableToolDwellWatch === false;
    this.enableToolDwellWatch =
      options.enableToolDwellWatch ?? this.enableSilentDeadlockWatch;
    this.toolDwellWarnMs =
      typeof options.toolDwellWarnMs === "number" && Number.isFinite(options.toolDwellWarnMs)
        ? Math.max(1, options.toolDwellWarnMs)
        : DAEMON_TOOL_DWELL_WARN_MS;
    this.toolDwellEscalateMs =
      typeof options.toolDwellEscalateMs === "number" && Number.isFinite(options.toolDwellEscalateMs)
        ? Math.max(this.toolDwellWarnMs, options.toolDwellEscalateMs)
        : Math.max(this.toolDwellWarnMs, DAEMON_TOOL_DWELL_ESCALATE_MS);
    this.toolDwellCooldownMs =
      typeof options.toolDwellCooldownMs === "number" && Number.isFinite(options.toolDwellCooldownMs)
        ? Math.max(0, options.toolDwellCooldownMs)
        : DAEMON_TOOL_DWELL_COOLDOWN_MS;
    this.deadlockThresholdMs =
      typeof options.deadlockThresholdMs === "number" && Number.isFinite(options.deadlockThresholdMs)
        ? Math.max(1, options.deadlockThresholdMs)
        : DAEMON_SILENT_DEADLOCK_THRESHOLD_MS;
    this.deadlockCooldownMs =
      typeof options.deadlockCooldownMs === "number" && Number.isFinite(options.deadlockCooldownMs)
        ? Math.max(0, options.deadlockCooldownMs)
        : DAEMON_SILENT_DEADLOCK_COOLDOWN_MS;
    this.rootActor = options.rootActor?.trim() || "proxy";
    this.canSpawnChildrenFn = options.canSpawnChildren;
    this.directInspectThreshold =
      typeof options.directInspectThreshold === "number" &&
      Number.isFinite(options.directInspectThreshold) &&
      options.directInspectThreshold >= 0
        ? Math.floor(options.directInspectThreshold)
        : DAEMON_DIRECT_INSPECT_TURN_THRESHOLD;
    this.directInspectCooldownMs =
      typeof options.directInspectCooldownMs === "number" &&
      Number.isFinite(options.directInspectCooldownMs) &&
      options.directInspectCooldownMs >= 0
        ? options.directInspectCooldownMs
        : DAEMON_DIRECT_INSPECT_COOLDOWN_MS;
    const initiallyPaused = this.isStwPaused();
    if (initiallyPaused) {
      // M9.8 STW P1-2: inherit the pause-entry wall clock before any prune/arm on construction.
      this.pausedAtWall = getPauseStateSnapshot(this.now()).pausedAt ?? this.now();
    }
    this.userTimerBag = new PausableTimerBag(this.scheduleTimerFn, this.cancelTimerFn, this.now, initiallyPaused);
    this.debounceBag = new PausableTimerBag(this.scheduleTimerFn, this.cancelTimerFn, this.now, initiallyPaused);
    this.metricBag = new PausableTimerBag(this.scheduleTimerFn, this.cancelTimerFn, this.now, initiallyPaused);
    this.deadlockBag = new PausableTimerBag(this.scheduleTimerFn, this.cancelTimerFn, this.now, initiallyPaused);
    this.maybeSyncFromDisk(true);
    this.syncDeadlockWatcher();
  }

  /** M9.8 STW: true while the bridge pause gate is closed. */
  private isStwPaused(): boolean {
    return this.isPausedFn();
  }

  /** M9.8 STW: wall clock minus cumulative frozen milliseconds. */
  private logicalNow(wallNow = this.now()): number {
    return wallNow - Math.max(0, this.getPausedOffsetFn(wallNow));
  }

  /** M9.8 STW: during a pause, pruning uses the frozen wall clock from pause entry. */
  private pruneNow(now = this.now()): number {
    return this.isStwPaused() && this.pausedAtWall !== undefined ? this.pausedAtWall : now;
  }

  /**
   * M9.8 STW: freeze all physical timers on `/freeze` and rearm by saved remaining time on
   * `/unfreeze`, shifting active TTL timestamps by the exact frozen duration (wall-clock storage
   * stays 100% compatible with legacy tests and cross-restart readers).
   */
  onPauseStateChanged(
    snapshot: PauseStateSnapshot,
    transition = applyPauseStateSnapshot(snapshot, this.now()),
  ): void {
    if (this.disposed) return;
    const wallNow = this.now();
    if (transition.paused) {
      // P2-5: idempotent duplicate pause notification must never move the prune baseline.
      if (this.pausedAtWall === undefined) {
        this.pausedAtWall = typeof snapshot?.pausedAt === "number" ? snapshot.pausedAt : wallNow;
      }
      this.userTimerBag.pauseAll();
      this.debounceBag.pauseAll();
      this.metricBag.pauseAll();
      this.deadlockBag.pauseAll();
      return;
    }
    const wasPaused = this.pausedAtWall !== undefined;
    this.pausedAtWall = undefined;
    if (transition.pauseDurationMs > 0) this.shiftActiveTtlTimestamps(transition.pauseDurationMs);
    // B1: clear half-way `requireZeroProcessActivity` baselines so the first post-unfreeze
    // sample cannot misjudge zero increment and deadlock the watch.
    this.processBaselines.clear();
    this.userTimerBag.resumeAll();
    this.debounceBag.resumeAll();
    this.deadlockBag.resumeAll();
    this.syncDeadlockWatcher();
    // B2: single 350ms debounce coalesced flush if the pause accumulated inbox entries.
    this.debounceBag.cancel("flush");
    if (this.inbox.length > 0) this.maybeScheduleFlush();
    // B1: defer the first metric sample by >= one full 5s cycle (+ staggering wait) to avoid
    // an unfreeze spike from timestamp-derived dwell/silence metrics.
    this.metricBag.clearAll();
    this.metricBag.resumeAll();
    // P2-5: never carry an unconsumed unfreeze delay into a watch created later.
    this.metricResumeDelayMs =
      this.metricWatches.length > 0
        ? DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS +
          (snapshot?.staggering ? Math.max(0, snapshot.staggerMs ?? 2500) : 0)
        : 0;
    if (this.metricWatches.length > 0) this.scheduleMetricSampler();
    if (wasPaused) this.lastSyncAt = 0;
  }

  /** Shift every active wall-clock timestamp in `triggers.json` and `pulse-memory.json`. */
  private shiftActiveTtlTimestamps(deltaMs: number): void {
    const delta = Math.max(0, Math.floor(deltaMs));
    if (delta <= 0) return;
    const shift = (value: number | undefined): number | undefined =>
      typeof value === "number" && Number.isFinite(value) ? value + delta : value;
    const wallNow = this.now();
    const disk = readTriggersFile(this.stateDir);
    const shifted: PulseTriggersFile = {
      ...disk,
      updatedAt: wallNow,
      timers: disk.timers.map((timer) => ({
        ...timer,
        createdAt: shift(timer.createdAt) ?? timer.createdAt,
        nextRunAt: shift(timer.nextRunAt) ?? timer.nextRunAt,
        expiresAt: shift(timer.expiresAt) ?? timer.expiresAt,
        ...(timer.lastRunAt !== undefined ? { lastRunAt: shift(timer.lastRunAt) } : {}),
      })),
      watches: disk.watches.map((watch) => ({
        ...watch,
        createdAt: shift(watch.createdAt) ?? watch.createdAt,
        expiresAt: shift(watch.expiresAt) ?? watch.expiresAt,
        ...(watch.lastHitAt !== undefined ? { lastHitAt: shift(watch.lastHitAt) } : {}),
      })),
      metricWatches: (disk.metricWatches ?? []).map((watch) => ({
        ...watch,
        createdAt: shift(watch.createdAt) ?? watch.createdAt,
        expiresAt: shift(watch.expiresAt) ?? watch.expiresAt,
        ...(watch.lastTriggeredAt !== undefined
          ? { lastTriggeredAt: shift(watch.lastTriggeredAt) }
          : {}),
      })),
    };
    writeTriggersFile(this.stateDir, shifted);
    this.timers = shifted.timers;
    this.watches = shifted.watches;
    this.metricWatches = shifted.metricWatches ?? [];
    this.lastTriggersSignature = this.triggersSignature();

    const memory = readPulseMemoryFile(this.stateDir);
    writePulseMemoryFile(this.stateDir, {
      ...memory,
      updatedAt: wallNow,
      pins: memory.pins.map((pin) => ({
        ...pin,
        createdAt: shift(pin.createdAt) ?? pin.createdAt,
        expiresAt: shift(pin.expiresAt) ?? pin.expiresAt,
      })),
    });
  }

  // -- disk sync ----------------------------------------------------------

  private triggersSignature(): string {
    try {
      const file = triggersFilePath(this.stateDir);
      if (!existsSync(file)) return "";
      const stat = statSync(file);
      // P2-18: ctimeMs hardens against same-ms equal-size atomic rewrites.
      return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch {
      return "";
    }
  }

  private writeTriggers(triggers: PulseTriggersFile): void {
    const now = this.now();
    const metricWatches = triggers.metricWatches ?? [];
    writeTriggersFile(this.stateDir, { ...triggers, updatedAt: now, metricWatches });
    this.timers = triggers.timers;
    this.watches = triggers.watches;
    this.metricWatches = metricWatches;
    this.lastTriggersSignature = this.triggersSignature();
    this.syncMetricSampler();
  }

  private maybeSyncFromDisk(force = false): void {
    if (this.disposed) return;
    const now = this.pruneNow();
    if (!force && now - this.lastSyncAt < 1000) return;
    this.lastSyncAt = now;
    const signature = this.triggersSignature();
    if (signature === this.lastTriggersSignature) return;
    const file = readTriggersFile(this.stateDir);
    const pruned = pruneExpiredTriggers(file, now);
    this.timers = pruned.file.timers;
    this.watches = pruned.file.watches;
    this.metricWatches = pruned.file.metricWatches ?? [];
    if (pruned.changed) {
      writeTriggersFile(this.stateDir, { ...pruned.file, updatedAt: now });
    }
    this.lastTriggersSignature = this.triggersSignature();
    this.pruneProcessBaselines();
    this.rearmTimers();
    this.syncMetricSampler();
  }

  /** Drop zero-process-activity baselines whose metric watch no longer exists. */
  private pruneProcessBaselines(): void {
    const activeIds = new Set(this.metricWatches.map((watch) => watch.id));
    for (const key of [...this.processBaselines.keys()]) {
      const sep = key.indexOf(":");
      if (sep < 0 || !activeIds.has(key.slice(0, sep))) this.processBaselines.delete(key);
    }
  }

  private rearmTimers(): void {
    this.userTimerBag.clearAll();
    if (this.disposed) return;
    const now = this.pruneNow();
    for (const timer of this.timers) {
      if (timer.expiresAt <= now) continue;
      const delay = Math.max(0, timer.nextRunAt - now);
      this.userTimerBag.schedule(`timer:${timer.id}`, delay, () => this.onTimerFire(timer.id));
    }
  }

  // -- timer firing -------------------------------------------------------

  private onTimerFire(id: string): void {
    if (this.isStwPaused()) return;
    this.userTimerBag.cancel(`timer:${id}`);
    if (this.disposed) return;
    const now = this.now();
    const pruned = pruneExpiredTriggers(readTriggersFile(this.stateDir), now);
    let triggers = pruned.file;
    const timer = triggers.timers.find((entry) => entry.id === id);
    // P1-4: one_shot timers only expire once the 60s grace window after `expiresAt` is over.
    const timerExpired = timer
      ? timer.kind === "one_shot"
        ? now > timer.expiresAt
        : now >= timer.expiresAt
      : true;
    if (!timer || timerExpired) {
      if (timer) {
        triggers = { ...triggers, timers: triggers.timers.filter((entry) => entry.id !== id) };
        this.writeTriggers(triggers);
        this.rearmTimers();
        this.metrics?.({ type: "pulse_timer_expired", id, at: now });
      } else if (pruned.changed) {
        this.writeTriggers(triggers);
        this.rearmTimers();
      }
      return;
    }

    if (timer.kind === "periodic" && timer.autoPauseWhenTreeIdle) {
      const host = this.host?.();
      if (host && typeof host.listWorkers === "function") {
        let workers: DaemonPulseListedWorker[] = [];
        try {
          workers = host.listWorkers() ?? [];
        } catch {
          workers = [];
        }
        const activeBusiness = workers.some((worker) => {
          if (!worker || worker.resident) return false;
          const lifecycle = String(worker.lifecycle ?? "active").trim().toLowerCase();
          if (lifecycle === "discarded" || lifecycle === "suspended" || lifecycle === "retired") {
            return false;
          }
          const status = String(worker.status ?? "").trim().toLowerCase();
          if (DAEMON_PULSE_METRIC_ACTIVE_STATUSES.has(status)) return true;
          return isWorkerNonTerminalTask(worker);
        });
        if (!activeBusiness) {
          const nextRunAt = now + Math.max(1, timer.intervalSec ?? DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC) * 1000;
          triggers = {
            ...triggers,
            timers: triggers.timers.map((entry) =>
              entry.id === id ? { ...entry, nextRunAt } : entry,
            ),
          };
          this.writeTriggers(triggers);
          this.rearmTimers();
          this.metrics?.({ type: "pulse_timer_skipped_idle", id, at: now, nextRunAt });
          return;
        }
      }
    }

    this.enqueue({
      kind: "timer",
      id: timer.id,
      ...(timer.label ? { label: timer.label } : {}),
      hitCount: 1,
      firstAt: now,
      lastAt: now,
      prompt: timer.prompt,
      ...(timer.targetWorker ? { targetWorker: timer.targetWorker } : {}),
    });

    const runs = timer.runs + 1;
    const exhausted = timer.kind === "one_shot" || runs >= timer.maxRuns;
    if (exhausted) {
      triggers = { ...triggers, timers: triggers.timers.filter((entry) => entry.id !== id) };
    } else {
      const nextRunAt = now + Math.max(1, timer.intervalSec ?? DAEMON_PULSE_MIN_PERIODIC_INTERVAL_SEC) * 1000;
      triggers = {
        ...triggers,
        timers: triggers.timers.map((entry) =>
          entry.id === id ? { ...entry, runs, lastRunAt: now, nextRunAt } : entry,
        ),
      };
    }
    this.writeTriggers(triggers);
    this.rearmTimers();
    this.metrics?.({
      type: "pulse_timer_fired",
      id,
      at: now,
      kind: timer.kind,
      runs,
      ...(timer.label ? { label: timer.label } : {}),
    });
  }

  // -- watcher frames -----------------------------------------------------

  /** Zero-allocation short-circuit for the bridge: true only when an active watch exists. */
  hasActiveOutputWatchers(): boolean {
    if (this.disposed) return false;
    this.maybeSyncFromDisk();
    return this.watches.length > 0;
  }

  onWorkerOutputFrame(frame: WorkerOutputFrame): void {
    // M9.8 STW P2-3: never consume watch hits or prune watches while paused.
    if (this.isStwPaused()) return;
    if (this.disposed || !frame) return;
    this.maybeSyncFromDisk();
    const now = this.pruneNow(
      typeof frame.at === "number" && Number.isFinite(frame.at) ? frame.at : this.now(),
    );
    const pruned = pruneExpiredTriggers(
      {
        version: 1,
        updatedAt: 0,
        timers: this.timers,
        watches: this.watches,
        metricWatches: this.metricWatches,
      },
      now,
    );
    if (pruned.changed) {
      // P2-8: prune against the freshest on-disk file under lock, never the throttled memory snapshot.
      withTriggersLock(this.stateDir, () => {
        const diskPruned = pruneExpiredTriggers(readTriggersFile(this.stateDir), now);
        this.writeTriggers({
          version: 1,
          updatedAt: now,
          timers: diskPruned.file.timers,
          watches: diskPruned.file.watches,
          metricWatches: diskPruned.file.metricWatches ?? [],
        });
      });
      this.rearmTimers();
    }
    if (this.watches.length === 0) return;
    const worker = String(frame.worker ?? "").trim();
    if (!worker) return;
    const source = String(frame.source ?? "") as WorkerOutputSource;
    if (!DAEMON_PULSE_WATCH_SOURCES.includes(source)) return;
    // Runtime truncation: never regex/kw-match more than the first 4096 chars of a frame.
    const text = typeof frame.text === "string" ? frame.text.slice(0, DAEMON_PULSE_TEXT_TRUNCATE) : "";
    const watchUpdates = new Map<string, PulseWatch | null>();
    for (const watch of this.watches) {
      if (!watchMatchesFrame(watch, frame, source, text)) continue;
      const hits = watch.hits + 1;
      let updated: PulseWatch = { ...watch, hits };
      const sample = buildWatchSample(frame, text);
      const existing = this.inbox.find((entry) => entry.kind === "watch" && entry.id === watch.id);
      const cooldownMs = Math.max(0, watch.cooldownSec) * 1000;
      const inCooldown =
        !watch.once &&
        typeof watch.lastHitAt === "number" &&
        now - watch.lastHitAt < cooldownMs;
      if (existing) {
        existing.hitCount += 1;
        existing.lastAt = now;
        existing.worker = worker;
        if (sample) existing.sample = sample;
        if (frame.profile) existing.profile = frame.profile;
        if (frame.backend) existing.backend = frame.backend;
        if (frame.parent) existing.parent = frame.parent;
        if (frame.toolName) existing.toolName = frame.toolName;
        existing.source = source;
      } else if (!inCooldown) {
        updated = { ...updated, lastHitAt: now };
        this.enqueue({
          kind: "watch",
          id: watch.id,
          ...(watch.label ? { label: watch.label } : {}),
          hitCount: 1,
          firstAt: now,
          lastAt: now,
          worker,
          ...(frame.profile ? { profile: frame.profile } : {}),
          ...(frame.backend ? { backend: frame.backend } : {}),
          ...(frame.parent ? { parent: frame.parent } : {}),
          source,
          ...(frame.toolName ? { toolName: frame.toolName } : {}),
          ...(sample ? { sample } : {}),
          ...(watch.note ? { note: watch.note } : {}),
        });
      }
      const exhausted = watch.once || hits >= watch.maxHits;
      watchUpdates.set(watch.id, exhausted ? null : updated);
    }
    if (watchUpdates.size > 0) this.persistWatchUpdates(now, watchUpdates);
  }

  /**
   * P2-8: merge in-memory watch hit updates into the freshest on-disk `triggers.json` (bypassing
   * the 1000ms mtime throttle) so triggers added inside that window are never clobbered.
   */
  private persistWatchUpdates(now: number, updates: Map<string, PulseWatch | null>): void {
    let timersChanged = false;
    withTriggersLock(this.stateDir, () => {
      const disk = pruneExpiredTriggers(readTriggersFile(this.stateDir), now).file;
      const timersBefore = JSON.stringify(this.timers);
      const metricWatches = disk.metricWatches ?? [];
      const mergedWatches: PulseWatch[] = [];
      for (const watch of disk.watches) {
        if (updates.has(watch.id)) {
          const updated = updates.get(watch.id);
          if (updated) mergedWatches.push(updated);
          continue;
        }
        mergedWatches.push(watch);
      }
      // P2-2 (Round 2): only watches still present on disk receive their hit update. A watch
      // another writer deleted inside the 1000ms sync window must never be resurrected here;
      // writeTriggers also syncs the merged timers/watches back into engine memory.
      this.writeTriggers({
        version: 1,
        updatedAt: now,
        timers: disk.timers,
        watches: mergedWatches,
        metricWatches,
      });
      timersChanged = JSON.stringify(disk.timers) !== timersBefore;
    });
    if (timersChanged) this.rearmTimers();
  }

  // -- coalescing inbox ---------------------------------------------------

  private isDaemonEvent(event: BridgeKernelEventLike): boolean {
    const profile = String(event.profile ?? "").trim().toLowerCase();
    return profile === "daemon" || event.worker === this.daemonName;
  }

  /** Daemon busy = in-flight pulse turn OR host reports an active reasoning/tool status. */
  isDaemonBusy(): boolean {
    if (this.daemonInFlight) return true;
    // P1-1: a pending session rotation keeps the daemon "busy" so the 350ms debounce cannot
    // fire a wakeup into the shard switch window.
    if (this.rotationPending) return true;
    const host = this.host?.();
    if (host && typeof host.listWorkers === "function") {
      try {
        const workers = host.listWorkers() ?? [];
        const self = workers.find((worker) => worker && worker.name === this.daemonName);
        if (self && DAEMON_PULSE_BUSY_STATUSES.has(String(self.status ?? ""))) return true;
      } catch {
        // Host listWorkers failure never blocks wakeup scheduling.
      }
    }
    return false;
  }

  private enqueue(entry: DaemonPulseWakeupEntry): void {
    if (this.disposed) return;
    const existing = this.inbox.find(
      (item) => item.kind === entry.kind && item.id === entry.id,
    );
    if (existing) {
      existing.hitCount += entry.hitCount;
      existing.lastAt = entry.lastAt;
      if (entry.sample) existing.sample = entry.sample;
      if (entry.prompt) existing.prompt = entry.prompt;
      if (entry.summary) existing.summary = entry.summary;
      if (entry.backend) existing.backend = entry.backend;
      if (entry.parent) existing.parent = entry.parent;
      if (entry.worker) existing.worker = entry.worker;
      this.maybeScheduleFlush();
      return;
    }
    if (this.inbox.length >= DAEMON_PULSE_INBOX_LIMIT) {
      this.overflowCount += 1;
      const last = this.inbox[this.inbox.length - 1];
      if (last) {
        last.hitCount += entry.hitCount;
        last.lastAt = entry.lastAt;
        if (entry.sample) last.sample = entry.sample;
      }
      this.metrics?.({
        type: "pulse_inbox_overflow",
        overflow: this.overflowCount,
        droppedKind: entry.kind,
        droppedId: entry.id,
      });
      this.maybeScheduleFlush();
      return;
    }
    this.inbox.push(entry);
    this.maybeScheduleFlush();
  }

  /** Feed a high-priority L1 patrol wakeup into the same coalescing inbox. */
  enqueuePatrolWakeup(input: { reason: string; summary?: string; hitCount?: number }): void {
    if (this.disposed) return;
    const now = this.now();
    const id = `patrol:${input.reason}`;
    this.enqueue({
      kind: "patrol",
      id,
      hitCount: Math.max(1, input.hitCount ?? 1),
      firstAt: now,
      lastAt: now,
      ...(input.summary ? { summary: input.summary } : {}),
    });
  }

  /**
   * M9.5 1A: high-priority daemon self-heal wakeup when `evaluateErrorRouting` defers a
   * pi-rpc technical error to the resident daemon. Coalesces repeated errors per worker/task.
   */
  enqueueErrorRoutingWakeup(input: {
    worker: string;
    taskId?: string;
    profile?: string;
    backend?: string;
    parent?: string;
    model?: string;
    reason?: string;
    summary?: string;
    hitCount?: number;
  }): void {
    if (this.disposed) return;
    const now = this.now();
    const worker = (input.worker ?? "").trim() || "unknown";
    const id = `error:${worker}:${input.taskId ?? "none"}`;
    this.enqueue({
      kind: "error",
      id,
      hitCount: Math.max(1, input.hitCount ?? 1),
      firstAt: now,
      lastAt: now,
      worker,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.backend ? { backend: input.backend } : {}),
      ...(input.parent ? { parent: input.parent } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.reason ? { note: input.reason } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
    });
  }

  /**
   * M9.5 1A: silent pulse-ledger trail (no wakeup, 0 daemon LLM tokens). Used for
   * `*-free` QUOTA_EXHAUSTED_HALTED pass-through records and agy-cli diagnostics.
   */
  recordSilentLedger(line: string): void {
    if (this.disposed) return;
    const clean = sanitizeSingleLine(line, 400);
    if (!clean) return;
    const now = this.now();
    appendPulseLedger(this.stateDir, clean, now);
    this.metrics?.({ type: "pulse_ledger_silent", line: clean, at: now });
  }

  private maybeScheduleFlush(): void {
    if (this.disposed || this.inbox.length === 0) return;
    // M9.8 STW: allow enqueue/merge dedupe but never schedule a physical 350ms flush while paused.
    if (this.isStwPaused()) return;
    if (this.debounceBag.has("flush")) return;
    if (this.isDaemonBusy()) return;
    this.debounceBag.schedule("flush", this.debounceMs, () => {
      if (this.disposed || this.inbox.length === 0) return;
      if (this.isStwPaused()) return;
      if (this.isDaemonBusy()) return; // wait for the turn boundary
      this.flushWakeup();
    });
  }

  private flushWakeup(): void {
    if (this.disposed || this.inbox.length === 0) return;
    if (this.isStwPaused()) return;
    const entries = this.inbox;
    const overflow = this.overflowCount;
    this.inbox = [];
    this.overflowCount = 0;
    this.lastWakeupSources = entries.map(
      (entry) => `${entry.kind}:${entry.id}${entry.hitCount > 1 ? `x${entry.hitCount}` : ""}`,
    );
    const message = formatPulseWakeupMessage(entries, overflow, this.now());
    this.metrics?.({
      type: "pulse_wakeup_delivered",
      entries: entries.length,
      overflow,
      sources: this.lastWakeupSources,
    });
    if (!this.deliver) return;
    // P1-2: epoch-guarded in-flight marker. A sync throw, semantic `false` return or rejected
    // Promise resets `daemonInFlight` immediately so the pulse loop can never deadlock.
    const epoch = ++this.wakeupEpoch;
    this.daemonInFlight = true;
    const markFailed = (error: unknown): void => {
      if (this.disposed) return;
      if (this.wakeupEpoch === epoch) this.daemonInFlight = false;
      this.metrics?.({
        type: "pulse_wakeup_deliver_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    };
    try {
      const result = this.deliver(message, this.daemonName);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void Promise.resolve(result).then(
          (resolved) => {
            if (resolved === false) markFailed("deliver_returned_false");
          },
          (error) => markFailed(error),
        );
      } else if (result === false) {
        markFailed("deliver_returned_false");
      }
    } catch (error) {
      markFailed(error);
    }
  }

  // -- bridge events: worker_unbound + turn boundaries + ledger -----------

  onBridgeEvent(event: BridgeKernelEventLike): void {
    if (this.disposed || !event) return;
    this.maybeSyncFromDisk();
    const type = String(event.type ?? "");
    const record = event as Record<string, unknown>;
    // M9.5 P1-2: escalated error events are secondary snapshots of an already-notified error —
    // never re-count them as fresh worker errors, quota-halt ledger rows, agy-cli retry samples
    // or daemon turn boundaries (prevents double counting and re-entrancy).
    if (type === "worker_error_escalated" || record.escalated === true) return;
    const eventType = String(record.eventType ?? "").trim();
    if (
      type === "auto_retry_start" ||
      type === "auto_retry_end" ||
      eventType === "auto_retry_start" ||
      eventType === "auto_retry_end"
    ) {
      this.handleAgyCliAutoRetryDiagnostics(event, record, type || eventType);
      return;
    }
    if (type === "worker_error") {
      this.handleWorkerErrorDiagnostics(event, record);
    }
    if (type === "worker_unbound") {
      const worker = String(event.worker ?? "").trim();
      const lifecycle = String(record.lifecycle ?? "").trim();
      if (worker && lifecycle === "discarded") {
        this.unregisterWorkerTriggers(worker);
        this.directInspectAnchors.delete(worker);
        this.directInspectLastRemindLogicalMs.delete(worker);
        for (const [parent, anchor] of this.directInspectAnchors) {
          if (anchor.childWorker === worker) this.directInspectAnchors.delete(parent);
        }
        this.agyCliFailures.delete(worker);
        const escalatedPrefix = `${worker}:`;
        for (const key of [...this.agyCliEscalated]) {
          if (key.startsWith(escalatedPrefix)) this.agyCliEscalated.delete(key);
        }
        for (const key of [...this.processBaselines.keys()]) {
          if (key.endsWith(`:${worker}`)) this.processBaselines.delete(key);
        }
        this.toolDwellStates.delete(worker);
      }
      return;
    }
    if (type === "session_report") {
      const target = optionalString(record.target);
      if (target && target !== this.daemonName) return;
      const now =
        typeof event.at === "number" && Number.isFinite(event.at) ? event.at : this.now();
      const sender = String(event.worker ?? "").trim() || "unknown";
      const reportMode = record.reportMode === "alert" ? "alert" : "memo";
      const requestedMode = record.requestedMode === "alert" ? "alert" : reportMode;
      const category = optionalString(record.category);
      const msg = sanitizeSingleLine(record.message ?? "", 240);
      const taskId = optionalString(event.taskId ?? record.taskId);
      const status = optionalString(record.status);
      const ctx =
        typeof record.contextTokens === "number" && Number.isFinite(record.contextTokens)
          ? Math.floor(record.contextTokens)
          : undefined;
      const rateLimited = record.rateLimited === true;
      const line =
        `[${formatLedgerTimestamp(now)}] [SessionReport] mode=${reportMode}` +
        `${requestedMode !== reportMode ? `(from=${requestedMode})` : ""}` +
        ` from=${sender}${category ? ` category=${category}` : ""}` +
        `${taskId ? ` task=${taskId}` : ""}${status ? ` status=${status}` : ""}` +
        `${ctx !== undefined ? ` ctx=${ctx}` : ""} msg=${msg}`;
      appendPulseLedger(this.stateDir, line, now);
      this.metrics?.({
        type: reportMode === "alert" ? "pulse_session_report_alert" : "pulse_session_report_memo",
        worker: sender,
        ...(event.profile ? { profile: event.profile } : {}),
        target: this.daemonName,
        reportMode,
        requestedMode,
        ...(category ? { category } : {}),
        ...(taskId ? { taskId } : {}),
        ...(status ? { status } : {}),
        ...(ctx !== undefined ? { contextTokens: ctx } : {}),
        ...(rateLimited ? { rateLimited: true } : {}),
        message: msg,
        at: now,
      });
      if (reportMode === "memo") return; // 0 Daemon LLM tokens: ledger + metrics only.
      this.enqueue({
        kind: "report",
        id: `${sender}:${category ?? "alert"}`,
        hitCount: 1,
        firstAt: now,
        lastAt: now,
        worker: sender,
        ...(optionalString(event.profile) ? { profile: optionalString(event.profile) } : {}),
        ...(optionalString(event.backend) ? { backend: optionalString(event.backend) } : {}),
        ...(optionalString(event.parent) ? { parent: optionalString(event.parent) } : {}),
        ...(category ? { reportCategory: category } : {}),
        reportMode: "alert",
        ...(taskId ? { taskId } : {}),
        ...(status ? { status } : {}),
        ...(ctx !== undefined ? { contextTokens: ctx } : {}),
        ...(rateLimited ? { rateLimited: true } : {}),
        summary: msg,
      });
      return;
    }
    if (type === "model_detoured" && this.isDaemonEvent(event)) {
      if (!this.turnActions.includes("model_detoured")) this.turnActions.push("model_detoured");
      return;
    }
    // M10.5a: consume non-daemon turn_settled events BEFORE the daemon-only branch to track
    // post-SETTLED consecutive direct-inspect friction without touching pulse-memory.json.
    if (type === "turn_settled" && !this.isDaemonEvent(event)) {
      this.handleDirectInspectTurnSettled(event, record);
    }
    if ((type === "turn_settled" || type === "worker_error") && this.isDaemonEvent(event)) {
      // M9.8 STW: never flush or rotate the daemon session while the pause gate is closed.
      if (this.isStwPaused()) return;
      this.daemonInFlight = false;
      this.recordTurnLedger(event);
      // P1-1: start rotation first. While it is pending the queue is flushed by its `.finally()`
      // so a wakeup can never race ahead of the session shard switch.
      if (type === "turn_settled") void this.maybeRotateDaemonSession();
      if (!this.rotationPending && this.inbox.length > 0) this.flushWakeup();
    }
  }

  /**
   * M10.5a: capability-based check for a non-resident parent able to spawn children.
   * Zero hardcoded business role names: reads event flags, live worker metadata or policy capability.
   */
  private isEligibleDirectInspectParent(
    workerName: string,
    listedMap: Map<string, DaemonPulseListedWorker>,
    eventRecord?: Record<string, unknown>,
    isEventTarget = false,
  ): boolean {
    if (!workerName || workerName === this.daemonName) return false;
    const entry = listedMap.get(workerName);
    if (entry?.resident === true) return false;
    if (isEventTarget && eventRecord?.resident === true) return false;
    if (isEventTarget && typeof eventRecord?.canSpawnChildren === "boolean") {
      return eventRecord.canSpawnChildren;
    }
    if (typeof entry?.canSpawnChildren === "boolean") {
      return entry.canSpawnChildren;
    }
    if (!isEventTarget && typeof eventRecord?.parentCanSpawnChildren === "boolean") {
      return eventRecord.parentCanSpawnChildren;
    }
    const profile =
      entry?.profile?.trim() ||
      (isEventTarget ? optionalString(eventRecord?.profile) : optionalString(eventRecord?.parentProfile));
    if (profile && this.canSpawnChildrenFn) {
      return this.canSpawnChildrenFn(profile) === true;
    }
    return false;
  }

  private handleDirectInspectTurnSettled(
    event: BridgeKernelEventLike,
    record: Record<string, unknown>,
  ): void {
    const worker = String(event.worker ?? "").trim();
    if (!worker || worker === this.daemonName) return;

    const listedMap = new Map<string, DaemonPulseListedWorker>();
    const host = this.host?.();
    if (host && typeof host.listWorkers === "function") {
      try {
        for (const item of host.listWorkers() ?? []) {
          if (item?.name) listedMap.set(item.name, item);
        }
      } catch {
        // Best-effort lookup; fall back to event fields.
      }
    }
    const workerEntry = listedMap.get(worker);
    const parentName = optionalString(record.parent) ?? optionalString(workerEntry?.parent);
    const settledAt =
      typeof event.at === "number" && Number.isFinite(event.at) ? event.at : this.now();
    const taskId = optionalString(event.taskId ?? record.taskId);

    // 1) If this worker has a parent eligible to spawn children (and is itself non-resident),
    //    record/refresh the parent's post-SETTLED anchor for this child task.
    const isResidentChild = workerEntry?.resident === true || record.resident === true;
    if (
      !isResidentChild &&
      parentName &&
      parentName !== worker &&
      parentName !== this.daemonName &&
      this.isEligibleDirectInspectParent(parentName, listedMap, record, false)
    ) {
      const existing = this.directInspectAnchors.get(parentName);
      const sameAnchor =
        existing !== undefined &&
        existing.childWorker === worker &&
        (existing.taskId ?? "") === (taskId ?? "") &&
        taskId !== undefined;
      if (!sameAnchor) {
        this.directInspectAnchors.set(parentName, {
          parent: parentName,
          childWorker: worker,
          ...(taskId ? { taskId } : {}),
          settledAt,
          consecutiveDirectInspectTurns: 0,
          reminded: false,
        });
      }
    }

    // 2) If this worker itself is a tracked non-resident spawn-capable parent, inspect
    //    optional `event.toolNames` (missing/empty => no-op for downward compatibility).
    const anchor = this.directInspectAnchors.get(worker);
    if (!anchor) return;
    if (!this.isEligibleDirectInspectParent(worker, listedMap, record, true)) {
      this.directInspectAnchors.delete(worker);
      return;
    }

    const rawToolNames = Array.isArray(record.toolNames) ? record.toolNames : undefined;
    if (!rawToolNames || rawToolNames.length === 0) return;
    const toolNames = rawToolNames
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (toolNames.length === 0) return;

    const hasGovernanceAction = toolNames.some((name) => DIRECT_INSPECT_GOVERNANCE_TOOLS.has(name));
    if (hasGovernanceAction) {
      this.directInspectAnchors.delete(worker);
      return;
    }

    const onlyDirectInspect = toolNames.every((name) => DIRECT_INSPECT_READONLY_TOOLS.has(name));
    if (!onlyDirectInspect) return;

    anchor.consecutiveDirectInspectTurns += 1;
    if (anchor.consecutiveDirectInspectTurns <= this.directInspectThreshold) return;
    if (anchor.reminded) return;
    if (this.isStwPaused()) return;

    const boundaryStatus = (
      optionalString(record.status) ??
      optionalString(record.taskStatus) ??
      optionalString(workerEntry?.status) ??
      ""
    ).toLowerCase();
    if (boundaryStatus && !DIRECT_INSPECT_BOUNDARY_STATUSES.has(boundaryStatus)) return;

    const logicalNow = this.logicalNow(this.now());
    const lastRemind = this.directInspectLastRemindLogicalMs.get(worker);
    if (
      typeof lastRemind === "number" &&
      this.directInspectCooldownMs > 0 &&
      logicalNow - lastRemind < this.directInspectCooldownMs
    ) {
      return;
    }

    if (!this.deliver) return;
    const taskPart = anchor.taskId ? ` task=${anchor.taskId}` : "";
    const message =
      `[Direct-Inspect Memo] mode=memo child=${anchor.childWorker}${taskPart} ` +
      `settled 后已连续 ${anchor.consecutiveDirectInspectTurns} 轮仅执行只读直查且无委派/治理动作。` +
      `此为一次性轻提醒（非强制命令）：请核实是否应回到消费交付凭据或派发下一步动作，` +
      `勿重复直查源码或向子节点冗余转发提醒。`;
    try {
      const result = this.deliver(message, anchor.parent);
      if (result === false) return;
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => {
          // One-shot async memo failure never surfaces as an unhandled rejection.
        });
      }
      anchor.reminded = true;
      this.directInspectLastRemindLogicalMs.set(worker, logicalNow);
      this.metrics?.({
        type: "pulse_direct_inspect_memo_delivered",
        parent: anchor.parent,
        childWorker: anchor.childWorker,
        ...(anchor.taskId ? { taskId: anchor.taskId } : {}),
        consecutiveTurns: anchor.consecutiveDirectInspectTurns,
        mode: "memo",
        at: settledAt,
      });
    } catch {
      // One-shot memo failure never breaks bridge event processing.
    }
  }

  /**
   * M9.5 1A bridge diagnostics for business `worker_error` events:
   * - `*-free` QUOTA_EXHAUSTED_HALTED: pass-through to human arbitration, silent ledger only
   *   (never swallowed, never auto-fallback).
   * - `agy-cli`: accumulate stderr/error samples and escalate to the parent orchestrator once
   *   the 3 retries are exhausted (structured diagnostics, never direct-steer to agy-cli).
   */
  private handleWorkerErrorDiagnostics(
    event: BridgeKernelEventLike,
    record: Record<string, unknown>,
  ): void {
    // M9.8 STW: suppress agy-cli 3-retry escalation and quota-halt diagnostics while paused.
    if (this.isStwPaused()) return;
    // M9.5 P1-2: never ingest escalation snapshots as fresh worker errors.
    if (event.type === "worker_error_escalated" || record.escalated === true) return;
    const worker = String(event.worker ?? "").trim() || "unknown";
    const errorText = String(record.errorMessage ?? event.errorMessage ?? "").trim();
    const previewText = String(record.recentErrorPreview ?? record.recentErrorSnippet ?? "").trim();
    const marker = String(record.marker ?? "").trim();
    const now = this.now();

    if (this.isDaemonEvent(event)) {
      // Daemon-owned turn errors stay on the existing turn-ledger path below.
      if (!this.isAgyCliEvent(event)) return;
    }

    if (
      this.isFreeQuotaProtected(event.model) &&
      (marker === QUOTA_EXHAUSTED_HALT_MARKER || isQuotaOrBillingExhaustedError(errorText))
    ) {
      const line =
        `[${formatLedgerTimestamp(now)}] event=quota_exhausted_halt worker=${worker}` +
        `${event.taskId ? ` task=${event.taskId}` : ""}` +
        `${event.model ? ` model=${event.model}` : ""} mode=human_pass_through`;
      this.recordSilentLedger(line);
      return;
    }

    const backend = String(event.backend ?? record.backend ?? "").trim().toLowerCase();
    if (backend !== "agy-cli") return;

    const retryMatch = /\[retries=(\d+)\/(\d+)\]/i.exec(`${errorText} ${previewText}`);
    const retriesFromText = retryMatch ? Number(retryMatch[1]) : undefined;
    const maxRetriesFromText = retryMatch ? Number(retryMatch[2]) : undefined;
    const entry = this.agyCliFailures.get(worker) ?? { count: 0, samples: [], lastAt: now };
    entry.count += 1;
    entry.lastAt = now;
    const sample = sanitizeSingleLine(errorText || previewText, 240);
    if (sample) entry.samples = [...entry.samples, sample].slice(-5);
    this.agyCliFailures.set(worker, entry);

    const retries = Math.max(entry.count, retriesFromText ?? 0);
    const exhaustedByText =
      typeof retriesFromText === "number" &&
      typeof maxRetriesFromText === "number" &&
      maxRetriesFromText > 0 &&
      retriesFromText >= maxRetriesFromText;
    const exhausted = exhaustedByText || entry.count >= AGY_CLI_RETRY_ESCALATION_THRESHOLD;
    if (!exhausted) return;

    const taskId = optionalString(event.taskId ?? record.taskId);
    const dedupeKey = `${worker}:${taskId ?? "none"}`;
    if (this.agyCliEscalated.has(dedupeKey)) return;
    this.agyCliEscalated.add(dedupeKey);

    const parent = optionalString(event.parent ?? record.parent);
    const model = optionalString(event.model);
    const summary =
      `[agy-cli 重试耗尽] worker=${worker} model=${model ?? "-"} parent=${parent ?? "-"} ` +
      `retries=${retries}${maxRetriesFromText ? `/${maxRetriesFromText}` : ""}; ` +
      `stderr=${entry.samples.join(" | ") || "-"}`;
    const diagnostic: Record<string, unknown> = {
      backend: "agy-cli",
      worker,
      ...(taskId ? { taskId } : {}),
      ...(model ? { model } : {}),
      ...(parent ? { parent } : {}),
      retries,
      ...(maxRetriesFromText ? { maxRetries: maxRetriesFromText } : {}),
      stderrSamples: [...entry.samples],
      escalatedAt: now,
    };
    const line =
      `[${formatLedgerTimestamp(now)}] event=agy_cli_retries_exhausted worker=${worker}` +
      `${taskId ? ` task=${taskId}` : ""}${model ? ` model=${model}` : ""}` +
      `${parent ? ` parent=${parent}` : ""} retries=${retries} mode=escalate_parent`;
    this.recordSilentLedger(line);
    this.metrics?.({
      type: "pulse_agy_cli_escalation",
      worker,
      retries,
      ...(model ? { model } : {}),
      ...(parent ? { parent } : {}),
      at: now,
    });
    this.escalateAgyCliFailure({
      worker,
      ...(taskId ? { taskId } : {}),
      ...(model ? { model } : {}),
      ...(parent ? { parent } : {}),
      errorText: errorText || previewText,
      reason: "agy_cli_retries_exhausted",
      summary,
      diagnostic,
      now,
    });
  }

  private isAgyCliEvent(event: BridgeKernelEventLike): boolean {
    return String(event.backend ?? "").trim().toLowerCase() === "agy-cli";
  }

  /**
   * M9.5 P1-1: sample diagnostics from agy-cli auto-retry lifecycle events
   * (`auto_retry_start` / `auto_retry_end`) without escalating — the escalation itself still
   * fires only once retries are exhausted (3 samples or terminal `[retries=N/M]`).
   */
  private handleAgyCliAutoRetryDiagnostics(
    event: BridgeKernelEventLike,
    record: Record<string, unknown>,
    eventType: string,
  ): void {
    // M9.8 STW: do not accumulate agy-cli retry diagnostics while paused.
    if (this.isStwPaused()) return;
    const backend = String(event.backend ?? record.backend ?? "").trim().toLowerCase();
    if (backend !== "agy-cli") return;
    const worker = String(event.worker ?? "").trim();
    if (!worker) return;
    const now = this.now();
    // M9.5 P1-B: align with the bridge's real `auto_retry_start` / `auto_retry_end` payloads
    // (`attempt` / `maxAttempts` / `delayMs` / `success` / `errorMessage` / `finalError`).
    const finiteNumber = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const attempt = finiteNumber(record.attempt);
    const maxAttempts = finiteNumber(record.maxAttempts);
    const delayMs = finiteNumber(record.delayMs);
    const success = typeof record.success === "boolean" ? record.success : undefined;
    const sampleText = sanitizeSingleLine(
      record.errorMessage ??
        record.finalError ??
        record.error ??
        record.message ??
        record.detail ??
        record.stderr ??
        record.recentErrorPreview ??
        "",
      240,
    );
    const meta: string[] = [];
    if (attempt !== undefined) {
      meta.push(maxAttempts !== undefined ? `attempt=${attempt}/${maxAttempts}` : `attempt=${attempt}`);
    }
    if (delayMs !== undefined && eventType === "auto_retry_start") meta.push(`delayMs=${delayMs}`);
    if (success !== undefined) meta.push(`success=${success}`);
    const detail = [meta.join(" "), sampleText].filter(Boolean).join(" ");
    const entry = this.agyCliFailures.get(worker) ?? { count: 0, samples: [], lastAt: now };
    entry.lastAt = now;
    if (detail) {
      entry.samples = [...entry.samples, `${eventType}: ${detail}`.slice(0, 240)].slice(-5);
    }
    // `auto_retry_start` begins one retry attempt; `auto_retry_end` only records its outcome.
    if (eventType === "auto_retry_start") entry.count += 1;
    this.agyCliFailures.set(worker, entry);
  }

  /**
   * M9.5 1A: aggregate objective host probes (process activity + history slice) when available
   * and deliver one structured escalation to the parent orchestrator through the bridge host.
   */
  private escalateAgyCliFailure(input: {
    worker: string;
    taskId?: string;
    model?: string;
    parent?: string;
    errorText?: string;
    reason: string;
    summary: string;
    diagnostic: Record<string, unknown>;
    now: number;
  }): void {
    const host = this.host?.();
    const deliverParentFallback = (
      diagnostic: Record<string, unknown>,
      failure: string,
    ): void => {
      const target = input.parent?.trim();
      if (!target) {
        this.metrics?.({
          type: "pulse_agy_cli_escalate_unavailable",
          worker: input.worker,
          at: input.now,
        });
        return;
      }
      const probeSummary = summarizeProcessProbe(diagnostic.processProbe);
      const historySummary = summarizeHistorySlice(diagnostic.historySlice);
      const message = [
        input.summary,
        `[daemon escalation fallback] reason=${input.reason} worker=${input.worker} parent=${target} cause=${failure} probe=${probeSummary} history=${historySummary}`,
      ].join("\n");
      try {
        const delivered = this.deliver?.(message, target);
        if (delivered && typeof (delivered as Promise<unknown>).then === "function") {
          void Promise.resolve(delivered).catch(() => undefined);
        }
      } catch {
        // Escalation fallback must never break pulse event ingestion.
      }
      this.metrics?.({
        type: "pulse_agy_cli_escalate_fallback",
        worker: input.worker,
        target,
        reason: input.reason,
        cause: failure,
        at: input.now,
      });
    };
    const send = (diagnostic: Record<string, unknown>): void => {
      const active = host ?? this.host?.();
      if (!active || typeof active.escalateWorkerError !== "function") {
        this.metrics?.({
          type: "pulse_agy_cli_escalate_unavailable",
          worker: input.worker,
          at: input.now,
        });
        deliverParentFallback(diagnostic, "escalate_unavailable");
        return;
      }
      let result: unknown;
      try {
        result = active.escalateWorkerError(input.worker, {
          worker: input.worker,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.errorText ? { errorMessage: input.errorText } : {}),
          reason: input.reason,
          summary: input.summary,
          diagnostic,
          at: input.now,
          // M9.5 P1-1: agy-cli never defers (fail-open deliver), so the bridge must accept the
          // escalation without an active DeferredErrorRecord.
          allowNonDeferred: true,
        });
      } catch {
        deliverParentFallback(diagnostic, "escalate_threw");
        return;
      }
      const handleResult = (value: unknown): void => {
        const failure = detectActionResultFailure(value);
        if (failure) deliverParentFallback(diagnostic, failure);
      };
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void Promise.resolve(result).then(
          (value) => handleResult(value),
          () => deliverParentFallback(diagnostic, "escalate_rejected"),
        );
        return;
      }
      handleResult(result);
    };
    const probe = host?.probeWorkerProcessActivity;
    const history = host?.getWorkerHistorySlice;
    const pending: Array<Promise<Record<string, unknown>>> = [];
    if (typeof probe === "function" && host) {
      pending.push(
        Promise.resolve()
          .then(() => probe.call(host, input.worker))
          .then((value) => ({ processProbe: value as unknown }), () => ({})),
      );
    }
    if (typeof history === "function" && host) {
      pending.push(
        Promise.resolve()
          .then(() => history.call(host, input.worker, { limit: 20 }))
          .then((value) => ({ historySlice: value as unknown }), () => ({})),
      );
    }
    if (pending.length === 0) {
      send(input.diagnostic);
      return;
    }
    void Promise.all(pending).then((parts) => {
      const extra = Object.assign({}, ...parts) as Record<string, unknown>;
      send({ ...input.diagnostic, ...extra });
    });
  }

  private unregisterWorkerTriggers(worker: string): void {
    const now = this.now();
    let timersRemoved = 0;
    let watchesRemoved = 0;
    let metricWatchesRemoved = 0;
    withTriggersLock(this.stateDir, () => {
      const file = readTriggersFile(this.stateDir);
      const timers = file.timers.filter((timer) => timer.targetWorker !== worker);
      const watches = file.watches.filter((watch) => watch.targetWorker !== worker);
      const metricWatchesBefore = file.metricWatches ?? [];
      const metricWatches = metricWatchesBefore.filter((watch) => watch.targetWorker !== worker);
      timersRemoved = file.timers.length - timers.length;
      watchesRemoved = file.watches.length - watches.length;
      metricWatchesRemoved = metricWatchesBefore.length - metricWatches.length;
      if (timersRemoved > 0 || watchesRemoved > 0 || metricWatchesRemoved > 0) {
        this.writeTriggers({ version: 1, updatedAt: now, timers, watches, metricWatches });
      }
    });
    if (timersRemoved > 0 || watchesRemoved > 0 || metricWatchesRemoved > 0) {
      this.rearmTimers();
      for (const key of [...this.processBaselines.keys()]) {
        if (key.endsWith(`:${worker}`)) this.processBaselines.delete(key);
      }
    }
    const line =
      `[${formatLedgerTimestamp(now)}] event=worker_unbound worker=${worker} lifecycle=discarded ` +
      `removed=timers:${timersRemoved},watches:${watchesRemoved},metricWatches:${metricWatchesRemoved}`;
    appendPulseLedger(this.stateDir, line, now);
    this.metrics?.({
      type: "pulse_worker_unbound_cleanup",
      worker,
      lifecycle: "discarded",
      timersRemoved,
      watchesRemoved,
      metricWatchesRemoved,
      at: now,
    });
  }

  private deriveTurnNote(event: BridgeKernelEventLike): string {
    const record = event as Record<string, unknown>;
    const candidates: unknown[] = [
      record.replyPreview,
      record.recentReplyPreview,
      record.assistantPreview,
      record.replyText,
      record.reply,
      record.text,
      record.summary,
      record.recentErrorPreview,
      record.recentErrorSnippet,
      record.errorMessage,
      record.error,
      record.recentToolSummary,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        const line = sanitizeSingleLine(candidate, 140);
        if (line) return line;
      }
    }
    return "";
  }

  private collectTurnActions(event: BridgeKernelEventLike): string[] {
    const actions = [...this.turnActions];
    const push = (action: string): void => {
      if (!actions.includes(action)) actions.push(action);
    };
    const record = event as Record<string, unknown>;
    const recent = typeof record.recentToolSummary === "string" ? record.recentToolSummary : "";
    if (/\badvisory_steer\b/.test(recent)) push("advisory_steer");
    if (/\bworker_model\b/.test(recent)) push("worker_model");
    if (String(event.type ?? "") === "worker_error") push("worker_error");
    return actions;
  }

  private recordTurnLedger(event: BridgeKernelEventLike): void {
    const now = this.now();
    const at = typeof event.at === "number" && Number.isFinite(event.at) ? event.at : now;
    let line = "";
    withPulseMemoryLock(this.stateDir, () => {
      const memory = readPulseMemoryFile(this.stateDir);
      const pendingNote = sanitizeSingleLine(memory.pendingTurnNote, DAEMON_PULSE_TURN_NOTE_MAX);
      const toolCallCount =
        typeof event.toolCallCount === "number" && Number.isFinite(event.toolCallCount)
          ? Math.max(0, Math.floor(event.toolCallCount))
          : 0;
      const record = event as Record<string, unknown>;
      const recentToolSummary = sanitizeSingleLine(record.recentToolSummary, 100);
      const actions = this.collectTurnActions(event);
      const note = pendingNote || this.deriveTurnNote(event);
      line = formatPulseLedgerLine({
        at,
        sources: this.lastWakeupSources,
        toolCallCount,
        ...(recentToolSummary ? { recentToolSummary } : {}),
        ...(actions.length > 0 ? { actions } : {}),
        ...(note ? { note } : {}),
        eventType: String(event.type ?? ""),
      });
      const ledger = [...memory.ledger, line].slice(-this.ledgerLimit);
      writePulseMemoryFile(this.stateDir, {
        version: 1,
        updatedAt: now,
        pins: pruneExpiredPins(memory, now).pins,
        ledger,
      });
    });
    this.lastWakeupSources = [];
    this.turnActions = [];
    this.metrics?.({ type: "pulse_ledger_append", line, at: now });
  }

  private maybeRotateDaemonSession(): Promise<boolean> {
    // P1-1: a rotation is already settling; share it so a second turn_settled cannot race a
    // second host call (or clear `rotationPending` early). Its `.finally()` flushes the queue.
    if (this.rotationPending && this.rotationPromise) return this.rotationPromise;
    const host = this.host?.();
    if (!host || typeof host.rotateWorkerSession !== "function") return Promise.resolve(false);
    try {
      const pending = host.rotateWorkerSession(this.daemonName, {
        minBytes: DAEMON_PULSE_ROTATE_OPTIONS.minBytes,
        minEntries: DAEMON_PULSE_ROTATE_OPTIONS.minEntries,
        maxArchiveShards: DAEMON_PULSE_ROTATE_OPTIONS.maxArchiveShards,
        reason: DAEMON_PULSE_ROTATE_OPTIONS.reason,
      });
      if (pending && typeof (pending as Promise<unknown>).then === "function") {
        // P1-1: keep the engine busy until the shard switch settles, then flush any queued wakeup.
        this.rotationPending = true;
        const tracked = Promise.resolve(pending).then(
          (result) => {
            const rotated = Boolean((result as { rotated?: boolean } | undefined)?.rotated);
            this.metrics?.({ type: "pulse_rotation_result", rotated });
            return rotated;
          },
          () => {
            // Old hosts / rotation failures never break the pulse loop.
            return false;
          },
        );
        const finalPromise = tracked.finally(() => {
          this.rotationPending = false;
          this.rotationPromise = null;
          try {
            if (!this.disposed && !this.isStwPaused() && this.inbox.length > 0 && !this.isDaemonBusy()) {
              this.flushWakeup();
            }
          } catch {
            // A deferred flush failure must never surface as an unhandled rejection.
          }
        });
        this.rotationPromise = finalPromise;
        return finalPromise;
      }
      const rotated = Boolean((pending as { rotated?: boolean } | undefined)?.rotated);
      return Promise.resolve(rotated);
    } catch {
      // Best-effort rotation.
      return Promise.resolve(false);
    }
  }

  // -- metric watches (M9.4 zero-token sampling) -------------------------

  private cancelMetricSampler(): void {
    this.metricBag.cancel("metric");
  }

  private scheduleMetricSampler(): void {
    if (this.disposed || this.metricBag.has("metric")) return;
    if (this.isStwPaused() || this.metricWatches.length === 0) return;
    // B1: after unfreeze, always wait at least one full 5s cycle (+ staggering wait) before
    // the first sample; subsequent cycles use the regular 5s interval.
    const delay = this.metricResumeDelayMs > 0
      ? this.metricResumeDelayMs
      : DAEMON_PULSE_METRIC_SAMPLE_INTERVAL_MS;
    this.metricResumeDelayMs = 0;
    this.metricBag.schedule("metric", delay, () => {
      if (this.disposed) return;
      void this.sampleMetricWatches()
        .catch(() => undefined)
        .finally(() => {
          if (!this.disposed) this.syncMetricSampler();
        });
    });
  }

  private syncMetricSampler(): void {
    if (this.disposed || this.metricWatches.length === 0 || this.isStwPaused()) {
      this.cancelMetricSampler();
      return;
    }
    this.scheduleMetricSampler();
  }

  private syncDeadlockWatcher(): void {
    if (
      this.disposed ||
      (!this.enableSilentDeadlockWatch && !this.enableToolDwellWatch) ||
      this.isStwPaused()
    ) {
      this.deadlockBag.cancel("deadlock");
      return;
    }
    if (this.deadlockBag.has("deadlock")) return;
    this.deadlockBag.schedule("deadlock", DAEMON_SILENT_DEADLOCK_CHECK_INTERVAL_MS, () => {
      if (this.disposed) return;
      void Promise.all([
        this.enableSilentDeadlockWatch ? this.checkSilentDeadlock().catch(() => undefined) : Promise.resolve(),
        this.enableToolDwellWatch ? this.checkToolDwellWatchdog().catch(() => undefined) : Promise.resolve(),
      ]).finally(() => {
        if (!this.disposed) this.syncDeadlockWatcher();
      });
    });
  }

  /**
   * M10.6 `/freeze`-aware `tool_dwell_sec` tiered long-dwell watchdog:
   * - single tool call continuous zero-progress dwell >= warnMs (default 300s): alert parent orchestrator;
   * - dwell >= escalateMs (default 900s): escalate to parent AND dynamic `rootActor` (deduped if equal);
   * - dedupe/cooldown per `(worker, toolKey/stage)`, auto-reset on leaving `running_tool` or new progress;
   * - exempts `resident`, `offline`/`idle`, `stoppedWaiting`, detached-only `bg_run`, and `/freeze` pause.
   */
  async checkToolDwellWatchdog(): Promise<{
    checked: number;
    warned: Array<{ worker: string; toolKey: string; dwellMs: number; targets: string[] }>;
    escalated: Array<{ worker: string; toolKey: string; dwellMs: number; targets: string[] }>;
  }> {
    const empty = { checked: 0, warned: [], escalated: [] };
    if (this.disposed || this.toolDwellExplicitlyDisabled || this.toolDwellCheckInFlight || this.isStwPaused()) {
      return empty;
    }
    const host = this.host?.();
    if (
      !host ||
      (typeof host.listWorkers !== "function" && typeof host.getWorkersHealthSnapshot !== "function")
    ) {
      return empty;
    }
    this.toolDwellCheckInFlight = true;
    try {
      const wallNow = this.now();
      const logical = this.logicalNow(wallNow);
      const workers = this.collectDeadlockWorkers(host);
      const seen = new Set<string>();
      const warned: Array<{ worker: string; toolKey: string; dwellMs: number; targets: string[] }> = [];
      const escalated: Array<{ worker: string; toolKey: string; dwellMs: number; targets: string[] }> = [];

      for (const worker of workers) {
        if (!worker || worker.resident) continue;
        const name = String(worker.name ?? "").trim();
        if (!name) continue;
        const lifecycle = String(worker.lifecycle ?? "active").trim().toLowerCase();
        const status = String(worker.status ?? "").trim().toLowerCase();
        if (
          lifecycle === "discarded" ||
          lifecycle === "suspended" ||
          lifecycle === "retired" ||
          DEADLOCK_OFFLINE_STATUSES.has(lifecycle) ||
          DEADLOCK_OFFLINE_STATUSES.has(status) ||
          status !== "running_tool" ||
          isWorkerStoppedWaiting(worker) ||
          isDetachedActiveTool(worker) ||
          (hasDetachedOnlyBgJobs(worker) && (worker.activeToolCount ?? 0) === 0)
        ) {
          this.toolDwellStates.delete(name);
          continue;
        }
        seen.add(name);
        const tool = worker.oldestActiveTool;
        const toolName =
          typeof tool?.toolName === "string" && tool.toolName.trim() ? tool.toolName.trim() : undefined;
        const toolCallId =
          typeof tool?.toolCallId === "string" && tool.toolCallId.trim() ? tool.toolCallId.trim() : undefined;
        const toolKey = toolCallId ?? (toolName ? `${toolName}:${tool?.startedAt ?? ""}` : "running_tool");
        const deltaAt =
          typeof worker.lastDeltaAt === "number" && Number.isFinite(worker.lastDeltaAt)
            ? worker.lastDeltaAt
            : undefined;
        const prev = this.toolDwellStates.get(name);
        let state: ToolDwellState;
        if (!prev || prev.toolKey !== toolKey) {
          const seedDwell = extractWorkerToolDwellMs(worker) ?? 0;
          state = {
            worker: name,
            toolKey,
            ...(toolName ? { toolName } : {}),
            lastProgressLogicalMs: logical - seedDwell,
            ...(deltaAt !== undefined ? { lastDeltaAt: deltaAt } : {}),
            stage: "none",
          };
          this.toolDwellStates.set(name, state);
        } else if (deltaAt !== undefined && (prev.lastDeltaAt === undefined || deltaAt > prev.lastDeltaAt)) {
          state = {
            worker: name,
            toolKey,
            ...(toolName ? { toolName } : {}),
            lastProgressLogicalMs: logical,
            lastDeltaAt: deltaAt,
            stage: "none",
          };
          this.toolDwellStates.set(name, state);
        } else {
          state = prev;
        }

        const dwellMs = Math.max(0, logical - state.lastProgressLogicalMs);
        if (dwellMs < this.toolDwellWarnMs) continue;

        let level: "warn" | "escalate" | undefined;
        if (dwellMs >= this.toolDwellEscalateMs) {
          const lastEsc = state.lastEscalateLogicalMs;
          if (lastEsc === undefined || logical - lastEsc >= this.toolDwellCooldownMs) {
            level = "escalate";
          }
        } else {
          const lastWarn = state.lastWarnLogicalMs;
          if (lastWarn === undefined || logical - lastWarn >= this.toolDwellCooldownMs) {
            level = "warn";
          }
        }
        if (!level) continue;

        const parentTarget = this.resolveDeadlockAlertTargets([name], workers)[0] ?? this.rootActor;
        const rawTargets =
          level === "escalate" ? [parentTarget, this.rootActor] : [parentTarget];
        const targets = [...new Set(rawTargets)].filter((t) => t && t !== this.daemonName);
        if (level === "escalate") {
          state.stage = "escalate";
          state.lastEscalateLogicalMs = logical;
        } else {
          state.stage = "warn";
          state.lastWarnLogicalMs = logical;
        }

        const dwellSec = Math.round(dwellMs / 1000);
        const toolLabel = toolName ? ` tool=${toolName}` : "";
        const message =
          level === "escalate"
            ? `[工具长驻留升级告警] worker=${name}${toolLabel} toolKey=${toolKey} 连续零新进展驻留 ${dwellSec}s（>= ${Math.round(this.toolDwellEscalateMs / 1000)}s）。请立即核查是否陷入无界命令/全盘扫描（如 find /），必要时中止并要求显式设置 timeout。`
            : `[工具长驻留提醒] worker=${name}${toolLabel} toolKey=${toolKey} 连续零新进展驻留 ${dwellSec}s（>= ${Math.round(this.toolDwellWarnMs / 1000)}s）。请核查该工具是否卡住（观察提醒，非强制命令）。`;
        this.metrics?.({
          type: "pulse_tool_dwell_alert",
          level,
          worker: name,
          toolKey,
          ...(toolName ? { toolName } : {}),
          dwellMs,
          dwellSec,
          targets,
          at: wallNow,
        });
        this.recordSilentLedger(
          `[${formatLedgerTimestamp(wallNow)}] [ToolDwell:${level}] worker=${name}${toolLabel} dwell=${dwellSec}s targets=${targets.join(",") || "-"}`,
        );
        for (const target of targets) {
          try {
            if (typeof host.deliverAdvisory === "function") {
              void host.deliverAdvisory(target, message, {
                urgent: level === "escalate",
                caller: this.daemonName,
              });
            } else if (this.deliver) {
              void this.deliver(message, target);
            }
          } catch {
            // Best-effort dwell alert delivery.
          }
        }
        if (level === "escalate") escalated.push({ worker: name, toolKey, dwellMs, targets });
        else warned.push({ worker: name, toolKey, dwellMs, targets });
      }

      for (const tracked of [...this.toolDwellStates.keys()]) {
        if (!seen.has(tracked)) this.toolDwellStates.delete(tracked);
      }
      return { checked: seen.size, warned, escalated };
    } finally {
      this.toolDwellCheckInFlight = false;
    }
  }

  private collectDeadlockWorkers(
    host: DaemonPulseHostLike,
  ): DeadlockWorkerLike[] {
    const byName = new Map<string, DeadlockWorkerLike>();
    const ingest = (
      rows: readonly DeadlockWorkerLike[] | undefined,
    ): void => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!row) continue;
        const name = String(row.name ?? "").trim();
        if (!name) continue;
        const prev = byName.get(name);
        byName.set(name, prev ? { ...prev, ...row } : { ...row });
      }
    };
    if (typeof host.listWorkers === "function") {
      try {
        ingest(host.listWorkers());
      } catch {
        // Best-effort worker snapshot.
      }
    }
    if (typeof host.getWorkersHealthSnapshot === "function") {
      try {
        ingest(host.getWorkersHealthSnapshot());
      } catch {
        // Best-effort health snapshot.
      }
    }
    return [...byName.values()];
  }

  private resolveDeadlockAlertTargets(
    deadlockedNames: readonly string[],
    workers: readonly DeadlockWorkerLike[],
  ): string[] {
    const byName = new Map<string, DeadlockWorkerLike>();
    for (const w of workers) {
      const name = String(w.name ?? "").trim();
      if (name) byName.set(name, w);
    }
    const rootLower = this.rootActor.toLowerCase();
    const targets = new Set<string>();
    for (const name of deadlockedNames) {
      const seen = new Set<string>([name]);
      let cursor = String(byName.get(name)?.parent ?? "").trim();
      let resolvedTarget: string | undefined;
      while (cursor && cursor.toLowerCase() !== rootLower && cursor.toLowerCase() !== "root" && !seen.has(cursor)) {
        seen.add(cursor);
        const info = byName.get(cursor);
        const lifecycle = String(info?.lifecycle ?? "active").trim().toLowerCase();
        const status = String(info?.status ?? "").trim().toLowerCase();
        const offline =
          DEADLOCK_OFFLINE_STATUSES.has(status) ||
          lifecycle === "discarded" ||
          lifecycle === "suspended" ||
          lifecycle === "retired";
        const isAgy = String(info?.backend ?? "").trim().toLowerCase() === "agy-cli";
        if (info && !offline && !isAgy) {
          resolvedTarget = cursor;
          break;
        }
        cursor = String(info?.parent ?? "").trim();
      }
      targets.add(resolvedTarget ?? this.rootActor);
    }
    return [...targets];
  }

  /**
   * M10.2 freeze-aware (`logicalNow()` / `isStwPaused()`) full-tree zero-execution silent
   * deadlock detector: after persisting `>= deadlockThresholdMs` (default 15_000ms), first
   * probes optional `host.reconcilePendingIdleTree?.()`; if still deadlocked, wakes daemon
   * immediately at high priority and alerts parent(s) (cooldown-guarded).
   */
  async checkSilentDeadlock(): Promise<{
    deadlocked: boolean;
    reconciled: boolean;
    alerted: boolean;
    elapsedMs: number;
    workers: string[];
  }> {
    const idleResult = { deadlocked: false, reconciled: false, alerted: false, elapsedMs: 0, workers: [] as string[] };
    if (this.disposed || this.deadlockCheckInFlight || this.isStwPaused()) return idleResult;
    const host = this.host?.();
    if (
      !host ||
      (typeof host.listWorkers !== "function" && typeof host.getWorkersHealthSnapshot !== "function")
    ) {
      return idleResult;
    }
    this.deadlockCheckInFlight = true;
    try {
      const wallNow = this.now();
      const logical = this.logicalNow(wallNow);
      const beforeWorkers = this.collectDeadlockWorkers(host);
      const before = evaluateSilentDeadlockState(beforeWorkers, {
        isProtectedModel: this.isFreeQuotaProtected,
        stalledToolThresholdMs: this.toolDwellEscalateMs,
      });
      if (!before.deadlocked) {
        this.deadlockSinceLogicalMs = undefined;
        return idleResult;
      }
      if (this.deadlockSinceLogicalMs === undefined) {
        this.deadlockSinceLogicalMs = logical;
        return {
          deadlocked: true,
          reconciled: false,
          alerted: false,
          elapsedMs: 0,
          workers: before.nonTerminalWorkers,
        };
      }
      const elapsedMs = Math.max(0, logical - this.deadlockSinceLogicalMs);
      if (elapsedMs < this.deadlockThresholdMs) {
        return {
          deadlocked: true,
          reconciled: false,
          alerted: false,
          elapsedMs,
          workers: before.nonTerminalWorkers,
        };
      }
      if (
        this.lastDeadlockAlertLogicalMs !== undefined &&
        logical - this.lastDeadlockAlertLogicalMs < this.deadlockCooldownMs
      ) {
        return {
          deadlocked: true,
          reconciled: false,
          alerted: false,
          elapsedMs,
          workers: before.nonTerminalWorkers,
        };
      }

      let reconciled = false;
      if (typeof host.reconcilePendingIdleTree === "function") {
        try {
          await host.reconcilePendingIdleTree();
          reconciled = true;
        } catch {
          // Fail-open: still re-evaluate and alert if the tree remains deadlocked.
        }
      }
      if (this.disposed || this.isStwPaused()) {
        return { deadlocked: false, reconciled, alerted: false, elapsedMs, workers: [] };
      }

      const afterWorkers = reconciled ? this.collectDeadlockWorkers(host) : beforeWorkers;
      const after = evaluateSilentDeadlockState(afterWorkers, {
        isProtectedModel: this.isFreeQuotaProtected,
        stalledToolThresholdMs: this.toolDwellEscalateMs,
      });
      if (!after.deadlocked) {
        this.deadlockSinceLogicalMs = undefined;
        this.metrics?.({
          type: "pulse_silent_deadlock_reconciled",
          elapsedMs,
          reconciled,
          resolvedWorkers: before.nonTerminalWorkers,
          at: wallNow,
        });
        return { deadlocked: false, reconciled, alerted: false, elapsedMs, workers: [] };
      }

      this.lastDeadlockAlertLogicalMs = logical;
      const workerList = after.nonTerminalWorkers.join(", ");
      const elapsedSec = Math.round(elapsedMs / 1000);
      const summary =
        `全树零执行静默死锁持续 ${elapsedSec}s（reconciled=${reconciled}）：` +
        `非终态节点 [${workerList}] 全员无活跃执行流、无真实存活 bg 作业、无 waiting_ask_tool / quotaHalted。`;
      this.metrics?.({
        type: "pulse_silent_deadlock_alert",
        elapsedMs,
        reconciled,
        workers: after.nonTerminalWorkers,
        pendingIdleWorkers: after.pendingIdleWorkers,
        at: wallNow,
      });
      this.recordSilentLedger(
        `[${formatLedgerTimestamp(wallNow)}] [SilentDeadlock] elapsed=${elapsedSec}s reconciled=${reconciled} workers=${workerList}`,
      );

      // Immediately high-priority wake daemon (skip 350ms debounce when daemon is idle).
      this.enqueuePatrolWakeup({
        reason: `silent_deadlock:${after.nonTerminalWorkers.join(",")}`,
        summary,
      });
      if (!this.isDaemonBusy() && !this.rotationPending && !this.isStwPaused() && this.inbox.length > 0) {
        this.debounceBag.cancel("flush");
        this.flushWakeup();
      }

      // Alert parent(s) (or dynamic rootActor fallback) with urgent flag.
      const parentTargets = this.resolveDeadlockAlertTargets(after.nonTerminalWorkers, afterWorkers);
      const parentMessage =
        `[静默死锁告警] ${summary} 请核查子树任务收口状态并决定唤醒、中止或人工介入。`;
      for (const target of parentTargets) {
        if (target === this.daemonName) continue;
        try {
          if (typeof host.deliverAdvisory === "function") {
            void host.deliverAdvisory(target, parentMessage, {
              urgent: true,
              caller: this.daemonName,
            });
          } else if (this.deliver) {
            void this.deliver(parentMessage, target);
          }
        } catch {
          // Best-effort parent alert.
        }
      }

      return {
        deadlocked: true,
        reconciled,
        alerted: true,
        elapsedMs,
        workers: after.nonTerminalWorkers,
      };
    } finally {
      this.deadlockCheckInFlight = false;
    }
  }

  /**
   * M9.4 zero-token sampler body. Deterministic public entry point used by the 5s timer loop
   * and by unit tests. Never throws; returns a compact summary.
   */
  async sampleMetricWatches(): Promise<{
    sampled: number;
    triggered: number;
    suppressed: number;
  }> {
    const summary = { sampled: 0, triggered: 0, suppressed: 0 };
    // M9.8 STW B1: entry short-circuit — no sampling, no baseline advance, no hits/cooldown burn.
    if (this.disposed || this.metricSampling || this.isStwPaused()) return summary;
    // P1-10: pick up external `triggers.json` edits (add/remove) on every 5s tick.
    this.maybeSyncFromDisk(true);
    if (this.isStwPaused()) return summary;
    const host = this.host?.();
    if (!host || typeof host.getWorkersHealthSnapshot !== "function") return summary;
    this.metricSampling = true;
    try {
      const now = this.now();
      // Logical clock: pause duration is never counted into timestamp-derived dwell / silence.
      const logical = this.logicalNow(now);
      // P1-10: prune expired / exhausted metric watches during sampling, persist the pruned file,
      // and stop rescheduling the 5s sampler once no active watches remain.
      const activeMetricWatches = (this.metricWatches ?? []).filter(
        (watch) => watch.expiresAt > now && !(watch.maxHits > 0 && watch.hits >= watch.maxHits),
      );
      if (activeMetricWatches.length !== this.metricWatches.length) {
        withTriggersLock(this.stateDir, () => {
          const disk = pruneExpiredTriggers(readTriggersFile(this.stateDir), now).file;
          this.writeTriggers({ ...disk, metricWatches: activeMetricWatches });
        });
      }
      if (this.metricWatches.length === 0) {
        this.syncMetricSampler();
        return summary;
      }
      let workers: WorkerHealthSnapshot[] = [];
      try {
        const snapshot = await host.getWorkersHealthSnapshot();
        if (Array.isArray(snapshot)) {
          workers = snapshot
            .filter((worker): worker is WorkerHealthSnapshot => Boolean(worker))
            .map((worker) => normalizeWorkerHealthSnapshot(worker, logical));
        }
      } catch {
        return summary;
      }
      if (this.disposed || this.isStwPaused()) return summary;
      await this.checkSilentDeadlock().catch(() => undefined);
      if (this.enableToolDwellWatch) {
        await this.checkToolDwellWatchdog().catch(() => undefined);
      }
      if (this.disposed || this.isStwPaused()) return summary;
      summary.sampled = workers.length;
      const treeActive = hasActiveMetricTree(workers);
      for (const watch of [...this.metricWatches]) {
        if (this.disposed || this.isStwPaused()) return summary;
        if (watch.expiresAt <= now || (watch.maxHits > 0 && watch.hits >= watch.maxHits)) continue;
        if (watch.once && watch.hits >= 1) continue;
        if (watch.autoPauseWhenTreeIdle && !treeActive) continue;
        if (
          typeof watch.lastTriggeredAt === "number" &&
          now - watch.lastTriggeredAt < Math.max(0, watch.cooldownSec) * 1000
        ) {
          continue;
        }
        for (const worker of workers) {
          if (this.disposed || this.isStwPaused()) return summary;
          if (!metricWatchMatchesWorker(watch, worker)) continue;
          const value = metricValueForWatch(watch, worker, logical);
          if (typeof value !== "number" || !Number.isFinite(value)) continue;
          if (!compareMetricValue(value, watch.op, watch.threshold)) continue;
          if (watch.requireZeroProcessActivity) {
            const zero = await this.checkZeroProcessActivity(watch, worker, now, host);
            if (this.disposed || this.isStwPaused()) return summary;
            if (!zero.ok) {
              summary.suppressed += 1;
              continue;
            }
          }
          await this.triggerMetricWatch(watch, worker, value, now, host, workers);
          if (this.disposed || this.isStwPaused()) return summary;
          summary.triggered += 1;
          break;
        }
      }
      return summary;
    } finally {
      this.metricSampling = false;
      if (!this.disposed) this.syncMetricSampler();
    }
  }

  /**
   * `requireZeroProcessActivity` gate: first breach records a per-(watch, worker) baseline;
   * subsequent breaches suppress while the process is alive and CPU/IO keeps advancing (active
   * build/test). Only a zero CPU/IO delta (or a dead process while status is running) fires.
   */
  private async checkZeroProcessActivity(
    watch: MetricWatch,
    worker: WorkerHealthSnapshot,
    now: number,
    host: DaemonPulseHostLike,
  ): Promise<{ ok: boolean; reason?: string }> {
    if (typeof host.probeWorkerProcessActivity !== "function") return { ok: true };
    let probe: WorkerProcessActivity;
    try {
      probe = await host.probeWorkerProcessActivity(worker.name);
    } catch {
      return { ok: false, reason: "probe_unavailable" };
    }
    if (!probe || typeof probe !== "object") return { ok: true };
    const sample = {
      pid: typeof probe.pid === "number" ? probe.pid : undefined,
      alive: probe.alive === true,
      probeOk: probe.probeOk,
      detail: typeof probe.detail === "string" ? probe.detail : undefined,
      cpuTimeMs: Number.isFinite(probe.cpuTimeMs) ? probe.cpuTimeMs : 0,
      ioBytes: Number.isFinite(probe.ioBytes) ? probe.ioBytes : 0,
      at: now,
    };
    // P1-11: probe fallback errors return zero CPU/IO while the PID is still alive; treat that
    // probe as inconclusive rather than as zero process activity.
    if (
      sample.alive === true &&
      (sample.probeOk === false ||
        (typeof sample.detail === "string" && /fallback/i.test(sample.detail)))
    ) {
      return { ok: false, reason: "probe_unavailable" };
    }
    const key = `${watch.id}:${worker.name}`;
    const prev = this.processBaselines.get(key);
    if (!prev) {
      this.processBaselines.set(key, sample);
      this.metrics?.({
        type: "metric_watch_process_baseline",
        id: watch.id,
        worker: worker.name,
        pid: sample.pid,
        cpuTimeMs: sample.cpuTimeMs,
        ioBytes: sample.ioBytes,
        at: now,
      });
      return { ok: false, reason: "baseline" };
    }
    this.processBaselines.set(key, sample);
    const pidChanged =
      typeof sample.pid === "number" && typeof prev.pid === "number" && sample.pid !== prev.pid;
    const active =
      sample.alive &&
      (sample.cpuTimeMs > prev.cpuTimeMs || sample.ioBytes > prev.ioBytes || pidChanged);
    if (active) {
      this.metrics?.({
        type: "metric_watch_process_active",
        id: watch.id,
        worker: worker.name,
        pid: sample.pid,
        deltaCpuMs: sample.cpuTimeMs - prev.cpuTimeMs,
        deltaIoBytes: sample.ioBytes - prev.ioBytes,
        at: now,
      });
      return { ok: false, reason: "process_active" };
    }
    return { ok: true };
  }

  private async triggerMetricWatch(
    watch: MetricWatch,
    worker: WorkerHealthSnapshot,
    value: number,
    now: number,
    host: DaemonPulseHostLike,
    workers: readonly WorkerHealthSnapshot[],
  ): Promise<void> {
    // M9.8 STW B1: never execute autoActions or enqueue a wakeup while paused.
    if (this.isStwPaused()) return;
    const vars: Record<string, string> = {
      worker: worker.name,
      metric: watch.metric,
      value: formatMetricValue(value),
      threshold: formatMetricValue(watch.threshold),
      toolName: worker.oldestActiveTool?.toolName ?? "",
      model: worker.model ?? "",
    };
    const interpolate = (text: string): string =>
      text.replace(/\{(worker|metric|value|threshold|toolName|model)\}/g, (_match, key: string) =>
        vars[key] ?? "",
      );
    const results: Array<{ type: string; ok: boolean; error?: string; detail?: string }> = [];
    let historySummary = "";
    for (const action of watch.autoActions) {
      if (this.disposed) return;
      const result = await this.executeMetricAutoAction(
        action,
        watch,
        worker,
        value,
        now,
        host,
        interpolate,
        workers,
      );
      results.push(result);
      if (action.type === "prefetch_history" && result.ok && result.detail) {
        historySummary = result.detail;
      }
    }
    if (this.disposed) return;
    const actionsSummary = results.map(
      (result) => `${result.type}:${result.ok ? "ok" : `err:${result.error ?? "unknown"}`}`,
    );
    const actionErrors = results
      .filter((result) => !result.ok)
      .map((result) => `${result.type}:${result.error ?? "unknown"}`);
    // P2-16: re-read hits under lock after async autoActions so concurrent writers are not clobbered.
    withTriggersLock(this.stateDir, () => {
      const disk = pruneExpiredTriggers(readTriggersFile(this.stateDir), now).file;
      const mergedMetricWatches: MetricWatch[] = [];
      for (const entry of disk.metricWatches ?? []) {
        if (entry.id === watch.id) {
          const hits = entry.hits + 1;
          const exhausted = watch.once || entry.once || hits >= entry.maxHits;
          if (!exhausted) {
            mergedMetricWatches.push({ ...entry, hits, lastTriggeredAt: now });
          }
          continue;
        }
        mergedMetricWatches.push(entry);
      }
      this.writeTriggers({
        version: 1,
        updatedAt: now,
        timers: disk.timers,
        watches: disk.watches,
        metricWatches: mergedMetricWatches,
      });
    });
    const line = formatAutoMetricLedgerLine({
      at: now,
      watchId: watch.id,
      worker: worker.name,
      metric: watch.metric,
      op: watch.op,
      threshold: watch.threshold,
      value,
      actions: actionsSummary,
      actionErrors,
      wakeDaemon: watch.wakeDaemon,
      ...(watch.label ? { label: watch.label } : {}),
      ...(watch.prompt ? { prompt: watch.prompt } : {}),
    });
    appendPulseLedger(this.stateDir, line, now);
    const shouldWake =
      watch.wakeDaemon === "always" ||
      (watch.wakeDaemon === "on_action_error" && actionErrors.length > 0);
    this.metrics?.({
      type: "metric_watch_triggered",
      id: watch.id,
      ...(watch.label ? { label: watch.label } : {}),
      worker: worker.name,
      ...(worker.profile ? { profile: worker.profile } : {}),
      ...(worker.backend ? { backend: worker.backend } : {}),
      metric: watch.metric,
      op: watch.op,
      threshold: watch.threshold,
      value,
      actions: results,
      actionErrors,
      wakeDaemon: watch.wakeDaemon,
      wokeDaemon: shouldWake,
      at: now,
    });
    if (shouldWake) {
      this.enqueue({
        kind: "metric",
        id: watch.id,
        ...(watch.label ? { label: watch.label } : {}),
        hitCount: 1,
        firstAt: now,
        lastAt: now,
        worker: worker.name,
        ...(worker.profile ? { profile: worker.profile } : {}),
        ...(worker.backend ? { backend: worker.backend } : {}),
        ...(worker.parent ? { parent: worker.parent } : {}),
        metric: watch.metric,
        op: watch.op,
        value,
        threshold: watch.threshold,
        actions: actionsSummary.join(","),
        ...(actionErrors.length > 0 ? { actionErrors: actionErrors.join(",") } : {}),
        ...(historySummary ? { historySummary } : {}),
        ...(watch.prompt ? { prompt: watch.prompt } : {}),
      });
    }
  }

  /**
   * P2-17: for `agy-cli` trust-exempt workers, walk up the worker parent chain until a
   * non-`agy-cli` coordinator is found; never steer an `agy-cli` parent directly.
   */
  private resolveAdvisorySteerTarget(
    worker: WorkerHealthSnapshot,
    workers: readonly WorkerHealthSnapshot[],
    host: DaemonPulseHostLike,
  ): { target: string; routedToParent: boolean; error?: string } {
    if (!isAgyCliWorker(worker)) return { target: worker.name, routedToParent: false };
    const byName = new Map<string, WorkerHealthSnapshot>();
    for (const item of workers) {
      if (item?.name) byName.set(item.name, item);
    }
    let listed: DaemonPulseListedWorker[] = [];
    if (typeof host.listWorkers === "function") {
      try {
        listed = host.listWorkers() ?? [];
      } catch {
        listed = [];
      }
    }
    const seen = new Set<string>([worker.name]);
    let cursor = (worker.parent ?? "").trim() || undefined;
    while (cursor) {
      if (cursor.toLowerCase() === "root" || seen.has(cursor)) break;
      seen.add(cursor);
      const health = byName.get(cursor);
      const info = listed.find((entry) => entry?.name === cursor);
      const backend = (health?.backend ?? info?.backend ?? "").trim().toLowerCase();
      if (backend === "agy-cli") {
        cursor = (health?.parent ?? info?.parent ?? "").trim() || undefined;
        continue;
      }
      return { target: cursor, routedToParent: true };
    }
    return { target: worker.name, routedToParent: false, error: "agy_cli_no_parent_route" };
  }

  private async executeMetricAutoAction(
    action: MetricAutoAction,
    watch: MetricWatch,
    worker: WorkerHealthSnapshot,
    value: number,
    now: number,
    host: DaemonPulseHostLike,
    interpolate: (text: string) => string,
    workers: readonly WorkerHealthSnapshot[],
  ): Promise<{ type: string; ok: boolean; error?: string; detail?: string }> {
    const fail = (error: string): { type: string; ok: false; error: string } => ({
      type: action.type,
      ok: false,
      error,
    });
    // M9.8 STW B1: forbid switch_model / advisory_steer / ui_notice during the pause.
    if (this.isStwPaused()) return fail("stw_paused");
    switch (action.type) {
      case "switch_model": {
        if (isAgyCliWorker(worker)) return fail("agy_cli_trust_exemption");
        if (isWorkerQuotaHalted(worker, this.isFreeQuotaProtected)) return fail("quota_exhausted_halted");
        if (typeof host.switchWorkerModel !== "function") {
          return fail("switch_worker_model_unavailable");
        }
        const options: {
          thinkingLevel?: string;
          reason: string;
          interrupt: boolean;
          recover: boolean;
        } = {
          reason: action.reason ?? `metric_watch:${watch.metric}`,
          interrupt: action.interrupt !== false,
          recover: action.recover !== false,
        };
        if (action.thinkingLevel) options.thinkingLevel = action.thinkingLevel;
        try {
          const result = await host.switchWorkerModel(worker.name, action.model, options);
          const failure = detectActionResultFailure(result);
          if (failure) {
            if (isQuotaHaltFailureText(failure, worker.model, this.isFreeQuotaProtected)) {
              return fail("quota_exhausted_halted");
            }
            return fail(failure);
          }
          return { type: action.type, ok: true, detail: `model=${action.model ?? "auto"}` };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isQuotaHaltFailureText(message, worker.model, this.isFreeQuotaProtected)) {
            return fail("quota_exhausted_halted");
          }
          return fail(message || "switch_model_failed");
        }
      }
      case "advisory_steer": {
        const message = interpolate(action.message).trim();
        if (!message) return fail("advisory_steer_message_required");
        const route = this.resolveAdvisorySteerTarget(worker, workers, host);
        if (route.error) return fail(route.error);
        const target = route.target;
        const routedToParent = route.routedToParent;
        const options = {
          ...(action.urgent === true ? { urgent: true } : {}),
          // P1-C: sign metric-watch advisory_steer with the resident daemon identity so the
          // bridge emits `[Steer from Daemon] from=<daemon>` instead of falling back to rootActor.
          caller: this.daemonName,
        };
        let result: unknown;
        try {
          if (typeof host.deliverAdvisory === "function") {
            result = await host.deliverAdvisory(target, message, options);
          } else if (typeof host.sendAdvisory === "function") {
            result = await host.sendAdvisory(message, target);
          } else if (typeof host.advisorySteer === "function") {
            result = await host.advisorySteer(message, target);
          } else if (this.deliver) {
            result = await this.deliver(message, target);
          } else {
            return fail("advisory_host_unavailable");
          }
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
        const failure = detectActionResultFailure(result);
        if (failure) return fail(failure);
        return {
          type: action.type,
          ok: true,
          detail: `target=${target}${routedToParent ? " (routed_to_parent)" : ""}`,
        };
      }
      case "prefetch_history": {
        if (typeof host.getWorkerHistorySlice !== "function") {
          return fail("history_slice_unavailable");
        }
        const query: WorkerHistorySliceQuery = { tail: action.tail !== false };
        if (typeof action.limit === "number") query.limit = action.limit;
        if (typeof action.onlyErrors === "boolean") query.onlyErrors = action.onlyErrors;
        if (typeof action.includeTools === "boolean") query.includeTools = action.includeTools;
        if (action.grep) query.grep = action.grep;
        try {
          const result = await host.getWorkerHistorySlice(worker.name, query);
          return { type: action.type, ok: true, detail: summarizeHistorySlice(result) };
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }
      case "ui_notice": {
        if (typeof host.emitUiNotice !== "function") return fail("ui_notice_unavailable");
        const notice: {
          title: string;
          message: string;
          level: "info" | "warning" | "error";
          dedupeKey?: string;
        } = {
          title: interpolate(action.title ?? "Daemon Metric Watch"),
          message: interpolate(action.message),
          level: action.level ?? "info",
        };
        if (action.dedupeKey) notice.dedupeKey = interpolate(action.dedupeKey);
        try {
          const result = await host.emitUiNotice(notice);
          const failure = detectActionResultFailure(result);
          const deduplicated = asRecord(result).deduplicated === true;
          if (failure && !deduplicated) return fail(failure);
          return {
            type: action.type,
            ok: true,
            detail: `title=${clipText(notice.title, 80)}${deduplicated ? " (deduplicated)" : ""}`,
          };
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }
      case "record_observation": {
        const summary = interpolate(action.summary).trim();
        if (!summary) return fail("record_observation_summary_required");
        const observation: Record<string, unknown> = {
          type: "metric_watch",
          category: action.category ? interpolate(action.category) : "metric_watch",
          summary,
          worker: worker.name,
          ...(worker.model ? { model: worker.model } : {}),
          metric: watch.metric,
          op: watch.op,
          threshold: watch.threshold,
          value,
          watchId: watch.id,
          at: now,
        };
        if (this.recordObservationSink) {
          try {
            await this.recordObservationSink(observation);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        this.metrics?.({ ...observation, type: "metric_watch_observation" });
        return { type: action.type, ok: true, detail: `category=${String(observation.category)}` };
      }
      default:
        return fail("invalid_auto_action_type");
    }
  }

  // -- policy actions -----------------------------------------------------

  onPolicyAction(request: DaemonPulseActionRequest): unknown {
    if (this.disposed) throw new Error("daemon_pulse_disposed");
    const profile = String(request?.profile ?? "").trim().toLowerCase();
    if (profile && profile !== "daemon") {
      throw new Error(`policy_action_not_allowed_for_profile:${profile}`);
    }
    const action = String(request?.action ?? "").trim();
    const payload = asRecord(request?.payload);
    switch (action) {
      case "daemon_triggers": {
        const inner = String(payload.action ?? "").trim();
        const result = applyTriggerAction(this.stateDir, payload, this.pruneNow());
        if (result.ok) this.turnActions.push(`daemon_triggers.${inner}`);
        // P0-4: clearing metric watches must also clear their process-activity baselines.
        if (
          inner === "clear" &&
          (String(payload.kind ?? "all").trim() === "all" ||
            String(payload.kind ?? "all").trim() === "metric_watches")
        ) {
          this.processBaselines.clear();
        }
        this.maybeSyncFromDisk(true);
        return { ...result, degraded: false };
      }
      case "daemon_memory_pin": {
        const inner = String(payload.action ?? "").trim();
        const result = applyMemoryPinAction(this.stateDir, payload, this.pruneNow());
        if (result.ok) this.turnActions.push(`daemon_memory_pin.${inner}`);
        return { ...result, degraded: false };
      }
      case "resolve_worker_meta": {
        return this.resolveWorkerMeta(payload);
      }
      case "daemon_pulse_status": {
        return this.getStatusSnapshot();
      }
      default:
        throw new Error(`unknown_policy_action:${action}`);
    }
  }

  private resolveWorkerMeta(payload: Record<string, unknown>): Record<string, unknown> {
    const target = optionalString(payload.target) ?? "";
    if (!target) return { found: false, error: "target_required", target: "" };
    const host = this.host?.();
    if (!host || typeof host.listWorkers !== "function") {
      return { found: false, unsupported: true, target };
    }
    let workers: DaemonPulseListedWorker[] = [];
    try {
      workers = host.listWorkers() ?? [];
    } catch {
      workers = [];
    }
    const worker = workers.find((item) => item && item.name === target);
    if (!worker) return { found: false, target };
    return {
      found: true,
      target,
      worker: worker.name,
      profile: worker.profile ?? null,
      backend: worker.backend ?? null,
      parent: worker.parent ?? null,
      status: worker.status ?? null,
      lifecycle: worker.lifecycle ?? null,
      resident: Boolean(worker.resident),
    };
  }

  getStatusSnapshot(): {
    timers: PulseTimer[];
    watches: PulseWatch[];
    metricWatches: MetricWatch[];
    pins: PulsePin[];
    ledger: string[];
    inbox: number;
    daemonInFlight: boolean;
  } {
    if (this.disposed) {
      return {
        timers: [],
        watches: [],
        metricWatches: [],
        pins: [],
        ledger: [],
        inbox: 0,
        daemonInFlight: false,
      };
    }
    this.maybeSyncFromDisk(true);
    const now = this.pruneNow();
    const memory = pruneExpiredPins(readPulseMemoryFile(this.stateDir), now);
    return {
      timers: this.timers.filter((timer) => timer.expiresAt > now && timer.runs < timer.maxRuns),
      watches: this.watches.filter((watch) => watch.expiresAt > now && watch.hits < watch.maxHits),
      metricWatches: this.metricWatches.filter(
        (watch) => watch.expiresAt > now && watch.hits < watch.maxHits && !(watch.once && watch.hits >= 1),
      ),
      pins: memory.pins,
      ledger: memory.ledger.slice(-this.ledgerLimit),
      inbox: this.inbox.length,
      daemonInFlight: this.daemonInFlight,
    };
  }

  // -- M9.6 resident recovery reconciliation ------------------------------

  /**
   * Passive recovery (`resumed` / `corrupt_reinit`): keep pulse-memory, triggers and
   * runtime-state, reconcile trigger targets against the live worker ledger, unregister
   * timers / output watchers / metric watches for discarded or missing workers, and
   * immediately rearm surviving triggers by their remaining time.
   */
  reconcileAfterResidentRecovery(input: {
    mode: "initial" | "resumed" | "corrupt_reinit";
    worker: string;
    downtimeMs?: number;
  }): {
    prunedWorkers: string[];
    rearmedTimers: number;
    rearmedWatches: number;
    rearmedMetricWatches: number;
    activePins: number;
  } {
    if (this.disposed) {
      return { prunedWorkers: [], rearmedTimers: 0, rearmedWatches: 0, rearmedMetricWatches: 0, activePins: 0 };
    }
    const now = this.pruneNow();
    this.maybeSyncFromDisk(true);
    const host = this.host?.();
    const staleWorkers: string[] = [];
    if (host && typeof host.listWorkers === "function") {
      const live = new Set<string>();
      const offline = new Set<string>();
      try {
        for (const entry of host.listWorkers() ?? []) {
          const name = String(entry?.name ?? "").trim();
          if (!name) continue;
          const status = String(entry?.status ?? "").trim().toLowerCase();
          if (status.startsWith("offline") || status.includes("discarded") || status.includes("suspended")) {
            offline.add(name);
          } else {
            live.add(name);
          }
        }
      } catch {
        // Host ledger failure leaves triggers intact.
      }
      const targets = new Set<string>();
      for (const timer of this.timers) if (timer.targetWorker) targets.add(timer.targetWorker);
      for (const watch of this.watches) if (watch.targetWorker) targets.add(watch.targetWorker);
      for (const watch of this.metricWatches) if (watch.targetWorker) targets.add(watch.targetWorker);
      for (const name of targets) {
        if (offline.has(name) || !live.has(name)) staleWorkers.push(name);
      }
    }
    for (const worker of staleWorkers) {
      try {
        this.unregisterWorkerTriggers(worker);
      } catch {
        // One stale worker must not block reconciliation of the rest.
      }
    }
    this.maybeSyncFromDisk(true);
    this.rearmTimers();
    this.syncMetricSampler();
    const memory = readPulseMemoryFile(this.stateDir);
    const pins = pruneExpiredPins(memory, now).pins;
    const line =
      `[${formatLedgerTimestamp(now)}] [Daemon Recovery Reconciliation] mode=${input.mode} ` +
      `worker=${input.worker}${input.downtimeMs !== undefined ? ` downtimeMs=${Math.max(0, Math.floor(input.downtimeMs))}` : ""} ` +
      `pruned=${staleWorkers.join(",") || "-"} ` +
      `rearmed=timers:${this.timers.length},watches:${this.watches.length},metricWatches:${this.metricWatches.length} ` +
      `pins=${pins.length}`;
    appendPulseLedger(this.stateDir, line, now);
    this.metrics?.({ type: "daemon_recovery_reconciliation", mode: input.mode, prunedWorkers: staleWorkers, at: now });
    return {
      prunedWorkers: staleWorkers,
      rearmedTimers: this.timers.length,
      rearmedWatches: this.watches.length,
      rearmedMetricWatches: this.metricWatches.length,
      activePins: pins.length,
    };
  }

  /**
   * Active `manual_reset`: clear dynamic Pins / Triggers (all timers, watchers, metric
   * samplers) and coalescing inbox, keep pulse-memory ledger + three-layer meta-memory
   * and policy overrides untouched, and append a `[MANUAL_RESET]` boundary record.
   */
  clearDynamicStateForManualReset(input: { worker: string; mode: "manual_reset" }): {
    clearedTimers: number;
    clearedWatches: number;
    clearedMetricWatches: number;
    clearedInbox: number;
  } {
    if (this.disposed) {
      return { clearedTimers: 0, clearedWatches: 0, clearedMetricWatches: 0, clearedInbox: 0 };
    }
    const now = this.now();
    let clearedTimers = 0;
    let clearedWatches = 0;
    let clearedMetricWatches = 0;
    const clearedInbox = this.inbox.length;
    this.userTimerBag.clearAll();
    this.cancelMetricSampler();
    this.debounceBag.clearAll();
    this.deadlockSinceLogicalMs = undefined;
    this.lastDeadlockAlertLogicalMs = undefined;
    this.wakeupEpoch += 1;
    this.daemonInFlight = false;
    this.rotationPending = false;
    this.rotationPromise = null;
    this.inbox = [];
    this.overflowCount = 0;
    this.timers = [];
    this.watches = [];
    this.metricWatches = [];
    this.processBaselines.clear();
    this.toolDwellStates.clear();
    this.agyCliFailures.clear();
    this.agyCliEscalated.clear();
    withTriggersLock(this.stateDir, () => {
      const file = readTriggersFile(this.stateDir);
      clearedTimers = file.timers.length;
      clearedWatches = file.watches.length;
      clearedMetricWatches = (file.metricWatches ?? []).length;
      writeTriggersFile(this.stateDir, { version: 1, updatedAt: now, timers: [], watches: [], metricWatches: [] });
    });
    this.lastTriggersSignature = this.triggersSignature();
    withPulseMemoryLock(this.stateDir, () => {
      const memory = readPulseMemoryFile(this.stateDir);
      const line =
        `[${formatLedgerTimestamp(now)}] [MANUAL_RESET] worker=${input.worker} ` +
        `mode=${input.mode} cleared=pins:${memory.pins.length},timers:${clearedTimers},` +
        `watches:${clearedWatches},metricWatches:${clearedMetricWatches},inbox:${clearedInbox}`;
      writePulseMemoryFile(this.stateDir, {
        version: 1,
        updatedAt: now,
        pins: [],
        ledger: [...memory.ledger, line].slice(-this.ledgerLimit),
      });
    });
    this.metrics?.({ type: "daemon_manual_reset", worker: input.worker, clearedTimers, clearedWatches, clearedMetricWatches, clearedInbox, at: now });
    return { clearedTimers, clearedWatches, clearedMetricWatches, clearedInbox };
  }

  /** Snapshot live non-resident business workers + pending inbox for recovery readiness. */
  snapshotRecoveryWork(): {
    activeWorkers: string[];
    errorWorkers: string[];
    inboxCount: number;
    pins: number;
    timers: number;
    watches: number;
    metricWatches: number;
  } {
    const host = this.host?.();
    const activeWorkers: string[] = [];
    const errorWorkers: string[] = [];
    if (host && typeof host.listWorkers === "function") {
      try {
        for (const entry of host.listWorkers() ?? []) {
          const name = String(entry?.name ?? "").trim();
          if (!name || name === this.daemonName || String(entry?.profile ?? "").trim().toLowerCase() === "daemon") continue;
          const status = String(entry?.status ?? "").trim().toLowerCase();
          if (status === "error") errorWorkers.push(name);
          else if (!status.startsWith("offline") && !status.includes("discarded")) activeWorkers.push(name);
        }
      } catch {
        // Host ledger failure never blocks recovery pulse decision.
      }
    }
    const memory = readPulseMemoryFile(this.stateDir);
    return {
      activeWorkers,
      errorWorkers,
      inboxCount: this.inbox.length,
      pins: pruneExpiredPins(memory, this.now()).pins.length,
      timers: this.timers.length,
      watches: this.watches.length,
      metricWatches: this.metricWatches.length,
    };
  }

  /**
   * Deliver exactly one `[Daemon Recovery Reconciliation]` pulse when there is real work;
   * idle recovery stays silent (0 LLM tokens). When the daemon is busy the pulse is
   * coalesced into the inbox for delivery at the turn boundary.
   */
  deliverRecoveryReconciliationPulse(input: {
    mode: string;
    worker: string;
    activeWorkers: string[];
    errorWorkers: string[];
    inboxCount: number;
    rearmed: string;
    pins: number;
  }): boolean {
    // M9.8 STW P2-4: never deliver a reconciliation pulse while paused even when called directly.
    if (this.isStwPaused()) return false;
    if (this.disposed) return false;
    // Idle 0-token readiness: no active/error business workers and no inbox backlog -> stay silent.
    if (
      input.activeWorkers.length === 0 &&
      input.errorWorkers.length === 0 &&
      input.inboxCount === 0
    ) {
      return false;
    }
    const now = this.now();
    const message =
      `[Daemon Recovery Reconciliation] mode=${input.mode} worker=${input.worker} ` +
      `active=[${input.activeWorkers.join(",") || "-"}] ` +
      `error=[${input.errorWorkers.join(",") || "-"}] ` +
      `rearmed=${input.rearmed} pins=${input.pins} inbox=${input.inboxCount}；` +
      `请核对活跃与 error 节点并按需恢复业务对账。`;
    appendPulseLedger(
      this.stateDir,
      `[${formatLedgerTimestamp(now)}] ${message}`,
      now,
    );
    if (this.isDaemonBusy()) {
      this.enqueue({
        kind: "patrol",
        id: "daemon_recovery_reconciliation",
        hitCount: 1,
        firstAt: now,
        lastAt: now,
        summary: message,
        prompt: message,
      });
      return true;
    }
    if (!this.deliver) return false;
    const epoch = ++this.wakeupEpoch;
    this.daemonInFlight = true;
    const reset = (): void => {
      if (this.disposed) return;
      if (this.wakeupEpoch === epoch) this.daemonInFlight = false;
    };
    try {
      const result = this.deliver(message, this.daemonName);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void Promise.resolve(result).then(
          (resolved) => {
            if (resolved === false) reset();
          },
          () => reset(),
        );
      } else if (result === false) {
        reset();
      }
    } catch {
      reset();
    }
    this.metrics?.({ type: "daemon_recovery_reconciliation_pulse", mode: input.mode, at: now });
    return true;
  }

  // -- teardown -----------------------------------------------------------

  /** Clear every user timer, the debounce timer, the metric sampler and all in-memory queue state. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.userTimerBag.clearAll();
    this.cancelMetricSampler();
    this.deadlockBag.clearAll();
    this.debounceBag.clearAll();
    this.deadlockSinceLogicalMs = undefined;
    this.lastDeadlockAlertLogicalMs = undefined;
    this.deadlockCheckInFlight = false;
    this.wakeupEpoch += 1;
    this.daemonInFlight = false;
    this.rotationPending = false;
    this.rotationPromise = null;
    this.inbox = [];
    this.overflowCount = 0;
    this.timers = [];
    this.watches = [];
    this.metricWatches = [];
    this.processBaselines.clear();
    this.toolDwellStates.clear();
    this.directInspectAnchors.clear();
    this.directInspectLastRemindLogicalMs.clear();
    this.lastWakeupSources = [];
    this.turnActions = [];
  }

  isDisposed(): boolean {
    return this.disposed;
  }
}

// ---------------------------------------------------------------------------
// 2A reverse-default traceless context projection (pure)
// ---------------------------------------------------------------------------

export interface AgentMessageLike {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  timestamp?: number;
  [key: string]: unknown;
}

export function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object") {
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
    }
  }
  return parts.join("\n");
}

function isTopologySnapshotMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  if ((message as { role?: string }).role !== "user") return false;
  // P2-9: strict prefix match (leading whitespace tolerated) so unrelated user messages
  // that merely mention the marker are never mistaken for a topology snapshot.
  return extractMessageText(message).trimStart().startsWith("[Subtree Topology Status]");
}

function isPulseBlockMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  if ((message as { role?: string }).role !== "user") return false;
  return extractMessageText(message).trimStart().startsWith("[Daemon Working Set]");
}

export function formatDaemonWorkingSetBlock(snapshot: DaemonPulseSnapshot): string {
  const lines: string[] = [
    `[Daemon Working Set] generatedAt=${formatLedgerTimestamp(snapshot.generatedAt ?? Date.now())}`,
  ];
  if (snapshot.timers.length === 0) {
    lines.push("Timers: none");
  } else {
    lines.push(`Timers (${snapshot.timers.length}):`);
    for (const timer of snapshot.timers) {
      const schedule =
        timer.kind === "one_shot"
          ? `one_shot next=${formatLedgerTimestamp(timer.nextRunAt)}`
          : `periodic every=${timer.intervalSec ?? 0}s runs=${timer.runs}/${timer.maxRuns}`;
      lines.push(
        `- [${timer.id}] ${schedule}${timer.label ? ` label=${timer.label}` : ""} prompt="${clipText(timer.prompt, 200)}"` +
          `${timer.targetWorker ? ` target=${timer.targetWorker}` : ""}`,
      );
    }
  }
  if (snapshot.watches.length === 0) {
    lines.push("Watchers: none");
  } else {
    lines.push(`Watchers (${snapshot.watches.length}):`);
    for (const watch of snapshot.watches) {
      const cond: string[] = [];
      if (watch.keywords && watch.keywords.length > 0) {
        cond.push(`keywords(${watch.matchMode})=${watch.keywords.join("|")}`);
      }
      if (watch.regex) cond.push(`regex=/${watch.regex}/`);
      if (watch.excludeKeywords && watch.excludeKeywords.length > 0) {
        cond.push(`exclude=${watch.excludeKeywords.join("|")}`);
      }
      lines.push(
        `- [${watch.id}] target=${watch.targetWorker}${watch.targetProfile ? ` profile=${watch.targetProfile}` : ""} ` +
          `sources=${watch.sources.join(",")} ${cond.join(" ")} hits=${watch.hits}/${watch.maxHits} ` +
          `cooldown=${watch.cooldownSec}s${watch.once ? " once" : ""}${watch.label ? ` label=${watch.label}` : ""}`,
      );
    }
  }
  if (snapshot.pins.length === 0) {
    lines.push("Pins: none");
  } else {
    lines.push(`Pins (${snapshot.pins.length}):`);
    for (const pin of snapshot.pins) {
      lines.push(
        `- [${pin.id}]${pin.label ? ` (${pin.label})` : ""} ttlUntil=${formatLedgerTimestamp(pin.expiresAt)}: ${pin.content}`,
      );
    }
  }
  const metricWatches = snapshot.metricWatches ?? [];
  if (metricWatches.length === 0) {
    lines.push("MetricWatches: none");
  } else {
    lines.push(`MetricWatches (${metricWatches.length}):`);
    for (const watch of metricWatches) {
      const filters: string[] = [];
      if (watch.targetProfile) filters.push(`profile=${watch.targetProfile}`);
      if (watch.targetStatus && watch.targetStatus.length > 0) {
        filters.push(`status=${watch.targetStatus.join("|")}`);
      }
      if (watch.toolName) filters.push(`tool=${watch.toolName}`);
      const actions = watch.autoActions.map((action) => action.type).join(",") || "none";
      lines.push(
        `- [${watch.id}] ${watch.metric} ${watch.op} ${formatMetricValue(watch.threshold)} target=${watch.targetWorker}` +
          `${filters.length > 0 ? ` ${filters.join(" ")}` : ""} hits=${watch.hits}/${watch.maxHits} ` +
          `cooldown=${watch.cooldownSec}s${watch.once ? " once" : ""}` +
          `${watch.requireZeroProcessActivity ? " zeroProc=true" : ""} wake=${watch.wakeDaemon} ` +
          `actions=${actions}${watch.label ? ` label=${watch.label}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatDaemonPulseLedgerBlock(ledger: readonly string[]): string {
  const lines: string[] = ["[Daemon Recent Pulse Ledger]"];
  const recent = ledger.slice(-DAEMON_PULSE_LEDGER_LIMIT);
  if (recent.length === 0) {
    lines.push("none");
  } else {
    for (const line of recent) lines.push(`- ${line}`);
  }
  return lines.join("\n");
}

/**
 * Compute the current pulse start index: the last non-topology / non-synthetic user message,
 * then walk back while a kept `toolResult` references a dropped `toolCall` (pair integrity).
 */
function findPulseStartIndex(messages: readonly AgentMessageLike[]): number {
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== "user") continue;
    if (isTopologySnapshotMessage(message) || isPulseBlockMessage(message)) continue;
    start = i;
    break;
  }
  if (start < 0) return -1;
  let changed = true;
  while (changed && start > 0) {
    changed = false;
    const keptToolResultIds = new Set<string>();
    for (let i = start; i < messages.length; i += 1) {
      const message = messages[i];
      if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
        keptToolResultIds.add(message.toolCallId);
      }
    }
    if (keptToolResultIds.size === 0) break;
    for (let i = start - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      const hasMatchedCall = message.content.some((block) => {
        if (!block || typeof block !== "object") return false;
        const record = block as Record<string, unknown>;
        return (
          record.type === "toolCall" &&
          typeof record.id === "string" &&
          keptToolResultIds.has(record.id)
        );
      });
      if (hasMatchedCall) {
        start = i;
        changed = true;
        break;
      }
    }
  }
  return start;
}

/**
 * Reverse-default traceless projection:
 * - keeps the trailing `[Subtree Topology Status]` / pendingMemos user messages;
 * - finds the last non-topology `user` message (current pulse start) and keeps everything from
 *   there on (so `assistant(toolCall)` / `toolResult` pairs are never torn);
 * - evaporates every settled message before it and prepends a single compact `user` block
 *   carrying `[Daemon Working Set]` + `[Daemon Recent Pulse Ledger]`.
 */
export function projectDaemonPulseContext<T extends AgentMessageLike>(
  messages: readonly T[],
  snapshot: DaemonPulseSnapshot,
  now = Date.now(),
): T[] {
  if (!Array.isArray(messages) || messages.length === 0) return [...(messages ?? [])];
  const block = {
    role: "user",
    content: `${formatDaemonWorkingSetBlock(snapshot)}\n\n${formatDaemonPulseLedgerBlock(snapshot.ledger)}`,
    timestamp: now,
  } as unknown as T;
  const start = findPulseStartIndex(messages);
  if (start < 0) {
    return [block, ...messages];
  }
  return [block, ...messages.slice(start)];
}
