import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import {
  isCompanionInitialized,
  readJsonFileSafe,
  writeJsonFileAtomic,
  writeTextFileAtomic,
} from "./storage.ts";
import { isSessionWritable } from "./session-lease-guard.ts";
import type { BranchMemoryPaths, LeafMapState, MemoryIndexFile } from "./types.ts";

const INHERITED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_QUARANTINE_PATH",
] as const;

/**
 * Construct an isolated environment for companion git subprocess calls so
 * external host repositories and inherited git env vars can never be touched.
 */
export function buildIsolatedGitEnv(companionDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of INHERITED_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_DIR = join(companionDir, ".git");
  env.GIT_WORK_TREE = companionDir;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** Maximum wall-clock time for a single companion git subprocess (prevents hung git). */
export const COMPANION_GIT_TIMEOUT_MS = 30_000;

/**
 * Normalize a filesystem path for identity comparisons. On Windows paths are
 * resolved with win32 semantics, separators unified and lowercased so case or
 * slash differences cannot hide that two paths point at the same directory.
 */
export function normalizePathKey(targetPath: string): string {
  const resolved = resolve(targetPath);
  if (process.platform === "win32") {
    return win32.resolve(resolved).replace(/\//g, "\\").toLowerCase();
  }
  return resolved;
}

/** Run `git` strictly isolated inside `companionDir` without invoking a shell. */
export function runCompanionGit(companionDir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: companionDir,
    env: buildIsolatedGitEnv(companionDir),
    encoding: "utf8",
    windowsHide: true,
    timeout: COMPANION_GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

export interface CompanionGitQueueFailure {
  companionDir: string;
  label: string;
  message: string;
  occurredAt: string;
}

const MAX_COMPANION_GIT_FAILURE_LOG = 50;
/** Per-repository FIFO promise chains; each chain never rejects so one failure cannot poison it. */
const companionGitQueues = new Map<string, Promise<void>>();
const companionGitFailures: CompanionGitQueueFailure[] = [];

function companionGitQueueKey(companionDir: string): string {
  return normalizePathKey(companionDir);
}

function recordCompanionGitFailure(companionDir: string, label: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  companionGitFailures.push({
    companionDir,
    label,
    message,
    occurredAt: new Date().toISOString(),
  });
  if (companionGitFailures.length > MAX_COMPANION_GIT_FAILURE_LOG) {
    companionGitFailures.splice(0, companionGitFailures.length - MAX_COMPANION_GIT_FAILURE_LOG);
  }
}

/** Snapshot of isolated companion-git queue failures (newest last) for diagnostics/tests. */
export function getCompanionGitQueueFailures(): CompanionGitQueueFailure[] {
  return companionGitFailures.map((item) => ({ ...item }));
}

export function clearCompanionGitQueueFailures(): void {
  companionGitFailures.length = 0;
}

/** True when at least one async companion-git task is still queued/in-flight. */
export function hasPendingCompanionGit(companionDir?: string): boolean {
  if (companionDir === undefined) return companionGitQueues.size > 0;
  return companionGitQueues.has(companionGitQueueKey(companionDir));
}

/**
 * Run `git` asynchronously (no shell) inside `companionDir` without touching the
 * shared serial queue. Callers inside a queued task must use this raw variant to
 * avoid re-entrant deadlocks; external callers should normally prefer
 * `runCompanionGitAsync` so ordering is preserved.
 */
export function runCompanionGitRawAsync(
  companionDir: string,
  args: readonly string[],
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    execFile(
      "git",
      [...args],
      {
        cwd: companionDir,
        env: buildIsolatedGitEnv(companionDir),
        encoding: "utf8",
        windowsHide: true,
        timeout: COMPANION_GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (typeof stderr === "string" ? stderr.trim() : "") || error.message;
          const wrapped = new Error(
            `companion git "${args.join(" ")}" failed in ${companionDir}: ${detail}`,
          );
          (wrapped as Error & { cause?: unknown }).cause = error;
          rejectPromise(wrapped);
          return;
        }
        resolvePromise(String(stdout ?? "").trimEnd());
      },
    );
  });
}

/**
 * Enqueue an async companion-git task on the per-repository FIFO queue.
 *
 * The returned promise reflects the task's own outcome (it may reject), while
 * the internal queue tail swallows and records failures so later tasks keep
 * running in order instead of a permanently rejected chain.
 */
export function enqueueCompanionGitTask<T>(
  companionDir: string,
  label: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = companionGitQueueKey(companionDir);
  const previous = companionGitQueues.get(key) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(
    () => undefined,
    (error) => {
      recordCompanionGitFailure(companionDir, label, error);
    },
  );
  companionGitQueues.set(key, tail);
  // Mark the task promise as handled for fire-and-forget callers without
  // hiding rejections from callers that await it.
  void result.catch(() => undefined);
  void tail.then(() => {
    if (companionGitQueues.get(key) === tail) {
      companionGitQueues.delete(key);
    }
  });
  return result;
}

/** Run `git` asynchronously through the per-repository FIFO serial queue. */
export function runCompanionGitAsync(
  companionDir: string,
  args: readonly string[],
): Promise<string> {
  return enqueueCompanionGitTask(companionDir, `git ${args.join(" ")}`, () =>
    runCompanionGitRawAsync(companionDir, args),
  );
}

/**
 * Await all in-flight async companion-git tasks for one repository (or all
 * repositories when `companionDir` is omitted). Used by session shutdown, fork,
 * branch switch/rollback and any read that needs a strongly consistent snapshot.
 * Never rejects: task failures are isolated and recorded by the queue itself.
 */
export async function flushCompanionGitQueue(companionDir?: string): Promise<void> {
  if (companionDir !== undefined) {
    const key = companionGitQueueKey(companionDir);
    for (;;) {
      const tail = companionGitQueues.get(key);
      if (!tail) return;
      await tail;
      if (companionGitQueues.get(key) === tail) {
        companionGitQueues.delete(key);
        return;
      }
    }
  }
  while (companionGitQueues.size > 0) {
    const tails = [...companionGitQueues.values()];
    await Promise.all(tails);
    for (const [key, tail] of [...companionGitQueues.entries()]) {
      if (tails.includes(tail)) {
        companionGitQueues.delete(key);
      }
    }
  }
}

/**
 * Coerce arbitrary caller input into a safe `entryAliases` record.
 *
 * Only non-null, non-array plain objects are accepted; every other shape
 * (`undefined`, `null`, arrays, primitives) collapses to `{}`. Every remaining
 * key/value pair must be a non-empty string, so numbers, booleans, null, objects,
 * arrays and empty strings never reach downstream `Object.entries` scans.
 */
export function normalizeEntryAliasesRecord(input: unknown): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof key === "string" && key.length > 0 && typeof value === "string" && value.length > 0) {
      normalized[key] = value;
    }
  }
  return normalized;
}

export function createEmptyLeafMap(initialCommitSha?: string, lastSessionFile?: string): LeafMapState {
  return {
    version: 1,
    leafToCommit: {},
    entryAliases: {},
    ...(initialCommitSha ? { initialCommitSha } : {}),
    ...(lastSessionFile ? { lastSessionFile } : {}),
  };
}

export function readLeafMap(paths: BranchMemoryPaths): LeafMapState {
  const raw = readJsonFileSafe<Partial<LeafMapState>>(paths.leafMapPath, {});
  return {
    version: 1,
    leafToCommit: raw.leafToCommit && typeof raw.leafToCommit === "object" ? raw.leafToCommit : {},
    entryAliases: normalizeEntryAliasesRecord(raw.entryAliases),
    initialCommitSha: typeof raw.initialCommitSha === "string" ? raw.initialCommitSha : undefined,
    lastSessionFile: typeof raw.lastSessionFile === "string" ? raw.lastSessionFile : undefined,
  };
}

export function writeLeafMap(paths: BranchMemoryPaths, state: LeafMapState): void {
  writeJsonFileAtomic(paths.leafMapPath, state);
}

export function getHeadCommitSha(companionDir: string): string {
  return runCompanionGit(companionDir, ["rev-parse", "HEAD"]).trim();
}

export function getHeadCommitShaAsync(companionDir: string): Promise<string> {
  return runCompanionGitAsync(companionDir, ["rev-parse", "HEAD"]).then((out) => out.trim());
}

export function getHeadShortSha(companionDir: string): string {
  return runCompanionGit(companionDir, ["rev-parse", "--short", "HEAD"]).trim();
}

export function getHeadShortShaAsync(companionDir: string): Promise<string> {
  return runCompanionGitAsync(companionDir, ["rev-parse", "--short", "HEAD"]).then((out) =>
    out.trim(),
  );
}

export function getRootCommitSha(companionDir: string): string | undefined {
  try {
    const out = runCompanionGit(companionDir, ["rev-list", "--max-parents=0", "HEAD"]);
    const first = out.split(/\r?\n/)[0]?.trim();
    return first || undefined;
  } catch {
    return undefined;
  }
}

export function hasCompanionChanges(
  paths: BranchMemoryPaths,
  targets: readonly string[] = ["HANDBOOK.md", "memory"],
): boolean {
  if (!isCompanionInitialized(paths.companionDir)) return false;
  const out = runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", ...targets]);
  return out.trim().length > 0;
}

export async function hasCompanionChangesAsync(
  paths: BranchMemoryPaths,
  targets: readonly string[] = ["HANDBOOK.md", "memory"],
): Promise<boolean> {
  if (!isCompanionInitialized(paths.companionDir)) return false;
  const out = await runCompanionGitAsync(paths.companionDir, [
    "status",
    "--porcelain",
    "--",
    ...targets,
  ]);
  return out.trim().length > 0;
}

/** Paths staged into companion snapshots (`memory` only when HANDBOOK.md is not managed). */
export function companionSnapshotTargets(lightMode = false): readonly string[] {
  return lightMode ? ["memory"] : ["HANDBOOK.md", "memory"];
}

/**
 * Lazily initialize the isolated companion Git repository with the default
 * HANDBOOK.md template and empty `memory/index.json` commit. When `lightMode` is
 * true, no HANDBOOK.md template is created or staged.
 */
export function ensureCompanionInitialized(
  paths: BranchMemoryPaths,
  defaultHandbookTemplate: string,
  options: { lightMode?: boolean } = {},
): LeafMapState {
  if (!isSessionWritable(paths.sessionFile)) {
    return readLeafMap(paths);
  }
  if (isCompanionInitialized(paths.companionDir)) {
    const state = readLeafMap(paths);
    let updated = false;
    if (!state.initialCommitSha) {
      const rootSha = getRootCommitSha(paths.companionDir);
      if (rootSha) {
        state.initialCommitSha = rootSha;
        updated = true;
      }
    }
    if (state.lastSessionFile !== paths.sessionFile) {
      state.lastSessionFile = paths.sessionFile;
      updated = true;
    }
    if (updated) {
      writeLeafMap(paths, state);
    }
    return state;
  }

  mkdirSync(paths.companionDir, { recursive: true });
  mkdirSync(paths.interactionsDir, { recursive: true });

  runCompanionGit(paths.companionDir, ["init"]);
  runCompanionGit(paths.companionDir, ["config", "user.name", "pi-branch-memory"]);
  runCompanionGit(paths.companionDir, ["config", "user.email", "pi-branch-memory@local"]);
  runCompanionGit(paths.companionDir, ["config", "commit.gpgsign", "false"]);
  runCompanionGit(paths.companionDir, ["config", "core.autocrlf", "false"]);
  runCompanionGit(paths.companionDir, ["config", "core.quotepath", "false"]);

  if (!options.lightMode && !existsSync(paths.handbookPath)) {
    writeTextFileAtomic(paths.handbookPath, defaultHandbookTemplate);
  }
  if (!existsSync(paths.indexPath)) {
    const emptyIndex: MemoryIndexFile = {
      version: 1,
      nextSeq: 1,
      interactions: [],
    };
    writeJsonFileAtomic(paths.indexPath, emptyIndex);
  }

  const targets = companionSnapshotTargets(options.lightMode === true);
  runCompanionGit(paths.companionDir, ["add", "-A", ...targets]);
  const dirty = runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", ...targets]);
  if (dirty.trim().length > 0) {
    runCompanionGit(paths.companionDir, [
      "commit",
      "-m",
      options.lightMode ? "chore: initialize offline branch memory" : "chore: initialize branch memory template",
      "--no-verify",
    ]);
  }

  const initialCommitSha = getHeadCommitSha(paths.companionDir);
  const state = createEmptyLeafMap(initialCommitSha, paths.sessionFile);
  writeLeafMap(paths, state);
  return state;
}

function updateLeafMapAfterSnapshot(
  paths: BranchMemoryPaths,
  leafId: string | null | undefined,
  interactionId: string | undefined,
  commitSha: string,
): void {
  if (!leafId) return;
  const state = readLeafMap(paths);
  const prev = state.leafToCommit[leafId];
  state.leafToCommit[leafId] = {
    commitSha,
    interactionId: interactionId ?? prev?.interactionId,
    updatedAt: new Date().toISOString(),
  };
  state.lastSessionFile = paths.sessionFile;
  writeLeafMap(paths, state);
}

/**
 * Commit staged `HANDBOOK.md` and `memory/` changes (or reuse HEAD if clean)
 * and record `leafId -> commitSha` inside `.git/pi-leaf-map.json`.
 */
export function commitSnapshot(
  paths: BranchMemoryPaths,
  message: string,
  leafId?: string | null,
  interactionId?: string,
  options: { lightMode?: boolean } = {},
): { commitSha: string; committedNew: boolean } {
  if (!isSessionWritable(paths.sessionFile)) {
    return { commitSha: "", committedNew: false };
  }
  const targets = companionSnapshotTargets(options.lightMode === true);
  runCompanionGit(paths.companionDir, ["add", "-A", ...targets]);
  const status = runCompanionGit(paths.companionDir, ["status", "--porcelain", "--", ...targets]);
  let committedNew = false;

  if (status.trim().length > 0) {
    runCompanionGit(paths.companionDir, ["commit", "-m", message, "--no-verify"]);
    committedNew = true;
  }

  const commitSha = getHeadCommitSha(paths.companionDir);
  updateLeafMapAfterSnapshot(paths, leafId, interactionId, commitSha);

  return { commitSha, committedNew };
}

export type CommitSnapshotAsyncStatus = "committed" | "clean" | "skipped_readonly";

export interface CommitSnapshotAsyncResult {
  commitSha: string;
  committedNew: boolean;
  status: CommitSnapshotAsyncStatus;
  skippedReadOnly: boolean;
}

export interface CommitSnapshotAsyncOptions {
  /**
   * When set, skip the snapshot unless `git status --porcelain -- <targets>`
   * reports pending changes (mirrors `hasCompanionChanges` without blocking).
   */
  precheckTargets?: readonly string[];
  /** M10.7: stage/commit `memory` only, never staging HANDBOOK.md. */
  lightMode?: boolean;
}

function skippedReadOnlySnapshotResult(): CommitSnapshotAsyncResult {
  return {
    commitSha: "",
    committedNew: false,
    status: "skipped_readonly",
    skippedReadOnly: true,
  };
}

/**
 * Execute `add` / `commit` / `rev-parse` for HANDBOOK.md and memory/ using raw
 * async git calls. MUST be called from inside an `enqueueCompanionGitTask` task
 * for `paths.companionDir` (never enqueues, so it cannot deadlock the queue).
 * Performs a final lease check before touching git.
 */
export async function commitSnapshotInQueue(
  paths: BranchMemoryPaths,
  message: string,
  leafId?: string | null,
  interactionId?: string,
  options: Pick<CommitSnapshotAsyncOptions, "lightMode"> = {},
): Promise<CommitSnapshotAsyncResult> {
  if (!isSessionWritable(paths.sessionFile)) {
    return skippedReadOnlySnapshotResult();
  }

  const targets = companionSnapshotTargets(options.lightMode === true);
  await runCompanionGitRawAsync(paths.companionDir, ["add", "-A", ...targets]);
  const status = await runCompanionGitRawAsync(paths.companionDir, [
    "status",
    "--porcelain",
    "--",
    ...targets,
  ]);
  let committedNew = false;

  if (status.trim().length > 0) {
    await runCompanionGitRawAsync(paths.companionDir, [
      "commit",
      "-m",
      message,
      "--no-verify",
    ]);
    committedNew = true;
  }

  const commitSha = (
    await runCompanionGitRawAsync(paths.companionDir, ["rev-parse", "HEAD"])
  ).trim();
  updateLeafMapAfterSnapshot(paths, leafId, interactionId, commitSha);
  return {
    commitSha,
    committedNew,
    status: committedNew ? "committed" : "clean",
    skippedReadOnly: false,
  };
}

/**
 * Async FIFO-serialized counterpart of `commitSnapshot` used on hot paths.
 * Runs every git subprocess through `execFile` so the Node event loop and TUI
 * input are never frozen; lock/lease checks happen at execution time inside the
 * queue. A git failure rejects the returned promise but is isolated/recorded by
 * the queue so later snapshots continue in order.
 */
export function commitSnapshotAsync(
  paths: BranchMemoryPaths,
  message: string,
  leafId?: string | null,
  interactionId?: string,
  options: CommitSnapshotAsyncOptions = {},
): Promise<CommitSnapshotAsyncResult> {
  return enqueueCompanionGitTask(paths.companionDir, `commitSnapshot: ${message}`, async () => {
    if (!isSessionWritable(paths.sessionFile)) {
      return skippedReadOnlySnapshotResult();
    }

    const precheckTargets = options.precheckTargets;
    if (precheckTargets && precheckTargets.length > 0) {
      const pending = await runCompanionGitRawAsync(paths.companionDir, [
        "status",
        "--porcelain",
        "--",
        ...precheckTargets,
      ]);
      if (pending.trim().length === 0) {
        return {
          commitSha: "",
          committedNew: false,
          status: "clean",
          skippedReadOnly: false,
        };
      }
    }

    return commitSnapshotInQueue(paths, message, leafId, interactionId, {
      ...(options.lightMode !== undefined ? { lightMode: options.lightMode } : {}),
    });
  });
}

/**
 * Prebuilt bidirectional adjacency index for `entryAliases`.
 *
 * Building the reverse map once lets repeated candidate expansions stay linear
 * in the number of entries instead of rescanning the whole alias table on every
 * call. The index snapshots the alias table at build time, so later in-place
 * mutations of the source object cannot pollute an expansion in flight.
 *
 * Expansion treats every alias edge as an undirected identity link, so ingest
 * (`collectBranchCompactionMetadata`) only records 1:1 `newId -> oldId` edges:
 * when several historical entries collapse into one new entry (fan-in), just a
 * representative alias plus a compacted range span is stored, never sibling
 * edges between the old entries themselves.
 */
export interface EntryAliasIndex {
  forward: Map<string, string[]>;
  reverse: Map<string, string[]>;
}

export function buildEntryAliasIndex(entryAliases: Record<string, string>): EntryAliasIndex {
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const [key, val] of Object.entries(normalizeEntryAliasesRecord(entryAliases))) {
    if (!key || !val) continue;
    const fwd = forward.get(key);
    if (fwd) {
      fwd.push(val);
    } else {
      forward.set(key, [val]);
    }
    const rev = reverse.get(val);
    if (rev) {
      rev.push(key);
    } else {
      reverse.set(val, [key]);
    }
  }
  return { forward, reverse };
}

/** Expand an entry ID using a prebuilt index (same traversal order as the legacy helper). */
export function expandEntryIdCandidatesWithIndex(
  entryId: string,
  index: EntryAliasIndex,
): string[] {
  if (!entryId) return [];
  const visited = new Set<string>([entryId]);
  const queue: string[] = [entryId];
  // Index-based head avoids the O(depth^2) cost of Array.prototype.shift().
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    const forwardMatches = index.forward.get(current);
    if (forwardMatches) {
      for (const next of forwardMatches) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const reverseMatches = index.reverse.get(current);
    if (reverseMatches) {
      for (const rev of reverseMatches) {
        if (!visited.has(rev)) {
          visited.add(rev);
          queue.push(rev);
        }
      }
    }
  }
  return [...visited];
}

/**
 * Expand an entry ID across transitive `entryAliases` chains (both forward and reverse)
 * with cycle detection so stacked compactions (`old -> mid -> new`) resolve end-to-end.
 */
export function expandEntryIdCandidates(
  entryId: string,
  entryAliases: Record<string, string>,
): string[] {
  if (!entryId) return [];
  return expandEntryIdCandidatesWithIndex(entryId, buildEntryAliasIndex(entryAliases));
}

/** Find the nearest mapped commit SHA walking backwards from leaf to root. */
export function findNearestBranchCommit(
  state: LeafMapState,
  branchEntryIds: readonly string[],
): { commitSha: string; matchedEntryId?: string } | undefined {
  const aliasIndex = buildEntryAliasIndex(normalizeEntryAliasesRecord(state.entryAliases));
  for (let i = branchEntryIds.length - 1; i >= 0; i--) {
    const rawId = branchEntryIds[i]!;
    for (const candidate of expandEntryIdCandidatesWithIndex(rawId, aliasIndex)) {
      const hit = state.leafToCommit[candidate];
      if (hit?.commitSha) {
        return { commitSha: hit.commitSha, matchedEntryId: candidate };
      }
    }
  }
  if (state.initialCommitSha) {
    return { commitSha: state.initialCommitSha };
  }
  return undefined;
}

/**
 * Roll back or switch `HANDBOOK.md` and `memory/` to the snapshot matching the
 * target branch (or `initialCommitSha` when returning to root).
 */
export function checkoutForBranch(
  paths: BranchMemoryPaths,
  branchEntryIds: readonly string[],
): { checkedOutSha?: string; matchedEntryId?: string } {
  if (!isSessionWritable(paths.sessionFile)) return {};
  if (!isCompanionInitialized(paths.companionDir)) return {};
  const state = readLeafMap(paths);
  const target = findNearestBranchCommit(state, branchEntryIds);
  const targetSha = target?.commitSha ?? getRootCommitSha(paths.companionDir);
  if (!targetSha) return {};

  const currentHead = getHeadCommitSha(paths.companionDir);
  const dirty = hasCompanionChanges(paths);
  if (targetSha !== currentHead || dirty) {
    runCompanionGit(paths.companionDir, ["clean", "-fd", "--", "memory", "HANDBOOK.md"]);
    runCompanionGit(paths.companionDir, ["checkout", "-q", "--force", targetSha]);
    runCompanionGit(paths.companionDir, ["clean", "-fd", "--", "memory", "HANDBOOK.md"]);
  }

  return {
    checkedOutSha: targetSha,
    matchedEntryId: target?.matchedEntryId,
  };
}

/** Record new `entryAliases` and optionally map `leafId` to current HEAD commit SHA. */
export function recordAliasesAndLeafHead(
  paths: BranchMemoryPaths,
  newAliases: Record<string, string>,
  leafId?: string | null,
  headCommitSha?: string,
): void {
  if (!isSessionWritable(paths.sessionFile)) return;
  if (!isCompanionInitialized(paths.companionDir)) return;
  const state = readLeafMap(paths);
  let changed = false;

  for (const [k, v] of Object.entries(newAliases)) {
    if (k && v && state.entryAliases[k] !== v) {
      state.entryAliases[k] = v;
      changed = true;
    }
  }

  if (leafId && !state.leafToCommit[leafId]) {
    state.leafToCommit[leafId] = {
      commitSha: headCommitSha ?? getHeadCommitSha(paths.companionDir),
      updatedAt: new Date().toISOString(),
    };
    changed = true;
  }

  if (state.lastSessionFile !== paths.sessionFile) {
    state.lastSessionFile = paths.sessionFile;
    changed = true;
  }

  if (changed) {
    writeLeafMap(paths, state);
  }
}

/**
 * Inherit the companion Git repository on `/fork` by cloning the source companion
 * directory and checking out the exact fork ancestor snapshot.
 */
export function cloneCompanionForFork(
  sourcePaths: BranchMemoryPaths,
  targetPaths: BranchMemoryPaths,
  branchEntryIds: readonly string[],
): { inherited: boolean; checkedOutSha?: string } {
  if (!isSessionWritable(targetPaths.sessionFile)) return { inherited: false };
  if (!isCompanionInitialized(sourcePaths.companionDir)) {
    return { inherited: false };
  }

  // P0: never clone a companion directory onto itself. Case or separator
  // differences on Windows would otherwise let the rmSync below delete the
  // live source companion repository.
  if (
    normalizePathKey(sourcePaths.companionDir) === normalizePathKey(targetPaths.companionDir) ||
    normalizePathKey(sourcePaths.sessionFile) === normalizePathKey(targetPaths.sessionFile)
  ) {
    return { inherited: false };
  }

  if (existsSync(targetPaths.companionDir)) {
    rmSync(targetPaths.companionDir, { recursive: true, force: true });
  }
  mkdirSync(targetPaths.companionDir, { recursive: true });
  cpSync(sourcePaths.companionDir, targetPaths.companionDir, {
    recursive: true,
    filter: (src) => !src.endsWith(".lock"),
  });

  // Reset repo-local config explicitly for safety and update leaf-map ownership.
  runCompanionGit(targetPaths.companionDir, ["config", "user.name", "pi-branch-memory"]);
  runCompanionGit(targetPaths.companionDir, ["config", "user.email", "pi-branch-memory@local"]);
  runCompanionGit(targetPaths.companionDir, ["config", "commit.gpgsign", "false"]);
  runCompanionGit(targetPaths.companionDir, ["config", "core.autocrlf", "false"]);
  runCompanionGit(targetPaths.companionDir, ["config", "core.quotepath", "false"]);

  const state = readLeafMap(targetPaths);
  const aliasIndex = buildEntryAliasIndex(state.entryAliases);
  const allowedIds = new Set<string>();
  for (const id of branchEntryIds) {
    for (const candidate of expandEntryIdCandidatesWithIndex(id, aliasIndex)) {
      allowedIds.add(candidate);
    }
  }

  const prunedLeafToCommit: LeafMapState["leafToCommit"] = {};
  for (const [id, record] of Object.entries(state.leafToCommit)) {
    if (allowedIds.has(id)) {
      prunedLeafToCommit[id] = record;
    }
  }
  state.leafToCommit = prunedLeafToCommit;
  state.lastSessionFile = targetPaths.sessionFile;
  writeLeafMap(targetPaths, state);

  const checkout = checkoutForBranch(targetPaths, branchEntryIds);
  return {
    inherited: true,
    checkedOutSha: checkout.checkedOutSha,
  };
}
