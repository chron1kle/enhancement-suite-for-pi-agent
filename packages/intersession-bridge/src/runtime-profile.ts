import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { access, readFile, readdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  isDangerousCleanupRoot,
  isSafeCleanupTarget,
  isSourceOrRepositoryDir,
  safeRm,
  safeRmSync,
  warnUnsafeCleanup,
} from "./cleanup-guards.ts";
import type { ModePolicy } from "./spi.ts";
import type { WorkerContextUsage, WorkerThinkingLevel } from "./types.ts";

/** Default grace window protecting a freshly discarded worker from physical GC. */
export const DEFAULT_DISCARD_GC_GRACE_MS = 30 * 60 * 1000;

const PROC_RUNTIME_DIRNAME = "pi-delegation-runtime";
const PROC_DIR_PREFIX = "proc-";
const PROC_META_FILE = "proc-meta.json";
const POLICY_SNAPSHOT_DIR = "policy-snapshot";
const AGY_PROMPTS_DIR = "agy-prompts";
const SESSION_PROFILE_FILE = "profile.json";
const LEGACY_SESSION_META_FILE = "meta.json";
const DISCARDED_LEDGER_FILE = "discard-ledger.json";
const DEFAULT_PROMPT_SUBDIRS = ["prompts"];

/**
 * Normalize a path for Windows drive-letter case-insensitive prefix checks.
 * Generic filesystem helper: no business-specific literals.
 */
function normalizePathPrefix(target: string): string {
  const resolved = resolve(target);
  return process.platform === "win32" && /^[A-Za-z]:/.test(resolved)
    ? `${resolved[0].toLowerCase()}${resolved.slice(1)}`
    : resolved;
}

/** True when `candidate` is strictly inside `root`, with no traversal escape. */
function isInsideRoot(root: string, candidate: string): boolean {
  if (normalizePathPrefix(candidate) === normalizePathPrefix(root)) return false;
  const rel = relative(root, candidate);
  if (!rel || isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\");
}

/**
 * True when `candidate` is inside (or equal to) any policy-declared legacy sessions
 * root. Historical recoverable session directories are never treated as illegal or
 * orphaned by GC / startup sweeps.
 */
export function sessionStorageIsLegacyDir(
  candidate: string,
  legacySessionsDirs?: readonly string[],
): boolean {
  if (!legacySessionsDirs?.length || !candidate.trim()) return false;
  const target = normalizePathPrefix(resolve(candidate));
  for (const raw of legacySessionsDirs) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const root = normalizePathPrefix(resolve(trimmed));
    if (target === root || target.startsWith(`${root}/`) || target.startsWith(`${root}\\`)) return true;
  }
  return false;
}

export const isLegacySessionsPath = sessionStorageIsLegacyDir;

const LIVE_TELEMETRY_SUFFIX = ".delegation-live.json";
const LIVE_TELEMETRY_TMP_PREFIX = ".delegation-live.json.tmp";
const PROC_EXIT_HOOK_SYMBOL = Symbol.for("pi.delegation.procExitHook.v1");

export interface AtomicWriteFsOps {
  mkdirSync?: (path: string, options: { recursive: boolean }) => void;
  writeFileSync?: (path: string, data: string, encoding: string) => void;
  renameSync?: (from: string, to: string) => void;
  existsSync?: (path: string) => boolean;
  unlinkSync?: (path: string) => void;
}

export type PidAliveProbe = (pid: number) => boolean;

export interface DiscardLedgerEntry {
  name: string;
  parent?: string;
  profile: string;
  backend: string;
  model?: string;
  thinkingLevel?: WorkerThinkingLevel;
  sessionFile?: string;
  archiveSessionFiles?: string[];
  discardedAt: number;
  lastError?: string;
  lastTaskSummary?: string;
  contextUsage?: WorkerContextUsage;
}

export interface DiscardLedgerFile {
  version: 1;
  entries: Record<string, DiscardLedgerEntry>;
}

export interface ProcMeta {
  pid: number;
  startedAt: number;
  cleanShutdown?: boolean;
}

export interface SessionProfileMeta {
  parentSessionId: string;
  parentSessionFile?: string;
  activeHostPid?: number;
  lastHostPid?: number;
  cleanShutdown?: boolean;
  updatedAt: number;
  /** Which physical file the metadata was read from. */
  source?: "profile" | "meta";
}

export interface StartupOrphanSweepOptions {
  sessionsRoot?: string;
  activeParentSessionId?: string;
  baseTmpDir?: string;
  currentPid?: number;
  isPidAlive?: PidAliveProbe;
  legacySessionsDirs?: readonly string[];
}

export interface StartupOrphanSweepResult {
  removedProcDirs: string[];
  removedSessionGroups: string[];
  removedSidecars: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Sanitise a session id into a safe directory token (shared with session storage). */
export function safeToken(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 80) || "session";
}

export function sessionGroupDir(root: string, parentSessionId: string): string {
  return join(root, safeToken(parentSessionId));
}

const RUNTIME_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepRuntimeRetry(ms: number): void {
  try {
    Atomics.wait(RUNTIME_SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
  } catch {
    // Non-fatal fallback; retry immediately.
  }
}

/**
 * Write raw text atomically via a sibling `.tmp.<pid>.<rand>` file + `renameSync`,
 * retrying Windows EBUSY/EPERM/EACCES lock errors and always removing the temp file.
 */
export function atomicWriteFileSync(
  targetPath: string,
  data: string,
  fsOps: AtomicWriteFsOps = {},
): void {
  const mkdirFn = fsOps.mkdirSync ?? mkdirSync;
  const writeFn = fsOps.writeFileSync ?? writeFileSync;
  const renameFn = fsOps.renameSync ?? renameSync;
  const existsFn = fsOps.existsSync ?? existsSync;
  const unlinkFn = fsOps.unlinkSync ?? unlinkSync;
  mkdirFn(dirname(targetPath), { recursive: true });
  const rand = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  try {
    writeFn(tmpPath, data, "utf8");
    try {
      renameFn(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        let renamed = false;
        let backoffMs = 8;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          sleepRuntimeRetry(backoffMs);
          backoffMs = Math.min(40, backoffMs * 2);
          try {
            renameFn(tmpPath, targetPath);
            renamed = true;
            break;
          } catch (retryErr) {
            const retryCode = (retryErr as NodeJS.ErrnoException | undefined)?.code;
            if (retryCode !== "EPERM" && retryCode !== "EACCES" && retryCode !== "EBUSY") {
              throw retryErr;
            }
          }
        }
        if (!renamed) {
          // Last-resort direct overwrite on Windows locked-rename, matching state.ts.
          writeFn(targetPath, data, "utf8");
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

/** Serialize JSON and write it atomically via a sibling temp file + renameSync. */
export function atomicWriteJsonSync(
  targetPath: string,
  payload: unknown,
  fsOps: AtomicWriteFsOps = {},
): void {
  atomicWriteFileSync(targetPath, `${JSON.stringify(payload, null, 2)}\n`, fsOps);
}

/** `process.kill(pid, 0)` liveness probe: EPERM => alive, ESRCH/invalid => dead. */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function procRuntimeRoot(baseTmpDir: string = tmpdir()): string {
  return join(baseTmpDir, PROC_RUNTIME_DIRNAME);
}

export function procDirForPid(hostPid: number, baseTmpDir: string = tmpdir()): string {
  return join(procRuntimeRoot(baseTmpDir), `${PROC_DIR_PREFIX}${hostPid}`);
}

export function procPolicySnapshotDir(procDir: string): string {
  return join(procDir, POLICY_SNAPSHOT_DIR);
}

export function procAgyPromptsDir(procDir: string): string {
  return join(procDir, AGY_PROMPTS_DIR);
}

/**
 * Create the process-level transient directory with `proc-meta.json` and the
 * `policy-snapshot/` + `agy-prompts/` subdirectories. Idempotent.
 */
export function ensureProcRuntime(
  hostPid: number,
  baseTmpDir: string = tmpdir(),
): { procDir: string; policySnapshotDir: string; agyPromptsDir: string; meta: ProcMeta } {
  const procDir = procDirForPid(hostPid, baseTmpDir);
  const policySnapshotDir = procPolicySnapshotDir(procDir);
  const agyPromptsDir = procAgyPromptsDir(procDir);
  mkdirSync(procDir, { recursive: true });
  mkdirSync(policySnapshotDir, { recursive: true });
  mkdirSync(agyPromptsDir, { recursive: true });
  const metaPath = join(procDir, PROC_META_FILE);
  if (!existsSync(metaPath)) {
    const meta: ProcMeta = { pid: hostPid, startedAt: Date.now() };
    atomicWriteJsonSync(metaPath, meta);
  }
  return { procDir, policySnapshotDir, agyPromptsDir, meta: readProcMeta(procDir) ?? { pid: hostPid, startedAt: Date.now() } };
}

/** Read `proc-meta.json`, retrying transient Windows lock/partial-read errors. */
export function readProcMeta(procDir: string): ProcMeta | undefined {
  const metaPath = join(procDir, PROC_META_FILE);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
      if (isRecord(parsed) && typeof parsed.pid === "number") {
        return { pid: parsed.pid, startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0 };
      }
      return undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return undefined;
      if (attempt < 2 && (code === "EBUSY" || code === "EPERM" || code === "EACCES" || error instanceof SyntaxError)) {
        sleepRuntimeRetry(10);
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

/** Parse the host PID from `proc-meta.json`, falling back to the `proc-<pid>` dir name. */
export function parseProcDirPid(procDir: string): number | undefined {
  const meta = readProcMeta(procDir);
  if (meta && Number.isInteger(meta.pid)) return meta.pid;
  const match = new RegExp(`^${PROC_DIR_PREFIX}(\\d+)$`).exec(basename(procDir));
  if (match) {
    const pid = Number.parseInt(match[1]!, 10);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return undefined;
}

function resolvePolicyConfigSource(policy: ModePolicy): string | undefined {
  const configured = policy.policyConfigPath?.trim();
  if (configured) return resolve(configured);
  if (policy.profileDir?.trim()) return join(policy.profileDir, "policy.config.json");
  return undefined;
}

/**
 * Copy the active policy config and all `*.md` files (top-level and nested
 * subdirectories such as `prompts/`) from the persistent profile directory into
 * `proc-<hostPid>/policy-snapshot/`, producing a frozen point-in-time snapshot
 * for child workers. Only root-level `*.md` files plus an explicit allowlist of
 * prompt subdirectories (default `["prompts"]`, overridable via
 * `policy.promptSubdirs`) are copied; unknown subdirectories are never traversed
 * so unrelated runtime or private markdown never leaks into the snapshot.
 * Nested relative paths are preserved so a policy can compose prompts from
 * `snapshotDir ?? profileDir` with byte-identical results across `/reload`
 * boundaries.
 */
export function refreshPolicySnapshot(
  policySnapshotDir: string,
  policy: ModePolicy,
  fsOps: AtomicWriteFsOps = {},
): { copied: string[]; policyConfigPath?: string } {
  const mkdirFn = fsOps.mkdirSync ?? mkdirSync;
  mkdirFn(policySnapshotDir, { recursive: true });
  const copied: string[] = [];
  const configSource = resolvePolicyConfigSource(policy);
  let policyConfigPath: string | undefined;
  if (configSource && existsSync(configSource)) {
    const target = join(policySnapshotDir, "policy.config.json");
    try {
      atomicWriteFileSync(target, readFileSync(configSource, "utf8"), fsOps);
      policyConfigPath = target;
      copied.push("policy.config.json");
    } catch {
      // Best-effort snapshot; workers fall back to the persistent config path.
    }
  }
  const profileDir = policy.profileDir?.trim();
  if (profileDir && existsSync(profileDir)) {
    // Freeze optional local profile overlay even when profileDir has no policy.config.json.
    const localProfileSource = join(profileDir, "profile.local.json");
    if (existsSync(localProfileSource)) {
      const target = join(policySnapshotDir, "profile.local.json");
      try {
        atomicWriteFileSync(target, readFileSync(localProfileSource, "utf8"), fsOps);
        copied.push("profile.local.json");
      } catch {
        // Best-effort snapshot.
      }
    }
    const profileRoot = resolve(profileDir);
    const copyMarkdownInDir = (sourceDir: string, relDir: string, depth: number): void => {
      if (depth > 6) return;
      let entries;
      try {
        entries = readdirSync(sourceDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const sourcePath = join(sourceDir, entry.name);
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (relDir) copyMarkdownInDir(sourcePath, relPath, depth + 1);
          continue;
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
        try {
          const target = join(policySnapshotDir, relPath);
          mkdirFn(dirname(target), { recursive: true });
          atomicWriteFileSync(target, readFileSync(sourcePath, "utf8"), fsOps);
          copied.push(relPath);
        } catch {
          // Best-effort per-file snapshot.
        }
      }
    };
    // Root-level markdown files only: never traverse unlisted directories.
    copyMarkdownInDir(profileDir, "", 0);
    const configuredSubdirs = policy.promptSubdirs ?? DEFAULT_PROMPT_SUBDIRS;
    for (const rawSubdir of configuredSubdirs) {
      const trimmed = typeof rawSubdir === "string" ? rawSubdir.trim() : "";
      if (!trimmed || isAbsolute(trimmed)) continue;
      const candidate = resolve(profileRoot, trimmed);
      if (!isInsideRoot(profileRoot, candidate)) continue;
      const relDir = relative(profileRoot, candidate).split(/[\\/]/).join("/");
      if (!relDir) continue;
      copyMarkdownInDir(candidate, relDir, 0);
    }
  }
  // Policy-declared extra external directories: mirror *.md / *.json into
  // policySnapshotDir/<targetSubdir>/ with strict traversal protection.
  const snapshotRoot = resolve(policySnapshotDir);
  for (const extra of policy.extraSnapshotDirs ?? []) {
    const sourceDir = extra?.sourceDir?.trim();
    const targetSubdir = extra?.targetSubdir?.trim();
    if (!sourceDir || !targetSubdir || isAbsolute(targetSubdir)) continue;
    const targetRoot = resolve(policySnapshotDir, targetSubdir);
    if (!isInsideRoot(snapshotRoot, targetRoot)) continue;
    const sourceRoot = resolve(sourceDir);
    if (!existsSync(sourceRoot)) continue;
    const copyExtraFiles = (fromDir: string, relDir: string, depth: number): void => {
      if (depth > 6) return;
      let entries;
      try {
        entries = readdirSync(fromDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const sourcePath = join(fromDir, entry.name);
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          copyExtraFiles(sourcePath, nextRel, depth + 1);
          continue;
        }
        const lower = entry.name.toLowerCase();
        if (!entry.isFile() || (!lower.endsWith(".md") && !lower.endsWith(".json"))) continue;
        try {
          const target = join(targetRoot, nextRel);
          if (!isInsideRoot(snapshotRoot, target)) continue;
          mkdirFn(dirname(target), { recursive: true });
          atomicWriteFileSync(target, readFileSync(sourcePath, "utf8"), fsOps);
          copied.push(`${targetSubdir.split(/[\\/]/).join("/")}/${nextRel}`);
        } catch {
          // Best-effort per-file snapshot.
        }
      }
    };
    copyExtraFiles(sourceRoot, "", 0);
  }
  return { copied, ...(policyConfigPath ? { policyConfigPath } : {}) };
}

/**
 * Prefer the frozen snapshot mirror of a prompt file over its persistent
 * source path, preserving relative directory layout inside `profileDir`.
 * Rejects relative traversal outside the snapshot root and normalizes Windows
 * drive-letter casing for prefix comparisons. Pure path resolution: no
 * business-specific literals.
 */
export function resolveSnapshotPromptPath(
  rawPath: string,
  snapshotDir?: string,
  profileDir?: string,
  exists: (path: string) => boolean = existsSync,
): string {
  const trimmed = rawPath.trim();
  if (!snapshotDir || !trimmed) return trimmed;
  const snapRoot = resolve(snapshotDir);
  if (isAbsolute(trimmed)) {
    const resolved = resolve(trimmed);
    if (isInsideRoot(snapRoot, resolved)) return join(snapRoot, relative(snapRoot, resolved));
    if (profileDir) {
      const profileRoot = resolve(profileDir);
      if (isInsideRoot(profileRoot, resolved)) {
        const mirror = join(snapRoot, relative(profileRoot, resolved));
        if (exists(mirror)) return mirror;
      }
    }
    const byBasename = join(snapRoot, basename(resolved));
    if (exists(byBasename)) return byBasename;
    return resolved;
  }
  const inSnapshot = resolve(snapRoot, trimmed);
  if (!isInsideRoot(snapRoot, inSnapshot)) return trimmed;
  if (exists(inSnapshot)) return inSnapshot;
  if (profileDir) {
    const profileRoot = resolve(profileDir);
    const inProfile = resolve(profileRoot, trimmed);
    if (isInsideRoot(profileRoot, inProfile) && exists(inProfile)) return inProfile;
  }
  return inSnapshot;
}

/**
 * Materialize in-memory prompt text into a deterministic, content-addressed
 * cache file. Unchanged content is never rewritten, protecting KV-Cache
 * stability across `/reload` and across workers sharing the same profile/backend.
 */
export function writeDeterministicPromptCache(
  cacheDir: string,
  profile: string,
  backend: string,
  content: string,
): string {
  const hash = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 20);
  const fileName = `${safeToken(profile)}--${safeToken(backend)}--${hash}.md`;
  const target = join(cacheDir, fileName);
  if (existsSync(target)) {
    try {
      if (readFileSync(target, "utf8") === content) return target;
    } catch {
      // Rewrite on unreadable/corrupt cache entry.
    }
  }
  atomicWriteFileSync(target, content);
  return target;
}

const SHIPPED_PACKAGE_BUILD_DIRS = new Set(["dist", "dist-dev", "src"]);

function normalizeComparePath(target: string): string {
  const resolved = resolve(target);
  return process.platform === "win32"
    ? resolved.replace(/\//g, "\\").toLowerCase()
    : resolved;
}

function isSameOrWithinPath(root: string, candidate: string): boolean {
  const normRoot = normalizeComparePath(root).replace(/[\\/]+$/, "");
  const normCandidate = normalizeComparePath(candidate).replace(/[\\/]+$/, "");
  if (normCandidate === normRoot) return true;
  const sepChar = process.platform === "win32" ? "\\" : "/";
  return normCandidate.startsWith(`${normRoot}${sepChar}`);
}

function buildPathChain(targetPath: string): string[] {
  const chain: string[] = [];
  let current = resolve(targetPath);
  for (;;) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  chain.reverse();
  return chain;
}

function hasPackageJson(dir: string): boolean {
  try {
    return existsSync(join(dir, "package.json"));
  } catch {
    return false;
  }
}

function isShippedPackageBuildPath(targetPath: string): boolean {
  if (typeof targetPath !== "string" || !targetPath.trim()) return false;
  let chain: string[];
  try {
    chain = buildPathChain(targetPath.trim());
  } catch {
    return false;
  }
  for (let i = 0; i < chain.length; i += 1) {
    const dir = chain[i]!;
    if (!hasPackageJson(dir)) continue;
    if (SHIPPED_PACKAGE_BUILD_DIRS.has(basename(dir).toLowerCase())) {
      return true;
    }
    if (i + 1 < chain.length && SHIPPED_PACKAGE_BUILD_DIRS.has(basename(chain[i + 1]!).toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * True when `candidateDir` resolves inside a shipped/built package directory
 * (`<pkgRoot>/(dist|dist-dev|src)` where `<pkgRoot>/package.json` exists, or at/under
 * `policy.profileDir` when `profileDir` itself lives in such a package build directory).
 * Plain user directories and `os.tmpdir()` test sandboxes without package build trees
 * return `false`.
 */
export function isShippedPackageSessionsPath(
  candidateDir: string,
  policy?: { profileDir?: string },
): boolean {
  if (typeof candidateDir !== "string" || !candidateDir.trim()) return false;
  if (isShippedPackageBuildPath(candidateDir)) return true;
  const profileDir = policy?.profileDir?.trim();
  if (
    profileDir &&
    isShippedPackageBuildPath(profileDir) &&
    isSameOrWithinPath(profileDir, candidateDir)
  ) {
    return true;
  }
  return false;
}

function resolveUserHomeDir(): string {
  const envHome =
    process.platform === "win32"
      ? process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
      : process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  return envHome || homedir();
}

function defaultSafeHomeSessionsRoot(): string {
  return join(resolveUserHomeDir(), ".pi", "agent", "delegation-mode", "sessions");
}

export interface SessionsRootPolicyLike {
  profileDir?: string;
  sessionsRoot?: string;
  readonly runtimeSessionsRoot?: string;
}

/**
 * Resolve the persistent sessions root. NEVER redirects into `os.tmpdir()`, and NEVER
 * allows writing runtime session artifacts into a shipped/built package directory
 * (`dist` / `dist-dev` / `src`).
 */
export function resolvePersistentSessionsRoot(policy?: SessionsRootPolicyLike): string | undefined {
  let rejectedShipped = false;

  const runtimeRoot = policy?.runtimeSessionsRoot?.trim();
  if (runtimeRoot) {
    if (!isShippedPackageSessionsPath(runtimeRoot, policy)) return runtimeRoot;
    rejectedShipped = true;
  }

  const sessionsRoot = policy?.sessionsRoot?.trim();
  if (sessionsRoot) {
    if (!isShippedPackageSessionsPath(sessionsRoot, policy)) return sessionsRoot;
    rejectedShipped = true;
  }

  const envRoot = process.env.PI_DELEGATION_SESSIONS_DIR?.trim();
  if (envRoot) {
    if (!isShippedPackageSessionsPath(envRoot, policy)) return envRoot;
    rejectedShipped = true;
  }

  if (rejectedShipped) {
    return defaultSafeHomeSessionsRoot();
  }

  const profileDir = policy?.profileDir?.trim();
  if (profileDir) {
    const derived = join(profileDir, "sessions");
    if (isShippedPackageSessionsPath(derived, policy)) {
      return defaultSafeHomeSessionsRoot();
    }
    return derived;
  }

  return undefined;
}

/** Write both `profile.json` (with activeHostPid) and legacy `meta.json` atomically. */
export function writeSessionProfile(
  root: string,
  parentSessionId: string,
  parentSessionFile: string | undefined,
  activeHostPid?: number,
): string {
  const dir = sessionGroupDir(root, parentSessionId);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const profile: SessionProfileMeta = {
    parentSessionId,
    ...(parentSessionFile ? { parentSessionFile } : {}),
    ...(activeHostPid !== undefined ? { activeHostPid } : {}),
    updatedAt: now,
  };
  atomicWriteJsonSync(join(dir, SESSION_PROFILE_FILE), profile);
  // Backward-compatible meta.json (same shape historically consumed by tests/GC).
  atomicWriteJsonSync(join(dir, LEGACY_SESSION_META_FILE), {
    parentSessionId,
    ...(parentSessionFile ? { parentSessionFile } : {}),
    updatedAt: now,
  });
  return dir;
}

function readProfileFile(path: string, source: "profile" | "meta"): SessionProfileMeta | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed) || typeof parsed.parentSessionId !== "string") return undefined;
    return {
      parentSessionId: parsed.parentSessionId,
      ...(typeof parsed.parentSessionFile === "string" && parsed.parentSessionFile
        ? { parentSessionFile: parsed.parentSessionFile }
        : {}),
      ...(typeof parsed.activeHostPid === "number" ? { activeHostPid: parsed.activeHostPid } : {}),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      source,
    };
  } catch {
    return undefined;
  }
}

/** Read session metadata from `profile.json`, falling back to legacy `meta.json`. */
export function readSessionProfile(root: string, parentSessionId: string): SessionProfileMeta | undefined {
  const dir = sessionGroupDir(root, parentSessionId);
  return (
    readProfileFile(join(dir, SESSION_PROFILE_FILE), "profile") ??
    readProfileFile(join(dir, LEGACY_SESSION_META_FILE), "meta")
  );
}

/** Clear `activeHostPid` in `profile.json` when owned by `hostPid`. */
export function releaseSessionProfileHostPid(root: string, parentSessionId: string, hostPid: number): boolean {
  const dir = sessionGroupDir(root, parentSessionId);
  const profilePath = join(dir, SESSION_PROFILE_FILE);
  try {
    const current = JSON.parse(readFileSync(profilePath, "utf8")) as unknown;
    if (!isRecord(current) || current.activeHostPid !== hostPid) return false;
    const next: SessionProfileMeta = {
      parentSessionId: typeof current.parentSessionId === "string" ? current.parentSessionId : parentSessionId,
      ...(typeof current.parentSessionFile === "string" && current.parentSessionFile
        ? { parentSessionFile: current.parentSessionFile }
        : {}),
      updatedAt: Date.now(),
    };
    atomicWriteJsonSync(profilePath, next);
    return true;
  } catch {
    return false;
  }
}

function liveTelemetryStemMatch(entryName: string, stem: string): boolean {
  const liveName = `${stem}${LIVE_TELEMETRY_SUFFIX}`;
  const tmpPrefix = `${stem}${LIVE_TELEMETRY_TMP_PREFIX}`;
  if (process.platform === "win32") {
    const lower = entryName.toLowerCase();
    return lower === liveName.toLowerCase() || lower.startsWith(tmpPrefix.toLowerCase());
  }
  return entryName === liveName || entryName.startsWith(tmpPrefix);
}

/**
 * Remove the root session's `<stem>.delegation-live.json` telemetry sidecar and any
 * `<stem>.delegation-live.json.tmp.*` siblings next to the root `.jsonl`.
 */
export function deleteRootLiveTelemetrySidecars(sessionFile?: string): string[] {
  if (typeof sessionFile !== "string" || !sessionFile.trim()) return [];
  const resolved = resolve(sessionFile);
  const dir = dirname(resolved);
  if (!existsSync(dir) || isSourceOrRepositoryDir(dir)) return [];
  const fileName = basename(resolved);
  const stem = fileName.slice(0, -".jsonl".length);
  const removed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !liveTelemetryStemMatch(entry.name, stem)) continue;
    const target = join(dir, entry.name);
    try {
      unlinkSync(target);
      removed.push(target);
    } catch {
      // Ignore already-deleted/locked sidecars.
    }
  }
  return removed;
}

/* ---------------------------- Discard ledger ---------------------------- */

export function discardLedgerPath(root: string, parentSessionId: string): string {
  return join(sessionGroupDir(root, parentSessionId), DISCARDED_LEDGER_FILE);
}

export function readDiscardLedger(root: string, parentSessionId: string): DiscardLedgerFile {
  const empty: DiscardLedgerFile = { version: 1, entries: {} };
  const path = discardLedgerPath(root, parentSessionId);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.entries)) return empty;
    const entries: Record<string, DiscardLedgerEntry> = {};
    for (const [name, value] of Object.entries(parsed.entries)) {
      if (!isRecord(value) || typeof value.name !== "string") continue;
      entries[name] = value as unknown as DiscardLedgerEntry;
    }
    return { version: 1, entries };
  } catch {
    return empty;
  }
}

export function writeDiscardLedger(root: string, parentSessionId: string, ledger: DiscardLedgerFile): void {
  atomicWriteJsonSync(discardLedgerPath(root, parentSessionId), ledger);
}

export function upsertDiscardLedgerEntry(
  root: string,
  parentSessionId: string,
  entry: DiscardLedgerEntry,
): void {
  const ledger = readDiscardLedger(root, parentSessionId);
  ledger.entries[entry.name] = entry;
  writeDiscardLedger(root, parentSessionId, ledger);
}

export function removeDiscardLedgerEntries(
  root: string,
  parentSessionId: string,
  names: string[],
): string[] {
  if (names.length === 0) return [];
  const ledger = readDiscardLedger(root, parentSessionId);
  const removed: string[] = [];
  for (const name of names) {
    if (ledger.entries[name]) {
      delete ledger.entries[name];
      removed.push(name);
    }
  }
  if (removed.length > 0) writeDiscardLedger(root, parentSessionId, ledger);
  return removed;
}

export function clearDiscardLedger(root: string, parentSessionId: string): void {
  writeDiscardLedger(root, parentSessionId, { version: 1, entries: {} });
}

/* -------------------------- Process exit hook -------------------------- */

interface ProcExitHookState {
  procDir?: string;
}

/**
 * Install a single process-level `exit` hook that always removes the *current*
 * transient proc dir. Across reloads the tracked pointer is updated instead of
 * stacking listeners (zero MaxListenersExceededWarning).
 */
export function registerProcExitHook(procDir: string): void {
  const g = globalThis as unknown as Record<symbol, ProcExitHookState | undefined>;
  const existing = g[PROC_EXIT_HOOK_SYMBOL];
  if (existing) {
    existing.procDir = procDir;
    return;
  }
  const state: ProcExitHookState = { procDir };
  g[PROC_EXIT_HOOK_SYMBOL] = state;
  process.once("exit", () => {
    const active = state.procDir;
    if (!active) return;
    try {
      safeRmSync(active, { recursive: true, force: true });
    } catch {
      // Best-effort synchronous cleanup at process exit.
    }
  });
}

/** Test/diagnostic helper: current dir tracked by the singleton exit hook. */
export function getProcExitHookDir(): string | undefined {
  const g = globalThis as unknown as Record<symbol, ProcExitHookState | undefined>;
  return g[PROC_EXIT_HOOK_SYMBOL]?.procDir;
}

/* -------------------------- Startup orphan sweep -------------------------- */

const ORPHAN_SWEEP_BATCH_SIZE = 8;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readProfileFileAsync(
  path: string,
  source: "profile" | "meta",
): Promise<SessionProfileMeta | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!isRecord(parsed) || typeof parsed.parentSessionId !== "string") return undefined;
    return {
      parentSessionId: parsed.parentSessionId,
      ...(typeof parsed.parentSessionFile === "string" && parsed.parentSessionFile
        ? { parentSessionFile: parsed.parentSessionFile }
        : {}),
      ...(typeof parsed.activeHostPid === "number" ? { activeHostPid: parsed.activeHostPid } : {}),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      source,
    };
  } catch {
    return undefined;
  }
}

async function readSessionProfileAsync(
  root: string,
  parentSessionId: string,
): Promise<SessionProfileMeta | undefined> {
  const dir = sessionGroupDir(root, parentSessionId);
  return (
    (await readProfileFileAsync(join(dir, SESSION_PROFILE_FILE), "profile")) ??
    (await readProfileFileAsync(join(dir, LEGACY_SESSION_META_FILE), "meta"))
  );
}

async function deleteRootLiveTelemetrySidecarsAsync(sessionFile?: string): Promise<string[]> {
  if (typeof sessionFile !== "string" || !sessionFile.trim()) return [];
  const resolved = resolve(sessionFile);
  const dir = dirname(resolved);
  if (!(await pathExistsAsync(dir)) || isSourceOrRepositoryDir(dir)) return [];
  const fileName = basename(resolved);
  const stem = fileName.slice(0, -".jsonl".length);
  const removed: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || !liveTelemetryStemMatch(entry.name, stem)) continue;
    const target = join(dir, entry.name);
    try {
      await unlink(target);
      removed.push(target);
    } catch {
      // Ignore already-deleted/locked sidecars.
    }
  }
  return removed;
}

/**
 * Lazy async orphan sweep run shortly after `session_start`. Removes transient proc
 * dirs owned by dead processes and session groups whose parent `.jsonl` no longer
 * exists, yielding to the event loop between batches.
 */
export async function runStartupOrphanSweep(
  options: StartupOrphanSweepOptions = {},
): Promise<StartupOrphanSweepResult> {
  const result: StartupOrphanSweepResult = {
    removedProcDirs: [],
    removedSessionGroups: [],
    removedSidecars: [],
  };
  const alive = options.isPidAlive ?? defaultIsPidAlive;
  const currentPid = options.currentPid ?? process.pid;
  const baseTmpDir = options.baseTmpDir ?? tmpdir();

  // 1. Transient proc dirs owned by other dead processes.
  const runtimeRoot = procRuntimeRoot(baseTmpDir);
  try {
    if (await pathExistsAsync(runtimeRoot)) {
      const entries = await readdir(runtimeRoot, { withFileTypes: true });
      const resolvedRuntimeRoot = resolve(runtimeRoot);
      for (let i = 0; i < entries.length; i += 1) {
        if (i > 0 && i % ORPHAN_SWEEP_BATCH_SIZE === 0) await yieldEventLoop();
        const entry = entries[i]!;
        if (!entry.isDirectory() || !entry.name.startsWith(PROC_DIR_PREFIX)) continue;
        const dir = join(runtimeRoot, entry.name);
        const pid = parseProcDirPid(dir);
        if (pid === undefined) continue;
        if (pid === currentPid || alive(pid)) continue;
        try {
          if (await safeRm(dir, { recursive: true, force: true }, resolvedRuntimeRoot)) {
            result.removedProcDirs.push(dir);
          }
        } catch {
          // Ignore locked/unremovable dirs.
        }
      }
    }
  } catch {
    // No runtime dir yet.
  }

  // 2. Session groups whose parent main-session file has been removed.
  const sessionsRoot = options.sessionsRoot;
  if (isDangerousCleanupRoot(sessionsRoot)) {
    if (sessionsRoot !== undefined) warnUnsafeCleanup("runStartupOrphanSweep", sessionsRoot);
  } else if (sessionsRoot && (await pathExistsAsync(sessionsRoot))) {
    const activeToken = options.activeParentSessionId
      ? safeToken(options.activeParentSessionId)
      : undefined;
    const resolvedSessionsRoot = resolve(sessionsRoot);
    try {
      const entries = await readdir(sessionsRoot, { withFileTypes: true });
      for (let i = 0; i < entries.length; i += 1) {
        if (i > 0 && i % ORPHAN_SWEEP_BATCH_SIZE === 0) await yieldEventLoop();
        const entry = entries[i]!;
        if (!entry.isDirectory()) continue;
        if (activeToken && entry.name === activeToken) continue;
        const dir = join(sessionsRoot, entry.name);
        if (!isSafeCleanupTarget(dir, resolvedSessionsRoot)) {
          warnUnsafeCleanup("runStartupOrphanSweep", dir);
          continue;
        }
        if (sessionStorageIsLegacyDir(dir, options.legacySessionsDirs)) continue;
        const meta = await readSessionProfileAsync(sessionsRoot, entry.name);
        if (!meta) continue;
        if (typeof meta.activeHostPid === "number" && alive(meta.activeHostPid)) continue;
        if (meta.parentSessionFile && !(await pathExistsAsync(meta.parentSessionFile))) {
          result.removedSidecars.push(
            ...(await deleteRootLiveTelemetrySidecarsAsync(meta.parentSessionFile)),
          );
          try {
            if (await safeRm(dir, { recursive: true, force: true }, resolvedSessionsRoot)) {
              result.removedSessionGroups.push(dir);
            }
          } catch {
            // Ignore locked/unremovable dirs.
          }
        }
      }
    } catch {
      // Ignore unreadable sessions root.
    }
  }

  return result;
}

/**
 * True when a session group contains no persistent worker data: only profile.json /
 * meta.json / an empty-or-absent discard ledger remain (no `.jsonl`, no non-empty
 * subdirectories, no non-empty ledger).
 */
export function isSessionGroupDirEmptyForCleanup(root: string, parentSessionId: string): boolean {
  const dir = sessionGroupDir(root, parentSessionId);
  if (!existsSync(dir)) return false;
  const allowedFiles = new Set([SESSION_PROFILE_FILE, LEGACY_SESSION_META_FILE, DISCARDED_LEDGER_FILE]);
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) return false;
      if (!entry.isFile()) return false;
      if (!allowedFiles.has(entry.name)) return false;
      if (entry.name === DISCARDED_LEDGER_FILE) {
        const ledger = readDiscardLedger(root, parentSessionId);
        if (Object.keys(ledger.entries).length > 0) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
