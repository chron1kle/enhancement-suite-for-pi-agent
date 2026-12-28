import type { ArchiveTaskInput } from "./types.ts";
import { TASK_ARCHIVE_LABEL_PREFIX } from "./types.ts";
import type { ArchivableTaskCandidate, TaskArchiveMetadataLike } from "./tree-analysis.ts";

/**
 * M10.6: read-only cross-package branch-memory SPI symbol.
 * Consumed weakly via globalThis; this package never imports branch-memory.
 */
export const BRANCH_MEMORY_SPI_SYMBOL = Symbol.for("pi.branchMemory.spi.v1");

export interface BranchMemoryRangeLookupInput {
  startEntryId: string;
  endEntryId: string;
  entryIds?: string[];
}

export interface BranchMemoryRangeLookupResult {
  interactionIds: string[];
  startInteractionId?: string;
  endInteractionId?: string;
}

/** True when a persisted fold range label marks a structured task archive card. */
export function isTaskArchiveLabel(label: string | undefined): boolean {
  return typeof label === "string" && label.startsWith(TASK_ARCHIVE_LABEL_PREFIX);
}

/** Build the canonical archive fold-range label for a taskId. */
export function formatTaskArchiveLabel(taskId: string): string {
  return `${TASK_ARCHIVE_LABEL_PREFIX}${taskId}`;
}

/**
 * Weakly read the read-only branch-memory SPI to reverse-lookup the offline interaction
 * range for a session entry range. Returns undefined (never throws) when the SPI is absent.
 */
export function readBranchMemoryInteractionRange(
  input: BranchMemoryRangeLookupInput,
): BranchMemoryRangeLookupResult | undefined {
  const registry = (globalThis as Record<symbol, unknown>)[BRANCH_MEMORY_SPI_SYMBOL];
  if (!registry || typeof registry !== "object") return undefined;
  const fn = (registry as { resolveInteractionRange?: unknown }).resolveInteractionRange;
  if (typeof fn !== "function") return undefined;
  try {
    const raw = (fn as (input: unknown) => unknown).call(registry, input);
    if (!raw || typeof raw !== "object") return undefined;
    const rec = raw as Record<string, unknown>;
    const interactionIds = Array.isArray(rec.interactionIds)
      ? rec.interactionIds.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];
    if (interactionIds.length === 0) return undefined;
    const startInteractionId =
      typeof rec.startInteractionId === "string" && rec.startInteractionId.length > 0
        ? rec.startInteractionId
        : interactionIds[0]!;
    const endInteractionId =
      typeof rec.endInteractionId === "string" && rec.endInteractionId.length > 0
        ? rec.endInteractionId
        : interactionIds[interactionIds.length - 1]!;
    return { interactionIds, startInteractionId, endInteractionId };
  } catch {
    return undefined;
  }
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function formatCompactTokenCount(tokens: number): string {
  const clamped = Math.max(0, Math.round(tokens));
  if (clamped < 1_000) return `${clamped}`;
  if (clamped < 10_000) {
    const k = Math.round(clamped / 100) / 10;
    return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `${Math.round(clamped / 1_000)}k`;
}

function normalizeItemList(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const cleaned = singleLine(item);
    if (cleaned.length > 0) out.push(cleaned);
  }
  return out;
}

/**
 * Assemble the fixed-schema 《Structured Task Archive Card》 (~200-350 tok per task):
 * welded hard indexes (session range, offline branch-memory interaction range, bridge
 * subworker roster) plus the model-authored semantic summary.
 */
export function buildTaskArchiveCard(options: {
  task: ArchivableTaskCandidate;
  input: ArchiveTaskInput;
  entryCount: number;
  branchMemory?: BranchMemoryRangeLookupResult;
  metadata?: TaskArchiveMetadataLike;
}): string {
  const { task, input, entryCount, branchMemory, metadata } = options;
  const lines: string[] = [];
  lines.push("[Structured Task Archive Card]");

  const status =
    (typeof input.status === "string" && input.status.trim()) ||
    (typeof metadata?.status === "string" && metadata.status.trim()) ||
    "archived";
  lines.push(`taskId: ${task.taskId} | status: ${singleLine(status)}`);

  if (task.kind === "subwave" && task.memberTaskIds && task.memberTaskIds.length > 1) {
    lines.push(`memberTaskIds: ${task.memberTaskIds.join(", ")}`);
  }

  lines.push(
    `sessionRange: ${task.startEntryId}..${task.endEntryId} (${entryCount} entries, ~${formatCompactTokenCount(task.estimatedTokens)} tok)`,
  );

  if (branchMemory) {
    const startId = branchMemory.startInteractionId ?? branchMemory.interactionIds[0];
    const endId =
      branchMemory.endInteractionId ?? branchMemory.interactionIds[branchMemory.interactionIds.length - 1];
    lines.push(
      `branchMemory: ${startId}..${endId} (${branchMemory.interactionIds.length} interactions)`,
    );
  }

  if (typeof metadata?.goal === "string" && metadata.goal.trim()) {
    lines.push(`goal: ${singleLine(metadata.goal)}`);
  }

  let subworkers = Array.isArray(metadata?.subworkers) ? metadata!.subworkers : [];
  if (task.kind === "subwave" && (task as any).members) {
    const members = (task as any).members;
    const allSubworkers: any[] = [];
    for (const member of members) {
      if (Array.isArray(member.subworkers)) {
        allSubworkers.push(...member.subworkers);
      }
    }
    if (allSubworkers.length > 0) {
      subworkers = allSubworkers;
    }
  }

  if (subworkers.length > 0) {
    lines.push("subworkers:");
    for (const sw of subworkers) {
      const parts: string[] = [];
      parts.push(typeof sw.worker === "string" && sw.worker ? sw.worker : "unknown");
      if (typeof sw.taskId === "string" && sw.taskId) parts.push(`taskId=${sw.taskId}`);
      parts.push(`status=${typeof sw.status === "string" && sw.status ? sw.status : "unknown"}`);
      if (typeof sw.sessionFile === "string" && sw.sessionFile) {
        parts.push(`session=${singleLine(sw.sessionFile)}`);
      }
      if (typeof sw.artifactPath === "string" && sw.artifactPath) {
        parts.push(`artifact=${singleLine(sw.artifactPath)}`);
      }
      lines.push(`- ${parts.join(" | ")}`);
    }
  }

  const artifacts = normalizeItemList(input.artifacts);
  lines.push(artifacts.length > 0 ? "artifacts:" : "artifacts: (none)");
  for (const artifact of artifacts) lines.push(`- ${artifact}`);

  const keyDecisions = normalizeItemList(input.keyDecisions);
  if (keyDecisions.length > 0) {
    lines.push("keyDecisions:");
    for (const decision of keyDecisions) lines.push(`- ${decision}`);
  }

  const residualRisks = normalizeItemList(input.residualRisks);
  if (residualRisks.length > 0) {
    lines.push("residualRisks:");
    for (const risk of residualRisks) lines.push(`- ${risk}`);
  }

  return lines.join("\n");
}
