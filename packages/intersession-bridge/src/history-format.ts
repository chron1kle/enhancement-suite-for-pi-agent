import type { WorkerHistoryEntry, WorkerHistoryResult } from "./types.ts";

const RETAIN_THRESHOLD_CHARS = 600;

/** Line-start anchored top-level task dispatch headers (user role only). */
const TOP_LEVEL_TASK_HEADER_RE = /^\[Task\s+#(T-[A-Za-z0-9-]+)\]/m;
const TOP_LEVEL_TASK_PROMPT_RE = /^\[TASK-PROMPT\]/m;

/**
 * True only for records that actually folded/replaced nodes or archived tasks.
 * Pure phase switches (`Replacements: 0 interval(s)`) and ordinary prose mentions
 * of `[Self-Compaction Brief]` / `[[retain:` never inflate the Folds counter.
 */
function isActualFoldRecord(text: string): boolean {
  if (text.includes("[Compacted Context Block:")) return true;
  if (/Replacements:\s*[1-9]\d*\s+interval\(s\)/i.test(text)) return true;
  if (/Replacements:\s*0\s+interval\(s\)/i.test(text)) return false;
  if (text.includes("[Self-Compaction Brief]")) {
    return /(?:folded|replaced|archived|entries\s+folded|nodes?\s+replaced)/i.test(text);
  }
  return false;
}

/** Collapse arbitrary text into a single safe, tag-free note line. */
function singleLine(text: string, maxChars = 180): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxChars);
}

/** Render every physical line of an entry's text with an explicit `L<n>:` prefix. */
export function formatHistoryEntryLines(text: string, startAt = 1): { lines: string[]; endLine: number } {
  const physical = text.replace(/\r\n/g, "\n").split("\n");
  const lines = physical.map((line, index) => `L${startAt + index}: ${line}`);
  return { lines, endLine: startAt + physical.length - 1 };
}

function entryTags(entry: WorkerHistoryEntry): string {
  return [
    entry.role,
    entry.isError ? "error" : undefined,
    entry.toolName ? `tool=${entry.toolName}` : undefined,
    entry.stopReason ? `stop=${entry.stopReason}` : undefined,
  ]
    .filter(Boolean)
    .join(",");
}

function conciseNote(worker: string, entries: WorkerHistoryEntry[], meta: Partial<WorkerHistoryResult>): string {
  const roles = [...new Set(entries.map((entry) => entry.role))].slice(0, 4).join("/");
  const tools = [...new Set(entries.flatMap((entry) => [entry.toolName, ...(entry.toolCalls ?? []).map((call) => call.name)]).filter((name): name is string => typeof name === "string"))].slice(0, 4).join("/");
  const errors = entries.filter((entry) => entry.isError).length;
  const first = entries[0]?.index;
  const last = entries[entries.length - 1]?.index;
  const span = first !== undefined && last !== undefined && first !== last ? `idx=${first}-${last}` : `idx=${first ?? "?"}`;
  return singleLine(
    [
      `worker=${worker}`,
      span,
      roles ? `roles=${roles}` : "",
      tools ? `tools=${tools}` : "",
      errors > 0 ? `errors=${errors}` : "",
      meta.truncated ? "truncated" : "",
      meta.hasMore ? "hasMore" : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
}

export interface WorkerHistoryFormatInput {
  worker: string;
  entries: WorkerHistoryEntry[];
  meta?: Partial<WorkerHistoryResult>;
  entryId?: string;
  queryScope?: string;
  raw?: boolean;
  limit?: number;
  skeleton?: boolean;
}

export interface WorkerHistoryFormatResult {
  text: string;
  /** Full text including a Tier A retain hint when the output exceeds 600 chars. */
  output: string;
  /** Suggested [[retain: ...]] directive the model must copy into its assistant reply to take effect. */
  footer?: string;
  lineCount: number;
}

export interface WorkerHistorySkeletonInput {
  worker: string;
  entries: WorkerHistoryEntry[];
  meta?: Partial<WorkerHistoryResult>;
}

/**
 * Format an ultra-light structured history skeleton with a hard <=1600 char limit
 * and zero raw body text: ctx composition percentages, task segments, folds, and
 * top-5 heavy unfolded tools.
 */
export function formatWorkerHistorySkeleton(input: WorkerHistorySkeletonInput): WorkerHistoryFormatResult {
  const { worker, entries } = input;
  const totalEntries = entries.length;
  let totalChars = 0;
  const roleChars: Record<string, number> = {
    user: 0,
    assistant: 0,
    toolResult: 0,
    bashExecution: 0,
    other: 0,
  };

  interface TaskSegment {
    taskId: string;
    startIdx: number;
    endIdx: number;
    chars: number;
    count: number;
  }
  const taskSegments: TaskSegment[] = [];
  let currentTask: TaskSegment | undefined;

  let foldCount = 0;
  interface HeavyTool {
    index: number;
    toolName: string;
    chars: number;
    durationMs?: number;
    isError?: boolean;
  }
  const heavyTools: HeavyTool[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const chars = entry.text.length;
    totalChars += chars;
    if (entry.role in roleChars) {
      roleChars[entry.role] += chars;
    } else {
      roleChars.other += chars;
    }

    const taskMatch =
      entry.role === "user"
        ? (TOP_LEVEL_TASK_HEADER_RE.exec(entry.text) ??
          (TOP_LEVEL_TASK_PROMPT_RE.test(entry.text) ? ["[TASK-PROMPT]", "TASK-PROMPT"] : null))
        : null;
    if (taskMatch) {
      const taskId = taskMatch[1]!;
      if (!currentTask || currentTask.taskId !== taskId) {
        if (currentTask) taskSegments.push(currentTask);
        currentTask = {
          taskId,
          startIdx: entry.index,
          endIdx: entry.index,
          chars,
          count: 1,
        };
      } else {
        currentTask.endIdx = entry.index;
        currentTask.chars += chars;
        currentTask.count += 1;
      }
    } else if (currentTask) {
      currentTask.endIdx = entry.index;
      currentTask.chars += chars;
      currentTask.count += 1;
    }

    if (isActualFoldRecord(entry.text)) {
      foldCount += 1;
    }

    const isTool =
      entry.role === "toolResult" ||
      entry.role === "bashExecution" ||
      (entry.toolCalls !== undefined && entry.toolCalls.length > 0) ||
      Boolean(entry.toolName);
    const isFolded = isActualFoldRecord(entry.text);
    if (isTool && !isFolded) {
      const rawToolName =
        entry.toolName ??
        entry.toolCalls?.[0]?.name ??
        (entry.role === "bashExecution" ? "bash" : "tool");
      const toolName = rawToolName.replace(/[^A-Za-z0-9_:-]/g, "").slice(0, 40) || "tool";
      const prevTs = i > 0 ? entries[i - 1]?.timestamp : undefined;
      const durationMs =
        typeof entry.timestamp === "number" &&
        typeof prevTs === "number" &&
        entry.timestamp >= prevTs &&
        entry.timestamp - prevTs <= 3_600_000
          ? entry.timestamp - prevTs
          : undefined;
      heavyTools.push({
        index: entry.index,
        toolName,
        chars,
        ...(durationMs !== undefined ? { durationMs } : {}),
        isError: entry.isError,
      });
    }
  }
  if (currentTask) taskSegments.push(currentTask);

  heavyTools.sort((a, b) => b.chars - a.chars);
  const topHeavy = heavyTools.slice(0, 5);

  const pct = (part: number, total: number): string =>
    total > 0 ? `${((part / total) * 100).toFixed(1)}%` : "0.0%";

  const compositionLines = [
    `user=${pct(roleChars.user, totalChars)} (${roleChars.user}c)`,
    `assistant=${pct(roleChars.assistant, totalChars)} (${roleChars.assistant}c)`,
    `toolResult=${pct(roleChars.toolResult, totalChars)} (${roleChars.toolResult}c)`,
    `bash=${pct(roleChars.bashExecution, totalChars)} (${roleChars.bashExecution}c)`,
    ...(roleChars.other > 0 ? [`other=${pct(roleChars.other, totalChars)} (${roleChars.other}c)`] : []),
  ];

  const taskLines = taskSegments.length
    ? taskSegments.map(
        (t) => `• [Task #${t.taskId}] idx=${t.startIdx}..${t.endIdx} (~${Math.round(t.chars / 1000)}k chars, ${t.count} entries)`,
      )
    : ["• (no task segments detected)"];

  const toolLines = topHeavy.length
    ? topHeavy.map(
        (t, i) =>
          `${i + 1}. ${t.toolName} size=${t.chars}c (~${Math.round(t.chars / 1000)}k)${t.durationMs !== undefined ? ` dur=${t.durationMs}ms` : ""} [idx=${t.index}${t.isError ? " ERROR" : ""}]`,
      )
    : ["• (no unfolded heavy tools)"];

  const lines = [
    `=== Context Skeleton: ${worker} ===`,
    `Entries: ${totalEntries} total | Volume: ~${Math.round(totalChars / 1000)}k chars | Folds: ${foldCount}`,
    `Composition: ${compositionLines.join(" | ")}`,
    `Tasks (${taskSegments.length}):`,
    ...taskLines,
    `Top-${topHeavy.length} Unfolded Heavy Tools:`,
    ...toolLines,
  ];

  let text = lines.join("\n");
  if (text.length > 1600) {
    text = text.slice(0, 1560) + "\n... [skeleton truncated at <=1600c]";
  }

  return {
    text,
    output: text,
    lineCount: lines.length,
  };
}

/**
 * Format the human-readable `worker_history` text output. Full-text lookups (entryId
 * or raw=true with limit<=3) keep every physical line of the entry text (no whitespace
 * collapsing, no 280-char slice) and prefix each line with `L<n>:`; the data layer
 * still caps each entry at 60k chars. Other queries keep the compact one-line summary.
 * Outputs longer than 600 chars include a hint explaining that the suggested retain
 * directive only takes effect when copied into an assistant text reply.
 */
export function formatWorkerHistoryText(input: WorkerHistoryFormatInput): WorkerHistoryFormatResult {
  if (input.skeleton === true) {
    return formatWorkerHistorySkeleton(input);
  }
  const { worker, entries, meta = {} } = input;
  const trimmedEntryId = typeof input.entryId === "string" ? input.entryId.trim() : "";
  const fullText =
    trimmedEntryId.length > 0 ||
    (input.raw === true &&
      typeof input.limit === "number" &&
      Number.isFinite(input.limit) &&
      input.limit >= 1 &&
      input.limit <= 3);
  const bodyLines: string[] = [];
  let lineCount = 0;

  for (const entry of entries) {
    const trimmedId = typeof entry.id === "string" ? entry.id.trim() : "";
    const idSuffix = trimmedId.length > 0 ? `|id=${trimmedId}` : "";
    const heading = `[${entry.index}${idSuffix}] ${entry.timestamp ?? "unknown"} (${entryTags(entry)})`;
    if (fullText) {
      const rendered = formatHistoryEntryLines(entry.text, lineCount + 1);
      bodyLines.push(heading, ...rendered.lines);
      lineCount = rendered.endLine;
    } else {
      bodyLines.push(`${heading} ${singleLine(entry.text, 280)}`);
      lineCount += 1;
    }
  }

  const extraInfo = [
    meta.truncated ? "[truncated]" : undefined,
    meta.hasMore ? "[hasMore]" : undefined,
    meta.omittedEntryCount ? `[omitted=${meta.omittedEntryCount}]` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const header = `${worker} (${entries.length}/${meta.matchedCount ?? entries.length} matched, total ${meta.totalCount ?? entries.length}${extraInfo ? ` ${extraInfo}` : ""}):`;
  const text = bodyLines.length > 0 ? `${header}\n${bodyLines.join("\n")}` : `${worker}: no history entries matched.`;

  let footer: string | undefined;
  let output = text;
  if (text.length > RETAIN_THRESHOLD_CHARS && entries.length > 0) {
    const scope = fullText && trimmedEntryId
      ? `entryId=${trimmedEntryId}`
      : input.queryScope
        ? singleLine(input.queryScope, 120)
        : `${worker}:${entries.length}`;
    footer = `[[retain: worker_history | items=${singleLine(scope, 120)} | lines=L1-L${Math.max(1, lineCount)} | note=${conciseNote(worker, entries, meta)}]]`;
    output = `${text}\nHint: Tier A ephemeral output (over 600 chars) is not auto-retained; to keep it across turns, copy this directive into your assistant reply: ${footer}`;
  }

  return { text, output, footer, lineCount };
}
