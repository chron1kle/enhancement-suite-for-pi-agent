#!/usr/bin/env node

import { createReadStream, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createPruneModifierAcc,
  deleteSubtreeFromSessionFile,
  formatBytes,
  formatDeleteSubtreeReport,
  formatPruneReport,
  previewPruneModesFromSessionFile,
  pruneSessionFile,
  tryConsumePruneModifier,
  validatePruneModifierConflicts,
} from "./prune.ts";
import { compactRangeInSessionFile, formatCompactRangeReport } from "./range-compaction.ts";
import type {
  CompactRangeOptions,
  CompactRangeOutcome,
  CompactRangeReport,
  DeleteSubtreePlan,
  DeleteSubtreeReport,
  GraftRangeResult,
  SubprocessMetrics,
} from "./types.ts";

interface CliParsedCommand {
  subcommand: "prune" | "preview-modes" | "delete-subtree" | "compact-range" | "help";
  sessionFile?: string;
  entryId?: string;
  requestFile?: string;
  anchorEntryId?: string;
  cursorEntryId?: string;
  summaryText?: string;
  label?: string;
  pruneAfter?: boolean;
  allBranches: boolean;
  bakeFolds: boolean;
  dryRun: boolean;
  json: boolean;
  currentLeafId?: string | null;
  overwriteCustomTypes?: string[];
  removeCustomTypes?: string[];
}

export interface SerializedGraftRangeResult extends Omit<GraftRangeResult, "idMap"> {
  idMap: Record<string, string>;
}

export interface SerializedCompactRangeOutcome {
  graftOutcome: SerializedGraftRangeResult;
  report: CompactRangeReport;
}

function serializeCompactRangeOutcome(outcome: CompactRangeOutcome): SerializedCompactRangeOutcome {
  return {
    graftOutcome: {
      ...outcome.graftOutcome,
      idMap: Object.fromEntries(outcome.graftOutcome.idMap),
    },
    report: outcome.report,
  };
}

async function readUtf8StreamBounded(filePath: string, maxBytes = 64 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      stream.destroy();
      throw new Error(`Request file exceeds maximum size of ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

interface SerializedDeleteSubtreePlan extends Omit<DeleteSubtreePlan, "deletedEntryIds"> {
  deletedEntryIds: string[];
}

type SerializedDeleteSubtreeResult =
  | { valid: false; reason: string; plan: SerializedDeleteSubtreePlan }
  | { valid: true; report: DeleteSubtreeReport; plan: SerializedDeleteSubtreePlan };

function serializeDeleteSubtreeResult(
  res:
    | { valid: false; reason: string; plan: DeleteSubtreePlan }
    | { valid: true; report: DeleteSubtreeReport; plan: DeleteSubtreePlan },
): SerializedDeleteSubtreeResult {
  return {
    ...res,
    plan: {
      ...res.plan,
      deletedEntryIds: Array.from(res.plan.deletedEntryIds),
    },
  };
}

export function parsePruneCliArgs(argv: readonly string[]): CliParsedCommand {
  if (argv.length === 0) {
    return {
      subcommand: "help",
      allBranches: false,
      bakeFolds: false,
      dryRun: false,
      json: false,
    };
  }

  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    return {
      subcommand: "help",
      allBranches: false,
      bakeFolds: false,
      dryRun: false,
      json: false,
    };
  }

  if (
    first !== "prune" &&
    first !== "preview-modes" &&
    first !== "delete-subtree" &&
    first !== "compact-range"
  ) {
    throw new Error(`Unknown subcommand "${first}". Run with --help for usage.`);
  }

  const pruneAcc = createPruneModifierAcc();
  let dryRun = false;
  let json = false;
  let currentLeafId: string | null | undefined;
  let overwriteCustomTypes: string[] | undefined;
  let removeCustomTypes: string[] | undefined;
  let requestFile: string | undefined;
  let anchorEntryId: string | undefined;
  let cursorEntryId: string | undefined;
  let summaryText: string | undefined;
  let label: string | undefined;
  let pruneAfter = false;
  let allBranches = false;
  let bakeFolds = false;
  const positional: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return {
        subcommand: "help",
        allBranches: false,
        bakeFolds: false,
        dryRun: false,
        json: false,
      };
    }
    if (first === "prune" && tryConsumePruneModifier(pruneAcc, arg)) {
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--null-leaf") {
      currentLeafId = null;
    } else if (arg === "--leaf-id") {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error("Missing value for --leaf-id");
      }
      currentLeafId = next;
      i++;
    } else if (arg.startsWith("--leaf-id=")) {
      currentLeafId = arg.slice("--leaf-id=".length);
    } else if (arg === "--overwrite-custom-types-json") {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error("Missing value for --overwrite-custom-types-json");
      }
      const parsed: unknown = JSON.parse(next);
      if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
        throw new Error("--overwrite-custom-types-json must be a JSON array of strings");
      }
      overwriteCustomTypes = parsed;
      i++;
    } else if (arg === "--remove-custom-types-json") {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error("Missing value for --remove-custom-types-json");
      }
      const parsed: unknown = JSON.parse(next);
      if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
        throw new Error("--remove-custom-types-json must be a JSON array of strings");
      }
      removeCustomTypes = parsed;
      i++;
    } else if (first === "compact-range" && arg === "--request-file") {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error("Missing value for --request-file");
      }
      requestFile = next;
      i++;
    } else if (first === "compact-range" && arg.startsWith("--request-file=")) {
      requestFile = arg.slice("--request-file=".length);
    } else if (first === "compact-range" && arg === "--anchor-id") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("Missing value for --anchor-id");
      anchorEntryId = next;
      i++;
    } else if (first === "compact-range" && arg === "--cursor-id") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("Missing value for --cursor-id");
      cursorEntryId = next;
      i++;
    } else if (first === "compact-range" && arg === "--summary") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("Missing value for --summary");
      summaryText = next;
      i++;
    } else if (first === "compact-range" && arg === "--label") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("Missing value for --label");
      label = next;
      i++;
    } else if (first === "compact-range" && arg === "--prune") {
      pruneAfter = true;
    } else if (first === "compact-range" && arg === "--all-branches") {
      allBranches = true;
    } else if (first === "compact-range" && arg === "--bake-folds") {
      bakeFolds = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}"`);
    } else {
      positional.push(arg);
    }
  }

  if (first === "prune") {
    const conflictError = validatePruneModifierConflicts(pruneAcc);
    if (conflictError) {
      throw new Error(conflictError);
    }
    const sessionFile = positional[0];
    if (!sessionFile) {
      throw new Error("Missing <sessionFile> for prune command.");
    }
    if (positional.length > 1) {
      throw new Error(
        `Unknown prune argument "${positional[1]}". Expected: [all|branch] [flatten] [preview] (or --all-branches, --bake-folds, --dry-run).`,
      );
    }
    return {
      subcommand: "prune",
      sessionFile,
      allBranches: pruneAcc.allBranches,
      bakeFolds: pruneAcc.bakeFolds,
      dryRun: pruneAcc.dryRun,
      json,
      currentLeafId,
      overwriteCustomTypes,
      removeCustomTypes,
    };
  }

  if (first === "preview-modes") {
    const sessionFile = positional[0];
    if (!sessionFile) {
      throw new Error("Missing <sessionFile> for preview-modes command.");
    }
    return {
      subcommand: "preview-modes",
      sessionFile,
      allBranches: false,
      bakeFolds: false,
      dryRun: true,
      json,
      currentLeafId,
      overwriteCustomTypes,
    };
  }

  if (first === "compact-range") {
    const sessionFile = positional[0];
    if (!sessionFile) {
      throw new Error("Missing <sessionFile> for compact-range command.");
    }
    if (!requestFile && (!anchorEntryId || !cursorEntryId || summaryText === undefined)) {
      throw new Error(
        "Missing --request-file <path> (or --anchor-id, --cursor-id, --summary) for compact-range command.",
      );
    }
    return {
      subcommand: "compact-range",
      sessionFile,
      requestFile,
      anchorEntryId,
      cursorEntryId,
      summaryText,
      label,
      pruneAfter,
      allBranches,
      bakeFolds,
      dryRun,
      json,
      currentLeafId,
      overwriteCustomTypes,
    };
  }

  const sessionFile = positional[0];
  const entryId = positional[1];
  if (!sessionFile || !entryId) {
    throw new Error("Missing <sessionFile> or <entryId> for delete-subtree command.");
  }
  return {
    subcommand: "delete-subtree",
    sessionFile,
    entryId,
    allBranches: false,
    bakeFolds: false,
    dryRun,
    json,
    currentLeafId,
  };
}

function getHelpText(): string {
  return [
    "Usage:",
    "  pi-enhanced-tree-prune prune <sessionFile> [all|branch] [flatten] [preview] [--all-branches] [--bake-folds] [--dry-run] [--leaf-id <id>] [--json]",
    "  pi-enhanced-tree-prune preview-modes <sessionFile> [--leaf-id <id>] [--json]",
    "  pi-enhanced-tree-prune delete-subtree <sessionFile> <entryId> [--dry-run] [--leaf-id <id>] [--json]",
    "  pi-enhanced-tree-prune compact-range <sessionFile> --request-file <jsonPath> [--dry-run] [--json]",
  ].join("\n");
}

function formatMetricsFooter(metrics: SubprocessMetrics): string {
  return `• Metrics: elapsed=${metrics.elapsedMs}ms, peakHeapUsed=${formatBytes(metrics.heapUsedBytes)}, peakRSS=${formatBytes(metrics.rssBytes)}`;
}

async function runWithPeakMetrics<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; metrics: SubprocessMetrics }> {
  const startedAt = performance.now();
  const initialMem = process.memoryUsage();
  let peakHeapUsedBytes = initialMem.heapUsed;
  let peakRssBytes = initialMem.rss;

  const sample = () => {
    const mem = process.memoryUsage();
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
  };

  const timer = setInterval(sample, 25);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    const result = await fn();
    sample();
    return {
      result,
      metrics: {
        elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
        heapUsedBytes: peakHeapUsedBytes,
        rssBytes: peakRssBytes,
      },
    };
  } finally {
    clearInterval(timer);
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const wantsJson = argv.includes("--json");

  try {
    const cmd = parsePruneCliArgs(argv);

    if (cmd.subcommand === "help") {
      if (wantsJson) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, result: { help: getHelpText() }, metrics: { elapsedMs: 0, heapUsedBytes: process.memoryUsage().heapUsed, rssBytes: process.memoryUsage().rss } })}\n`,
        );
      } else {
        process.stdout.write(`${getHelpText()}\n`);
      }
      return 0;
    }

    const sessionFile = cmd.sessionFile!;

    if (cmd.subcommand === "prune") {
      const { result, metrics } = await runWithPeakMetrics(() =>
        pruneSessionFile(sessionFile, {
          allBranches: cmd.allBranches,
          bakeFolds: cmd.bakeFolds,
          dryRun: cmd.dryRun,
          currentLeafId: cmd.currentLeafId,
          overwriteCustomTypes: cmd.overwriteCustomTypes,
          removeCustomTypes: cmd.removeCustomTypes,
        }),
      );
      if (cmd.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, result, metrics })}\n`);
      } else {
        process.stdout.write(`${formatPruneReport(result)}\n${formatMetricsFooter(metrics)}\n`);
      }
      return 0;
    }

    if (cmd.subcommand === "preview-modes") {
      const { result, metrics } = await runWithPeakMetrics(() =>
        previewPruneModesFromSessionFile(sessionFile, {
          currentLeafId: cmd.currentLeafId,
          overwriteCustomTypes: cmd.overwriteCustomTypes,
        }),
      );
      if (cmd.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, result, metrics })}\n`);
      } else {
        const sections = [
          "=== Keep Bookmarks ===",
          formatPruneReport(result.keepBookmarks),
          "=== Active Branch Only ===",
          formatPruneReport(result.allBranches),
          "=== Keep Bookmarks + Bake Folds ===",
          formatPruneReport(result.bakeFolds),
          "=== Active Branch Only + Bake Folds ===",
          formatPruneReport(result.allBranchesAndBakeFolds),
          formatMetricsFooter(metrics),
        ];
        process.stdout.write(`${sections.join("\n")}\n`);
      }
      return 0;
    }

    if (cmd.subcommand === "compact-range") {
      let compactOptions: CompactRangeOptions;
      if (cmd.requestFile) {
        const rawJson = await readUtf8StreamBounded(cmd.requestFile);
        const parsed: unknown = JSON.parse(rawJson);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("compact-range request JSON must be an object.");
        }
        compactOptions = parsed as CompactRangeOptions;
        if (cmd.dryRun) compactOptions.dryRun = true;
        if (cmd.pruneAfter) compactOptions.pruneAfter = true;
        if (cmd.allBranches) compactOptions.allBranches = true;
        if (cmd.bakeFolds) compactOptions.bakeFolds = true;
        if (cmd.currentLeafId !== undefined) compactOptions.currentLeafId = cmd.currentLeafId;
        if (cmd.overwriteCustomTypes !== undefined) {
          compactOptions.overwriteCustomTypes = cmd.overwriteCustomTypes;
        }
      } else {
        compactOptions = {
          anchorEntryId: cmd.anchorEntryId!,
          cursorEntryId: cmd.cursorEntryId!,
          summary: {
            summary: cmd.summaryText!,
            readFiles: [],
            modifiedFiles: [],
          },
          label: cmd.label,
          pruneAfter: cmd.pruneAfter,
          allBranches: cmd.allBranches,
          bakeFolds: cmd.bakeFolds,
          dryRun: cmd.dryRun,
          currentLeafId: cmd.currentLeafId,
          overwriteCustomTypes: cmd.overwriteCustomTypes,
        };
      }

      const { result, metrics } = await runWithPeakMetrics(() =>
        compactRangeInSessionFile(sessionFile, compactOptions),
      );
      if (cmd.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, result: serializeCompactRangeOutcome(result), metrics })}\n`,
        );
      } else {
        process.stdout.write(`${formatCompactRangeReport(result.report)}\n${formatMetricsFooter(metrics)}\n`);
      }
      return 0;
    }

    const entryId = cmd.entryId!;
    const { result, metrics } = await runWithPeakMetrics(() =>
      deleteSubtreeFromSessionFile(sessionFile, entryId, {
        currentLeafId: cmd.currentLeafId,
        dryRun: cmd.dryRun,
      }),
    );

    if (cmd.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, result: serializeDeleteSubtreeResult(result), metrics })}\n`,
      );
    } else if (!result.valid) {
      process.stderr.write(`Cannot delete subtree: ${result.reason}\n${formatMetricsFooter(metrics)}\n`);
      return 1;
    } else {
      process.stdout.write(`${formatDeleteSubtreeReport(result.report)}\n${formatMetricsFooter(metrics)}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return 1;
  }
}

let isEntryPoint = false;
if (typeof process.argv[1] === "string" && process.argv[1].length > 0) {
  try {
    isEntryPoint = import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
  } catch {
    isEntryPoint = import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isEntryPoint) {
  const exitCode = await main();
  process.exitCode = exitCode;
}
