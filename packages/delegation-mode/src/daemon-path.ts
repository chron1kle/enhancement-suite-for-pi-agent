/**
 * Daemon path sandbox primitives.
 *
 * Every daemon tool filesystem operation is physically locked inside a root directory
 * (`stateDir` for runtime state, `metaMemoryDir` for the three-tier meta-memory) via
 * `resolveDaemonPath` (path.resolve + strict prefix guard + explicit `..`/absolute/null-byte
 * rejection + symlink-escape defence through `realpathSync`).
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function dirnameOf(moduleUrl: string): string {
  const path = fileURLToPath(moduleUrl);
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(0, idx) : path;
}

const DAEMON_TOOLS_DIR = dirnameOf(import.meta.url);

/** Physical root of the daemon directory shipped with the policy package. */
export const DAEMON_ROOT = resolve(join(DAEMON_TOOLS_DIR, "daemon"));

/** Physical package root (`<pkg>`, parent of `dist/` or `src/`). */
export const PACKAGE_ROOT = resolve(dirname(dirname(DAEMON_ROOT)));

/**
 * True when `dir` resolves inside the shipped policy package (`dist/`, `src/`, or the
 * package root itself). Runtime state and override layers must never be written there.
 */
export function isShippedPackageDir(dir: string): boolean {
  if (typeof dir !== "string" || !dir.trim()) return false;
  try {
    return isWithin(PACKAGE_ROOT, resolve(dir));
  } catch {
    return false;
  }
}

/** Raised whenever a caller tries to address a path outside the daemon sandbox. */
export class DaemonPathTraversalError extends Error {
  readonly requestedPath: string;
  constructor(requestedPath: string, reason: string) {
    super(`daemon tool path rejected (${reason}): ${requestedPath}`);
    this.name = "DaemonPathTraversalError";
    this.requestedPath = requestedPath;
  }
}

function normalizeForCompare(target: string): string {
  const normalized = resolve(target);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isWithin(root: string, candidate: string): boolean {
  const normRoot = normalizeForCompare(root);
  const normCandidate = normalizeForCompare(candidate);
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) return false;
  return !isAbsolute(rel);
}

function lstatExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function resolveDanglingSymlinkTarget(linkPath: string): string | undefined {
  let current = linkPath;
  for (let hop = 0; hop < 16; hop += 1) {
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return current;
    }
    if (!st.isSymbolicLink()) return current;
    let rawTarget: string;
    try {
      rawTarget = readlinkSync(current);
    } catch {
      return undefined;
    }
    current = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(dirname(current), rawTarget);
  }
  return undefined;
}

/**
 * Validate + normalize a sandbox root directory (`stateDir` / `metaMemoryDir`).
 * Rejects empty strings, null bytes and `..` traversal segments. Absolute paths are expected
 * here because roots are resolved from env vars or explicit options.
 */
export function assertSafeRootDir(dir: string, label = "daemon root"): string {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new DaemonPathTraversalError(String(dir), `empty ${label}`);
  }
  const raw = dir.trim();
  if (raw.includes("\0")) {
    throw new DaemonPathTraversalError(raw, `null byte in ${label}`);
  }
  if (raw.split(/[\\/]+/).some((segment) => segment === "..")) {
    throw new DaemonPathTraversalError(raw, `parent traversal segment in ${label}`);
  }
  return resolve(raw);
}

/**
 * Resolve a caller-supplied relative path under a sandbox root.
 * - absolute paths (POSIX, Windows drive, UNC) are rejected outright;
 * - any `..` segment is rejected outright (no "still inside after normalization" loophole);
 * - the resolved path must remain under `rootDir` (default: the physical daemon directory);
 * - existing targets are additionally checked through `realpathSync` to defeat symlink escapes.
 */
export function resolveDaemonPath(relativePath: string, rootDir: string = DAEMON_ROOT): string {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new DaemonPathTraversalError(String(relativePath), "empty path");
  }
  const requested = relativePath.trim();
  if (requested.includes("\0")) {
    throw new DaemonPathTraversalError(requested, "null byte");
  }
  if (
    isAbsolute(requested) ||
    /^[A-Za-z]:[\\/]/.test(requested) ||
    /^[\\/]{2}/.test(requested)
  ) {
    throw new DaemonPathTraversalError(requested, "absolute path");
  }
  const segments = requested.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) {
    throw new DaemonPathTraversalError(requested, "parent traversal segment");
  }

  const root = resolve(rootDir);
  const candidate = resolve(root, requested);
  if (!isWithin(root, candidate)) {
    throw new DaemonPathTraversalError(requested, "outside daemon root");
  }

  // Symlink defence: walk with lstatSync (detects dangling/broken symlinks too), then verify
  // the deepest existing entry (and any dangling link target) stays inside `realRoot`.
  let probe = candidate;
  while (!lstatExists(probe) && !samePath(probe, root)) {
    const parent = resolve(probe, "..");
    if (parent === probe) break;
    probe = parent;
  }
  if (lstatExists(probe)) {
    const realRoot = existsSync(root) ? realpathSync(root) : root;
    let probeIsSymlink = false;
    try {
      probeIsSymlink = lstatSync(probe).isSymbolicLink();
    } catch {
      probeIsSymlink = false;
    }
    let realProbe: string;
    try {
      realProbe = realpathSync(probe);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (probeIsSymlink) {
        const target = resolveDanglingSymlinkTarget(probe);
        if (!target) {
          throw new DaemonPathTraversalError(requested, "dangling symlink escape");
        }
        let targetAncestor = target;
        while (!existsSync(targetAncestor)) {
          const parent = resolve(targetAncestor, "..");
          if (parent === targetAncestor) break;
          targetAncestor = parent;
        }
        if (!isWithin(root, target)) {
          throw new DaemonPathTraversalError(requested, "dangling symlink escape");
        }
        if (existsSync(targetAncestor)) {
          try {
            const realTargetAncestor = realpathSync(targetAncestor);
            if (!isWithin(realRoot, realTargetAncestor)) {
              throw new DaemonPathTraversalError(requested, "dangling symlink escape");
            }
          } catch (ancestorErr) {
            if (ancestorErr instanceof DaemonPathTraversalError) throw ancestorErr;
            throw new DaemonPathTraversalError(requested, "dangling symlink escape");
          }
        }
        return candidate;
      }
      // The path may vanish between lstatSync and realpathSync (concurrent unlink/rename of a
      // lock or atomic tmp file). Re-check the nearest existing ancestor instead of failing.
      let ancestor = resolve(probe, "..");
      while (!existsSync(ancestor) && !samePath(ancestor, root)) {
        const parent = resolve(ancestor, "..");
        if (parent === ancestor) break;
        ancestor = parent;
      }
      if (!existsSync(ancestor)) return candidate;
      let realAncestor: string;
      try {
        realAncestor = realpathSync(ancestor);
      } catch {
        return candidate;
      }
      if (!isWithin(realRoot, realAncestor)) {
        throw new DaemonPathTraversalError(requested, "symlink escape");
      }
      return candidate;
    }
    if (!isWithin(realRoot, realProbe)) {
      throw new DaemonPathTraversalError(requested, "symlink escape");
    }
  }
  return candidate;
}

function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}
