import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isSessionWritable } from "./session-lease-guard.ts";
import type { BranchMemoryPaths, GcReport, OrphanCompanionEntry } from "./types.ts";

export const BRANCH_MEMORY_SUFFIX = ".branch-memory";

/** Map a Pi session JSONL path (`<dir>/<stem>.jsonl`) to its companion `.branch-memory` directory. */
export function getCompanionDir(sessionFile: string): string {
  return join(dirname(sessionFile), `${basename(sessionFile, ".jsonl")}${BRANCH_MEMORY_SUFFIX}`);
}

/** Resolve all companion storage paths for a given persisted session file. */
export function getBranchMemoryPaths(sessionFile: string): BranchMemoryPaths {
  const companionDir = getCompanionDir(sessionFile);
  const gitDir = join(companionDir, ".git");
  const memoryDir = join(companionDir, "memory");
  return {
    sessionFile,
    companionDir,
    gitDir,
    leafMapPath: join(gitDir, "pi-leaf-map.json"),
    handbookPath: join(companionDir, "HANDBOOK.md"),
    memoryDir,
    indexPath: join(memoryDir, "index.json"),
    interactionsDir: join(memoryDir, "interactions"),
  };
}

/** Return true when the companion Git repository already exists on disk. */
export function isCompanionInitialized(companionDir: string): boolean {
  return existsSync(join(companionDir, ".git", "HEAD"));
}

export function readJsonFileSafe<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    const raw = readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeTextFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export function writeJsonFileAtomic(filePath: string, data: unknown): void {
  writeTextFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function getDirectorySizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirectorySizeBytes(fullPath);
      } else if (entry.isFile()) {
        try {
          total += statSync(fullPath).size;
        } catch {
          // ignore unreadable files
        }
      }
    }
  } catch {
    // ignore unreadable directories
  }
  return total;
}

/** Scan `sessionDir` for `<stem>.branch-memory` directories whose `<stem>.jsonl` no longer exists. */
export function scanOrphanBranchMemoryDirs(sessionDir: string): OrphanCompanionEntry[] {
  if (!sessionDir || !existsSync(sessionDir)) return [];
  const orphans: OrphanCompanionEntry[] = [];
  const entries = readdirSync(sessionDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.endsWith(BRANCH_MEMORY_SUFFIX)) continue;
    const stem = entry.name.slice(0, -BRANCH_MEMORY_SUFFIX.length);
    if (!stem) continue;
    const expectedSessionFile = join(sessionDir, `${stem}.jsonl`);
    if (!existsSync(expectedSessionFile)) {
      const dirPath = join(sessionDir, entry.name);
      orphans.push({
        dirName: entry.name,
        dirPath,
        expectedSessionFile,
        sizeBytes: getDirectorySizeBytes(dirPath),
      });
    }
  }
  orphans.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return orphans;
}

/** List or recursively delete orphan `.branch-memory` directories in `sessionDir`. */
export function gcOrphanBranchMemoryDirs(
  sessionDir: string,
  options: { preview?: boolean; sessionFile?: string } = {},
): GcReport {
  const preview = options.preview === true;
  const orphans = scanOrphanBranchMemoryDirs(sessionDir);
  const deleted: OrphanCompanionEntry[] = [];
  const errors: Array<{ dirPath: string; message: string }> = [];

  if (!preview && isSessionWritable(options.sessionFile)) {
    for (const orphan of orphans) {
      try {
        rmSync(orphan.dirPath, { recursive: true, force: true });
        deleted.push(orphan);
      } catch (err) {
        errors.push({
          dirPath: orphan.dirPath,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    sessionDir,
    preview,
    orphans,
    deleted,
    errors,
  };
}
