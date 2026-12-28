/**
 * Pure-mechanism filesystem cleanup guards shared by GC, orphan sweeps and
 * process exit hooks. No concrete provider, gateway, model or private paths.
 *
 * Source packages and repositories (directories carrying package.json,
 * tsconfig.json or .git) are never valid session cleanup targets, and relative
 * / drive-root / cwd-ancestor roots are never valid sessions roots.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, parse, resolve, sep } from "node:path";

export const SOURCE_PACKAGE_MARKERS: readonly string[] = [
  "package.json",
  "tsconfig.json",
  "tsconfig.build.json",
  ".git",
];

const warnedKeys = new Set<string>();

export function warnUnsafeCleanup(action: string, target: string): void {
  const key = `${action}\u0000${target}`;
  if (warnedKeys.has(key)) return;
  if (warnedKeys.size > 256) warnedKeys.clear();
  warnedKeys.add(key);
  console.warn(`[cleanup-guard] refused ${action} on protected/dangerous target: ${target}`);
}

/** True when the path itself is a source package / repository root or inside .git. */
export function isSourceOrRepositoryDir(dir: string): boolean {
  if (typeof dir !== "string" || !dir.trim()) return true;
  let resolved: string;
  try {
    resolved = resolve(dir);
  } catch {
    return true;
  }
  if (resolved.split(/[\\/]/).some((segment) => segment.toLowerCase() === ".git")) return true;
  for (const marker of SOURCE_PACKAGE_MARKERS) {
    try {
      if (existsSync(resolve(resolved, marker))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Reject blank, relative, drive-root, cwd/ancestor-of-cwd, and source/repo roots.
 * Production sessions roots are always absolute and outside the active code tree.
 */
export function isDangerousCleanupRoot(root: string | undefined): boolean {
  if (typeof root !== "string" || !root.trim()) return true;
  const raw = root.trim();
  if (!isAbsolute(raw)) return true;
  let resolved: string;
  try {
    resolved = resolve(raw);
  } catch {
    return true;
  }
  if (resolved === parse(resolved).root) return true;
  const segments = resolved.split(/[\\/]/);
  if (segments.includes("..")) return true;
  const cwd = resolve(process.cwd());
  if (resolved === cwd || cwd.startsWith(`${resolved}${sep}`)) return true;
  return isSourceOrRepositoryDir(resolved);
}

/** True only when an absolute target is safe to remove (and inside allowedParent, if given). */
export function isSafeCleanupTarget(target: string, allowedParent?: string): boolean {
  if (typeof target !== "string" || !target.trim() || !isAbsolute(target)) return false;
  let resolved: string;
  try {
    resolved = resolve(target);
  } catch {
    return false;
  }
  if (resolved === parse(resolved).root) return false;
  if (resolved.split(/[\\/]/).includes("..")) return false;
  if (isSourceOrRepositoryDir(resolved)) return false;
  if (allowedParent !== undefined) {
    let parent: string;
    try {
      parent = resolve(allowedParent);
    } catch {
      return false;
    }
    if (resolved === parent || !resolved.startsWith(`${parent}${sep}`)) return false;
  }
  return true;
}

/** Companion directory suffix must start with `.`, contain no path separators or `..`. */
export function isValidCompanionSuffix(suffix: string): boolean {
  return (
    typeof suffix === "string" &&
    /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(suffix) &&
    !suffix.includes("..")
  );
}

/**
 * Resolve `<stem>.jsonl` -> `<stem><suffix>` only when the stem is non-empty,
 * the suffix is a legal dot-prefixed token, and the resulting directory is a
 * safe direct child of the session group.
 */
export function safeCompanionDirForFile(
  file: string,
  suffix: string,
  allowedParent?: string,
): string | undefined {
  if (!isValidCompanionSuffix(suffix)) return undefined;
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".jsonl")) return undefined;
  const stem = file.slice(0, -".jsonl".length);
  if (!stem || /[\\/]$/.test(stem) || stem === "." || stem === ".." || stem.endsWith(".")) {
    return undefined;
  }
  const companion = `${stem}${suffix}`;
  if (allowedParent !== undefined) {
    const parent = resolve(allowedParent);
    if (resolve(companion) === parent) return undefined;
    try {
      if (resolve(companion).split(/[\\/]/).at(-1) !== `${stem.split(/[\\/]/).at(-1)}${suffix}`) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }
  if (!isSafeCleanupTarget(companion, allowedParent)) return undefined;
  return companion;
}

/** Guarded recursive removal; returns false and warns when the target is protected. */
export async function safeRm(
  target: string,
  options: { recursive?: boolean; force?: boolean } = {},
  allowedParent?: string,
): Promise<boolean> {
  if (!isSafeCleanupTarget(target, allowedParent)) {
    warnUnsafeCleanup("rm", target);
    return false;
  }
  try {
    await rm(target, options);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return true;
    throw error;
  }
}

/** Guarded synchronous recursive removal for exit/shutdown hooks. */
export function safeRmSync(
  target: string,
  options: { recursive?: boolean; force?: boolean } = {},
  allowedParent?: string,
): boolean {
  if (!isSafeCleanupTarget(target, allowedParent)) {
    warnUnsafeCleanup("rmSync", target);
    return false;
  }
  try {
    rmSync(target, options);
    return true;
  } catch {
    return false;
  }
}

/** Read-only listing of direct child directories, used to report protected entries as kept. */
export function listDirectChildDirs(root: string): string[] {
  if (isDangerousCleanupRoot(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}
