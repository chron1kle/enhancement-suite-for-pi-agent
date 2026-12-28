import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PruneModePreviews } from "./prune.ts";
import type {
  CompactRangeOptions,
  CompactRangeOutcome,
  CompactRangeReport,
  DeleteSubtreePlan,
  DeleteSubtreeReport,
  GraftRangeResult,
  PruneOptions,
  PruneReport,
  SubprocessMetrics,
} from "./types.ts";

export const PRUNE_CLI_PATH = (() => {
  const compiled = fileURLToPath(new URL("./prune-cli.js", import.meta.url));
  if (existsSync(compiled)) return compiled;
  return fileURLToPath(new URL("./prune-cli.ts", import.meta.url));
})();

interface SerializedDeleteSubtreePlan extends Omit<DeleteSubtreePlan, "deletedEntryIds"> {
  deletedEntryIds: string[];
}

type SerializedDeleteSubtreeResult =
  | { valid: false; reason: string; plan: SerializedDeleteSubtreePlan }
  | { valid: true; report: DeleteSubtreeReport; plan: SerializedDeleteSubtreePlan };

export type DeleteSubtreeSubprocessResult =
  | { valid: false; reason: string; plan: DeleteSubtreePlan }
  | { valid: true; report: DeleteSubtreeReport; plan: DeleteSubtreePlan };

interface CliJsonSuccess<T> {
  ok: true;
  result: T;
  metrics: SubprocessMetrics;
}

interface CliJsonFailure {
  ok: false;
  error: string;
}

type CliJsonEnvelope<T> = CliJsonSuccess<T> | CliJsonFailure;

export interface SubprocessOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SubprocessOutcome<T> {
  result: T;
  metrics: SubprocessMetrics;
}

export function supportsNativeTypeScript(nodeVersion: string = process.versions.node): boolean {
  const clean = nodeVersion.replace(/^v/i, "");
  const parts = clean.split(".");
  const major = Number.parseInt(parts[0] ?? "0", 10);
  const minor = Number.parseInt(parts[1] ?? "0", 10);
  if (Number.isNaN(major) || Number.isNaN(minor)) return false;
  if (major >= 24) return true;
  if (major === 23) return minor >= 6;
  if (major === 22) return minor >= 18;
  return false;
}

function isTsLoaderValue(val: string): boolean {
  const lower = val.toLowerCase();
  return lower.includes("tsx") || lower.includes("ts-node") || lower.includes("jiti");
}

/**
 * Filter host `process.execArgv` down to safe TypeScript loaders only (used solely on older
 * Node versions without default type stripping). Strips `--inspect*`, `--max-old-space-size*`,
 * `-e`/`--eval`, `--test*`, etc. so child processes never inherit conflicting flags.
 */
export function sanitizeLoaderExecArgv(execArgv: readonly string[] = process.execArgv): string[] {
  const safe: string[] = [];
  const skipWithValueFlags = new Set([
    "-e",
    "--eval",
    "-p",
    "--print",
    "--inspect-port",
    "--debug-port",
    "--max-old-space-size",
    "--max-semi-space-size",
    "--title",
    "--test-name-pattern",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-shard",
  ]);
  const loaderPairFlags = new Set([
    "--import",
    "--loader",
    "--experimental-loader",
    "-r",
    "--require",
  ]);

  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;

    if (skipWithValueFlags.has(arg)) {
      i++;
      continue;
    }

    if (
      arg.startsWith("--inspect") ||
      arg.startsWith("--debug") ||
      arg.startsWith("--max-old-space-size=") ||
      arg.startsWith("--max-semi-space-size=") ||
      arg.startsWith("--eval=") ||
      arg.startsWith("--print=") ||
      arg.startsWith("--test") ||
      arg.startsWith("--watch") ||
      arg === "-c" ||
      arg === "--check"
    ) {
      continue;
    }

    if (arg === "--experimental-strip-types") {
      safe.push(arg);
      continue;
    }

    if (loaderPairFlags.has(arg)) {
      const next = execArgv[i + 1];
      if (next !== undefined) {
        if (isTsLoaderValue(next)) {
          safe.push(arg, next);
        }
        i++;
      }
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (loaderPairFlags.has(flag) && isTsLoaderValue(val)) {
        safe.push(arg);
      }
    }
  }

  return safe;
}

function resolveDefaultTsxImportUrl(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const tsxEntry = req.resolve("tsx");
    return pathToFileURL(tsxEntry).href;
  } catch {
    return undefined;
  }
}

export function buildSubprocessSpawnArgs(
  cliArgs: readonly string[],
  options?: {
    cliPath?: string;
    nodeVersion?: string;
    execArgv?: readonly string[];
  },
): string[] {
  const cliPath = options?.cliPath ?? PRUNE_CLI_PATH;
  const nodeVersion = options?.nodeVersion ?? process.versions.node;

  if (supportsNativeTypeScript(nodeVersion)) {
    return [cliPath, ...cliArgs];
  }

  const sanitized = sanitizeLoaderExecArgv(options?.execArgv ?? process.execArgv);
  if (sanitized.length > 0) {
    return [...sanitized, cliPath, ...cliArgs];
  }

  const clean = nodeVersion.replace(/^v/i, "");
  const [majStr, minStr] = clean.split(".");
  const major = Number.parseInt(majStr ?? "0", 10);
  const minor = Number.parseInt(minStr ?? "0", 10);
  if ((major === 22 && minor >= 6) || major === 23) {
    return ["--experimental-strip-types", cliPath, ...cliArgs];
  }

  const tsxUrl = resolveDefaultTsxImportUrl();
  if (tsxUrl) {
    return ["--import", tsxUrl, cliPath, ...cliArgs];
  }

  return [cliPath, ...cliArgs];
}

function hydrateDeleteSubtreeResult(
  raw: SerializedDeleteSubtreeResult,
): DeleteSubtreeSubprocessResult {
  return {
    ...raw,
    plan: {
      ...raw.plan,
      deletedEntryIds: new Set(raw.plan.deletedEntryIds),
    },
  };
}

function parseLastJsonLine<T>(stdout: string): CliJsonEnvelope<T> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!;
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "ok" in parsed &&
        typeof (parsed as { ok?: unknown }).ok === "boolean"
      ) {
        return parsed as CliJsonEnvelope<T>;
      }
    } catch {
      // keep searching upwards
    }
  }
  return null;
}

async function execPruneCliJson<T>(
  cliArgs: readonly string[],
  options?: SubprocessOptions,
): Promise<SubprocessOutcome<T>> {
  const spawnArgs = buildSubprocessSpawnArgs([...cliArgs, "--json"]);

  return new Promise<SubprocessOutcome<T>>((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error("Prune subprocess aborted before start."));
      return;
    }

    const child = spawn(process.execPath, spawnArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (options?.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore kill error
      }
      fail(new Error("Prune subprocess aborted."));
    };

    if (options?.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options?.timeoutMs && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore kill error
        }
        fail(new Error(`Prune subprocess timed out after ${options.timeoutMs}ms.`));
      }, options.timeoutMs);
      if (typeof timeoutHandle.unref === "function") {
        timeoutHandle.unref();
      }
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.once("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();

      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      const envelope = parseLastJsonLine<T>(stdoutText);

      if (envelope) {
        if (envelope.ok) {
          resolve({ result: envelope.result, metrics: envelope.metrics });
        } else {
          reject(new Error(envelope.error || "Prune subprocess failed."));
        }
        return;
      }

      const detail = stderrText || stdoutText.trim() || `exit code ${code ?? "null"} (signal ${signal ?? "none"})`;
      reject(new Error(`Prune subprocess exited unexpectedly (${code ?? signal}): ${detail}`));
    });
  });
}

function appendLeafAndCustomArgs(
  args: string[],
  options?: {
    currentLeafId?: string | null;
    overwriteCustomTypes?: readonly string[];
    removeCustomTypes?: readonly string[];
  },
): void {
  if (options?.currentLeafId === null) {
    args.push("--null-leaf");
  } else if (typeof options?.currentLeafId === "string") {
    args.push("--leaf-id", options.currentLeafId);
  }
  if (options?.overwriteCustomTypes !== undefined) {
    args.push("--overwrite-custom-types-json", JSON.stringify(options.overwriteCustomTypes));
  }
  if (options?.removeCustomTypes !== undefined) {
    args.push("--remove-custom-types-json", JSON.stringify(options.removeCustomTypes));
  }
}

export async function runPruneInSubprocessWithMetrics(
  sessionFile: string,
  options?: PruneOptions & { dryRun?: boolean } & SubprocessOptions,
): Promise<SubprocessOutcome<PruneReport>> {
  const args = ["prune", sessionFile];
  if (options?.allBranches) args.push("--all-branches");
  if (options?.bakeFolds) args.push("--bake-folds");
  if (options?.dryRun) args.push("--dry-run");
  appendLeafAndCustomArgs(args, options);
  return execPruneCliJson<PruneReport>(args, options);
}

export async function runPruneInSubprocess(
  sessionFile: string,
  options?: PruneOptions & { dryRun?: boolean } & SubprocessOptions,
): Promise<PruneReport> {
  const { result } = await runPruneInSubprocessWithMetrics(sessionFile, options);
  return result;
}

export async function runPreviewPruneModesInSubprocessWithMetrics(
  sessionFile: string,
  options?: {
    currentLeafId?: string | null;
    overwriteCustomTypes?: readonly string[];
  } & SubprocessOptions,
): Promise<SubprocessOutcome<PruneModePreviews>> {
  const args = ["preview-modes", sessionFile];
  appendLeafAndCustomArgs(args, options);
  return execPruneCliJson<PruneModePreviews>(args, options);
}

export async function runPreviewPruneModesInSubprocess(
  sessionFile: string,
  options?: {
    currentLeafId?: string | null;
    overwriteCustomTypes?: readonly string[];
  } & SubprocessOptions,
): Promise<PruneModePreviews> {
  const { result } = await runPreviewPruneModesInSubprocessWithMetrics(sessionFile, options);
  return result;
}

export async function runDeleteSubtreeInSubprocessWithMetrics(
  sessionFile: string,
  requestedEntryId: string,
  options?: { currentLeafId?: string | null; dryRun?: boolean } & SubprocessOptions,
): Promise<SubprocessOutcome<DeleteSubtreeSubprocessResult>> {
  const args = ["delete-subtree", sessionFile, requestedEntryId];
  if (options?.dryRun) args.push("--dry-run");
  appendLeafAndCustomArgs(args, options);
  const outcome = await execPruneCliJson<SerializedDeleteSubtreeResult>(args, options);
  return {
    result: hydrateDeleteSubtreeResult(outcome.result),
    metrics: outcome.metrics,
  };
}

interface SerializedGraftRangeResult extends Omit<GraftRangeResult, "idMap"> {
  idMap: Record<string, string>;
}

interface SerializedCompactRangeOutcome {
  graftOutcome: SerializedGraftRangeResult;
  report: CompactRangeReport;
}

function hydrateCompactRangeOutcome(raw: SerializedCompactRangeOutcome): CompactRangeOutcome {
  return {
    graftOutcome: {
      ...raw.graftOutcome,
      idMap: new Map(Object.entries(raw.graftOutcome.idMap)),
    },
    report: raw.report,
  };
}

async function writeTextViaStream(filePath: string, content: string): Promise<void> {
  const stream = createWriteStream(filePath, { encoding: "utf8", flags: "w" });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let didFinish = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    stream.on("error", fail);
    stream.once("finish", () => {
      didFinish = true;
    });
    stream.once("close", () => {
      if (settled) return;
      settled = true;
      if (didFinish) {
        resolve();
      } else {
        reject(new Error("Request temp file stream closed prematurely before finishing."));
      }
    });
    if (!stream.write(content, "utf8")) {
      stream.once("drain", () => stream.end());
    } else {
      stream.end();
    }
  });
}

export async function runCompactRangeInSubprocessWithMetrics(
  sessionFile: string,
  options: CompactRangeOptions & SubprocessOptions,
): Promise<SubprocessOutcome<CompactRangeOutcome>> {
  const requestFile = join(
    tmpdir(),
    `pi-enhanced-tree-compact-req-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.json`,
  );
  const { signal, timeoutMs, ...payload } = options;

  try {
    await writeTextViaStream(requestFile, JSON.stringify(payload));
    const args = ["compact-range", sessionFile, "--request-file", requestFile];
    const outcome = await execPruneCliJson<SerializedCompactRangeOutcome>(args, {
      signal,
      timeoutMs,
    });
    return {
      result: hydrateCompactRangeOutcome(outcome.result),
      metrics: outcome.metrics,
    };
  } finally {
    try {
      await unlink(requestFile);
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export async function runCompactRangeInSubprocess(
  sessionFile: string,
  options: CompactRangeOptions & SubprocessOptions,
): Promise<CompactRangeOutcome> {
  const { result } = await runCompactRangeInSubprocessWithMetrics(sessionFile, options);
  return result;
}

export async function runDeleteSubtreeInSubprocess(
  sessionFile: string,
  requestedEntryId: string,
  options?: { currentLeafId?: string | null; dryRun?: boolean } & SubprocessOptions,
): Promise<DeleteSubtreeSubprocessResult> {
  const { result } = await runDeleteSubtreeInSubprocessWithMetrics(
    sessionFile,
    requestedEntryId,
    options,
  );
  return result;
}
