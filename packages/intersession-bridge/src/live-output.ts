import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { getActivePauseClock, isGloballyPaused } from "./stw-pause.ts";
import type { WorkerLiveSnapshot, WorkerStatus } from "./types.ts";

const DEFAULT_BUFFER_LIMIT = 80;
/** Default silence advisory threshold (4 minutes) for waiting_llm with no active tool. */
export const DEFAULT_SILENCE_WARNING_MS = 240_000;

/**
 * Default advisory_steer header. A profile policy may override it via `advisoryHeader`;
 * this constant is the neutral kernel fallback used for rendering/classification and
 * message composition (the kernel never hardcodes any specific profile name).
 */
export const ADVISORY_STEER_HEADER = "[Advisory Steer]";

/**
 * Recognize an advisory_steer header line. Matches (a) the neutral default header,
 * (b) a policy-supplied custom `advisoryHeader` prefix, and (c) the generic
 * `[Steer from ...]` / `[Advisory ...]` structures, while still excluding the
 * Task Steer / External Direct-Steer / Direct-Steer Memo headers.
 */
export function isAdvisorySteerHeaderLine(line: string, advisoryHeader?: string): boolean {
  const trimmed = line.trimStart();
  const headers = [advisoryHeader, ADVISORY_STEER_HEADER]
    .map((header) => header?.trim())
    .filter((header): header is string => Boolean(header));
  for (const header of headers) {
    if (trimmed.startsWith(header)) return true;
  }
  const match = trimmed.match(/^\[([^\]]+)\]/);
  if (!match) return false;
  const tag = match[1]!.trim();
  if (/^Task\s+Steer\b/i.test(tag)) return false;
  if (tag === "External Direct-Steer" || tag === "Direct-Steer Memo") return false;
  if (/^steer$/i.test(tag)) return false;
  if (/^Steer\s+from\b/i.test(tag)) return true;
  if (/^Advisory\b/i.test(tag)) return true;
  return false;
}

/**
 * Strip `<interaction_summary>` observation tags from a text fragment.
 * Handles fully closed blocks and a trailing, still-streaming (unclosed) prefix so that
 * neither line-level display nor cross-chunk buffers leak the tag noise.
 */
const INTERACTION_SUMMARY_CLOSED_RE =
  /<interaction_summary(?![A-Za-z0-9_-])(?:\s+[^>]*)?>[\s\S]*?<\/interaction_summary>/g;
const INTERACTION_SUMMARY_OPEN_RE =
  /<interaction_summary(?![A-Za-z0-9_-])(?:\s+[^>]*)?[\s\S]*$/;

export function stripInteractionSummaryTags(text: string): string {
  if (!text || !text.includes("<interaction_summary")) return text;
  return text
    .replace(INTERACTION_SUMMARY_CLOSED_RE, "")
    .replace(INTERACTION_SUMMARY_OPEN_RE, "");
}

const INTERACTION_SUMMARY_OPEN = "<interaction_summary";
const INTERACTION_SUMMARY_CLOSE = "</interaction_summary>";
const TAG_NAME_CHAR_RE = /[A-Za-z0-9_-]/;

interface InteractionSummaryStreamFilter {
  /** Between an opening and closing tag: all body text must be dropped. */
  inSummary: boolean;
  /** Suffix that might be the start of a split open/close tag; never displayed. */
  tail: string;
}

function isTagNameChar(ch: string | undefined): boolean {
  return ch !== undefined && TAG_NAME_CHAR_RE.test(ch);
}

/** Longest prefix of `needle` that `text` begins with. */
function tagPrefixLength(text: string, needle: string): number {
  const limit = Math.min(text.length, needle.length);
  for (let i = 0; i < limit; i += 1) {
    if (text[i] !== needle[i]) return i;
  }
  return limit;
}

/**
 * Stateful streaming filter for `<interaction_summary>` blocks. Runs on each raw delta BEFORE
 * newline splitting, so blocks spanning chunks or lines never leak into committed lines. A tag
 * split across adjacent deltas is buffered in `state.tail` and is never shown in `getSnapshot`.
 */
function filterInteractionSummaryChunk(
  state: InteractionSummaryStreamFilter,
  chunk: string,
): string {
  if (!chunk) return "";
  const buffer = state.tail + chunk;
  state.tail = "";
  const visible: string[] = [];
  let i = 0;
  while (i < buffer.length) {
    const marker = state.inSummary ? INTERACTION_SUMMARY_CLOSE : INTERACTION_SUMMARY_OPEN;
    const atTag = buffer.startsWith(marker, i) && !isTagNameChar(buffer[i + marker.length]);
    if (atTag) {
      if (state.inSummary) {
        // CLOSE already ends with '>': the marker itself is the complete closing tag.
        state.inSummary = false;
        i += marker.length;
        continue;
      }
      const gt = buffer.indexOf(">", i + marker.length);
      if (gt < 0) {
        state.tail = buffer.slice(i);
        break;
      }
      state.inSummary = true;
      i = gt + 1;
      continue;
    }
    // Hold a partial tag prefix at the buffer tail so a dangling "<interaction_su"
    // is suppressed until the following delta confirms or refutes it.
    const prefix = tagPrefixLength(buffer.slice(i), marker);
    if (prefix > 0 && i + prefix === buffer.length) {
      state.tail = buffer.slice(i);
      break;
    }
    if (!state.inSummary) visible.push(buffer[i]!);
    i += 1;
  }
  return visible.join("");
}

interface MutableWorkerStream {
  worker: string;
  taskId?: string;
  activity: string;
  runStartedAt?: number;
  lastDeltaAt?: number;
  /** Pure-memory Δ anchor refreshed on status transitions, tool steps, and streaming deltas. */
  lastActivityAt?: number;
  /** Start of the current in-memory active work segment (never persisted directly). */
  workSegmentStartedAt?: number;
  /** Timestamp of the last valid assistant reply end (mirrors WorkerBinding). */
  lastLlmReplyAt?: number;
  updatedAt: number;
  committedLines: string[];
  /** Cross-chunk <interaction_summary> filter state; hidden tags never reach the UI. */
  summaryFilter: InteractionSummaryStreamFilter;
  streamingTextBuffer: string;
  streamingThinkingLine: string;
  streamingBashBuffer: string;
  /** Unfinished stderr line carried across incremental getStderr() samples. */
  streamingStderrBuffer: string;
  activeToolId?: string;
  activeToolHeader?: string;
  activeToolLines: string[];
  seenStderrLength: number;
  /** True once a text_delta was observed for the current assistant message. */
  assistantStreamedForMessage?: boolean;
}

/**
 * Optional, pure-mechanism observation hooks. The kernel performs no work for a
 * hook that is absent, and every hook is invoked best-effort.
 */
export interface WorkerLiveTrackerHooks {
  onAssistantLine?: (worker: string, line: string, taskId?: string) => void;
  onStderrLine?: (worker: string, line: string, taskId?: string) => void;
  /** Optional zero-allocation gate for assistant-line splitting. */
  shouldEmitAssistantLines?: (worker: string) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeTerminalLine(raw: string): string {
  const withoutAnsi = stripTerminalSequences(raw);
  const cleaned = replaceControlCharacters(withoutAnsi).trimEnd();
  return stripInteractionSummaryTags(cleaned);
}

export function splitSanitizedLines(raw: string): string[] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  // Strip ANSI and whole (or dangling) observation blocks BEFORE splitting on newlines:
  // otherwise a multi-line <interaction_summary> body leaks as plain committed lines.
  // replaceControlCharacters maps newlines to spaces, so it must stay in sanitizeTerminalLine
  // and run on each already-split line.
  const stripped = stripInteractionSummaryTags(stripTerminalSequences(normalized));
  const out: string[] = [];
  for (const part of stripped.split("\n")) {
    const cleaned = sanitizeTerminalLine(part);
    if (cleaned.trim().length > 0) {
      out.push(cleaned);
    }
  }
  return out;
}

export function summarizeToolCall(toolName: string, args: unknown): string {
  const record = isRecord(args) ? args : {};
  switch (toolName) {
    case "bash":
    case "powershell":
    case "run_command":
    case "execute_command":
    case "shell": {
      const cmd = sanitizeTerminalLine(
        String(record.command ?? record.CommandLine ?? record.cmd ?? "..."),
      );
      return `$ ${cmd}`;
    }
    case "read":
    case "read_file":
    case "view_file": {
      const p = sanitizeTerminalLine(
        String(
          record.path ??
            record.file_path ??
            record.filePath ??
            record.AbsolutePath ??
            record.absolute_path ??
            record.TargetFile ??
            "...",
        ),
      );
      const rawOffset = record.offset ?? record.StartLine ?? record.start_line;
      const offset = typeof rawOffset === "number" ? `:${rawOffset}` : "";
      const label = toolName === "read" ? "read" : toolName;
      return `${label} ${p}${offset}`;
    }
    case "write":
    case "write_file":
    case "write_to_file": {
      const p = sanitizeTerminalLine(
        String(
          record.path ??
            record.file_path ??
            record.filePath ??
            record.TargetFile ??
            record.target_file ??
            "...",
        ),
      );
      const label = toolName === "write" ? "write" : toolName;
      return `${label} ${p}`;
    }
    case "edit":
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const p = sanitizeTerminalLine(
        String(
          record.path ??
            record.file_path ??
            record.filePath ??
            record.TargetFile ??
            record.target_file ??
            "...",
        ),
      );
      const label = toolName === "edit" ? "edit" : toolName;
      return `${label} ${p}`;
    }
    case "grep":
    case "grep_search": {
      const pattern = sanitizeTerminalLine(
        String(record.pattern ?? record.Query ?? record.query ?? ""),
      );
      const p = sanitizeTerminalLine(
        String(record.path ?? record.SearchPath ?? record.search_path ?? "."),
      );
      const label = toolName === "grep" ? "grep" : toolName;
      return `${label} /${pattern}/ in ${p}`;
    }
    case "find":
    case "find_by_name":
    case "glob": {
      const pattern = sanitizeTerminalLine(String(record.pattern ?? record.Pattern ?? "*"));
      const p = sanitizeTerminalLine(
        String(record.path ?? record.SearchDirectory ?? record.search_directory ?? "."),
      );
      const label = toolName === "find" ? "find" : toolName;
      return `${label} ${pattern} in ${p}`;
    }
    case "ls":
    case "list_dir": {
      const p = sanitizeTerminalLine(
        String(record.path ?? record.DirectoryPath ?? record.directory_path ?? "."),
      );
      const label = toolName === "ls" ? "ls" : toolName;
      return `${label} ${p}`;
    }
    default: {
      const raw = sanitizeTerminalLine(JSON.stringify(record));
      const preview = raw.length > 60 ? `${raw.slice(0, 57)}...` : raw;
      return `${toolName} ${preview}`;
    }
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return "";
      return part.text;
    })
    .filter(Boolean)
    .join("\n");
}

function extractToolResultText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (!isRecord(payload)) return "";
  const fromContent = extractContentText(payload.content);
  if (fromContent) return fromContent;
  if (typeof payload.output === "string") return payload.output;
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.error === "string") return payload.error;
  if (isRecord(payload.error) && typeof payload.error.message === "string") {
    return payload.error.message;
  }
  if (typeof payload.message === "string") return payload.message;
  return "";
}

/**
 * Extract terminal error / stop-reason line from an assistant message,
 * mirroring Pi's AssistantMessageComponent TUI rendering.
 */
export function extractAssistantTerminalError(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "assistant") return undefined;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  const rawErr =
    typeof message.errorMessage === "string" && message.errorMessage.trim()
      ? sanitizeTerminalLine(message.errorMessage.trim())
      : undefined;

  if (stopReason === "error") {
    return `Error: ${rawErr ?? "Unknown error"}`;
  }
  if (stopReason === "aborted") {
    return rawErr && rawErr !== "Request was aborted" ? rawErr : "Operation aborted";
  }
  if (stopReason === "length") {
    return "Response was truncated before completion.";
  }
  return undefined;
}

/**
 * Render any Pi AgentMessage into the visible lines a human would see in Pi's TUI chat viewport.
 */
export function renderAgentMessageToTuiLines(
  message: unknown,
  maxContentLines = 6,
): string[] {
  if (!isRecord(message) || typeof message.role !== "string") return [];

  switch (message.role) {
    case "user": {
      const lines = splitSanitizedLines(extractContentText(message.content));
      if (lines.length === 0) return [];
      const first = lines[0]!;
      if (first.startsWith("[Delegation Handshake]")) return [];
      if (
        (first === "[External Direct-Steer]" ||
          first === "[Direct-Steer Memo]" ||
          isAdvisorySteerHeaderLine(first)) &&
        lines[1]
      ) {
        return [`> ${first} ${lines[1]}`];
      }
      return [`> ${first}`];
    }

    case "assistant": {
      const out: string[] = [];
      let hasTextOrTool = false;
      let latestThinking = "";

      if (typeof message.content === "string") {
        const textLines = splitSanitizedLines(message.content).slice(-maxContentLines);
        if (textLines.length > 0) hasTextOrTool = true;
        out.push(...textLines);
      } else if (Array.isArray(message.content)) {
        const textParts: string[] = [];
        for (const block of message.content) {
          if (!isRecord(block)) continue;
          if (block.type === "thinking" && typeof block.thinking === "string") {
            const tLines = splitSanitizedLines(block.thinking);
            if (tLines.length > 0) latestThinking = tLines[tLines.length - 1]!;
          } else if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          } else if (block.type === "toolCall" && typeof block.name === "string") {
            if (textParts.length > 0) {
              const flushed = splitSanitizedLines(textParts.join("\n")).slice(-maxContentLines);
              if (flushed.length > 0) hasTextOrTool = true;
              out.push(...flushed);
              textParts.length = 0;
            }
            hasTextOrTool = true;
            out.push(`→ ${summarizeToolCall(block.name, block.arguments)}`);
          }
        }
        if (textParts.length > 0) {
          const flushed = splitSanitizedLines(textParts.join("\n")).slice(-maxContentLines);
          if (flushed.length > 0) hasTextOrTool = true;
          out.push(...flushed);
        }
      }

      if (!hasTextOrTool && latestThinking) {
        out.push(`💭 ${latestThinking.slice(-160)}`);
      }

      const termErr = extractAssistantTerminalError(message);
      if (termErr) {
        out.push(`✗ ${termErr}`);
      }
      return out;
    }

    case "toolResult": {
      const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
      const tail = splitSanitizedLines(extractContentText(message.content)).slice(-4);
      if (message.isError === true) {
        return [
          `✗ ${toolName} failed${tail[0] ? `: ${tail[0]}` : ""}`,
          ...tail.slice(1),
        ];
      }
      return tail;
    }

    case "bashExecution": {
      const out: string[] = [];
      if (typeof message.command === "string" && message.command.trim()) {
        out.push(`$ ${sanitizeTerminalLine(message.command)}`);
      }
      if (typeof message.output === "string") {
        out.push(...splitSanitizedLines(message.output).slice(-4));
      }
      if (message.cancelled === true) {
        out.push("✗ Command cancelled");
      } else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
        out.push(`✗ Command exited with code ${message.exitCode}`);
      }
      return out;
    }

    case "custom": {
      if (message.display === false) return [];
      const tag = typeof message.customType === "string" ? `[${message.customType}] ` : "";
      const lines = splitSanitizedLines(extractContentText(message.content)).slice(-4);
      if (lines.length === 0) return [];
      return [`${tag}${lines[0]}`, ...lines.slice(1)];
    }

    case "compactionSummary": {
      const tokens =
        typeof message.tokensBefore === "number" ? ` (${message.tokensBefore} tokens)` : "";
      const summaryLines =
        typeof message.summary === "string"
          ? splitSanitizedLines(message.summary).slice(-3)
          : [];
      return [`✂ Context compacted${tokens}`, ...summaryLines];
    }

    case "branchSummary": {
      const summaryLines =
        typeof message.summary === "string"
          ? splitSanitizedLines(message.summary).slice(-3)
          : [];
      return ["⎇ Branch summary", ...summaryLines];
    }

    default:
      return [];
  }
}

function findSuffixPrefixOverlap(existing: string[], incoming: string[]): number {
  const maxOverlap = Math.min(existing.length, incoming.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      if (existing[existing.length - k + i] !== incoming[i]) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return 0;
}

export class WorkerLiveTracker {
  private readonly streams = new Map<string, MutableWorkerStream>();

  constructor(
    private readonly maxLines = DEFAULT_BUFFER_LIMIT,
    private readonly hooks: WorkerLiveTrackerHooks = {},
  ) {}

  private shouldEmitAssistantLines(stream: MutableWorkerStream): boolean {
    const gate = this.hooks.shouldEmitAssistantLines;
    if (typeof gate !== "function") return true;
    try {
      return Boolean(gate(stream.worker));
    } catch {
      // Observer failures must never disturb the stream reader.
      return false;
    }
  }

  private emitAssistantLine(stream: MutableWorkerStream, line: string, taskId?: string): void {
    if (!this.shouldEmitAssistantLines(stream)) return;
    const hook = this.hooks.onAssistantLine;
    if (typeof hook !== "function") return;
    try {
      void Promise.resolve(hook(stream.worker, line, taskId ?? stream.taskId)).catch(() => {});
    } catch {
      // Best-effort observation hook; never disturb the stream reader.
    }
  }

  private emitStderrLine(worker: string, line: string, taskId?: string): void {
    const hook = this.hooks.onStderrLine;
    if (typeof hook !== "function") return;
    try {
      void Promise.resolve(hook(worker, line, taskId)).catch(() => {});
    } catch {
      // Best-effort observation hook; never disturb the stream reader.
    }
  }

  private ensure(worker: string): MutableWorkerStream {
    let stream = this.streams.get(worker);
    if (!stream) {
      stream = {
        worker,
        activity: "idle",
        updatedAt: Date.now(),
        committedLines: [],
        summaryFilter: { inSummary: false, tail: "" },
        streamingTextBuffer: "",
        streamingThinkingLine: "",
        streamingBashBuffer: "",
        streamingStderrBuffer: "",
        activeToolLines: [],
        seenStderrLength: 0,
      };
      this.streams.set(worker, stream);
    }
    return stream;
  }

  private pushLines(stream: MutableWorkerStream, lines: string[]): boolean {
    const cleanedIncoming: string[] = [];
    for (const line of lines) {
      const cleaned = sanitizeTerminalLine(line);
      if (!cleaned.trim()) continue;
      if (cleanedIncoming[cleanedIncoming.length - 1] === cleaned) continue;
      cleanedIncoming.push(cleaned);
    }
    if (cleanedIncoming.length === 0) return false;

    const overlap = findSuffixPrefixOverlap(stream.committedLines, cleanedIncoming);
    const toAppend = cleanedIncoming.slice(overlap);
    if (toAppend.length === 0) return false;

    for (const line of toAppend) {
      if (stream.committedLines[stream.committedLines.length - 1] === line) continue;
      stream.committedLines.push(line);
    }
    if (stream.committedLines.length > this.maxLines) {
      stream.committedLines.splice(0, stream.committedLines.length - this.maxLines);
    }
    return true;
  }

  private flushStreamingText(stream: MutableWorkerStream, taskId?: string): void {
    if (stream.streamingTextBuffer) {
      const textLines = splitSanitizedLines(stream.streamingTextBuffer);
      this.pushLines(stream, textLines);
      stream.streamingTextBuffer = "";
      for (const line of textLines) {
        this.emitAssistantLine(stream, line, taskId ?? stream.taskId);
      }
    }
    if (stream.streamingBashBuffer) {
      this.pushLines(stream, splitSanitizedLines(stream.streamingBashBuffer));
      stream.streamingBashBuffer = "";
    }
  }

  /** Emit a trailing, unterminated stderr line at settle time. */
  private flushStderrBuffer(stream: MutableWorkerStream, taskId?: string): boolean {
    if (!stream.streamingStderrBuffer) return false;
    const pending = stream.streamingStderrBuffer;
    stream.streamingStderrBuffer = "";
    const cleanLines = splitSanitizedLines(pending);
    for (const line of cleanLines) {
      this.emitStderrLine(stream.worker, line, taskId ?? stream.taskId);
    }
    const lines = cleanLines.map((line) => `[stderr] ${line}`);
    return lines.length > 0 && this.pushLines(stream, lines);
  }

  onWorkerBound(worker: string): void {
    const stream = this.ensure(worker);
    stream.activity = "ready";
    stream.runStartedAt = undefined;
    stream.lastDeltaAt = undefined;
    stream.lastActivityAt = undefined;
    stream.summaryFilter = { inSummary: false, tail: "" };
    stream.streamingStderrBuffer = "";
    // A fresh bind starts a new work segment; the resume path re-seeds lastLlmReplyAt.
    stream.workSegmentStartedAt = undefined;
    stream.updatedAt = Date.now();
  }

  /** Resume a W work segment after unfreeze without resetting the Δ anchor. */
  resumeWorkSegment(worker: string, now = Date.now()): void {
    const stream = this.ensure(worker);
    if (stream.workSegmentStartedAt === undefined) stream.workSegmentStartedAt = now;
  }

  /** Open an in-memory active work segment if one is not already open. No disk write. */
  onWorkStateEntered(worker: string, now = Date.now()): void {
    const stream = this.ensure(worker);
    if (stream.workSegmentStartedAt === undefined) stream.workSegmentStartedAt = now;
    // Status transitions anchor Δ orthogonally to W without any structured write.
    stream.lastActivityAt = now;
  }

  /** Refresh the pure-memory Δ anchor on a tool step or non-empty streaming delta. */
  noteActivity(worker: string, now = Date.now()): void {
    const stream = this.ensure(worker);
    stream.lastActivityAt = now;
    stream.lastDeltaAt = now;
  }

  /** Refresh the pure-memory Δ anchor on a real status transition without opening a work segment. */
  noteStatusChanged(worker: string, now = Date.now()): void {
    const stream = this.ensure(worker);
    stream.lastActivityAt = now;
  }

  /**
   * Close the active work segment and return the elapsed milliseconds, or `undefined`
   * when no segment was open. The caller is responsible for persisting the delta.
   */
  settleWorkSegment(worker: string, now = Date.now()): number | undefined {
    const stream = this.streams.get(worker);
    if (!stream || stream.workSegmentStartedAt === undefined) return undefined;
    const elapsed = Math.max(0, Math.floor(now - stream.workSegmentStartedAt));
    stream.workSegmentStartedAt = undefined;
    return elapsed;
  }

  /** Shift all W/Δ anchors forward by a completed pause duration. */
  shiftTimers(deltaMs: number, now = Date.now()): void {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return;
    for (const stream of this.streams.values()) {
      if (stream.runStartedAt !== undefined) stream.runStartedAt += deltaMs;
      if (stream.lastDeltaAt !== undefined) stream.lastDeltaAt += deltaMs;
      if (stream.lastActivityAt !== undefined) stream.lastActivityAt += deltaMs;
      if (stream.lastLlmReplyAt !== undefined) stream.lastLlmReplyAt += deltaMs;
      if (stream.workSegmentStartedAt !== undefined) stream.workSegmentStartedAt += deltaMs;
      stream.updatedAt = now;
    }
  }

  getWorkSegmentStartedAt(worker: string): number | undefined {
    return this.streams.get(worker)?.workSegmentStartedAt;
  }

  /** Seed the last-LLM-reply timestamp (e.g. restoring from a persisted binding). */
  noteLlmReply(worker: string, timestamp = Date.now()): void {
    const stream = this.ensure(worker);
    stream.lastLlmReplyAt = timestamp;
    stream.updatedAt = timestamp;
  }

  getLastLlmReplyAt(worker: string): number | undefined {
    return this.streams.get(worker)?.lastLlmReplyAt;
  }

  onTaskDispatched(worker: string, taskId: string, goal: string): void {
    const stream = this.ensure(worker);
    stream.taskId = taskId;
    stream.runStartedAt = Date.now();
    stream.lastDeltaAt = undefined;
    stream.lastActivityAt = stream.runStartedAt;
    stream.updatedAt = stream.runStartedAt;
    stream.activity = `running #${taskId}`;
    stream.streamingTextBuffer = "";
    stream.streamingThinkingLine = "";
    stream.streamingBashBuffer = "";
    stream.activeToolLines = [];
    this.pushLines(stream, [`▶ [${taskId}] ${goal}`]);
  }

  appendNotice(
    worker: string,
    line: string,
    options?: { activity?: string; taskId?: string; clearRunTimer?: boolean },
  ): void {
    const stream = this.ensure(worker);
    if (options?.taskId) stream.taskId = options.taskId;
    this.pushLines(stream, [line]);
    if (options?.activity) {
      stream.activity = sanitizeTerminalLine(options.activity);
    }
    if (options?.clearRunTimer) {
      stream.runStartedAt = undefined;
    }
    stream.updatedAt = Date.now();
  }

  setActivity(worker: string, activity: string, taskId?: string, clearRunTimer = false): void {
    const stream = this.ensure(worker);
    if (taskId) stream.taskId = taskId;
    stream.activity = sanitizeTerminalLine(activity);
    if (clearRunTimer) stream.runStartedAt = undefined;
    stream.updatedAt = Date.now();
  }

  ingestStderr(worker: string, fullStderr: string, taskId?: string): boolean {
    if (!fullStderr) return false;
    const stream = this.ensure(worker);
    if (taskId) stream.taskId = taskId;
    if (fullStderr.length <= stream.seenStderrLength) return false;
    const delta = fullStderr.slice(stream.seenStderrLength);
    stream.seenStderrLength = fullStderr.length;
    stream.streamingStderrBuffer += delta.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const newlineIdx = stream.streamingStderrBuffer.lastIndexOf("\n");
    if (newlineIdx < 0) return false;
    const completePart = stream.streamingStderrBuffer.slice(0, newlineIdx);
    stream.streamingStderrBuffer = stream.streamingStderrBuffer.slice(newlineIdx + 1);
    const cleanLines = splitSanitizedLines(completePart);
    for (const line of cleanLines) this.emitStderrLine(worker, line, taskId ?? stream.taskId);
    const lines = cleanLines.map((line) => `[stderr] ${line}`);
    if (lines.length === 0) return false;
    const added = this.pushLines(stream, lines);
    if (added) stream.updatedAt = Date.now();
    return added;
  }

  seedFromAssistantText(worker: string, text: string, taskId?: string): void {
    const stream = this.ensure(worker);
    if (taskId) stream.taskId = taskId;
    if (text.trim()) {
      const lines = splitSanitizedLines(text).slice(-8);
      if (this.pushLines(stream, lines)) {
        stream.updatedAt = Date.now();
      }
    }
  }

  /**
   * Synchronize the TUI mirror against the worker's authoritative session messages (`getMessages()`),
   * guaranteeing that any visible output—assistant replies, tool results, HTTP/provider errors,
   * aborted notices, bash executions, or compaction summaries—is reflected at the tail.
   */
  syncFromMessages(worker: string, messages: unknown[], taskId?: string): boolean {
    if (!Array.isArray(messages) || messages.length === 0) return false;
    const stream = this.ensure(worker);
    if (taskId) stream.taskId = taskId;

    const visibleMessages = messages.filter(
      (msg) =>
        isRecord(msg) &&
        msg.role !== "system" &&
        !(msg.role === "custom" && msg.display === false),
    );
    if (visibleMessages.length === 0) return false;

    let changed = false;
    if (stream.committedLines.length === 0) {
      const historyLines = visibleMessages
        .slice(-10)
        .flatMap((msg) => renderAgentMessageToTuiLines(msg, 6));
      changed = this.pushLines(stream, historyLines);
    } else {
      const tailMessages = visibleMessages.slice(-2);
      const tailLines = tailMessages.flatMap((msg) => renderAgentMessageToTuiLines(msg, 6));
      changed = this.pushLines(stream, tailLines);
    }

    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      const msg = visibleMessages[i];
      if (!isRecord(msg)) continue;
      if (msg.role === "user") break;
      if (msg.role === "assistant") {
        const errText = extractAssistantTerminalError(msg);
        if (errText && !stream.activity.toLowerCase().includes("error")) {
          stream.activity = errText;
          changed = true;
        }
        break;
      }
    }

    if (changed) {
      stream.updatedAt = Date.now();
    }
    return changed;
  }

  onEvent(
    worker: string,
    event: JsonAgentSessionEvent | Record<string, unknown>,
    taskId?: string,
  ): boolean {
    const stream = this.ensure(worker);
    if (taskId) stream.taskId = taskId;
    const now = Date.now();
    const rawEvent = event as Record<string, unknown>;
    const eventType = typeof rawEvent.type === "string" ? rawEvent.type : "";

    switch (eventType) {
      case "agent_start": {
        stream.summaryFilter = { inSummary: false, tail: "" };
        stream.runStartedAt = stream.runStartedAt ?? now;
        stream.lastDeltaAt = undefined;
        stream.lastActivityAt = now;
        stream.activity = stream.taskId ? `running #${stream.taskId}` : "running";
        stream.updatedAt = now;
        return true;
      }

      case "message_start": {
        const message = rawEvent.message;
        if (isRecord(message) && message.role === "assistant") {
          stream.summaryFilter = { inSummary: false, tail: "" };
          stream.streamingTextBuffer = "";
          stream.streamingThinkingLine = "";
          stream.assistantStreamedForMessage = false;
          stream.updatedAt = now;
          return true;
        }
        return false;
      }

      case "message_update": {
        const sub = rawEvent.assistantMessageEvent;
        if (!isRecord(sub)) return false;
        if (sub.type === "text_delta" && typeof sub.delta === "string" && sub.delta.length > 0) {
          const delta = sub.delta.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          stream.streamingTextBuffer += filterInteractionSummaryChunk(stream.summaryFilter, delta);
          const newlineIdx = stream.streamingTextBuffer.lastIndexOf("\n");
          stream.assistantStreamedForMessage = true;
          if (newlineIdx >= 0) {
            const completePart = stream.streamingTextBuffer.slice(0, newlineIdx);
            stream.streamingTextBuffer = stream.streamingTextBuffer.slice(newlineIdx + 1);
            const closedLines = splitSanitizedLines(completePart);
            this.pushLines(stream, closedLines);
            for (const line of closedLines) this.emitAssistantLine(stream, line, taskId);
          }
          stream.streamingThinkingLine = "";
          stream.activity = "streaming response";
          this.noteActivity(worker, now);
          stream.updatedAt = now;
          return true;
        }
        if (sub.type === "thinking_delta" && typeof sub.delta === "string" && sub.delta.length > 0) {
          this.noteActivity(worker, now);
          const combined = `${stream.streamingThinkingLine}${sub.delta}`;
          const parts = combined.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
          const latest = sanitizeTerminalLine(parts[parts.length - 1] ?? "");
          if (latest) {
            stream.streamingThinkingLine = latest.slice(-160);
            stream.activity = "thinking...";
            stream.updatedAt = now;
            return true;
          }
          return false;
        }
        if (sub.type === "toolcall_start" && typeof sub.toolName === "string") {
          this.flushStreamingText(stream, taskId);
          stream.activity = `calling ${sub.toolName}...`;
          this.noteActivity(worker, now);
          stream.updatedAt = now;
          return true;
        }
        if (sub.type === "toolcall_delta") {
          const rawDelta = sub.delta;
          const hasDelta =
            typeof rawDelta === "string"
              ? rawDelta.length > 0
              : isRecord(rawDelta)
                ? Object.keys(rawDelta).length > 0
                : false;
          if (hasDelta) this.noteActivity(worker, now);
          stream.updatedAt = now;
          return false;
        }
        if (sub.type === "text_end") {
          if (stream.streamingTextBuffer) {
            this.flushStreamingText(stream, taskId);
            stream.updatedAt = now;
            return true;
          }
          return false;
        }
        if (sub.type === "error") {
          this.flushStreamingText(stream, taskId);
          const errDetail = isRecord(sub.error)
            ? String(sub.error.errorMessage ?? sub.error.message ?? "stream error")
            : typeof sub.error === "string"
              ? sub.error
              : "stream error";
          const cleanedErr = sanitizeTerminalLine(errDetail);
          this.pushLines(stream, [`✗ Error: ${cleanedErr}`]);
          stream.activity = `Error: ${cleanedErr}`;
          stream.updatedAt = now;
          return true;
        }
        return false;
      }

      case "tool_execution_start": {
        this.flushStreamingText(stream, taskId);
        stream.streamingThinkingLine = "";
        const toolName = String(rawEvent.toolName ?? "tool");
        const summary = summarizeToolCall(toolName, rawEvent.args);
        stream.activeToolId = typeof rawEvent.toolCallId === "string" ? rawEvent.toolCallId : undefined;
        stream.activeToolHeader = `→ ${summary}`;
        stream.activeToolLines = [];
        stream.activity = summary;
        this.noteActivity(worker, now);
        stream.updatedAt = now;
        this.pushLines(stream, [stream.activeToolHeader]);
        return true;
      }

      case "tool_execution_update": {
        const raw = extractToolResultText(rawEvent.partialResult);
        const lines = splitSanitizedLines(raw).slice(-8);
        stream.activeToolLines = lines;
        this.noteActivity(worker, now);
        stream.updatedAt = now;
        return lines.length > 0;
      }

      case "tool_execution_end": {
        const toolName = String(rawEvent.toolName ?? "tool");
        const raw = extractToolResultText(rawEvent.result);
        const tail = splitSanitizedLines(raw).slice(-4);
        if (rawEvent.isError === true) {
          this.pushLines(stream, [
            `✗ ${toolName} failed${tail[0] ? `: ${tail[0]}` : ""}`,
            ...tail.slice(1),
          ]);
        } else if (tail.length > 0) {
          this.pushLines(stream, tail);
        }
        stream.activeToolId = undefined;
        stream.activeToolHeader = undefined;
        stream.activeToolLines = [];
        stream.activity = stream.taskId ? `running #${stream.taskId}` : "processing";
        this.noteActivity(worker, now);
        stream.updatedAt = now;
        return true;
      }

      case "bash_execution_update": {
        if (typeof rawEvent.delta !== "string") return false;
        stream.streamingBashBuffer += rawEvent.delta.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const newlineIdx = stream.streamingBashBuffer.lastIndexOf("\n");
        if (newlineIdx >= 0) {
          const completePart = stream.streamingBashBuffer.slice(0, newlineIdx);
          stream.streamingBashBuffer = stream.streamingBashBuffer.slice(newlineIdx + 1);
          this.pushLines(stream, splitSanitizedLines(completePart));
        }
        this.noteActivity(worker, now);
        stream.updatedAt = now;
        return true;
      }

      case "message_end": {
        const message = rawEvent.message;
        if (!isRecord(message)) return false;
        if (message.role === "toolResult" || message.role === "system") {
          // toolResult output is already committed on tool_execution_end.
          return false;
        }
        if (message.role === "assistant") {
          this.flushStreamingText(stream, taskId);
          if (
            stream.assistantStreamedForMessage !== true &&
            this.shouldEmitAssistantLines(stream)
          ) {
            for (const line of splitSanitizedLines(extractContentText(message.content))) {
              this.emitAssistantLine(stream, line, taskId);
            }
          }
          stream.assistantStreamedForMessage = false;
          stream.streamingThinkingLine = "";
          stream.summaryFilter = { inSummary: false, tail: "" };
        }
        const rendered = renderAgentMessageToTuiLines(message, 6);
        const added = this.pushLines(stream, rendered);
        const termErr = extractAssistantTerminalError(message);
        if (termErr) {
          stream.activity = termErr;
        } else if (message.role === "assistant" && added) {
          this.noteActivity(worker, now);
        }
        if (added || termErr) {
          stream.updatedAt = now;
          return true;
        }
        return false;
      }

      case "agent_end": {
        stream.summaryFilter = { inSummary: false, tail: "" };
        if (stream.streamingTextBuffer || stream.streamingBashBuffer) {
          this.flushStreamingText(stream, taskId);
          stream.updatedAt = now;
          return true;
        }
        return false;
      }

      case "auto_retry_start": {
        this.flushStreamingText(stream, taskId);
        const attempt = Number(rawEvent.attempt ?? 1);
        const maxAttempts = Number(rawEvent.maxAttempts ?? 1);
        const delaySec = Math.max(1, Math.round(Number(rawEvent.delayMs ?? 0) / 1000));
        const errMsg = sanitizeTerminalLine(String(rawEvent.errorMessage ?? "transient error"));
        this.pushLines(stream, [
          `⟳ Retrying (${attempt}/${maxAttempts}) in ${delaySec}s: ${errMsg}`,
        ]);
        stream.activity = `retrying (${attempt}/${maxAttempts} in ${delaySec}s): ${errMsg}`;
        stream.updatedAt = now;
        return true;
      }

      case "auto_retry_end": {
        const attempt = Number(rawEvent.attempt ?? 1);
        if (rawEvent.success === false) {
          const finalErr = sanitizeTerminalLine(
            String(rawEvent.finalError ?? "Unknown error"),
          );
          const msg = `Retry failed after ${attempt} attempts: ${finalErr}`;
          this.pushLines(stream, [`✗ ${msg}`]);
          stream.activity = msg;
        } else {
          stream.activity = `retry #${attempt} succeeded`;
        }
        stream.updatedAt = now;
        return true;
      }

      case "summarization_retry_scheduled": {
        const attempt = Number(rawEvent.attempt ?? 1);
        const maxAttempts = Number(rawEvent.maxAttempts ?? 1);
        const delaySec = Math.max(1, Math.round(Number(rawEvent.delayMs ?? 0) / 1000));
        const errMsg = sanitizeTerminalLine(String(rawEvent.errorMessage ?? "summarization error"));
        this.pushLines(stream, [
          `⟳ Summarization retry (${attempt}/${maxAttempts}) in ${delaySec}s: ${errMsg}`,
        ]);
        stream.activity = `summarization retry (${attempt}/${maxAttempts}): ${errMsg}`;
        stream.updatedAt = now;
        return true;
      }

      case "compaction_start": {
        const reason = sanitizeTerminalLine(String(rawEvent.reason ?? "auto"));
        this.pushLines(stream, [`⟳ Compacting context (${reason})...`]);
        stream.activity = `compacting (${reason})...`;
        stream.updatedAt = now;
        return true;
      }

      case "compaction_end": {
        const reason = sanitizeTerminalLine(String(rawEvent.reason ?? "auto"));
        if (rawEvent.aborted === true) {
          this.pushLines(stream, [`⚠ Compaction cancelled (${reason})`]);
        } else if (typeof rawEvent.errorMessage === "string" && rawEvent.errorMessage.trim()) {
          const err = sanitizeTerminalLine(rawEvent.errorMessage);
          this.pushLines(stream, [`✗ Compaction failed: ${err}`]);
          stream.activity = `Compaction failed: ${err}`;
        } else if (isRecord(rawEvent.result)) {
          const before = rawEvent.result.tokensBefore;
          const after = rawEvent.result.estimatedTokensAfter;
          const stats =
            typeof before === "number" && typeof after === "number"
              ? ` (${before} -> ~${after} tokens)`
              : "";
          this.pushLines(stream, [`✂ Context compacted${stats}`]);
        }
        stream.updatedAt = now;
        return true;
      }

      case "probe_activity": {
        const childCount = Array.isArray(rawEvent.childPids) ? rawEvent.childPids.length : 0;
        const cpuMs =
          typeof rawEvent.cpuTimeMs === "number" && Number.isFinite(rawEvent.cpuTimeMs)
            ? Math.round(rawEvent.cpuTimeMs)
            : 0;
        const ioBytes =
          typeof rawEvent.ioBytes === "number" && Number.isFinite(rawEvent.ioBytes)
            ? Math.round(rawEvent.ioBytes)
            : 0;
        const silentSec =
          typeof rawEvent.silentMs === "number" && Number.isFinite(rawEvent.silentMs)
            ? Math.round(rawEvent.silentMs / 1000)
            : 0;
        const summary = sanitizeTerminalLine(
          typeof rawEvent.message === "string" && rawEvent.message.trim()
            ? rawEvent.message
            : `local process active (children=${childCount}, cpu=${cpuMs}ms, io=${ioBytes}B, silent=${silentSec}s)`,
        );
        this.pushLines(stream, [`ℹ [probe] ${summary}`]);
        stream.activity = `active (${summary})`;
        this.noteActivity(worker, now);
        stream.updatedAt = now;
        return true;
      }

      case "extension_error": {
        const hook = sanitizeTerminalLine(String(rawEvent.event ?? "extension"));
        const err = sanitizeTerminalLine(String(rawEvent.error ?? "Unknown extension error"));
        this.pushLines(stream, [`✗ Extension error (${hook}): ${err}`]);
        stream.activity = `Extension error (${hook}): ${err}`;
        stream.updatedAt = now;
        return true;
      }

      case "extension_ui_request": {
        const method = typeof rawEvent.method === "string" ? rawEvent.method : "";
        if (method === "notify") {
          const msg = sanitizeTerminalLine(String(rawEvent.message ?? ""));
          if (!msg) return false;
          const level = typeof rawEvent.notifyType === "string" ? rawEvent.notifyType : "info";
          const prefix = level === "error" ? "✗ " : level === "warning" ? "⚠ " : "ℹ ";
          const lines = splitSanitizedLines(msg);
          if (lines.length === 0) return false;
          this.pushLines(stream, [`${prefix}${lines[0]}`, ...lines.slice(1)]);
          if (level === "error" || level === "warning") {
            stream.activity = lines[0]!;
          }
          stream.updatedAt = now;
          return true;
        }
        if (
          method === "confirm" ||
          method === "select" ||
          method === "input" ||
          method === "editor"
        ) {
          const title = sanitizeTerminalLine(String(rawEvent.title ?? method));
          const detail =
            typeof rawEvent.message === "string" && rawEvent.message.trim()
              ? ` — ${sanitizeTerminalLine(rawEvent.message)}`
              : "";
          this.pushLines(stream, [`⏸ Waiting for user input (${method}): ${title}${detail}`]);
          stream.activity = `waiting for UI (${method}): ${title}`;
          stream.updatedAt = now;
          return true;
        }
        return false;
      }

      case "agent_settled": {
        this.flushStreamingText(stream, taskId);
        this.flushStderrBuffer(stream, taskId);
        stream.streamingThinkingLine = "";
        stream.activeToolId = undefined;
        stream.activeToolHeader = undefined;
        stream.activeToolLines = [];
        stream.runStartedAt = undefined;
        stream.lastDeltaAt = undefined;
        const keepErrorActivity =
          stream.activity.startsWith("Error:") ||
          stream.activity.startsWith("Retry failed") ||
          stream.activity.startsWith("HTTP ");
        if (!keepErrorActivity) {
          stream.activity = rawEvent.aborted === true ? "Operation aborted" : "settled";
        }
        stream.updatedAt = now;
        return true;
      }

      default:
        return false;
    }
  }

  getSnapshot(
    worker: string,
    tailCount = 5,
    options?: { now?: number; silenceThresholdMs?: number; workerStatus?: WorkerStatus },
  ): WorkerLiveSnapshot {
    const stream = this.ensure(worker);
    const combined = [...stream.committedLines];

    if (stream.activeToolLines.length > 0) {
      for (const line of stream.activeToolLines) {
        if (combined[combined.length - 1] !== line) combined.push(line);
      }
    }

    const trailingBash = sanitizeTerminalLine(stream.streamingBashBuffer);
    if (trailingBash.trim()) {
      combined.push(trailingBash);
    }

    const trailingStderr = sanitizeTerminalLine(stream.streamingStderrBuffer);
    if (trailingStderr.trim()) {
      combined.push(`[stderr] ${trailingStderr}`);
    }

    const trailingText = sanitizeTerminalLine(stream.streamingTextBuffer);
    if (trailingText.trim()) {
      combined.push(trailingText);
    } else if (stream.streamingThinkingLine.trim()) {
      combined.push(`💭 ${stream.streamingThinkingLine}`);
    }

    const now = options?.now ?? Date.now();
    const thresholdMs = options?.silenceThresholdMs ?? DEFAULT_SILENCE_WARNING_MS;
    // P1-8: only the current ongoing pause segment is subtracted from W/Δ;
    // historical frozen segments were already shifted out by live.shiftTimers().
    const paused = isGloballyPaused() || getActivePauseClock()?.isPaused() === true;
    const pausedAt = paused ? getActivePauseClock()?.getPausedAt?.() : undefined;
    const ongoingPausedMs = paused && pausedAt !== undefined ? Math.max(0, now - pausedAt) : 0;
    const isWaitingLlm =
      options?.workerStatus !== undefined
        ? options.workerStatus === "waiting_llm"
        : stream.runStartedAt !== undefined &&
          !stream.activeToolId &&
          !stream.activity.startsWith("Error:") &&
          stream.activity !== "settled" &&
          stream.activity !== "idle" &&
          stream.activity !== "ready" &&
          stream.activity !== "offline";
    const lastProgressAt = stream.lastDeltaAt ?? stream.runStartedAt;
    let silenceMs: number | undefined;
    let silenceWarning: string | undefined;
    if (isWaitingLlm && !stream.activeToolId && lastProgressAt !== undefined && !paused) {
      silenceMs = Math.max(0, now - lastProgressAt);
      if (thresholdMs > 0 && silenceMs >= thresholdMs) {
        const sec = Math.round(silenceMs / 1000);
        silenceWarning = `waiting_llm silent for ${sec}s with no stream delta or active tool (long thinking or stalled stream; use worker_model(interrupt:true, recover:true) if stuck)`;
      }
    }

    const limit = Math.max(1, tailCount);
    return {
      worker,
      taskId: stream.taskId,
      activity: stream.activity,
      runStartedAt: stream.runStartedAt,
      ...(stream.lastDeltaAt !== undefined ? { lastDeltaAt: stream.lastDeltaAt } : {}),
      ...(stream.lastActivityAt !== undefined ? { lastActivityAt: stream.lastActivityAt } : {}),
      ...(ongoingPausedMs > 0 ? { ongoingPausedMs } : {}),
      ...(silenceMs !== undefined ? { silenceMs } : {}),
      ...(silenceWarning ? { silenceWarning } : {}),
      ...(stream.workSegmentStartedAt !== undefined
        ? { workSegmentStartedAt: stream.workSegmentStartedAt }
        : {}),
      ...(stream.lastLlmReplyAt !== undefined ? { lastLlmReplyAt: stream.lastLlmReplyAt } : {}),
      updatedAt: stream.updatedAt,
      lines: combined.slice(-limit),
    };
  }

  clear(worker: string): void {
    this.streams.delete(worker);
  }

  clearAll(): void {
    this.streams.clear();
  }
}
