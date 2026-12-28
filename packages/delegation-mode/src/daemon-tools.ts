/**
 * Daemon-only control tools.
 *
 * Registration is gated by `PI_DELEGATION_PROFILE === "daemon"`. Every filesystem operation is
 * physically locked inside its sandbox root via `resolveDaemonPath` (path.resolve + strict prefix
 * guard + explicit `..`/absolute/null-byte rejection + symlink defence):
 * - `stateDir`: session-scoped runtime state (`metrics.jsonl`, `runtime-state.json`,
 *   `policy-overrides.json`, `proposals/`). Resolved by `resolveDaemonStateDir`.
 * - `metaMemoryDir`: cross-process persistent meta-memory (`core-axioms.json`, `cases.json`,
 *   `observations.jsonl`, `DAEMON-PLAYBOOK.md`). Resolved by `resolveMetaMemoryDir`.
 *
 * No tool in this module can escape its sandbox, which is exactly why the daemon profile is
 * allowed `controlPlane: true` without any read/write/edit/bash/grep/find/ls capability.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { mkdir, open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  atomicWriteFileSync,
  isPidAlive,
  sleepAsync,
  sleepSync,
  truncateHeadTail,
  withFileLockSync,
  type FileLockOptions,
} from "./atomic-fs.ts";
export { withFileLockSync, type FileLockOptions };
import { isStwPaused } from "./pause-clock.ts";
import {
  DEFAULT_ERROR_HANDLING_CONFIG,
  isUnexpiredPolicyOverride,
  loadErrorHandlingLayers,
  type ErrorRuleOverride,
} from "./error-rules.ts";
import {
  DAEMON_ROOT,
  DaemonPathTraversalError,
  PACKAGE_ROOT,
  assertSafeRootDir,
  isShippedPackageDir,
  resolveDaemonPath,
} from "./daemon-path.ts";
import {
  applyMemoryPinAction,
  applyTriggerAction,
  callPolicyAction,
} from "./daemon-pulse.ts";
import {
  MetaMemoryStore,
  type AxiomMutationOptions,
  type AxiomMutationResult,
  type CaseSummary,
  type CoreAxiom,
  type MetaCase,
  type ObservationInput,
  type ObservationRecord,
  type ObservationSearchOptions,
  type ObservationSearchResult,
  type PromoteAxiomInput,
  type UiNoticeSink,
  type UpdateAxiomInput,
  type UpsertCaseInput,
} from "./meta-memory-store.ts";
import type { ErrorRoutingEscalationLike } from "./model-strategy.ts";

export { DAEMON_ROOT, DaemonPathTraversalError, isShippedPackageDir, PACKAGE_ROOT, resolveDaemonPath };
export const DEFAULT_OVERRIDE_TTL_MS = 5 * 60_000;
export const DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD = 20;
/** Hard character budget for `daemon_l0_control.readMetrics` tool output (head+tail truncation). */
export const METRICS_TOOL_MAX_CHARS = 24_000;
/** M9.5 3A: cross-process global override file name (under `<persistentRoot>/daemon/`). */
export const GLOBAL_POLICY_OVERRIDES_FILE = "global-policy-overrides.json";
/** M9.5 3A: local (session-scoped) override file name (under `<sessionGroupDir>/daemon-state/`). */
export const LOCAL_POLICY_OVERRIDES_FILE = "policy-overrides.json";
export const OVERRIDES_LOCK_SUFFIX = ".lock";
export const OVERRIDES_LOCK_STALE_MS = 10_000;
export const OVERRIDES_LOCK_TIMEOUT_MS = 2_000;
export const OVERRIDES_LOCK_RETRY_MS = 25;

/** M9.5 3A: override layer scope. `local` is session-scoped and cleared on `/fork`; `global` is cross-process. */
export type OverrideScope = "local" | "global";

/** Home-scoped persistent root used whenever no external non-package root is available. */
export function resolveFallbackPersistentRoot(): string {
  return assertSafeRootDir(join(homedir(), ".pi", "agent", "delegation-mode"), "home persistent root");
}

/** Derive a persistent root from `PI_DELEGATION_SESSIONS_DIR` (parent of the sessions root). */
function sessionsDerivedPersistentRoot(): string | undefined {
  const sessions = (process.env.PI_DELEGATION_SESSIONS_DIR ?? "").trim();
  if (!sessions) return undefined;
  const derived = resolve(dirname(resolve(sessions)));
  return isShippedPackageDir(derived) ? undefined : derived;
}

/**
 * Resolve the first candidate persistent root outside the shipped policy package.
 * Priority: non-package `options.persistentRoot` -> non-package `PI_DELEGATION_PERSISTENT_ROOT`
 * -> `PI_DELEGATION_SESSIONS_DIR` derived root -> `<home>/.pi/agent/delegation-mode`.
 */
export function resolveSafePersistentRoot(
  options: { persistentRoot?: string } = {},
): string {
  const candidates = [
    options.persistentRoot,
    process.env.PI_DELEGATION_PERSISTENT_ROOT,
    sessionsDerivedPersistentRoot(),
    resolveFallbackPersistentRoot(),
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    if (isShippedPackageDir(abs)) continue;
    return assertSafeRootDir(abs, "safe persistent root");
  }
  return resolveFallbackPersistentRoot();
}

/** Resolve the cross-process global daemon directory: `<persistentRoot>/daemon`, never inside the shipped package. */
export function resolveGlobalDaemonDir(
  options: { persistentRoot?: string; rootDir?: string; stateDir?: string } = {},
): string {
  const explicit =
    typeof options.persistentRoot === "string" ? options.persistentRoot.trim() : "";
  const envPersistent = (process.env.PI_DELEGATION_PERSISTENT_ROOT ?? "").trim();
  const rootDir = typeof options.rootDir === "string" ? options.rootDir.trim() : "";
  const candidates = [
    explicit,
    envPersistent,
    rootDir,
    sessionsDerivedPersistentRoot(),
    typeof options.stateDir === "string" && options.stateDir.trim()
      ? resolve(dirname(resolve(options.stateDir)))
      : undefined,
    resolveFallbackPersistentRoot(),
  ];
  for (const candidate of candidates) {
    const abs = typeof candidate === "string" ? candidate.trim() : "";
    if (!abs || isShippedPackageDir(abs)) continue;
    return assertSafeRootDir(join(abs, "daemon"), "persistent daemon dir");
  }
  return assertSafeRootDir(join(resolveFallbackPersistentRoot(), "daemon"), "persistent daemon dir");
}

/** Lightweight stat signature used for `statSync` mtime/ctime/size hot awareness. */
export interface FileStatSignature {
  exists: boolean;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

export function readFileStatSignature(filePath: string): FileStatSignature {
  try {
    const stat = statSync(filePath);
    return { exists: true, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
  } catch {
    return { exists: false, mtimeMs: 0, ctimeMs: 0, size: 0 };
  }
}

export function sameFileStatSignature(
  a: FileStatSignature | undefined,
  b: FileStatSignature | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.exists === b.exists &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size
  );
}

/**
 * M9.5 3A: cheap `statSync` mtime/size signature for both override layers. Comparing this
 * string detects external edits without reading/parsing either file.
 */
export function readLayeredOverridesSignature(
  options: { stateDir?: string; rootDir?: string; persistentRoot?: string; globalDir?: string } = {},
): string {
  try {
    const stateDir = resolveDaemonStateDir(options);
    const localFile = resolveDaemonPath(LOCAL_POLICY_OVERRIDES_FILE, stateDir);
    const globalRoot = options.globalDir?.trim()
      ? assertSafeRootDir(options.globalDir.trim(), "globalDir")
      : resolveGlobalDaemonDir(options);
    const globalFile = resolveDaemonPath(GLOBAL_POLICY_OVERRIDES_FILE, globalRoot);
    const local = readFileStatSignature(localFile);
    const global = readFileStatSignature(globalFile);
    return (
      `${local.exists ? 1 : 0}:${local.mtimeMs}:${local.ctimeMs}:${local.size}|` +
      `${global.exists ? 1 : 0}:${global.mtimeMs}:${global.ctimeMs}:${global.size}`
    );
  } catch {
    return "";
  }
}

/**
 * M10.5a: non-blocking async variant of `withFileLockSync` using `await sleepAsync(...)`
 * instead of `Atomics.wait` for async hot paths.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const staleMs = options.staleMs ?? OVERRIDES_LOCK_STALE_MS;
  const timeoutMs = options.timeoutMs ?? OVERRIDES_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? OVERRIDES_LOCK_RETRY_MS;
  await mkdir(dirname(lockPath), { recursive: true });
  const started = Date.now();
  let fh: FileHandle | undefined;
  for (;;) {
    try {
      fh = await open(lockPath, "wx");
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const backoffOrTimeout = async (): Promise<void> => {
        if (Date.now() - started >= timeoutMs) {
          throw new Error(`daemon override lock timeout: ${lockPath}`);
        }
        await sleepAsync(retryMs);
      };
      if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        await backoffOrTimeout();
        continue;
      }
      if (code !== "EEXIST") throw error;
      let stale = false;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          stale = true;
        } else {
          const rawOwner = (await readFile(lockPath, "utf8")).trim().split(":")[0] ?? "";
          const owner = Number(rawOwner);
          if (Number.isInteger(owner) && owner > 0 && !isPidAlive(owner)) stale = true;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
          await backoffOrTimeout();
        }
        continue;
      }
      if (stale) {
        try {
          await unlink(lockPath);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") {
            await backoffOrTimeout();
            continue;
          }
        }
        continue;
      }
      await backoffOrTimeout();
    }
  }
  const lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    await fh.writeFile(`${lockToken}\n`, "utf8");
    return await fn();
  } finally {
    try {
      await fh.close();
    } catch {
      // ignore close failure
    }
    try {
      const current = (await readFile(lockPath, "utf8")).trim();
      if (current === lockToken) await unlink(lockPath);
    } catch {
      // Lock already gone (or unreadable): nothing to release.
    }
  }
}

// ---------------------------------------------------------------------------
// Sandbox root resolution: session-scoped stateDir vs persistent metaMemoryDir
// ---------------------------------------------------------------------------

/**
 * Resolve the session-scoped daemon state directory.
 * Precedence: explicit `options.stateDir` > `PI_DELEGATION_SESSION_STATE_DIR` >
 * `options.rootDir/state` > `PI_DELEGATION_PERSISTENT_ROOT/daemon/state` >
 * `<home>/.pi/agent/delegation-mode/state`.
 *
 * The default never lands inside the shipped package's `dist/daemon/state` (or
 * `src/daemon/state`), so tests / host daemon subprocesses cannot pollute the
 * package build tree with `metrics.jsonl`.
 */
export function resolveDaemonStateDir(
  options: { stateDir?: string; rootDir?: string } = {},
): string {
  const explicit = typeof options.stateDir === "string" ? options.stateDir.trim() : "";
  if (explicit && !isShippedPackageDir(explicit)) return assertSafeRootDir(explicit, "stateDir");
  const envDir = (process.env.PI_DELEGATION_SESSION_STATE_DIR ?? "").trim();
  if (envDir && !isShippedPackageDir(envDir)) return assertSafeRootDir(envDir, "PI_DELEGATION_SESSION_STATE_DIR");
  const explicitRootDir = typeof options.rootDir === "string" ? options.rootDir.trim() : "";
  if (explicitRootDir) {
    const candidate = resolve(explicitRootDir, "state");
    if (!isShippedPackageDir(candidate)) return assertSafeRootDir(candidate, "rootDir stateDir");
  }
  const envPersistent = (process.env.PI_DELEGATION_PERSISTENT_ROOT ?? "").trim();
  if (envPersistent) {
    const candidate = join(envPersistent, "daemon", "state");
    if (!isShippedPackageDir(candidate)) return assertSafeRootDir(candidate, "persistent stateDir");
  }
  const sessionsDerived = sessionsDerivedPersistentRoot();
  if (sessionsDerived) {
    return assertSafeRootDir(join(sessionsDerived, "daemon", "state"), "sessions-derived stateDir");
  }
  return assertSafeRootDir(join(resolveFallbackPersistentRoot(), "state"), "default daemon stateDir");
}

/**
 * Resolve the persistent cross-process meta-memory directory.
 * Precedence: explicit `options.metaMemoryDir` > `PI_DELEGATION_META_MEMORY_DIR` >
 * `PI_DELEGATION_PERSISTENT_ROOT/daemon/meta-memory` >
 * `join(options.rootDir ?? DAEMON_ROOT, "meta-memory")`.
 */
export function resolveMetaMemoryDir(
  options: { metaMemoryDir?: string; rootDir?: string } = {},
): string {
  const explicit = typeof options.metaMemoryDir === "string" ? options.metaMemoryDir.trim() : "";
  if (explicit) return assertSafeRootDir(explicit, "metaMemoryDir");
  const envDir = (process.env.PI_DELEGATION_META_MEMORY_DIR ?? "").trim();
  if (envDir) return assertSafeRootDir(envDir, "PI_DELEGATION_META_MEMORY_DIR");
  const persistentRoot = (process.env.PI_DELEGATION_PERSISTENT_ROOT ?? "").trim();
  if (persistentRoot) {
    return assertSafeRootDir(join(persistentRoot, "daemon", "meta-memory"), "persistent metaMemoryDir");
  }
  return resolve(options.rootDir ?? DAEMON_ROOT, "meta-memory");
}

function ensureParentDir(filePath: string): void {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (idx > 0) mkdirSync(filePath.slice(0, idx), { recursive: true });
}

/** A single time-boxed policy override. */
export interface PolicyOverride {
  id: string;
  kind:
    | "priority"
    | "weight"
    | "blacklist"
    | "softRejectTokenThreshold"
    | "patrolStepMs"
    | "maxTotalWorkers"
    | "preferredModel"
    | "errorHandling";
  value: unknown;
  createdAt: number;
  expiresAt: number;
  reason?: string;
}

export interface PolicyOverridesFile {
  version: 1;
  updatedAt: number;
  overrides: PolicyOverride[];
}

export interface RuntimeBorrowState {
  activeBorrow?: {
    fromModel: string;
    toModel: string;
    reason: string;
    startedAt: number;
    probeBackAt: number;
  };
  observationUntil?: number;
  lastTemporaryModel?: string;
  cooldowns?: Array<{ model: string; until: number; reason: string }>;
}

export interface DaemonL0ControlOptions {
  rootDir?: string;
  /** Session-scoped state directory (preferred over rootDir / env fallback). */
  stateDir?: string;
  /** Persistent cross-process root; global overrides live in `<persistentRoot>/daemon/`. */
  persistentRoot?: string;
  /** Explicit global daemon dir override (defaults to `<persistentRoot>/daemon`). */
  globalDir?: string;
  now?: () => number;
  /** Called synchronously after any override mutation so the bridge can re-register the policy. */
  onOverridesChanged?: (overrides: PolicyOverride[]) => void;
  /** M9.5: explicit escalation sink (defaults to the active BridgeHost.escalateWorkerError). */
  escalateError?: (worker: string, payload: ErrorRoutingEscalationLike) => unknown;
  /** M9.5: `.lock` tuning for cross-process global override writes. */
  lockOptions?: FileLockOptions;
}

export interface MetricsEvent {
  at: number;
  type: string;
  backend?: string;
  profile?: string;
  [key: string]: unknown;
}

export interface ReadMetricsOptions {
  limit?: number;
  /** Default true: newest `limit` matching events. `false` takes the oldest `limit`. */
  tail?: boolean;
  /** Case-insensitive substring filter over the serialized JSON line. */
  grep?: string;
  maxChars?: number;
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf8");
  const out: T[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // Skip partially written lines rather than failing the whole observation stream.
    }
  }
  return out;
}

function readJson<T>(filePath: string, fallback: T): T {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!existsSync(filePath)) return fallback;
    try {
      return JSON.parse(readFileSync(filePath, "utf8")) as T;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < 4) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      return fallback;
    }
  }
  return fallback;
}

/** Format metrics events as JSONL, enforcing a head+tail character budget (default 24_000). */
export function formatMetricsForTool(
  events: readonly MetricsEvent[],
  maxChars: number = METRICS_TOOL_MAX_CHARS,
): string {
  const text = events.map((event) => JSON.stringify(event)).join("\n");
  return truncateHeadTail(text, maxChars);
}

/**
 * `daemon_l0_control` — read telemetry/borrow/cooldown state and maintain TTL-bound
 * `policy-overrides.json`. Every mutation triggers the supplied hot-refresh callback.
 * All writes are atomic (`.tmp.<pid>.<rand>` + `renameSync`).
 */
export class DaemonL0Control {
  private readonly root: string;
  private readonly globalRoot: string;
  private readonly now: () => number;
  private readonly onOverridesChanged?: (overrides: PolicyOverride[]) => void;
  private readonly escalateErrorSink?: (
    worker: string,
    payload: ErrorRoutingEscalationLike,
  ) => unknown;
  private readonly lockOptions: FileLockOptions;
  /** `statSync` mtime/size signature cache so unchanged override files are never re-parsed. */
  private readonly layerCache = new Map<
    string,
    { signature: FileStatSignature; overrides: PolicyOverride[] }
  >();

  constructor(options: DaemonL0ControlOptions = {}) {
    this.root = resolveDaemonStateDir(options);
    this.globalRoot = options.globalDir?.trim()
      ? assertSafeRootDir(options.globalDir.trim(), "globalDir")
      : resolveGlobalDaemonDir(options);
    this.now = options.now ?? (() => Date.now());
    this.onOverridesChanged = options.onOverridesChanged;
    this.escalateErrorSink = options.escalateError;
    this.lockOptions = options.lockOptions ?? {};
  }

  private path(relativePath: string): string {
    // resolveDaemonPath binds to this instance's sandbox root and re-verifies the physical root.
    return resolveDaemonPath(relativePath, this.root);
  }

  private overridesFile(scope: OverrideScope): string {
    return scope === "global"
      ? resolveDaemonPath(GLOBAL_POLICY_OVERRIDES_FILE, this.globalRoot)
      : this.path(LOCAL_POLICY_OVERRIDES_FILE);
  }

  /**
   * Read telemetry events. Backward compatible: `readMetrics(200)` still returns the newest 200.
   * Options: `limit`, `tail` (default true), `grep` (case-insensitive substring over the JSON
   * line), `maxChars` (accepted for callers that forward formatting budgets).
   */
  readMetrics(limitOrOptions: number | ReadMetricsOptions = 200): MetricsEvent[] {
    const options: ReadMetricsOptions =
      typeof limitOrOptions === "number" ? { limit: limitOrOptions } : (limitOrOptions ?? {});
    const events = readJsonl<MetricsEvent>(this.path("metrics.jsonl"));
    const grep = typeof options.grep === "string" ? options.grep.trim().toLowerCase() : "";
    const filtered = grep
      ? events.filter((event) => JSON.stringify(event).toLowerCase().includes(grep))
      : events;
    const rawLimit = options.limit;
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : 200;
    if (limit === 0) return [];
    return options.tail === false ? filtered.slice(0, limit) : filtered.slice(-limit);
  }

  getRuntimeState(): RuntimeBorrowState {
    return readJson<RuntimeBorrowState>(this.path("runtime-state.json"), {});
  }

  /** Read active (non-expired) overrides for one layer, pruning expired entries on disk (local). */
  readOverrides(scope: OverrideScope = "local"): PolicyOverride[] {
    const file = this.overridesFile(scope);
    const signature = readFileStatSignature(file);
    const cached = this.layerCache.get(file);
    let raw: PolicyOverride[];
    if (cached && sameFileStatSignature(cached.signature, signature)) {
      raw = cached.overrides;
    } else {
      const data = readJson<PolicyOverridesFile>(file, { version: 1, updatedAt: 0, overrides: [] });
      raw = Array.isArray(data.overrides) ? data.overrides : [];
      this.layerCache.set(file, { signature, overrides: raw });
    }
    const now = this.now();
    const active = raw.filter((entry) => isUnexpiredPolicyOverride(entry, now));
    // Local pruning stays on disk; the global layer is shared cross-process so reads never
    // mutate it (a writer prunes under `.lock` on the next mutation).
    if (!isStwPaused() && scope === "local" && active.length !== raw.length) {
      this.writeOverrides(active, false, scope);
    }
    return active;
  }

  /**
   * M9.5 3A three-layer merge: Static Defaults -> global (cross-process) -> local (session).
   * Later layers override earlier ones by semantic key (profile for chains/preferred models,
   * model for blacklist, kind for scalar tunables).
   */
  readEffectiveOverrides(): PolicyOverride[] {
    const merged = new Map<string, PolicyOverride>();
    for (const entry of this.readOverrides("global")) {
      merged.set(overrideSemanticKey(entry), entry);
    }
    for (const entry of this.readOverrides("local")) {
      merged.set(overrideSemanticKey(entry), entry);
    }
    return [...merged.values()];
  }

  /** Snapshot all layers + the merged effective override list. */
  getOverrides(): {
    local: PolicyOverride[];
    global: PolicyOverride[];
    effective: PolicyOverride[];
  } {
    const local = this.readOverrides("local");
    const global = this.readOverrides("global");
    return { local, global, effective: this.readEffectiveOverrides() };
  }

  /** Read the raw file from disk bypassing the stat cache (used inside `.lock` critical sections). */
  private readOverridesFromDisk(
    scope: OverrideScope,
    options: { skipTtlPrune?: boolean } = {},
  ): PolicyOverride[] {
    const file = this.overridesFile(scope);
    const data = readJson<PolicyOverridesFile>(file, { version: 1, updatedAt: 0, overrides: [] });
    const raw = Array.isArray(data.overrides) ? data.overrides : [];
    if (options.skipTtlPrune) return raw;
    const now = this.now();
    return raw.filter((entry) => isUnexpiredPolicyOverride(entry, now));
  }

  /**
   * M9.5 P1-3: run a full read-modify-write of one override layer inside a single `.lock`
   * critical section (fresh disk read -> drop expired -> mutate -> atomic rename), so
   * concurrent writers never lose each other's updates. `mutate` returns `undefined` when no
   * change is needed (no write, no notify).
   */
  private mutateOverrides(
    scope: OverrideScope,
    mutate: (active: PolicyOverride[]) => PolicyOverride[] | undefined,
    notify = true,
    options: { skipTtlPrune?: boolean } = {},
  ): { changed: boolean; overrides: PolicyOverride[] } {
    const file = this.overridesFile(scope);
    ensureParentDir(file);
    let changed = false;
    let result: PolicyOverride[] = [];
    withFileLockSync(
      `${file}${OVERRIDES_LOCK_SUFFIX}`,
      () => {
        const active = this.readOverridesFromDisk(scope, options);
        const next = mutate(active);
        if (!next) {
          result = active;
          return;
        }
        const payload: PolicyOverridesFile = {
          version: 1,
          updatedAt: this.now(),
          overrides: next,
        };
        atomicWriteFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
        this.layerCache.delete(file);
        changed = true;
        result = next;
      },
      this.lockOptions,
    );
    if (changed && notify) this.onOverridesChanged?.(this.readEffectiveOverrides());
    return { changed, overrides: result };
  }

  private writeOverrides(
    overrides: PolicyOverride[],
    notify = true,
    scope: OverrideScope = "local",
  ): void {
    const file = this.overridesFile(scope);
    ensureParentDir(file);
    // M9.5 3A: cross-process `.lock` (O_EXCL + stale reclaim) + atomic rename write.
    withFileLockSync(`${file}${OVERRIDES_LOCK_SUFFIX}`, () => {
      const payload: PolicyOverridesFile = {
        version: 1,
        updatedAt: this.now(),
        overrides,
      };
      atomicWriteFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
    }, this.lockOptions);
    this.layerCache.delete(file);
    if (notify) this.onOverridesChanged?.(this.readEffectiveOverrides());
  }

  setOverride(
    input: Pick<PolicyOverride, "id" | "kind" | "value"> & {
      ttlMs?: number;
      reason?: string;
    },
    scope: OverrideScope = "local",
  ): PolicyOverride {
    const now = this.now();
    const ttlMs =
      typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.round(input.ttlMs)
        : DEFAULT_OVERRIDE_TTL_MS;
    const entry: PolicyOverride = {
      id: input.id,
      kind: input.kind,
      value: input.value,
      createdAt: now,
      expiresAt: now + ttlMs,
      ...(input.reason ? { reason: input.reason } : {}),
    };
    this.mutateOverrides(scope, (active) => [
      ...active.filter((existing) => existing.id !== entry.id),
      entry,
    ]);
    return entry;
  }

  removeOverride(id: string, scope: OverrideScope = "local"): boolean {
    const { changed } = this.mutateOverrides(scope, (active) => {
      const next = active.filter((entry) => entry.id !== id);
      return next.length === active.length ? undefined : next;
    });
    return changed;
  }

  /** Clear one override layer (default local). The global layer keeps other processes' overrides. */
  resetOverrides(scope: OverrideScope = "local"): PolicyOverride[] {
    this.mutateOverrides(scope, () => [], true);
    return this.readEffectiveOverrides();
  }

  /** Hot-merged errorHandling config from both global and local override layers. */
  getErrorHandlingOverrides(): ReturnType<typeof loadErrorHandlingLayers>["config"] {
    return loadErrorHandlingLayers({
      base: DEFAULT_ERROR_HANDLING_CONFIG,
      globalPath: this.overridesFile("global"),
      localPath: this.overridesFile("local"),
    }).config;
  }

  /** Set or clear a single error rule override inside the requested override layer (fully under lock). */
  setErrorRuleOverride(input: ErrorRuleOverride, scope: OverrideScope = "local"): PolicyOverride {
    const id = `error-rule:${input.id}`;
    const now = this.now();
    let written: PolicyOverride | undefined;
    this.mutateOverrides(scope, (active) => {
      const existing = active.find((entry) => entry.id === id);
      const prevValue = asRecord(existing?.value) ?? {};
      const prevRules = Array.isArray(prevValue.rules) ? prevValue.rules : [];
      const nextRules = [
        ...prevRules.filter((rule) => asRecord(rule)?.id !== input.id),
        input,
      ];
      written = {
        id,
        kind: "errorHandling",
        value: { ...prevValue, rules: nextRules },
        createdAt: now,
        expiresAt: now + DEFAULT_OVERRIDE_TTL_MS,
        reason: `error rule override: ${input.id}`,
      };
      return [...active.filter((entry) => entry.id !== id), written];
    });
    return written!;
  }

  resetErrorRuleOverride(ruleId: string | undefined, scope: OverrideScope = "local"): boolean {
    const { changed } = this.mutateOverrides(scope, (active) => {
      const next = ruleId
        ? active.filter((entry) => entry.id !== `error-rule:${ruleId}`)
        : active.filter((entry) => !entry.id.startsWith("error-rule:"));
      return next.length === active.length ? undefined : next;
    });
    return changed;
  }

  /**
   * M9.8 STW: extend every active override's `createdAt` / `expiresAt` on unfreeze by the exact
   * frozen duration. Keeps wall-clock timestamps in `policy-overrides.json` for full backward
   * compatibility with cross-restart reads and legacy tests.
   */
  shiftOverridesTtl(deltaMs: number): void {
    const delta = Math.max(0, Math.floor(deltaMs));
    if (delta <= 0) return;
    const now = this.now();
    for (const scope of ["global", "local"] as const) {
      const file = this.overridesFile(scope);
      if (!existsSync(file)) continue;
      // P1-1: read ALL entries before shifting (skip wall-clock TTL pruning), shift by the
      // frozen delta, then prune once against the current wall clock and persist atomically.
      this.mutateOverrides(
        scope,
        (all) =>
          all
            .map((entry) => ({
              ...entry,
              createdAt: entry.createdAt + delta,
              expiresAt: entry.expiresAt + delta,
            }))
            .filter((entry) => entry.expiresAt > now),
        false,
        { skipTtlPrune: true },
      );
    }
  }

  setSoftRejectTokenThreshold(
    threshold: number,
    ttlMs?: number,
    scope: OverrideScope = "local",
  ): PolicyOverride {
    const safe = Number.isFinite(threshold)
      ? Math.max(0, Math.min(1_000_000, Math.round(threshold)))
      : DEFAULT_SOFT_REJECT_TOKEN_THRESHOLD;
    return this.setOverride(
      {
        id: "softRejectTokenThreshold",
        kind: "softRejectTokenThreshold",
        value: safe,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        reason: "L0 soft-reject token budget",
      },
      scope,
    );
  }

  setPatrolStepMs(stepMs: number, ttlMs?: number, scope: OverrideScope = "local"): PolicyOverride {
    const safe = Number.isFinite(stepMs) ? Math.max(1_000, Math.round(stepMs)) : 60_000;
    return this.setOverride(
      {
        id: "patrolStepMs",
        kind: "patrolStepMs",
        value: safe,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        reason: "L1 patrol step tuning",
      },
      scope,
    );
  }

  blacklistModel(model: string, ttlMs?: number, scope: OverrideScope = "local"): PolicyOverride {
    return this.setOverride(
      {
        id: `blacklist:${model}`,
        kind: "blacklist",
        value: model,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        reason: "temporary model blacklist / cooldown",
      },
      scope,
    );
  }

  setPriority(
    profile: string,
    chain: readonly string[],
    ttlMs?: number,
    scope: OverrideScope = "local",
  ): PolicyOverride {
    return this.setOverride(
      {
        id: `priority:${profile}`,
        kind: "priority",
        value: { profile, chain: [...chain] },
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        reason: "temporary model priority override",
      },
      scope,
    );
  }

  /** M9.5 3A: per-profile preferred primary model (prepended to that profile's priority chain). */
  setPreferredModel(
    profile: string,
    model: string,
    ttlMs?: number,
    scope: OverrideScope = "local",
  ): PolicyOverride {
    return this.setOverride(
      {
        id: `preferredModel:${profile}`,
        kind: "preferredModel",
        value: { profile, model },
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        reason: "temporary preferred primary model",
      },
      scope,
    );
  }

  /**
   * M9.5 1A: one-shot structured escalation to the parent orchestrator through the active
   * BridgeHost.escalateWorkerError channel (or an injected sink). Awaits the real result and
   * validates boolean/`{ ok: false }` rejections so an unresolved Promise is never reported as
   * success. Never throws.
   */
  async escalateError(input: {
    worker: string;
    taskId?: string;
    errorMessage?: string;
    reason?: string;
    summary?: string;
    diagnostic?: Record<string, unknown>;
    classifiedError?: ErrorRoutingEscalationLike["classifiedError"];
  }): Promise<{ ok: boolean; error?: string; escalated?: boolean; result?: unknown }> {
    const worker = (input.worker ?? "").trim();
    if (!worker) return { ok: false, error: "missing_worker" };
    const payload: ErrorRoutingEscalationLike = {
      worker,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.diagnostic ? { diagnostic: input.diagnostic } : {}),
      ...(input.classifiedError ? { classifiedError: input.classifiedError } : {}),
      at: this.now(),
    };
    try {
      let result: unknown;
      if (typeof this.escalateErrorSink === "function") {
        result = await this.escalateErrorSink(worker, payload);
      } else {
        const host = activeBridgeHostForEscalation();
        if (!host || typeof host.escalateWorkerError !== "function") {
          return { ok: false, error: "escalate_unavailable" };
        }
        result = await host.escalateWorkerError(worker, payload);
      }
      if (result === false) {
        return { ok: false, error: "escalate_rejected_or_not_deferred", result };
      }
      if (result && typeof result === "object") {
        const record = result as { ok?: unknown; error?: unknown; reason?: unknown };
        if (record.ok === false) {
          const detail =
            (typeof record.error === "string" && record.error.trim()) ||
            (typeof record.reason === "string" && record.reason.trim()) ||
            "escalate_rejected_or_not_deferred";
          return { ok: false, error: detail, result };
        }
      }
      return { ok: true, escalated: true, result };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Explicitly re-register the current policy (used after external edits to the override file). */
  refresh(): PolicyOverride[] {
    // Force a fresh statSync read of both layers before notifying (external edit awareness).
    this.layerCache.clear();
    const active = this.readEffectiveOverrides();
    this.onOverridesChanged?.(active);
    return active;
  }
}

/** Semantic merge key used by the three-layer override merge. */
export function overrideSemanticKey(entry: PolicyOverride): string {
  const value = entry.value as Record<string, unknown> | string | undefined;
  switch (entry.kind) {
    case "priority":
      return `priority:${String((value as Record<string, unknown> | undefined)?.profile ?? "orchestrator").trim().toLowerCase()}`;
    case "preferredModel":
      return `preferredModel:${String((value as Record<string, unknown> | undefined)?.profile ?? "orchestrator").trim().toLowerCase()}`;
    case "blacklist":
      return `blacklist:${(typeof value === "string" ? value : entry.id).trim().toLowerCase()}`;
    case "errorHandling":
      return entry.id.startsWith("error-rule:") ? `errorHandling:${entry.id}` : "errorHandling";
    default:
      return entry.id ? `${entry.kind}:${entry.id}` : entry.kind;
  }
}

interface BridgeHostEscalationLike {
  escalateWorkerError?: (worker: string, payload: ErrorRoutingEscalationLike) => unknown;
}

/** Look up the active BridgeHost without importing index.ts (avoids a circular dependency). */
function activeBridgeHostForEscalation(): BridgeHostEscalationLike | undefined {
  try {
    const g = globalThis as Record<symbol, unknown>;
    const registry = g[Symbol.for("pi.intersession.bridge.v1")] as
      | { getActiveHost?: () => unknown }
      | undefined;
    const host = registry?.getActiveHost?.();
    return host && typeof host === "object" ? (host as BridgeHostEscalationLike) : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonObservation {
  at: number;
  type: string;
  summary: string;
  evidence?: string[];
  [key: string]: unknown;
}

export interface DaemonMetaMemoryOptions {
  rootDir?: string;
  /** Session-scoped state directory for proposals (`proposals/<id>.md`). */
  stateDir?: string;
  /** Persistent meta-memory directory for core-axioms/cases/observations/playbook. */
  metaMemoryDir?: string;
  now?: () => number;
  staleLockMs?: number;
  lockTimeoutMs?: number;
  onUiNotice?: UiNoticeSink;
  ipcUrl?: string;
  ipcToken?: string;
}

/**
 * Raised when a caller tries to overwrite the auto-rendered `DAEMON-PLAYBOOK.md` mirror directly.
 * The mirror is read-only: all Tier-1 mutations must go through `core-axioms.json` actions so the
 * cross-process lock, the 12,000-char render cap and mirror consistency are never bypassed.
 */
export class DaemonPlaybookReadOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonPlaybookReadOnlyError";
  }
}

/** Guidance shared by the `writePlaybook` method refusal and the tool refusal payload. */
export const PLAYBOOK_READ_ONLY_GUIDANCE =
  "DAEMON-PLAYBOOK.md is an auto-rendered read-only mirror of core-axioms.json; direct writePlaybook overwrite is refused. Use Tier-1 actions promoteToAxiom / updateAxiom / demoteAxiom / removeAxiom instead.";

/**
 * `daemon_meta_memory` — the only daemon tool allowed to touch the three-tier meta-memory
 * (`core-axioms.json` + auto-rendered `DAEMON-PLAYBOOK.md`, `cases.json`, `observations.jsonl`)
 * and L0/system optimisation proposals. State files stay in `stateDir`; meta-memory files stay
 * in `metaMemoryDir`; both are physically sandboxed.
 */
export class DaemonMetaMemory {
  private readonly stateRoot: string;
  private readonly metaRoot: string;
  private readonly now: () => number;
  /** Underlying cross-process-safe store (also used by prompt/guard hooks). */
  readonly store: MetaMemoryStore;

  constructor(options: DaemonMetaMemoryOptions = {}) {
    this.stateRoot = resolveDaemonStateDir(options);
    this.metaRoot = resolveMetaMemoryDir(options);
    this.now = options.now ?? (() => Date.now());
    this.store = new MetaMemoryStore({
      metaMemoryDir: this.metaRoot,
      now: this.now,
      ...(options.staleLockMs !== undefined ? { staleLockMs: options.staleLockMs } : {}),
      ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
      ...(options.onUiNotice ? { onUiNotice: options.onUiNotice } : {}),
      ...(options.ipcUrl !== undefined ? { ipcUrl: options.ipcUrl } : {}),
      ...(options.ipcToken !== undefined ? { ipcToken: options.ipcToken } : {}),
    });
  }

  private path(relativePath: string): string {
    return resolveDaemonPath(relativePath, this.metaRoot);
  }

  private statePath(relativePath: string): string {
    return resolveDaemonPath(relativePath, this.stateRoot);
  }

  // -------------------------------------------------------------------------
  // Playbook mirror + legacy observation helpers
  // -------------------------------------------------------------------------

  readPlaybook(): string {
    const file = this.path("DAEMON-PLAYBOOK.md");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  writePlaybook(_content: string): void {
    throw new DaemonPlaybookReadOnlyError(PLAYBOOK_READ_ONLY_GUIDANCE);
  }

  readObservations(limit = 200): DaemonObservation[] {
    return this.store.readObservations(limit) as unknown as DaemonObservation[];
  }

  appendObservation(input: {
    type: string;
    summary: string;
    at?: number;
    evidence?: string[];
    [key: string]: unknown;
  }): DaemonObservation {
    return this.store.appendObservation(input) as unknown as DaemonObservation;
  }

  recordObservation(input: ObservationInput): ObservationRecord {
    return this.store.recordObservation(input);
  }

  searchObservations(options: ObservationSearchOptions = {}): ObservationSearchResult {
    return this.store.searchObservations(options);
  }

  // -------------------------------------------------------------------------
  // Tier-1 / Tier-2 delegation
  // -------------------------------------------------------------------------

  listAxioms(): CoreAxiom[] {
    return this.store.listAxioms();
  }

  getAxiom(id: string): CoreAxiom | undefined {
    return this.store.getAxiom(id);
  }

  getAxiomsRevision(): string {
    return this.store.getAxiomsRevision();
  }

  getCasesRevision(): string {
    return this.store.getCasesRevision();
  }

  getReadCaseIds(): ReadonlySet<string> {
    return this.store.getReadCaseIds();
  }

  promoteToAxiom(input: PromoteAxiomInput): Promise<AxiomMutationResult> {
    return this.store.promoteToAxiom(input);
  }

  updateAxiom(input: UpdateAxiomInput): Promise<AxiomMutationResult> {
    return this.store.updateAxiom(input);
  }

  demoteAxiom(id: string, options: AxiomMutationOptions = {}): Promise<AxiomMutationResult> {
    return this.store.demoteAxiom(id, options);
  }

  removeAxiom(id: string, options: AxiomMutationOptions = {}): Promise<AxiomMutationResult> {
    return this.store.removeAxiom(id, options);
  }

  listCases(): MetaCase[] {
    return this.store.listCases();
  }

  upsertCase(input: UpsertCaseInput): MetaCase {
    return this.store.upsertCase(input);
  }

  getCase(id: string): MetaCase | undefined {
    return this.store.getCase(id);
  }

  searchCases(
    options: { query?: string; domain?: string; limit?: number } = {},
  ): CaseSummary[] {
    return this.store.searchCases(options);
  }

  // -------------------------------------------------------------------------
  // Proposals (stateDir)
  // -------------------------------------------------------------------------

  draftProposal(id: string, content: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) {
      throw new DaemonPathTraversalError(id, "invalid proposal id");
    }
    const file = this.statePath(`proposals/${id}.md`);
    ensureParentDir(file);
    const header = `# Daemon proposal: ${id}\n\n- createdAt: ${new Date(this.now()).toISOString()}\n- status: drafted\n\n`;
    atomicWriteFileSync(file, `${header}${content}\n`);
    return file;
  }

  listProposals(): string[] {
    const dir = this.statePath("proposals");
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
  }
}

export interface DaemonPulseToolOptions {
  stateDir?: string;
  now?: () => number;
  ipcUrl?: string;
  ipcToken?: string;
}

export interface DaemonToolRegistration {
  daemon_l0_control: DaemonL0Control;
  daemon_meta_memory: DaemonMetaMemory;
  /** Pulse v3 options for `daemon_triggers` / `daemon_memory_pin` (IPC-first + disk fallback). */
  pulse?: DaemonPulseToolOptions;
}

/** Minimal structural shape of Pi's `registerTool` host (keeps this package dependency-free). */
export interface PiToolHost {
  registerTool?: (definition: unknown) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function jsonResult(
  text: string,
  details: Record<string, unknown>,
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  return { content: [{ type: "text", text }], details };
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? "").trim()).filter((item) => item.length > 0);
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  return [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Bind autonomous promotion rate limiting to the real root session when the host provides it.
 * `PI_DELEGATION_ROOT_SESSION_ID` is injected by the bridge worker manager; trusting the
 * model-supplied `params.sessionId` alone would let an LLM rotate the id to bypass the
 * 15-minute per-session autonomous promotion cooldown.
 */
function resolvePromotionSessionId(paramValue: unknown): string | undefined {
  const envRoot = (process.env.PI_DELEGATION_ROOT_SESSION_ID ?? "").trim();
  if (envRoot) return envRoot;
  const fromParam = optionalString(paramValue)?.trim();
  return fromParam ? fromParam : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function resolvePulseToolOptions(registration: DaemonToolRegistration): {
  stateDir: string;
  now: () => number;
  ipcUrl?: string;
  ipcToken?: string;
} {
  const pulse = registration.pulse ?? {};
  return {
    stateDir: pulse.stateDir ?? resolveDaemonStateDir(),
    now: pulse.now ?? (() => Date.now()),
    ...(pulse.ipcUrl !== undefined ? { ipcUrl: pulse.ipcUrl } : {}),
    ...(pulse.ipcToken !== undefined ? { ipcToken: pulse.ipcToken } : {}),
  };
}

/**
 * Run a pulse tool action IPC-first (`POST /ipc/policy-action`) and degrade to direct atomic
 * disk access on old hosts (no IPC env / HTTP 404 / transport failure). Never throws.
 */
async function executePulseToolAction(
  registration: DaemonToolRegistration,
  toolName: "daemon_triggers" | "daemon_memory_pin",
  params: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
  const action = String(params.action ?? "");
  try {
    const pulse = resolvePulseToolOptions(registration);
    const ipc = await callPolicyAction(toolName, params, {
      ...(pulse.ipcUrl !== undefined ? { ipcUrl: pulse.ipcUrl } : {}),
      ...(pulse.ipcToken !== undefined ? { ipcToken: pulse.ipcToken } : {}),
    });
    if (ipc.ok) {
      const result = asRecord(ipc.result);
      const details = { ...result, degraded: false };
      const text = result.ok === false
        ? `${toolName} ${action} rejected: ${String(result.error ?? "unknown_error")}`
        : `${toolName} ${action} ok\n${JSON.stringify(result)}`;
      return jsonResult(text, details);
    }
    if (ipc.notFound || ipc.transport) {
      // Old host without `/ipc/policy-action` (404) or no IPC env: degrade to local disk.
      const result =
        toolName === "daemon_triggers"
          ? applyTriggerAction(pulse.stateDir, params, pulse.now())
          : applyMemoryPinAction(pulse.stateDir, params, pulse.now());
      const details = { ...result, degraded: true };
      const text = result.ok === false
        ? `${toolName} ${action} rejected: ${String(result.error ?? "unknown_error")} (degraded local fallback)`
        : `${toolName} ${action} ok (degraded local fallback)\n${JSON.stringify(result)}`;
      return jsonResult(text, details);
    }
    return jsonResult(`${toolName} ${action} failed: ${ipc.error}`, {
      ok: false,
      error: ipc.error,
      degraded: false,
    });
  } catch (error) {
    return jsonResult(`${toolName} ${action} failed: ${errorText(error)}`, {
      ok: false,
      error: errorText(error),
    });
  }
}

/**
 * Build the daemon-only Pi tool definitions backed by an existing daemon registration.
 * The daemon tool whitelist stays STRICTLY 8 tools: `task_status`, `worker_history`,
 * `worker_model`, `advisory_steer`, `daemon_l0_control`, `daemon_meta_memory`,
 * `daemon_triggers`, `daemon_memory_pin` — every Tier-1/2/3 meta-memory action lives inside
 * `daemon_meta_memory`.
 */
export function daemonToolDefinitions(registration: DaemonToolRegistration): unknown[] {
  const l0 = registration.daemon_l0_control;
  const meta = registration.daemon_meta_memory;
  return [
    {
      name: "daemon_l0_control",
      label: "Daemon L0 Control",
      description:
        "Read daemon telemetry/cooldown/borrow state and maintain TTL-bound policy overrides (local session layer / global cross-process layer). Locked to the session stateDir.",
      defaultActive: false,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "readMetrics",
              "getRuntimeState",
              "readOverrides",
              "get_overrides",
              "reset_overrides",
              "refresh",
              "setSoftRejectTokenThreshold",
              "setPatrolStepMs",
              "blacklistModel",
              "setPriority",
              "setPreferredModel",
              "set_error_rule",
              "reset_error_rule",
              "escalate_error",
            ],
          },
          scope: { type: "string", enum: ["local", "global"] },
          limit: { type: "number" },
          tail: { type: "boolean" },
          grep: { type: "string" },
          maxChars: { type: "number" },
          value: {},
          ttlMs: { type: "number" },
          model: { type: "string" },
          profile: { type: "string" },
          chain: { type: "array", items: { type: "string" } },
          worker: { type: "string" },
          ruleId: { type: "string" },
          rule: { type: "object" },
          taskId: { type: "string" },
          reason: { type: "string" },
          summary: { type: "string" },
          diagnostic: { type: "object" },
        },
        required: ["action"],
      },
      async execute(_toolCallId: string, raw: unknown) {
        const params = asRecord(raw);
        const action = String(params.action ?? "");
        const scope: OverrideScope = params.scope === "global" ? "global" : "local";
        try {
          switch (action) {
            case "readMetrics": {
              const limit = typeof params.limit === "number" ? params.limit : undefined;
              const tail = typeof params.tail === "boolean" ? params.tail : undefined;
              const grep = typeof params.grep === "string" ? params.grep : undefined;
              const maxChars =
                typeof params.maxChars === "number" &&
                Number.isFinite(params.maxChars) &&
                params.maxChars > 0
                  ? Math.min(Math.floor(params.maxChars), METRICS_TOOL_MAX_CHARS)
                  : METRICS_TOOL_MAX_CHARS;
              const events = l0.readMetrics({
                ...(limit !== undefined ? { limit } : {}),
                ...(tail !== undefined ? { tail } : {}),
                ...(grep ? { grep } : {}),
              });
              const text = formatMetricsForTool(events, maxChars);
              return jsonResult(text, {
                count: events.length,
                maxChars,
                truncated: text.includes("[truncated "),
              });
            }
            case "getRuntimeState":
              return jsonResult("daemon runtime state", { state: l0.getRuntimeState() });
            case "readOverrides":
              return jsonResult("active policy overrides", {
                scope,
                overrides: l0.readOverrides(scope),
              });
            case "get_overrides": {
              const snapshot = l0.getOverrides();
              return jsonResult("layered policy overrides", {
                scope,
                local: snapshot.local,
                global: snapshot.global,
                effective: snapshot.effective,
                overrides: scope === "global" ? snapshot.global : snapshot.local,
                errorHandling: l0.getErrorHandlingOverrides(),
              });
            }
            case "reset_overrides": {
              const effective = l0.resetOverrides(scope);
              return jsonResult(`policy overrides reset (${scope})`, {
                scope,
                effective,
              });
            }
            case "refresh":
              return jsonResult("policy refreshed", { overrides: l0.refresh() });
            case "setSoftRejectTokenThreshold":
              return jsonResult("soft-reject threshold set", {
                scope,
                override: l0.setSoftRejectTokenThreshold(
                  Number(params.value),
                  params.ttlMs as number | undefined,
                  scope,
                ),
              });
            case "setPatrolStepMs":
              return jsonResult("patrol step set", {
                scope,
                override: l0.setPatrolStepMs(
                  Number(params.value),
                  params.ttlMs as number | undefined,
                  scope,
                ),
              });
            case "blacklistModel":
              return jsonResult("model blacklisted", {
                scope,
                override: l0.blacklistModel(
                  String(params.model ?? ""),
                  params.ttlMs as number | undefined,
                  scope,
                ),
              });
            case "setPriority": {
              const chain = Array.isArray(params.chain)
                ? params.chain.filter((v): v is string => typeof v === "string")
                : [];
              return jsonResult("model priority set", {
                scope,
                override: l0.setPriority(
                  String(params.profile ?? "orchestrator"),
                  chain,
                  params.ttlMs as number | undefined,
                  scope,
                ),
              });
            }
            case "setPreferredModel":
              return jsonResult("preferred model set", {
                scope,
                override: l0.setPreferredModel(
                  String(params.profile ?? "orchestrator"),
                  String(params.model ?? ""),
                  params.ttlMs as number | undefined,
                  scope,
                ),
              });
            case "set_error_rule": {
              const rawRule = asRecord(params.rule) ?? {};
              const ruleId = String(params.ruleId ?? rawRule.id ?? "");
              if (!ruleId.trim()) {
                return jsonResult("set_error_rule requires ruleId or rule.id", { ok: false });
              }
              const delaysSec = rawRule.delaysSec ?? params.delaysSec;
              const override: ErrorRuleOverride = {
                id: ruleId.trim(),
                ...(rawRule.enabled !== undefined ? { enabled: Boolean(rawRule.enabled) } : {}),
                ...(Array.isArray(delaysSec)
                  ? { delaysSec: delaysSec.filter((d): d is number => typeof d === "number") }
                  : {}),
                ...(typeof rawRule.action === "string"
                  ? { action: rawRule.action as ErrorRuleOverride["action"] }
                  : {}),
                ...(typeof rawRule.modelCooldownSec === "number"
                  ? { modelCooldownSec: rawRule.modelCooldownSec }
                  : {}),
                ...(typeof rawRule.studioHoldSec === "number"
                  ? { studioHoldSec: rawRule.studioHoldSec }
                  : {}),
                ...(Array.isArray(rawRule.progressiveHoldSec)
                  ? { progressiveHoldSec: rawRule.progressiveHoldSec as number[] }
                  : {}),
                ...(Array.isArray(rawRule.messageAny)
                  ? { messageAny: rawRule.messageAny as string[] }
                  : {}),
                ...(Array.isArray(rawRule.messageRegex)
                  ? { messageRegex: rawRule.messageRegex as string[] }
                  : {}),
                ...(Array.isArray(rawRule.statusCodes)
                  ? { statusCodes: rawRule.statusCodes as ErrorRuleOverride["statusCodes"] }
                  : {}),
              };
              const entry = l0.setErrorRuleOverride(override, scope);
              return jsonResult(`error rule override set: ${override.id}`, {
                scope,
                override: entry,
                errorHandling: l0.getErrorHandlingOverrides(),
              });
            }
            case "reset_error_rule": {
              const ruleId = typeof params.ruleId === "string" && params.ruleId.trim()
                ? params.ruleId.trim()
                : undefined;
              const removed = l0.resetErrorRuleOverride(ruleId, scope);
              return jsonResult(`error rule override reset (${ruleId ?? "all"})`, {
                scope,
                removed,
                errorHandling: l0.getErrorHandlingOverrides(),
              });
            }
            case "escalate_error": {
              const diagnostic =
                params.diagnostic && typeof params.diagnostic === "object"
                  ? (params.diagnostic as Record<string, unknown>)
                  : undefined;
              const escalateInput = {
                worker: String(params.worker ?? ""),
                ...(typeof params.taskId === "string" && params.taskId.trim()
                  ? { taskId: params.taskId.trim() }
                  : {}),
                ...(typeof params.summary === "string" ? { summary: params.summary } : {}),
                ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
                ...(typeof params.value === "string" ? { errorMessage: params.value } : {}),
                ...(diagnostic ? { diagnostic } : {}),
              };
              // M9.5 P0-1: IPC-first (`POST /ipc/policy-action` -> foreground onPolicyAction ->
              // BridgeHost.escalateWorkerError). Only when no IPC env is configured (same-process
              // tests / old host 404) fall back to the in-process globalThis bridge host.
              try {
                const pulse = resolvePulseToolOptions(registration);
                const ipc = await callPolicyAction("escalate_error", params, {
                  ...(pulse.ipcUrl !== undefined ? { ipcUrl: pulse.ipcUrl } : {}),
                  ...(pulse.ipcToken !== undefined ? { ipcToken: pulse.ipcToken } : {}),
                });
                if (ipc.ok) {
                  const result = asRecord(ipc.result);
                  const ok = result.ok !== false;
                  const details = { ...result, ok, degraded: false };
                  return jsonResult(
                    ok
                      ? "worker error escalated"
                      : `escalation failed: ${String(result.error ?? "unknown")}`,
                    details,
                  );
                }
                if (!ipc.notFound && !ipc.transport) {
                  const error = ipc.error ?? "escalate_rejected";
                  return jsonResult(`escalation failed: ${error}`, {
                    ok: false,
                    error,
                    degraded: false,
                  });
                }
              } catch {
                // Fall through to the in-process fallback below.
              }
              const result = await l0.escalateError(escalateInput);
              return jsonResult(
                result.ok ? "worker error escalated" : `escalation failed: ${result.error ?? "unknown"}`,
                { ...result, degraded: true },
              );
            }
            default:
              return jsonResult(`Unknown daemon_l0_control action: ${action}`, { ok: false });
          }
        } catch (error) {
          return jsonResult(`daemon_l0_control failed: ${errorText(error)}`, { ok: false });
        }
      },
    },
    {
      name: "daemon_meta_memory",
      label: "Daemon Meta Memory",
      description:
        "Three-tier meta-memory + proposals. Tier-1 core-axioms.json (auto-mirrored DAEMON-PLAYBOOK.md), Tier-2 cases.json (mandatory antiTrigger), Tier-3 observations.jsonl (rolling cap 500).",
      defaultActive: false,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "readPlaybook",
              "writePlaybook",
              "readObservations",
              "appendObservation",
              "draftProposal",
              "listProposals",
              "listAxioms",
              "getAxiom",
              "promoteToAxiom",
              "updateAxiom",
              "demoteAxiom",
              "removeAxiom",
              "upsertCase",
              "getCase",
              "searchCases",
              "recordObservation",
              "searchObservations",
            ],
          },
          id: { type: "string" },
          caseId: { type: "string" },
          axiomId: { type: "string" },
          domain: { type: "string" },
          title: { type: "string" },
          trigger: { type: "string" },
          antiTrigger: { type: "string" },
          symptom: { type: "string" },
          rootCause: { type: "string" },
          remediation: {},
          signature: { type: "string" },
          query: { type: "string" },
          sessionId: { type: "string" },
          humanAuthorized: { type: "boolean" },
          directSteerEvidence: { type: "string" },
          expectedRevision: { type: "string" },
          hitCount: { type: "number" },
          verifiedSessions: { type: "array", items: { type: "string" } },
          source: { type: "string" },
          grep: { type: "string" },
          tail: { type: "boolean" },
          limit: { type: "number" },
          maxChars: { type: "number" },
          actionTaken: { type: "string" },
          verifiedOutcome: { type: "string" },
          evidence: {},
          worker: { type: "string" },
          model: { type: "string" },
          at: { type: "number" },
          type: { type: "string" },
          summary: { type: "string" },
          content: { type: "string" },
        },
        required: ["action"],
      },
      async execute(_toolCallId: string, raw: unknown) {
        const params = asRecord(raw);
        const action = String(params.action ?? "");
        const targetId = String(params.id ?? params.axiomId ?? params.caseId ?? "");
        try {
          switch (action) {
            case "readPlaybook":
              return jsonResult(meta.readPlaybook(), { playbook: meta.readPlaybook() });
            case "writePlaybook":
              return jsonResult(PLAYBOOK_READ_ONLY_GUIDANCE, {
                ok: false,
                refused: true,
                reason: "playbook_read_only",
                guidance: ["promoteToAxiom", "updateAxiom", "demoteAxiom", "removeAxiom"],
              });
            case "readObservations":
              return jsonResult("daemon observations", {
                observations: meta.readObservations(
                  typeof params.limit === "number" ? params.limit : 200,
                ),
              });
            case "appendObservation":
              return jsonResult("observation appended", {
                observation: meta.appendObservation({
                  type: String(params.type ?? "pattern"),
                  summary: String(params.summary ?? ""),
                }),
              });
            case "draftProposal":
              return jsonResult("proposal drafted", {
                path: meta.draftProposal(String(params.id ?? ""), String(params.content ?? "")),
              });
            case "listProposals":
              return jsonResult("daemon proposals", { proposals: meta.listProposals() });
            case "listAxioms": {
              const axioms = meta.listAxioms();
              const revision = meta.getAxiomsRevision();
              return jsonResult(
                JSON.stringify({ revision, axioms }, null, 2),
                { revision, axioms },
              );
            }
            case "getAxiom": {
              const axiom = meta.getAxiom(targetId);
              if (!axiom) {
                return jsonResult(`axiom not found: ${targetId}`, { ok: false, axiom: null });
              }
              return jsonResult(JSON.stringify(axiom, null, 2), { axiom });
            }
            case "promoteToAxiom": {
              const promotionSessionId = resolvePromotionSessionId(params.sessionId);
              const result = await meta.promoteToAxiom({
                ...(optionalString(params.caseId) ? { caseId: optionalString(params.caseId) } : {}),
                ...(promotionSessionId ? { sessionId: promotionSessionId } : {}),
                ...(params.humanAuthorized === true ? { humanAuthorized: true } : {}),
                ...(optionalString(params.directSteerEvidence)
                  ? { directSteerEvidence: optionalString(params.directSteerEvidence) }
                  : {}),
                ...(optionalString(params.id) ? { id: optionalString(params.id) } : {}),
                ...(optionalString(params.title) ? { title: optionalString(params.title) } : {}),
                ...(optionalString(params.domain) ? { domain: optionalString(params.domain) } : {}),
                ...(optionalString(params.trigger) ? { trigger: optionalString(params.trigger) } : {}),
                ...(optionalString(params.antiTrigger)
                  ? { antiTrigger: optionalString(params.antiTrigger) }
                  : {}),
                ...(optionalString(params.symptom) ? { symptom: optionalString(params.symptom) } : {}),
                ...(optionalString(params.rootCause)
                  ? { rootCause: optionalString(params.rootCause) }
                  : {}),
                ...(params.remediation !== undefined
                  ? { remediation: stringList(params.remediation) }
                  : {}),
                ...(optionalString(params.expectedRevision)
                  ? { expectedRevision: optionalString(params.expectedRevision) }
                  : {}),
              });
              return jsonResult(JSON.stringify(result, null, 2), { ...result });
            }
            case "updateAxiom": {
              const result = await meta.updateAxiom({
                id: targetId,
                ...(optionalString(params.title) ? { title: optionalString(params.title) } : {}),
                ...(optionalString(params.domain) ? { domain: optionalString(params.domain) } : {}),
                ...(optionalString(params.trigger) ? { trigger: optionalString(params.trigger) } : {}),
                ...(optionalString(params.antiTrigger)
                  ? { antiTrigger: optionalString(params.antiTrigger) }
                  : {}),
                ...(optionalString(params.symptom) ? { symptom: optionalString(params.symptom) } : {}),
                ...(optionalString(params.rootCause)
                  ? { rootCause: optionalString(params.rootCause) }
                  : {}),
                ...(params.remediation !== undefined
                  ? { remediation: stringList(params.remediation) }
                  : {}),
                ...(typeof params.hitCount === "number" ? { hitCount: params.hitCount } : {}),
                ...(Array.isArray(params.verifiedSessions)
                  ? { verifiedSessions: stringList(params.verifiedSessions) }
                  : {}),
                ...(optionalString(params.source) ? { source: optionalString(params.source) } : {}),
                ...(optionalString(params.expectedRevision)
                  ? { expectedRevision: optionalString(params.expectedRevision) }
                  : {}),
              });
              return jsonResult(JSON.stringify(result, null, 2), { ...result });
            }
            case "demoteAxiom": {
              const result = await meta.demoteAxiom(targetId, {
                ...(optionalString(params.sessionId) ? { sessionId: optionalString(params.sessionId) } : {}),
                ...(optionalString(params.expectedRevision)
                  ? { expectedRevision: optionalString(params.expectedRevision) }
                  : {}),
              });
              return jsonResult(JSON.stringify(result, null, 2), { ...result });
            }
            case "removeAxiom": {
              const result = await meta.removeAxiom(targetId, {
                ...(optionalString(params.expectedRevision)
                  ? { expectedRevision: optionalString(params.expectedRevision) }
                  : {}),
              });
              return jsonResult(JSON.stringify(result, null, 2), { ...result });
            }
            case "upsertCase": {
              const created = meta.upsertCase({
                ...(optionalString(params.id) ? { id: optionalString(params.id) } : {}),
                ...(optionalString(params.domain) ? { domain: optionalString(params.domain) } : {}),
                signature: String(params.signature ?? ""),
                symptom: String(params.symptom ?? ""),
                antiTrigger: String(params.antiTrigger ?? ""),
                ...(optionalString(params.rootCause)
                  ? { rootCause: optionalString(params.rootCause) }
                  : {}),
                ...(params.remediation !== undefined
                  ? { remediation: stringList(params.remediation) }
                  : {}),
                ...(optionalString(params.sessionId) ? { sessionId: optionalString(params.sessionId) } : {}),
                ...(typeof params.hitCount === "number" ? { hitCount: params.hitCount } : {}),
                ...(Array.isArray(params.verifiedSessions)
                  ? { verifiedSessions: stringList(params.verifiedSessions) }
                  : {}),
                ...(optionalString(params.expectedRevision)
                  ? { expectedRevision: optionalString(params.expectedRevision) }
                  : {}),
              });
              return jsonResult(JSON.stringify(created, null, 2), { case: created });
            }
            case "getCase": {
              const found = meta.getCase(targetId);
              if (!found) {
                return jsonResult(`case not found: ${targetId}`, { ok: false, case: null });
              }
              return jsonResult(JSON.stringify(found, null, 2), {
                case: found,
                readCaseIds: [...meta.getReadCaseIds()],
              });
            }
            case "searchCases": {
              const cases = meta.searchCases({
                ...(optionalString(params.query) ? { query: optionalString(params.query) } : {}),
                ...(optionalString(params.domain) ? { domain: optionalString(params.domain) } : {}),
                ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
              });
              return jsonResult(JSON.stringify(cases, null, 2), { cases });
            }
            case "recordObservation": {
              const observation = meta.recordObservation({
                ...(optionalString(params.sessionId) ? { sessionId: optionalString(params.sessionId) } : {}),
                ...(optionalString(params.signature) ? { signature: optionalString(params.signature) } : {}),
                ...(optionalString(params.symptom) ? { symptom: optionalString(params.symptom) } : {}),
                ...(optionalString(params.actionTaken)
                  ? { actionTaken: optionalString(params.actionTaken) }
                  : {}),
                ...(optionalString(params.verifiedOutcome)
                  ? { verifiedOutcome: optionalString(params.verifiedOutcome) }
                  : {}),
                ...(params.evidence !== undefined ? { evidence: params.evidence } : {}),
                ...(optionalString(params.worker) ? { worker: optionalString(params.worker) } : {}),
                ...(optionalString(params.model) ? { model: optionalString(params.model) } : {}),
                ...(typeof params.at === "number" ? { at: params.at } : {}),
              });
              return jsonResult(JSON.stringify(observation, null, 2), { observation });
            }
            case "searchObservations": {
              const result = meta.searchObservations({
                ...(optionalString(params.grep) ? { grep: optionalString(params.grep) } : {}),
                ...(typeof params.tail === "boolean" ? { tail: params.tail } : {}),
                ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
                ...(typeof params.maxChars === "number" ? { maxChars: params.maxChars } : {}),
              });
              return jsonResult(result.text, { ...result, text: undefined });
            }
            default:
              return jsonResult(`Unknown daemon_meta_memory action: ${action}`, { ok: false });
          }
        } catch (error) {
          return jsonResult(`daemon_meta_memory failed: ${errorText(error)}`, {
            ok: false,
            error: errorText(error),
          });
        }
      },
    },
    {
      name: "daemon_triggers",
      label: "Daemon Triggers",
      description:
        "Pulse v3 trigger engine: one-shot/periodic timers (delaySec>=5, intervalSec>=15, maxRuns<=100, ttlMinutes<=1440, autoPauseWhenTreeIdle) + cross-agent output-stream watchers (keywords/regex with static anti-ReDoS validation, sources default assistant/tool_result/stderr, cooldownSec>=5, maxHits<=100) + M9.4 zero-token metric watches (add_metric_watch: ctx_tokens/ctx_pct/status_dwell_sec/tool_dwell_sec/stream_silence_sec/reply_delta_sec/error_streak/retry_streak with declarative autoActions switch_model/advisory_steer/prefetch_history/ui_notice/record_observation and wakeDaemon modes). Persisted to <stateDir>/triggers.json; IPC-first with graceful local fallback.",
      defaultActive: false,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["add_timer", "add_watch", "add_metric_watch", "remove", "list", "clear"],
          },
          id: { type: "string" },
          kind: {
            type: "string",
            enum: ["one_shot", "periodic", "all", "timers", "watches", "metric_watches"],
          },
          delaySec: { type: "number" },
          intervalSec: { type: "number" },
          maxRuns: { type: "number" },
          ttlMinutes: { type: "number" },
          autoPauseWhenTreeIdle: { type: "boolean" },
          prompt: { type: "string" },
          label: { type: "string" },
          targetWorker: { type: "string" },
          targetProfile: { type: "string" },
          sources: {
            type: "array",
            items: { type: "string", enum: ["assistant", "tool_call", "tool_result", "stderr"] },
          },
          keywords: { type: "array", items: { type: "string" } },
          matchMode: { type: "string", enum: ["any", "all"] },
          caseSensitive: { type: "boolean" },
          excludeKeywords: { type: "array", items: { type: "string" } },
          regex: { type: "string" },
          once: { type: "boolean" },
          cooldownSec: { type: "number" },
          maxHits: { type: "number" },
          note: { type: "string" },
          metric: {
            type: "string",
            enum: [
              "ctx_tokens",
              "ctx_pct",
              "status_dwell_sec",
              "tool_dwell_sec",
              "stream_silence_sec",
              "reply_delta_sec",
              "error_streak",
              "retry_streak",
            ],
          },
          op: { type: "string", enum: [">=", ">", "<=", "<", "=="] },
          threshold: { type: "number" },
          targetStatus: {
            anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          },
          toolName: { type: "string" },
          requireZeroProcessActivity: { type: "boolean" },
          wakeDaemon: { type: "string", enum: ["always", "on_action_error", "never"] },
          autoActions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: [
                    "switch_model",
                    "advisory_steer",
                    "prefetch_history",
                    "ui_notice",
                    "record_observation",
                  ],
                },
                model: { type: "string" },
                thinkingLevel: { type: "string" },
                interrupt: { type: "boolean" },
                recover: { type: "boolean" },
                reason: { type: "string" },
                message: { type: "string" },
                urgent: { type: "boolean" },
                limit: { type: "number" },
                tail: { type: "boolean" },
                onlyErrors: { type: "boolean" },
                includeTools: { type: "boolean" },
                grep: { type: "string" },
                title: { type: "string" },
                level: { type: "string", enum: ["info", "warning", "error"] },
                dedupeKey: { type: "string" },
                category: { type: "string" },
                summary: { type: "string" },
              },
              required: ["type"],
            },
          },
        },
        required: ["action"],
      },
      async execute(_toolCallId: string, raw: unknown) {
        return executePulseToolAction(registration, "daemon_triggers", asRecord(raw));
      },
    },
    {
      name: "daemon_memory_pin",
      label: "Daemon Memory Pin",
      description:
        "Pulse v3 traceless memory: explicit pins (<=12 active, <=4000 chars total, default ttlMinutes=120) + set_turn_note (single-line <=160 chars) written into the rolling 40-line <stateDir>/pulse-memory.json ledger. IPC-first with graceful local fallback.",
      defaultActive: false,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "pin",
              "update_pin",
              "unpin",
              "list_pins",
              "clear_pins",
              "set_turn_note",
            ],
          },
          id: { type: "string" },
          content: { type: "string" },
          label: { type: "string" },
          ttlMinutes: { type: "number" },
          note: { type: "string" },
          text: { type: "string" },
        },
        required: ["action"],
      },
      async execute(_toolCallId: string, raw: unknown) {
        return executePulseToolAction(registration, "daemon_memory_pin", asRecord(raw));
      },
    },
  ];
}

/**
 * Register the daemon-only tools with a Pi host. No-op unless the active profile is `daemon`,
 * so a policy misconfiguration cannot expose the control plane to business roles.
 */
export function registerDaemonToolsForPi(
  pi: unknown,
  options: DaemonL0ControlOptions & DaemonMetaMemoryOptions & { profile?: string } = {},
): DaemonToolRegistration | undefined {
  const registration = registerDaemonTools(options);
  if (!registration) return undefined;
  const host = pi as PiToolHost | undefined;
  if (typeof host?.registerTool !== "function") return registration;
  for (const definition of daemonToolDefinitions(registration)) {
    host.registerTool(definition);
  }
  return registration;
}

let registeredDaemonTools: DaemonToolRegistration | undefined;

/**
 * Register the two daemon-only tools. Returns `undefined` for every other profile, so even a
 * policy bug cannot expose the control plane to business roles.
 */
export function registerDaemonTools(
  options: DaemonL0ControlOptions & DaemonMetaMemoryOptions & { profile?: string } = {},
): DaemonToolRegistration | undefined {
  const profile = options.profile ?? process.env.PI_DELEGATION_PROFILE;
  if (profile !== "daemon") return undefined;
  const l0 = new DaemonL0Control(options);
  const meta = new DaemonMetaMemory(options);
  const pulse: DaemonPulseToolOptions = {
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.ipcUrl ? { ipcUrl: options.ipcUrl } : {}),
    ...(options.ipcToken ? { ipcToken: options.ipcToken } : {}),
  };
  registeredDaemonTools = {
    daemon_l0_control: l0,
    daemon_meta_memory: meta,
    pulse,
  };
  return registeredDaemonTools;
}

export function getRegisteredDaemonTools(): DaemonToolRegistration | undefined {
  return registeredDaemonTools;
}

export function resetDaemonTools(): void {
  registeredDaemonTools = undefined;
}
