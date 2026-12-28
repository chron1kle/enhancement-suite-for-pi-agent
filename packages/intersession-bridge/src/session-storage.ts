import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import {
  isDangerousCleanupRoot,
  isSafeCleanupTarget,
  isSourceOrRepositoryDir,
  isValidCompanionSuffix,
  listDirectChildDirs,
  safeCompanionDirForFile,
  safeRm,
  warnUnsafeCleanup,
} from "./cleanup-guards.ts";
import {
  deleteRootLiveTelemetrySidecars,
  readSessionProfile,
  sessionGroupDir as runtimeSessionGroupDir,
  writeSessionProfile,
  sessionStorageIsLegacyDir,
} from "./runtime-profile.ts";

export interface SessionGroupMeta {
  parentSessionId: string;
  parentSessionFile?: string;
  updatedAt: number;
}

export interface SessionTreeEntryLike {
  id?: unknown;
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

export interface SessionTreeNodeLike {
  entry?: SessionTreeEntryLike;
  children?: SessionTreeNodeLike[];
}

export interface SessionTreeSource {
  getTree?: () => unknown;
  getLeafId?: () => string | null | undefined;
  getBranch?: () => unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Compare two session file paths for identity. `resolve` normalises relative paths
 * and mixed separators; `realpathSync` resolves symlinks and drive-letter casing
 * when the path exists, with a safe fallback to the resolved form on error.
 * On Windows the final comparison is case-insensitive. `platform` is injectable
 * so cross-platform unit tests can exercise the Windows branch.
 */
export function isSameSessionFilePath(
  a?: string,
  b?: string,
  platform: string = process.platform,
): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = a.trim();
  const right = b.trim();
  if (!left || !right) return false;

  const windows = platform === "win32";
  const hostIsWin = process.platform === "win32";
  // Use the resolver that matches the *requested* platform, not the host one.
  // A Windows host asked to emulate POSIX must not treat `\` as a separator,
  // and a POSIX host asked to emulate Windows must use win32 semantics.
  const pathResolve = windows ? win32.resolve : posix.resolve;
  const canonical = (value: string): string => {
    const resolved = pathResolve(value);
    // Cross-platform emulation must not touch the host filesystem: NTFS
    // realpath applies case-insensitivity that would corrupt a POSIX compare
    // (and vice versa).
    if (windows !== hostIsWin) return resolved;
    try {
      const real =
        typeof realpathSync.native === "function"
          ? realpathSync.native(resolved)
          : realpathSync(resolved);
      return typeof real === "string" && real.length > 0 ? pathResolve(real) : resolved;
    } catch {
      return resolved;
    }
  };

  const leftKey = canonical(left);
  const rightKey = canonical(right);
  return windows
    ? leftKey.toLowerCase() === rightKey.toLowerCase()
    : leftKey === rightKey;
}

/**
 * Resolve a session file or directory path into a canonical comparison key.
 * On Windows (`win32`), drive letters and directory/file names are case-insensitive,
 * so keys are lowercased after `path.resolve()` to prevent case-mismatch bypasses.
 */
export function normalizeSessionPathKey(
  filePath: string,
  platform: string = process.platform,
): string {
  const resolved = resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveCurrentLeafId(source: SessionTreeSource): string | undefined {
  const leafId = source.getLeafId?.();
  if (typeof leafId === "string" && leafId.length > 0) return leafId;
  const branch = source.getBranch?.();
  if (Array.isArray(branch)) {
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (isRecord(entry) && typeof entry.id === "string" && entry.id.length > 0) {
        return entry.id;
      }
    }
  }
  return undefined;
}

/**
 * Collect normalized path keys (`normalizeSessionPathKey`) for worker `.jsonl` files
 * referenced by the latest `delegation-state` along each non-current leaf's ancestor
 * chain in the session tree.
 *
 * - Finds every leaf node (`children.length === 0`) in `getTree()`.
 * - Excludes the active leaf matching `currentLeafId` (`getLeafId()`, falling back to the
 *   newest entry id of `getBranch()`).
 * - For each remaining side leaf, walks up its ancestor chain and inspects ONLY its most
 *   recent `delegation-state` entry, collecting registered `workers[*].sessionFile` keys.
 * - Single-branch sessions (no side leaves) and files appearing only in earlier ancestor
 *   snapshots of the current branch are never locked.
 */
export function collectOtherBranchSessionFiles(source?: SessionTreeSource): Set<string> {
  const referenced = new Set<string>();
  if (!source) return referenced;
  try {
    const nodes = source.getTree?.();
    if (!Array.isArray(nodes) || nodes.length === 0) return referenced;
    const currentLeafId = resolveCurrentLeafId(source);

    const collectWorkersFromState = (entry: Record<string, unknown>): void => {
      if (!isRecord(entry.data)) return;
      if (isRecord(entry.data.mode) && entry.data.mode.deleted === true) return;
      if (!isRecord(entry.data.workers)) return;
      for (const worker of Object.values(entry.data.workers)) {
        if (!isRecord(worker)) continue;
        if (worker.lifecycle === "discarded" || worker.lifecycle === "retired") continue;
        if (typeof worker.sessionFile === "string" && worker.sessionFile) {
          referenced.add(normalizeSessionPathKey(worker.sessionFile));
        }
        if (Array.isArray(worker.archiveSessionFiles)) {
          for (const archive of worker.archiveSessionFiles) {
            if (typeof archive === "string" && archive.trim()) {
              referenced.add(normalizeSessionPathKey(archive.trim()));
            }
          }
        }
      }
    };

    const walk = (forest: unknown, ancestors: Array<Record<string, unknown>>): void => {
      if (!Array.isArray(forest)) return;
      for (const node of forest) {
        if (!isRecord(node)) continue;
        const entry = isRecord(node.entry) ? node.entry : undefined;
        const nextAncestors = entry ? [...ancestors, entry] : ancestors;
        const children = Array.isArray(node.children) ? node.children : [];

        if (children.length === 0) {
          const leafId = entry && typeof entry.id === "string" ? entry.id : undefined;
          if (currentLeafId && leafId === currentLeafId) continue;
          for (let i = nextAncestors.length - 1; i >= 0; i -= 1) {
            const candidate = nextAncestors[i]!;
            if (candidate.type === "custom" && candidate.customType === "delegation-state") {
              collectWorkersFromState(candidate);
              break;
            }
          }
          continue;
        }

        walk(children, nextAncestors);
      }
    };

    walk(nodes, []);
  } catch {
    // Missing/partial tree data must never block GC; treat it as no cross-branch references.
  }
  return referenced;
}

function safeToken(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 80) || "session";
}

export function sessionGroupDir(root: string, parentSessionId: string): string {
  return join(root, safeToken(parentSessionId));
}

export async function writeSessionMeta(
  root: string,
  parentSessionId: string,
  parentSessionFile?: string,
  activeHostPid?: number,
): Promise<void> {
  // Write both profile.json (with activeHostPid) and legacy meta.json atomically.
  writeSessionProfile(root, parentSessionId, parentSessionFile, activeHostPid);
}

/**
 * Allocate a worker session inside the main session's group. The caller must pass a root
 * located under an authorized profile directory (or an os.tmpdir() test directory).
 */
export async function allocateWorkerSession(
  root: string,
  parentSessionId: string,
  parentSessionFile: string | undefined,
  workerName: string,
  epoch: number,
): Promise<string> {
  const dir = sessionGroupDir(root, parentSessionId);
  await writeSessionMeta(root, parentSessionId, parentSessionFile);
  const stamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 7);
  const file = join(dir, `${safeToken(workerName)}-e${epoch}-${stamp}-${random}.jsonl`);
  await writeFile(file, "", { encoding: "utf8", flag: "wx" });
  return file;
}

export async function deleteSessionGroup(root: string, parentSessionId: string): Promise<boolean> {
  if (isDangerousCleanupRoot(root)) {
    warnUnsafeCleanup("deleteSessionGroup", root);
    return false;
  }
  const dir = sessionGroupDir(root, parentSessionId);
  if (!existsSync(dir)) return false;
  return safeRm(dir, { recursive: true, force: true }, resolve(root));
}

export interface GcResult {
  removed: string[];
  kept: string[];
}

/**
 * Default suffixes for companion directories that shadow a worker session file.
 * A policy may override this through `companionDirSuffixes`; values are generic
 * suffixes, never concrete extension names or private paths.
 */
export const DEFAULT_COMPANION_DIR_SUFFIXES: readonly string[] = [".branch-memory"];

function resolveCompanionSuffixes(suffixes?: readonly string[]): readonly string[] {
  const list = suffixes?.length ? suffixes : DEFAULT_COMPANION_DIR_SUFFIXES;
  // Only dot-prefixed, separator-free, non-`..` tokens are legal companion suffixes.
  const safe: string[] = [];
  for (const raw of list) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!isValidCompanionSuffix(value)) continue;
    if (!safe.includes(value)) safe.push(value);
  }
  return safe;
}

/** Companion directory path for a `<stem>.jsonl` worker session, if it is a safe direct child. */
function companionDirForFile(
  file: string,
  suffix: string,
  groupDir?: string,
): string | undefined {
  return safeCompanionDirForFile(file, suffix, groupDir);
}

const LIVE_TELEMETRY_SUFFIX = ".delegation-live.json";
const LIVE_TELEMETRY_TMP_SUFFIX = ".delegation-live.json.tmp";

function liveTelemetryStemMatch(
  entryName: string,
  stem: string,
  platform: string = process.platform,
): boolean {
  const liveName = `${stem}${LIVE_TELEMETRY_SUFFIX}`;
  const tmpPrefix = `${stem}${LIVE_TELEMETRY_TMP_SUFFIX}`;
  if (platform === "win32") {
    const lower = entryName.toLowerCase();
    const lowerTmp = tmpPrefix.toLowerCase();
    if (lower === liveName.toLowerCase()) return true;
    return lower.startsWith(lowerTmp);
  }
  return entryName === liveName || entryName.startsWith(tmpPrefix);
}

function extractLiveTelemetryOwnerStem(
  entryName: string,
  platform: string = process.platform,
): string | undefined {
  const cmp = platform === "win32" ? entryName.toLowerCase() : entryName;
  if (cmp.endsWith(LIVE_TELEMETRY_SUFFIX)) {
    const stem = entryName.slice(0, -LIVE_TELEMETRY_SUFFIX.length);
    return stem.length > 0 ? stem : undefined;
  }
  const tmpIdx = cmp.indexOf(LIVE_TELEMETRY_TMP_SUFFIX);
  if (tmpIdx > 0) {
    return entryName.slice(0, tmpIdx);
  }
  return undefined;
}

function isDirectChildOfGroup(root: string, parentSessionId: string, candidate: string): boolean {
  const groupDirKey = normalizeSessionPathKey(sessionGroupDir(root, parentSessionId));
  try {
    return normalizeSessionPathKey(dirname(resolve(candidate))) === groupDirKey;
  } catch {
    return false;
  }
}


/**
 * Remove orphan session groups: those whose recorded main session file no longer
 * exists, and those whose metadata is missing or corrupt (with no live `activeHostPid`).
 * A group whose `activeHostPid` is still alive is always kept.
 */
export async function gcOrphanSessions(
  root: string,
  activeParentSessionId: string,
  dryRun = false,
  isPidAlive?: (pid: number) => boolean,
  legacySessionsDirs?: readonly string[],
): Promise<GcResult> {
  const result: GcResult = { removed: [], kept: [] };
  if (isDangerousCleanupRoot(root)) {
    warnUnsafeCleanup("gcOrphanSessions", root);
    result.kept.push(...listDirectChildDirs(root));
    return result;
  }
  if (!existsSync(root)) return result;
  const alive = isPidAlive ?? defaultIsPidAliveForStorage;
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (isSourceOrRepositoryDir(dir)) {
      warnUnsafeCleanup("gcOrphanSessions", dir);
      result.kept.push(entry.name);
      continue;
    }
    if (entry.name === safeToken(activeParentSessionId)) {
      result.kept.push(entry.name);
      continue;
    }
    // Policy-declared historical session roots are recoverable data, never orphans.
    if (sessionStorageIsLegacyDir(dir, legacySessionsDirs)) {
      result.kept.push(entry.name);
      continue;
    }
    const meta = readSessionProfile(root, entry.name);
    if (meta && typeof meta.activeHostPid === "number" && alive(meta.activeHostPid)) {
      result.kept.push(entry.name);
      continue;
    }
    if (meta && typeof meta.parentSessionFile === "string" && meta.parentSessionFile && !existsSync(meta.parentSessionFile)) {
      if (!dryRun) {
        deleteRootLiveTelemetrySidecars(meta.parentSessionFile);
        if (await safeRm(dir, { recursive: true, force: true }, resolve(root))) {
          result.removed.push(entry.name);
          continue;
        }
      } else {
        result.removed.push(entry.name);
        continue;
      }
      result.kept.push(entry.name);
      continue;
    }
    // Both profile.json and meta.json missing or corrupt -> remove the orphan group
    // instead of skipping it forever (unless a live host still owns it).
    if (!meta) {
      if (!dryRun) {
        if (await safeRm(dir, { recursive: true, force: true }, resolve(root))) {
          result.removed.push(entry.name);
          continue;
        }
        result.kept.push(entry.name);
        continue;
      }
      result.removed.push(entry.name);
      continue;
    }
    result.kept.push(entry.name);
  }
  return result;
}

function defaultIsPidAliveForStorage(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** True only when a worker session file is a direct .jsonl child of the controlled session group. */
export function isWorkerSessionFileInGroup(
  root: string,
  parentSessionId: string,
  file: string,
): boolean {
  if (!file.toLowerCase().endsWith(".jsonl")) return false;
  const groupDirKey = normalizeSessionPathKey(sessionGroupDir(root, parentSessionId));
  try {
    return normalizeSessionPathKey(dirname(resolve(file))) === groupDirKey;
  } catch {
    return false;
  }
}

/**
 * Sweep .jsonl files inside the current controlled session group that are neither
 * referenced by surviving bindings nor by any other session-tree branch.
 */
export async function gcOrphanSessionFiles(
  root: string,
  parentSessionId: string,
  keepFiles: Set<string>,
  dryRun = false,
  companionDirSuffixes?: readonly string[],
  legacySessionsDirs?: readonly string[],
): Promise<string[]> {
  if (isDangerousCleanupRoot(root)) {
    warnUnsafeCleanup("gcOrphanSessionFiles", root);
    return [];
  }
  const dir = sessionGroupDir(root, parentSessionId);
  if (!existsSync(dir) || isSourceOrRepositoryDir(dir)) return [];
  const groupDirKey = normalizeSessionPathKey(dir);
  const entries = await readdir(dir, { withFileTypes: true });
  const removed: string[] = [];
  const keep = new Set([...keepFiles].map((file) => normalizeSessionPathKey(file)));
  // Protect files under legacy historical roots from orphan .jsonl GC.
  for (const entry of entries) {
    const candidate = join(dir, entry.name);
    if (sessionStorageIsLegacyDir(candidate, legacySessionsDirs)) {
      keep.add(normalizeSessionPathKey(candidate));
    }
  }
  const suffixes = resolveCompanionSuffixes(companionDirSuffixes);
  // Keys of `.jsonl` entries that exist (regardless of keep status) so companion dirs
  // whose owning session file still exists are never treated as orphans.
  const existingJsonlKeys = new Set<string>();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      existingJsonlKeys.add(normalizeSessionPathKey(join(dir, entry.name)));
    }
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) continue;
    const file = join(dir, entry.name);
    const fileKey = normalizeSessionPathKey(file);
    if (normalizeSessionPathKey(dirname(resolve(file))) !== groupDirKey || keep.has(fileKey)) {
      continue;
    }
    if (!dryRun) await safeRm(file, { force: true }, resolve(dir));
    removed.push(file);
    // A companion dir dies together with its owning session file.
    for (const suffix of suffixes) {
      const companion = companionDirForFile(file, suffix, resolve(dir));
      if (!companion) continue;
      if (!isDirectChildOfGroup(root, parentSessionId, companion)) continue;
      if (!existsSync(companion)) continue;
      if (!dryRun) await safeRm(companion, { recursive: true, force: true }, resolve(dir));
      removed.push(companion);
    }
    // Live telemetry sidecars and residual tmp files also die with their owning session file.
    const stem = entry.name.slice(0, -".jsonl".length);
    for (const subEntry of entries) {
      if (!subEntry.isFile() || !liveTelemetryStemMatch(subEntry.name, stem)) continue;
      const sidecar = join(dir, subEntry.name);
      if (!isDirectChildOfGroup(root, parentSessionId, sidecar)) continue;
      if (!dryRun) await safeRm(sidecar, { force: true }, resolve(dir));
      removed.push(sidecar);
    }
  }

  // Companion dirs and live telemetry sidecars/tmps whose owning `.jsonl` is already gone
  // (and not protected) are orphans.
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const matchedSuffix = suffixes.find((suffix) => entry.name.endsWith(suffix));
      if (!matchedSuffix) continue;
      const companion = join(dir, entry.name);
      if (!isDirectChildOfGroup(root, parentSessionId, companion)) continue;
      const stem = entry.name.slice(0, -matchedSuffix.length);
      const ownerFile = join(dir, `${stem}.jsonl`);
      const ownerKey = normalizeSessionPathKey(ownerFile);
      if (existingJsonlKeys.has(ownerKey) || keep.has(ownerKey)) continue;
      if (!dryRun) await safeRm(companion, { recursive: true, force: true }, resolve(dir));
      removed.push(companion);
      continue;
    }
    if (entry.isFile()) {
      const stem = extractLiveTelemetryOwnerStem(entry.name);
      if (!stem) continue;
      const sidecar = join(dir, entry.name);
      if (!isDirectChildOfGroup(root, parentSessionId, sidecar)) continue;
      const ownerFile = join(dir, `${stem}.jsonl`);
      const ownerKey = normalizeSessionPathKey(ownerFile);
      if (existingJsonlKeys.has(ownerKey) || keep.has(ownerKey)) continue;
      if (!dryRun) await safeRm(sidecar, { force: true }, resolve(dir));
      removed.push(sidecar);
    }
  }
  return removed;
}

export async function deleteWorkerSessionFile(
  root: string,
  parentSessionId: string,
  file: string,
  companionDirSuffixes?: readonly string[],
  legacySessionsDirs?: readonly string[],
): Promise<boolean> {
  if (isDangerousCleanupRoot(root)) {
    warnUnsafeCleanup("deleteWorkerSessionFile", root);
    return false;
  }
  if (!isWorkerSessionFileInGroup(root, parentSessionId, file)) return false;
  if (sessionStorageIsLegacyDir(file, legacySessionsDirs)) return false;
  const groupParent = resolve(dirname(resolve(file)));
  if (!isSafeCleanupTarget(file, groupParent)) {
    warnUnsafeCleanup("deleteWorkerSessionFile", file);
    return false;
  }
  await safeRm(file, { force: true }, groupParent);
  for (const suffix of resolveCompanionSuffixes(companionDirSuffixes)) {
    const companion = companionDirForFile(file, suffix, groupParent);
    if (!companion) continue;
    if (!isDirectChildOfGroup(root, parentSessionId, companion)) continue;
    if (!existsSync(companion)) continue;
    await safeRm(companion, { recursive: true, force: true }, groupParent);
  }
  const resolved = resolve(file);
  const dir = dirname(resolved);
  const fileName = basename(resolved);
  if (fileName.toLowerCase().endsWith(".jsonl") && existsSync(dir)) {
    const stem = fileName.slice(0, -".jsonl".length);
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !liveTelemetryStemMatch(entry.name, stem)) continue;
      const sidecar = join(dir, entry.name);
      if (!isDirectChildOfGroup(root, parentSessionId, sidecar)) continue;
      await safeRm(sidecar, { force: true }, groupParent);
    }
  }
  return true;
}
