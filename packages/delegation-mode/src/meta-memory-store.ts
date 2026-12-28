/**
 * Cross-process concurrency-safe three-tier daemon meta-memory store.
 *
 * Tier-1: `core-axioms.json` (+ auto-rendered `DAEMON-PLAYBOOK.md` mirror)
 * Tier-2: `cases.json` — prescription-free symptom cards (mandatory `antiTrigger`)
 * Tier-3: `observations.jsonl` — raw observations with a 500-entry rolling cap
 *
 * Concurrency model:
 * - every mutation runs inside `<metaMemoryDir>/.lock` created with `openSync(lockPath, "wx")`
 *   and owned by a unique token; stale locks (dead PID or age > `staleLockMs`) are broken and
 *   retried with short zero-CPU backoff (`Atomics.wait`);
 * - every file overwrite is atomic (`.tmp.<pid>.<rand>` + `renameSync`);
 * - `revision` = SHA-256 over the canonical JSON of the items array; optional `expectedRevision`
 *   gives compare-and-swap semantics inside the lock (`MetaMemoryConflictError` on mismatch);
 * - every Tier-1 mutation auto-pushes a deduplicated `/ipc/ui-notice` (best effort; injectable
 *   `onUiNotice` callback for deterministic tests; never fails the caller when IPC env is unset).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { mkdir, open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  atomicWriteFile,
  atomicWriteFileSync,
  isPidAlive,
  sleepAsync,
  sleepSync,
  truncateHeadTail,
} from "./atomic-fs.ts";
import { assertSafeRootDir, resolveDaemonPath } from "./daemon-path.ts";

export const MAX_AXIOMS_RENDERED_CHARS = 12_000;
export const MAX_OBSERVATIONS = 500;
export const AUTONOMOUS_PROMOTION_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_STALE_LOCK_MS = 10_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 20_000;
export const DEFAULT_LOCK_RETRY_MS = 4;
export const DEFAULT_OBSERVATION_SEARCH_MAX_CHARS = 16_000;
export const DEFAULT_CASES_SEARCH_LIMIT = 20;

export const META_MEMORY_FILES = {
  axioms: "core-axioms.json",
  cases: "cases.json",
  observations: "observations.jsonl",
  playbook: "DAEMON-PLAYBOOK.md",
  lock: ".lock",
} as const;

export class MetaMemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaMemoryValidationError";
  }
}

export class MetaMemoryConflictError extends Error {
  readonly expectedRevision: string;
  readonly actualRevision: string;
  constructor(expectedRevision: string, actualRevision: string) {
    super(
      `meta-memory CAS conflict: expected revision ${expectedRevision} but found ${actualRevision}`,
    );
    this.name = "MetaMemoryConflictError";
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class MetaMemoryLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaMemoryLockError";
  }
}

// ---------------------------------------------------------------------------
// Canonical JSON + SHA-256 revision
// ---------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted recursively, `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** SHA-256 revision over the canonical JSON of an items array (or any value). */
export function computeRevision(items: unknown): string {
  return createHash("sha256").update(canonicalJson(items), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// ID normalization + field normalizers
// ---------------------------------------------------------------------------

/** Normalize a Tier-2 case id: `c1` / `[C1]` / `#1` / `1` -> `C1`. */
export function normalizeCaseId(raw: unknown): string {
  let id = String(raw ?? "").trim();
  if (id.startsWith("[") && id.endsWith("]")) id = id.slice(1, -1).trim();
  id = id.replace(/^#/, "").trim().toUpperCase();
  if (/^\d+$/.test(id)) id = `C${id}`;
  return id;
}

/** Normalize a Tier-1 axiom id: `e1` / `[E1]` / `E1` -> `E1`. */
export function normalizeAxiomId(raw: unknown): string {
  let id = String(raw ?? "").trim();
  if (id.startsWith("[") && id.endsWith("]")) id = id.slice(1, -1).trim();
  id = id.replace(/^#/, "").trim().toUpperCase();
  return id;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "").trim()).filter((item) => item.length > 0);
}

function normalizeRemediation(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  return normalizeStringArray(value);
}

function normalizeSessions(value: unknown): string[] {
  const out: string[] = [];
  for (const item of normalizeStringArray(value)) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface CoreAxiom {
  id: string;
  title: string;
  domain: string;
  trigger: string;
  antiTrigger: string;
  symptom: string;
  rootCause: string;
  remediation: string[];
  hitCount: number;
  verifiedSessions: string[];
  updatedAt: number;
  source: string;
}

export interface CoreAxiomsFile {
  version: 1;
  updatedAt: number;
  revision: string;
  axioms: CoreAxiom[];
  promotionTimestamps: Record<string, number>;
}

export interface MetaCase {
  id: string;
  domain: string;
  signature: string;
  symptom: string;
  antiTrigger: string;
  rootCause?: string;
  remediation?: string[];
  hitCount: number;
  verifiedSessions: string[];
  createdAt: number;
  updatedAt: number;
}

export interface CasesFile {
  version: 1;
  updatedAt: number;
  revision: string;
  cases: MetaCase[];
}

export interface CaseSummary {
  id: string;
  domain: string;
  signature: string;
  symptom: string;
  hitCount: number;
  verifiedSessionsCount: number;
}

export interface ObservationRecord {
  at: number;
  [key: string]: unknown;
}

export interface ObservationSearchOptions {
  grep?: string;
  tail?: boolean;
  limit?: number;
  maxChars?: number;
}

export interface ObservationSearchResult {
  total: number;
  matched: number;
  returned: number;
  truncated: boolean;
  text: string;
}

export interface UiNotice {
  title: string;
  message: string;
  level?: "info" | "warning" | "error";
  dedupeKey?: string;
  details?: Record<string, unknown>;
}

export interface UiNoticeResult {
  delivered: boolean;
  deduplicated?: boolean;
  reason?: string;
}

export type UiNoticeSink = (
  notice: UiNotice,
) => UiNoticeResult | void | Promise<UiNoticeResult | void>;

export interface PromoteAxiomInput {
  caseId?: string;
  sessionId?: string;
  humanAuthorized?: boolean;
  directSteerEvidence?: string;
  id?: string;
  title?: string;
  domain?: string;
  trigger?: string;
  antiTrigger?: string;
  symptom?: string;
  rootCause?: string;
  remediation?: string[] | string;
  expectedRevision?: string;
}

export interface UpdateAxiomInput {
  id: string;
  title?: string;
  domain?: string;
  trigger?: string;
  antiTrigger?: string;
  symptom?: string;
  rootCause?: string;
  remediation?: string[] | string;
  hitCount?: number;
  verifiedSessions?: string[];
  source?: string;
  expectedRevision?: string;
}

export interface AxiomMutationOptions {
  sessionId?: string;
  expectedRevision?: string;
}

export interface AxiomMutationResult {
  axiom?: CoreAxiom;
  case?: MetaCase;
  removedId?: string;
  revision: string;
  notice: UiNoticeResult;
}

export interface UpsertCaseInput {
  id?: string;
  domain?: string;
  signature: string;
  symptom: string;
  antiTrigger: string;
  rootCause?: string;
  remediation?: string[] | string;
  sessionId?: string;
  hitCount?: number;
  verifiedSessions?: string[];
  expectedRevision?: string;
}

export interface ObservationInput {
  sessionId?: string;
  signature?: string;
  symptom?: string;
  actionTaken?: string;
  verifiedOutcome?: string;
  evidence?: unknown;
  worker?: string;
  model?: string;
  at?: number;
  type?: string;
  summary?: string;
  [key: string]: unknown;
}

export interface MetaMemoryStoreOptions {
  metaMemoryDir: string;
  now?: () => number;
  staleLockMs?: number;
  lockTimeoutMs?: number;
  lockRetryMs?: number;
  onUiNotice?: UiNoticeSink;
  ipcUrl?: string;
  ipcToken?: string;
  uiNoticeTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Tier-1 markdown renderer (DAEMON-PLAYBOOK.md mirror)
// ---------------------------------------------------------------------------

/**
 * Deterministically render the Tier-1 axiom list into the `DAEMON-PLAYBOOK.md` mirror.
 * The rendered length is hard-capped by `MAX_AXIOMS_RENDERED_CHARS`.
 */
export function renderPlaybookMarkdown(axioms: readonly CoreAxiom[]): string {
  const revision = computeRevision(axioms);
  const lines: string[] = [];
  lines.push("# Daemon Playbook（常驻守护实战手册）");
  lines.push("");
  lines.push(
    `> 本文件由 Tier-1 公理库 \`${META_MEMORY_FILES.axioms}\` 自动渲染镜像（revision ${revision.slice(0, 12)}，共 ${axioms.length} 条），每次 Tier-1 写入后原子重渲染，禁止手改。`,
  );
  lines.push(
    "> 只能经由 `daemon_meta_memory` 工具在 daemon 沙箱内读写；新经验先沉淀 Tier-3 `observations.jsonl`，再提炼 Tier-2 `cases.json`，满足门槛后才晋升 Tier-1。",
  );
  lines.push("");
  for (const axiom of axioms) {
    lines.push("---");
    lines.push("");
    lines.push(`## ${axiom.id} — ${axiom.title}`);
    lines.push("");
    lines.push(`- **领域**：${axiom.domain}`);
    lines.push(`- **触发条件**：${axiom.trigger}`);
    lines.push(`- **反触发边界（antiTrigger）**：${axiom.antiTrigger}`);
    lines.push(`- **真实症状**：${axiom.symptom}`);
    lines.push(`- **根因**：${axiom.rootCause}`);
    lines.push("- **规避动作**：");
    axiom.remediation.forEach((step, index) => {
      lines.push(`  ${index + 1}. ${step}`);
    });
    if (axiom.remediation.length === 0) lines.push("  （暂无）");
    lines.push(
      `- **命中统计**：hitCount=${axiom.hitCount} · verifiedSessions=${axiom.verifiedSessions.length} · source=${axiom.source}`,
    );
    lines.push("");
  }
  lines.push("---");
  lines.push("");
  lines.push("## 维护约定");
  lines.push("");
  lines.push(
    "- Tier-1 公理必须带非空 `antiTrigger` 反触发边界，渲染总长度硬上限 12_000 字符；超限须先合并/精炼/降级旧公理。",
  );
  lines.push(
    "- 自主晋升（`promoteToAxiom`）须引用满足 `verifiedSessions >= 2 && hitCount >= 3` 的 Tier-2 病例，且每会话 15 分钟最多 1 次；人类授权路径须附非空 `directSteerEvidence`。",
  );
  lines.push(
    "- 观察到的原始事件写入 Tier-3 `observations.jsonl`（滚动上限 500 条），优化提案写入 stateDir 的 `proposals/<id>.md`，不得混入本手册。",
  );
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function readJsonFile<T>(filePath: string, label: string): T {
  const raw = readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new MetaMemoryValidationError(
      `corrupt meta-memory file ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizeAxiomRecord(raw: unknown): CoreAxiom {
  const record = asRecord(raw);
  return {
    id: normalizeAxiomId(record.id),
    title: String(record.title ?? "").trim(),
    domain: String(record.domain ?? "general").trim() || "general",
    trigger: String(record.trigger ?? "").trim(),
    antiTrigger: String(record.antiTrigger ?? "").trim(),
    symptom: String(record.symptom ?? "").trim(),
    rootCause: String(record.rootCause ?? "").trim(),
    remediation: normalizeRemediation(record.remediation),
    hitCount: typeof record.hitCount === "number" && Number.isFinite(record.hitCount)
      ? Math.max(0, Math.floor(record.hitCount))
      : 0,
    verifiedSessions: normalizeSessions(record.verifiedSessions),
    updatedAt: typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0,
    source: String(record.source ?? "unknown").trim() || "unknown",
  };
}

function normalizeCaseRecord(raw: unknown): MetaCase {
  const record = asRecord(raw);
  const recordCase: MetaCase = {
    id: normalizeCaseId(record.id),
    domain: String(record.domain ?? "general").trim() || "general",
    signature: String(record.signature ?? "").trim(),
    symptom: String(record.symptom ?? "").trim(),
    antiTrigger: String(record.antiTrigger ?? "").trim(),
    hitCount: typeof record.hitCount === "number" && Number.isFinite(record.hitCount)
      ? Math.max(0, Math.floor(record.hitCount))
      : 0,
    verifiedSessions: normalizeSessions(record.verifiedSessions),
    createdAt: typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
      ? record.createdAt
      : 0,
    updatedAt: typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0,
  };
  if (record.rootCause !== undefined) recordCase.rootCause = String(record.rootCause ?? "");
  if (record.remediation !== undefined) recordCase.remediation = normalizeRemediation(record.remediation);
  return recordCase;
}

function nextNumericId(existing: readonly { id: string }[], prefix: "C" | "E"): string {
  let max = 0;
  for (const item of existing) {
    const match = new RegExp(`^${prefix}(\\d+)$`, "i").exec(item.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}${max + 1}`;
}

export class MetaMemoryStore {
  readonly metaMemoryDir: string;
  private readonly now: () => number;
  private readonly staleLockMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockRetryMs: number;
  private readonly onUiNotice?: UiNoticeSink;
  private readonly ipcUrl?: string;
  private readonly ipcToken?: string;
  private readonly uiNoticeTimeoutMs: number;
  private readonly readCaseIds = new Set<string>();

  constructor(options: MetaMemoryStoreOptions) {
    this.metaMemoryDir = assertSafeRootDir(options.metaMemoryDir, "metaMemoryDir");
    this.now = options.now ?? (() => Date.now());
    this.staleLockMs =
      typeof options.staleLockMs === "number" && Number.isFinite(options.staleLockMs) && options.staleLockMs > 0
        ? Math.floor(options.staleLockMs)
        : DEFAULT_STALE_LOCK_MS;
    this.lockTimeoutMs =
      typeof options.lockTimeoutMs === "number" && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs > 0
        ? Math.floor(options.lockTimeoutMs)
        : DEFAULT_LOCK_TIMEOUT_MS;
    this.lockRetryMs =
      typeof options.lockRetryMs === "number" && Number.isFinite(options.lockRetryMs) && options.lockRetryMs >= 0
        ? Math.floor(options.lockRetryMs)
        : DEFAULT_LOCK_RETRY_MS;
    this.onUiNotice = options.onUiNotice;
    this.ipcUrl = options.ipcUrl;
    this.ipcToken = options.ipcToken;
    this.uiNoticeTimeoutMs =
      typeof options.uiNoticeTimeoutMs === "number" && options.uiNoticeTimeoutMs > 0
        ? Math.floor(options.uiNoticeTimeoutMs)
        : 1_500;
  }

  private filePath(name: string): string {
    return resolveDaemonPath(name, this.metaMemoryDir);
  }

  // -------------------------------------------------------------------------
  // Locking
  // -------------------------------------------------------------------------

  private unlinkLock(lockPath: string): boolean {
    try {
      unlinkSync(lockPath);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  private tryBreakStaleLock(lockPath: string): boolean {
    let raw: string;
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch (error) {
      // Lock vanished between openSync(EEXIST) and read: retry immediately.
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    let info: { pid?: unknown; createdAt?: unknown } | undefined;
    try {
      info = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
    } catch {
      info = undefined;
    }
    const now = Date.now();
    if (info && typeof info.pid === "number" && Number.isFinite(info.pid) && info.pid > 0) {
      if (!isPidAlive(info.pid)) return this.unlinkLock(lockPath);
      if (
        typeof info.createdAt === "number" &&
        Number.isFinite(info.createdAt) &&
        now - info.createdAt > this.staleLockMs
      ) {
        return this.unlinkLock(lockPath);
      }
      return false;
    }
    // Unparseable/empty lock: fall back to file age.
    try {
      const stat = statSync(lockPath);
      if (now - stat.mtimeMs > this.staleLockMs) return this.unlinkLock(lockPath);
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Run `fn` while holding the cross-process `.lock`. Lock acquisition uses `openSync(..., "wx")`
   * with a unique owner token; stale locks (dead PID or age > staleLockMs) are broken and retried
   * with short zero-CPU backoff. Only the owner token may unlink the lock in `finally`.
   */
  private withLock<T>(fn: () => T): T {
    mkdirSync(this.metaMemoryDir, { recursive: true });
    const lockPath = this.filePath(META_MEMORY_FILES.lock);
    const token = `${process.pid}:${Date.now()}:${randomBytes(8).toString("hex")}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      let fd: number | undefined;
      try {
        fd = openSync(lockPath, "wx");
        writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token }));
        closeSync(fd);
        fd = undefined;
        break;
      } catch (error) {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // ignore close failure on a failed lock creation
          }
          try {
            unlinkSync(lockPath);
          } catch {
            // ignore cleanup failure
          }
        }
        const code = (error as NodeJS.ErrnoException).code;
        // Windows: opening with "wx" while another process is deleting/renaming the lock can
        // surface EPERM/EACCES/EBUSY instead of EEXIST. Treat them all as lock contention.
        const contention =
          code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (!contention) throw error;
        if (this.tryBreakStaleLock(lockPath)) continue;
        if (Date.now() >= deadline) {
          throw new MetaMemoryLockError(
            `meta-memory lock timeout after ${this.lockTimeoutMs}ms: ${lockPath}`,
          );
        }
        sleepSync(this.lockRetryMs + Math.floor(Math.random() * 4));
      }
    }
    try {
      return fn();
    } finally {
      try {
        const raw = readFileSync(lockPath, "utf8");
        const parsed = asRecord(JSON.parse(raw));
        if (parsed.token === token) unlinkSync(lockPath);
      } catch {
        // Never unlink a lock owned by another process.
      }
    }
  }

  private async unlinkLockAsync(lockPath: string): Promise<boolean> {
    try {
      await unlink(lockPath);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  private async tryBreakStaleLockAsync(lockPath: string): Promise<boolean> {
    let raw: string;
    try {
      raw = await readFile(lockPath, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    let info: { pid?: unknown; createdAt?: unknown } | undefined;
    try {
      info = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
    } catch {
      info = undefined;
    }
    const now = Date.now();
    if (info && typeof info.pid === "number" && Number.isFinite(info.pid) && info.pid > 0) {
      if (!isPidAlive(info.pid)) return this.unlinkLockAsync(lockPath);
      if (
        typeof info.createdAt === "number" &&
        Number.isFinite(info.createdAt) &&
        now - info.createdAt > this.staleLockMs
      ) {
        return this.unlinkLockAsync(lockPath);
      }
      return false;
    }
    try {
      const infoStat = await stat(lockPath);
      if (now - infoStat.mtimeMs > this.staleLockMs) return this.unlinkLockAsync(lockPath);
      return false;
    } catch {
      return true;
    }
  }

  /**
   * M10.5a: non-blocking async lock variant for async mutations (`promoteToAxiom`, `updateAxiom`,
   * `demoteAxiom`, `removeAxiom`). Uses `await sleepAsync(...)` instead of `Atomics.wait`.
   */
  private async withLockAsync<T>(fn: () => T | Promise<T>): Promise<T> {
    await mkdir(this.metaMemoryDir, { recursive: true });
    const lockPath = this.filePath(META_MEMORY_FILES.lock);
    const token = `${process.pid}:${Date.now()}:${randomBytes(8).toString("hex")}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      let fh: FileHandle | undefined;
      try {
        fh = await open(lockPath, "wx");
        await fh.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), token }), "utf8");
        await fh.close();
        fh = undefined;
        break;
      } catch (error) {
        if (fh !== undefined) {
          try {
            await fh.close();
          } catch {
            // ignore close failure on a failed lock creation
          }
          try {
            await unlink(lockPath);
          } catch {
            // ignore cleanup failure
          }
        }
        const code = (error as NodeJS.ErrnoException).code;
        const contention =
          code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (!contention) throw error;
        if (await this.tryBreakStaleLockAsync(lockPath)) continue;
        if (Date.now() >= deadline) {
          throw new MetaMemoryLockError(
            `meta-memory lock timeout after ${this.lockTimeoutMs}ms: ${lockPath}`,
          );
        }
        await sleepAsync(this.lockRetryMs + Math.floor(Math.random() * 4));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        const raw = await readFile(lockPath, "utf8");
        const parsed = asRecord(JSON.parse(raw));
        if (parsed.token === token) await unlink(lockPath);
      } catch {
        // Never unlink a lock owned by another process.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Tier-1: core-axioms.json + DAEMON-PLAYBOOK.md mirror
  // -------------------------------------------------------------------------

  private readAxiomsFile(): CoreAxiomsFile {
    const file = this.filePath(META_MEMORY_FILES.axioms);
    if (!existsSync(file)) {
      return {
        version: 1,
        updatedAt: 0,
        revision: computeRevision([]),
        axioms: [],
        promotionTimestamps: {},
      };
    }
    const parsed = asRecord(readJsonFile<unknown>(file, META_MEMORY_FILES.axioms));
    const axioms = Array.isArray(parsed.axioms) ? parsed.axioms.map(normalizeAxiomRecord) : [];
    const promotionTimestamps: Record<string, number> = {};
    for (const [key, value] of Object.entries(asRecord(parsed.promotionTimestamps))) {
      if (typeof value === "number" && Number.isFinite(value)) promotionTimestamps[key] = value;
    }
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      revision: computeRevision(axioms),
      axioms,
      promotionTimestamps,
    };
  }

  /** Validate + prepare Tier-1 payload and playbook mirror before atomic write. */
  private prepareAxiomsWrite(file: CoreAxiomsFile): {
    revision: string;
    json: string;
    rendered: string;
  } {
    const rendered = renderPlaybookMarkdown(file.axioms);
    if (rendered.length > MAX_AXIOMS_RENDERED_CHARS) {
      throw new MetaMemoryValidationError(
        `Tier-1 rendered markdown is ${rendered.length} chars, exceeding MAX_AXIOMS_RENDERED_CHARS=${MAX_AXIOMS_RENDERED_CHARS}: merge/refine/demote old axioms before adding more`,
      );
    }
    for (const axiom of file.axioms) {
      if (typeof axiom.antiTrigger !== "string" || axiom.antiTrigger.trim().length === 0) {
        throw new MetaMemoryValidationError(
          `axiom ${axiom.id || "(unknown)"} requires a non-empty trimmed antiTrigger boundary`,
        );
      }
    }
    const revision = computeRevision(file.axioms);
    const payload: CoreAxiomsFile = { ...file, version: 1, revision };
    return { revision, json: `${JSON.stringify(payload, null, 2)}\n`, rendered };
  }

  /** Validate + write Tier-1 file and atomically re-render the playbook mirror. */
  private writeAxiomsFile(file: CoreAxiomsFile): string {
    const { revision, json, rendered } = this.prepareAxiomsWrite(file);
    atomicWriteFileSync(this.filePath(META_MEMORY_FILES.axioms), json);
    atomicWriteFileSync(this.filePath(META_MEMORY_FILES.playbook), rendered);
    return revision;
  }

  /** Non-blocking async variant of `writeAxiomsFile` for async mutations. */
  private async writeAxiomsFileAsync(file: CoreAxiomsFile): Promise<string> {
    const { revision, json, rendered } = this.prepareAxiomsWrite(file);
    await atomicWriteFile(this.filePath(META_MEMORY_FILES.axioms), json);
    await atomicWriteFile(this.filePath(META_MEMORY_FILES.playbook), rendered);
    return revision;
  }

  /** Full Tier-1 axiom list (empty when core-axioms.json does not exist yet). */
  listAxioms(): CoreAxiom[] {
    return this.readAxiomsFile().axioms;
  }

  getAxiom(id: string): CoreAxiom | undefined {
    const normalized = normalizeAxiomId(id);
    if (!normalized) return undefined;
    return this.listAxioms().find((axiom) => axiom.id === normalized);
  }

  /** SHA-256 revision of the Tier-1 items array. */
  getAxiomsRevision(): string {
    return this.readAxiomsFile().revision;
  }

  /** Lightweight `mtimeMs:size` fingerprint for stat-based short-circuit checks. */
  getAxiomsFileFingerprint(): string {
    const file = this.filePath(META_MEMORY_FILES.axioms);
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "missing";
    }
  }

  /** SHA-256 revision of the Tier-2 items array. */
  getCasesRevision(): string {
    return this.readCasesFile().revision;
  }

  /** Current rendered playbook mirror (empty string when absent). */
  getPlaybookMarkdown(): string {
    const file = this.filePath(META_MEMORY_FILES.playbook);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  /** Last autonomous promotion timestamp (epoch ms) for a session, if any. */
  getLastAutonomousPromotionAt(sessionId: string): number | undefined {
    const value = this.readAxiomsFile().promotionTimestamps[sessionId];
    return typeof value === "number" ? value : undefined;
  }

  private buildAxiomSyncNotice(
    action: string,
    axiomId: string,
    revision: string,
    title: string,
  ): UiNotice {
    const verb =
      action === "promoteToAxiom"
        ? "晋升"
        : action === "updateAxiom"
          ? "更新"
          : action === "demoteAxiom"
            ? "降级"
            : "移除";
    const label = title ? `${axiomId}（${title}）` : axiomId;
    return {
      title: "跨会话公理同步",
      message: `Tier-1 公理 ${label} 已${verb}（action=${action}，revision=${revision.slice(0, 12)}）。其他窗口将在下一轮自动同步；如已加载旧公理请以最新为准，可用 /axioms list 查看。`,
      level: "info",
      dedupeKey: `axiom-sync:${revision}`,
      details: { action, axiomId, revision },
    };
  }

  private async dispatchUiNotice(notice: UiNotice): Promise<UiNoticeResult> {
    if (this.onUiNotice) {
      try {
        const result = await this.onUiNotice(notice);
        if (result && typeof result === "object" && typeof result.delivered === "boolean") {
          return result;
        }
        return { delivered: true };
      } catch (error) {
        return {
          delivered: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const url = (this.ipcUrl ?? process.env.PI_DELEGATION_IPC_URL ?? "").trim();
    const token = (this.ipcToken ?? process.env.PI_DELEGATION_IPC_TOKEN ?? "").trim();
    if (!url || !token) return { delivered: false, reason: "ipc_env_unset" };
    try {
      const response = await fetch(`${url.replace(/\/+$/, "")}/ipc/ui-notice`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(notice),
        signal: AbortSignal.timeout(this.uiNoticeTimeoutMs),
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      const record = asRecord(body);
      return {
        delivered: response.ok && record.delivered !== false,
        ...(record.deduplicated === true ? { deduplicated: true } : {}),
        ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
      };
    } catch (error) {
      return {
        delivered: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Promote a Tier-2 case (or human-authorized evidence) into the Tier-1 axiom library.
   *
   * Autonomous path (`!humanAuthorized`): requires `caseId` pointing to an existing Tier-2 case
   * with `verifiedSessions.length >= 2 && hitCount >= 3` plus a per-session 15-minute cooldown.
   * Human-authorized path (`humanAuthorized: true`): requires non-empty `directSteerEvidence`
   * and bypasses both the evidence threshold and the autonomous rate limit.
   */
  async promoteToAxiom(input: PromoteAxiomInput): Promise<AxiomMutationResult> {
    const committed = await this.withLockAsync(async () => {
      const axiomsFile = this.readAxiomsFile();
      const casesFile = this.readCasesFile();
      const now = this.now();
      if (
        typeof input.expectedRevision === "string" &&
        input.expectedRevision.length > 0 &&
        input.expectedRevision !== axiomsFile.revision
      ) {
        throw new MetaMemoryConflictError(input.expectedRevision, axiomsFile.revision);
      }
      const humanAuthorized = input.humanAuthorized === true;
      const directSteerEvidence =
        typeof input.directSteerEvidence === "string" ? input.directSteerEvidence.trim() : "";
      if (humanAuthorized && directSteerEvidence.length === 0) {
        throw new MetaMemoryValidationError(
          "humanAuthorized promotion requires non-empty directSteerEvidence",
        );
      }
      const caseIdRaw = typeof input.caseId === "string" ? normalizeCaseId(input.caseId) : "";
      const sourceCase = caseIdRaw
        ? casesFile.cases.find((item) => item.id === caseIdRaw)
        : undefined;
      if (caseIdRaw && !sourceCase) {
        throw new MetaMemoryValidationError(`Tier-2 case not found: ${caseIdRaw}`);
      }

      let source: string;
      if (humanAuthorized) {
        source = "human_authorized";
      } else {
        if (!sourceCase) {
          throw new MetaMemoryValidationError(
            "autonomous promotion requires caseId pointing to an existing Tier-2 case",
          );
        }
        if (sourceCase.verifiedSessions.length < 2 || sourceCase.hitCount < 3) {
          throw new MetaMemoryValidationError(
            `autonomous promotion gate not met for ${sourceCase.id}: verifiedSessions=${sourceCase.verifiedSessions.length} (need >= 2), hitCount=${sourceCase.hitCount} (need >= 3)`,
          );
        }
        const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
        if (!sessionId) {
          throw new MetaMemoryValidationError(
            "autonomous promotion requires sessionId for the 15-minute per-session rate limit",
          );
        }
        const lastAt = axiomsFile.promotionTimestamps[sessionId];
        if (typeof lastAt === "number" && now - lastAt < AUTONOMOUS_PROMOTION_COOLDOWN_MS) {
          const remaining = Math.ceil((AUTONOMOUS_PROMOTION_COOLDOWN_MS - (now - lastAt)) / 1000);
          throw new MetaMemoryValidationError(
            `autonomous promotion rate limited for session ${sessionId}: max 1 per 15 minutes (${remaining}s remaining)`,
          );
        }
        source = "tier2_case";
      }

      const axiomId = normalizeAxiomId(input.id) || nextNumericId(axiomsFile.axioms, "E");
      if (axiomsFile.axioms.some((axiom) => axiom.id === axiomId)) {
        throw new MetaMemoryValidationError(
          `axiom ${axiomId} already exists; use updateAxiom instead of promoteToAxiom`,
        );
      }
      const title = String(input.title ?? sourceCase?.signature ?? "").trim();
      const trigger = String(input.trigger ?? sourceCase?.signature ?? title).trim();
      const antiTrigger = String(input.antiTrigger ?? sourceCase?.antiTrigger ?? "").trim();
      if (!title) throw new MetaMemoryValidationError("promoted axiom requires a non-empty title");
      if (!trigger) throw new MetaMemoryValidationError("promoted axiom requires a non-empty trigger");
      if (!antiTrigger) {
        throw new MetaMemoryValidationError("promoted axiom requires a non-empty trimmed antiTrigger");
      }
      const axiom: CoreAxiom = {
        id: axiomId,
        title,
        domain: String(input.domain ?? sourceCase?.domain ?? "general").trim() || "general",
        trigger,
        antiTrigger,
        symptom: String(input.symptom ?? sourceCase?.symptom ?? "").trim(),
        rootCause: String(input.rootCause ?? sourceCase?.rootCause ?? "").trim(),
        remediation:
          input.remediation !== undefined
            ? normalizeRemediation(input.remediation)
            : (sourceCase?.remediation ?? []).slice(),
        hitCount: sourceCase?.hitCount ?? 0,
        verifiedSessions: sourceCase ? [...sourceCase.verifiedSessions] : [],
        updatedAt: now,
        source,
      };
      const nextAxioms = [...axiomsFile.axioms, axiom];
      const promotionTimestamps = { ...axiomsFile.promotionTimestamps };
      if (!humanAuthorized && typeof input.sessionId === "string" && input.sessionId.trim()) {
        promotionTimestamps[input.sessionId.trim()] = now;
      }
      const revision = await this.writeAxiomsFileAsync({
        version: 1,
        updatedAt: now,
        revision: axiomsFile.revision,
        axioms: nextAxioms,
        promotionTimestamps,
      });
      return {
        axiom,
        revision,
        notice: this.buildAxiomSyncNotice("promoteToAxiom", axiom.id, revision, axiom.title),
      };
    });
    const notice = await this.dispatchUiNotice(committed.notice);
    return { axiom: committed.axiom, revision: committed.revision, notice };
  }

  /** Update an existing Tier-1 axiom (antiTrigger must stay non-empty; 12k rendered cap holds). */
  async updateAxiom(input: UpdateAxiomInput): Promise<AxiomMutationResult> {
    const committed = await this.withLockAsync(async () => {
      const axiomsFile = this.readAxiomsFile();
      const now = this.now();
      if (
        typeof input.expectedRevision === "string" &&
        input.expectedRevision.length > 0 &&
        input.expectedRevision !== axiomsFile.revision
      ) {
        throw new MetaMemoryConflictError(input.expectedRevision, axiomsFile.revision);
      }
      const id = normalizeAxiomId(input.id);
      const index = axiomsFile.axioms.findIndex((axiom) => axiom.id === id);
      if (index < 0) throw new MetaMemoryValidationError(`axiom not found: ${input.id}`);
      const current = axiomsFile.axioms[index];
      const updated: CoreAxiom = { ...current, id: current.id, updatedAt: now };
      if (input.title !== undefined) updated.title = String(input.title).trim();
      if (input.domain !== undefined) updated.domain = String(input.domain).trim() || current.domain;
      if (input.trigger !== undefined) updated.trigger = String(input.trigger).trim();
      if (input.antiTrigger !== undefined) updated.antiTrigger = String(input.antiTrigger).trim();
      if (input.symptom !== undefined) updated.symptom = String(input.symptom).trim();
      if (input.rootCause !== undefined) updated.rootCause = String(input.rootCause).trim();
      if (input.remediation !== undefined) updated.remediation = normalizeRemediation(input.remediation);
      if (input.hitCount !== undefined && Number.isFinite(input.hitCount)) {
        updated.hitCount = Math.max(0, Math.floor(input.hitCount));
      }
      if (input.verifiedSessions !== undefined) {
        updated.verifiedSessions = normalizeSessions(input.verifiedSessions);
      }
      if (input.source !== undefined) updated.source = String(input.source).trim() || current.source;
      if (updated.antiTrigger.length === 0) {
        throw new MetaMemoryValidationError(
          `axiom ${current.id} requires a non-empty trimmed antiTrigger boundary`,
        );
      }
      const nextAxioms = axiomsFile.axioms.slice();
      nextAxioms[index] = updated;
      const revision = await this.writeAxiomsFileAsync({
        ...axiomsFile,
        updatedAt: now,
        axioms: nextAxioms,
      });
      return {
        axiom: updated,
        revision,
        notice: this.buildAxiomSyncNotice("updateAxiom", updated.id, revision, updated.title),
      };
    });
    const notice = await this.dispatchUiNotice(committed.notice);
    return { axiom: committed.axiom, revision: committed.revision, notice };
  }

  /** Remove a Tier-1 axiom and demote it back into Tier-2 `cases.json`. */
  async demoteAxiom(
    id: string,
    options: AxiomMutationOptions = {},
  ): Promise<AxiomMutationResult> {
    const committed = await this.withLockAsync(async () => {
      const axiomsFile = this.readAxiomsFile();
      const casesFile = this.readCasesFile();
      const now = this.now();
      if (
        typeof options.expectedRevision === "string" &&
        options.expectedRevision.length > 0 &&
        options.expectedRevision !== axiomsFile.revision
      ) {
        throw new MetaMemoryConflictError(options.expectedRevision, axiomsFile.revision);
      }
      const axiomId = normalizeAxiomId(id);
      const axiom = axiomsFile.axioms.find((item) => item.id === axiomId);
      if (!axiom) throw new MetaMemoryValidationError(`axiom not found: ${id}`);
      const nextAxioms = axiomsFile.axioms.filter((item) => item.id !== axiomId);
      const cases = casesFile.cases.slice();
      const existingIndex = cases.findIndex(
        (item) => item.domain === axiom.domain && item.signature === axiom.title,
      );
      const demoted: MetaCase = {
        id:
          existingIndex >= 0
            ? cases[existingIndex].id
            : nextNumericId(cases, "C"),
        domain: axiom.domain,
        signature: axiom.title,
        symptom: axiom.symptom,
        antiTrigger: axiom.antiTrigger,
        ...(axiom.rootCause ? { rootCause: axiom.rootCause } : {}),
        remediation: axiom.remediation.slice(),
        hitCount: axiom.hitCount,
        verifiedSessions: [...axiom.verifiedSessions],
        createdAt: existingIndex >= 0 ? cases[existingIndex].createdAt : now,
        updatedAt: now,
      };
      if (existingIndex >= 0) cases[existingIndex] = demoted;
      else cases.push(demoted);
      // Tier-1 first: validation (antiTrigger + 12k render cap), atomic core-axioms.json write and
      // DAEMON-PLAYBOOK.md mirror render must succeed before the Tier-2 demotion is persisted, so
      // a failed axiom write never leaves a phantom demoted case in cases.json.
      const revision = await this.writeAxiomsFileAsync({
        ...axiomsFile,
        updatedAt: now,
        axioms: nextAxioms,
      });
      await this.writeCasesFileAsync(cases, now);
      return {
        axiom,
        case: demoted,
        revision,
        notice: this.buildAxiomSyncNotice("demoteAxiom", axiom.id, revision, axiom.title),
      };
    });
    const notice = await this.dispatchUiNotice(committed.notice);
    return {
      axiom: committed.axiom,
      case: committed.case,
      revision: committed.revision,
      notice,
    };
  }

  /** Delete a Tier-1 axiom (no Tier-2 demotion). */
  async removeAxiom(
    id: string,
    options: AxiomMutationOptions = {},
  ): Promise<AxiomMutationResult> {
    const committed = await this.withLockAsync(async () => {
      const axiomsFile = this.readAxiomsFile();
      const now = this.now();
      if (
        typeof options.expectedRevision === "string" &&
        options.expectedRevision.length > 0 &&
        options.expectedRevision !== axiomsFile.revision
      ) {
        throw new MetaMemoryConflictError(options.expectedRevision, axiomsFile.revision);
      }
      const axiomId = normalizeAxiomId(id);
      const axiom = axiomsFile.axioms.find((item) => item.id === axiomId);
      if (!axiom) throw new MetaMemoryValidationError(`axiom not found: ${id}`);
      const nextAxioms = axiomsFile.axioms.filter((item) => item.id !== axiomId);
      const revision = await this.writeAxiomsFileAsync({
        ...axiomsFile,
        updatedAt: now,
        axioms: nextAxioms,
      });
      return {
        axiom,
        revision,
        notice: this.buildAxiomSyncNotice("removeAxiom", axiom.id, revision, axiom.title),
      };
    });
    const notice = await this.dispatchUiNotice(committed.notice);
    return {
      axiom: committed.axiom,
      removedId: committed.axiom.id,
      revision: committed.revision,
      notice,
    };
  }

  // -------------------------------------------------------------------------
  // Tier-2: cases.json (prescription-free symptom cards)
  // -------------------------------------------------------------------------

  private readCasesFile(): CasesFile {
    const file = this.filePath(META_MEMORY_FILES.cases);
    if (!existsSync(file)) {
      return { version: 1, updatedAt: 0, revision: computeRevision([]), cases: [] };
    }
    const parsed = asRecord(readJsonFile<unknown>(file, META_MEMORY_FILES.cases));
    const cases = Array.isArray(parsed.cases) ? parsed.cases.map(normalizeCaseRecord) : [];
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      revision: computeRevision(cases),
      cases,
    };
  }

  private writeCasesFile(cases: MetaCase[], now: number): string {
    const revision = computeRevision(cases);
    const payload: CasesFile = { version: 1, updatedAt: now, revision, cases };
    atomicWriteFileSync(
      this.filePath(META_MEMORY_FILES.cases),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    return revision;
  }

  private async writeCasesFileAsync(cases: MetaCase[], now: number): Promise<string> {
    const revision = computeRevision(cases);
    const payload: CasesFile = { version: 1, updatedAt: now, revision, cases };
    await atomicWriteFile(
      this.filePath(META_MEMORY_FILES.cases),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    return revision;
  }

  listCases(): MetaCase[] {
    return this.readCasesFile().cases;
  }

  /**
   * Create or update a Tier-2 case. `antiTrigger` is mandatory (non-empty trimmed string).
   * Deduplicates `sessionId` into `verifiedSessions` and increments `hitCount`.
   */
  upsertCase(input: UpsertCaseInput): MetaCase {
    return this.withLock(() => {
      const casesFile = this.readCasesFile();
      const now = this.now();
      if (
        typeof input.expectedRevision === "string" &&
        input.expectedRevision.length > 0 &&
        input.expectedRevision !== casesFile.revision
      ) {
        throw new MetaMemoryConflictError(input.expectedRevision, casesFile.revision);
      }
      const antiTrigger = String(input.antiTrigger ?? "").trim();
      if (antiTrigger.length === 0) {
        throw new MetaMemoryValidationError(
          "Tier-2 case requires a non-empty trimmed antiTrigger boundary",
        );
      }
      const signature = String(input.signature ?? "").trim();
      if (signature.length === 0) {
        throw new MetaMemoryValidationError("Tier-2 case requires a non-empty signature");
      }
      const symptom = String(input.symptom ?? "").trim();
      if (symptom.length === 0) {
        throw new MetaMemoryValidationError("Tier-2 case requires a non-empty symptom");
      }
      const domainInput = String(input.domain ?? "").trim();
      const requestedId = typeof input.id === "string" && input.id.trim() ? normalizeCaseId(input.id) : "";
      const cases = casesFile.cases.slice();
      let index = -1;
      if (requestedId) index = cases.findIndex((item) => item.id === requestedId);
      if (index < 0) {
        index = cases.findIndex(
          (item) =>
            item.signature === signature && (domainInput ? item.domain === domainInput : true),
        );
      }
      const incomingSessions = normalizeSessions([
        ...(typeof input.sessionId === "string" ? [input.sessionId] : []),
        ...(Array.isArray(input.verifiedSessions) ? input.verifiedSessions : []),
      ]);
      const increment =
        typeof input.hitCount === "number" && Number.isFinite(input.hitCount) && input.hitCount > 0
          ? Math.floor(input.hitCount)
          : 1;
      const remediation =
        input.remediation !== undefined ? normalizeRemediation(input.remediation) : undefined;
      if (index >= 0) {
        const existing = cases[index];
        const mergedSessions = [...existing.verifiedSessions];
        for (const sessionId of incomingSessions) {
          if (!mergedSessions.includes(sessionId)) mergedSessions.push(sessionId);
        }
        const updated: MetaCase = {
          ...existing,
          domain: domainInput || existing.domain,
          signature,
          symptom,
          antiTrigger,
          hitCount: existing.hitCount + increment,
          verifiedSessions: mergedSessions,
          updatedAt: now,
        };
        if (input.rootCause !== undefined) updated.rootCause = String(input.rootCause).trim();
        if (remediation !== undefined) updated.remediation = remediation;
        cases[index] = updated;
        this.writeCasesFile(cases, now);
        return updated;
      }
      const created: MetaCase = {
        id: requestedId || nextNumericId(cases, "C"),
        domain: domainInput || "general",
        signature,
        symptom,
        antiTrigger,
        hitCount: increment,
        verifiedSessions: incomingSessions,
        createdAt: now,
        updatedAt: now,
      };
      if (input.rootCause !== undefined) created.rootCause = String(input.rootCause).trim();
      if (remediation !== undefined) created.remediation = remediation;
      cases.push(created);
      this.writeCasesFile(cases, now);
      return created;
    });
  }

  /**
   * Return the full Tier-2 case record AND mark its normalized id as read in this process,
   * which unlocks citing `[C<n>]` in `advisory_steer` without triggering the out-of-context guard.
   */
  getCase(id: string): MetaCase | undefined {
    const normalized = normalizeCaseId(id);
    if (!normalized) return undefined;
    const found = this.readCasesFile().cases.find((item) => item.id === normalized);
    if (found) this.readCaseIds.add(found.id);
    return found;
  }

  /** Case summaries only (no rootCause/remediation) so callers must `getCase` before acting. */
  searchCases(
    options: { query?: string; domain?: string; limit?: number } = {},
  ): CaseSummary[] {
    const cases = this.readCasesFile().cases;
    const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
    const domain = typeof options.domain === "string" ? options.domain.trim().toLowerCase() : "";
    const matched = cases.filter((item) => {
      if (domain && item.domain.toLowerCase() !== domain) return false;
      if (!query) return true;
      const haystack = `${item.id} ${item.domain} ${item.signature} ${item.symptom} ${item.antiTrigger}`.toLowerCase();
      return haystack.includes(query);
    });
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : DEFAULT_CASES_SEARCH_LIMIT;
    return matched.slice(0, limit).map((item) => ({
      id: item.id,
      domain: item.domain,
      signature: item.signature,
      symptom: item.symptom,
      hitCount: item.hitCount,
      verifiedSessionsCount: item.verifiedSessions.length,
    }));
  }

  /** Normalized ids fetched via `getCase` in the current daemon process. */
  getReadCaseIds(): ReadonlySet<string> {
    return new Set(this.readCaseIds);
  }

  clearReadCaseIds(): void {
    this.readCaseIds.clear();
  }

  // -------------------------------------------------------------------------
  // Tier-3: observations.jsonl (500-entry rolling cap)
  // -------------------------------------------------------------------------

  private readObservationLines(): string[] {
    const file = this.filePath(META_MEMORY_FILES.observations);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
  }

  private appendObservationEntry(entry: ObservationRecord): ObservationRecord {
    return this.withLock(() => {
      const file = this.filePath(META_MEMORY_FILES.observations);
      const lines = this.readObservationLines();
      lines.push(JSON.stringify(entry));
      if (lines.length > MAX_OBSERVATIONS) {
        const trimmed = lines.slice(lines.length - MAX_OBSERVATIONS);
        atomicWriteFileSync(file, `${trimmed.join("\n")}\n`);
      } else {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
      }
      return entry;
    });
  }

  /** Record a structured Tier-3 observation (rolling cap: newest 500 lines are kept). */
  recordObservation(input: ObservationInput): ObservationRecord {
    const at =
      typeof input.at === "number" && Number.isFinite(input.at) ? input.at : this.now();
    const entry: ObservationRecord = { ...input, at };
    return this.appendObservationEntry(entry);
  }

  /** Legacy `appendObservation` shape (`{ type, summary, evidence?, at? }`) kept compatible. */
  appendObservation(input: {
    type: string;
    summary: string;
    at?: number;
    evidence?: string[];
    [key: string]: unknown;
  }): ObservationRecord {
    return this.recordObservation(input as ObservationInput);
  }

  readObservations(limit = 200): ObservationRecord[] {
    const lines = this.readObservationLines();
    const cap =
      typeof limit === "number" && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 200;
    if (cap === 0) return [];
    const out: ObservationRecord[] = [];
    for (const line of lines.slice(-cap)) {
      try {
        out.push(JSON.parse(line) as ObservationRecord);
      } catch {
        // Skip partially written lines rather than failing the whole observation stream.
      }
    }
    return out;
  }

  /**
   * Search Tier-3 observations with optional case-insensitive `grep`, head/tail selection and
   * head+tail character budget truncation (default 16_000 chars).
   */
  searchObservations(options: ObservationSearchOptions = {}): ObservationSearchResult {
    const lines = this.readObservationLines();
    const total = lines.length;
    const grep = typeof options.grep === "string" ? options.grep.trim().toLowerCase() : "";
    const matchedLines = grep
      ? lines.filter((line) => line.toLowerCase().includes(grep))
      : lines;
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : 200;
    const selected =
      options.tail === false ? matchedLines.slice(0, limit) : matchedLines.slice(-limit);
    const fullText = selected.join("\n");
    const maxChars =
      typeof options.maxChars === "number" && Number.isFinite(options.maxChars) && options.maxChars > 0
        ? Math.floor(options.maxChars)
        : DEFAULT_OBSERVATION_SEARCH_MAX_CHARS;
    const text = truncateHeadTail(fullText, maxChars);
    return {
      total,
      matched: matchedLines.length,
      returned: selected.length,
      truncated: text.length < fullText.length,
      text,
    };
  }
}
