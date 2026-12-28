/**
 * Atomic filesystem + process/text helpers shared by the daemon runtime, daemon tools and the
 * meta-memory store.
 *
 * - `atomicWriteFileSync` / `atomicWriteFile`: write to `<file>.tmp.<pid>.<rand>` then rename
 *   with a Windows EPERM/EACCES/EBUSY retry loop; the temp file is always cleaned up in `finally`.
 * - `sleepSync`: bounded zero-CPU synchronous sleep via `Atomics.wait` for strictly sync paths.
 * - `sleepAsync`: non-blocking async backoff via `timers/promises` `setTimeout` for async paths.
 * - `isPidAlive`: cross-platform liveness probe used for stale `.lock` recovery.
 * - `truncateHeadTail`: head+tail character budget truncation (`head ... [truncated N chars] ... tail`).
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
/** Hard cap per synchronous sleep call to prevent unbounded main-thread stalls. */
export const MAX_SYNC_SLEEP_MS = 250;
const ATOMIC_RENAME_MAX_ATTEMPTS = 12;

/** Bounded zero-CPU synchronous sleep for strictly synchronous fallback paths. */
export function sleepSync(ms: number): void {
  if (!(ms > 0)) return;
  const bounded = Math.min(MAX_SYNC_SLEEP_MS, Math.floor(ms));
  if (bounded <= 0) return;
  Atomics.wait(SLEEP_CELL, 0, 0, bounded);
}

/** Non-blocking async backoff using `setTimeout` (never freezes the Node event loop). */
export async function sleepAsync(ms: number): Promise<void> {
  if (!(ms > 0)) return;
  await delay(Math.floor(ms));
}

/** True when a process with `pid` currently exists (EPERM still means alive). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // EPERM: the process exists but belongs to another user.
    return true;
  }
}

/**
 * Atomically overwrite `filePath`: write a sibling temp file `.tmp.<pid>.<rand>` and rename it
 * over the target. On Windows `renameSync` can transiently fail with EPERM/EACCES/EBUSY while a
 * reader holds the target; retry with short synchronous backoff. The temp file is removed in
 * `finally` when the rename never succeeded.
 */
export function atomicWriteFileSync(filePath: string, content: string | Buffer): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, typeof content === "string" ? "utf8" : undefined);
    let attempt = 0;
    for (;;) {
      try {
        renameSync(tmpPath, filePath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < ATOMIC_RENAME_MAX_ATTEMPTS) {
          attempt += 1;
          sleepSync(Math.min(60, 5 * attempt));
          continue;
        }
        throw error;
      }
    }
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup; never mask the original failure.
    }
  }
}

/**
 * Non-blocking async variant of `atomicWriteFileSync`: writes a sibling temp file and retries
 * Windows EPERM/EACCES/EBUSY renames with `await sleepAsync(...)` instead of `Atomics.wait`.
 */
export async function atomicWriteFile(filePath: string, content: string | Buffer): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, content, typeof content === "string" ? "utf8" : undefined);
    let attempt = 0;
    for (;;) {
      try {
        await rename(tmpPath, filePath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
          attempt < ATOMIC_RENAME_MAX_ATTEMPTS
        ) {
          attempt += 1;
          await sleepAsync(Math.min(60, 5 * attempt));
          continue;
        }
        throw error;
      }
    }
  } finally {
    try {
      await unlink(tmpPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Best-effort cleanup; never mask the original failure.
      }
    }
  }
}

const DEFAULT_FILE_LOCK_STALE_MS = 10_000;
const DEFAULT_FILE_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_FILE_LOCK_RETRY_MS = 8;

export interface FileLockOptions {
  staleMs?: number;
  timeoutMs?: number;
  retryMs?: number;
}

/**
 * Cross-process advisory file lock (`.lock` created with `O_EXCL`). Stale locks (mtime older
 * than `staleMs` or owner pid dead) are reclaimed; handles transient Windows
 * EPERM/EACCES/EBUSY races during concurrent create/unlink cycles.
 */
export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  options: FileLockOptions = {},
): T {
  const staleMs = options.staleMs ?? DEFAULT_FILE_LOCK_STALE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FILE_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? DEFAULT_FILE_LOCK_RETRY_MS;
  mkdirSync(dirname(lockPath), { recursive: true });
  const started = Date.now();
  let fd: number | undefined;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx");
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const backoffOrTimeout = (): void => {
        if (Date.now() - started >= timeoutMs) {
          throw new Error(`daemon override lock timeout: ${lockPath}`);
        }
        sleepSync(retryMs);
      };
      if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        backoffOrTimeout();
        continue;
      }
      if (code !== "EEXIST") throw error;
      let stale = false;
      try {
        const stat = statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          stale = true;
        } else {
          const rawOwner = readFileSync(lockPath, "utf8").trim().split(":")[0] ?? "";
          const owner = Number(rawOwner);
          if (Number.isInteger(owner) && owner > 0 && !isPidAlive(owner)) stale = true;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
          backoffOrTimeout();
        }
        continue;
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") {
            backoffOrTimeout();
            continue;
          }
        }
        continue;
      }
      backoffOrTimeout();
    }
  }
  const lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeSync(fd, `${lockToken}\n`);
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close failure
    }
    try {
      const current = readFileSync(lockPath, "utf8").trim();
      if (current === lockToken) unlinkSync(lockPath);
    } catch {
      // Lock already gone (or unreadable): nothing to release.
    }
  }
}

/**
 * Truncate `text` to at most `maxChars` characters while preserving BOTH head and tail:
 * `<head>\n... [truncated N chars] ...\n<tail>`. Returns the original text when it already fits.
 */
export function truncateHeadTail(text: string, maxChars: number): string {
  const budget = Math.max(64, Math.floor(maxChars));
  if (text.length <= budget) return text;
  let headLen = Math.floor((budget - 40) / 2);
  let tailLen = Math.max(0, budget - 40 - headLen);
  for (let pass = 0; pass < 8; pass += 1) {
    const truncated = Math.max(0, text.length - headLen - tailLen);
    const marker = `\n... [truncated ${truncated} chars] ...\n`;
    const overflow = headLen + tailLen + marker.length - budget;
    if (overflow <= 0) {
      return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
    }
    headLen = Math.max(0, headLen - Math.ceil(overflow / 2));
    tailLen = Math.max(0, tailLen - Math.floor(overflow / 2));
  }
  const truncated = Math.max(0, text.length - headLen - tailLen);
  const marker = `\n... [truncated ${truncated} chars] ...\n`;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}
