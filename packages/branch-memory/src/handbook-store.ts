import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  commitSnapshot,
  commitSnapshotAsync,
  commitSnapshotInQueue,
  enqueueCompanionGitTask,
  ensureCompanionInitialized,
  hasCompanionChanges,
} from "./git-sync.ts";
import { isSessionWritable, readOnlySecondaryMessage } from "./session-lease-guard.ts";
import { getMessages } from "./i18n/index.ts";
import { isCompanionInitialized, writeTextFileAtomic } from "./storage.ts";
import {
  ACTIVE_DECISIONS_SECTION,
  EXPLORATION_TRAIL_COLD_THRESHOLD,
  EXPLORATION_TRAIL_SECTION,
  HANDBOOK_SECTIONS,
  LEGACY_ACTIVE_DECISIONS_SECTION,
  MAX_HANDBOOK_CHARS,
  SCHEDULING_POLICY_SECTION,
  USER_AMENDED_SECTION,
  type BranchMemoryPaths,
  type HandbookSection,
  type HandbookSectionInput,
  type InteractionIndexRecord,
} from "./types.ts";

export const DEFAULT_HANDBOOK_TEMPLATE = [
  "# Branch Handbook",
  "",
  "## Tacit Conventions",
  "",
  `## ${ACTIVE_DECISIONS_SECTION}`,
  "",
  `## ${EXPLORATION_TRAIL_SECTION}`,
  "",
  "## Open / Suspended Questions",
  "",
  `## ${USER_AMENDED_SECTION}`,
  "",
  `## ${SCHEDULING_POLICY_SECTION}`,
  "",
].join("\n");

const MAX_COLD_SUMMARY_LINE_CHARS = 160;
const EMPTY_PLACEHOLDER_RE = /^(?:-\s*)?(?:\(none\)|\(empty\)|none|tbd|_empty_)$/i;
const SINGLE_LINE_COMMENT_RE = /^<!--[\s\S]*-->$/;
const TAG_P0_RE = /\[P0\]/;
const TAG_USER_RE = /\[user\]/;
const TAG_UNTIL_RE = /\[until:\s*(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\]/g;

export interface HandbookFileStamp {
  mtimeMs: number;
  /** Optional finer-grained metadata; absent stamps simply take the slow path. */
  ctimeMs?: number;
  size?: number;
  /** Nanosecond-resolution timestamps (decimal strings) for sub-millisecond writes. */
  mtimeNs?: string;
  ctimeNs?: string;
  sha1: string;
  /** Normalized UTF-8 handbook text cached for stat-verified fast-path reads. */
  content?: string;
}

export type HandbookUpdateAction =
  | "read"
  | "replace_section"
  | "append_item"
  | "remove_item"
  | "set_full";

export interface HandbookUpdateInput {
  action: HandbookUpdateAction;
  section?: HandbookSectionInput;
  content?: string;
  match?: string;
  allowUserAmended?: boolean;
}

export interface HandbookUpdateOutcome {
  ok: boolean;
  text: string;
  charCount: number;
  committed?: boolean;
  removedCount?: number;
  userAuthorized?: boolean;
  isError?: boolean;
}

export interface ParsedHandbook {
  preambleLines: string[];
  sectionOrder: string[];
  presentSectionOrder: string[];
  presentSections: Set<string>;
  sections: Map<string, string[]>;
}

export interface HandbookMetadata {
  hasUserAmended: boolean;
  userAmendedItemCount: number;
  userTaggedCount: number;
  p0Count: number;
  expiredUntilDates: string[];
}

export interface ProjectedHandbook {
  text: string;
  coldFolded: boolean;
  foldedEntryCount: number;
  explorationTrailChars: number;
  metadata: HandbookMetadata;
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

const CANONICAL_SECTION_SET = new Set<string>(HANDBOOK_SECTIONS);
const SECTION_ALIAS_MAP = new Map<string, HandbookSection>([
  [LEGACY_ACTIVE_DECISIONS_SECTION, ACTIVE_DECISIONS_SECTION],
]);

export function resolveCanonicalHandbookSection(section: string): HandbookSection | undefined {
  if (CANONICAL_SECTION_SET.has(section)) {
    return section as HandbookSection;
  }
  return SECTION_ALIAS_MAP.get(section);
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sha1Hex(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

export function readHandbookContent(paths: BranchMemoryPaths): string {
  if (!existsSync(paths.handbookPath)) {
    return DEFAULT_HANDBOOK_TEMPLATE;
  }
  return normalizeLineEndings(readFileSync(paths.handbookPath, "utf8"));
}

/**
 * Determine whether `HANDBOOK.md` contains substantive content beyond the
 * canonical headings, blank lines, comments, and empty placeholders.
 */
export function hasSubstantiveHandbookContent(markdown: string): boolean {
  const lines = normalizeLineEndings(markdown).split("\n");
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed === "# Branch Handbook") continue;
    if (trimmed.startsWith("## ")) {
      const heading = trimmed.slice(3).trim();
      if (resolveCanonicalHandbookSection(heading) !== undefined) continue;
    }
    if (/^<!--[\s\S]*-->$/.test(trimmed)) continue;
    if (/^(?:-\s*)?(?:\(none\)|\(empty\)|none|tbd|_empty_)$/i.test(trimmed)) continue;
    return true;
  }
  return false;
}

function trimBlankEdgeLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start++;
  while (end > start && lines[end - 1]!.trim() === "") end--;
  return lines.slice(start, end);
}

function nextFenceState(line: string, active: FenceState | undefined): FenceState | undefined {
  if (active === undefined) {
    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!openMatch) return undefined;
    const marker = openMatch[1]!;
    const rest = openMatch[2] ?? "";
    const char = marker[0] as "`" | "~";
    // CommonMark: backtick fence info strings cannot contain backticks.
    if (char === "`" && rest.includes("`")) {
      return undefined;
    }
    return { char, len: marker.length };
  }

  const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (closeMatch) {
    const marker = closeMatch[1]!;
    if (marker[0] === active.char && marker.length >= active.len) {
      return undefined;
    }
  }
  return active;
}

function isIgnorablePlaceholderLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (SINGLE_LINE_COMMENT_RE.test(trimmed)) return true;
  if (EMPTY_PLACEHOLDER_RE.test(trimmed)) return true;
  return false;
}

function isSubstantiveSectionBody(lines: readonly string[]): boolean {
  return lines.some((line) => !isIgnorablePlaceholderLine(line));
}

export function formatLocalDateYYYYMMDD(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function parseHandbookMarkdown(markdown: string): ParsedHandbook {
  const lines = normalizeLineEndings(markdown).split("\n");
  const preambleLines: string[] = [];
  const presentSectionOrder: string[] = [];
  const presentSections = new Set<string>();
  const sections = new Map<string, string[]>();

  let currentSection: string | undefined;
  let activeFence: FenceState | undefined;

  for (const line of lines) {
    const wasInFence = activeFence !== undefined;
    activeFence = nextFenceState(line, activeFence);
    const inFence = wasInFence || activeFence !== undefined;

    if (!inFence && line.startsWith("## ")) {
      const rawTitle = line.slice(3).trim();
      const title = resolveCanonicalHandbookSection(rawTitle) ?? rawTitle;
      currentSection = title;
      if (!sections.has(title)) {
        sections.set(title, []);
        presentSectionOrder.push(title);
        presentSections.add(title);
      }
      continue;
    }
    if (currentSection === undefined) {
      preambleLines.push(line);
    } else {
      sections.get(currentSection)!.push(line);
    }
  }

  const sectionOrder = [...presentSectionOrder];
  for (const canonical of HANDBOOK_SECTIONS) {
    if (!sections.has(canonical)) {
      sections.set(canonical, []);
      sectionOrder.push(canonical);
    }
  }

  const trimmedPreamble = trimBlankEdgeLines(preambleLines);
  return {
    preambleLines: trimmedPreamble.length > 0 ? trimmedPreamble : ["# Branch Handbook"],
    sectionOrder,
    presentSectionOrder,
    presentSections,
    sections,
  };
}

function splitSectionIntoTopLevelBlocks(lines: readonly string[]): string[][] {
  const blocks: string[][] = [];
  let current: string[] = [];
  let activeFence: FenceState | undefined;

  const flush = (): void => {
    const trimmed = trimBlankEdgeLines(current);
    if (trimmed.length > 0) {
      blocks.push(trimmed);
    }
    current = [];
  };

  for (const line of lines) {
    const wasInFence = activeFence !== undefined;
    activeFence = nextFenceState(line, activeFence);
    const inFence = wasInFence || activeFence !== undefined;

    if (inFence) {
      current.push(line);
      continue;
    }

    if (line.trim() === "") {
      flush();
      continue;
    }

    const isSubheading = /^#{3,6}\s/.test(line);
    const isTopLevelListItem = /^(?:[-*+]|\d+\.)\s/.test(line);
    if (current.length > 0 && (isSubheading || isTopLevelListItem)) {
      flush();
    }
    current.push(line);
  }

  flush();
  return blocks;
}

function blockContainsP0Tag(block: readonly string[]): boolean {
  let activeFence: FenceState | undefined;
  for (const line of block) {
    const wasInFence = activeFence !== undefined;
    activeFence = nextFenceState(line, activeFence);
    if (wasInFence || activeFence !== undefined) continue;
    if (SINGLE_LINE_COMMENT_RE.test(line.trim())) continue;
    if (TAG_P0_RE.test(line)) return true;
  }
  return false;
}

function truncateColdSummaryLine(line: string, maxChars = MAX_COLD_SUMMARY_LINE_CHARS): string {
  const trimmedEnd = line.trimEnd();
  if (trimmedEnd.length <= maxChars) return trimmedEnd;
  return `${trimmedEnd.slice(0, maxChars - 1).trimEnd()}…`;
}

function serializeHandbook(
  parsed: ParsedHandbook,
  order: readonly string[] = parsed.sectionOrder,
): string {
  const out: string[] = [...parsed.preambleLines, ""];

  for (let i = 0; i < order.length; i++) {
    const title = order[i]!;
    const body = trimBlankEdgeLines(parsed.sections.get(title) ?? []);
    out.push(`## ${title}`);
    if (body.length > 0) {
      out.push("", ...body);
    }
    if (i < order.length - 1) {
      out.push("");
    }
  }

  return `${out.join("\n")}\n`;
}

export function extractHandbookMetadata(
  markdown: string,
  todayLocal: string = formatLocalDateYYYYMMDD(),
): HandbookMetadata {
  const parsed = parseHandbookMarkdown(markdown);
  const amendedLines = trimBlankEdgeLines(parsed.sections.get(USER_AMENDED_SECTION) ?? []);
  const hasUserAmended = isSubstantiveSectionBody(amendedLines);
  const userAmendedItemCount = hasUserAmended
    ? splitSectionIntoTopLevelBlocks(amendedLines).filter((block) => isSubstantiveSectionBody(block)).length
    : 0;

  let userTaggedCount = 0;
  let p0Count = 0;
  const expiredDates = new Set<string>();

  for (const sec of parsed.presentSectionOrder) {
    const body = parsed.sections.get(sec) ?? [];
    let activeFence: FenceState | undefined;
    for (const line of body) {
      const wasInFence = activeFence !== undefined;
      activeFence = nextFenceState(line, activeFence);
      if (wasInFence || activeFence !== undefined) continue;
      const trimmed = line.trim();
      if (!trimmed || SINGLE_LINE_COMMENT_RE.test(trimmed)) continue;
      if (TAG_USER_RE.test(line)) userTaggedCount++;
      if (TAG_P0_RE.test(line)) p0Count++;
      TAG_UNTIL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = TAG_UNTIL_RE.exec(line)) !== null) {
        const dateStr = match[1]!;
        if (dateStr < todayLocal) {
          expiredDates.add(dateStr);
        }
      }
    }
  }

  return {
    hasUserAmended,
    userAmendedItemCount,
    userTaggedCount,
    p0Count,
    expiredUntilDates: [...expiredDates].sort(),
  };
}

export function projectHandbookForContext(
  markdown: string,
  options: {
    todayLocal?: string;
    coldThreshold?: number;
  } = {},
): ProjectedHandbook {
  const normalized = normalizeLineEndings(markdown);
  const coldThreshold = options.coldThreshold ?? EXPLORATION_TRAIL_COLD_THRESHOLD;
  const todayLocal = options.todayLocal ?? formatLocalDateYYYYMMDD();
  const parsed = parseHandbookMarkdown(normalized);
  const metadata = extractHandbookMetadata(normalized, todayLocal);

  const explorationLines = trimBlankEdgeLines(parsed.sections.get(EXPLORATION_TRAIL_SECTION) ?? []);
  const explorationBodyText = explorationLines.join("\n");
  const explorationTrailChars = explorationBodyText.length;

  if (explorationTrailChars <= coldThreshold || !parsed.presentSections.has(EXPLORATION_TRAIL_SECTION)) {
    return {
      text: normalized.trim(),
      coldFolded: false,
      foldedEntryCount: 0,
      explorationTrailChars,
      metadata,
    };
  }

  const blocks = splitSectionIntoTopLevelBlocks(explorationLines);
  const projectedLines: string[] = [];
  let foldedEntryCount = 0;

  for (const block of blocks) {
    if (blockContainsP0Tag(block)) {
      if (projectedLines.length > 0 && projectedLines[projectedLines.length - 1] !== "") {
        projectedLines.push("");
      }
      projectedLines.push(...block);
      projectedLines.push("");
    } else {
      foldedEntryCount++;
      projectedLines.push(truncateColdSummaryLine(block[0]!));
    }
  }

  if (foldedEntryCount === 0) {
    return {
      text: normalized.trim(),
      coldFolded: false,
      foldedEntryCount: 0,
      explorationTrailChars,
      metadata,
    };
  }

  const cleanedProjected = trimBlankEdgeLines(projectedLines);
  cleanedProjected.push(
    "",
    `> [Cold Layer Summary] ${foldedEntryCount} entry(s) in \`${EXPLORATION_TRAIL_SECTION}\` folded from ${explorationTrailChars} chars (disk full text 100% preserved; \`[P0]\` entries kept in full). Inspect via \`/handbook\` or on-demand \`handbook_update({ action: "read" })\` only when cold details are needed.`,
  );

  const projectedParsed: ParsedHandbook = {
    ...parsed,
    sections: new Map(parsed.sections),
  };
  projectedParsed.sections.set(EXPLORATION_TRAIL_SECTION, cleanedProjected);

  return {
    text: serializeHandbook(projectedParsed, parsed.presentSectionOrder).trim(),
    coldFolded: true,
    foldedEntryCount,
    explorationTrailChars,
    metadata,
  };
}

function buildPatrolHintLine(metadata: HandbookMetadata): string | undefined {
  const hasExpired = metadata.expiredUntilDates.length > 0;
  const hasAmended = metadata.hasUserAmended;
  if (!hasExpired && !hasAmended) return undefined;

  if (hasExpired && hasAmended) {
    return `[Patrol Hint] Detected expired [until: ...] tag(s) (${metadata.expiredUntilDates.join(", ")}) and non-empty "${USER_AMENDED_SECTION}" entries—at milestone closure or on factual conflict, verify with the user (directly or via \`ask_user\`) whether to update or clean up; never silently alter (pass \`allowUserAmended: true\` only after explicit approval).`;
  }
  if (hasExpired) {
    return `[Patrol Hint] Detected expired [until: ...] tag(s) (${metadata.expiredUntilDates.join(", ")})—at milestone closure or on factual conflict, verify with the user (directly or via \`ask_user\`) whether to update or clean up; never silently alter.`;
  }
  return `[Patrol Hint] Non-empty "${USER_AMENDED_SECTION}" entries detected—at milestone closure or on factual conflict, verify with the user (directly or via \`ask_user\`) whether to keep, update, or clean up; never silently alter (pass \`allowUserAmended: true\` only after explicit approval).`;
}

function getNormalizedSectionBody(markdown: string, sectionTitle: string): string {
  const parsed = parseHandbookMarkdown(markdown);
  return trimBlankEdgeLines(parsed.sections.get(sectionTitle) ?? []).join("\n");
}

function userAmendedProtectedError(currentLength: number): HandbookUpdateOutcome {
  return {
    ok: false,
    text: `Error: Section "${USER_AMENDED_SECTION}" is protected. Ask the user for explicit approval first, then retry handbook_update with allowUserAmended: true.`,
    charCount: currentLength,
    isError: true,
  };
}

function formatAppendItemLines(rawContent: string): string[] {
  const normalized = normalizeLineEndings(rawContent).trim();
  if (!normalized) return [];
  const rawLines = normalized.split("\n");
  if (rawLines.length === 1) {
    const single = rawLines[0]!.trim();
    if (/^(?:[-*+]|\d+\.)\s/.test(single) || single.startsWith("#")) {
      return [single];
    }
    return [`- ${single}`];
  }
  return rawLines;
}

function hasErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

export class HandbookCache {
  protected readonly stamps = new Map<string, HandbookFileStamp>();
  private diskReads = 0;

  /** Number of HANDBOOK.md disk reads performed by this cache (observable for diagnostics/tests). */
  get diskReadCount(): number {
    return this.diskReads;
  }

  private readHandbookFile(path: string): string {
    this.diskReads += 1;
    return readFileSync(path, "utf8");
  }

  recordFromDisk(paths: BranchMemoryPaths): void {
    if (!existsSync(paths.handbookPath)) {
      this.stamps.delete(paths.handbookPath);
      return;
    }
    try {
      const stat = statSync(paths.handbookPath, { bigint: true });
      const raw = this.readHandbookFile(paths.handbookPath);
      const normalized = normalizeLineEndings(raw);
      this.stamps.set(paths.handbookPath, {
        mtimeMs: Number(stat.mtimeNs / 1_000_000n),
        ctimeMs: Number(stat.ctimeNs / 1_000_000n),
        size: Number(stat.size),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
        sha1: sha1Hex(raw),
        content: normalized,
      });
    } catch {
      // Concurrent delete / permission / IO error: drop the now-invalid stamp.
      this.stamps.delete(paths.handbookPath);
    }
  }

  /**
   * Return normalized HANDBOOK.md text and its stable mtimeMs, reusing the
   * in-memory cached content when nanosecond file metadata is unchanged.
   */
  readCached(paths: BranchMemoryPaths): { text: string; mtimeMs: number } {
    if (!existsSync(paths.handbookPath)) {
      this.stamps.delete(paths.handbookPath);
      return { text: DEFAULT_HANDBOOK_TEMPLATE, mtimeMs: 0 };
    }
    let mtimeMs: number;
    let ctimeMs: number;
    let size: number;
    let mtimeNs: string;
    let ctimeNs: string;
    try {
      const stat = statSync(paths.handbookPath, { bigint: true });
      mtimeMs = Number(stat.mtimeNs / 1_000_000n);
      ctimeMs = Number(stat.ctimeNs / 1_000_000n);
      size = Number(stat.size);
      mtimeNs = stat.mtimeNs.toString();
      ctimeNs = stat.ctimeNs.toString();
    } catch {
      this.stamps.delete(paths.handbookPath);
      return { text: DEFAULT_HANDBOOK_TEMPLATE, mtimeMs: 0 };
    }

    const prev = this.stamps.get(paths.handbookPath);
    const hit =
      prev !== undefined &&
      prev.content !== undefined &&
      prev.mtimeMs === mtimeMs &&
      prev.ctimeMs === ctimeMs &&
      prev.size === size &&
      prev.mtimeNs !== undefined &&
      prev.mtimeNs === mtimeNs &&
      prev.ctimeNs !== undefined &&
      prev.ctimeNs === ctimeNs;
    if (hit) {
      return { text: prev.content!, mtimeMs: prev.mtimeMs };
    }

    try {
      const raw = this.readHandbookFile(paths.handbookPath);
      const normalized = normalizeLineEndings(raw);
      this.stamps.set(paths.handbookPath, {
        mtimeMs,
        ctimeMs,
        size,
        mtimeNs,
        ctimeNs,
        sha1: sha1Hex(raw),
        content: normalized,
      });
      return { text: normalized, mtimeMs };
    } catch {
      this.stamps.delete(paths.handbookPath);
      return { text: DEFAULT_HANDBOOK_TEMPLATE, mtimeMs: 0 };
    }
  }

  clear(paths?: BranchMemoryPaths): void {
    if (paths) {
      this.stamps.delete(paths.handbookPath);
    } else {
      this.stamps.clear();
    }
  }

  /**
   * Detect and commit external human edits to `HANDBOOK.md` on disk.
   * Returns true if a commit was created.
   */
  syncExternalEdit(
    paths: BranchMemoryPaths,
    leafId?: string | null,
    commitReason = "handbook: human-edit",
  ): boolean {
    if (!isSessionWritable(paths.sessionFile)) {
      return false;
    }
    if (!isCompanionInitialized(paths.companionDir)) {
      return false;
    }

    let diskChanged = false;
    let freshStamp: HandbookFileStamp | undefined;
    if (existsSync(paths.handbookPath)) {
      let mtimeMs: number;
      let ctimeMs: number;
      let size: number;
      let mtimeNs: string;
      let ctimeNs: string;
      try {
        const stat = statSync(paths.handbookPath, { bigint: true });
        mtimeMs = Number(stat.mtimeNs / 1_000_000n);
        ctimeMs = Number(stat.ctimeNs / 1_000_000n);
        size = Number(stat.size);
        mtimeNs = stat.mtimeNs.toString();
        ctimeNs = stat.ctimeNs.toString();
      } catch (error) {
        this.stamps.delete(paths.handbookPath);
        return this.syncAfterHandbookReadFailure(paths, leafId, commitReason, error);
      }

      const prev = this.stamps.get(paths.handbookPath);

      // Fast path: every fine-grained field must be present *and* identical.
      // A legacy/partial stamp missing either nanosecond field takes the slow
      // path instead of being treated as an unchanged match.
      const statUnchanged =
        prev !== undefined &&
        prev.mtimeMs === mtimeMs &&
        prev.ctimeMs === ctimeMs &&
        prev.size === size &&
        prev.mtimeNs !== undefined &&
        prev.mtimeNs === mtimeNs &&
        prev.ctimeNs !== undefined &&
        prev.ctimeNs === ctimeNs;
      if (statUnchanged) {
        return false;
      }

      let raw: string;
      try {
        raw = this.readHandbookFile(paths.handbookPath);
      } catch (error) {
        this.stamps.delete(paths.handbookPath);
        return this.syncAfterHandbookReadFailure(paths, leafId, commitReason, error);
      }

      const hash = sha1Hex(raw);
      freshStamp = {
        mtimeMs,
        ctimeMs,
        size,
        mtimeNs,
        ctimeNs,
        sha1: hash,
        content: normalizeLineEndings(raw),
      };
      if (hasCompanionChanges(paths, ["HANDBOOK.md"])) {
        diskChanged = true;
      } else {
        this.stamps.set(paths.handbookPath, freshStamp);
      }
    } else if (hasCompanionChanges(paths, ["HANDBOOK.md"])) {
      diskChanged = true;
    }

    if (!diskChanged) {
      return false;
    }

    const result = commitSnapshot(paths, commitReason, leafId);
    // The bytes we already read are still current: reuse the stamp instead of
    // re-reading HANDBOOK.md after the commit.
    if (freshStamp) {
      this.stamps.set(paths.handbookPath, freshStamp);
    } else {
      this.stamps.delete(paths.handbookPath);
    }
    return result.committedNew;
  }

  /**
   * Async counterpart of `syncExternalEdit` for hot paths. File stat/read stays
   * synchronous and cheap; the companion-git commit itself runs through the
   * async FIFO queue so git subprocesses never block the event loop.
   */
  async syncExternalEditAsync(
    paths: BranchMemoryPaths,
    leafId?: string | null,
    commitReason = "handbook: human-edit",
  ): Promise<boolean> {
    if (!isSessionWritable(paths.sessionFile)) {
      return false;
    }
    if (!isCompanionInitialized(paths.companionDir)) {
      return false;
    }

    let freshStamp: HandbookFileStamp | undefined;
    if (existsSync(paths.handbookPath)) {
      let mtimeMs: number;
      let ctimeMs: number;
      let size: number;
      let mtimeNs: string;
      let ctimeNs: string;
      try {
        const stat = statSync(paths.handbookPath, { bigint: true });
        mtimeMs = Number(stat.mtimeNs / 1_000_000n);
        ctimeMs = Number(stat.ctimeNs / 1_000_000n);
        size = Number(stat.size);
        mtimeNs = stat.mtimeNs.toString();
        ctimeNs = stat.ctimeNs.toString();
      } catch (error) {
        this.stamps.delete(paths.handbookPath);
        return this.syncAfterHandbookReadFailureAsync(paths, leafId, commitReason, error);
      }

      const prev = this.stamps.get(paths.handbookPath);
      const statUnchanged =
        prev !== undefined &&
        prev.mtimeMs === mtimeMs &&
        prev.ctimeMs === ctimeMs &&
        prev.size === size &&
        prev.mtimeNs !== undefined &&
        prev.mtimeNs === mtimeNs &&
        prev.ctimeNs !== undefined &&
        prev.ctimeNs === ctimeNs;
      if (statUnchanged) {
        return false;
      }

      let raw: string;
      try {
        raw = this.readHandbookFile(paths.handbookPath);
      } catch (error) {
        this.stamps.delete(paths.handbookPath);
        return this.syncAfterHandbookReadFailureAsync(paths, leafId, commitReason, error);
      }

      freshStamp = {
        mtimeMs,
        ctimeMs,
        size,
        mtimeNs,
        ctimeNs,
        sha1: sha1Hex(raw),
        content: normalizeLineEndings(raw),
      };
    }

    const result = await commitSnapshotAsync(paths, commitReason, leafId, undefined, {
      precheckTargets: ["HANDBOOK.md"],
    });
    if (result.status === "skipped_readonly" || result.skippedReadOnly) {
      // Lease was lost before the queued commit ran: never cache the uncommitted
      // human edit as synced; keep stamp absent so recovery re-captures it.
      this.stamps.delete(paths.handbookPath);
      return false;
    }
    if (result.status === "committed" || result.status === "clean") {
      if (freshStamp) {
        this.stamps.set(paths.handbookPath, freshStamp);
      } else {
        this.recordFromDisk(paths);
      }
      return result.committedNew;
    }
    this.stamps.delete(paths.handbookPath);
    return false;
  }

  /**
   * Fallback for a stat/read failure racing with an external deletion or an
   * unreadable HANDBOOK.md. The caller has already dropped the stale stamp.
   */
  private syncAfterHandbookReadFailure(
    paths: BranchMemoryPaths,
    leafId: string | null | undefined,
    commitReason: string,
    error: unknown,
  ): boolean {
    const deleted =
      !existsSync(paths.handbookPath) || hasErrnoCode(error, "ENOENT");
    if (!deleted) {
      // EACCES/EPERM/IO errors cannot be interpreted safely; degrade to false
      // rather than crashing context / session_start hooks.
      return false;
    }
    if (!hasCompanionChanges(paths, ["HANDBOOK.md"])) {
      return false;
    }
    const result = commitSnapshot(paths, commitReason, leafId);
    this.recordFromDisk(paths);
    return result.committedNew;
  }

  private async syncAfterHandbookReadFailureAsync(
    paths: BranchMemoryPaths,
    leafId: string | null | undefined,
    commitReason: string,
    error: unknown,
  ): Promise<boolean> {
    const deleted =
      !existsSync(paths.handbookPath) || hasErrnoCode(error, "ENOENT");
    if (!deleted) {
      // EACCES/EPERM/IO errors cannot be interpreted safely; degrade to false
      // rather than crashing context / session_start hooks.
      return false;
    }
    const result = await commitSnapshotAsync(paths, commitReason, leafId, undefined, {
      precheckTargets: ["HANDBOOK.md"],
    });
    if (result.status === "skipped_readonly" || result.skippedReadOnly) {
      this.stamps.delete(paths.handbookPath);
      return false;
    }
    if (!result.committedNew) {
      return false;
    }
    this.recordFromDisk(paths);
    return true;
  }
}

export function writeHandbookAndCommit(
  paths: BranchMemoryPaths,
  nextContent: string,
  commitMessage: string,
  leafId?: string | null,
  cache?: HandbookCache,
): { charCount: number; commitSha: string } {
  const normalized = normalizeLineEndings(nextContent);
  if (normalized.length > MAX_HANDBOOK_CHARS) {
    throw new Error(
      `HANDBOOK.md exceeds ${MAX_HANDBOOK_CHARS} character limit (got ${normalized.length}).`,
    );
  }
  if (!isSessionWritable(paths.sessionFile)) {
    return { charCount: normalized.length, commitSha: "" };
  }

  ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE);
  writeTextFileAtomic(paths.handbookPath, normalized);
  const { commitSha } = commitSnapshot(paths, commitMessage, leafId);
  cache?.recordFromDisk(paths);
  return { charCount: normalized.length, commitSha };
}

export interface WriteHandbookCommitAsyncResult {
  charCount: number;
  commitSha: string;
  committedNew: boolean;
  status: "committed" | "clean" | "skipped_readonly";
  skippedReadOnly: boolean;
}

/**
 * Async counterpart of `writeHandbookAndCommit`.
 * The lease check, companion init, atomic disk write, git add/commit and
 * `cache.recordFromDisk` all run inside ONE `enqueueCompanionGitTask` closure so
 * worktree bytes can never interleave with other queued snapshots. If the lease
 * is lost while waiting in the queue, nothing is written to disk or cache.
 */
export function writeHandbookAndCommitAsync(
  paths: BranchMemoryPaths,
  nextContent: string,
  commitMessage: string,
  leafId?: string | null,
  cache?: HandbookCache,
): Promise<WriteHandbookCommitAsyncResult> {
  const normalized = normalizeLineEndings(nextContent);
  if (normalized.length > MAX_HANDBOOK_CHARS) {
    return Promise.reject(
      new Error(
        `HANDBOOK.md exceeds ${MAX_HANDBOOK_CHARS} character limit (got ${normalized.length}).`,
      ),
    );
  }

  return enqueueCompanionGitTask(
    paths.companionDir,
    `handbookWrite: ${commitMessage}`,
    async (): Promise<WriteHandbookCommitAsyncResult> => {
      if (!isSessionWritable(paths.sessionFile)) {
        return {
          charCount: normalized.length,
          commitSha: "",
          committedNew: false,
          status: "skipped_readonly",
          skippedReadOnly: true,
        };
      }

      ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE);
      writeTextFileAtomic(paths.handbookPath, normalized);
      const snapshot = await commitSnapshotInQueue(paths, commitMessage, leafId);
      if (snapshot.status === "skipped_readonly" || snapshot.skippedReadOnly) {
        return {
          charCount: normalized.length,
          commitSha: "",
          committedNew: false,
          status: "skipped_readonly",
          skippedReadOnly: true,
        };
      }

      cache?.recordFromDisk(paths);
      return {
        charCount: normalized.length,
        commitSha: snapshot.commitSha,
        committedNew: snapshot.committedNew,
        status: snapshot.status,
        skippedReadOnly: false,
      };
    },
  );
}

interface PreparedHandbookUpdateReady {
  kind: "ready";
  nextText: string;
  label: string;
  commitMessage: string;
  removedCount: number | undefined;
  amendedModified: boolean;
  skippedProtectedHint: string;
}

type PreparedHandbookUpdate =
  | { kind: "outcome"; outcome: HandbookUpdateOutcome }
  | PreparedHandbookUpdateReady;

function prepareHandbookUpdate(
  paths: BranchMemoryPaths,
  input: HandbookUpdateInput,
): PreparedHandbookUpdate {
  if (input.action === "read") {
    const text = readHandbookContent(paths);
    return {
      kind: "outcome",
      outcome: {
        ok: true,
        text: `HANDBOOK.md (${text.length}/${MAX_HANDBOOK_CHARS} chars):\n\n${text}`,
        charCount: text.length,
      },
    };
  }

  if (!isSessionWritable(paths.sessionFile)) {
    const text = readHandbookContent(paths);
    return {
      kind: "outcome",
      outcome: {
        ok: false,
        text: readOnlySecondaryMessage(paths.sessionFile),
        charCount: text.length,
        isError: true,
      },
    };
  }

  const current = readHandbookContent(paths);
  const allowUserAmended = input.allowUserAmended === true;
  let nextText: string;
  let removedCount: number | undefined;
  let amendedModified = false;
  let skippedProtectedHint = "";

  if (input.action === "set_full") {
    if (typeof input.content !== "string") {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: "Error: action='set_full' requires `content` string.",
          charCount: current.length,
          isError: true,
        },
      };
    }
    nextText = normalizeLineEndings(input.content);
    const currentAmendedBody = getNormalizedSectionBody(current, USER_AMENDED_SECTION);
    const nextAmendedBody = getNormalizedSectionBody(nextText, USER_AMENDED_SECTION);
    if (currentAmendedBody !== nextAmendedBody) {
      if (!allowUserAmended) {
        return { kind: "outcome", outcome: userAmendedProtectedError(current.length) };
      }
      amendedModified = true;
    }
  } else if (input.action === "replace_section") {
    const resolvedSection = input.section ? resolveCanonicalHandbookSection(input.section) : undefined;
    if (!resolvedSection) {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: `Error: action='replace_section' requires valid \`section\` (${HANDBOOK_SECTIONS.join(" | ")}).`,
          charCount: current.length,
          isError: true,
        },
      };
    }
    if (resolvedSection === USER_AMENDED_SECTION && !allowUserAmended) {
      return { kind: "outcome", outcome: userAmendedProtectedError(current.length) };
    }
    if (typeof input.content !== "string") {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: "Error: action='replace_section' requires `content` string.",
          charCount: current.length,
          isError: true,
        },
      };
    }
    const parsed = parseHandbookMarkdown(current);
    const bodyLines = trimBlankEdgeLines(normalizeLineEndings(input.content).split("\n"));
    parsed.sections.set(resolvedSection, bodyLines);
    nextText = serializeHandbook(parsed);
    if (resolvedSection === USER_AMENDED_SECTION) {
      amendedModified = true;
    }
  } else if (input.action === "append_item") {
    const resolvedSection = input.section ? resolveCanonicalHandbookSection(input.section) : undefined;
    if (!resolvedSection) {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: `Error: action='append_item' requires valid \`section\` (${HANDBOOK_SECTIONS.join(" | ")}).`,
          charCount: current.length,
          isError: true,
        },
      };
    }
    if (resolvedSection === USER_AMENDED_SECTION && !allowUserAmended) {
      return { kind: "outcome", outcome: userAmendedProtectedError(current.length) };
    }
    const items = typeof input.content === "string" ? formatAppendItemLines(input.content) : [];
    if (items.length === 0) {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: "Error: action='append_item' requires non-empty `content`.",
          charCount: current.length,
          isError: true,
        },
      };
    }
    const parsed = parseHandbookMarkdown(current);
    const existing = trimBlankEdgeLines(parsed.sections.get(resolvedSection) ?? []);
    parsed.sections.set(resolvedSection, [...existing, ...items]);
    nextText = serializeHandbook(parsed);
    if (resolvedSection === USER_AMENDED_SECTION) {
      amendedModified = true;
    }
  } else if (input.action === "remove_item") {
    const needle = input.match?.trim();
    if (!needle) {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: "Error: action='remove_item' requires non-empty `match` substring.",
          charCount: current.length,
          isError: true,
        },
      };
    }
    const resolvedSection = input.section ? resolveCanonicalHandbookSection(input.section) : undefined;
    if (input.section && !resolvedSection) {
      return {
        kind: "outcome",
        outcome: {
          ok: false,
          text: `Error: invalid \`section\` "${input.section}". Expected one of: ${HANDBOOK_SECTIONS.join(", ")}.`,
          charCount: current.length,
          isError: true,
        },
      };
    }
    if (resolvedSection === USER_AMENDED_SECTION && !allowUserAmended) {
      return { kind: "outcome", outcome: userAmendedProtectedError(current.length) };
    }

    const parsed = parseHandbookMarkdown(current);
    const targetSections = resolvedSection
      ? [resolvedSection]
      : parsed.sectionOrder.filter((sec) => allowUserAmended || sec !== USER_AMENDED_SECTION);
    let removed = 0;

    for (const sec of targetSections) {
      const lines = parsed.sections.get(sec) ?? [];
      let removedInSec = 0;
      const kept = lines.filter((line) => {
        if (line.includes(needle)) {
          removed++;
          removedInSec++;
          return false;
        }
        return true;
      });
      if (sec === USER_AMENDED_SECTION && removedInSec > 0) {
        amendedModified = true;
      }
      parsed.sections.set(sec, trimBlankEdgeLines(kept));
    }

    if (!input.section && !allowUserAmended) {
      const amendedLines = parsed.sections.get(USER_AMENDED_SECTION) ?? [];
      if (amendedLines.some((line) => line.includes(needle))) {
        skippedProtectedHint = `; skipped protected "${USER_AMENDED_SECTION}" (ask the user and retry with allowUserAmended: true if intended)`;
      }
    }

    removedCount = removed;
    nextText = serializeHandbook(parsed);
  } else {
    return {
      kind: "outcome",
      outcome: {
        ok: false,
        text: `Error: unsupported handbook_update action "${String(input.action)}".`,
        charCount: current.length,
        isError: true,
      },
    };
  }

  if (nextText.length > MAX_HANDBOOK_CHARS) {
    return {
      kind: "outcome",
      outcome: {
        ok: false,
        text: `Error: HANDBOOK.md exceeds ${MAX_HANDBOOK_CHARS} character limit (would be ${nextText.length} chars; current ${current.length} chars). Trim content before saving.`,
        charCount: nextText.length,
        isError: true,
      },
    };
  }

  const labelSection = input.section
    ? resolveCanonicalHandbookSection(input.section) ?? input.section
    : undefined;
  const label = labelSection ? `${input.action} (${labelSection})` : input.action;
  const commitMessage = amendedModified
    ? `handbook: ${label} [user-authorized]`
    : `handbook: ${label}`;
  return {
    kind: "ready",
    nextText,
    label,
    commitMessage,
    removedCount,
    amendedModified,
    skippedProtectedHint,
  };
}

function finalizeHandbookUpdateOutcome(
  prepared: PreparedHandbookUpdateReady,
  result: { commitSha: string; status?: string; skippedReadOnly?: boolean },
  sessionFile?: string,
): HandbookUpdateOutcome {
  if (result.skippedReadOnly || result.status === "skipped_readonly") {
    return {
      ok: false,
      text: readOnlySecondaryMessage(sessionFile),
      charCount: prepared.nextText.length,
      committed: false,
      isError: true,
    };
  }
  if (!result.commitSha) {
    return {
      ok: false,
      text: `HANDBOOK.md update was not committed (no snapshot commit SHA produced). Retry once write ownership is held.`,
      charCount: prepared.nextText.length,
      committed: false,
      isError: true,
    };
  }

  const commitSha = result.commitSha;
  const extra =
    prepared.removedCount !== undefined
      ? `, removed ${prepared.removedCount} matching line(s)`
      : "";
  const authTag = prepared.amendedModified ? ", user-authorized" : "";
  return {
    ok: true,
    text: `Updated HANDBOOK.md via ${prepared.label} (${prepared.nextText.length}/${MAX_HANDBOOK_CHARS} chars${extra}${authTag}, commit ${commitSha.slice(0, 7)})${prepared.skippedProtectedHint}.`,
    charCount: prepared.nextText.length,
    committed: true,
    removedCount: prepared.removedCount,
    ...(prepared.amendedModified ? { userAuthorized: true } : {}),
  };
}

export function applyHandbookUpdate(
  paths: BranchMemoryPaths,
  input: HandbookUpdateInput,
  leafId?: string | null,
  cache?: HandbookCache,
): HandbookUpdateOutcome {
  const prepared = prepareHandbookUpdate(paths, input);
  if (prepared.kind === "outcome") return prepared.outcome;
  const writable = isSessionWritable(paths.sessionFile);
  const { commitSha } = writeHandbookAndCommit(
    paths,
    prepared.nextText,
    prepared.commitMessage,
    leafId,
    cache,
  );
  return finalizeHandbookUpdateOutcome(
    prepared,
    {
      commitSha,
      status: commitSha ? "committed" : "skipped",
      ...(writable ? {} : { skippedReadOnly: true }),
    },
    paths.sessionFile,
  );
}

/** Async counterpart of `applyHandbookUpdate` committing through the companion-git FIFO queue. */
export async function applyHandbookUpdateAsync(
  paths: BranchMemoryPaths,
  input: HandbookUpdateInput,
  leafId?: string | null,
  cache?: HandbookCache,
): Promise<HandbookUpdateOutcome> {
  const prepared = prepareHandbookUpdate(paths, input);
  if (prepared.kind === "outcome") return prepared.outcome;
  const writeResult = await writeHandbookAndCommitAsync(
    paths,
    prepared.nextText,
    prepared.commitMessage,
    leafId,
    cache,
  );
  return finalizeHandbookUpdateOutcome(prepared, writeResult, paths.sessionFile);
}

export const EMPTY_BRANCH_HANDBOOK_NOTICE =
  `[Branch Handbook] Empty across all ${HANDBOOK_SECTIONS.length} sections (${HANDBOOK_SECTIONS.join(", ")}; max ${MAX_HANDBOOK_CHARS} chars). ${SCHEDULING_POLICY_SECTION}: modify this section with caution. Background reference only—never shift focus from the user's primary task; write directly via \`handbook_update\` (\`replace_section\`/\`append_item\`) without calling \`action="read"\`.`;

/** Build the standalone transient `[Branch Handbook]` UserMessage with hot/cold projection and stable timestamp. */
export function buildTransientHandbookMessage(options: {
  handbookText?: string;
  mountEmptyHandbook?: boolean;
  timestamp?: number;
  todayLocal?: string;
  coldThreshold?: number;
}): UserMessage | undefined {
  const timestamp = options.timestamp ?? 0;

  if (options.handbookText && hasSubstantiveHandbookContent(options.handbookText)) {
    const projected = projectHandbookForContext(options.handbookText, {
      todayLocal: options.todayLocal,
      coldThreshold: options.coldThreshold,
    });
    const patrolHint = buildPatrolHintLine(projected.metadata);
    const lines = [
      "[Branch Handbook]",
      `Full live branch-scoped HANDBOOK.md is mounted below (${options.handbookText.length}/${MAX_HANDBOOK_CHARS} chars). Background reference only—never shift focus from the user's primary task; update directly via \`handbook_update\` (\`replace_section\`/\`append_item\`/\`remove_item\`/\`set_full\`) without calling \`action="read"\` for routine updates (on-demand \`read\` is reserved only for cold-folded \`${EXPLORATION_TRAIL_SECTION}\` details):`,
    ];
    if (patrolHint) {
      lines.push(patrolHint);
    }
    lines.push(projected.text);

    return {
      role: "user",
      content: [{ type: "text", text: lines.join("\n") }],
      timestamp,
    };
  }

  if (
    options.mountEmptyHandbook ||
    (options.handbookText !== undefined && options.mountEmptyHandbook !== false)
  ) {
    return {
      role: "user",
      content: [{ type: "text", text: EMPTY_BRANCH_HANDBOOK_NOTICE }],
      timestamp: 0,
    };
  }

  return undefined;
}

/** Build the standalone transient `[Offline Memory Summary Request]` UserMessage. */
export function buildOfflineSummaryRequestMessage(
  pendingInteraction: InteractionIndexRecord,
  timestamp?: number,
): UserMessage {
  const parsedCreated = Date.parse(pendingInteraction.createdAt);
  const stableTs = timestamp ?? (Number.isFinite(parsedCreated) ? parsedCreated : 0);
  const msg = getMessages();
  const text = [
    msg.offlineSummaryHeader,
    msg.offlineSummaryGuidance(pendingInteraction.interactionId, pendingInteraction.userIntent),
    `<interaction_summary id="${pendingInteraction.interactionId}">${msg.offlineSummaryTagBody}</interaction_summary>`,
  ].join("\n");

  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: stableTs,
  };
}

/** Build separate transient tail UserMessages for `[Branch Handbook]` and `[Offline Memory Summary Request]`. */
export function buildTransientContextMessages(options: {
  handbookText?: string;
  mountEmptyHandbook?: boolean;
  handbookTimestamp?: number;
  todayLocal?: string;
  coldThreshold?: number;
  pendingInteraction?: InteractionIndexRecord;
}): UserMessage[] {
  const out: UserMessage[] = [];
  const handbookMsg = buildTransientHandbookMessage({
    handbookText: options.handbookText,
    mountEmptyHandbook: options.mountEmptyHandbook,
    timestamp: options.handbookTimestamp,
    todayLocal: options.todayLocal,
    coldThreshold: options.coldThreshold,
  });
  if (handbookMsg) {
    out.push(handbookMsg);
  }
  if (options.pendingInteraction) {
    out.push(buildOfflineSummaryRequestMessage(options.pendingInteraction));
  }
  return out;
}

/**
 * Backward-compatible single-message helper: returns the `[Branch Handbook]`
 * transient message (or the standalone summary request if no handbook message
 * applies) without merging the two messages together.
 */
export function buildTransientContextTailMessage(options: {
  handbookText?: string;
  mountEmptyHandbook?: boolean;
  handbookTimestamp?: number;
  todayLocal?: string;
  coldThreshold?: number;
  pendingInteraction?: InteractionIndexRecord;
}): UserMessage | undefined {
  return buildTransientContextMessages(options)[0];
}
