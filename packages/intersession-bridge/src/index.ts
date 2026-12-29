import { EventEmitter } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  getPackageDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isViewportTUI, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import {
  terminalFocusTracker,
  TerminalInputObserver,
} from "./terminal-input-observer.ts";
import { asHostModelApi, readHostThinkingLevel } from "./host-compat.ts";
import {
  isDangerousCleanupRoot,
  listDirectChildDirs,
  safeRmSync,
  warnUnsafeCleanup,
} from "./cleanup-guards.ts";
import { ErrorRulesEditorOverlay } from "./error-rules-editor.ts";
import {
  DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN,
  VALID_RULE_ACTIONS,
  validateErrorHandlingConfig,
  type ErrorRule,
  type ErrorRuleAction,
} from "./error-rules.ts";
import {
  createStatelessDegenerationJudge,
  type DegenerationModelRegistryLike,
} from "./degeneration-judge.ts";
import {
  createDelegationAutocompleteWrapper,
  type DelegationCompletionContext,
  getDelegationArgumentCompletions,
  KNOWN_DELEGATION_SUBCOMMANDS,
} from "./autocomplete.ts";
import {
  DEFAULT_STW_RESUME_STAGGER_MS,
  formatPauseBanner,
  parseStaggerSeconds,
  registerStwProviderHooks,
  safeWaiterActor,
  setActivePauseClock,
  STW_PAUSE_FILE_NAME,
  StwPauseController,
  type PauseStateSnapshot,
} from "./stw-pause.ts";
import {
  registerWorkerForceStopHook,
  setActiveStopController,
  STW_STOP_FILE_NAME,
  StwStopController,
} from "./stw-stop.ts";
import { DelegationIpcServer } from "./ipc-server.ts";
import { registerIpcTools } from "./ipc-tools.ts";
import { DEFAULT_THINKING_LEVEL, formatCooldownStatusLines, ModelPriorityManager, PassThroughModelStrategy, THINKING_LEVEL_ORDER } from "./model-priority.ts";
import {
  buildVisibleTreeRows,
  formatStopBanner,
} from "./tui-panel.ts";
import {
  ModelMixerOverlay,
  pickDefaultMixerSession,
  type MixerModelOption,
  type MixerSession,
  type ModelMixerApplyRequest,
  type ModelMixerData,
} from "./model-mixer-overlay.ts";
import {
  SchedulePolicyOverlay,
  deriveHandbookPath,
  readSchedulingPolicyFromDisk,
  selectSchedulePolicyWorkers,
  writeSchedulingPolicyToDisk,
  type SchedulePolicyData,
  type SchedulePolicyTarget,
} from "./schedule-policy-overlay.ts";
import { getMessages } from "./i18n/index.ts";
import {
  BRIDGE_SPI_SYMBOL,
  disposeModePolicy,
  EMPTY_ONLINE_WORKERS_ACTIVITY,
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type AutoFallbackSuppressionDecision,
  type BackendPolicySpec,
  type BridgeEvent,
  type BridgeEventType,
  type BridgeHost,
  type BridgeSpiRegistry,
  type DefaultModelSelection,
  type DelegationModePolicy,
  type ErrorRoutingContext,
  type ErrorRoutingDecision,
  type ErrorRoutingEscalation,
  type InPlaceErrorRetryDecision,
  type ModePolicy,
  type ModelCatalogEntry,
  type ModelPriorityContext,
  type ModelSelectabilityContext,
  type ModelStrategyProvider,
  type ProfilePolicySpec,
  type ResolvedSystemPrompt,
  type SystemPromptResolveContext,
  type TaskArchiveMetadata,
  type SubwaveArchiveCandidate,
  type ManagedNodeSnapshot,
  type SelfPhysicalPruneEligibility,
  type BridgeActivityCapabilities,
  type TopologyPolicySpec,
  type TurnSettlementContext,
  type TurnSettlementDecision,
  type TurnSettlementHoldDecision,
  type UiNoticePayload,
  type HostWorkerSummary,
  type WorkerHealthSnapshot,
  type WorkerProcessActivitySnapshot,
  type WorkerSessionRotationOptions,
  type WorkerSessionRotationResult,
} from "./spi.ts";
import type {
  WorkerHistoryQuery,
  WorkerHistoryResult,
} from "./types.ts";
import {
  DEFAULT_DISCARD_GC_GRACE_MS,
  defaultIsPidAlive,
  deleteRootLiveTelemetrySidecars,
  ensureProcRuntime,
  isSessionGroupDirEmptyForCleanup,
  isShippedPackageSessionsPath,
  procDirForPid,
  readSessionProfile,
  refreshPolicySnapshot,
  registerProcExitHook,
  releaseSessionProfileHostPid,
  resolvePersistentSessionsRoot,
  runStartupOrphanSweep,
  writeSessionProfile,
} from "./runtime-profile.ts";
import {
  collectOtherBranchSessionFiles,
  deleteSessionGroup,
  deleteWorkerSessionFile,
  gcOrphanSessions,
  gcOrphanSessionFiles,
  isSameSessionFilePath,
  isWorkerSessionFileInGroup,
  normalizeSessionPathKey,
  sessionGroupDir,
} from "./session-storage.ts";
import {
  getSessionLeaseRegistry,
  type SessionLeaseSnapshot,
} from "./session-lease.ts";
import { DelegationStateStore } from "./state.ts";
import { registerDelegationTools } from "./tools.ts";
import {
  classifyResumeEligibility,
  findProfilePolicy,
  formatProxyControlSnapshot,
  resolveRootActor,
  type ProxyControlSnapshotInput,
} from "./topology.ts";
import { parseWorkerToolsEnv, registerWorkerTools } from "./worker-tools.ts";
import {
  createDelegationLiveWidget,
  DEFAULT_MAX_VISIBLE_TREE_ROWS,
  DelegationCustomEditor,
  formatDelegationFooterStatus,
  formatPendingPseudoCompactAboveEditor,
  formatStatusTimestamp,
  matchesHoldQueueKey,
  createSessionFullscreenComponent,
  type DelegationLiveWidgetHandle,
  renderSessionIdentityLine,
  suspendInactiveHostRender,
  type SuspendedHostRender,
} from "./tui-panel.ts";
import type {
  DelegationGcResult,
  IpcAction,
  TaskAbortedNotice,
  TaskRecord,
  TurnSettledNotice,
  WorkerAskNotice,
  WorkerBinding,
  WorkerGcOptions,
  WorkerThinkingLevel,
} from "./types.ts";
import {
  buildResumeBindOptions,
  normalizeHistoryRole,
  TERMINAL_STATUSES,
  VALID_THINKING_LEVELS,
  WorkerManager,
  type ManagerOptions,
  type WorkerErrorNotice,
} from "./worker-manager.ts";

export { formatProxyControlSnapshot, type ProxyControlSnapshotInput };
export { isSameSessionFilePath };
export { ModelPriorityManager, PassThroughModelStrategy };
export {
  ModelMixerOverlay,
  MIXER_THINKING_CYCLE,
  allowedMixerThinkingLevels,
  computeMixerInUseCounts,
  cycleMixerThinking,
  filterMixerModels,
  getMixerCooldownRemainingMs,
  getMixerPriorityRank,
  isAgyModelId,
  isOnlineMixerSession,
  pickDefaultMixerSession,
  renderModelMixerLines,
  type MixerModelOption,
  type MixerSession,
  type MixerStatus,
  type ModelMixerApplyRequest,
  type ModelMixerApplyResult,
  type ModelMixerData,
  type ModelMixerOverlayOptions,
  type ModelMixerRenderState,
} from "./model-mixer-overlay.ts";
export {
  BRIDGE_SPI_SYMBOL,
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type AutoFallbackSuppressionDecision,
  type BackendPolicySpec,
  type BridgeEvent,
  type BridgeEventType,
  type BridgeHost,
  type BridgeSpiRegistry,
  type DefaultModelSelection,
  type DelegationModePolicy,
  type ErrorRoutingContext,
  type ErrorRoutingDecision,
  type ErrorRoutingEscalation,
  type InPlaceErrorRetryDecision,
  type ModePolicy,
  type ModelCatalogEntry,
  type ModelPriorityContext,
  type ModelSelectabilityContext,
  type ModelStrategyProvider,
  type ProfilePolicySpec,
  type ResolvedSystemPrompt,
  type SystemPromptResolveContext,
  type TaskArchiveMetadata,
  type SubwaveArchiveCandidate,
  type ManagedNodeSnapshot,
  type SelfPhysicalPruneEligibility,
  type BridgeActivityCapabilities,
  type TopologyPolicySpec,
  type TurnSettlementContext,
  type TurnSettlementDecision,
  type TurnSettlementHoldDecision,
  type UiNoticePayload,
  type PauseStateSnapshot,
  DEFAULT_STW_RESUME_STAGGER_MS,
  StwPauseController,
};

export {
  DEFAULT_DISCARD_GC_GRACE_MS,
  deleteRootLiveTelemetrySidecars,
  isShippedPackageSessionsPath,
  resolvePersistentSessionsRoot,
  runStartupOrphanSweep,
};

export const DEFAULT_DELEGATION_STREAM_TIMEOUT_MS = 1_800_000;
const DELEGATION_DISPATCHER_SYMBOL = Symbol.for("pi.delegation.undiciDispatcherConfigured.v1");
const UNDICI_GLOBAL_DISPATCHER_V1 = Symbol.for("undici.globalDispatcher.1");
const UNDICI_GLOBAL_DISPATCHER_V2 = Symbol.for("undici.globalDispatcher.2");

interface DelegationDispatcherRecord {
  timeoutMs: number;
  dispatcher: unknown;
  source: string;
}

export function parseDelegationStreamTimeoutMs(raw?: string | number): number {
  if (typeof raw === "number") {
    if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
    return DEFAULT_DELEGATION_STREAM_TIMEOUT_MS;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return DEFAULT_DELEGATION_STREAM_TIMEOUT_MS;
    if (trimmed === "disabled") return 0;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return DEFAULT_DELEGATION_STREAM_TIMEOUT_MS;
}

function attachNoopErrorListener(dispatcher: unknown): void {
  if (dispatcher instanceof EventEmitter) {
    EventEmitter.prototype.on.call(dispatcher, "error", () => {});
  }
}

/**
 * Idempotently raise global undici headersTimeout/bodyTimeout (default 30m / 1_800_000ms)
 * for both Proxy and pi-rpc Worker processes so long-thinking streams are not severed.
 * Uses local node_modules/undici when available and gracefully falls back to global symbols
 * with zero network dependency.
 */
export function ensureDelegationHttpDispatcher(options?: {
  timeoutMs?: number;
  force?: boolean;
}): { configured: boolean; timeoutMs: number; source: string } {
  const timeoutMs = parseDelegationStreamTimeoutMs(
    options?.timeoutMs !== undefined
      ? options.timeoutMs
      : process.env.PI_DELEGATION_STREAM_TIMEOUT_MS,
  );
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[DELEGATION_DISPATCHER_SYMBOL] as DelegationDispatcherRecord | undefined;

  const req = createRequire(import.meta.url);
  let undiciMod: Record<string, any> | undefined;
  try {
    undiciMod = req("undici") as Record<string, any>;
  } catch {
    undiciMod = undefined;
  }

  const currentGlobal =
    typeof undiciMod?.getGlobalDispatcher === "function"
      ? undiciMod.getGlobalDispatcher()
      : g[UNDICI_GLOBAL_DISPATCHER_V2] ?? g[UNDICI_GLOBAL_DISPATCHER_V1];

  if (
    !options?.force &&
    existing &&
    existing.timeoutMs === timeoutMs &&
    currentGlobal === existing.dispatcher
  ) {
    return { configured: false, timeoutMs, source: "cached" };
  }

  if (undiciMod && typeof undiciMod.setGlobalDispatcher === "function") {
    const EnvHttpProxyAgentCtor = undiciMod.EnvHttpProxyAgent;
    const AgentCtor = undiciMod.Agent;
    let dispatcher: unknown;
    if (typeof EnvHttpProxyAgentCtor === "function") {
      dispatcher = new EnvHttpProxyAgentCtor({
        allowH2: false,
        proxyTunnel: true,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        connect: { autoSelectFamilyAttemptTimeout: 2_000 },
      });
    } else if (typeof AgentCtor === "function") {
      dispatcher = new AgentCtor({
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
      });
    }
    if (dispatcher) {
      attachNoopErrorListener(dispatcher);
      undiciMod.setGlobalDispatcher(dispatcher);
      if (typeof undiciMod.install === "function") {
        try {
          undiciMod.install();
        } catch {
          // Best-effort global fetch alignment.
        }
      }
      g[DELEGATION_DISPATCHER_SYMBOL] = {
        timeoutMs,
        dispatcher,
        source: "undici",
      } satisfies DelegationDispatcherRecord;
      return { configured: true, timeoutMs, source: "undici" };
    }
  }

  const fallbackGlobal = g[UNDICI_GLOBAL_DISPATCHER_V2] ?? g[UNDICI_GLOBAL_DISPATCHER_V1];
  const Ctor = (fallbackGlobal as { constructor?: new (opts: Record<string, unknown>) => unknown } | undefined)?.constructor;
  if (typeof Ctor === "function" && Ctor.name && Ctor.name !== "Object" && Ctor.name !== "Dispatcher1Wrapper") {
    try {
      const dispatcher = new Ctor({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
      attachNoopErrorListener(dispatcher);
      if (g[UNDICI_GLOBAL_DISPATCHER_V2] !== undefined) g[UNDICI_GLOBAL_DISPATCHER_V2] = dispatcher;
      else g[UNDICI_GLOBAL_DISPATCHER_V1] = dispatcher;
      g[DELEGATION_DISPATCHER_SYMBOL] = {
        timeoutMs,
        dispatcher,
        source: "global-symbol",
      } satisfies DelegationDispatcherRecord;
      return { configured: true, timeoutMs, source: "global-symbol" };
    } catch {
      // Fall through cleanly.
    }
  }

  return { configured: false, timeoutMs, source: "unavailable" };
}

export const PROXY_TOOLS = [
  "delegation_control",
  "worker_bind",
  "worker_unbind",
  "worker_model",
  "delegate_task",
  "task_status",
  "task_steer",
  "advisory_steer",
  "context_guidance",
  "task_abort",
  "worker_answer",
  "worker_history",
  "compact_prepare",
  "compact_commit",
];
const READ_ONLY_SUBCOMMANDS = new Set(["status", "expand", "history", "help", "--help", "-h"]);
const PAUSE_SUBCOMMANDS = new Set(["freeze", "unfreeze", "pause", "resume", "stop"]);
const STREAMING_SAFE_SUBCOMMANDS = new Set(["model", "schedule-policy", "answer", "direct-steer", "errors", "help", "--help", "-h"]);
const MUTATING_DELEGATION_SUBCOMMANDS = new Set([
  "on",
  "off",
  "renew",
  "resume",
  "bind",
  "unbind",
  "discard",
  "delete",
  "gc",
  "answer",
  "direct-steer",
]);

function isHelpFlag(token?: string): boolean {
  const lower = token?.trim().toLowerCase();
  return lower === "help" || lower === "--help" || lower === "-h";
}

function formatDelegationHelp(
  cmd: string,
  residentNames: string[],
  subcommand?: string,
): string {
  const m = getMessages();
  const labels = m.help.labels;
  const sub = subcommand?.trim().toLowerCase();
  const replaceCmd = (value: string): string => value.replaceAll("{cmd}", cmd);
  const subHelp: Record<string, { desc: string; syntax: string; examples: string; notes: string }> =
    {};
  for (const [key, info] of Object.entries(m.help.subcommands)) {
    subHelp[key] = {
      desc: replaceCmd(info.desc),
      syntax: replaceCmd(info.syntax),
      examples: replaceCmd(info.examples),
      notes: replaceCmd(info.notes),
    };
  }
  for (const rName of residentNames) {
    const info = m.help.residentSubcommand(rName, cmd);
    subHelp[rName.toLowerCase()] = info;
  }
  if (sub && subHelp[sub]) {
    const info = subHelp[sub]!;
    return [
      m.help.subcommandTitle(cmd, sub),
      `${labels.intro}${info.desc}`,
      `${labels.syntax}${info.syntax}`,
      `${labels.examples}${info.examples}`,
      `${labels.notes}${info.notes}`,
    ].join("\n");
  }
  return [
    m.help.delegationTitle(cmd),
    `${labels.intro}${m.help.delegationIntro}`,
    labels.syntaxAndSubcommands,
    ...m.help.delegationSyntaxLines(cmd).slice(0, -1),
    ...residentNames.map((name) => `  /${cmd} ${name} restart|reset|status [worker]`),
    ...m.help.delegationSyntaxLines(cmd).slice(-1),
    labels.shortcuts + m.help.delegationShortcuts,
    m.help.delegationExamples(cmd),
    m.help.delegationNotes,
  ].join("\n");
}

function formatFreezeHelp(): string {
  return getMessages().help.freeze.join("\n");
}

function formatUnfreezeHelp(): string {
  return getMessages().help.unfreeze.join("\n");
}

function formatStopHelp(): string {
  return getMessages().help.stop.join("\n");
}

function formatHoldHelp(): string {
  return getMessages().help.hold.join("\n");
}
const HOLD_QUEUE_ENTRY_TYPE = "hold-prepend-queue";
const HOLD_QUEUE_WIDGET_ID = "delegation-hold-queue";
const EMPTY_WAITER_ACTOR_SET: ReadonlySet<string> = new Set<string>();
const DEFAULT_CLI_PATH = join(getPackageDir(), "dist", "cli.js");

function isDiscardedLifecycle(lifecycle?: string): boolean {
  return lifecycle === "discarded" || lifecycle === "retired";
}

function sanitizeInlinePreview(raw?: string, maxLen = 96): string {
  if (typeof raw !== "string") return "";
  const clean = raw
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

const FALLBACK_PROXY_INSTRUCTIONS = [
  "[DELEGATION MODE ACTIVE]",
  "You are the frontstage lead. Do not read, write, or execute business work directly.",
  "Use delegate_task with complete background context; accept settled turns after reviewing natural output plus objective tool telemetry.",
].join("\n");

type DelegationAction =
  | { kind: "handled"; message?: string; level?: "info" | "warning" | "error" }
  | { kind: "transform"; text: string };

function role(): "proxy" | "worker" {
  return process.env.PI_DELEGATION_ROLE === "worker" ? "worker" : "proxy";
}

function parseArgs(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function parseKeyValueArgs(args: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const token of args) {
    const index = token.indexOf("=");
    if (index <= 0) continue;
    const key = token.slice(0, index);
    const raw = token.slice(index + 1);
    result[key] = raw.replace(/^["']|["']$/g, "");
  }
  return result;
}

function formatDelegationGcResult(result: DelegationGcResult): string {
  const prefix = result.dryRun ? "Dry run: " : "";
  const summary = `${prefix}GC: workers=${result.workers.length} | tasks=${result.tasks.length} | files=${result.files.length} | orphanGroups=${result.groups.removed.length}`;
  const grace = result.graceProtected?.length
    ? ` | graceProtected=${result.graceProtected.length}`
    : "";
  const lines = [`${summary}${grace}`];
  if (result.graceProtected?.length) {
    lines.push(
      `Grace-protected: ${result.graceProtected
        .map((entry) => `${entry.name} (~${entry.remainingMinutes}m)`)
        .join("; ")}`,
    );
  }
  if (result.skipped.length) lines.push(`Skipped: ${result.skipped.join("; ")}`);
  return lines.join("\n");
}

/** Parse `/delegation gc` positional modifiers, legacy `--*` flags, and worker targets. */
export function parseDelegationGcArgs(args: string[]): WorkerGcOptions {
  let hasDiscarded = false;
  let hasAll = false;
  let keepFiles = false;
  let keepTasks = false;
  let ignoreBranches = false;
  let dryRun = false;
  let force = false;
  const workers: string[] = [];

  for (const token of args) {
    const lower = token.toLowerCase();
    switch (lower) {
      case "discarded":
      case "--discarded-only":
      case "--retired-only":
        hasDiscarded = true;
        break;
      case "all":
      case "--all":
        hasAll = true;
        break;
      case "ignore-branches":
      case "--ignore-branches":
        ignoreBranches = true;
        break;
      case "keep-files":
      case "--keep-files":
        keepFiles = true;
        break;
      case "keep-tasks":
      case "--keep-tasks":
        keepTasks = true;
        break;
      case "preview":
      case "--preview":
      case "--dry-run":
        dryRun = true;
        break;
      case "force":
      case "--force":
        force = true;
        break;
      default:
        if (token.startsWith("--")) {
          throw new Error(`Unknown GC flag: ${token}`);
        }
        workers.push(token);
        break;
    }
  }

  if (hasDiscarded && hasAll) {
    throw new Error('Conflicting GC scope modifiers: cannot combine "discarded" and "all".');
  }

  return {
    ...(workers.length ? { workers } : {}),
    ...(hasAll ? { scope: "all" as const, includeSuspended: true } : {}),
    ...(hasDiscarded ? { scope: "discarded" as const, discardedOnly: true } : {}),
    keepFiles,
    keepTasks,
    ignoreBranches,
    dryRun,
    ...(force ? { force: true } : {}),
  };
}

/** Testable GC orchestration shared by /delegation gc and delegation_control. */
export async function runDelegationGc(
  ctx: ExtensionContext | undefined,
  manager: WorkerManager,
  root: string | undefined,
  options: WorkerGcOptions = {},
): Promise<DelegationGcResult> {
  const wantsDiscardedOnly =
    options.scope === "discarded" || options.discardedOnly === true || options.retiredOnly === true;
  if (root !== undefined && isDangerousCleanupRoot(root)) {
    warnUnsafeCleanup("runDelegationGc", root);
    return {
      workers: [],
      tasks: [],
      files: [],
      skipped: [],
      groups: { removed: [], kept: listDirectChildDirs(root) },
      dryRun: options.dryRun === true,
      graceProtected: [],
    };
  }
  if (!manager.isSessionWritable()) {
    return {
      workers: [],
      tasks: [],
      files: [],
      skipped: [],
      groups: { removed: [], kept: [] },
      dryRun: options.dryRun === true,
      graceProtected: [],
    };
  }
  const legacySessionsDirs = manager.getLegacySessionsDirs();
  const wantsAll = options.scope === "all" || options.includeSuspended === true;
  if (wantsDiscardedOnly && wantsAll) {
    throw new Error('Conflicting GC scope modifiers: cannot combine "discarded" and "all".');
  }
  const includeSuspended = wantsAll && !wantsDiscardedOnly;

  const graceMs = options.graceMs ?? manager.getDiscardGraceMs() ?? DEFAULT_DISCARD_GC_GRACE_MS;
  const now = options.now ?? Date.now();
  const graceProtected: Array<{ name: string; remainingMinutes: number }> = [];
  const graceProtectedFiles = new Set<string>();
  const addProtectedArchives = (
    target: Set<string>,
    sessionFile: string | undefined,
    archives: readonly string[] | undefined,
  ): void => {
    for (const file of archives ?? []) {
      if (typeof file === "string" && file.trim()) {
        target.add(normalizeSessionPathKey(file.trim()));
      }
    }
    if (!sessionFile) return;
    const stem = basename(sessionFile, ".jsonl");
    const dir = dirname(sessionFile);
    try {
      for (const name of readdirSync(dir)) {
        if (name.startsWith(`${stem}-archive-`) && name.endsWith(".jsonl")) {
          target.add(normalizeSessionPathKey(join(dir, name)));
        }
      }
    } catch {
      // Ignore directories that vanished during GC.
    }
  };
  // Ledger entries whose binding was already stripped and whose grace window has
  // expired (or that were force-collected) still need physical GC + ledger forget.
  const expiredOrForcedLedgerEntries: Array<{ name: string; sessionFile?: string }> = [];
  // Read grace-protected entries even when the worker has been stripped from
  // store.workers; their session files must still be protected from the orphan sweep.
  const ledger = manager.getDiscardLedger();
  if (!options.force) {
    for (const entry of Object.values(ledger)) {
      const age = now - entry.discardedAt;
      // Negative age = discardedAt slightly ahead of `now` (minor clock skew):
      // treat as fully grace-protected, not immediately collectible.
      if (age >= graceMs) continue;
      if (entry.sessionFile) graceProtectedFiles.add(normalizeSessionPathKey(entry.sessionFile));
      addProtectedArchives(graceProtectedFiles, entry.sessionFile, entry.archiveSessionFiles);
      if (!graceProtected.some((item) => item.name === entry.name)) {
        graceProtected.push({
          name: entry.name,
          remainingMinutes: Math.max(1, Math.ceil((graceMs - Math.max(0, age)) / 60_000)),
        });
      }
    }
  }

  const parentSessionId =
    manager.getMainSession()?.id || ctx?.sessionManager?.getSessionId?.() || "";
  const bindings = manager.listWorkerBindings();
  const requested = options.workers?.length ? new Set(options.workers) : undefined;
  const referenced = options.ignoreBranches
    ? new Set<string>()
    : collectOtherBranchSessionFiles(ctx?.sessionManager);
  const skipped: string[] = [];
  const targets: WorkerBinding[] = [];

  for (const name of requested ?? []) {
    if (!bindings.some((binding) => binding.name === name) && !ledger[name]) {
      skipped.push(`${name}: unknown worker`);
    }
  }
  // Ledger entries are always discarded, so no isDiscarded/includeSuspended
  // filter can exclude them. Collect the expired/forced ones even when the
  // binding has already been stripped from store.workers.
  const bindingNames = new Set(bindings.map((binding) => binding.name));
  for (const entry of Object.values(ledger)) {
    if (bindingNames.has(entry.name)) continue;
    if (requested && !requested.has(entry.name)) continue;
    const age = now - entry.discardedAt;
    if (!options.force && age < graceMs) continue;
    if (!expiredOrForcedLedgerEntries.some((item) => item.name === entry.name)) {
      expiredOrForcedLedgerEntries.push({
        name: entry.name,
        ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
      });
    }
  }
  const ledgerOnlyNames = expiredOrForcedLedgerEntries.map((entry) => entry.name);
  for (const binding of bindings) {
    if (requested && !requested.has(binding.name)) continue;
    if (manager.isWorkerOnline(binding.name) || binding.status !== "offline") {
      skipped.push(`${binding.name}: online`);
      continue;
    }
    const profilePolicy = findProfilePolicy(manager.getTopology(), binding.profile);
    if (profilePolicy?.enabled !== false && profilePolicy?.resident === true) {
      skipped.push(`${binding.name}: resident (protected)`);
      continue;
    }
    const lifecycle = binding.lifecycle as string | undefined;
    const isDiscarded = lifecycle === "discarded" || lifecycle === "retired";
    if (!includeSuspended && !isDiscarded) {
      skipped.push(`${binding.name}: suspended (pass "all" to collect)`);
      continue;
    }
    // Grace window: freshly discarded workers are protected from collection unless
    // the caller explicitly forces it. Their files are added to the keep whitelist
    // below so the orphan sweep cannot delete their .jsonl / companion / live sidecars.
    if (isDiscarded && !options.force && binding.discardedAt !== undefined) {
      const age = now - binding.discardedAt;
      if (age < graceMs) {
        const remainingMinutes = Math.max(1, Math.ceil((graceMs - Math.max(0, age)) / 60_000));
        skipped.push(`${binding.name}: grace-protected (~${remainingMinutes}m remaining)`);
        if (!graceProtected.some((item) => item.name === binding.name)) {
          graceProtected.push({ name: binding.name, remainingMinutes });
        }
        if (binding.sessionFile) graceProtectedFiles.add(normalizeSessionPathKey(binding.sessionFile));
        addProtectedArchives(graceProtectedFiles, binding.sessionFile, binding.archiveSessionFiles);
        continue;
      }
    }
    targets.push(binding);
  }

  const targetNames = new Set([...targets.map((binding) => binding.name), ...ledgerOnlyNames]);
  const retainedWorkerFiles = new Set<string>();
  for (const binding of bindings) {
    if (!targetNames.has(binding.name) && binding.sessionFile) {
      retainedWorkerFiles.add(normalizeSessionPathKey(binding.sessionFile));
    }
  }

  const keepFiles = new Set<string>(retainedWorkerFiles);
  if (options.keepFiles) {
    for (const binding of bindings) {
      if (binding.sessionFile) keepFiles.add(normalizeSessionPathKey(binding.sessionFile));
    }
  }
  // Other branches may inherit session files from a shared ancestor. Protect those
  // unconditionally, independent of --keep-files.
  for (const fileKey of referenced) keepFiles.add(fileKey);
  // Reverse orphan whitelist: grace-window discarded workers' session files must
  // never be swept by gcOrphanSessionFiles.
  for (const fileKey of graceProtectedFiles) keepFiles.add(fileKey);
  // Rotation archive shards belonging to surviving workers (or explicitly kept
  // files) are retained history. Shards of expired workers selected for GC are
  // deliberately excluded so the orphan sweep can reclaim them.
  for (const binding of bindings) {
    if (!binding.sessionFile) continue;
    if (targetNames.has(binding.name) && options.keepFiles !== true) continue;
    addProtectedArchives(keepFiles, binding.sessionFile, binding.archiveSessionFiles);
  }

  const filesToRemove = new Map<string, string>();
  if (!options.keepFiles && root && parentSessionId) {
    for (const target of targets) {
      if (!target.sessionFile) continue;
      if (!isWorkerSessionFileInGroup(root, parentSessionId, target.sessionFile)) {
        skipped.push(`${target.name}: session file outside controlled directory`);
        continue;
      }
      const fileKey = normalizeSessionPathKey(target.sessionFile);
      if (retainedWorkerFiles.has(fileKey)) {
        skipped.push(`${target.name}: session file is still used by an active or retained worker`);
        continue;
      }
      if (referenced.has(fileKey)) {
        skipped.push(`${target.name}: session file referenced by another branch`);
        continue;
      }
      if (keepFiles.has(fileKey)) {
        skipped.push(`${target.name}: session file is still used by an active or retained worker`);
        continue;
      }
      if (!filesToRemove.has(fileKey)) {
        filesToRemove.set(fileKey, target.sessionFile);
      }
    }
    for (const entry of expiredOrForcedLedgerEntries) {
      if (!entry.sessionFile) continue;
      if (!isWorkerSessionFileInGroup(root, parentSessionId, entry.sessionFile)) {
        skipped.push(`${entry.name}: session file outside controlled directory`);
        continue;
      }
      const fileKey = normalizeSessionPathKey(entry.sessionFile);
      if (retainedWorkerFiles.has(fileKey)) {
        skipped.push(`${entry.name}: session file is still used by an active or retained worker`);
        continue;
      }
      if (referenced.has(fileKey)) {
        skipped.push(`${entry.name}: session file referenced by another branch`);
        continue;
      }
      if (keepFiles.has(fileKey)) {
        skipped.push(`${entry.name}: session file is still used by an active or retained worker`);
        continue;
      }
      if (!filesToRemove.has(fileKey)) filesToRemove.set(fileKey, entry.sessionFile);
    }
  }

  let workers: string[] = [];
  let tasks: string[] = [];
  let files: string[] = [];
  if (!options.dryRun) {
    if (targets.length > 0) {
      const removed = manager.removeWorkersForGc(targets.map((binding) => binding.name), {
        removeTasks: options.keepTasks !== true,
      });
      workers = removed.workers;
      tasks = removed.tasks;
    }
    if (ledgerOnlyNames.length > 0) {
      // No binding to remove; only the ledger record and its controlled file.
      manager.forgetDiscardLedger(ledgerOnlyNames);
      for (const name of ledgerOnlyNames) {
        if (!workers.includes(name)) workers.push(name);
      }
    }
    manager.flushStateSync();
    // --keep-files forbids every physical .jsonl removal, including the in-group
    // orphan sweep and the cross-session group sweep.
    if (!options.keepFiles && root && parentSessionId) {
      for (const file of filesToRemove.values()) {
        if (await deleteWorkerSessionFile(root, parentSessionId, file, options.companionDirSuffixes, legacySessionsDirs)) {
          files.push(file);
        }
      }
      files.push(
        ...(await gcOrphanSessionFiles(
          root,
          parentSessionId,
          keepFiles,
          false,
          options.companionDirSuffixes,
          legacySessionsDirs,
        )),
      );
    }
  } else {
    workers = [...targetNames];
    files = [...filesToRemove.values()];
    if (!options.keepFiles && root && parentSessionId) {
      // filesToRemove is already reported in `files`; keep the orphan sweep from
      // listing the same files a second time.
      const dryRunKeepFiles = new Set(keepFiles);
      for (const fileKey of filesToRemove.keys()) dryRunKeepFiles.add(fileKey);
      files.push(
        ...(await gcOrphanSessionFiles(
          root,
          parentSessionId,
          dryRunKeepFiles,
          true,
          options.companionDirSuffixes,
          legacySessionsDirs,
        )),
      );
    }
  }

  const groups =
    root && !options.keepFiles
      ? await gcOrphanSessions(root, parentSessionId, options.dryRun === true, undefined, legacySessionsDirs)
      : { removed: [], kept: [] };

  return {
    workers,
    tasks,
    files,
    skipped,
    groups,
    dryRun: options.dryRun === true,
    graceProtected,
  };
}

function formatTurnSettledMessage(notice: TurnSettledNotice): string {
  const label = notice.error ? "ERROR" : notice.taskStatus;
  const header = `[Turn #${notice.taskId ?? notice.worker}] ${label} | replyTo=${notice.replyTo} | source=${notice.sourceTimestamp}`;
  const body = notice.text.trim() || "(worker produced no final text)";
  const changedPaths = notice.telemetry.files
    .map((file) => `${file.path}(${file.action})`)
    .join(", ");
  const bashLines = notice.telemetry.bash
    .map((bash) => {
      const exit = bash.exitCode === undefined ? "exit=unknown" : `exit=${bash.exitCode}`;
      const key = bash.keyOutput ? ` | ${bash.keyOutput.replace(/\s+/g, " ").slice(0, 240)}` : "";
      return `  $ ${bash.command} (${exit})${key}`;
    })
    .join("\n");

  const lines = [header, "", body];
  lines.push("", `Objective tool telemetry: files=[${changedPaths || "none"}]`);
  lines.push(bashLines || "  (no bash executions observed)");
  if (notice.pendingJobs?.length) {
    lines.push(
      "",
      `Pending background jobs (worker is pending-idle, not finally done): ${notice.pendingJobs
        .map((job) => `${job.id}${job.label ? `(${job.label})` : ""}:${job.status ?? "running"}`)
        .join(", ")}`,
    );
  }
  if (notice.error) lines.push("", `Error: ${notice.error}`);
  return lines.join("\n");
}

async function loadHistoryText(
  manager: WorkerManager,
  worker: string,
  options: Record<string, string>,
  flags: Set<string>,
): Promise<string[]> {
  const rawLimit = options.limit ? Number.parseInt(options.limit, 10) : 20;
  const rawOffset = options.offset ? Number.parseInt(options.offset, 10) : 0;
  const rawSince = options.since;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 20;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const since =
    rawSince === undefined
      ? undefined
      : /^\d+$/.test(rawSince)
        ? Number(rawSince)
        : rawSince;

  const entries = await manager.history(
    worker,
    {
      limit,
      offset,
      ...(since !== undefined ? { since } : {}),
      role: normalizeHistoryRole(options.role),
      onlyErrors: flags.has("onlyErrors"),
      includeTools: flags.has("includeTools"),
    },
  );

  if (entries.length === 0) {
    return [`${worker}: no history entries matched.`];
  }

  const lines = [
    `${worker}: history (${entries.length} entries, source=${entries[0]!.source}, limit=${limit}, offset=${offset})`,
  ];
  for (const entry of entries) {
    const timestamp = entry.timestamp ? new Date(entry.timestamp).toISOString() : "unknown-time";
    const tags = [
      entry.role,
      entry.stopReason ? `stop=${entry.stopReason}` : undefined,
      entry.isError ? "error" : undefined,
      entry.toolName ? `tool=${entry.toolName}` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(`[${entry.index}] ${timestamp} ${entry.id ? `${entry.id} ` : ""}(${tags})`);
    for (const line of entry.text.split(/\r?\n/).slice(0, 24)) {
      lines.push(`  │ ${line}`);
    }
  }
  return lines;
}

export function buildTurnSettledMessageDetails(
  notice: TurnSettledNotice,
): Record<string, unknown> {
  return {
    taskId: notice.taskId,
    worker: notice.worker,
    replyTo: notice.replyTo,
    sourceTimestamp: notice.sourceTimestamp,
    taskStatus: notice.taskStatus,
    error: notice.error,
    telemetry: notice.telemetry,
    turnOutputTokens: notice.turnOutputTokens,
    turnOutputTokensEstimated: notice.turnOutputTokensEstimated,
  };
}

function parseErrorDurationSec(raw: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(m|s|ms)?$/i.exec(raw.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  if (!Number.isFinite(value) || value < 0) return undefined;
  return unit === "m" ? value * 60 : unit === "ms" ? value / 1000 : value;
}

function formatErrorRuleSummary(rule: ErrorRule): string {
  const enabled = rule.enabled === false ? "disabled" : "enabled";
  const delays = rule.retry.delaysSec.join(",");
  const cooldown = `${rule.onExhausted.modelCooldownSec}s`;
  return `${rule.id} (p${rule.priority}, ${enabled}, ${rule.source ?? "static"}) delays=[${delays}] action=${rule.onExhausted.action} cooldown=${cooldown}`;
}

export function parseErrorRulesCommand(
  args: string[],
  ctx: ExtensionContext,
  manager: WorkerManager,
  commandName: string,
  canWrite?: () => boolean,
): void {
  const sub = args[0]?.toLowerCase() ?? "list";
  const rest = args.slice(1);
  if (sub === "list") {
    const config = manager.getErrorHandlingConfig();
    const lines = [
      `Error rules (maxTotalAttemptsPerTurn=${config.maxTotalAttemptsPerTurn ?? DEFAULT_MAX_TOTAL_ATTEMPTS_PER_TURN}, disablePiNativeAutoRetry=${config.disablePiNativeAutoRetry !== false}):`,
      ...config.rules.map((rule) => `  ${formatErrorRuleSummary(rule)}${rule.description ? ` — ${rule.description}` : ""}`),
    ];
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }
  if (sub === "test") {
    const raw = args.slice(1).join(" ").trim();
    if (!raw) {
      ctx.ui.notify(`Usage: /${commandName} errors test "<text>" [model] [profile]`, "warning");
      return;
    }
    const quote = /^["'](.+)["']\s*(.*)$/.exec(raw);
    const text = quote ? quote[1]! : raw.split(/\s+/)[0]!;
    const trailing = quote ? quote[2]!.trim().split(/\s+/).filter(Boolean) : raw.split(/\s+/).slice(1);
    const rule = manager.testErrorAgainstRulesForText(text, {
      model: trailing[0],
      profile: trailing[1],
    });
    ctx.ui.notify(
      rule
        ? `Matched: ${formatErrorRuleSummary(rule)}`
        : "No matching error rule",
      "info",
    );
    return;
  }
  if (sub === "set") {
    const ruleId = rest[0];
    if (!ruleId) {
      ctx.ui.notify(`Usage: /${commandName} errors set <ruleId> [delays=8,8,8] [cooldown=120m] [action=...] [enabled=true] [local|global]`, "warning");
      return;
    }
    const tokens = rest.slice(1);
    const scope = tokens.includes("global") ? "global" : "local";
    const kv: Record<string, string> = {};
    for (const token of tokens) {
      const eq = token.indexOf("=");
      if (eq > 0) kv[token.slice(0, eq).toLowerCase()] = token.slice(eq + 1);
    }
    const patch: Partial<ErrorRule> & {
      delaysSec?: number[];
      modelCooldownSec?: number;
      action?: ErrorRuleAction;
      enabled?: boolean;
    } = {};
    if (kv.delays !== undefined) {
      const parts = kv.delays.split(",").map((v) => Number(v.trim()));
      if (parts.some((v) => !Number.isFinite(v) || v < 0)) {
        ctx.ui.notify("Invalid delays value", "error");
        return;
      }
      patch.delaysSec = parts;
    }
    if (kv.cooldown !== undefined) {
      const sec = parseErrorDurationSec(kv.cooldown);
      if (sec === undefined) {
        ctx.ui.notify("Invalid cooldown value (expected e.g. 480s or 120m)", "error");
        return;
      }
      patch.modelCooldownSec = sec;
    }
    if (kv.action !== undefined) {
      if (!VALID_RULE_ACTIONS.has(kv.action)) {
        ctx.ui.notify(`Invalid action: ${kv.action}`, "error");
        return;
      }
      patch.action = kv.action as ErrorRuleAction;
    }
    if (kv.enabled !== undefined) {
      if (!["true", "false"].includes(kv.enabled.toLowerCase())) {
        ctx.ui.notify("Invalid enabled value (expected true|false)", "error");
        return;
      }
      patch.enabled = kv.enabled.toLowerCase() === "true";
    }
    const result = manager.applyErrorRuleOverride({ scope, mode: "set", ruleId, patch });
    ctx.ui.notify(result.ok ? `Updated rule ${ruleId} (${scope})` : `Update failed: ${result.error ?? "unknown error"}`, result.ok ? "info" : "error");
    return;
  }
  if (sub === "reset") {
    const tokens = rest;
    const scope = tokens.includes("global") ? "global" : "local";
    const ruleId = tokens.find((token) => token !== "local" && token !== "global");
    const result = manager.applyErrorRuleOverride({ scope, mode: "reset", ruleId });
    ctx.ui.notify(result.ok ? `Reset ${ruleId ?? "all rules"} (${scope})` : `Reset failed: ${result.error ?? "unknown error"}`, result.ok ? "info" : "error");
    return;
  }
  if (sub === "edit") {
    if (!ctx.hasUI || ctx.mode !== "tui") {
      ctx.ui.notify("Error rules editor requires an interactive TUI session", "warning");
      return;
    }
    const config = manager.getErrorHandlingConfig();
    const initialText = `${JSON.stringify(config, null, 2)}\n`;
    void ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
      new ErrorRulesEditorOverlay({
        tui,
        theme,
        initialText,
        onSave: (text) => {
          if (canWrite && !canWrite()) {
            return { ok: false, error: "Session is in read-only secondary mode. Run /delegation takeover first." };
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch (error) {
            return { ok: false, error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
          }
          const valid = validateErrorHandlingConfig(parsed);
          if (!valid.ok) return { ok: false, error: valid.error ?? "Invalid config" };
          return manager.replaceLocalErrorHandlingConfig(parsed);
        },
        done: () => done(),
      }),
    );
    return;
  }
  ctx.ui.notify(`Usage: /${commandName} errors list|test|set|reset|edit`, "warning");
}

/**
 * M10.1 3B: interactive global multi-session model mixer.
 * Collects host registry / policy chains / agy/* models without embedding any
 * private model names or hardcoded role literals.
 */
function openModelMixer(
  ctx: ExtensionContext,
  manager: WorkerManager,
  getPolicy: () => ModePolicy | undefined,
  pi: ExtensionAPI,
  onStatusChange?: () => void,
  canWrite?: () => boolean,
): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui.notify("Model mixer requires an interactive TUI session", "warning");
    return Promise.resolve();
  }

  const hostModelApi = asHostModelApi(pi);
  const hostRegistry = (ctx as unknown as {
    modelRegistry?: {
      getAvailable?: () => readonly Record<string, unknown>[];
      getAll?: () => readonly Record<string, unknown>[];
      find?: (provider: string, modelId: string) => unknown;
    };
  }).modelRegistry;

  const parseModelId = (raw: string): { provider: string; modelId: string } | undefined => {
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash === raw.length - 1) return undefined;
    return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
  };

  const getData = (): ModelMixerData => {
    const policy = getPolicy();
    const rootActor = manager.getRootActor();
    const strategy = manager.getModelPriority();
    const rootProfile = rootActor;
    const panelEntries = manager.getPanelEntries(1);
    const treeRows = buildVisibleTreeRows(panelEntries, rootActor, { rootBusy: false }).rows;
    const rawHostModelId = typeof ctx.model?.id === "string" ? ctx.model.id : undefined;
    const hostModelProvider = typeof ctx.model?.provider === "string" ? ctx.model.provider : undefined;
    const rootHostModel =
      rawHostModelId
        ? hostModelProvider && !rawHostModelId.includes("/")
          ? `${hostModelProvider}/${rawHostModelId}`
          : rawHostModelId
        : undefined;
    const rootParsed = rootHostModel ? parseModelId(rootHostModel) : undefined;
    const rootThinking = readHostThinkingLevel(pi);
    const residentList = manager.getResidentStatus();
    const residentNames = new Set(
      (Array.isArray(residentList) ? residentList : [])
        .filter((entry) => entry.resident)
        .map((entry) => entry.worker),
    );
    const sessions: MixerSession[] = [
      {
        name: rootActor,
        profile: rootProfile,
        backend: "pi-rpc",
        ...(rootHostModel ? { model: rootHostModel } : {}),
        ...(rootThinking && THINKING_LEVEL_ORDER.includes(rootThinking as WorkerThinkingLevel)
          ? { thinkingLevel: rootThinking as WorkerThinkingLevel }
          : {}),
        status:
          typeof ctx.isIdle === "function"
            ? ctx.isIdle()
              ? "host_idle"
              : "host_streaming"
            : "host_idle",
        depth: 0,
        isRoot: true,
      },
      ...treeRows
        .filter((row) => !row.isRoot)
        .map((row): MixerSession => ({
          name: row.name,
          profile: row.profile,
          backend: row.entry?.binding.backend ?? "pi-rpc",
          ...(row.model ? { model: row.model } : {}),
          ...(row.thinkingLevel && THINKING_LEVEL_ORDER.includes(row.thinkingLevel as WorkerThinkingLevel)
            ? {
                thinkingLevel: row.thinkingLevel as WorkerThinkingLevel,
                ...(row.entry?.binding.pinnedThinkingLevel === true
                  ? { pinnedThinkingLevel: row.thinkingLevel as WorkerThinkingLevel }
                  : {}),
              }
            : {}),
          status: row.status,
          depth: row.depth,
          isRoot: false,
          isResident: residentNames.has(row.name),
          pinnedModel: row.entry?.binding.pinnedModel === true,
        })),
    ];

    const optionMap = new Map<string, MixerModelOption>();
    const addOption = (option: MixerModelOption): void => {
      const key = option.id.trim().toLowerCase();
      if (!optionMap.has(key)) optionMap.set(key, option);
    };
    const registryModels = hostRegistry?.getAvailable?.() ?? hostRegistry?.getAll?.() ?? [];
    for (const entry of registryModels) {
      const provider = typeof entry.provider === "string" ? entry.provider : "";
      const modelId = typeof entry.id === "string" ? entry.id : "";
      if (!provider || !modelId) continue;
      const thinkingLevels = Array.isArray(entry.thinkingLevels)
        ? entry.thinkingLevels.filter((x): x is string => typeof x === "string")
        : undefined;
      const thinkingMap =
        entry.thinkingLevelMap && typeof entry.thinkingLevelMap === "object"
          ? (entry.thinkingLevelMap as Record<string, unknown>)
          : undefined;
      const supported = thinkingLevels
        ? thinkingLevels.filter((level): level is WorkerThinkingLevel =>
            THINKING_LEVEL_ORDER.includes(level as WorkerThinkingLevel),
          )
        : thinkingMap
          ? THINKING_LEVEL_ORDER.filter((level) => thinkingMap[level] !== null && thinkingMap[level] !== undefined)
          : undefined;
      const maxThinkingLevel =
        supported && supported.length > 0
          ? THINKING_LEVEL_ORDER.filter((level) => supported.includes(level)).at(-1)
          : undefined;
      addOption({
        id: `${provider}/${modelId}`,
        provider,
        modelId,
        reasoning: entry.reasoning === true,
        ...(supported ? { supportedThinkingLevels: supported } : {}),
        ...(maxThinkingLevel ? { maxThinkingLevel } : {}),
      });
    }
    const chains = strategy.getProfileChains();
    const priorityChains: Record<string, readonly string[]> = {};
    for (const [name, chain] of Object.entries(chains)) priorityChains[name] = chain;
    const defaultChain = strategy.getPriorityChain();
    if (!priorityChains[rootProfile] && defaultChain.length > 0) {
      priorityChains[rootProfile] = defaultChain;
    }
    for (const chain of Object.values(priorityChains)) {
      for (const modelId of chain) {
        const parsed = parseModelId(modelId);
        if (parsed) addOption({ id: modelId, ...parsed });
      }
    }
    for (const backendSpec of Object.values(policy?.backends ?? {})) {
      for (const builtin of backendSpec.builtinModels ?? []) {
        const fullId = `${builtin.provider}/${builtin.id}`;
        if (fullId.toLowerCase().startsWith("agy/")) {
          const thinkingLevels = Array.isArray(builtin.thinkingLevels)
            ? builtin.thinkingLevels.filter((x): x is string => typeof x === "string")
            : undefined;
          const thinkingMap = builtin.thinkingLevelMap;
          const supported = builtin.supportedThinkingLevels
            ? builtin.supportedThinkingLevels.filter((level): level is WorkerThinkingLevel =>
                THINKING_LEVEL_ORDER.includes(level as WorkerThinkingLevel),
              )
            : thinkingLevels
              ? thinkingLevels.filter((level): level is WorkerThinkingLevel =>
                  THINKING_LEVEL_ORDER.includes(level as WorkerThinkingLevel),
                )
              : thinkingMap
                ? THINKING_LEVEL_ORDER.filter(
                    (level) => thinkingMap[level] !== null && thinkingMap[level] !== undefined,
                  )
                : undefined;
          const maxThinkingLevel =
            supported && supported.length > 0
              ? THINKING_LEVEL_ORDER.filter((level) => supported.includes(level)).at(-1)
              : undefined;
          addOption({
            id: fullId,
            provider: builtin.provider,
            modelId: builtin.id,
            reasoning: builtin.reasoning === true,
            ...(supported && supported.length > 0 ? { supportedThinkingLevels: supported } : {}),
            ...(maxThinkingLevel ? { maxThinkingLevel } : {}),
          });
        }
      }
    }
    for (const session of sessions) {
      const parsed = session.model ? parseModelId(session.model) : undefined;
      if (parsed) addOption({ id: session.model!, ...parsed });
    }
    if (rootParsed && rootHostModel) addOption({ id: rootHostModel, ...rootParsed });

    const activeSessions = sessions.filter((s) => s.isRoot || s.status !== "offline");
    const defaultSessionName = pickDefaultMixerSession(activeSessions);
    const defaultSession =
      activeSessions.find((s) => s.name === defaultSessionName) ?? activeSessions[0];
    const allModelIds = [...optionMap.values()].map((opt) => opt.id);
    const rawHints = (() => {
      if (typeof strategy.getModelStatusHints !== "function") return undefined;
      try {
        return strategy.getModelStatusHints(allModelIds, {
          ...(defaultSession?.profile ? { profile: defaultSession.profile } : {}),
          ...(defaultSession?.backend ? { backend: defaultSession.backend } : {}),
        });
      } catch {
        return undefined;
      }
    })();
    const normalizedHints = new Map<string, { studioHoldRemainingMs?: number; tags?: readonly string[] }>();
    if (rawHints && typeof rawHints === "object") {
      for (const [key, hint] of Object.entries(rawHints)) {
        if (!hint || typeof hint !== "object") continue;
        normalizedHints.set(key.trim().toLowerCase(), hint);
      }
    }
    const models: MixerModelOption[] = [...optionMap.values()].map((opt) => {
      let defaultThinkingLevel = opt.defaultThinkingLevel;
      if (!defaultThinkingLevel && typeof strategy.resolveDefaultThinkingLevel === "function") {
        try {
          const resolvedBackend = opt.id.trim().toLowerCase().startsWith("agy/") ? "agy-cli" : "pi-rpc";
          const resolved = strategy.resolveDefaultThinkingLevel(
            opt.id,
            defaultSession?.profile,
            resolvedBackend,
          );
          if (resolved && THINKING_LEVEL_ORDER.includes(resolved)) {
            defaultThinkingLevel = resolved;
          }
        } catch {
          // Optional policy hook failure must never break the mixer list.
        }
      }
      const hint =
        normalizedHints.get(opt.id.trim().toLowerCase()) ??
        normalizedHints.get(opt.modelId.trim().toLowerCase());
      const studioHoldRemainingMs =
        typeof hint?.studioHoldRemainingMs === "number" &&
        Number.isFinite(hint.studioHoldRemainingMs) &&
        hint.studioHoldRemainingMs > 0
          ? hint.studioHoldRemainingMs
          : undefined;
      const tags = Array.isArray(hint?.tags)
        ? hint.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
        : undefined;
      return {
        ...opt,
        ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
        ...(studioHoldRemainingMs !== undefined ? { studioHoldRemainingMs } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
      };
    });

    const cooldownByModel: Record<string, number> = {};
    for (const active of strategy.getActiveCooldowns()) {
      cooldownByModel[active.model.toLowerCase()] = active.remainingMs;
    }

    const fallbackChains: Record<string, readonly string[]> = { ...priorityChains };
    try {
      for (const [profileName] of Object.entries(priorityChains)) {
        const chain = strategy.getProfileFallbackChain?.(profileName) ?? strategy.getPriorityChain(profileName);
        if (chain.length > 0) fallbackChains[profileName] = chain;
      }
    } catch {
      // Optional strategy hooks must never break the mixer.
    }
    const workerFallbackChains: Record<string, readonly string[]> = {};
    for (const session of sessions) {
      if (session.isRoot) continue;
      const workerOverride = strategy.getWorkerFallbackOverride?.(session.name);
      if (workerOverride && workerOverride.length > 0) {
        workerFallbackChains[session.name] = workerOverride;
      }
    }

    return {
      sessions: activeSessions,
      models,
      priorityChains,
      cooldownByModel,
      fallbackChains,
      workerFallbackChains,
      isModelSelectable: policy?.isModelSelectable
        ? (c) => policy.isModelSelectable!(c) !== false
        : undefined,
    };
  };

  const apply = async (request: ModelMixerApplyRequest): Promise<{ ok: boolean; message: string }> => {
    if (canWrite && !canWrite()) {
      return { ok: false, message: "Cannot apply model: session is in read-only secondary mode. Run /delegation takeover first." };
    }
    const data = getData();
    const session = data.sessions.find((s) => s.name === request.sessionName);
    if (!session) return { ok: false, message: `${request.sessionName}: session no longer available` };
    const parsed = parseModelId(request.model);
    if (!parsed) return { ok: false, message: `Invalid model id: ${request.model}` };
    const targetLevel = request.thinking === "Auto" ? undefined : request.thinking;

    if (session.isRoot) {
      try {
        const registryModel = hostRegistry?.find?.(parsed.provider, parsed.modelId);
        const modelObject = registryModel ?? { provider: parsed.provider, id: parsed.modelId };
        const changed = await hostModelApi?.setModel?.(modelObject);
        if (changed === false) {
          return { ok: false, message: `${session.name}: host rejected model ${request.model}` };
        }
        const defaultLevel = manager.getModelPriority().resolveDefaultThinkingLevel?.(
          request.model,
          session.profile,
          "pi-rpc",
        );
        const hostThinking = readHostThinkingLevel(pi);
        const rawLevel: WorkerThinkingLevel =
          targetLevel ?? defaultLevel ?? (
            hostThinking && THINKING_LEVEL_ORDER.includes(hostThinking as WorkerThinkingLevel)
              ? (hostThinking as WorkerThinkingLevel)
              : DEFAULT_THINKING_LEVEL
          );
        const level = manager.getModelPriority().clampThinkingLevel(
          rawLevel,
          modelObject as Partial<ModelCatalogEntry>,
          undefined,
          "pi-rpc",
        );
        hostModelApi?.setThinkingLevel?.(level);
        onStatusChange?.();
        return {
          ok: true,
          message: `${session.name}: applied ${request.model}${level ? ` (thinking: ${level})` : ""}`,
        };
      } catch (error) {
        return { ok: false, message: `${session.name}: ${error instanceof Error ? error.message : String(error)}` };
      }
    }

    try {
      const shouldRecover =
        request.forceRecover || request.autoHealError || session.status === "error";
      const result = await manager.setWorkerModel(session.name, {
        model: request.model,
        ...(targetLevel ? { thinkingLevel: targetLevel } : {}),
        unpinThinking: request.thinking === "Auto",
        ...(session.backend === "pi-rpc" && (request.pin === true || session.pinnedModel === true)
          ? { pin: request.pin }
          : {}),
        ...(shouldRecover ? { interrupt: true, recover: true } : {}),
      });
      onStatusChange?.();
      const queued = result.isStreaming ? " (next_turn)" : "";
      const healed = shouldRecover ? " · interrupt+recover" : "";
      return {
        ok: true,
        message: `${session.name}: applied ${result.model ?? request.model}${queued}${healed}`,
      };
    } catch (error) {
      return { ok: false, message: `${session.name}: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const onTogglePin = async (request: {
    sessionName: string;
    pin: boolean;
  }): Promise<{ ok: boolean; message: string }> => {
    if (canWrite && !canWrite()) {
      return {
        ok: false,
        message: "Cannot toggle pin: session is in read-only secondary mode. Run /delegation takeover first.",
      };
    }
    try {
      await manager.setWorkerModel(request.sessionName, { pin: request.pin });
      onStatusChange?.();
      return {
        ok: true,
        message: getMessages().mixer.pinSaved(request.pin),
      };
    } catch (error) {
      return {
        ok: false,
        message: `${request.sessionName}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const onSaveFallback = async (request: {
    sessionName: string;
    profile: string;
    models: string[];
    scope: "worker" | "profile";
  }): Promise<{ ok: boolean; message: string }> => {
    if (canWrite && !canWrite()) {
      return {
        ok: false,
        message: getMessages().mixer.readOnly,
      };
    }
    try {
      if (request.scope === "worker") {
        manager.setWorkerFallbackOverride(request.sessionName, request.models);
      } else {
        manager.setProfileFallbackChain(request.profile, request.models);
      }
      onStatusChange?.();
      return { ok: true, message: "ok" };
    } catch (error) {
      return {
        ok: false,
        message: `${request.sessionName}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  return Promise.resolve(
    ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
      new ModelMixerOverlay({
        tui,
        theme,
        getData,
        apply,
        onTogglePin,
        onSaveFallback,
        ...(canWrite ? { canWrite } : {}),
        done,
      }),
    ),
  );
}

/**
 * M10.15 U1-C: `/delegation schedule-policy` interactive overlay.
 * Slot 0 is the persistent Default Template; subsequent tabs list all valid
 * orchestrators (online + offline(suspended)) selected solely by the
 * zero-role-literal capability predicate.
 */
function openSchedulePolicy(
  ctx: ExtensionContext,
  manager: WorkerManager,
  getPolicy: () => ModePolicy | undefined,
  onStatusChange?: () => void,
  canWrite?: () => boolean,
): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui.notify("Schedule policy panel requires an interactive TUI session", "warning");
    return Promise.resolve();
  }
  const getData = (): SchedulePolicyData => {
    const policy = getPolicy();
    const profiles = policy?.topology?.profiles ?? {};
    const targets: SchedulePolicyTarget[] = [];
    const eligible = selectSchedulePolicyWorkers(manager.listWorkerBindings(), profiles);
    for (const binding of eligible) {
      const lifecycle = binding.lifecycle as string | undefined;
      const handbookPath = deriveHandbookPath(binding.sessionFile);
      targets.push({
        id: binding.name,
        profile: binding.profile,
        ...(binding.parent ? { parent: binding.parent } : {}),
        status: binding.status,
        ...(lifecycle ? { lifecycle } : {}),
        ...(handbookPath ? { handbookPath } : {}),
        content: handbookPath ? readSchedulingPolicyFromDisk(handbookPath) : "",
      });
    }
    return {
      defaultTemplate: manager.getDefaultSchedulingPolicyTemplate(),
      targets,
      canWrite: canWrite ? canWrite() : manager.isSessionWritable(),
    };
  };

  const onSaveDefault = (text: string) => {
    if (canWrite && !canWrite()) {
      return { ok: false, message: getMessages().schedulePolicy.readOnly };
    }
    try {
      manager.setDefaultSchedulingPolicyTemplate(text);
      onStatusChange?.();
      return { ok: true, message: getMessages().schedulePolicy.savedDefault(text.length) };
    } catch (error) {
      return {
        ok: false,
        message: getMessages().schedulePolicy.saveFailed(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  };

  const onSaveWorker = (workerName: string, text: string) => {
    if (canWrite && !canWrite()) {
      return { ok: false, message: getMessages().schedulePolicy.readOnly };
    }
    const binding = manager.listWorkerBindings().find((item) => item.name === workerName);
    const handbookPath = deriveHandbookPath(binding?.sessionFile);
    if (!handbookPath) {
      return { ok: false, message: getMessages().schedulePolicy.saveFailed("no session file") };
    }
    const result = writeSchedulingPolicyToDisk(handbookPath, text);
    if (!result.ok) {
      return { ok: false, message: getMessages().schedulePolicy.saveFailed(result.error) };
    }
    onStatusChange?.();
    return { ok: true, message: getMessages().schedulePolicy.savedWorker(workerName, text.length) };
  };

  const onOverwriteWorkers = (workerNames: readonly string[], text: string) => {
    if (canWrite && !canWrite()) {
      return { ok: false, message: getMessages().schedulePolicy.readOnly };
    }
    const byName = new Map(manager.listWorkerBindings().map((item) => [item.name, item]));
    let written = 0;
    const failures: string[] = [];
    for (const name of workerNames) {
      const handbookPath = deriveHandbookPath(byName.get(name)?.sessionFile);
      if (!handbookPath) {
        failures.push(name);
        continue;
      }
      const result = writeSchedulingPolicyToDisk(handbookPath, text);
      if (result.ok) written += 1;
      else failures.push(`${name}: ${result.error}`);
    }
    onStatusChange?.();
    if (failures.length > 0) {
      return {
        ok: written > 0,
        message: `${getMessages().schedulePolicy.overwritten(written)} ${getMessages().schedulePolicy.saveFailed(failures.join("; "))}`,
      };
    }
    return { ok: true, message: getMessages().schedulePolicy.overwritten(written) };
  };

  return Promise.resolve(
    ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
      new SchedulePolicyOverlay({
        tui,
        theme,
        getData,
        onSaveDefault,
        onSaveWorker,
        onOverwriteWorkers,
        done,
      }),
    ),
  );
}

export default function delegationPolicyExtension(pi: ExtensionAPI): void {
  const currentRole = role();
  if (currentRole === "worker") {
    ensureDelegationHttpDispatcher();
    const workerName = process.env.PI_DELEGATION_WORKER_NAME ?? "worker";
    const workerStopController = new StwStopController({
      isWriter: false,
    });
    setActiveStopController(workerStopController);
    // Register force-stop tool_call interceptor FIRST so Pi's short-circuiting
    // emitToolCall runner intercepts before any other extension/tool hook.
    registerWorkerForceStopHook(pi, {
      workerName,
      stopController: workerStopController,
    });
    const workerPauseController = new StwPauseController({
      actor: workerName,
      isWriter: false,
    });
    setActivePauseClock(workerPauseController);
    registerStwProviderHooks(pi, workerPauseController);
    const workerTools = parseWorkerToolsEnv();
    registerWorkerTools(pi, {
      allowedTools: workerTools,
      workerName,
      stopController: workerStopController,
    });

    let allowedActions: IpcAction[] | undefined;
    let ipcPermitted = true;
    const policyConfigPath = process.env.PI_BRIDGE_POLICY_CONFIG?.trim();
    const profileName = process.env.PI_DELEGATION_PROFILE?.trim() || "default";
    if (policyConfigPath && existsSync(policyConfigPath)) {
      try {
        const parsedConfig = JSON.parse(readFileSync(policyConfigPath, "utf8")) as {
          topology?: TopologyPolicySpec;
        };
        const profileSpec = findProfilePolicy(parsedConfig.topology, profileName);
        if (profileSpec) {
          ipcPermitted = Boolean(
            profileSpec.canSpawnChildren ||
              profileSpec.controlPlane ||
              (profileSpec.allowedIpcActions && profileSpec.allowedIpcActions.length > 0),
          );
          if (profileSpec.allowedIpcActions) {
            allowedActions = [...profileSpec.allowedIpcActions];
          } else if (
            !profileSpec.canSpawnChildren &&
            !profileSpec.controlPlane &&
            workerTools.includes("session_report")
          ) {
            // Least-privilege leaf: a non-control-plane worker whose tools grant
            // session_report receives a narrow IPC token for that single action.
            ipcPermitted = true;
            allowedActions = ["session_report"];
          }
        }
      } catch {
        // Ignore malformed/unreadable config; enforce env token & tool allowlist.
      }
    }

    const ipcToken = process.env.PI_DELEGATION_IPC_TOKEN?.trim();
    const ipcUrl = process.env.PI_DELEGATION_IPC_URL?.trim();
    if (ipcPermitted && ipcToken && ipcUrl) {
      registerIpcTools(pi, {
        url: ipcUrl,
        token: ipcToken,
        workerName: process.env.PI_DELEGATION_WORKER_NAME ?? "",
        profile: profileName,
        allowedTools: workerTools,
        ...(allowedActions ? { allowedActions } : {}),
      });
    }
    return;
  }

  const store = new DelegationStateStore(pi, process.env.PI_DELEGATION_LEDGER_PATH);
  let delegationModeEnabled = false;
  let toolsBeforeDelegation: string[] | undefined;
  let mountedPolicy: ModePolicy | undefined;
  let commandName = "delegation";
  let frontstageTools = [...PROXY_TOOLS];
  let frontstageToolsSet = new Set(frontstageTools);
  let currentFallbackInstructions = FALLBACK_PROXY_INSTRUCTIONS;
  let proxyInstructions = FALLBACK_PROXY_INSTRUCTIONS;
  let livePanelExpanded = true;
  let liveTailLines = 5;
  let liveMaxVisibleRows = DEFAULT_MAX_VISIBLE_TREE_ROWS;
  let latestUiCtx: ExtensionContext | undefined;
  let widgetMountedForTui = false;
  let editorMountedForTui = false;
  let activeTreeWidget: DelegationLiveWidgetHandle | undefined;
  let activeTreeTui: TUI | undefined;
  let activeEditor: DelegationCustomEditor | undefined;
  let activeHostEditor: DelegationCustomEditor | undefined;
  let terminalInputObserver: TerminalInputObserver | undefined;
  let unsubscribeTuiFocusInput: (() => void) | undefined;

  function detachTerminalInputObserver(): void {
    unsubscribeTuiFocusInput?.();
    unsubscribeTuiFocusInput = undefined;
    terminalInputObserver?.dispose();
    terminalInputObserver = undefined;
    terminalFocusTracker.setFocused(true);
  }

  function disposeActiveEditors(): void {
    activeEditor?.dispose();
    activeHostEditor?.dispose();
    activeEditor = undefined;
    activeHostEditor = undefined;
  }

  function attachTerminalInputObserver(tui: TUI): void {
    if (terminalInputObserver) return;
    // Never attach to a piped/non-TTY stdin (would keep pipe test runners alive).
    if (!process.stdin.isTTY) return;
    // TuiAltScreen already manages ?1000h/?1002h/?1003h/?1004h/?1006h and consumes
    // focus frames itself: zero DECSET writes here. Only TuiMainScreen on a real
    // TTY opts into ?1004h/?1004l plus tui.addInputListener consumption.
    const manageFocusReporting = !isViewportTUI(tui) && Boolean(process.stdout.isTTY);
    terminalInputObserver = new TerminalInputObserver({
      stdin: process.stdin,
      stdout: process.stdout,
      manageFocusReporting,
      onFocusChange: (focused) => {
        activeEditor?.invalidate();
        activeHostEditor?.invalidate();
        tui.requestRender();
      },
    });
    if (manageFocusReporting) {
      unsubscribeTuiFocusInput = tui.addInputListener((data) =>
        terminalInputObserver?.consumeFocusFrame(data),
      );
    }
  }
  let activeSessionTarget: string | undefined;
  let rootBusy = false;
  let rootModel: string | undefined;
  let rootThinkingLevel: string | undefined;
  let sessionViewWidgetMounted = false;
  let pendingNoticeWidgetMounted = false;
  let holdQueueWidgetMounted = false;
  let unsubscribeHoldQueueInput: (() => void) | undefined;
  let holdQueueInputTui: TUI | undefined;
  const holdQueue: string[] = [];
  let stagedConsume:
    | {
        heldJoined: string;
        count: number;
        at: number;
        userText: string;
        startsWithSlashTemplate: boolean;
      }
    | undefined;
  const holdQueueListeners = new Set<() => void>();
  let fullscreenOpen = false;
  let modelMixerOpen = false;
  let stoppedForSameFileResume = false;
  let activeFullscreenDone: (() => void) | undefined;
  let restoreHostTreeFocus = false;
  let autocompleteProviderMounted = false;
  let hostDisposed = false;
  let unsubscribePendingPseudoCompactNotice: (() => void) | undefined;
  let runtimeRegistered = false;
  const panelListeners = new Set<() => void>();
  let panelDataVersion = 0;
  let panelDataMemo:
    | { version: number; value: ReturnType<typeof computePanelData> }
    | undefined;
  let panelDataResetScheduled = false;
  let stwController: StwPauseController | undefined;
  let stopController: StwStopController | undefined;
  let rootStreaming = false;
  let rootStreamingObserved = false;
  let rootStreamingRecheckTimer: ReturnType<typeof setTimeout> | undefined;
  let rootWaitingAtGate = 0;
  let latestPauseSnapshot: PauseStateSnapshot | undefined;
  let pauseMonitorTimer: ReturnType<typeof setInterval> | undefined;

  const cancelRootStreamingRecheck = () => {
    if (rootStreamingRecheckTimer) {
      clearTimeout(rootStreamingRecheckTimer);
      rootStreamingRecheckTimer = undefined;
    }
  };

  /**
   * A2 root-streaming authority: Pi emits `agent_end` before its outer `finally`
   * resets `_isAgentRunActive`, so `ctx.isIdle()` is still false inside that hook.
   * Lifecycle hooks therefore own the root busy bit once observed, avoiding a
   * permanently frozen `streaming` row when no active child keeps the spinner alive.
   */
  const syncRootBusy = (ctx?: ExtensionContext): void => {
    if (rootStreamingObserved) {
      rootBusy = rootStreaming;
      return;
    }
    const activeCtx = ctx ?? latestUiCtx;
    if (activeCtx && typeof activeCtx.isIdle === "function") {
      rootBusy = !activeCtx.isIdle();
    }
  };

  const scheduleRootStreamingRecheck = () => {
    cancelRootStreamingRecheck();
    rootStreamingRecheckTimer = setTimeout(() => {
      rootStreamingRecheckTimer = undefined;
      const activeCtx = latestUiCtx;
      // Second verification after the host's outer finally has settled.
      if (!rootStreaming && activeCtx && typeof activeCtx.isIdle === "function" && !activeCtx.isIdle()) {
        rootStreaming = true;
        rootBusy = true;
        refreshPauseState(false);
        emitPanelUpdate();
        return;
      }
      syncRootBusy();
      refreshPauseState(false);
      emitPanelUpdate();
    }, 0);
    rootStreamingRecheckTimer.unref?.();
  };

  const resetRootStreaming = (): void => {
    cancelRootStreamingRecheck();
    rootStreaming = false;
    rootStreamingObserved = false;
    rootBusy = false;
  };

  const invalidatePanelDataCache = () => {
    panelDataVersion += 1;
    panelDataMemo = undefined;
  };

  const emitPanelUpdate = () => {
    invalidatePanelDataCache();
    for (const listener of panelListeners) listener();
  };

  const triggerModelMixer = (ctx: ExtensionContext) => {
    if (modelMixerOpen) return;
    modelMixerOpen = true;
    try {
      void openModelMixer(ctx, manager, () => mountedPolicy, pi, () => updateStatus(ctx), () => leaseIsOwner && manager.isSessionWritable()).finally(
        () => {
          modelMixerOpen = false;
        },
      );
    } catch {
      modelMixerOpen = false;
    }
  };

  /**
   * M10.7.1 streaming-safe control-plane interception.
   * Upstream `InteractiveMode.setupEditorSubmitHandler()` routes every Enter while
   * `session.isStreaming === true` into `session.prompt(text, { streamingBehavior: "steer" })`.
   * Intercept strictly pure control-plane commands here before the host submit path,
   * execute them directly, and clear the input so they never enter the steer/followUp queue.
   */
  function parseStreamingSafeControlCommand(
    text: string,
  ): { kind: "delegation"; subcommand: string; rest: string } | { kind: "hold-list" } | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) return undefined;
    const firstMatch = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!firstMatch) return undefined;
    const command = firstMatch[1]!;
    const afterCommand = (firstMatch[2] ?? "").trim();
    if (command.toLowerCase() === commandName.toLowerCase()) {
      // P2-4: split on any whitespace run (/delegation\tmodel, multiple spaces),
      // while matching full command/subcommand tokens strictly (no prefix false hits).
      const subMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(afterCommand);
      if (!subMatch) return undefined;
      const subcommand = subMatch[1]!.toLowerCase();
      const rest = (subMatch[2] ?? "").trim();
      if (!STREAMING_SAFE_SUBCOMMANDS.has(subcommand)) return undefined;
      // `/delegation model` and `/delegation schedule-policy` take no business arguments.
      if ((subcommand === "model" || subcommand === "schedule-policy") && rest && !isHelpFlag(rest)) return undefined;
      return { kind: "delegation", subcommand, rest };
    }
    if (command.toLowerCase() === "hold" && ["list", "help", "--help", "-h"].includes(afterCommand.toLowerCase())) {
      return { kind: "hold-list" };
    }
    return undefined;
  }

  function handleStreamingSafeSubmit(text: string, ctx: ExtensionContext): boolean {
    if (typeof ctx.isIdle !== "function" || ctx.isIdle() !== false) return false;
    const parsed = parseStreamingSafeControlCommand(text);
    if (!parsed) return false;
    if (parsed.kind === "delegation") {
      if (modelMixerOpen && parsed.subcommand === "model") return true;
      const args = parsed.rest ? `${parsed.subcommand} ${parsed.rest}` : parsed.subcommand;
      void Promise.resolve(handleDelegationInput(`/${commandName} ${args}`, ctx)).catch(() => {
        // Control-plane handler failures never fall through to the model steer queue.
      });
      return true;
    }
    const lines = holdQueue.map((item, idx) => `${idx + 1}. ${sanitizeInlinePreview(item, 100)}`);
    ctx.ui.notify(
      holdQueue.length === 0 ? "Hold queue is empty." : `Hold queue (${holdQueue.length}):\n${lines.join("\n")}`,
      "info",
    );
    return true;
  }

  const subscribePanel = (listener: () => void) => {
    panelListeners.add(listener);
    return () => {
      panelListeners.delete(listener);
    };
  };

  function getStwRuntimeCounts(): { inFlightCount: number; frozenWaiterCount: number } {
    const rootActor = getRootActor();
    const waiters = stwController?.listActiveWaiters() ?? [];
    const childWaiters = waiters.filter((waiter) => waiter.actor !== safeWaiterActor(rootActor));
    const waiterActors = new Set(childWaiters.map((waiter) => safeWaiterActor(waiter.actor)));
    let inFlightCount = rootStreaming && rootWaitingAtGate === 0 ? 1 : 0;
    let frozenWaiterCount = childWaiters.length + (rootWaitingAtGate > 0 ? 1 : 0);
    for (const item of manager.getWorkersHealthSnapshot()) {
      // P1-7: normalize actor names on both sides so special characters cannot
      // cause a parked node to be double-counted as in-flight.
      if (waiterActors.has(safeWaiterActor(item.name))) continue;
      if (item.backend === "agy-cli") {
        // External CLI turns cannot be interrupted mid-turn; any active run is in-flight.
        if (item.status === "waiting_llm" || item.status === "running_tool") inFlightCount += 1;
      } else if (item.status === "waiting_llm") {
        inFlightCount += 1;
      }
    }
    return { inFlightCount, frozenWaiterCount };
  }

  function ensureStwController(ctx?: ExtensionContext): StwPauseController {
    const sessionsRoot = mountedPolicy
      ? resolvePersistentSessionsRoot(mountedPolicy)
      : manager.getSessionsRoot();
    const rootSessionId = ctx?.sessionManager?.getSessionId?.() ?? manager.getMainSession()?.id;
    const groupDir = sessionsRoot && rootSessionId ? sessionGroupDir(sessionsRoot, rootSessionId) : undefined;
    const expectedFile = groupDir ? join(groupDir, STW_PAUSE_FILE_NAME) : undefined;
    if (stwController && stwController.pauseFile === expectedFile) return stwController;
    stwController?.dispose();
    stwController = new StwPauseController({
      sessionGroupDir: groupDir,
      isWriter: true,
      actor: getRootActor(),
      getRuntimeCounts: getStwRuntimeCounts,
      onPauseStateChanged: (snapshot) => {
        const policy = mountedPolicy;
        if (!policy?.onPauseStateChanged) return;
        try {
          void policy.onPauseStateChanged(snapshot);
        } catch {
          // Policy hook failures are non-fatal.
        }
      },
    });
    setActivePauseClock(stwController);
    manager.setStwController(stwController);
    return stwController;
  }

  function ensureStopController(ctx?: ExtensionContext): StwStopController {
    const sessionsRoot = mountedPolicy
      ? resolvePersistentSessionsRoot(mountedPolicy)
      : manager.getSessionsRoot();
    const rootSessionId = ctx?.sessionManager?.getSessionId?.() ?? manager.getMainSession()?.id;
    const groupDir = sessionsRoot && rootSessionId ? sessionGroupDir(sessionsRoot, rootSessionId) : undefined;
    const expectedFile = groupDir ? join(groupDir, STW_STOP_FILE_NAME) : undefined;
    if (stopController && stopController.stopFile === expectedFile) return stopController;
    stopController?.dispose();
    stopController = new StwStopController({
      sessionGroupDir: groupDir,
      isWriter: true,
    });
    setActiveStopController(stopController);
    manager.setStopController(stopController);
    return stopController;
  }

  function refreshPauseState(changed = false, ctx?: ExtensionContext): PauseStateSnapshot {
    const controller = ensureStwController(ctx);
    const next = controller.getPauseState(changed);
    const prev = latestPauseSnapshot;
    latestPauseSnapshot = next;
    const countsChanged =
      !prev ||
      prev.paused !== next.paused ||
      prev.epoch !== next.epoch ||
      prev.inFlightCount !== next.inFlightCount ||
      prev.frozenWaiterCount !== next.frozenWaiterCount ||
      prev.staggering !== next.staggering;
    if (changed || countsChanged) {
      manager.onPauseStateChanged(next.paused);
      if (changed) {
        const policy = mountedPolicy;
        if (policy?.onPauseStateChanged) {
          try {
            void policy.onPauseStateChanged(next);
          } catch {
            // Policy hook failures are non-fatal.
          }
        }
      }
      updateStatus();
      emitPanelUpdate();
    }
    if (next.paused || next.staggering) {
      if (!pauseMonitorTimer) {
        pauseMonitorTimer = setInterval(() => refreshPauseState(false), 250);
        pauseMonitorTimer.unref?.();
      }
    } else if (pauseMonitorTimer) {
      clearInterval(pauseMonitorTimer);
      pauseMonitorTimer = undefined;
    }
    return next;
  }

  function pauseSnapshotForUi(): PauseStateSnapshot | undefined {
    return latestPauseSnapshot ?? stwController?.getPauseState();
  }

  function frozenWaiterSets(): { frozen: ReadonlySet<string>; staggering: ReadonlySet<string> } {
    const pauseState = pauseSnapshotForUi();
    if (!pauseState?.paused && !pauseState?.staggering) {
      if (rootWaitingAtGate > 0) {
        return {
          frozen: new Set<string>([safeWaiterActor(getRootActor())]),
          staggering: EMPTY_WAITER_ACTOR_SET,
        };
      }
      return { frozen: EMPTY_WAITER_ACTOR_SET, staggering: EMPTY_WAITER_ACTOR_SET };
    }
    const frozen = new Set<string>();
    const staggering = new Set<string>();
    for (const waiter of stwController?.listActiveWaiters() ?? []) {
      const actor = safeWaiterActor(waiter.actor);
      if (waiter.phase === "staggering") staggering.add(actor);
      else frozen.add(actor);
    }
    if (rootWaitingAtGate > 0) frozen.add(safeWaiterActor(getRootActor()));
    return { frozen, staggering };
  }

  function ensureWriteLeaseForCommand(actionLabel: string, ctx?: ExtensionContext): boolean {
    if (!leaseIsOwner || !manager.isSessionWritable()) {
      ctx?.ui.notify(
        `Cannot execute ${actionLabel}: session is in read-only secondary mode. Run /${commandName} takeover first.`,
        "warning",
      );
      return false;
    }
    return true;
  }

  async function handleStopCommand(
    mode: "soft" | "force" | "clear",
    ctx?: ExtensionContext,
  ): Promise<void> {
    if (!ensureWriteLeaseForCommand("/stop", ctx)) return;
    ensureStwController(ctx);
    ensureStopController(ctx);
    if (mode === "clear") {
      const result = await manager.clearStop();
      updateStatus(ctx);
      emitPanelUpdate();
      ctx?.ui.notify(
        result.cleared.length > 0
          ? `Cleared stopped-waiting latch for: ${result.cleared.join(", ")}`
          : "No workers are currently in stopped-waiting state.",
        "info",
      );
      return;
    }
    const result = await manager.requestStop(mode);
    updateStatus(ctx);
    emitPanelUpdate();
    const lines: string[] = [];
    if (result.stopped.length > 0) {
      lines.push(
        `${mode === "force" ? "Force-stopped" : "Soft-stop requested"}: ${result.stopped.join(", ")}`,
      );
    }
    if (result.queuedForUnfreeze.length > 0) {
      lines.push(
        `Marked stopped-waiting and queued for /unfreeze first beat: ${result.queuedForUnfreeze.join(", ")}`,
      );
    }
    if (result.agyPendingNaturalEnd.length > 0) {
      lines.push(
        `agy-cli stopped-waiting (followUpQueue/retries cleared; waiting for current turn to end naturally): ${result.agyPendingNaturalEnd.join(", ")}`,
      );
    }
    if (result.agyAbortedForResume.length > 0) {
      lines.push(
        `agy-cli force-stopped (process aborted, remoteSessionId preserved for -r resume): ${result.agyAbortedForResume.join(", ")}`,
      );
    }
    if (result.skipped.length > 0) {
      lines.push(`Skipped: ${result.skipped.join("; ")}`);
    }
    if (lines.length === 0) {
      lines.push("No active non-exempt workers to stop.");
    }
    ctx?.ui.notify(lines.join("\n"), "info");
  }

  async function handleFreezeCommand(
    action: "on" | "off" | "toggle" | "status",
    staggerArg?: string,
    ctx?: ExtensionContext,
  ): Promise<void> {
    if (!ensureWriteLeaseForCommand("/freeze", ctx)) return;
    const controller = ensureStwController(ctx);
    const staggerMs = parseStaggerSeconds(staggerArg);
    if (staggerArg !== undefined && staggerMs === undefined) {
      ctx?.ui.notify("Invalid stagger seconds (expected 1..15, e.g. 2.5)", "warning");
      return;
    }
    if (action === "status") {
      const snapshot = refreshPauseState(false, ctx);
      const banner = formatPauseBanner(snapshot) ?? "❄ unpaused (gate open)";
      ctx?.ui.notify(
        `${banner} | epoch=${snapshot.epoch} | stagger=${snapshot.staggerMs}ms | pausedOffset=${snapshot.pausedOffsetMs}ms`,
        "info",
      );
      return;
    }
    const targetPaused = action === "toggle" ? !controller.isPaused() : action === "on";
    const snapshot = controller.setPaused(targetPaused, {
      ...(staggerMs !== undefined ? { staggerMs } : {}),
    });
    refreshPauseState(true, ctx);
    ctx?.ui.notify(
      `${formatPauseBanner(snapshot) ?? "❄ gate open"} (epoch=${snapshot.epoch}, stagger=${snapshot.staggerMs}ms)`,
      "info",
    );
  }

  function disposePauseMonitor(): void {
    if (pauseMonitorTimer) {
      clearInterval(pauseMonitorTimer);
      pauseMonitorTimer = undefined;
    }
  }

  function teardownPauseOnSessionSwitch(
    ctx?: ExtensionContext,
    resetState = false,
    exiting = false,
  ): void {
    disposePauseMonitor();
    stwController?.clearWaiter();
    rootWaitingAtGate = 0;
    resetRootStreaming();
    if (resetState) {
      stwController?.resetForSessionSwitch();
      manager.onPauseStateChanged(false);
      latestPauseSnapshot = undefined;
    }
    if (exiting) {
      // P1-12: on shutdown/dispose never recreate a controller or monitor timer.
      stwController?.dispose();
      stwController = undefined;
      manager.setStwController(undefined);
      setActivePauseClock(undefined);
      stopController?.dispose();
      stopController = undefined;
      manager.setStopController(undefined);
      setActiveStopController(undefined);
      return;
    }
    ensureStwController(ctx);
    ensureStopController(ctx);
    refreshPauseState(false, ctx);
  }

  const uiNoticeDedupe = new Set<string>();
  function emitUiNotice(notice: UiNoticePayload): { delivered: boolean; deduplicated?: boolean; reason?: string } {
    if (notice.dedupeKey) {
      if (uiNoticeDedupe.has(notice.dedupeKey)) {
        return { delivered: false, deduplicated: true };
      }
      uiNoticeDedupe.add(notice.dedupeKey);
    }
    const level = notice.level ?? "info";
    const content = `[${notice.title}] ${notice.message}`;
    const details = {
      title: notice.title,
      message: notice.message,
      level,
      ...(notice.dedupeKey ? { dedupeKey: notice.dedupeKey } : {}),
      ...(notice.details ? { noticeDetails: notice.details } : {}),
    };
    try {
      if (latestUiCtx?.ui?.notify) {
        latestUiCtx.ui.notify(content, level);
      }
    } catch {
      // UI notification failure must not suppress the transient message channel.
    }
    try {
      pi.sendMessage(
        {
          customType: "delegation-ui-notice",
          content,
          display: true,
          details,
        },
        { triggerTurn: false },
      );
      return { delivered: true };
    } catch (error) {
      return { delivered: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  const envProfileDir = process.env.PI_DELEGATION_PROFILE_DIR?.trim() ?? "";
  const leaseRegistry = getSessionLeaseRegistry();
  let leaseSessionFile: string | undefined;
  let leaseIsOwner = true;

  function emitSecondaryLeaseNotice(sessionFile: string | undefined): void {
    emitUiNotice({
      title: "Session lease",
      message: `Another live process owns this session (${sessionFile ?? "unknown"}). Running in read-only secondary mode; use /${commandName} takeover to claim ownership.`,
      level: "warning",
      dedupeKey: `session-lease-secondary:${sessionFile ?? "unknown"}`,
    });
  }

  function enterSecondaryLeaseMode(snapshot: SessionLeaseSnapshot): void {
    if (leaseIsOwner || manager.isSessionWritable()) {
      leaseIsOwner = false;
      store.setSessionWritable(false);
      manager.setSessionWritable(false);
      emitSecondaryLeaseNotice(snapshot.sessionFile ?? leaseSessionFile);
      try {
        void manager.stopAll({ suspendForResume: true, reason: "suspended" });
        manager.clearResidentSupervisorTimers();
        void ipcServer.stop();
      } catch {
        // Best-effort daemon stop; never crash on lease loss.
      }
      notifySessionChanged("lease_lost", latestUiCtx, false);
      updateStatus();
    }
  }

  const leaseLostUnsubscribe = leaseRegistry.onLeaseLost((snapshot) => enterSecondaryLeaseMode(snapshot));

  function applyLeaseRole(
    snapshot: SessionLeaseSnapshot,
    ctx: ExtensionContext | undefined,
    reason: string,
    fallbackSessionFile?: string,
  ): boolean {
    leaseSessionFile = snapshot.sessionFile ?? fallbackSessionFile;
    // role "none" means there is no persistent session file to contend over
    // (diskless/in-memory sessions), which stays writable per isSessionWritable().
    leaseIsOwner = snapshot.role !== "secondary";
    const writable = leaseRegistry.isSessionWritable(leaseSessionFile);
    store.setSessionWritable(writable);
    manager.setSessionWritable(writable);
    if (!writable) {
      emitSecondaryLeaseNotice(leaseSessionFile);
      try {
        void manager.stopAll({ suspendForResume: true, reason: "suspended" });
        manager.clearResidentSupervisorTimers();
      } catch {
        // Best-effort secondary-mode daemon suppression.
      }
    }
    notifySessionChanged(reason, ctx, writable);
    return writable;
  }

  const managerOptions: ManagerOptions = {
    onUiNotice: (notice) => emitUiNotice(notice),
    degenerationJudge: createStatelessDegenerationJudge({
      getModelRegistry: () =>
        latestUiCtx?.modelRegistry as DegenerationModelRegistryLike | undefined,
    }),
    cliPath: process.env.PI_DELEGATION_CLI_PATH ?? DEFAULT_CLI_PATH,
    profileDir: envProfileDir,
    defaultTools: [],
    allowedWorkerTools: [],
    allowRootLeafWorkers: false,
    maxTotalWorkers: 24,
    sessionsRoot: resolvePersistentSessionsRoot(
      envProfileDir ? { profileDir: envProfileDir } : undefined,
    ),
    profileTools: {},
    ipcUrl: undefined,
    onParentNotice: (parent: string, text: string) => manager.injectToWorker(parent, text),
    onRootAdvisory: async (notice) => {
      pi.sendMessage(
        {
          customType: "delegation-advisory",
          content: notice.text,
          display: true,
          details: {
            caller: notice.caller,
            header: notice.header,
            urgent: notice.urgent,
            at: notice.at,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      return true;
    },
    onRootSessionReport: async (notice) => {
      pi.sendMessage(
        {
          customType: "delegation-session-report",
          content: notice.text,
          display: true,
          details: { ...notice.record },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      return true;
    },
    onTaskAborted: (notice: TaskAbortedNotice) => {
      if (notice.routedToParent) return;
      pi.sendMessage(
        {
          customType: "delegation-abort",
          content: `[Task Aborted: ${notice.worker}] task=#${notice.taskId}${notice.reason ? ` — ${notice.reason}` : ""}`,
          display: true,
          details: { ...notice },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
    onTurnSettled: async (notice: TurnSettledNotice) => {
      const routed = await manager.notifyParent(
        notice.worker,
        `[Subworker Turn Settled] ${notice.worker}${notice.taskId ? ` #${notice.taskId}` : ""} ${notice.taskStatus}: ${notice.text.slice(0, 4000)}`,
        "settled",
      );
      if (routed) return;
      pi.sendMessage(
        {
          customType: "delegation-turn",
          content: formatTurnSettledMessage(notice),
          display: true,
          details: buildTurnSettledMessageDetails(notice),
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
    onWorkerError: async (notice: WorkerErrorNotice) => {
      const parentNoticeText = notice.autoFallbackSuppressed
        ? `${[
            `[Subworker Error] ${notice.worker}${notice.task ? ` #${notice.task.taskId}` : ""}`,
            notice.suppressionMarker,
            notice.model ? `[model=${notice.model}]` : undefined,
          ]
            .filter(Boolean)
            .join(" ")}: ${notice.errorMessage} | auto-fallback suppressed (session and model preserved in place pending supervisor decision${notice.suppressionReason ? `; reason: ${notice.suppressionReason}` : ""})`
        : `[Subworker Error] ${notice.worker}${notice.task ? ` #${notice.task.taskId}` : ""}: ${notice.errorMessage}`;
      const routed = await manager.notifyParent(notice.worker, parentNoticeText, "error");
      if (routed) return;
      const tail = notice.tailLines.length
        ? `TUI tail:\n${notice.tailLines.map((line) => `  │ ${line}`).join("\n")}`
        : undefined;
      const taskPart = notice.task ? ` (task #${notice.task.taskId})` : "";
      const modelPart = notice.model ? ` [model=${notice.model}]` : "";
      const categoryPart = notice.classifiedError ? ` [${notice.classifiedError.category}]` : "";
      const markerPart =
        notice.autoFallbackSuppressed && notice.suppressionMarker
          ? ` ${notice.suppressionMarker}`
          : "";
      const cooldownNote = notice.autoFallbackSuppressed
        ? [
            `Auto-fallback suppressed${notice.suppressionMarker ? ` (${notice.suppressionMarker})` : ""}: preserving model ${notice.model ?? "current"} and session in place pending supervisor decision.`,
            notice.suppressionReason ? `Reason: ${notice.suppressionReason}` : undefined,
          ]
            .filter(Boolean)
            .join(" ")
        : notice.cooldownTriggered && notice.fallbackModel
          ? `Cooldown activated for ${notice.model}; switching to fallback ${notice.fallbackModel}.`
          : notice.cooldownTriggered
            ? `Cooldown activated for ${notice.model}; no healthy fallback model remains in the priority chain.`
            : undefined;
      const content = [
        `[Worker Error: ${notice.worker}]${taskPart}${modelPart}${categoryPart}${markerPart}`,
        notice.errorMessage,
        cooldownNote,
        tail,
        notice.autoFallbackSuppressed
          ? "Hint: Model and session are preserved in place; decide via ask_user/supervisor or use worker_model / task_steer / task_abort to proceed."
          : "Hint: Use worker_model to switch model/provider if this is a model/API error, or task_status / task_steer to inspect and recover.",
      ]
        .filter(Boolean)
        .join("\n");
      pi.sendMessage(
        {
          customType: "delegation-error",
          content,
          display: true,
          details: {
            worker: notice.worker,
            taskId: notice.task?.taskId,
            model: notice.model,
            errorMessage: notice.errorMessage,
            classifiedError: notice.classifiedError,
            cooldownTriggered: notice.cooldownTriggered,
            fallbackModel: notice.fallbackModel,
            ...(notice.autoFallbackSuppressed
              ? {
                  autoFallbackSuppressed: true,
                  ...(notice.suppressionMarker ? { suppressionMarker: notice.suppressionMarker } : {}),
                  ...(notice.suppressionReason ? { suppressionReason: notice.suppressionReason } : {}),
                }
              : {}),
            tailLines: notice.tailLines,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
    onWorkerAsk: async (ask: WorkerAskNotice) => {
      const routed = await manager.notifyParent(
        ask.worker,
        `[Subworker Question] ${ask.worker}: ${ask.question}${ask.options?.length ? ` | options: ${ask.options.join(" / ")}` : ""} | requestId=${ask.requestId}`,
        "ask",
      );
      if (routed) return;
      const optionText = ask.options?.length ? `\nOptions: ${ask.options.join(" | ")}` : "";
      const high = ask.urgency === "high" ? " [high]" : "";
      const content = [
        `[Worker Question${high}: ${ask.worker}]${ask.taskId ? ` task=#${ask.taskId}` : ""}`,
        `requestId: ${ask.requestId} (method: ${ask.method})`,
        ask.question,
        optionText,
        getMessages().index.askUserHint,
      ]
        .filter(Boolean)
        .join("\n");
      pi.sendMessage(
        {
          customType: "delegation-ask",
          content,
          display: true,
          details: {
            requestId: ask.requestId,
            worker: ask.worker,
            taskId: ask.taskId,
            question: ask.question,
            options: ask.options,
            urgency: ask.urgency,
            method: ask.method,
            requestedAt: ask.requestedAt,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
  };

  const manager = new WorkerManager(store, managerOptions);
  const ipcServer = new DelegationIpcServer(
    (token) => manager.resolveIpcCaller(token),
    (caller, action, args, signal) => manager.dispatchIpc(caller, action, args, signal),
  );

  function getRootActor(): string {
    return manager.getRootActor();
  }

  function computePanelData(): {
    summary: ReturnType<typeof manager.getStatusSummary>;
    workers: ReturnType<typeof manager.getPanelEntries>;
    expanded: boolean;
    tailLines: number;
    maxVisibleRows: number;
    rootActor: string;
    rootBusy: boolean;
    rootModel: string | undefined;
    rootThinkingLevel: string | undefined;
    activeSessionTarget: string;
    suppressed: boolean;
    pauseState?: PauseStateSnapshot;
    frozenWaiters?: ReadonlySet<string>;
    staggeringWaiters?: ReadonlySet<string>;
  } {
    const rootActor = getRootActor();
    const activeTarget = activeSessionTarget ?? rootActor;
    const pauseState = pauseSnapshotForUi();
    const waiterSets = frozenWaiterSets();
    return {
      summary: manager.getStatusSummary(),
      workers: manager.getPanelEntries(liveTailLines),
      expanded: livePanelExpanded,
      tailLines: liveTailLines,
      maxVisibleRows: liveMaxVisibleRows,
      rootActor,
      rootBusy,
      rootModel,
      rootThinkingLevel,
      activeSessionTarget: activeTarget,
      suppressed: fullscreenOpen,
      pauseState,
      frozenWaiters: waiterSets.frozen,
      staggeringWaiters: waiterSets.staggering,
    };
  }

  function getPanelData(): ReturnType<typeof computePanelData> {
    if (panelDataMemo && panelDataMemo.version === panelDataVersion) {
      return panelDataMemo.value;
    }
    const value = computePanelData();
    panelDataMemo = { version: panelDataVersion, value };
    if (!panelDataResetScheduled) {
      panelDataResetScheduled = true;
      queueMicrotask(() => {
        panelDataResetScheduled = false;
        panelDataMemo = undefined;
      });
    }
    return value;
  }

  const notifyHoldQueueChanged = () => {
    for (const listener of [...holdQueueListeners]) {
      try {
        listener();
      } catch {
        // Best-effort hold-queue listener notification.
      }
    }
    activeTreeTui?.requestRender();
  };

  const readMainEditorText = (ctx?: ExtensionContext): string => {
    if (typeof ctx?.ui?.getEditorText === "function") return ctx.ui.getEditorText() ?? "";
    return activeEditor?.getText?.() ?? "";
  };

  const writeMainEditorText = (text: string, ctx?: ExtensionContext): void => {
    if (typeof ctx?.ui?.setEditorText === "function") {
      ctx.ui.setEditorText(text);
    } else if (activeEditor && typeof activeEditor.setText === "function") {
      activeEditor.setText(text);
    }
  };

  const replayHoldQueueFromBranch = (ctx?: ExtensionContext): void => {
    holdQueue.length = 0;
    stagedConsume = undefined;
    const branch = ctx?.sessionManager?.getBranch?.() ?? [];
    for (const entry of branch) {
      if (!entry || entry.type !== "custom" || entry.customType !== HOLD_QUEUE_ENTRY_TYPE) continue;
      const data = entry.data as Record<string, unknown> | undefined;
      if (!data || typeof data.op !== "string") continue;
      if (data.op === "push" && typeof data.text === "string" && data.text.length > 0) {
        holdQueue.push(data.text);
      } else if (data.op === "pop") {
        holdQueue.pop();
      } else if (data.op === "clear") {
        holdQueue.length = 0;
      } else if (data.op === "consume") {
        if (
          typeof data.count === "number" &&
          Number.isInteger(data.count) &&
          data.count > 0
        ) {
          holdQueue.splice(0, data.count);
        } else {
          holdQueue.length = 0;
        }
      }
    }
    notifyHoldQueueChanged();
  };

  const detachHoldQueueInputListener = (): void => {
    unsubscribeHoldQueueInput?.();
    unsubscribeHoldQueueInput = undefined;
    holdQueueInputTui = undefined;
  };

  const attachHoldQueueInputListener = (tui: TUI): void => {
    if (typeof tui?.addInputListener !== "function") return;
    if (holdQueueInputTui === tui && unsubscribeHoldQueueInput) return;
    detachHoldQueueInputListener();
    holdQueueInputTui = tui;
    unsubscribeHoldQueueInput = tui.addInputListener((data) => {
      if (
        hostDisposed ||
        fullscreenOpen ||
        modelMixerOpen ||
        !leaseIsOwner ||
        !manager.isSessionWritable() ||
        !matchesHoldQueueKey(data)
      ) {
        return undefined;
      }
      const activeCtx = latestUiCtx;
      if (!activeCtx) return undefined;
      pushHoldQueueItem(readMainEditorText(activeCtx), activeCtx, true);
      return { consume: true };
    });
  };

  const HOLD_QUEUE_WIDGET_MAX_ITEMS = 8;

  const ensureHoldQueueWidget = (ctx?: ExtensionContext): void => {
    const activeCtx = ctx ?? latestUiCtx;
    if (!activeCtx || !activeCtx.hasUI || activeCtx.mode !== "tui") return;
    if (holdQueueWidgetMounted || typeof activeCtx.ui?.setWidget !== "function") return;
    holdQueueWidgetMounted = true;
    activeCtx.ui.setWidget(
      HOLD_QUEUE_WIDGET_ID,
      (tui, theme) => {
        attachHoldQueueInputListener(tui);
        const listener = () => {
          tui.requestRender();
        };
        holdQueueListeners.add(listener);
        return {
          render: (width: number) => {
            if (fullscreenOpen || holdQueue.length === 0) return [];
            const safeWidth = Math.max(16, Math.floor(width));
            const header = theme.fg(
              "warning",
              `⏸ Hold Queue (${holdQueue.length}) — prepends to next interactive prompt (/hold pop|clear|list)`,
            );
            const lines = [truncateToWidth(header, safeWidth)];
            const visibleCount = Math.min(holdQueue.length, HOLD_QUEUE_WIDGET_MAX_ITEMS);
            for (let i = 0; i < visibleCount; i += 1) {
              const summary = sanitizeInlinePreview(holdQueue[i], Math.max(16, safeWidth - 6));
              lines.push(truncateToWidth(theme.fg("dim", `  ${i + 1}. ${summary}`), safeWidth));
            }
            const remaining = holdQueue.length - visibleCount;
            if (remaining > 0) {
              lines.push(truncateToWidth(theme.fg("dim", `  … (+${remaining} more)`), safeWidth));
            }
            return lines;
          },
          invalidate() {},
          dispose() {
            holdQueueListeners.delete(listener);
            if (holdQueueInputTui === tui) detachHoldQueueInputListener();
          },
        };
      },
      { placement: "aboveEditor" },
    );
  };

  const pushHoldQueueItem = (rawText: string, ctx: ExtensionContext, clearEditor: boolean): void => {
    if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
      ctx.ui.notify(
        "Hold queue only accepts entries while idle (draft preserved). Try again after streaming finishes.",
        "warning",
      );
      return;
    }
    if (!rawText.trim()) {
      ctx.ui.notify("Nothing to hold: input text is empty.", "info");
      return;
    }
    holdQueue.push(rawText);
    pi.appendEntry(HOLD_QUEUE_ENTRY_TYPE, { op: "push", text: rawText, at: Date.now() });
    if (clearEditor) writeMainEditorText("", ctx);
    ensureHoldQueueWidget(ctx);
    notifyHoldQueueChanged();
    const preview = sanitizeInlinePreview(rawText, 64);
    ctx.ui.notify(`Held (${holdQueue.length}): ${preview}`, "info");
  };

  function computeTreeActive(): boolean {
    const summary = manager.getStatusSummary();
    if (!summary.enabled) return false;
    const rootActor = getRootActor();
    const activeTarget = activeSessionTarget ?? rootActor;
    if (activeTarget !== rootActor) return true;
    return manager.getPanelEntries(1).some((entry) => !isDiscardedLifecycle(entry.binding.lifecycle));
  }

  function focusHostTree(target?: string): void {
    if (activeTreeWidget && activeTreeTui && activeTreeWidget.focusFirst(target ?? getRootActor())) {
      activeTreeTui.setFocus(activeTreeWidget);
    }
  }

  function closeSessionViewToRoot(restoreFocus: boolean): void {
    if (activeFullscreenDone) {
      const done = activeFullscreenDone;
      activeFullscreenDone = undefined;
      fullscreenOpen = false;
      activeSessionTarget = getRootActor();
      done();
    } else {
      fullscreenOpen = false;
      activeSessionTarget = getRootActor();
    }
    if (restoreFocus) {
      restoreHostTreeFocus = true;
      emitPanelUpdate();
      focusHostTree(getRootActor());
    } else {
      restoreHostTreeFocus = false;
      emitPanelUpdate();
    }
  }

  async function openChildSessionView(target: string, ctx: ExtensionContext): Promise<void> {
    const rootActor = getRootActor();
    if (target === rootActor || !delegationModeEnabled) {
      closeSessionViewToRoot(true);
      return;
    }
    if (fullscreenOpen && activeSessionTarget === target) return;
    activeSessionTarget = target;
    fullscreenOpen = true;
    emitPanelUpdate();
    let suspension: SuspendedHostRender | undefined;
    try {
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) => {
          attachTerminalInputObserver(tui);
          const currentSuspension = suspendInactiveHostRender(tui, {
            anchorComponents: activeHostEditor ? [activeHostEditor] : [],
          });
          suspension = currentSuspension;
          activeFullscreenDone = done;
          return createSessionFullscreenComponent(tui, theme, done, {
            initialTarget: target,
            getRootActor,
            getRootStatus: () => ({ busy: rootBusy, model: rootModel, thinkingLevel: rootThinkingLevel }),
            getEntries: () => manager.getPanelEntries(40),
            getTreeData: () => ({ ...getPanelData(), expanded: true, suppressed: false }),
            getActiveTarget: () => activeSessionTarget ?? getRootActor(),
            setActiveTarget: (next) => {
              activeSessionTarget = next;
              emitPanelUpdate();
            },
            onSwitchToRoot: () => {
              restoreHostTreeFocus = true;
              activeSessionTarget = getRootActor();
            },
            onReturnFocus: () => {
              // Return focus from the tree to the active child Editor is handled inside the fullscreen component.
            },
            onDirectSteer: (workerName, instruction) => manager.directSteer(workerName, instruction),
            onAbort: (taskId) => manager.abort(taskId, { reason: "user Ctrl+C", caller: "tui" }),
            onOpenModelMixer: () => triggerModelMixer(latestUiCtx ?? ctx),
            loadHistory: (workerName) => manager.history(workerName, { limit: 40, tail: true }),
            subscribe: subscribePanel,
            shortcutKey: mountedPolicy?.shortcut,
            suspension: currentSuspension,
          });
        },
      );
    } finally {
      suspension?.restore();
    }
    fullscreenOpen = false;
    activeFullscreenDone = undefined;
    activeSessionTarget = getRootActor();
    emitPanelUpdate();
    if (restoreHostTreeFocus) {
      restoreHostTreeFocus = false;
      focusHostTree(getRootActor());
    }
  }

  function updateStatus(ctx?: ExtensionContext): void {
    invalidatePanelDataCache();
    const activeCtx = ctx ?? latestUiCtx;
    if (ctx) latestUiCtx = ctx;
    if (!activeCtx || !activeCtx.hasUI) return;

    const rootActor = getRootActor();
    if (!activeSessionTarget || activeSessionTarget === rootActor && fullscreenOpen) {
      activeSessionTarget = rootActor;
    }
    if (typeof activeCtx.isIdle === "function") {
      syncRootBusy(activeCtx);
    }
    rootModel = activeCtx.model?.id ?? rootModel;
    const piThinking = readHostThinkingLevel(pi);
    if (piThinking) rootThinkingLevel = piThinking;

    const summary = manager.getStatusSummary();
    const pauseState = pauseSnapshotForUi() ?? stwController?.getPauseState();
    const pauseBanner = formatPauseBanner(pauseState);
    if (pauseBanner) summary.pauseBanner = pauseBanner;
    const footerStatus = formatDelegationFooterStatus(
      summary,
      livePanelExpanded,
      activeCtx.ui.theme,
      pauseState,
    );
    activeCtx.ui.setStatus("delegation", footerStatus);
    ensureHoldQueueWidget(activeCtx);

    if (!summary.enabled) {
      if (fullscreenOpen) closeSessionViewToRoot(false);
      detachTerminalInputObserver();
      disposeActiveEditors();
      activeCtx.ui.setWidget("delegation-active-session", undefined);
      sessionViewWidgetMounted = false;
      activeCtx.ui.setWidget("delegation", undefined);
      widgetMountedForTui = false;
      activeTreeWidget = undefined;
      if (editorMountedForTui && typeof activeCtx.ui.setEditorComponent === "function") {
        activeCtx.ui.setEditorComponent(undefined);
      }
      editorMountedForTui = false;
      activeEditor = undefined;
      activeHostEditor = undefined;
      emitPanelUpdate();
      return;
    }

    if (activeCtx.mode === "tui") {
      const viewingChild = fullscreenOpen && activeSessionTarget !== rootActor;
      const showRootIdentity = !viewingChild && computeTreeActive();
      if (showRootIdentity && !sessionViewWidgetMounted) {
        sessionViewWidgetMounted = true;
        activeCtx.ui.setWidget(
          "delegation-active-session",
          (tui, theme) => ({
            render: (width: number) => {
              const data = getPanelData();
              const root = data.rootActor;
              const status = data.rootBusy ? "streaming" : "idle";
              const model = data.rootModel
                ? data.rootModel.slice(data.rootModel.lastIndexOf("/") + 1)
                : "default";
              const thinking = data.rootThinkingLevel ?? "default";
              const combinedBanner =
                [formatPauseBanner(data.pauseState), formatStopBanner(data.workers)]
                  .filter(Boolean)
                  .join(" · ") || undefined;
              const line = renderSessionIdentityLine(
                root,
                root,
                status,
                theme,
                `${model}:${thinking}`,
                combinedBanner,
              );
              return [truncateToWidth(line, Math.max(24, width))];
            },
            invalidate() {},
          }),
          { placement: "aboveEditor" },
        );
      } else if (!showRootIdentity && sessionViewWidgetMounted) {
        sessionViewWidgetMounted = false;
        activeCtx.ui.setWidget("delegation-active-session", undefined);
      }

      // Mount after the identity widget so extensionWidgetsAbove keeps the same
      // order in both root and child full-screen views: identity above, then
      // Pending prune directly above the input box.
      if (!pendingNoticeWidgetMounted) {
        pendingNoticeWidgetMounted = true;
        activeCtx.ui.setWidget(
          "delegation-pending-prune",
          (tui, theme) => {
            const unsubscribe = getBridgeSpiRegistry().subscribePendingPseudoCompactNotice(() => {
              tui.requestRender();
            });
            return {
              render: (width: number) => {
                if (fullscreenOpen) return [];
                const line = formatPendingPseudoCompactAboveEditor(
                  getBridgeSpiRegistry().getPendingPseudoCompactNotice(),
                  theme,
                );
                return line !== undefined
                  ? [truncateToWidth(line, Math.max(1, Math.floor(width)))]
                  : [];
              },
              invalidate() {},
              dispose() {
                unsubscribe();
              },
            };
          },
          { placement: "aboveEditor" },
        );
      }

      if (!widgetMountedForTui) {
        widgetMountedForTui = true;
        activeCtx.ui.setWidget(
          "delegation",
          (tui, theme) => {
            activeTreeTui = tui;
            attachTerminalInputObserver(tui);
            const widget = createDelegationLiveWidget(
              tui,
              theme,
              getPanelData,
              subscribePanel,
              {
                onSelectSession: (target) => {
                  if (target === getRootActor()) {
                    activeSessionTarget = getRootActor();
                    focusHostTree(getRootActor());
                    return;
                  }
                  void openChildSessionView(target, latestUiCtx ?? activeCtx);
                },
                onReturnFocus: () => {
                  if (activeTreeTui && activeEditor) {
                    activeTreeTui.setFocus(activeEditor);
                  }
                },
              },
            );
            activeTreeWidget = widget;
            return widget;
          },
          { placement: "belowEditor" },
        );
      }
      if (!editorMountedForTui && typeof activeCtx.ui.setEditorComponent === "function") {
        editorMountedForTui = true;
        activeCtx.ui.setEditorComponent((tui, theme, keybindings) => {
          activeTreeTui = tui;
          attachTerminalInputObserver(tui);
          const editor = new DelegationCustomEditor(tui, theme, keybindings, {
            canFocusTree: () => Boolean(delegationModeEnabled && !fullscreenOpen && activeTreeWidget?.hasActiveNodes()),
            focusTree: () => {
              if (activeTreeTui && activeTreeWidget && activeTreeWidget.focusFirst(activeSessionTarget ?? getRootActor())) {
                activeTreeTui.setFocus(activeTreeWidget);
              }
            },
            onBeforeSubmit: (text) => handleStreamingSafeSubmit(text, activeCtx),
          });
          activeEditor = editor;
          activeHostEditor = editor;
          return editor;
        });
      }
      if (activeTreeWidget?.focused && !activeTreeWidget.hasVisibleNodes()) {
        activeTreeWidget.blur();
        if (activeTreeTui && activeEditor) activeTreeTui.setFocus(activeEditor);
      }
      activeTreeWidget?.invalidate();
      emitPanelUpdate();
      return;
    }

    const entries = manager
      .getPanelEntries(liveTailLines)
      .filter((entry) => !isDiscardedLifecycle(entry.binding.lifecycle));
    if (entries.length === 0) {
      activeCtx.ui.setWidget("delegation", undefined);
      emitPanelUpdate();
      return;
    }
    const updated = formatStatusTimestamp(summary.latestUpdatedAt);
    const lines = [
      `Delegation ON (e${summary.epoch}) | active: ${summary.active} | pending-idle: ${summary.pendingIdle} | idle: ${summary.completeIdle} | updated: ${updated}`,
      ...entries.flatMap((entry) => {
        if (entry.binding.status === "offline") {
          const preview = sanitizeInlinePreview(entry.binding.lastMessagePreview, 120);
          return [`  ${entry.binding.name}: offline(suspended)${preview ? ` · ${preview}` : ""}`];
        }
        const head = `  ${entry.binding.name}: ${entry.binding.status} (${entry.live.activity})`;
        if (!livePanelExpanded) return [head];
        return [head, ...entry.live.lines.slice(-liveTailLines).map((line) => `    | ${line}`)];
      }),
    ];
    activeCtx.ui.setWidget("delegation", lines, { placement: "belowEditor" });
    emitPanelUpdate();
  }

  async function applyModeState(ctx: ExtensionContext): Promise<void> {
    const mode = store.getMode();
    delegationModeEnabled = mode.enabled && !mode.deleted;
    toolsBeforeDelegation = mode.toolsBeforeDelegation;
    if (delegationModeEnabled) {
      managerOptions.ipcUrl = await ipcServer.start();
      pi.setActiveTools(frontstageTools);
    } else {
      await ipcServer.stop();
    }
    updateStatus(ctx);
  }

  function resolveFrontstagePromptPath(policy?: ModePolicy): string | undefined {
    if (!policy) return undefined;
    const configured = policy.frontstagePromptFile?.trim();
    if (configured) {
      if (isAbsolute(configured)) return configured;
      return policy.profileDir ? join(policy.profileDir, configured) : resolve(configured);
    }
    if (policy.profileDir?.trim()) {
      return join(policy.profileDir, "proxy.md");
    }
    return undefined;
  }

  /**
   * Resolve the proxy role system prompt via the optional SPI hook first.
   * `{ content }` is returned inline; `{ filePath }` / `string` is treated as a path.
   * `undefined` preserves the legacy `frontstagePromptFile` / `proxy.md` chain.
   */
  function resolveProxyPromptFromPolicy(
    policy?: ModePolicy,
  ): { content?: string; filePath?: string } | undefined {
    if (!policy?.resolveSystemPrompt) return undefined;
    let resolved: ReturnType<NonNullable<ModePolicy["resolveSystemPrompt"]>>;
    try {
      resolved = policy.resolveSystemPrompt({
        profile: "proxy",
        backend: policy.defaultBackend ?? "pi-rpc",
        workerName: "proxy",
        profileDir: policy.profileDir,
        ...(manager.getRuntimePaths().policySnapshotDir
          ? { snapshotDir: manager.getRuntimePaths().policySnapshotDir }
          : {}),
        readOnly: false,
        tools: frontstageTools,
      });
    } catch {
      return undefined;
    }
    if (typeof resolved === "string") {
      const trimmed = resolved.trim();
      return trimmed ? { filePath: trimmed } : undefined;
    }
    if (resolved && typeof resolved === "object") {
      if (typeof resolved.content === "string" && resolved.content.trim()) {
        return { content: resolved.content };
      }
      if (typeof resolved.filePath === "string" && resolved.filePath.trim()) {
        return { filePath: resolved.filePath.trim() };
      }
    }
    return undefined;
  }

  function loadProxyInstructionsSync(policy?: ModePolicy): void {
    const fallback = policy?.fallbackFrontstageInstructions ?? currentFallbackInstructions;
    const fromPolicy = resolveProxyPromptFromPolicy(policy);
    if (fromPolicy?.content !== undefined) {
      proxyInstructions = fromPolicy.content;
      return;
    }
    const promptPath = fromPolicy?.filePath ?? resolveFrontstagePromptPath(policy);
    if (!promptPath) {
      proxyInstructions = fallback;
      return;
    }
    try {
      const resolvedPath = fromPolicy?.filePath
        ? promptPath
        : resolveFrontstagePromptPath(policy);
      proxyInstructions = readFileSync(resolvedPath!, "utf8");
    } catch {
      proxyInstructions = fallback;
    }
  }

  async function loadProxyInstructions(policy?: ModePolicy): Promise<void> {
    const fallback = policy?.fallbackFrontstageInstructions ?? currentFallbackInstructions;
    const fromPolicy = resolveProxyPromptFromPolicy(policy);
    if (fromPolicy?.content !== undefined) {
      proxyInstructions = fromPolicy.content;
      return;
    }
    const promptPath = fromPolicy?.filePath ?? resolveFrontstagePromptPath(policy);
    if (!promptPath) {
      proxyInstructions = fallback;
      return;
    }
    try {
      proxyInstructions = await readFile(promptPath, "utf8");
    } catch {
      proxyInstructions = fallback;
    }
  }

  async function resumeWorkers(ctx: ExtensionContext): Promise<void> {
    const bindings = manager.listWorkerBindings();
    const { eligible, archived, manualSuspended, idleSuspended } = classifyResumeEligibility(bindings, {
      limits: manager.getTopologyLimits(),
      allowRootLeafWorkers: manager.getAllowRootLeafWorkers(),
      topology: manager.getTopology(),
    });
    manager.archiveResumeIncompatibleWorkers(archived);

    let resumed = 0;
    let failed = 0;
    for (const binding of eligible) {
      if (binding.suspendReason === "manual" || binding.suspendReason === "idle_timeout") continue;
      if (!binding.sessionFile) {
        failed += 1;
        continue;
      }
      try {
        await manager.bind(buildResumeBindOptions(binding));
        resumed += 1;
      } catch {
        failed += 1;
      }
    }
    await manager.verifyWorkers();
    ctx.ui.notify(
      `Resume summary: restored ${resumed}, skipped ${failed}, silently archived ${archived.length} incompatible historical worker(s), preserved ${manualSuspended.length} manually suspended worker(s), preserved ${idleSuspended?.length ?? 0} idle-timeout suspended worker(s). Run /delegation gc to clean historical offline records.`,
      "info",
    );
  }

  /** Auto-bind or resume resident profile nodes (policy `enabled && resident`) when delegation mode is active. */
  async function ensureResidentWorkers(ctx: ExtensionContext): Promise<void> {
    if (!delegationModeEnabled) return;
    try {
      // Explicit discard pause survives routine session_start / session_tree auto-loading.
      const statuses = manager.getResidentStatus();
      const paused = Array.isArray(statuses)
        ? statuses.some((status) => status.paused)
        : Boolean((statuses as { paused?: boolean } | undefined)?.paused);
      if (paused) return;
      await manager.ensureResidentWorkers({ cwd: ctx.cwd });
    } catch {
      // Best-effort resident auto-bind/resume; never blocks mode activation.
    }
    updateStatus(ctx);
  }

  function hasDelegationHistory(): boolean {
    const mode = store.getMode();
    return mode.epoch > 0 && !mode.deleted;
  }

  async function createFreshDelegation(ctx: ExtensionContext, verb: "created" | "renewed"): Promise<void> {
    const mode = store.getMode();
    if (verb === "renewed") await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    toolsBeforeDelegation =
      toolsBeforeDelegation ?? mode.toolsBeforeDelegation ?? pi.getActiveTools();
    const next = store.renew(toolsBeforeDelegation);
    await applyModeState(ctx);
    manager.clearResidentManualPause();
    await ensureResidentWorkers(ctx);
    ctx.ui.notify(`Delegation Mode ${verb} (epoch ${next.epoch})`, "info");
  }

  async function enterDelegation(ctx: ExtensionContext, option?: string): Promise<void> {
    if (!ensureWriteLeaseForCommand("/delegation on", ctx)) return;
    const mode = store.getMode();
    if (delegationModeEnabled && option !== "renew" && option !== "new") {
      ctx.ui.notify(`Delegation Mode already on (epoch ${mode.epoch})`, "info");
      return;
    }
    if (option === "renew" || option === "new") {
      await createFreshDelegation(ctx, "renewed");
      return;
    }
    if (option === "resume") {
      if (!hasDelegationHistory()) {
        ctx.ui.notify(
          "No resumable Delegation history on this branch. Use /delegation on to create a new one.",
          "warning",
        );
        return;
      }
      toolsBeforeDelegation =
        toolsBeforeDelegation ?? mode.toolsBeforeDelegation ?? pi.getActiveTools();
      store.setMode({ enabled: true, deleted: false, toolsBeforeDelegation });
      await applyModeState(ctx);
      manager.clearResidentManualPause();
      await resumeWorkers(ctx);
      await ensureResidentWorkers(ctx);
      updateStatus(ctx);
      return;
    }
    if (hasDelegationHistory()) {
      // M10.7.1 unified safe standby: after an ordered reload teardown the persisted
      // mode is enabled=false with cleanShutdown=true. Plain `/delegation on` must
      // reactivate that resumable state directly without forcing an extra `resume` arg.
      if (!mode.enabled && mode.cleanShutdown === true) {
        await enterDelegation(ctx, "resume");
        return;
      }
      ctx.ui.notify(
        [
          `Delegation history exists on this branch (epoch ${mode.epoch}).`,
          "Choose explicitly:",
          "  /delegation on resume",
          "  /delegation on renew",
        ].join("\n"),
        "warning",
      );
      return;
    }
    await createFreshDelegation(ctx, "created");
  }

  async function exitDelegation(ctx: ExtensionContext): Promise<void> {
    if (!ensureWriteLeaseForCommand("/delegation off", ctx)) return;
    const restore = toolsBeforeDelegation ?? store.getMode().toolsBeforeDelegation;
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    teardownPauseOnSessionSwitch(ctx, true);
    closeSessionViewToRoot(false);
    detachTerminalInputObserver();
    delegationModeEnabled = false;
    store.setMode({ enabled: false, toolsBeforeDelegation: undefined });
    await applyModeState(ctx);
    if (restore) pi.setActiveTools(restore);
    ctx.ui.notify(`Delegation Mode off (epoch ${store.getMode().epoch})`, "info");
  }

  async function deleteDelegation(ctx: ExtensionContext, confirmed: boolean): Promise<void> {
    if (!ensureWriteLeaseForCommand("/delegation delete", ctx)) return;
    const mode = store.getMode();
    const workerCount = store.listWorkers().length;

    if (!confirmed) {
      if (!ctx.hasUI) {
        ctx.ui.notify("Refusing delete without --confirm in a non-interactive session", "error");
        return;
      }
      const ok = await ctx.ui.confirm(
        "Delete Delegation state?",
        `This appends a deletion marker to the current branch (epoch ${mode.epoch}), stops ${workerCount} worker(s), and deletes the registered worker session history files.`,
      );
      if (!ok) {
        ctx.ui.notify("Delegation delete cancelled", "info");
        return;
      }
    }

    const restore = toolsBeforeDelegation ?? mode.toolsBeforeDelegation;
    await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    await ipcServer.stop();

    for (const worker of store.listWorkers()) {
      if (!worker.sessionFile) continue;
      try {
        await unlink(worker.sessionFile);
      } catch {
        // Missing or already deleted; ignore.
      }
    }
    const main = manager.getMainSession();
    const sessionsRoot = manager.getSessionsRoot();
    if (main && sessionsRoot) {
      // /delegation delete bypasses the 30m grace window entirely: remove the
      // session group and its discard ledger.
      manager.forgetDiscardLedger(Object.keys(manager.getDiscardLedger()));
      await deleteSessionGroup(sessionsRoot, main.id);
    }

    // markDeleted() calls persist() -> flushSync() -> flushLiveSync(), which clears
    // any pending live-write timer and synchronously (re)creates the root
    // <stem>.delegation-live.json sidecar with empty workers. Strip sidecars only
    // AFTER that flush; updateStatus() below is read-only and cannot recreate them.
    const deleted = store.markDeleted();
    deleteRootLiveTelemetrySidecars(main?.file);
    delegationModeEnabled = false;
    toolsBeforeDelegation = undefined;
    if (restore) pi.setActiveTools(restore);
    updateStatus(ctx);
    ctx.ui.notify(`Delegation state deleted on current branch (epoch ${deleted.epoch})`, "info");
  }

  async function gcSessions(
    ctx: ExtensionContext | undefined,
    options: WorkerGcOptions = {},
  ): Promise<DelegationGcResult> {
    // A policy may override the generic companion-directory suffixes; explicit caller
    // options take precedence. No concrete extension names are ever referenced here.
    const effectiveOptions: WorkerGcOptions = {
      ...options,
      ...(options.companionDirSuffixes === undefined && mountedPolicy?.companionDirSuffixes
        ? { companionDirSuffixes: mountedPolicy.companionDirSuffixes }
        : {}),
    };
    return runDelegationGc(ctx, manager, manager.getSessionsRoot(), effectiveOptions);
  }

  function toggleLiveExpand(ctx: ExtensionContext, arg?: string): void {
    if (!arg) {
      livePanelExpanded = !livePanelExpanded;
    } else if (arg === "on" || arg === "true") {
      livePanelExpanded = true;
    } else if (arg === "off" || arg === "false") {
      livePanelExpanded = false;
      if (activeTreeWidget?.focused && activeTreeTui && activeEditor) {
        activeTreeWidget.blur();
        activeTreeTui.setFocus(activeEditor);
      }
    } else {
      const parsed = Number.parseInt(arg, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 20) {
        liveMaxVisibleRows = parsed;
        liveTailLines = parsed;
        livePanelExpanded = true;
      } else {
        ctx.ui.notify("Usage: /delegation expand [on|off|1..20]", "warning");
        return;
      }
    }
    updateStatus(ctx);
  }

  function getResidentCommandNames(): string[] {
    const names = new Set<string>(["resident"]);
    for (const spec of Object.values(mountedPolicy?.topology.profiles ?? {})) {
      if (spec.enabled === false || spec.resident !== true) continue;
      const name = spec.residentDefaultName?.trim() || spec.id;
      if (name) names.add(name.toLowerCase());
    }
    return [...names];
  }

  async function handleDelegationInput(text: string, ctx: ExtensionContext): Promise<DelegationAction> {
    // A user command on the current session proves a same-file switch was
    // cancelled by another extension: release the reload latch so the old
    // session can persist structural state again.
    store.clearStructuralWritesSuppressionForReload(ctx.sessionManager?.getSessionFile());
    manager.setIpcWriteBlocked(false);
    const prefixMatch = text.match(/^\/\S+/);
    const args = parseArgs(prefixMatch ? text.slice(prefixMatch[0].length) : text);
    const command = args[0] ?? "help";
    const rest = args.slice(1);

    if (getResidentCommandNames().includes(command)) {
      const action = rest[0];
      if (action === "restart" || action === "reset" || action === "status") {
        try {
          const target = rest[1];
          if (action === "status") {
            const status = manager.getResidentStatus(target);
            const lines = Array.isArray(status) ? status : status ? [status] : [];
            ctx.ui.notify(
              lines.length
                ? lines
                    .map(
                      (item) =>
                        `${item.worker}: active=${item.active} paused=${item.paused} circuitOpen=${item.circuitOpen} cooldownRemainingMs=${item.circuitCooldownRemainingMs} backoffLevel=${item.backoffLevel}${item.sessionFile ? ` session=${item.sessionFile}` : ""}`,
                    )
                    .join("\n")
                : "Resident worker not found.",
              "info",
            );
          } else {
            const status =
              action === "restart"
                ? await manager.restartResident(target)
                : await manager.resetResident(target);
            ctx.ui.notify(
              status
                ? `${action === "restart" ? "Restarted" : "Reset"} resident ${status.worker}: active=${status.active}${status.sessionFile ? ` session=${status.sessionFile}` : ""}`
                : "Resident worker not found.",
              status ? "info" : "warning",
            );
          }
          updateStatus(ctx);
        } catch (error) {
          ctx.ui.notify(
            `Resident ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      return {
        kind: "transform",
        text: `Usage: /${commandName} ${command} restart|reset|status [worker]`,
      };
    }

    switch (command) {
      case "on":
        await enterDelegation(ctx, rest[0]);
        return { kind: "handled" };
      case "off":
        await exitDelegation(ctx);
        return { kind: "handled" };
      case "renew":
        await enterDelegation(ctx, "renew");
        return { kind: "handled" };
      case "resume":
        await enterDelegation(ctx, "resume");
        return { kind: "handled" };
      case "freeze":
      case "pause": {
        const action = rest[0]?.toLowerCase();
        if (action === "on" || action === "off" || action === "toggle" || action === "status") {
          await handleFreezeCommand(action, rest[1], ctx);
        } else {
          await handleFreezeCommand("on", rest[0], ctx);
        }
        return { kind: "handled" };
      }
      case "unfreeze":
        await handleFreezeCommand("off", rest[0], ctx);
        return { kind: "handled" };
      case "stop": {
        const sub = rest[0]?.toLowerCase();
        if (rest.length > 1 || (sub !== undefined && sub !== "soft" && sub !== "force" && sub !== "clear")) {
          ctx.ui.notify(`Usage: /${commandName} stop [force|clear]`, "warning");
          return { kind: "handled" };
        }
        await handleStopCommand(sub === "force" ? "force" : sub === "clear" ? "clear" : "soft", ctx);
        return { kind: "handled" };
      }
      case "status": {
        store.flushSync();
        store.load(ctx);
        manager.applyPersistedFallbackOverrides();
        const lines = await manager.status(rest[0]);
        const mode = store.getMode();
        const all = [
          `delegation: ${mode.enabled ? "on" : "off"} | epoch=${mode.epoch} | deleted=${Boolean(mode.deleted)}`,
          ...lines,
        ];
        updateStatus(ctx);
        ctx.ui.notify(all.join("\n"), "info");
        return { kind: "handled" };
      }
      case "errors": {
        parseErrorRulesCommand(rest, ctx, manager, commandName, () => leaseIsOwner && manager.isSessionWritable());
        return { kind: "handled" };
      }
      case "takeover": {
        const target = leaseSessionFile ?? ctx.sessionManager?.getSessionFile?.();
        if (!target) {
          ctx.ui.notify("Session takeover unavailable: no persistent session file.", "warning");
          return { kind: "handled" };
        }
        try {
          const snapshot = leaseRegistry.takeoverLease(target);
          leaseSessionFile = snapshot.sessionFile ?? target;
          leaseIsOwner = snapshot.role === "owner";
          store.setSessionWritable(true);
          manager.setSessionWritable(true);
          notifySessionChanged("takeover", ctx, true);
          await applyModeState(ctx);
          await ensureResidentWorkers(ctx);
          updateStatus(ctx);
          emitUiNotice({
            title: "Session lease",
            message: `Session ownership taken over (ownerPid=${snapshot.ownerPid ?? "?"}).`,
            level: "info",
            dedupeKey: `session-lease-takeover:${leaseSessionFile}`,
          });
          ctx.ui.notify(
            `Session lease taken over (ownerPid=${snapshot.ownerPid ?? "?"}, nonce=${snapshot.ownerNonce?.slice(0, 8) ?? "?"}).`,
            "info",
          );
        } catch (error) {
          ctx.ui.notify(
            `Session takeover failed: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "expand":
        toggleLiveExpand(ctx, rest[0]);
        return { kind: "handled" };
      case "history": {
        const workerName = rest[0];
        if (!workerName) {
          ctx.ui.notify("Usage: /delegation history <worker> [limit=20 offset=0 since=... role=assistant onlyErrors includeTools]", "warning");
          return { kind: "handled" };
        }
        try {
          const options = parseKeyValueArgs(rest.slice(1));
          const flags = new Set(rest.slice(1));
          const lines = await loadHistoryText(manager, workerName, options, flags);
          ctx.ui.notify(lines.join("\n"), "info");
        } catch (error) {
          ctx.ui.notify(
            `Failed to read history for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "delete":
        await deleteDelegation(ctx, rest.includes("--confirm"));
        return { kind: "handled" };
      case "gc": {
        try {
          const gcOptions = parseDelegationGcArgs(rest);
          const result = await gcSessions(ctx, gcOptions);
          ctx.ui.notify(formatDelegationGcResult(result), "info");
        } catch (error) {
          ctx.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "bind": {
        if (!delegationModeEnabled) {
          ctx.ui.notify("Run /delegation on first", "warning");
          return { kind: "handled" };
        }
        const options = parseKeyValueArgs(rest);
        const name = options.name;
        if (!name) {
          ctx.ui.notify("Missing name. Example: /delegation bind name=code-worker", "error");
          return { kind: "handled" };
        }
        const rawThinking = options.thinking ?? options.thinkingLevel;
        let thinkingLevel: WorkerThinkingLevel | undefined;
        if (rawThinking) {
          const normalizedThinking = rawThinking.toLowerCase() as WorkerThinkingLevel;
          if (!VALID_THINKING_LEVELS.has(normalizedThinking)) {
            ctx.ui.notify(
              `Invalid thinking level "${rawThinking}". Valid: ${[...VALID_THINKING_LEVELS].join(", ")}`,
              "error",
            );
            return { kind: "handled" };
          }
          thinkingLevel = normalizedThinking;
        }
        try {
          const bindParent = options.parent ?? manager.getRootActor();
          const resolvedProfileDir = options.profileDir ?? mountedPolicy?.profileDir ?? envProfileDir;
          const binding = await manager.bind({
            name,
            cwd: options.cwd ?? ctx.cwd,
            ...(options.cliPath ? { cliPath: options.cliPath } : {}),
            ...(resolvedProfileDir ? { profileDir: resolvedProfileDir } : {}),
            sessionFile: options.session,
            tools: options.tools
              ? options.tools.split(",").map((tool) => tool.trim()).filter(Boolean)
              : undefined,
            model: options.model,
            thinkingLevel,
            ...(options.timeout ? { timeout: options.timeout } : {}),
            parent: bindParent,
            ...(options.backend ? { backend: options.backend } : {}),
            ...(options.profile ? { profile: options.profile } : {}),
          });
          const modelTag = binding.model
            ? ` [${binding.model}${binding.thinkingLevel ? `:${binding.thinkingLevel}` : ""}]`
            : "";
          ctx.ui.notify(`Worker ${binding.name} bound (${binding.status})${modelTag}`, "info");
          updateStatus(ctx);
        } catch (error) {
          ctx.ui.notify(
            `Failed to bind ${name}: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "unbind": {
        const name = rest[0];
        if (!name) {
          ctx.ui.notify("Missing worker name. Usage: /delegation unbind <worker> [discard|suspend]", "error");
          return { kind: "handled" };
        }
        const rawMode = rest[1]?.toLowerCase();
        if (rawMode !== undefined && rawMode !== "discard" && rawMode !== "suspend") {
          ctx.ui.notify(`Invalid unbind mode "${rest[1]}". Expected "discard" or "suspend".`, "error");
          return { kind: "handled" };
        }
        if (rest.length > 2) {
          ctx.ui.notify("Usage: /delegation unbind <worker> [discard|suspend]", "error");
          return { kind: "handled" };
        }
        const mode = rawMode === "suspend" ? "suspend" : "discard";
        try {
          await manager.unbind(name, { caller: manager.getRootActor(), mode });
          const lifecycle = mode === "suspend" ? "suspended" : "discarded";
          ctx.ui.notify(`Worker ${name} unbound (offline(${lifecycle}))`, "info");
          updateStatus(ctx);
        } catch (error) {
          ctx.ui.notify(
            `Failed to unbind ${name}: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "discard": {
        if (rest.length === 0) {
          ctx.ui.notify("Usage: /delegation discard <worker...|all>", "warning");
          return { kind: "handled" };
        }
        const hasAll = rest.some((token) => token.toLowerCase() === "all");
        if (hasAll && rest.length > 1) {
          ctx.ui.notify('Cannot combine "all" with specific worker names.', "error");
          return { kind: "handled" };
        }
        try {
          const rootActor = manager.getRootActor();
          const result = await manager.discardWorkers(
            hasAll ? { allOffline: true, caller: rootActor } : { workers: rest, caller: rootActor },
          );
          const summary = `Discarded ${result.discarded.length} worker(s): ${result.discarded.join(", ") || "(none)"}`;
          const text = result.skipped.length ? `${summary}\nSkipped: ${result.skipped.join("; ")}` : summary;
          ctx.ui.notify(text, "info");
          updateStatus(ctx);
        } catch (error) {
          ctx.ui.notify(
            `Failed to discard workers: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "model": {
        triggerModelMixer(ctx);
        return { kind: "handled" };
      }
      case "schedule-policy": {
        void openSchedulePolicy(
          ctx,
          manager,
          () => mountedPolicy,
          () => updateStatus(ctx),
          () => leaseIsOwner && manager.isSessionWritable(),
        );
        return { kind: "handled" };
      }
      case "answer": {
        const workerName = rest[0];
        if (!workerName) {
          ctx.ui.notify("Usage: /delegation answer <worker> <answer> [requestId=<id>] [--cancel]", "warning");
          return { kind: "handled" };
        }
        const kv = parseKeyValueArgs(rest.slice(1));
        const cancel = rest.includes("--cancel") || kv.cancel === "true";
        const answer = rest
          .slice(1)
          .filter((token) => token !== "--cancel" && !/^requestId=/i.test(token) && !/^cancel=/i.test(token))
          .join(" ")
          .trim();
        if (!answer && !cancel) {
          ctx.ui.notify("Missing answer. Provide answer text or --cancel.", "warning");
          return { kind: "handled" };
        }
        try {
          const ask = await manager.answerAsk(workerName, {
            answer,
            ...(kv.requestId ? { requestId: kv.requestId } : {}),
            ...(cancel ? { cancel: true } : {}),
          });
          ctx.ui.notify(
            `${cancel ? "Cancelled" : "Answered"} ${workerName} question ${ask.requestId}: ${ask.question}`,
            "info",
          );
          updateStatus(ctx);
        } catch (error) {
          ctx.ui.notify(
            `Failed to answer ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "direct-steer": {
        const workerName = rest[0];
        const instruction = rest.slice(1).join(" ").trim();
        if (!workerName || !instruction) {
          ctx.ui.notify("Usage: /delegation direct-steer <worker> <instruction>", "warning");
          return { kind: "handled" };
        }
        try {
          const result = await manager.directSteer(workerName, instruction);
          ctx.ui.notify(
            `Direct-steer delivered to ${workerName}; memos=[${result.memoTargets.join(", ") || "none"}]`,
            "info",
          );
          updateStatus(ctx);
        } catch (error) {
          ctx.ui.notify(
            `Failed to direct-steer ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return { kind: "handled" };
      }
      case "help":
      case "--help":
      case "-h":
        ctx.ui.notify(
          formatDelegationHelp(commandName, getResidentCommandNames(), rest[0]),
          "info",
        );
        return { kind: "handled" };
      default:
        return {
          kind: "transform",
          text: `Delegation command not recognized: ${command}. Try /${commandName} help.`,
        };
    }
  }

  function getCompletionContext(): DelegationCompletionContext {
    const allWorkers = store.listWorkers();
    return {
      workers: allWorkers.map((worker) => worker.name),
      offlineWorkers: allWorkers
        .filter((worker) => worker.status === "offline")
        .map((worker) => worker.name),
      nonDiscardedWorkers: allWorkers
        .filter(
          (worker) =>
            worker.lifecycle !== "discarded" &&
            (worker.lifecycle as string | undefined) !== "retired",
        )
        .map((worker) => worker.name),
      taskIds: store
        .listTasks()
        .map((task) => task.taskId)
        .reverse(),
      askRequestIds: manager
        .getPendingAsks()
        .map((ask) => ask.requestId)
        .reverse(),
      backends: manager.getBackendRegistry().list(),
      profiles: Object.values(mountedPolicy?.topology.profiles ?? {})
        .filter((spec) => spec.enabled !== false)
        .map((spec) => ({
          id: spec.id,
          ...(spec.description ? { description: spec.description } : {}),
        })),
      commandName,
      residentNames: getResidentCommandNames(),
    };
  }

  /** Mount/refresh the process-level transient snapshot and register the singleton exit hook. */
  function syncProcRuntimeProfile(policy: ModePolicy | undefined): void {
    if (!policy) return;
    try {
      const runtime = ensureProcRuntime(process.pid);
      const snapshot = refreshPolicySnapshot(runtime.policySnapshotDir, policy);
      registerProcExitHook(runtime.procDir);
      manager.setRuntimePaths({
        procDir: runtime.procDir,
        policySnapshotDir: runtime.policySnapshotDir,
        agyPromptsDir: runtime.agyPromptsDir,
        ...(snapshot.policyConfigPath ? { policyConfigPath: snapshot.policyConfigPath } : {}),
      });
    } catch {
      // Best-effort snapshot; children fall back to persistent profile paths.
    }
  }

  /** Notify the policy that the active session group changed. */
  function notifySessionChanged(reason: string, ctx?: ExtensionContext, isOwner?: boolean): void {
    const policy = mountedPolicy;
    if (!policy?.onSessionChanged) return;
    const owner = isOwner ?? leaseIsOwner;
    const rootSessionId = ctx?.sessionManager?.getSessionId?.() ?? manager.getMainSession()?.id;
    const rootSessionFile = ctx?.sessionManager?.getSessionFile?.() ?? manager.getMainSession()?.file;
    const sessionsRoot = resolvePersistentSessionsRoot(policy);
    // Reuse the same safeToken-based path builder as the profile writer so the
    // notified group directory can never drift from the on-disk session group.
    const groupDir = sessionsRoot && rootSessionId ? sessionGroupDir(sessionsRoot, rootSessionId) : undefined;
    try {
      void policy.onSessionChanged({
        ...(rootSessionId ? { rootSessionId } : {}),
        ...(rootSessionFile ? { rootSessionFile } : {}),
        ...(groupDir ? { sessionGroupDir: groupDir } : {}),
        reason,
        isOwner: owner,
        ...(sessionsRoot ? { sessionsRoot } : {}),
      });
    } catch {
      // Policy hook failures are non-fatal.
    }
  }

  function mountRuntime(initialPolicy: ModePolicy): void {
    ensureDelegationHttpDispatcher();
    manager.onUiChange(() => updateStatus());
    unsubscribePendingPseudoCompactNotice?.();
    unsubscribePendingPseudoCompactNotice = getBridgeSpiRegistry().subscribePendingPseudoCompactNotice(
      () => {
        emitPanelUpdate();
        updateStatus();
      },
    );
    ensureStwController();
    ensureStopController();
    registerStwProviderHooks(pi, () => ensureStwController(), {
      onGateEnter: () => {
        rootWaitingAtGate += 1;
        emitPanelUpdate();
      },
      onGateExit: () => {
        rootWaitingAtGate = Math.max(0, rootWaitingAtGate - 1);
        emitPanelUpdate();
      },
    });
    pi.on("agent_start", () => {
      rootStreaming = true;
      rootStreamingObserved = true;
      rootBusy = true;
      refreshPauseState(false);
      emitPanelUpdate();
    });
    pi.on("agent_end", () => {
      rootStreaming = false;
      rootStreamingObserved = true;
      rootBusy = false;
      refreshPauseState(false);
      emitPanelUpdate();
      scheduleRootStreamingRecheck();
    });
    pi.on("agent_settled", () => {
      if (!rootStreaming) return;
      rootStreaming = false;
      rootStreamingObserved = true;
      rootBusy = false;
      refreshPauseState(false);
      emitPanelUpdate();
      scheduleRootStreamingRecheck();
    });
    pi.on("turn_start", () => {
      rootStreaming = true;
      rootStreamingObserved = true;
      rootBusy = true;
      emitPanelUpdate();
    });
    pi.on("message_start", (event) => {
      if (event.message.role === "assistant" && !rootStreaming) {
        rootStreaming = true;
        rootStreamingObserved = true;
        rootBusy = true;
        emitPanelUpdate();
      }
    });

    pi.on("session_start", async (event, ctx) => {
      ensureDelegationHttpDispatcher();
      resetRootStreaming();
      rootWaitingAtGate = 0;
      disposePauseMonitor();
      // New runtime is live: release the IPC barrier and the persistent reload latch.
      stoppedForSameFileResume = false;
      manager.setIpcWriteBlocked(false);
      store.resetStructuralWritesSuppression();
      latestUiCtx = ctx;
      widgetMountedForTui = false;
      editorMountedForTui = false;
      sessionViewWidgetMounted = false;
      fullscreenOpen = false;
      activeFullscreenDone = undefined;
      restoreHostTreeFocus = false;
      activeSessionTarget = undefined;
      rootBusy = false;
      rootModel = undefined;
      rootThinkingLevel = undefined;
      activeTreeTui = undefined;
      activeTreeWidget = undefined;
      activeEditor = undefined;
      if (ctx.hasUI && typeof ctx.ui?.setWidget === "function") {
        ctx.ui.setWidget("delegation-active-session", undefined);
        if (pendingNoticeWidgetMounted) {
          pendingNoticeWidgetMounted = false;
          ctx.ui.setWidget("delegation-pending-prune", undefined);
        }
        detachHoldQueueInputListener();
        if (holdQueueWidgetMounted) {
          holdQueueWidgetMounted = false;
          ctx.ui.setWidget(HOLD_QUEUE_WIDGET_ID, undefined);
        }
      }
      // Re-create the transient snapshot cleanly on each session start in this process.
      // Done before proxy prompt resolution so resolveSystemPrompt sees the fresh snapshotDir.
      syncProcRuntimeProfile(mountedPolicy);
      await loadProxyInstructions(mountedPolicy);
      store.load(ctx);
      manager.applyPersistedFallbackOverrides();
      replayHoldQueueFromBranch(ctx);
      ensureHoldQueueWidget(ctx);
      const rootSessionId = ctx.sessionManager.getSessionId();
      const rootSessionFile = ctx.sessionManager.getSessionFile();
      manager.setMainSession(rootSessionId, rootSessionFile);
      // Acquire the single-owner lease before any host-side writes or resident launch.
      const leaseSnapshot = leaseRegistry.acquireLease(rootSessionFile ?? "");
      const writable = applyLeaseRole(
        leaseSnapshot,
        ctx,
        event.reason === "fork" ? "fork" : "start",
        rootSessionFile,
      );
      ensureStwController(ctx);
      ensureStopController(ctx);
      refreshPauseState(false);
      const sessionsRoot = mountedPolicy ? resolvePersistentSessionsRoot(mountedPolicy) : manager.getSessionsRoot();
      if (writable && sessionsRoot && rootSessionId) {
        writeSessionProfile(sessionsRoot, rootSessionId, rootSessionFile, process.pid);
      }
      // Lazy async orphan sweep: 500ms, unref'd so it never keeps the process alive.
      // Secondary sessions never sweep historical or orphan files.
      const sweepTimer = setTimeout(() => {
        if (!writable) return;
        void runStartupOrphanSweep({
          ...(sessionsRoot ? { sessionsRoot } : {}),
          activeParentSessionId: rootSessionId,
          legacySessionsDirs: mountedPolicy?.legacySessionsDirs,
        }).catch(() => {
          // Best-effort lazy sweep.
        });
      }, 500);
      sweepTimer.unref?.();

      if (event.reason === "fork" && writable) {
        await manager.resetForFork();
        await applyModeState(ctx);
      } else {
        const modeBeforeStart = store.getMode();
        const hasPriorState = modeBeforeStart.epoch > 0 && !modeBeforeStart.deleted;
        const isSamePidReload =
          hasPriorState &&
          event.reason === "reload" &&
          modeBeforeStart.lastHostPid === process.pid;
        const isCrossPidColdReentry =
          hasPriorState &&
          modeBeforeStart.lastHostPid !== undefined &&
          modeBeforeStart.lastHostPid !== process.pid;

        if (isSamePidReload && writable) {
          // M10.7.1 unified safe standby: session_shutdown(reload) already performed an
          // ordered complete teardown (0 live child processes, enabled=false,
          // offline(suspended)+suspendReason=lifecycle). Never auto-rebind after reload;
          // the user can explicitly /delegation on when ready.
          store.setMode({ enabled: false, cleanShutdown: true, onlineBeforeReload: undefined });
          await manager.verifyWorkers();
          await applyModeState(ctx);
        } else if (isCrossPidColdReentry && writable) {
          const wasUnclean = modeBeforeStart.cleanShutdown === false;
          manager.markColdReentryStandby({
            unclean: wasUnclean,
            reason: "unclean_host_exit",
          });
          store.setMode({
            enabled: false,
            lastHostPid: process.pid,
            cleanShutdown: false,
            onlineBeforeReload: undefined,
          });
          store.flushSync();
          await applyModeState(ctx);
          if (wasUnclean && ctx.hasUI) {
            ctx.ui.notify(getMessages().worker.crashDetected, "warning");
          }
        } else {
          const legacyCandidate =
            writable &&
            hasPriorState &&
            modeBeforeStart.enabled &&
            modeBeforeStart.lastHostPid === undefined &&
            event.reason !== "reload";
          const onlineBeforeVerify = legacyCandidate
            ? store
                .listWorkers()
                .filter((w) => w.lifecycle !== "discarded" && w.status !== "offline")
                .map((w) => w.name)
            : [];
          await manager.verifyWorkers(
            undefined,
            legacyCandidate ? { suppressErrorReport: true } : undefined,
          );
          const legacyLostLiveProcess =
            legacyCandidate &&
            (onlineBeforeVerify.some((name) => store.getWorker(name)?.status === "offline") ||
              store.listTasks().some((t) => {
                if (TERMINAL_STATUSES.has(t.status)) return false;
                const owner = store.getWorker(t.worker);
                return !owner || owner.status === "offline";
              }));
          if (legacyLostLiveProcess) {
            const wasUnclean = modeBeforeStart.cleanShutdown !== true;
            manager.markColdReentryStandby({
              unclean: wasUnclean,
              reason: "unclean_host_exit",
            });
            store.setMode({
              enabled: false,
              lastHostPid: process.pid,
              cleanShutdown: false,
              onlineBeforeReload: undefined,
            });
            store.flushSync();
            await applyModeState(ctx);
            if (wasUnclean && ctx.hasUI) {
              ctx.ui.notify(getMessages().worker.crashDetected, "warning");
            }
          } else {
            if (writable && hasPriorState && modeBeforeStart.lastHostPid !== process.pid) {
              store.setMode({ lastHostPid: process.pid, cleanShutdown: false });
            }
            await applyModeState(ctx);
            await ensureResidentWorkers(ctx);
          }
        }
      }

      if (ctx.hasUI && !autocompleteProviderMounted) {
        autocompleteProviderMounted = true;
        ctx.ui.addAutocompleteProvider((current) =>
          createDelegationAutocompleteWrapper(current, getCompletionContext),
        );
      }
    });

    pi.on("before_agent_start", (event) => {
      rootStreaming = true;
      rootStreamingObserved = true;
      rootBusy = true;
      emitPanelUpdate();
      // Two-phase Hold-and-Prepend commit: only consume the staged prefix once the
      // host confirms the transformed user prompt actually started an agent turn.
      // Never clear stagedConsume on non-user triggers (e.g. system/extension turns).
      if (stagedConsume && event.messageType === "user") {
        const staged = stagedConsume;
        stagedConsume = undefined;
        const prompt = (event as { prompt?: unknown }).prompt;
        const exactMatch =
          typeof prompt === "string" &&
          (prompt === staged.heldJoined || prompt.startsWith(`${staged.heldJoined}\n\n`));
        const templateExpandedMatch =
          staged.startsWithSlashTemplate &&
          typeof prompt === "string" &&
          staged.userText.length > 0 &&
          prompt.length > staged.userText.length + 2 &&
          prompt.endsWith(`\n\n${staged.userText}`);
        if (exactMatch || templateExpandedMatch) {
          const removeCount = Math.min(staged.count, holdQueue.length);
          if (removeCount > 0) {
            holdQueue.splice(0, removeCount);
            pi.appendEntry(HOLD_QUEUE_ENTRY_TYPE, {
              op: "consume",
              count: removeCount,
              at: Date.now(),
            });
            notifyHoldQueueChanged();
          }
        }
      }
      if (!delegationModeEnabled) return undefined;
      if (event.messageType === "user") {
        // A fresh user turn proves the old session is still live, so any same-file
        // switch that never reached session_start was cancelled.
        store.clearStructuralWritesSuppressionForReload();
      }
      const normalized = proxyInstructions.trim();
      if (!normalized) return undefined;
      const currentPrompt = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      if (currentPrompt.includes(normalized)) return undefined;
      const trimmedBase = currentPrompt.trimEnd();
      return {
        systemPrompt: trimmedBase ? `${trimmedBase}\n\n${normalized}` : normalized,
      };
    });

    pi.on("context", (event) => {
      // Unconditional zero-leak guarantee: UI notice display messages and any
      // legacy persisted delegation-mode-context entries are stripped from LLM
      // context even when delegation mode is disabled (live proxyInstructions are
      // projected ephemerally via before_agent_start -> systemPrompt).
      const stripped = event.messages.filter((message) => {
        if (message.role !== "custom") return true;
        const customType = (message as { customType?: string }).customType;
        return customType !== "delegation-ui-notice" && customType !== "delegation-mode-context";
      });
      if (!delegationModeEnabled) {
        return stripped.length === event.messages.length ? undefined : { messages: stripped };
      }
      const snapshotText = formatProxyControlSnapshot(
        manager.getProxyControlSnapshotInput(),
      );
      return {
        messages: [
          ...stripped,
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: snapshotText }],
            timestamp: Date.now(),
          },
        ],
      };
    });

    pi.on("tool_call", (event) => {
      if (!delegationModeEnabled) return undefined;
      if (frontstageToolsSet.has(event.toolName)) return undefined;
      return {
        block: true,
        reason: getMessages().index.delegationModeBlocked(event.toolName),
      };
    });

    pi.on("user_bash", (event) => {
      if (!delegationModeEnabled) return undefined;
      return {
        result: {
          output: getMessages().index.delegationModeBlockedShell(event.command),
          exitCode: 1,
          cancelled: true,
          truncated: false,
        },
      };
    });

    pi.on("session_before_tree", async (_event, ctx) => {
      store.clearStructuralWritesSuppressionForReload(ctx.sessionManager.getSessionFile());
      if (!delegationModeEnabled) {
        store.flushSync();
        return undefined;
      }
      const active = store.listTasks().filter((task) => !TERMINAL_STATUSES.has(task.status));
      if (active.length === 0) {
        store.flushSync();
        return undefined;
      }
      if (!ctx.hasUI) return { cancel: true };
      const ok = await ctx.ui.confirm(
        "Switch branch while delegation tasks are active?",
        `Active tasks will be stopped before switching: ${active.map((task) => task.taskId).join(", ")}`,
      );
      if (!ok) return { cancel: true };
      await manager.stopAll({ suspendForResume: true, reason: "suspended" });
      store.flushSync();
      return undefined;
    });

    pi.on("session_tree", async (_event, ctx) => {
      // A tree switch may already have changed the active file; release any
      // stale latch unconditionally so the reloaded state persists normally.
      store.clearStructuralWritesSuppressionForReload();
      store.load(ctx);
      manager.applyPersistedFallbackOverrides();
      replayHoldQueueFromBranch(ctx);
      ensureHoldQueueWidget(ctx);
      manager.setMainSession(ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile());
      teardownPauseOnSessionSwitch(ctx, true);
      resetRootStreaming();
      await manager.verifyWorkers();
      syncProcRuntimeProfile(mountedPolicy);
      notifySessionChanged("tree", ctx);
      await applyModeState(ctx);
      await ensureResidentWorkers(ctx);
    });

    pi.on("session_before_switch", async (event, ctx) => {
      // A full-screen child view must not survive a session switch/reload.
      closeSessionViewToRoot(false);
      detachTerminalInputObserver();
      // Pre-write lease self-check: detects another owner's nonce rotation before
      // any flushSync can append stale delegation-state to the session JSONL.
      leaseRegistry.isSessionWritable(leaseSessionFile ?? ctx.sessionManager.getSessionFile());
      const sameFileResume =
        event.reason === "resume" &&
        isSameSessionFilePath(event.targetSessionFile, ctx.sessionManager.getSessionFile());
      if (sameFileResume) {
        // The host has already rewritten the JSONL on disk. Arm a persistent,
        // path-keyed latch that spans session_before_switch -> session_shutdown
        // -> session_start; the scoped counter alone only covers the stopAll
        // drain and would let a late async callback append to the fresh EOF.
        // cancelPendingStructuralWrite() is folded into the latch arming.
        store.suppressStructuralWritesForReload(ctx.sessionManager.getSessionFile());
        // Fast-reject child IPC writes across the two-hook gap. A bounded timer
        // covers a cancelled switch; session_shutdown holds the barrier once
        // the reload is confirmed, and session_start releases it.
        manager.blockIpcWritesForReload();
        await store.withStructuralWritesSuppressed(async () => {
          // Drain regardless of delegationModeEnabled: a prior session_tree
          // switch may have left adapters or in-flight writes behind even while
          // the mode flag reads false. stopAll also drains all async write chains.
          await manager.stopAll({ suspendForResume: true, reason: "suspended" });
          stoppedForSameFileResume = true;
        });
        store.flushLiveSync();
        manager.clearResidentSupervisorTimers();
        return undefined;
      }
      // Switching to a different file means any prior same-file reload was
      // cancelled; the normal flushSync below must persist to the new target.
      stoppedForSameFileResume = false;
      store.clearStructuralWritesSuppressionForReload();
      if (delegationModeEnabled) {
        await manager.stopAll({ suspendForResume: true, reason: "suspended" });
      }
      manager.clearResidentSupervisorTimers();
      store.flushSync();
      return undefined;
    });

    pi.on("session_before_fork", async (_event, ctx) => {
      store.clearStructuralWritesSuppressionForReload(ctx.sessionManager.getSessionFile());
      store.flushSync();
      // The source session id is still active here; do not let the policy wipe
      // its state before the fork completes (or at all, if the fork is cancelled).
      stwController?.clearWaiter();
      rootWaitingAtGate = 0;
      notifySessionChanged("before_fork", ctx);
      return undefined;
    });

    pi.on("session_shutdown", async (event, ctx) => {
      const teardownUi = () => {
        closeSessionViewToRoot(false);
        detachTerminalInputObserver();
        disposeActiveEditors();
        widgetMountedForTui = false;
        sessionViewWidgetMounted = false;
        fullscreenOpen = false;
        activeFullscreenDone = undefined;
        activeSessionTarget = undefined;
        activeTreeWidget = undefined;
        if (ctx.hasUI) {
          ctx.ui.setStatus("delegation", undefined);
          ctx.ui.setWidget("delegation", undefined);
          ctx.ui.setWidget("delegation-active-session", undefined);
          if (pendingNoticeWidgetMounted) {
            pendingNoticeWidgetMounted = false;
            ctx.ui.setWidget("delegation-pending-prune", undefined);
          }
          detachHoldQueueInputListener();
          if (holdQueueWidgetMounted) {
            holdQueueWidgetMounted = false;
            ctx.ui.setWidget(HOLD_QUEUE_WIDGET_ID, undefined);
          }
          if (editorMountedForTui && typeof ctx.ui.setEditorComponent === "function") {
            ctx.ui.setEditorComponent(undefined);
          }
        }
        editorMountedForTui = false;
        activeEditor = undefined;
      };

      // Cleanup hook #2: a reload only refreshes the frozen snapshot; other reasons
      // tear down the transient proc dir and release the session profile host pid.
      if (event.reason === "reload") {
        syncProcRuntimeProfile(mountedPolicy);
      }

      const sameFileResume =
        event.reason === "resume" &&
        isSameSessionFilePath(event.targetSessionFile, ctx.sessionManager.getSessionFile());
      if (sameFileResume) {
        // Same-PID /reload exemption: verify the lease nonce but keep ownership.
        leaseRegistry.isSessionWritable(leaseSessionFile ?? ctx.sessionManager.getSessionFile());
        // teardownCurrent runs after SessionManager.open already read the fresh
        // leaf. Never append structural entries to the rewritten file here.
        // Keep the IPC barrier held past teardown: the bounded timer must not be
        // the only thing standing between a late async callback and appendEntry.
        // session_start is the single explicit release point.
        manager.holdIpcWriteBlockForReload();
        // Arm the persistent latch here as well: a host that emits a same-file
        // shutdown without a preceding before_switch still holds the window
        // until session_start explicitly clears it.
        store.suppressStructuralWritesForReload(ctx.sessionManager.getSessionFile());
        await store.withStructuralWritesSuppressed(async () => {
          const skipDuplicateStop =
            stoppedForSameFileResume && manager.getOnlineWorkersActivity().onlineWorkerCount === 0;
          if (!skipDuplicateStop) {
            await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
          }
          stoppedForSameFileResume = false;
          store.disposeSilently();
        });
        await store.waitForPendingLiveWrites();
        await ipcServer.stop();
        teardownPauseOnSessionSwitch(ctx, false, true);
        teardownUi();
        return;
      }

      stoppedForSameFileResume = false;
      store.clearStructuralWritesSuppressionForReload(ctx.sessionManager.getSessionFile());
      // Keep the IPC write barrier held across reload teardown until the new runtime's
      // session_start explicitly releases it, so concurrent child IPC status calls can
      // never trigger verifyWorkers while adapters are being torn down.
      if (event.reason === "reload") {
        manager.holdIpcWriteBlockForReload();
      } else {
        manager.setIpcWriteBlocked(false);
      }
      teardownPauseOnSessionSwitch(ctx, event.reason !== "reload", true);
      if (event.reason === "reload") {
        // M10.7.1: ordered complete teardown first, then persist unified safe standby
        // (enabled=false, original online nodes offline(suspended)+suspendReason=lifecycle).
        // Stage the mode update before stopAll so its flushSync persists both in one
        // structural delegation-state entry.
        store.setMode({
          enabled: false,
          lastHostPid: process.pid,
          cleanShutdown: true,
          onlineBeforeReload: undefined,
        });
        await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
        manager.clearResidentSupervisorTimers();
        await store.waitForPendingLiveWrites();
        await ipcServer.stop();
        teardownUi();
        return;
      }
      store.setMode({
        lastHostPid: process.pid,
        cleanShutdown: true,
        onlineBeforeReload: undefined,
      });
      await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
      manager.clearResidentSupervisorTimers();
      store.flushSync();
      await store.waitForPendingLiveWrites();
      // Symmetric release on quit / different-file switch runs strictly AFTER stopAll,
      // flushSync, and live telemetry drain so final writes stay protected under our lease.
      leaseRegistry.releaseLease(leaseSessionFile);
      leaseSessionFile = undefined;
      leaseIsOwner = true;
      await ipcServer.stop();
      teardownUi();

      {
        const sessionsRoot = mountedPolicy
          ? resolvePersistentSessionsRoot(mountedPolicy)
          : manager.getSessionsRoot();
        const rootSessionId = ctx.sessionManager.getSessionId();
        if (sessionsRoot && rootSessionId) {
          releaseSessionProfileHostPid(sessionsRoot, rootSessionId, process.pid);
          // Never remove the group while another live host still owns its profile:
          // release is a no-op for a foreign owner, so inspect the remaining value.
          const activeProfile = readSessionProfile(sessionsRoot, rootSessionId);
          const foreignOwnerAlive =
            activeProfile?.activeHostPid !== undefined &&
            activeProfile.activeHostPid !== process.pid &&
            defaultIsPidAlive(activeProfile.activeHostPid);
          if (
            !isDangerousCleanupRoot(sessionsRoot) &&
            !foreignOwnerAlive &&
            isSessionGroupDirEmptyForCleanup(sessionsRoot, rootSessionId)
          ) {
            try {
              safeRmSync(sessionGroupDir(sessionsRoot, rootSessionId), {
                recursive: true,
                force: true,
              }, resolve(sessionsRoot));
            } catch {
              // Best-effort empty-group cleanup.
            }
          }
        }
        // Process exit hook owns synchronous removal at process death; here we
        // remove the transient dir for a session switch/quit within a live process.
        try {
          safeRmSync(procDirForPid(process.pid), { recursive: true, force: true });
        } catch {
          // Best-effort transient cleanup.
        }
      }
    });

    const registeredCmd = initialPolicy.commandName?.trim() || "delegation";
    pi.registerCommand(registeredCmd, {
      description: getMessages().index.delegationControlLine(registeredCmd),
      getArgumentCompletions: (argumentPrefix) =>
        getDelegationArgumentCompletions(argumentPrefix, getCompletionContext()),
      handler: async (args, ctx) => {
        latestUiCtx = ctx;
        const trimmedArgs = args.trim();
        const activeCmd = commandName;
        const tokens = parseArgs(trimmedArgs);
        const rawSubcommand = tokens[0];
        const normalizedSubcommand = (rawSubcommand ?? "help").toLowerCase();
        const restTokens = tokens.slice(1);
        const residentNames = getResidentCommandNames();

        // Always intercept help/--help/-h (including `/delegation <subcmd> help|--help|-h`)
        // in streaming and read-only modes without ever leaking into pi.sendUserMessage.
        if (isHelpFlag(normalizedSubcommand)) {
          ctx.ui.notify(formatDelegationHelp(activeCmd, residentNames), "info");
          return;
        }
        const wantsSubHelp =
          restTokens.length > 0 &&
          (restTokens[0] === "--help" ||
            restTokens[0] === "-h" ||
            (restTokens.length === 1 && isHelpFlag(restTokens[0])) ||
            (normalizedSubcommand !== "answer" &&
              normalizedSubcommand !== "direct-steer" &&
              restTokens.some((tok) => tok === "--help" || tok === "-h")));
        if (
          wantsSubHelp &&
          (KNOWN_DELEGATION_SUBCOMMANDS.has(normalizedSubcommand) ||
            residentNames.includes(normalizedSubcommand))
        ) {
          ctx.ui.notify(
            formatDelegationHelp(activeCmd, residentNames, normalizedSubcommand),
            "info",
          );
          return;
        }

        if (
          !KNOWN_DELEGATION_SUBCOMMANDS.has(normalizedSubcommand) &&
          !residentNames.includes(normalizedSubcommand)
        ) {
          ctx.ui.notify(
            `Delegation command not recognized: /${activeCmd}${trimmedArgs ? ` ${trimmedArgs}` : ""}. Try /${activeCmd} help.`,
            "warning",
          );
          return;
        }

        if (
          !ctx.isIdle() &&
          !READ_ONLY_SUBCOMMANDS.has(normalizedSubcommand) &&
          !PAUSE_SUBCOMMANDS.has(normalizedSubcommand) &&
          !STREAMING_SAFE_SUBCOMMANDS.has(normalizedSubcommand)
        ) {
          ctx.ui.notify("Mutating delegation commands are only accepted while idle", "warning");
          return;
        }

        const isMutatingResident =
          residentNames.includes(normalizedSubcommand) &&
          restTokens[0]?.toLowerCase() !== "status";
        const isMutatingErrors =
          normalizedSubcommand === "errors" &&
          ["set", "reset", "edit"].includes(restTokens[0]?.toLowerCase() ?? "");
        if (
          (MUTATING_DELEGATION_SUBCOMMANDS.has(normalizedSubcommand) ||
            isMutatingResident ||
            isMutatingErrors) &&
          !ensureWriteLeaseForCommand(`/${activeCmd} ${normalizedSubcommand}`, ctx)
        ) {
          return;
        }

        const normalizedFullText = rawSubcommand
          ? `/${activeCmd} ${normalizedSubcommand}${trimmedArgs.slice(rawSubcommand.length)}`
          : `/${activeCmd}`;
        const result = await handleDelegationInput(normalizedFullText, ctx);
        if (result.kind === "handled") {
          if (result.message) ctx.ui.notify(result.message, result.level ?? "info");
          return;
        }
        ctx.ui.notify(result.text, "warning");
      },
    });

    pi.registerCommand("freeze", {
      description: getMessages().commands.freezeDescription,
      getArgumentCompletions: (argumentPrefix) => {
        const tokens = argumentPrefix.trim().split(/\s+/);
        const onlyToken = argumentPrefix.trim() === "" || !argumentPrefix.includes(" ");
        if (onlyToken) {
          const query = argumentPrefix.trim().toLowerCase();
          return ["on", "off", "toggle", "status", "help"]
            .filter((value) => value.startsWith(query))
            .map((value) => ({
              value,
              label: value,
              description:
                value === "on"
                  ? "Close the soft pause gate"
                  : value === "off"
                    ? "Open the gate with staggered release"
                    : value === "toggle"
                      ? "Toggle the soft pause gate"
                      : value === "status"
                        ? "Show drain status"
                        : "Show /freeze help",
            }));
        }
        if (tokens.length > 2) return null;
        const query = tokens[tokens.length - 1] ?? "";
        return ["1", "2.5", "3", "5", "10"]
          .filter((value) => value.startsWith(query))
          .map((value) => ({
            value,
            label: value,
            description: `Resume stagger interval ${value}s (range 1..15s)`,
          }));
      },
      handler: async (args, ctx) => {
        latestUiCtx = ctx;
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        const first = tokens[0]?.toLowerCase();
        if (isHelpFlag(first)) {
          ctx.ui.notify(formatFreezeHelp(), "info");
          return;
        }
        if (first !== "status" && !ensureWriteLeaseForCommand("/freeze", ctx)) return;
        let action: "on" | "off" | "toggle" | "status" = "toggle";
        let staggerArg: string | undefined;
        if (first === "on" || first === "off" || first === "toggle" || first === "status") {
          action = first;
          staggerArg = tokens[1];
        } else if (first !== undefined) {
          staggerArg = first;
        }
        await handleFreezeCommand(action, staggerArg, ctx);
      },
    });

    pi.registerCommand("unfreeze", {
      description: getMessages().commands.unfreezeDescription,
      getArgumentCompletions: (argumentPrefix) => {
        const trimmed = argumentPrefix.trimStart();
        if (trimmed.includes(" ")) return null;
        const query = trimmed.toLowerCase();
        return [
          { value: "help", label: "help", description: "Show /unfreeze help" },
          ...["1", "2.5", "3", "5", "10"].map((sec) => ({
            value: sec,
            label: sec,
            description: `Resume stagger interval ${sec}s (range 1..15s)`,
          })),
        ].filter((item) => item.value.startsWith(query));
      },
      handler: async (args, ctx) => {
        latestUiCtx = ctx;
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        const first = tokens[0]?.toLowerCase();
        if (isHelpFlag(first)) {
          ctx.ui.notify(formatUnfreezeHelp(), "info");
          return;
        }
        if (!ensureWriteLeaseForCommand("/unfreeze", ctx)) return;
        await handleFreezeCommand("off", first, ctx);
      },
    });

    pi.registerCommand("stop", {
      description: getMessages().commands.stopDescription,
      getArgumentCompletions: (argumentPrefix) => {
        const trimmed = argumentPrefix.trimStart();
        if (trimmed.includes(" ")) return null;
        const query = trimmed.toLowerCase();
        return [
          {
            value: "soft",
            label: "soft",
            description: "Gracefully pause active workers (default)",
          },
          {
            value: "force",
            label: "force",
            description: "Hard-stop active workers (pi-rpc tool_call terminate + clearQueue, agy-cli abort)",
          },
          {
            value: "clear",
            label: "clear",
            description: "Clear stopped-waiting latches without sending a new prompt",
          },
          {
            value: "help",
            label: "help",
            description: "Show /stop help",
          },
        ].filter((item) => item.value.startsWith(query));
      },
      handler: async (args, ctx) => {
        latestUiCtx = ctx;
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        const first = tokens[0]?.toLowerCase();
        if (isHelpFlag(first)) {
          ctx.ui.notify(formatStopHelp(), "info");
          return;
        }
        if (!ensureWriteLeaseForCommand("/stop", ctx)) return;
        if (tokens.length > 1 || (first !== undefined && first !== "soft" && first !== "force" && first !== "clear")) {
          ctx.ui.notify("Usage: /stop [soft|force|clear|help]", "warning");
          return;
        }
        await handleStopCommand(first === "force" ? "force" : first === "clear" ? "clear" : "soft", ctx);
      },
    });

    const shortcutKey = initialPolicy.shortcut?.trim();
    if (shortcutKey) {
      pi.registerShortcut(shortcutKey as Parameters<ExtensionAPI["registerShortcut"]>[0], {
        description: "Toggle focus between the main editor and the below-editor Sessions Tree",
        handler: async (ctx) => {
          if (!delegationModeEnabled) {
            ctx.ui.notify("Delegation Mode is currently off", "info");
            return;
          }
          if (ctx.mode !== "tui" || !activeTreeTui || !activeTreeWidget) return;

          if (activeTreeWidget.focused) {
            activeTreeWidget.blur();
            if (activeEditor) activeTreeTui.setFocus(activeEditor);
            return;
          }

          // Pure non-offline tree: zero active nodes means focus switching is a safe no-op.
          if (!activeTreeWidget.hasActiveNodes()) return;
          if (!livePanelExpanded) {
            livePanelExpanded = true;
            updateStatus(ctx);
          }
          focusHostTree(activeSessionTarget ?? getRootActor());
        },
      });
    }

    pi.registerShortcut("shift+alt+m" as Parameters<ExtensionAPI["registerShortcut"]>[0], {
      description: "Open the global multi-session Model Mixer",
      handler: async (ctx) => {
        if (!delegationModeEnabled) {
          ctx.ui.notify("Delegation Mode is currently off", "info");
          return;
        }
        triggerModelMixer(ctx);
      },
    });

    // Main-session Hold-and-Prepend: intentionally registers `alt+shift+q` only (NOT `alt+q`,
    // which collides with Windows built-in `app.message.dequeue` for restoring queued messages).
    pi.registerShortcut("alt+shift+q" as Parameters<ExtensionAPI["registerShortcut"]>[0], {
      description: "Hold current editor draft to prepend on the next interactive prompt (/hold)",
      handler: async (ctx) => {
        if (hostDisposed || fullscreenOpen || modelMixerOpen) return;
        latestUiCtx = ctx;
        if (!ensureWriteLeaseForCommand("Alt+Shift+Q (/hold)", ctx)) return;
        const draft = readMainEditorText(ctx);
        pushHoldQueueItem(draft, ctx, true);
      },
    });

    pi.registerCommand("hold", {
      description: getMessages().commands.holdDescription,
      getArgumentCompletions: (argumentPrefix) => {
        const trimmed = argumentPrefix.trim();
        if (trimmed.includes(" ")) return [];
        const query = trimmed.toLowerCase();
        return [
          { value: "pop", label: "pop", description: "Restore most recent held entry to the editor" },
          { value: "clear", label: "clear", description: "Clear all held entries" },
          { value: "list", label: "list", description: "List currently held entries" },
          { value: "help", label: "help", description: "Show /hold help" },
        ].filter((item) => item.value.startsWith(query));
      },
      handler: async (args, ctx) => {
        latestUiCtx = ctx;
        const trimmed = args.trim();
        const lower = trimmed.toLowerCase();
        if (isHelpFlag(lower)) {
          ctx.ui.notify(formatHoldHelp(), "info");
          return;
        }
        if (!trimmed) {
          if (!ensureWriteLeaseForCommand("/hold", ctx)) return;
          pushHoldQueueItem(readMainEditorText(ctx), ctx, true);
          return;
        }
        if (lower === "pop") {
          if (!ensureWriteLeaseForCommand("/hold pop", ctx)) return;
          if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
            ctx.ui.notify(
              "Hold queue pop is only available while idle (draft and queue preserved).",
              "warning",
            );
            return;
          }
          if (holdQueue.length === 0) {
            ctx.ui.notify("Hold queue is empty.", "info");
            return;
          }
          if (readMainEditorText(ctx).length > 0) {
            ctx.ui.notify(
              "Editor already contains a draft; clear or send it before running /hold pop.",
              "warning",
            );
            return;
          }
          stagedConsume = undefined;
          const popped = holdQueue.pop()!;
          pi.appendEntry(HOLD_QUEUE_ENTRY_TYPE, { op: "pop", at: Date.now() });
          writeMainEditorText(popped, ctx);
          ensureHoldQueueWidget(ctx);
          notifyHoldQueueChanged();
          ctx.ui.notify(`Restored held item (${holdQueue.length} remaining).`, "info");
          return;
        }
        if (lower === "clear") {
          if (!ensureWriteLeaseForCommand("/hold clear", ctx)) return;
          if (holdQueue.length === 0) {
            ctx.ui.notify("Hold queue is already empty.", "info");
            return;
          }
          stagedConsume = undefined;
          const cleared = holdQueue.length;
          holdQueue.length = 0;
          pi.appendEntry(HOLD_QUEUE_ENTRY_TYPE, { op: "clear", at: Date.now() });
          ensureHoldQueueWidget(ctx);
          notifyHoldQueueChanged();
          ctx.ui.notify(`Cleared ${cleared} held item(s).`, "info");
          return;
        }
        if (lower === "list") {
          if (holdQueue.length === 0) {
            ctx.ui.notify("Hold queue is empty.", "info");
            return;
          }
          const lines = holdQueue.map(
            (item, idx) => `${idx + 1}. ${sanitizeInlinePreview(item, 100)}`,
          );
          ctx.ui.notify(`Hold queue (${holdQueue.length}):\n${lines.join("\n")}`, "info");
          return;
        }
        if (!ensureWriteLeaseForCommand("/hold", ctx)) return;
        pushHoldQueueItem(trimmed, ctx, false);
      },
    });

    pi.on("input", (event) => {
      if (event.source === "interactive" && latestUiCtx && handleStreamingSafeSubmit(event.text, latestUiCtx)) {
        return { action: "handled" };
      }
      if (holdQueue.length === 0) return { action: "continue" };
      if (event.source !== "interactive") return { action: "continue" };
      const trimmedStart = event.text.trimStart();
      if (trimmedStart.startsWith("/") || trimmedStart.startsWith("!")) {
        return { action: "continue" };
      }
      const heldJoined = holdQueue.join("\n\n");
      const count = holdQueue.length;
      const startsWithSlashTemplate = /^\/\S/.test(holdQueue[0]!.trimStart());
      // Stage only; actual splice + appendEntry("consume") commits in matching before_agent_start.
      stagedConsume = {
        heldJoined,
        count,
        at: Date.now(),
        userText: event.text,
        startsWithSlashTemplate,
      };
      return { action: "transform", text: `${heldJoined}\n\n${event.text}` };
    });

    registerDelegationTools(pi, manager, {
      isEnabled: () => delegationModeEnabled,
      enter: enterDelegation,
      exit: exitDelegation,
      remove: deleteDelegation,
      isWritable: () => leaseIsOwner && manager.isSessionWritable(),
      status: async () => {
        store.clearStructuralWritesSuppressionForReload(latestUiCtx?.sessionManager?.getSessionFile());
        store.flushSync();
        if (latestUiCtx) store.load(latestUiCtx);
        manager.applyPersistedFallbackOverrides();
        const lines = await manager.status(undefined);
        const mode = store.getMode();
        updateStatus();
        return [
          `delegation: ${mode.enabled ? "on" : "off"} | epoch=${mode.epoch} | deleted=${Boolean(mode.deleted)}`,
          ...lines,
        ];
      },
      gc: async (options, ctx) => gcSessions(ctx ?? latestUiCtx ?? undefined, options),
      getWorkerNames: () => store.listWorkers().map((worker) => worker.name),
      onLiveSessionActivity: () => {
        store.clearStructuralWritesSuppressionForReload(latestUiCtx?.sessionManager?.getSessionFile());
      },
    });
  }

  const host: BridgeHost = {
    mountPolicy(policy: ModePolicy): void {
      if (hostDisposed) return;
      if (mountedPolicy && mountedPolicy !== policy) disposeModePolicy(mountedPolicy);
      mountedPolicy = policy;
      commandName = policy.commandName?.trim() || "delegation";
      frontstageTools = policy.frontstageTools?.length
        ? [...policy.frontstageTools]
        : [...PROXY_TOOLS];
      frontstageToolsSet = new Set(frontstageTools);
      currentFallbackInstructions =
        policy.fallbackFrontstageInstructions ?? FALLBACK_PROXY_INSTRUCTIONS;
      managerOptions.profileDir = policy.profileDir;
      managerOptions.sessionsRoot = resolvePersistentSessionsRoot(policy);
      store.setStateEntryType(policy.stateEntryType);
      store.setNormalizeModelId(policy.modelStrategy?.normalizeModelId);
      store.setRootActor(resolveRootActor(policy.topology));
      manager.applyPolicy(policy);
      // Mount the frozen policy snapshot on host policy mount as well.
      syncProcRuntimeProfile(policy);
      loadProxyInstructionsSync(policy);

      if (!runtimeRegistered) {
        runtimeRegistered = true;
        mountRuntime(policy);
      }
      updateStatus();
    },
    dispose(): void {
      hostDisposed = true;
      unsubscribePendingPseudoCompactNotice?.();
      unsubscribePendingPseudoCompactNotice = undefined;
      leaseLostUnsubscribe();
      teardownPauseOnSessionSwitch(undefined, true, true);
      cancelRootStreamingRecheck();
      disposeModePolicy(mountedPolicy);
      mountedPolicy = undefined;
      panelListeners.clear();
      manager.shutdownSilently();
      manager.clearResidentSupervisorTimers();
      void ipcServer.stop();
      closeSessionViewToRoot(false);
      detachTerminalInputObserver();
      disposeActiveEditors();
      widgetMountedForTui = false;
      editorMountedForTui = false;
      sessionViewWidgetMounted = false;
      if (pendingNoticeWidgetMounted) {
        pendingNoticeWidgetMounted = false;
        latestUiCtx?.ui.setWidget("delegation-pending-prune", undefined);
      }
      detachHoldQueueInputListener();
      if (holdQueueWidgetMounted) {
        holdQueueWidgetMounted = false;
        latestUiCtx?.ui.setWidget(HOLD_QUEUE_WIDGET_ID, undefined);
      }
      holdQueue.length = 0;
      stagedConsume = undefined;
      holdQueueListeners.clear();
      activeSessionTarget = undefined;
      activeTreeWidget = undefined;
      activeTreeTui = undefined;
      activeEditor = undefined;
    },
    emitUiNotice(notice: UiNoticePayload): { delivered: boolean; deduplicated?: boolean; reason?: string } {
      if (hostDisposed) return { delivered: false, reason: "Host is disposed." };
      return emitUiNotice(notice);
    },
    async escalateWorkerError(
      workerName: string,
      payload: ErrorRoutingEscalation,
    ): Promise<unknown> {
      if (hostDisposed) return { ok: false, reason: "Host is disposed." };
      try {
        const delivered = await manager.escalateWorkerError(workerName, payload);
        return { ok: delivered };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    async deliverAdvisory(
      target: string,
      message: string,
      options?: { urgent?: boolean; caller?: string },
    ): Promise<unknown> {
      if (hostDisposed) return { ok: false, reason: "Host is disposed." };
      try {
        const caller = options?.caller?.trim() || manager.getRootActor();
        const result = await manager.advisorySteer(caller, target, message, {
          urgent: options?.urgent === true,
        });
        return { ok: true, result };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    async switchWorkerModel(
      target: string,
      model?: string,
      options?: {
        thinkingLevel?: string;
        reason?: string;
        interrupt?: boolean;
        recover?: boolean;
      },
    ): Promise<unknown> {
      if (hostDisposed) return { ok: false, reason: "Host is disposed." };
      const rawThinking = options?.thinkingLevel?.trim().toLowerCase();
      if (rawThinking) {
        const normalized = rawThinking as WorkerThinkingLevel;
        if (!VALID_THINKING_LEVELS.has(normalized)) {
          return { ok: false, reason: `Invalid thinking level: ${rawThinking}` };
        }
      }
      try {
        const result = await manager.switchWorkerModel(target, model, options);
        return { ok: true, result };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    getWorkersHealthSnapshot(): WorkerHealthSnapshot[] {
      if (hostDisposed) return [];
      return manager.getWorkersHealthSnapshot();
    },
    reconcilePendingIdleTree(): { checked: number; converged: string[]; settledTasks: string[] } {
      if (hostDisposed) return { checked: 0, converged: [], settledTasks: [] };
      return manager.reconcilePendingIdleTree();
    },
    async getWorkerHistorySlice(
      target: string,
      query?: WorkerHistoryQuery,
    ): Promise<WorkerHistoryResult> {
      if (hostDisposed) throw new Error("Host is disposed.");
      return manager.getWorkerHistorySlice(target, query);
    },
    async probeWorkerProcessActivity(
      target: string,
    ): Promise<WorkerProcessActivitySnapshot> {
      if (hostDisposed) throw new Error("Host is disposed.");
      return manager.probeWorkerProcessActivity(target);
    },
    async rotateWorkerSession(
      target: string,
      options?: WorkerSessionRotationOptions,
    ): Promise<WorkerSessionRotationResult> {
      if (hostDisposed) throw new Error("Host is disposed.");
      return manager.rotateWorkerSession(target, options);
    },
    listWorkers(): HostWorkerSummary[] {
      if (hostDisposed) return [];
      return manager.listWorkers();
    },
    async restartResident(name?: string) {
      if (hostDisposed) return undefined;
      return manager.restartResident(name);
    },
    async resetResident(name?: string) {
      if (hostDisposed) return undefined;
      return manager.resetResident(name);
    },
    getResidentStatus(name?: string) {
      if (hostDisposed) return undefined;
      return manager.getResidentStatus(name);
    },
    flushDeferredErrors(reason: string): number {
      if (hostDisposed) return 0;
      return manager.flushDeferredErrors(reason);
    },
    isPaused(): boolean {
      if (hostDisposed) return false;
      return ensureStwController().isPaused();
    },
    getPausedOffsetMs(now?: number): number {
      if (hostDisposed) return 0;
      return ensureStwController().getPausedOffsetMs(now);
    },
    getPauseState(): PauseStateSnapshot {
      if (hostDisposed) {
        return {
          paused: false,
          epoch: 0,
          pausedOffsetMs: 0,
          staggerMs: DEFAULT_STW_RESUME_STAGGER_MS,
          inFlightCount: 0,
          frozenWaiterCount: 0,
          staggering: false,
        };
      }
      return refreshPauseState();
    },
    hasNonIdleOnlineWorkers(): boolean {
      if (hostDisposed) return false;
      return manager.hasNonIdleOnlineWorkers();
    },
    getOnlineWorkersActivity() {
      if (hostDisposed) return { ...EMPTY_ONLINE_WORKERS_ACTIVITY };
      return manager.getOnlineWorkersActivity();
    },
    subscribeOnlineActivityChanged(listener: () => void): () => void {
      if (hostDisposed) return () => {};
      return manager.onOnlineActivityChanged(listener);
    },
    hasAboveEditorStatusWidget(): boolean {
      return !hostDisposed && pendingNoticeWidgetMounted;
    },
    hasPendingHoldQueue(): boolean {
      return !hostDisposed && holdQueue.length > 0;
    },
    getHoldQueueCount(): number {
      return hostDisposed ? 0 : holdQueue.length;
    },
    subscribeHoldQueueChanged(listener: () => void): () => void {
      if (hostDisposed) return () => {};
      holdQueueListeners.add(listener);
      return () => {
        holdQueueListeners.delete(listener);
      };
    },
    getTaskArchiveMetadata(taskId: string): TaskArchiveMetadata | null {
      if (hostDisposed) return null;
      return manager.getTaskArchiveMetadata(taskId);
    },
    getSubwaveArchiveCandidates(scope?: { parentTaskId?: string; worker?: string; limit?: number }): SubwaveArchiveCandidate[] {
      if (hostDisposed) return [];
      return manager.getSubwaveArchiveCandidates(scope);
    },
    getManagedNodeSnapshot(worker?: string): ManagedNodeSnapshot | null {
      if (hostDisposed) return null;
      return manager.getManagedNodeSnapshot(worker);
    },
    getSelfPhysicalPruneEligibility(worker: string): SelfPhysicalPruneEligibility {
      if (hostDisposed) return { eligible: false, reason: "unavailable" };
      return manager.getSelfPhysicalPruneEligibility(worker);
    },
    getBridgeActivityCapabilities(): BridgeActivityCapabilities {
      return {
        subwaveArchive: true,
        managedNodeSnapshot: true,
        selfPruneEligibility: true
      };
    },
  };

  getBridgeSpiRegistry().registerBridgeHost(host);
}
