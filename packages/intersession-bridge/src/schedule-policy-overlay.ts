import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ProfilePolicySpec } from "./spi.ts";
import {
  createConfirmModalState,
  handleConfirmModalInput,
  renderConfirmModalLines,
  type ConfirmModalState,
} from "./confirm-modal.ts";
import { getMessages } from "./i18n/index.ts";

export const SCHEDULING_POLICY_SECTION = "Scheduling Policy" as const;
export const HANDBOOK_MAX_CHARS = 10_000;
export const DEFAULT_SCHEDULE_POLICY_TARGET_ID = "__default__";

export const HANDBOOK_SKELETON_SECTIONS = [
  "Tacit Conventions",
  "Active Decisions",
  "Exploration Trail",
  "Open / Suspended Questions",
  "Amended by user",
  SCHEDULING_POLICY_SECTION,
] as const;

/**
 * Zero-role-literal capability predicate selecting valid orchestrator profiles
 * eligible for Scheduling Policy editing/inheritance.
 */
export function isSchedulingPolicyEligibleProfile(
  spec: ProfilePolicySpec | undefined,
): boolean {
  if (!spec) return false;
  return (
    spec.enabled !== false &&
    spec.canSpawnChildren === true &&
    spec.branchMemoryEnabled === true &&
    spec.branchMemoryLight !== true
  );
}

/** Derive `<sessionDir>/<sessionStem>.branch-memory/HANDBOOK.md` from a session `.jsonl` path. */
export function deriveHandbookPath(sessionFile?: string): string | undefined {
  const normalized = sessionFile?.trim();
  if (!normalized) return undefined;
  const withoutExt = normalized.toLowerCase().endsWith(".jsonl")
    ? normalized.slice(0, -".jsonl".length)
    : normalized;
  const stem = basename(withoutExt);
  const dir = dirname(withoutExt);
  if (!stem) return undefined;
  return join(dir, `${stem}.branch-memory`, "HANDBOOK.md");
}

export function buildHandbookSkeleton(policyContent = ""): string {
  const lines: string[] = ["# Branch Handbook", ""];
  for (const section of HANDBOOK_SKELETON_SECTIONS) {
    lines.push(`## ${section}`, "");
    if (section === SCHEDULING_POLICY_SECTION && policyContent.trim()) {
      for (const line of policyContent.replace(/\r\n/g, "\n").split("\n")) {
        lines.push(line);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

function splitEol(text: string): { eol: string; lines: string[] } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { eol, lines: text.split(eol) };
}

function findSectionBounds(
  lines: readonly string[],
  section: string,
): { headingIndex: number; bodyStart: number; bodyEnd: number } | undefined {
  const headingRe = new RegExp(`^##\\s+${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
  const anyHeadingRe = /^##\s+/;
  const headingIndex = lines.findIndex((line) => headingRe.test(line.trimEnd()));
  if (headingIndex < 0) return undefined;
  let bodyEnd = lines.length;
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    if (anyHeadingRe.test(lines[i]!)) {
      bodyEnd = i;
      break;
    }
  }
  return { headingIndex, bodyStart: headingIndex + 1, bodyEnd };
}

/** Extract the Scheduling Policy section body without modifying other sections. */
export function extractHandbookSectionBody(text: string | undefined): string {
  if (!text) return "";
  const { lines } = splitEol(text);
  const bounds = findSectionBounds(lines, SCHEDULING_POLICY_SECTION);
  if (!bounds) return "";
  const body = lines.slice(bounds.bodyStart, bounds.bodyEnd);
  return body.join("\n").replace(/^\n+|\n+$/g, "");
}

/**
 * Replace or append the Scheduling Policy section while preserving every other
 * section (including protected `Amended by user`) byte-for-byte.
 */
export function replaceHandbookSectionBody(
  existingText: string | undefined,
  content: string,
): string {
  const normalizedContent = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!existingText || !existingText.trim()) {
    return buildHandbookSkeleton(normalizedContent);
  }
  const { eol, lines } = splitEol(existingText);
  const bodyLines = normalizedContent.length > 0 ? normalizedContent.split("\n") : [];
  const bounds = findSectionBounds(lines, SCHEDULING_POLICY_SECTION);
  let nextLines: string[];
  if (bounds) {
    const before = lines.slice(0, bounds.bodyStart);
    const after = lines.slice(bounds.bodyEnd);
    const inserted = ["", ...bodyLines, ""];
    nextLines = [...before, ...inserted, ...after];
    // Collapse an accidental double blank line right before the next heading.
    const nextHeading = bounds.bodyStart + inserted.length;
    if (after.length > 0 && nextLines[nextHeading] === "" && nextLines[nextHeading - 1] === "") {
      nextLines.splice(nextHeading, 1);
    }
  } else {
    const trimmedTail = [...lines];
    while (trimmedTail.length > 0 && trimmedTail[trimmedTail.length - 1] === "") trimmedTail.pop();
    nextLines = [
      ...trimmedTail,
      "",
      `## ${SCHEDULING_POLICY_SECTION}`,
      "",
      ...bodyLines,
      "",
    ];
  }
  return nextLines.join(eol);
}

export function readSchedulingPolicyFromDisk(handbookPath: string): string {
  if (!existsSync(handbookPath)) return "";
  try {
    return extractHandbookSectionBody(readFileSync(handbookPath, "utf8"));
  } catch {
    return "";
  }
}

export type WriteSchedulePolicyResult =
  | { ok: true; path: string; charCount: number }
  | { ok: false; error: string };

export function writeSchedulingPolicyToDisk(
  handbookPath: string,
  content: string,
): WriteSchedulePolicyResult {
  const existing = existsSync(handbookPath) ? readFileSync(handbookPath, "utf8") : undefined;
  const next = replaceHandbookSectionBody(existing, content);
  if (next.length > HANDBOOK_MAX_CHARS) {
    return {
      ok: false,
      error: getMessages().schedulePolicy.charLimitError(next.length, HANDBOOK_MAX_CHARS),
    };
  }
  try {
    mkdirSync(dirname(handbookPath), { recursive: true });
    const tmp = `${handbookPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmp, next, "utf8");
    try {
      // Atomic rename where supported; fall back to direct write on Windows locks.
      renameSync(tmp, handbookPath);
    } catch {
      writeFileSync(handbookPath, next, "utf8");
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Best-effort temp cleanup.
      }
    }
    return { ok: true, path: handbookPath, charCount: next.length };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface SchedulePolicyWorkerCandidate {
  name: string;
  profile: string;
  parent?: string;
  status?: string;
  lifecycle?: string;
  sessionFile?: string;
}

/**
 * Select valid orchestrator workers for Scheduling Policy: online + offline(suspended),
 * excluding discarded/retired and any profile failing the zero-role-literal capability predicate.
 */
export function selectSchedulePolicyWorkers(
  workers: readonly SchedulePolicyWorkerCandidate[],
  profiles: Record<string, ProfilePolicySpec | undefined>,
): SchedulePolicyWorkerCandidate[] {
  const selected: SchedulePolicyWorkerCandidate[] = [];
  for (const worker of workers) {
    const spec = profiles[worker.profile];
    if (!isSchedulingPolicyEligibleProfile(spec)) continue;
    const lifecycle = worker.lifecycle as string | undefined;
    if (lifecycle === "discarded" || lifecycle === "retired") continue;
    selected.push(worker);
  }
  return selected;
}

export interface SchedulePolicyTarget {
  /** Worker name. */
  id: string;
  profile: string;
  parent?: string;
  status?: string;
  lifecycle?: string;
  /** Resolved HANDBOOK.md path (undefined when sessionFile is unavailable). */
  handbookPath?: string;
  content: string;
}

export interface SchedulePolicyData {
  defaultTemplate: string;
  targets: readonly SchedulePolicyTarget[];
  canWrite: boolean;
}

export interface SchedulePolicyActionResult {
  ok: boolean;
  message: string;
}

export interface SchedulePolicyOverlayOptions {
  tui: Pick<TUI, "requestRender">;
  theme: Theme;
  getData: () => SchedulePolicyData;
  onSaveDefault: (text: string) => Promise<SchedulePolicyActionResult> | SchedulePolicyActionResult;
  onSaveWorker: (
    workerName: string,
    text: string,
  ) => Promise<SchedulePolicyActionResult> | SchedulePolicyActionResult;
  onOverwriteWorkers: (
    workerNames: readonly string[],
    text: string,
  ) => Promise<SchedulePolicyActionResult> | SchedulePolicyActionResult;
  done: () => void;
}

interface TabState {
  id: string;
  kind: "default" | "worker";
  workerName?: string;
  profile?: string;
  parent?: string;
  baseline: string;
  lines: string[];
  cursorLine: number;
  cursorCol: number;
  scrollOffset: number;
}

type PendingConfirmAction =
  | { kind: "switchTab"; targetIndex: number }
  | { kind: "exit" }
  | { kind: "overwriteAll" }
  | { kind: "overwriteSiblings" };

const LOCK_MASK = 64 | 128;
const ALT_MODIFIERS = 2;
const ALT_SHIFT_MODIFIERS = 1 | 2;
const CTRL_SHIFT_MODIFIERS = 1 | 4;

function modValueMatches(modValue: number, expected: number): boolean {
  return ((modValue - 1) & ~LOCK_MASK) === expected;
}

function parseCsiU(data: string): { cp: number; modValue: number } | undefined {
  const match = /^\u001b\[(\d+)(?::\d+)?(?::\d+)?;(\d+)(?::\d+)?u$/.exec(data);
  if (!match) return undefined;
  return { cp: Number(match[1]), modValue: Number(match[2]) };
}

function parseModifyOtherKeys(data: string): { modValue: number; cp: number } | undefined {
  const match = /^\u001b\[27;(\d+);(\d+)~$/.exec(data);
  if (!match) return undefined;
  return { modValue: Number(match[1]), cp: Number(match[2]) };
}

/** Match Alt+<letter> (no Shift) strictly, rejecting Alt+Shift+<letter>. */
export function matchesAltOnlyLetter(data: string, letter: string): boolean {
  const lower = letter.toLowerCase();
  const upper = lower.toUpperCase();
  if (data === `\u001b${lower}`) return true;
  const csiU = parseCsiU(data);
  if (csiU) {
    return (
      modValueMatches(csiU.modValue, ALT_MODIFIERS) &&
      (csiU.cp === lower.charCodeAt(0) || csiU.cp === upper.charCodeAt(0))
    );
  }
  const other = parseModifyOtherKeys(data);
  if (other) {
    return (
      modValueMatches(other.modValue, ALT_MODIFIERS) &&
      (other.cp === lower.charCodeAt(0) || other.cp === upper.charCodeAt(0))
    );
  }
  return false;
}

/** Match Alt+Shift+<letter> strictly (legacy uppercase ESC sequence, CSI-u, modifyOtherKeys). */
export function matchesAltShiftLetter(data: string, letter: string): boolean {
  const lower = letter.toLowerCase();
  const upper = lower.toUpperCase();
  if (data === `\u001b${upper}`) return true;
  const csiU = parseCsiU(data);
  if (csiU) {
    return (
      modValueMatches(csiU.modValue, ALT_SHIFT_MODIFIERS) &&
      (csiU.cp === lower.charCodeAt(0) || csiU.cp === upper.charCodeAt(0))
    );
  }
  const other = parseModifyOtherKeys(data);
  if (other) {
    return (
      modValueMatches(other.modValue, ALT_SHIFT_MODIFIERS) &&
      (other.cp === lower.charCodeAt(0) || other.cp === upper.charCodeAt(0))
    );
  }
  return false;
}

/** Match Ctrl+S / Alt+S (save current target). */
export function matchesScheduleSaveKey(data: string): boolean {
  if (data === "\u0013") return true;
  const csiU = parseCsiU(data);
  if (csiU) {
    const isS = csiU.cp === 115 || csiU.cp === 83;
    if (isS && modValueMatches(csiU.modValue, 4)) return true; // Ctrl only
  }
  return matchesAltOnlyLetter(data, "s");
}

/** Match Ctrl+Shift+S / Alt+Shift+S (overwrite siblings or all from default template). */
export function matchesScheduleOverwriteSiblingsKey(data: string): boolean {
  const csiU = parseCsiU(data);
  if (csiU) {
    const isS = csiU.cp === 115 || csiU.cp === 83;
    if (isS && modValueMatches(csiU.modValue, CTRL_SHIFT_MODIFIERS)) return true;
  }
  const other = parseModifyOtherKeys(data);
  if (other) {
    const isS = other.cp === 115 || other.cp === 83;
    if (isS && modValueMatches(other.modValue, CTRL_SHIFT_MODIFIERS)) return true;
  }
  return matchesAltShiftLetter(data, "s");
}

/** Match Ctrl+Shift+A / Alt+Shift+A (overwrite all eligible orchestrators). */
export function matchesScheduleOverwriteAllKey(data: string): boolean {
  const csiU = parseCsiU(data);
  if (csiU) {
    const isA = csiU.cp === 97 || csiU.cp === 65;
    if (isA && modValueMatches(csiU.modValue, CTRL_SHIFT_MODIFIERS)) return true;
  }
  const other = parseModifyOtherKeys(data);
  if (other) {
    const isA = other.cp === 97 || other.cp === 65;
    if (isA && modValueMatches(other.modValue, CTRL_SHIFT_MODIFIERS)) return true;
  }
  return matchesAltShiftLetter(data, "a");
}

function matchesAltArrow(data: string, dir: "left" | "right"): boolean {
  const seqs =
    dir === "left"
      ? new Set(["\u001b[1;3D", "\u001b[1;3:1D"])
      : new Set(["\u001b[1;3C", "\u001b[1;3:1C"]);
  return seqs.has(data);
}

export class SchedulePolicyOverlay implements Component, Focusable {
  private data: SchedulePolicyData;
  private tabs: TabState[] = [];
  private tabIndex = 0;
  private statusMessage = "";
  private busy = false;
  private confirmModal: ConfirmModalState | undefined;
  private pendingConfirm: PendingConfirmAction | undefined;
  private disposed = false;
  private doneCalled = false;
  private _focused = false;

  constructor(private readonly options: SchedulePolicyOverlayOptions) {
    this.data = options.getData();
    this.tabs = this.buildTabs(this.data);
  }

  private buildTabs(data: SchedulePolicyData): TabState[] {
    const msgs = getMessages().schedulePolicy;
    const toTab = (
      id: string,
      kind: "default" | "worker",
      baseline: string,
      worker?: SchedulePolicyTarget,
    ): TabState => {
      const lines = baseline.split("\n");
      return {
        id,
        kind,
        ...(worker ? { workerName: worker.id, profile: worker.profile, parent: worker.parent } : {}),
        baseline,
        lines,
        cursorLine: 0,
        cursorCol: 0,
        scrollOffset: 0,
      };
    };
    const tabs: TabState[] = [
      toTab(DEFAULT_SCHEDULE_POLICY_TARGET_ID, "default", data.defaultTemplate),
    ];
    for (const target of data.targets) {
      tabs.push(toTab(target.id, "worker", target.content, target));
    }
    // Preserve current tab selection by id across data refreshes.
    const current = this.tabs[this.tabIndex];
    if (current) {
      const idx = tabs.findIndex((tab) => tab.id === current.id);
      if (idx >= 0) {
        tabs[idx]!.lines = current.lines;
        tabs[idx]!.cursorLine = current.cursorLine;
        tabs[idx]!.cursorCol = current.cursorCol;
        tabs[idx]!.scrollOffset = current.scrollOffset;
        // Keep baseline only if content unchanged on disk? Refresh baseline on reload.
        this.tabIndex = idx;
      }
    }
    void msgs;
    return tabs;
  }

  private refreshData(): void {
    this.data = this.options.getData();
    this.tabs = this.buildTabs(this.data);
  }

  private currentTab(): TabState | undefined {
    return this.tabs[this.tabIndex];
  }

  private currentText(tab = this.currentTab()): string {
    return tab ? tab.lines.join("\n") : "";
  }

  private isDirty(tab = this.currentTab()): boolean {
    return Boolean(tab && this.currentText(tab) !== tab.baseline);
  }

  private finish(): void {
    if (this.doneCalled) return;
    this.doneCalled = true;
    this.options.done();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    const next = Boolean(value);
    if (this._focused === next) return;
    this._focused = next;
    this.invalidate();
  }

  invalidate(): void {
    this.options.tui.requestRender();
  }

  private requestClose(): void {
    if (this.busy) return;
    if (this.isDirty()) {
      const msgs = getMessages().schedulePolicy;
      this.confirmModal = createConfirmModalState(msgs.unsavedTitle, msgs.unsavedExitSummary);
      this.pendingConfirm = { kind: "exit" };
      this.invalidate();
      return;
    }
    this.finish();
  }

  private requestSwitchTab(targetIndex: number): void {
    if (this.busy) return;
    const clamped = Math.max(0, Math.min(this.tabs.length - 1, targetIndex));
    if (clamped === this.tabIndex) return;
    if (this.isDirty()) {
      const msgs = getMessages().schedulePolicy;
      this.confirmModal = createConfirmModalState(msgs.unsavedTitle, msgs.unsavedSwitchSummary);
      this.pendingConfirm = { kind: "switchTab", targetIndex: clamped };
      this.invalidate();
      return;
    }
    this.tabIndex = clamped;
    this.statusMessage = "";
    this.invalidate();
  }

  private async saveDefaultTemplate(): Promise<void> {
    const tab = this.currentTab();
    if (!tab || tab.kind !== "default") return;
    if (!this.data.canWrite) {
      this.statusMessage = getMessages().schedulePolicy.readOnly;
      this.invalidate();
      return;
    }
    const text = this.currentText(tab);
    if (text.length > HANDBOOK_MAX_CHARS) {
      this.statusMessage = getMessages().schedulePolicy.charLimitError(text.length, HANDBOOK_MAX_CHARS);
      this.invalidate();
      return;
    }
    this.busy = true;
    this.invalidate();
    try {
      const result = await this.options.onSaveDefault(text);
      this.statusMessage = result.message;
      if (result.ok) {
        tab.baseline = text;
        this.refreshData();
      }
    } catch (error) {
      this.statusMessage = error instanceof Error ? error.message : String(error);
    }
    this.busy = false;
    this.invalidate();
  }

  private async saveCurrentWorker(): Promise<void> {
    const tab = this.currentTab();
    if (!tab || tab.kind !== "worker" || !tab.workerName) return;
    if (!this.data.canWrite) {
      this.statusMessage = getMessages().schedulePolicy.readOnly;
      this.invalidate();
      return;
    }
    const text = this.currentText(tab);
    if (text.length > HANDBOOK_MAX_CHARS) {
      this.statusMessage = getMessages().schedulePolicy.charLimitError(text.length, HANDBOOK_MAX_CHARS);
      this.invalidate();
      return;
    }
    this.busy = true;
    this.invalidate();
    try {
      const result = await this.options.onSaveWorker(tab.workerName, text);
      this.statusMessage = result.message;
      if (result.ok) {
        tab.baseline = text;
        this.refreshData();
      }
    } catch (error) {
      this.statusMessage = error instanceof Error ? error.message : String(error);
    }
    this.busy = false;
    this.invalidate();
  }

  private requestOverwrite(kind: "overwriteAll" | "overwriteSiblings"): void {
    if (!this.data.canWrite) {
      this.statusMessage = getMessages().schedulePolicy.readOnly;
      this.invalidate();
      return;
    }
    const tab = this.currentTab();
    if (!tab) return;
    const msgs = getMessages().schedulePolicy;
    const isDefault = tab.kind === "default";
    const title = isDefault ? msgs.overwriteAllTitle : kind === "overwriteAll" ? msgs.overwriteAllTitle : msgs.overwriteSiblingsTitle;
    const summary = isDefault
      ? msgs.overwriteAllSummary
      : kind === "overwriteAll"
        ? msgs.overwriteAllSummary
        : msgs.overwriteSiblingsSummary;
    this.confirmModal = createConfirmModalState(title, summary);
    this.pendingConfirm = { kind: isDefault ? "overwriteAll" : kind };
    this.invalidate();
  }

  private resolveConfirmTargets(action: PendingConfirmAction): string[] {
    const tab = this.currentTab();
    if (!tab) return [];
    if (action.kind === "overwriteAll" || (tab.kind === "default" && action.kind === "overwriteSiblings")) {
      return this.data.targets.map((target) => target.id);
    }
    if (action.kind === "overwriteSiblings" && tab.kind === "worker") {
      return this.data.targets
        .filter((target) => (target.parent ?? "") === (tab.parent ?? ""))
        .map((target) => target.id);
    }
    return [];
  }

  private async executePendingConfirm(): Promise<void> {
    const action = this.pendingConfirm;
    this.pendingConfirm = undefined;
    if (!action) return;
    if (action.kind === "exit") {
      this.finish();
      return;
    }
    if (action.kind === "switchTab") {
      // M10.15 U3-A P1-2: discarding unsaved edits restores the original tab draft to baseline
      // before switching, so the discarded draft never resurfaces on the old tab.
      const previous = this.currentTab();
      if (previous) {
        previous.lines = previous.baseline.split("\n");
        previous.cursorLine = 0;
        previous.cursorCol = 0;
        previous.scrollOffset = 0;
      }
      this.tabIndex = Math.max(0, Math.min(this.tabs.length - 1, action.targetIndex));
      this.statusMessage = "";
      this.invalidate();
      return;
    }
    const tab = this.currentTab();
    if (!tab) return;
    const text = this.currentText(tab);
    if (text.length > HANDBOOK_MAX_CHARS) {
      this.statusMessage = getMessages().schedulePolicy.charLimitError(text.length, HANDBOOK_MAX_CHARS);
      this.invalidate();
      return;
    }
    const targets = this.resolveConfirmTargets(action);
    if (targets.length === 0) {
      this.statusMessage = getMessages().schedulePolicy.noTargets;
      this.invalidate();
      return;
    }
    this.busy = true;
    this.invalidate();
    try {
      const result = await this.options.onOverwriteWorkers(targets, text);
      this.statusMessage = result.message;
      if (result.ok) {
        // M10.15 U3-A P2-2: on partial failure keep the dirty marker unless the
        // current tab's own target was confirmed written.
        const currentWritten = tab.kind !== "worker" || targets.includes(tab.id);
        if (currentWritten) tab.baseline = text;
        if (tab.kind === "default") {
          // Also refresh the default template baseline after overwrite.
          this.refreshData();
        } else {
          this.refreshData();
        }
      }
    } catch (error) {
      this.statusMessage = error instanceof Error ? error.message : String(error);
    }
    this.busy = false;
    this.invalidate();
  }

  handleInput(data: string): void {
    if (this.confirmModal) {
      const result = handleConfirmModalInput(data, this.confirmModal);
      if (result === "cancel") {
        this.confirmModal = undefined;
        this.pendingConfirm = undefined;
        this.invalidate();
        return;
      }
      if (result === "confirm") {
        this.confirmModal = undefined;
        void this.executePendingConfirm();
        return;
      }
      this.invalidate();
      return;
    }
    if (this.busy) return;
    // Ignore SGR / X10 mouse frames.
    if (/^\u001b\[[<>]?[0-9;?]*[mM]/.test(data)) return;
    if (data === "\u001b" || matchesKey(data, "escape")) {
      this.requestClose();
      return;
    }
    if (data === "\t" || matchesKey(data, "tab")) {
      this.requestSwitchTab(this.tabIndex + 1);
      return;
    }
    if (data === "\u001b[Z" || matchesKey(data, "shift+tab")) {
      this.requestSwitchTab(this.tabIndex - 1);
      return;
    }
    if (matchesAltArrow(data, "right")) {
      this.requestSwitchTab(this.tabIndex + 1);
      return;
    }
    if (matchesAltArrow(data, "left")) {
      this.requestSwitchTab(this.tabIndex - 1);
      return;
    }
    if (matchesScheduleSaveKey(data)) {
      const tab = this.currentTab();
      if (tab?.kind === "default") void this.saveDefaultTemplate();
      else void this.saveCurrentWorker();
      return;
    }
    if (matchesScheduleOverwriteSiblingsKey(data)) {
      this.requestOverwrite("overwriteSiblings");
      return;
    }
    if (matchesScheduleOverwriteAllKey(data)) {
      this.requestOverwrite("overwriteAll");
      return;
    }
    const tab = this.currentTab();
    if (!tab) return;
    if (matchesKey(data, "up") || data === "\u001b[A") {
      tab.cursorLine = Math.max(0, tab.cursorLine - 1);
      const line = tab.lines[tab.cursorLine] ?? "";
      tab.cursorCol = Math.min(tab.cursorCol, line.length);
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (matchesKey(data, "down") || data === "\u001b[B") {
      tab.cursorLine = Math.min(tab.lines.length - 1, tab.cursorLine + 1);
      const line = tab.lines[tab.cursorLine] ?? "";
      tab.cursorCol = Math.min(tab.cursorCol, line.length);
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (matchesKey(data, "left") || data === "\u001b[D") {
      if (tab.cursorCol > 0) tab.cursorCol -= 1;
      else if (tab.cursorLine > 0) {
        tab.cursorLine -= 1;
        tab.cursorCol = (tab.lines[tab.cursorLine] ?? "").length;
      }
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (matchesKey(data, "right") || data === "\u001b[C") {
      const line = tab.lines[tab.cursorLine] ?? "";
      if (tab.cursorCol < line.length) tab.cursorCol += 1;
      else if (tab.cursorLine < tab.lines.length - 1) {
        tab.cursorLine += 1;
        tab.cursorCol = 0;
      }
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (matchesKey(data, "home")) {
      tab.cursorCol = 0;
      this.invalidate();
      return;
    }
    if (matchesKey(data, "end")) {
      tab.cursorCol = (tab.lines[tab.cursorLine] ?? "").length;
      this.invalidate();
      return;
    }
    if (matchesKey(data, "pageUp")) {
      tab.cursorLine = Math.max(0, tab.cursorLine - 8);
      tab.scrollOffset = Math.max(0, tab.scrollOffset - 8);
      tab.cursorCol = Math.min(tab.cursorCol, (tab.lines[tab.cursorLine] ?? "").length);
      this.invalidate();
      return;
    }
    if (matchesKey(data, "pageDown")) {
      tab.cursorLine = Math.min(tab.lines.length - 1, tab.cursorLine + 8);
      tab.scrollOffset += 8;
      tab.cursorCol = Math.min(tab.cursorCol, (tab.lines[tab.cursorLine] ?? "").length);
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (data === "\r" || data === "\n" || matchesKey(data, "enter") || matchesKey(data, "return")) {
      const line = tab.lines[tab.cursorLine] ?? "";
      const before = line.slice(0, tab.cursorCol);
      const after = line.slice(tab.cursorCol);
      tab.lines.splice(tab.cursorLine, 1, before, after);
      tab.cursorLine += 1;
      tab.cursorCol = 0;
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (data === "\u007f" || data === "\b") {
      const line = tab.lines[tab.cursorLine] ?? "";
      if (tab.cursorCol > 0) {
        tab.lines[tab.cursorLine] = `${line.slice(0, tab.cursorCol - 1)}${line.slice(tab.cursorCol)}`;
        tab.cursorCol -= 1;
      } else if (tab.cursorLine > 0) {
        const prev = tab.lines[tab.cursorLine - 1] ?? "";
        tab.lines.splice(tab.cursorLine - 1, 2, `${prev}${line}`);
        tab.cursorLine -= 1;
        tab.cursorCol = prev.length;
      }
      this.ensureCursorVisible(tab);
      this.invalidate();
      return;
    }
    if (data === "\u001b[3~") {
      // Delete key
      const line = tab.lines[tab.cursorLine] ?? "";
      if (tab.cursorCol < line.length) {
        tab.lines[tab.cursorLine] = `${line.slice(0, tab.cursorCol)}${line.slice(tab.cursorCol + 1)}`;
      } else if (tab.cursorLine < tab.lines.length - 1) {
        const next = tab.lines[tab.cursorLine + 1] ?? "";
        tab.lines.splice(tab.cursorLine, 2, `${line}${next}`);
      }
      this.invalidate();
      return;
    }
    if (data.length > 0 && data >= " " && data !== "\u007f" && !data.startsWith("\u001b")) {
      const line = tab.lines[tab.cursorLine] ?? "";
      tab.lines[tab.cursorLine] = `${line.slice(0, tab.cursorCol)}${data}${line.slice(tab.cursorCol)}`;
      tab.cursorCol += data.length;
      this.invalidate();
    }
  }

  private ensureCursorVisible(tab: TabState, viewport = 10): void {
    tab.cursorLine = Math.max(0, Math.min(tab.cursorLine, tab.lines.length - 1));
    if (tab.cursorLine < tab.scrollOffset) tab.scrollOffset = tab.cursorLine;
    if (tab.cursorLine >= tab.scrollOffset + viewport) {
      tab.scrollOffset = tab.cursorLine - viewport + 1;
    }
    tab.scrollOffset = Math.max(0, Math.min(tab.scrollOffset, Math.max(0, tab.lines.length - viewport)));
  }

  render(width: number): string[] {
    if (this.confirmModal) {
      return renderConfirmModalLines(this.confirmModal, width, this.options.theme);
    }
    const theme = this.options.theme;
    const msgs = getMessages().schedulePolicy;
    if (width <= 4) return [" ".repeat(Math.max(0, width))];
    const inner = width - 2;
    const contentWidth = width - 4;
    const corner = (left: string, right: string) =>
      theme.fg("borderAccent", `${left}${"─".repeat(inner)}${right}`);
    const frame = (raw: string): string => {
      const text = raw.replace(/[\r\n]+/g, " ");
      const fitted = truncateToWidth(text, contentWidth, "…", false);
      const pad = Math.max(0, contentWidth - visibleWidth(fitted));
      return `${theme.fg("borderAccent", "│")} ${fitted}${" ".repeat(pad)} ${theme.fg("borderAccent", "│")}`;
    };
    const rows: string[] = [corner("╭", "╮")];
    const tab = this.currentTab();
    if (!tab) {
      rows.push(frame(theme.fg("muted", msgs.noTargets)));
      rows.push(corner("╰", "╯"));
      return rows;
    }
    const dirty = this.isDirty(tab);
    const title = tab.kind === "default"
      ? msgs.defaultTemplateTitle
      : msgs.workerTitle(tab.workerName ?? tab.id, tab.profile ?? "");
    const dirtyLabel = dirty ? ` · ${msgs.unsavedBadge}` : "";
    rows.push(frame(theme.bold(theme.fg("toolTitle", title)) + theme.fg("warning", dirtyLabel)));

    // Slot 0 + orchestrator tab strip.
    const tabLabels = this.tabs.map((item, idx) => {
      const label = item.kind === "default" ? msgs.defaultTemplateTab : item.id;
      const itemDirty = this.currentText(item) !== item.baseline ? " *" : "";
      const text = `${label}${itemDirty}`;
      return idx === this.tabIndex
        ? theme.bold(theme.fg("accent", `[${text}]`))
        : theme.fg("muted", text);
    });
    const strip = tabLabels.join(" ");
    rows.push(frame(`${strip}`));
    rows.push(frame(theme.fg("dim", msgs.tabHint)));
    rows.push(corner("├", "┤"));

    const viewport = 10;
    this.ensureCursorVisible(tab, viewport);
    const visibleLines = tab.lines.slice(tab.scrollOffset, tab.scrollOffset + viewport);
    for (let i = 0; i < viewport; i += 1) {
      const lineIndex = tab.scrollOffset + i;
      const raw = visibleLines[i];
      if (raw === undefined) {
        rows.push(frame(""));
        continue;
      }
      const lineNo = `${String(lineIndex + 1).padStart(2, " ")} `;
      if (lineIndex === tab.cursorLine) {
        const col = Math.max(0, Math.min(tab.cursorCol, raw.length));
        const withCursor = `${raw.slice(0, col)}▏${raw.slice(col)}`;
        rows.push(frame(`${theme.fg("accent", lineNo)}${theme.fg("toolTitle", withCursor)}`));
      } else {
        rows.push(frame(`${theme.fg("dim", lineNo)}${raw}`));
      }
    }
    rows.push(corner("├", "┤"));
    const hint = tab.kind === "default"
      ? msgs.defaultShortcutHint
      : msgs.workerShortcutHint;
    rows.push(frame(theme.fg("dim", hint)));
    const status = this.busy
      ? msgs.saving
      : this.statusMessage || (dirty ? msgs.unsavedHint : msgs.savedHint);
    rows.push(frame(status));
    rows.push(corner("╰", "╯"));
    return rows;
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.finish();
    }
  }
}
