import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractMessageRecord } from "./record-guards.ts";
import { getMessages } from "./i18n/index.ts";
import { WORKING_MEMORY_HIGH_WATER_TOKENS } from "./outline.ts";
import { messageIdentitySignature } from "./message-identity.ts";
import {
  isExternalUserMessage,
  isSyntheticUserMessage,
} from "./tool-retention.ts";
import {
  analyzeBranch,
  findActiveTaskStartSlotIndex,
  findArchivableTasks,
  isSlotProtected,
} from "./tree-analysis.ts";
import { validateAndNormalizeCommitRanges } from "./fold-engine.ts";
import { readBranchMemoryInteractionRange } from "./task-archive.ts";
import type {
  BranchAnalysis,
  CommitRangeInput,
  ContextSlot,
  PersistedPhaseState,
  PhaseStateSnapshot,
  ToolRetentionOptions,
  WorkPhase,
} from "./types.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

/** Branch customType for persisted three-phase state (never enters LLM context directly). */
export const SELF_PHASE_STATE_CUSTOM_TYPE = "self-phase-state";

/** Prefix of the ephemeral tail [Phase Status] HUD message. */
export const PHASE_STATUS_HUD_PREFIX = "[Phase Status";

/** Label prefix for self-context-fold ranges written by phase_transition. */
export const PHASE_REPLACEMENT_LABEL_PREFIX = "phase-replacement:";

/** Minimum visible character count for a closed view node to be indexed as heavy in the HUD. */
export const PHASE_HEAVY_NODE_MIN_CHARS = 8_000;

/** Maximum number of heavy closed nodes listed in the [Phase Status] HUD. */
export const PHASE_HEAVY_NODE_MAX_ITEMS = 5;

/** One heavy closed view node surfaced in the [Phase Status] HUD. */
export interface PhaseHeavyNodeInfo {
  node: number;
  toolName: string;
  chars: number;
  estimatedTokens: number;
}

/** The only three allowed work phases. */
export const WORK_PHASES: readonly WorkPhase[] = Object.freeze([
  "reflect_plan",
  "execute",
  "verify",
]);

export function isWorkPhase(value: unknown): value is WorkPhase {
  return typeof value === "string" && (WORK_PHASES as readonly string[]).includes(value);
}

/**
 * M10.7 capability switch (zero role-literal checks):
 * - env.PI_CONTEXT_PHASE_CONTROL non-empty string -> `=== "1"`
 * - otherwise fallback to `options?.contextPhaseControl === true` (default false).
 */
export function isContextPhaseControlEnabled(
  options?: { contextPhaseControl?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PI_CONTEXT_PHASE_CONTROL;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim() === "1";
  }
  return options?.contextPhaseControl === true;
}

/** Exact value shape cached per view node number (#1..#N). */
export interface PhaseViewNodeInfo {
  startEntryId: string;
  endEntryId: string;
  entryIds: string[];
  protected?: boolean;
  protectReason?: string;
}

/** Internal group metadata used to build labels and validate replacements. */
export interface PhaseViewNodeGroup {
  node: number;
  startSlotIndex: number;
  endSlotIndex: number;
  isFold: boolean;
  info: PhaseViewNodeInfo;
}

export interface PhaseNodeBuildOptions extends ToolRetentionOptions {
  protectedTailSteps?: number;
}

function isSlotInsideFold(analysis: BranchAnalysis, slotIndex: number): boolean {
  return analysis.effectiveRanges.some(
    (range) => slotIndex >= range.startIndex && slotIndex <= range.endIndex,
  );
}

function slotProtectionReason(
  analysis: BranchAnalysis,
  slotIndex: number,
  activeStartSlotIndex: number,
): string | undefined {
  const slot = analysis.slots[slotIndex];
  if (!slot) return "missing slot";
  if (slot.isSystemEntry) return "system entry";
  if (slotIndex === activeStartSlotIndex) return "active task goal header";
  if (slot.atomicSpan && !slot.atomicSpan.closed) return "unclosed tool call span";
  if (isSlotProtected(analysis, slotIndex) || slotIndex >= analysis.protectedFromIndex) {
    return "protected active-turn tail";
  }
  return undefined;
}

function summarizeSlotGroupProtection(
  analysis: BranchAnalysis,
  startSlotIndex: number,
  endSlotIndex: number,
  activeStartSlotIndex: number,
): { protected?: boolean; protectReason?: string } {
  for (let i = startSlotIndex; i <= endSlotIndex; i++) {
    const reason = slotProtectionReason(analysis, i, activeStartSlotIndex);
    if (reason) return { protected: true, protectReason: reason };
  }
  return {};
}

/**
 * Deterministically group branch slots into closed view nodes from #1 upward.
 * - Folded slices collapse into a single replacement node per active fold.
 * - Atomic `[assistant(toolCall) + all paired toolResults]` spans stay one node and are never split.
 * - System entries, non-context entries, and unclosed tool spans are excluded from numbering.
 * - Active task goal header and protected tail nodes are marked `protected: true` so replacements skip them.
 */
export function computePhaseNodeGroups(
  analysis: BranchAnalysis,
  options?: PhaseNodeBuildOptions,
): PhaseViewNodeGroup[] {
  const slots = analysis.slots;
  const foldByStart = new Map<number, (typeof analysis.effectiveRanges)[number]>();
  for (const range of analysis.effectiveRanges) foldByStart.set(range.startIndex, range);
  const activeStartSlotIndex = findActiveTaskStartSlotIndex(slots, options);

  const groups: PhaseViewNodeGroup[] = [];
  const pushGroup = (
    startSlotIndex: number,
    endSlotIndex: number,
    isFold: boolean,
    startEntryId: string,
    endEntryId: string,
  ): void => {
    const entryIds: string[] = [];
    for (let i = startSlotIndex; i <= endSlotIndex; i++) {
      const s = slots[i];
      if (s && !s.isSystemEntry) entryIds.push(s.entry.id);
    }
    const prot = summarizeSlotGroupProtection(
      analysis,
      startSlotIndex,
      endSlotIndex,
      activeStartSlotIndex,
    );
    const info: PhaseViewNodeInfo = {
      startEntryId,
      endEntryId,
      entryIds,
      ...(prot.protected ? { protected: true, protectReason: prot.protectReason } : {}),
    };
    groups.push({
      node: groups.length + 1,
      startSlotIndex,
      endSlotIndex,
      isFold,
      info,
    });
  };

  let i = 0;
  while (i < slots.length) {
    const fold = foldByStart.get(i);
    if (fold) {
      pushGroup(fold.startIndex, fold.endIndex, true, fold.startId, fold.endId);
      i = fold.endIndex + 1;
      continue;
    }
    if (isSlotInsideFold(analysis, i)) {
      i++;
      continue;
    }
    const slot = slots[i]!;
    if (slot.isSystemEntry || slot.visibleMessages.length === 0) {
      i++;
      continue;
    }
    if (slot.atomicSpan) {
      if (slot.atomicSpan.startIndex !== i) {
        i++;
        continue;
      }
      const span = slot.atomicSpan;
      if (!span.closed) {
        i = span.endIndex + 1;
        continue;
      }
      let crossesFold = false;
      for (let k = span.startIndex; k <= span.endIndex; k++) {
        if (isSlotInsideFold(analysis, k)) {
          crossesFold = true;
          break;
        }
      }
      if (!crossesFold) {
        pushGroup(
          span.startIndex,
          span.endIndex,
          false,
          slots[span.startIndex]!.entry.id,
          slots[span.endIndex]!.entry.id,
        );
      }
      i = span.endIndex + 1;
      continue;
    }
    pushGroup(i, i, false, slot.entry.id, slot.entry.id);
    i++;
  }

  return groups;
}

/** Build the canonical `Map<number, PhaseViewNodeInfo>` (#1..#N -> physical entry range). */
export function buildPhaseViewNodeMap(
  analysis: BranchAnalysis,
  options?: PhaseNodeBuildOptions,
): Map<number, PhaseViewNodeInfo> {
  const map = new Map<number, PhaseViewNodeInfo>();
  for (const group of computePhaseNodeGroups(analysis, options)) {
    map.set(group.node, {
      startEntryId: group.info.startEntryId,
      endEntryId: group.info.endEntryId,
      entryIds: [...group.info.entryIds],
      ...(group.info.protected
        ? { protected: true, ...(group.info.protectReason ? { protectReason: group.info.protectReason } : {}) }
        : {}),
    });
  }
  return map;
}

/**
 * Match non-fold canonical slot messages inside `messages` (post-fold, optional post-evaporation)
 * in monotonic order. Returns slotIndex -> message indices in `messages`.
 */
function matchCanonicalSlotsToMessages(
  messages: readonly AgentMessage[],
  analysis: BranchAnalysis,
): Map<number, number[]> {
  const canonical: Array<{ slotIndex: number; sig: string }> = [];
  for (const slot of analysis.slots) {
    if (slot.isSystemEntry || isSlotInsideFold(analysis, slot.index)) continue;
    for (const m of slot.visibleMessages) {
      const sig = messageIdentitySignature(m, { ignoreThinking: true });
      if (sig !== undefined) canonical.push({ slotIndex: slot.index, sig });
    }
  }

  const out = new Map<number, number[]>();
  let ci = 0;
  for (let fi = 0; fi < messages.length && ci < canonical.length; fi++) {
    const sig = messageIdentitySignature(messages[fi]!, { ignoreThinking: true });
    if (sig === undefined) continue;
    if (sig === canonical[ci]!.sig) {
      const slotIndex = canonical[ci]!.slotIndex;
      const list = out.get(slotIndex);
      if (list) list.push(fi);
      else out.set(slotIndex, [fi]);
      ci++;
    }
  }
  return out;
}

function isFoldSummaryMessageFor(message: AgentMessage, startId: string, endId: string): boolean {
  const m = extractMessageRecord(message);
  if (m.role !== "user") return false;
  const content = m.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((b) =>
              b && typeof b === "object" && (b as Record<string, unknown>).type === "text"
                ? String((b as Record<string, unknown>).text ?? "")
                : "",
            )
            .join("\n")
        : "";
  return text.trim().startsWith(`[Compacted Context Block: ${startId}..${endId}`);
}

/**
 * Clone a message with `[#k]` prepended to its header content safely across provider APIs:
 * - string content -> prefixed string
 * - array content -> prefix first text block, or insert a short text block after leading thinking blocks
 *   (never touches `role`, `toolCallId`, `toolCall.id`, or toolCall argument objects).
 */
function labelMessageWithNodeNumber(message: AgentMessage, nodeNumber: number): AgentMessage {
  const label = `[#${nodeNumber}] `;
  const m = message as unknown as Record<string, unknown>;
  const content = m.content;
  if (typeof content === "string") {
    return { ...message, content: `${label}${content}` } as AgentMessage;
  }
  if (Array.isArray(content)) {
    if (content.length === 0) {
      return { ...message, content: [{ type: "text", text: label.trim() }] } as AgentMessage;
    }
    const textIdx = content.findIndex(
      (block) =>
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "text" &&
        typeof (block as Record<string, unknown>).text === "string",
    );
    if (textIdx >= 0) {
      const nextContent = content.slice();
      const block = nextContent[textIdx] as Record<string, unknown>;
      nextContent[textIdx] = { ...block, text: `${label}${String(block.text ?? "")}` };
      return { ...message, content: nextContent } as AgentMessage;
    }
    let insertAt = 0;
    while (
      insertAt < content.length &&
      content[insertAt] &&
      typeof content[insertAt] === "object" &&
      (content[insertAt] as Record<string, unknown>).type === "thinking"
    ) {
      insertAt++;
    }
    const nextContent = content.slice();
    nextContent.splice(insertAt, 0, { type: "text", text: label.trim() });
    return { ...message, content: nextContent } as AgentMessage;
  }
  return message;
}

/** True for the ephemeral `[Phase Status` HUD message. */
export function isPhaseStatusHudMessage(message: AgentMessage | undefined): boolean {
  if (!message || message.role !== "user") return false;
  const m = extractMessageRecord(message);
  const content = m.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((b) =>
              b && typeof b === "object" && (b as Record<string, unknown>).type === "text"
                ? String((b as Record<string, unknown>).text ?? "")
                : "",
            )
            .join(" ")
        : "";
  return text.trim().startsWith(PHASE_STATUS_HUD_PREFIX);
}

/**
 * Project view-node numbers (#1, #2, ..., #N) onto the messages returned by `pi.on("context")`.
 * Pure over inputs (clones modified messages); `role`/`toolCallId`/`toolCall` pairing is untouched.
 * Recomputed every call from `analysis` (`getBranch()` + `resolveActiveFolds()`), so after each
 * replacement all surviving + newly generated nodes are renumbered strictly #1..#M.
 */
export function applyPhaseNodeNumbering(
  messages: readonly AgentMessage[],
  analysis: BranchAnalysis,
  options?: PhaseNodeBuildOptions,
): { messages: AgentMessage[]; nodeMap: Map<number, PhaseViewNodeInfo> } {
  // Drop any stale ephemeral phase HUD from the input tail so only one HUD is mounted per request.
  const base = messages.filter((m) => !isPhaseStatusHudMessage(m)).slice();
  const groups = computePhaseNodeGroups(analysis, options);
  const nodeMap = buildPhaseViewNodeMap(analysis, options);
  const slotToMessageIndices = matchCanonicalSlotsToMessages(base, analysis);

  const labelsByMessageIndex = new Map<number, number>();
  let searchCursor = 0;

  for (const group of groups) {
    const candidateIndices: number[] = [];
    if (group.isFold) {
      for (let fi = searchCursor; fi < base.length; fi++) {
        if (isFoldSummaryMessageFor(base[fi]!, group.info.startEntryId, group.info.endEntryId)) {
          candidateIndices.push(fi);
          searchCursor = fi + 1;
          break;
        }
      }
    } else {
      for (let s = group.startSlotIndex; s <= group.endSlotIndex; s++) {
        const indices = slotToMessageIndices.get(s);
        if (indices) candidateIndices.push(...indices);
      }
      candidateIndices.sort((a, b) => a - b);
      if (candidateIndices.length > 0) {
        searchCursor = Math.max(searchCursor, candidateIndices[candidateIndices.length - 1]! + 1);
      }
    }

    // Choose the first labelable non-toolResult message of the node so toolResult shells stay clean.
    // Fold replacement cards are synthetic user messages by design, but they ARE the node's visible body.
    for (const idx of candidateIndices) {
      const msg = base[idx];
      if (!msg) continue;
      const role = msg.role;
      if (role === "toolResult" || role === "system") continue;
      if (!group.isFold && role === "user" && isSyntheticUserMessage(msg)) continue;
      labelsByMessageIndex.set(idx, group.node);
      break;
    }
  }

  const out = base.map((msg, idx) => {
    const nodeNumber = labelsByMessageIndex.get(idx);
    return nodeNumber !== undefined ? labelMessageWithNodeNumber(msg, nodeNumber) : msg;
  });
  return { messages: out, nodeMap };
}

function parseEntryTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

function toIsoString(ms: number): string {
  try {
    return new Date(ms).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

function countExternalUserTurns(entries: readonly SessionEntry[], options?: ToolRetentionOptions): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    if (isExternalUserMessage(entry.message, options)) count++;
  }
  return count;
}

/** Count real external user turns on the active branch (synthetic injections and [Phase Status] HUD excluded). */
export function countBranchExternalTurns(
  sessionManager: ReadonlySessionManager,
  options?: ToolRetentionOptions,
): number {
  return countExternalUserTurns(sessionManager.getBranch(), options);
}

function isPersistedPhaseStateData(value: unknown): value is PersistedPhaseState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    isWorkPhase(v.phase) &&
    typeof v.updatedAt === "string" &&
    v.updatedAt.length > 0 &&
    (v.turnCountAtUpdate === undefined ||
      (typeof v.turnCountAtUpdate === "number" &&
        Number.isFinite(v.turnCountAtUpdate) &&
        v.turnCountAtUpdate >= 0))
  );
}

/**
 * Deterministically rebuild the active phase state from `getBranch()` custom entries.
 * Falls back to `reflect_plan` anchored at the current active task start (or session start)
 * when no `self-phase-state` entry exists on the branch.
 */
export function rebuildPhaseStateFromBranch(
  sessionManager: ReadonlySessionManager,
  options?: PhaseNodeBuildOptions & { analysis?: BranchAnalysis },
): PhaseStateSnapshot {
  const branch = sessionManager.getBranch();
  const currentTurnCount = countExternalUserTurns(branch, options);

  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "custom" || entry.customType !== SELF_PHASE_STATE_CUSTOM_TYPE) continue;
    if (!isPersistedPhaseStateData(entry.data)) continue;
    const data = entry.data;
    const parsedMs =
      parseEntryTimestampMs(data.updatedAt) ?? parseEntryTimestampMs(entry.timestamp) ?? Date.now();
    const turnCountAtUpdate =
      typeof data.turnCountAtUpdate === "number" &&
      Number.isFinite(data.turnCountAtUpdate) &&
      data.turnCountAtUpdate >= 0
        ? Math.floor(data.turnCountAtUpdate)
        : countExternalUserTurns(branch.slice(0, i), options);
    return {
      phase: data.phase,
      updatedAt: toIsoString(parsedMs),
      updatedAtMs: parsedMs,
      turnsSinceUpdate: Math.max(0, currentTurnCount - turnCountAtUpdate),
      turnCountAtUpdate,
      ...(typeof data.reason === "string" && data.reason ? { reason: data.reason } : {}),
    };
  }

  // No persisted phase state yet: anchor at current active task start (or first branch entry).
  const analysis =
    options?.analysis ??
    analyzeBranch(sessionManager, undefined, {
      protectedTailSteps: options?.protectedTailSteps,
      ...options,
    });
  const activeStartSlotIdx = findActiveTaskStartSlotIndex(analysis.slots, options);
  let anchorBranchIdx = -1;
  if (activeStartSlotIdx >= 0) {
    const id = analysis.slots[activeStartSlotIdx]!.entry.id;
    anchorBranchIdx = branch.findIndex((e) => e.id === id);
  }
  if (anchorBranchIdx < 0 && branch.length > 0) anchorBranchIdx = 0;

  const anchorEntry = anchorBranchIdx >= 0 ? branch[anchorBranchIdx] : undefined;
  const anchorMs =
    parseEntryTimestampMs(anchorEntry?.timestamp) ??
    parseEntryTimestampMs(branch[0]?.timestamp) ??
    Date.now();
  const turnCountAtUpdate = countExternalUserTurns(
    anchorBranchIdx >= 0 ? branch.slice(0, anchorBranchIdx + 1) : [],
    options,
  );

  return {
    phase: "reflect_plan",
    updatedAt: toIsoString(anchorMs),
    updatedAtMs: anchorMs,
    turnsSinceUpdate: Math.max(0, currentTurnCount - turnCountAtUpdate),
    turnCountAtUpdate,
  };
}

/** Format elapsed milliseconds compactly (e.g. 45s, 3m12s, 2h5m, 1d4h). */
export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m${seconds}s` : `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return minutes > 0 ? `${totalHours}h${minutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

function visibleMessageChars(message: AgentMessage): number {
  const m = extractMessageRecord(message as Record<string, unknown>);
  let chars = typeof m.content === "string" ? m.content.length : 0;
  if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") chars += b.text.length;
      else if (b.type === "thinking" && typeof b.thinking === "string") chars += b.thinking.length;
      else if (b.type === "toolCall" && typeof b.arguments === "string") chars += b.arguments.length;
    }
  }
  return chars;
}

/**
 * Collect the largest closed, non-protected view nodes (#1..#N) for the [Phase Status] HUD.
 * Pure function over the current branch analysis and canonical node groups; never mutates
 * session entries or context messages.
 */
export function collectHeavyPhaseNodes(
  analysis: BranchAnalysis,
  groups: readonly PhaseViewNodeGroup[],
  options?: { minChars?: number; maxItems?: number },
): PhaseHeavyNodeInfo[] {
  const minChars = options?.minChars ?? PHASE_HEAVY_NODE_MIN_CHARS;
  const maxItems = options?.maxItems ?? PHASE_HEAVY_NODE_MAX_ITEMS;
  if (maxItems <= 0) return [];

  // Deduct stubbed payload volume so already-stubbed toolResults are not re-listed as heavy.
  const stubById = new Map(analysis.activeStubToolResults.map((s) => [s.entryId, s]));
  const stubByToolCallId = new Map<string, (typeof analysis.activeStubToolResults)[number]>();
  for (const stub of analysis.activeStubToolResults) {
    if (stub.toolCallId) stubByToolCallId.set(stub.toolCallId, stub);
  }

  const heavy: PhaseHeavyNodeInfo[] = [];
  for (const group of groups) {
    if (group.info.protected || group.isFold) continue;
    let chars = 0;
    let estimatedTokens = 0;
    const charsByTool = new Map<string, number>();
    let fallbackLabel = "node";
    for (let s = group.startSlotIndex; s <= group.endSlotIndex; s++) {
      const slot = analysis.slots[s];
      if (!slot || slot.isSystemEntry) continue;
      if (fallbackLabel === "node") fallbackLabel = slot.roleLabel || "node";
      estimatedTokens += slot.estimatedTokens;
      for (const msg of slot.visibleMessages) {
        const msgChars = visibleMessageChars(msg);
        const m = extractMessageRecord(msg as unknown as Record<string, unknown>);
        const stub =
          (m.role === "toolResult" && typeof m.toolCallId === "string"
            ? stubByToolCallId.get(m.toolCallId)
            : undefined) ?? stubById.get(slot.entry.id);
        const stubSaved = stub ? Math.max(0, stub.originalTokens - stub.summaryTokens) : 0;
        // 4 chars per token is a safe upper bound on removed payload size.
        const effectiveChars = stubSaved > 0 ? Math.max(0, msgChars - stubSaved * 4) : msgChars;
        if (stubSaved > 0) estimatedTokens = Math.max(0, estimatedTokens - stubSaved);
        chars += effectiveChars;
        if (m.role === "toolResult" && typeof m.toolName === "string") {
          charsByTool.set(m.toolName, (charsByTool.get(m.toolName) ?? 0) + effectiveChars);
        } else if (m.role === "assistant" && Array.isArray(m.content)) {
          for (const block of m.content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "toolCall" && typeof b.name === "string" && !charsByTool.has(b.name)) {
              charsByTool.set(b.name, 0);
            }
          }
        }
      }
    }
    if (chars < minChars) continue;
    let toolName = fallbackLabel;
    let bestChars = -1;
    for (const [name, toolChars] of charsByTool) {
      if (toolChars > bestChars || (toolChars === bestChars && name < toolName)) {
        bestChars = toolChars;
        toolName = name;
      }
    }
    heavy.push({ node: group.node, toolName, chars, estimatedTokens });
  }

  return heavy
    .sort((a, b) => b.chars - a.chars || a.node - b.node)
    .slice(0, maxItems)
    .sort((a, b) => a.node - b.node);
}

/** Format the compact `heavy=[#12:bash(~28k), #19:read(~16k)]` HUD field, or undefined if none. */
export function formatHeavyPhaseNodeIndex(
  nodes: readonly PhaseHeavyNodeInfo[],
): string | undefined {
  if (nodes.length === 0) return undefined;
  return `heavy=[${nodes
    .map((n) => `#${n.node}:${n.toolName}(~${Math.max(1, Math.round(n.chars / 1000))}k)`)
    .join(", ")}]`;
}

export interface PhaseStatusHudHighWaterInput {
  estimatedTokens?: number;
  heavyOutputCount?: number;
}

/** Format the compact single-line `[Phase Status]` ephemeral HUD. */
export function formatPhaseStatusHud(
  snapshot: PhaseStateSnapshot,
  maxNode: number,
  nowMs: number = Date.now(),
  heavyNodes: readonly PhaseHeavyNodeInfo[] = [],
  highWater?: PhaseStatusHudHighWaterInput,
): string {
  const elapsed = formatElapsedDuration(Math.max(0, nowMs - snapshot.updatedAtMs));
  const nodeRange = maxNode > 0 ? `#1..#${maxNode}` : "none";
  const heavyIndex = formatHeavyPhaseNodeIndex(heavyNodes);
  const zeroHeavyNote =
    highWater?.estimatedTokens !== undefined &&
    highWater.estimatedTokens >= WORKING_MEMORY_HIGH_WATER_TOKENS &&
    (highWater.heavyOutputCount ?? 0) === 0
      ? ` | ${getMessages().phaseStatusHighWaterZeroHeavy}`
      : "";
  return (
    `${PHASE_STATUS_HUD_PREFIX}] phase=${snapshot.phase} | ` +
    `last_updated=${snapshot.updatedAt} (elapsed=${elapsed}, turns=${snapshot.turnsSinceUpdate}) | ` +
    `visible_nodes=${nodeRange}` +
    (heavyIndex ? ` | ${heavyIndex}` : "") +
    zeroHeavyNote +
    ` | ` +
    `tip: call phase_transition(phase, replacements?) on phase switch to prune completed history or detours`
  );
}

export function buildPhaseStatusHudMessage(
  snapshot: PhaseStateSnapshot,
  maxNode: number,
  nowMs: number = Date.now(),
  heavyNodes: readonly PhaseHeavyNodeInfo[] = [],
  highWater?: PhaseStatusHudHighWaterInput,
): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text: formatPhaseStatusHud(snapshot, maxNode, nowMs, heavyNodes, highWater) }],
    timestamp: nowMs,
  };
}

/** Inputs for the optional non-blocking backlog hint appended to `phase_transition` receipts. */
export interface PhaseBacklogHintInput {
  analysis: BranchAnalysis;
  groups: readonly PhaseViewNodeGroup[];
  consecutiveOmittedReplacements: number;
  estimatedTokens?: number;
  archivableTaskIds?: readonly string[];
  heavyNodes?: readonly PhaseHeavyNodeInfo[];
  minConsecutiveOmitted?: number;
  minContextTokens?: number;
  minHeavyNodes?: number;
}

/**
 * Build a single-line optional cleanup hint when a leaf repeatedly switches phases
 * without passing `replacements` despite a sizable pruneable backlog. Never blocks
 * the phase transition and never writes any state.
 */
export function buildPhaseBacklogHint(input: PhaseBacklogHintInput): string | undefined {
  const minOmitted = input.minConsecutiveOmitted ?? 2;
  if (input.consecutiveOmittedReplacements < minOmitted) return undefined;

  const heavyNodes = input.heavyNodes ?? collectHeavyPhaseNodes(input.analysis, input.groups);
  const archivableTaskIds =
    input.archivableTaskIds ??
    findArchivableTasks(input.analysis).map((t) => t.taskId);
  const ctxTokens = input.estimatedTokens ?? 0;
  const backlogContext = ctxTokens >= (input.minContextTokens ?? 120_000);
  const backlogHeavy = heavyNodes.length >= (input.minHeavyNodes ?? 2);
  const backlogTasks = archivableTaskIds.length > 0;
  if (!backlogContext && !backlogHeavy && !backlogTasks) return undefined;

  const signals: string[] = [];
  if (ctxTokens > 0) signals.push(`ctx ~${Math.round(ctxTokens / 1000)}k`);
  if (heavyNodes.length > 0) signals.push(`${heavyNodes.length} heavy node(s)`);
  if (archivableTaskIds.length > 0) signals.push(`${archivableTaskIds.length} archivable task(s)`);

  const replacementNodes = heavyNodes.slice(0, 2).map((n) => `#${n.node}`);
  if (replacementNodes.length === 0) {
    for (const g of input.groups) {
      if (g.info.protected) continue;
      replacementNodes.push(`#${g.node}`);
      if (replacementNodes.length >= 2) break;
    }
  }

  const actions: string[] = [];
  if (replacementNodes.length > 0) {
    actions.push(`replacements ${replacementNodes.join(", ")}`);
    const stubEntryId = heavyNodes[0]
      ? input.groups[heavyNodes[0].node - 1]?.info.endEntryId
      : undefined;
    if (stubEntryId) actions.push(`stubToolResults ${stubEntryId}`);
  }
  if (archivableTaskIds.length > 0) {
    actions.push(`archiveTasks ${archivableTaskIds.slice(0, 2).map((id) => `["${id}"]`).join(", ")}`);
  }

  // Pure high-water zero-heavy case: medium-sized history accumulation, not one oversized output.
  // Coordinate the wording with the [Working Memory] / [Phase Status] HUD blind-spot note.
  if (ctxTokens >= WORKING_MEMORY_HIGH_WATER_TOKENS && heavyNodes.length === 0) {
    const ctxK = Math.round(ctxTokens / 1000);
    const taskAction = archivableTaskIds.length > 0
      ? `; consider archiveTasks ${archivableTaskIds.slice(0, 2).map((id) => `["${id}"]`).join(", ")}`
      : "";
    return `Tip (optional): pruneable backlog (${signals.join(", ")}); ${getMessages().phaseBacklogPureHighHint(ctxK)}${taskAction}.`;
  }

  return `Tip (optional): pruneable backlog (${signals.join(", ")}); consider ${actions.join("; ")}.`;
}

/** Input item for `phase_transition.replacements`. */
export interface PhaseReplacementInput {
  startNode: number;
  endNode: number;
  summary?: string;
}

export type PhaseReplacementValidationResult =
  | { ok: true; ranges: CommitRangeInput[]; sortedItems: PhaseReplacementInput[] }
  | { ok: false; errors: string[] };

/**
 * Strict validation of `phase_transition` replacements against canonical view nodes.
 * Any failure rejects the entire call (caller must not write any state or fold entries).
 */
export function validatePhaseReplacements(
  analysis: BranchAnalysis,
  groups: readonly PhaseViewNodeGroup[],
  rawReplacements: unknown,
  options?: PhaseNodeBuildOptions,
): PhaseReplacementValidationResult {
  const errors: string[] = [];
  if (rawReplacements === undefined || rawReplacements === null) {
    return { ok: true, ranges: [], sortedItems: [] };
  }
  if (!Array.isArray(rawReplacements)) {
    return { ok: false, errors: ["`replacements` must be an array when provided."] };
  }
  if (rawReplacements.length === 0) {
    return { ok: true, ranges: [], sortedItems: [] };
  }

  const maxNode = groups.length;
  const items: PhaseReplacementInput[] = [];
  for (let idx = 0; idx < rawReplacements.length; idx++) {
    const raw = rawReplacements[idx] as Record<string, unknown> | undefined;
    const tag = `replacements[${idx}]`;
    if (!raw || typeof raw !== "object") {
      errors.push(`${tag}: must be an object with integer startNode and endNode.`);
      continue;
    }
    const startNode = raw.startNode;
    const endNode = raw.endNode;
    if (
      typeof startNode !== "number" ||
      !Number.isInteger(startNode) ||
      typeof endNode !== "number" ||
      !Number.isInteger(endNode)
    ) {
      errors.push(`${tag}: startNode and endNode must be integers.`);
      continue;
    }
    if (maxNode === 0 || startNode < 1 || endNode < startNode || endNode > maxNode) {
      errors.push(
        `${tag}: out of bounds (${startNode}..${endNode}); valid closed view nodes are #1..#${maxNode} with 1 <= startNode <= endNode <= ${maxNode}.`,
      );
      continue;
    }
    if (raw.summary !== undefined && typeof raw.summary !== "string") {
      errors.push(`${tag}: optional summary must be a string when provided.`);
      continue;
    }
    items.push({
      startNode,
      endNode,
      ...(typeof raw.summary === "string" && raw.summary.trim()
        ? { summary: raw.summary.trim() }
        : {}),
    });
  }
  if (errors.length > 0) return { ok: false, errors };

  const sorted = items.slice().sort((a, b) => a.startNode - b.startNode || a.endNode - b.endNode);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    if (prev.endNode >= curr.startNode) {
      errors.push(
        `Overlapping replacements detected: #${prev.startNode}-#${prev.endNode} overlaps #${curr.startNode}-#${curr.endNode}. Replacements must be mutually non-overlapping.`,
      );
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const activeStartSlotIndex = findActiveTaskStartSlotIndex(analysis.slots, options);
  const coveredSlotIndices = new Set<number>();

  for (const item of sorted) {
    for (let n = item.startNode; n <= item.endNode; n++) {
      const group = groups[n - 1]!;
      if (group.info.protected) {
        errors.push(
          `Node #${n} is protected (${group.info.protectReason ?? "protected node"}) and cannot be replaced.`,
        );
        continue;
      }
      for (let s = group.startSlotIndex; s <= group.endSlotIndex; s++) {
        coveredSlotIndices.add(s);
        if (isSlotProtected(analysis, s) || s === activeStartSlotIndex) {
          errors.push(
            `Node #${n} touches protected entry "${analysis.slots[s]?.entry.id ?? "unknown"}" (active task goal header, system entry, or protected active turn tail).`,
          );
        }
        const slot = analysis.slots[s];
        if (slot?.atomicSpan && !slot.atomicSpan.closed) {
          errors.push(`Node #${n} touches an unclosed tool call span.`);
        }
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // Independent physical toolCallId pair completeness check: every toolCall emitted or answered
  // inside the selected slot set must have ALL of its assistant/toolResult counterparts in the set too.
  const callIdToSlotIndices = new Map<string, Set<number>>();
  for (const slot of analysis.slots) {
    for (const msg of slot.visibleMessages) {
      const m = extractMessageRecord(msg);
      if (m.role === "assistant" && Array.isArray(m.content)) {
        for (const block of m.content) {
          if (
            block &&
            typeof block === "object" &&
            (block as Record<string, unknown>).type === "toolCall" &&
            typeof (block as Record<string, unknown>).id === "string"
          ) {
            const id = (block as Record<string, unknown>).id as string;
            const set = callIdToSlotIndices.get(id) ?? new Set<number>();
            set.add(slot.index);
            callIdToSlotIndices.set(id, set);
          }
        }
      } else if (m.role === "toolResult" && typeof m.toolCallId === "string") {
        const id = m.toolCallId;
        const set = callIdToSlotIndices.get(id) ?? new Set<number>();
        set.add(slot.index);
        callIdToSlotIndices.set(id, set);
      }
    }
  }
  for (const [callId, slotIndices] of callIdToSlotIndices) {
    const insideCount = [...slotIndices].filter((s) => coveredSlotIndices.has(s)).length;
    if (insideCount > 0 && insideCount < slotIndices.size) {
      errors.push(
        `Replacement would split tool_use/tool_result pairing for toolCallId "${callId}" (${insideCount}/${slotIndices.size} paired slots inside the selection).`,
      );
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // Reuse the battle-tested fold validator for atomic-span + protected-tail + merge snapping.
  const rawRanges: CommitRangeInput[] = sorted.map((item) => {
    const firstGroup = groups[item.startNode - 1]!;
    const lastGroup = groups[item.endNode - 1]!;
    return {
      startId: firstGroup.info.startEntryId,
      endId: lastGroup.info.endEntryId,
      summary: "(phase replacement placeholder)",
    };
  });
  const foldValidation = validateAndNormalizeCommitRanges(analysis, rawRanges, []);
  if (!foldValidation.ok) {
    return { ok: false, errors: foldValidation.errors };
  }

  // Verify the snapped ranges did not expand into any protected/active-goal slot.
  for (const r of foldValidation.normalizedRanges) {
    const sIdx = analysis.indexById.get(r.startId);
    const eIdx = analysis.indexById.get(r.endId);
    if (sIdx === undefined || eIdx === undefined) {
      errors.push(`Normalized range ${r.startId}..${r.endId} could not be located on the branch.`);
      continue;
    }
    for (let s = Math.min(sIdx, eIdx); s <= Math.max(sIdx, eIdx); s++) {
      if (isSlotProtected(analysis, s) || s === activeStartSlotIndex) {
        errors.push(
          `Safety alignment of range ${r.startId}..${r.endId} would touch protected active-turn entry "${analysis.slots[s]?.entry.id ?? "unknown"}".`,
        );
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  return { ok: true, ranges: rawRanges, sortedItems: sorted };
}

function singleLineTrim(value: string, maxChars = 140): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

function findArgPath(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Build the deterministic 《Phase Replacement Card》 text:
 * objective operation summary (tool frequencies, file paths read/written/edited, bash commands
 * and exit status) + welded entryId and branch-memory `int-*` pointers + optional model summary.
 */
export function buildPhaseReplacementSummary(options: {
  analysis: BranchAnalysis;
  groups: readonly PhaseViewNodeGroup[];
  startNode: number;
  endNode: number;
  phase: WorkPhase;
  seq: number;
  summary?: string;
}): string {
  const { analysis, groups, startNode, endNode, phase, seq } = options;
  const selectedGroups = groups.slice(startNode - 1, endNode);
  const startEntryId = selectedGroups[0]!.info.startEntryId;
  const endEntryId = selectedGroups[selectedGroups.length - 1]!.info.endEntryId;
  const entryIds: string[] = [];
  const seenEntryIds = new Set<string>();
  const slotsInRange: ContextSlot[] = [];
  const seenSlotIndices = new Set<number>();
  for (const group of selectedGroups) {
    for (let s = group.startSlotIndex; s <= group.endSlotIndex; s++) {
      if (seenSlotIndices.has(s)) continue;
      seenSlotIndices.add(s);
      const slot = analysis.slots[s];
      if (!slot) continue;
      slotsInRange.push(slot);
      if (!seenEntryIds.has(slot.entry.id)) {
        seenEntryIds.add(slot.entry.id);
        entryIds.push(slot.entry.id);
      }
    }
  }

  // Map every toolCallId on the branch to its toolResult outcome for exit-code reporting.
  const toolResultsByCallId = new Map<string, { isError: boolean; text: string }>();
  for (const slot of analysis.slots) {
    for (const msg of slot.visibleMessages) {
      const m = extractMessageRecord(msg);
      if (m.role !== "toolResult" || typeof m.toolCallId !== "string") continue;
      const content = m.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((b) =>
                  b && typeof b === "object" && (b as Record<string, unknown>).type === "text"
                    ? String((b as Record<string, unknown>).text ?? "")
                    : "",
                )
                .join("\n")
            : "";
      toolResultsByCallId.set(m.toolCallId, { isError: m.isError === true, text });
    }
  }

  const toolCounts = new Map<string, number>();
  const files: string[] = [];
  const seenFiles = new Set<string>();
  const bashEntries: string[] = [];
  let toolCallTotal = 0;

  for (const slot of slotsInRange) {
    if (slot.entry.type !== "message" || slot.entry.message.role !== "assistant") continue;
    for (const msg of slot.visibleMessages) {
      const m = extractMessageRecord(msg);
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const block of m.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type !== "toolCall") continue;
        const toolName = typeof b.name === "string" ? b.name : "unknown";
        toolCallTotal++;
        toolCounts.set(toolName, (toolCounts.get(toolName) ?? 0) + 1);

        if (/^(read|write|edit|apply_patch|multi_edit|multiedit|notebook_edit)$/i.test(toolName)) {
          const filePath = findArgPath(b.arguments);
          if (filePath && !seenFiles.has(filePath)) {
            seenFiles.add(filePath);
            files.push(singleLineTrim(filePath, 180));
          }
        }

        if (/bash|shell|command/i.test(toolName)) {
          const args =
            b.arguments && typeof b.arguments === "object"
              ? (b.arguments as Record<string, unknown>)
              : {};
          const rawCmd = typeof args.command === "string" ? args.command : "";
          if (!rawCmd.trim()) continue;
          const cmd = singleLineTrim(rawCmd, 110);
          const callId = typeof b.id === "string" ? b.id : undefined;
          const result = callId ? toolResultsByCallId.get(callId) : undefined;
          let status = "outcome unknown";
          if (result) {
            const exitMatch = /exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*(\d+)/i.exec(result.text);
            if (exitMatch) {
              const code = Number(exitMatch[1]);
              status = code === 0 && !result.isError ? `exit 0 (ok)` : `exit ${code}`;
            } else if (result.isError) {
              status = "failed (isError=true)";
            } else {
              status = "ok (no error)";
            }
          }
          bashEntries.push(`${cmd} -> ${status}`);
        }
      }
    }
  }

  const lines: string[] = [];
  lines.push(
    `[Phase Replacement Card] phase=${phase} | seq=${seq} | nodes=#${startNode}-#${endNode} | entries=${entryIds.length}`,
  );
  lines.push(`sessionRange: ${startEntryId}..${endEntryId}`);

  const bm = readBranchMemoryInteractionRange({ startEntryId, endEntryId, entryIds });
  if (bm) {
    lines.push(
      `branchMemory: ${bm.startInteractionId}..${bm.endInteractionId} (${bm.interactionIds.length} interactions)`,
    );
  }

  lines.push("objectiveOperations:");
  const toolSummary = toolCounts.size > 0
    ? [...toolCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name, count]) => `${name}×${count}`)
        .join(", ")
    : "";
  lines.push(`- tools: ${toolSummary ? `${toolSummary} (total ${toolCallTotal})` : "(none)"}`);
  if (files.length > 0) {
    lines.push(`- files: ${files.join(", ")}`);
  }
  if (bashEntries.length > 0) {
    const shown = bashEntries.slice(0, 20);
    const more = bashEntries.length > 20 ? ` (+${bashEntries.length - 20} more)` : "";
    lines.push(`- bash: ${shown.join("; ")}${more}`);
  }

  if (typeof options.summary === "string" && options.summary.trim()) {
    lines.push(`summary: ${options.summary.trim()}`);
  }

  return lines.join("\n");
}

/** Build labeled PersistedFoldRange-compatible commit input for one validated replacement. */
export function buildPhaseReplacementCommitRange(
  baseRange: CommitRangeInput,
  summary: string,
  phase: WorkPhase,
  seq: number,
): CommitRangeInput {
  return {
    startId: baseRange.startId,
    endId: baseRange.endId,
    summary,
    label: `${PHASE_REPLACEMENT_LABEL_PREFIX}${phase}:${seq}`,
  };
}

/** Helper to read normalized range labels (kept here for callers/tests that inspect fold entries). */
export function isPhaseReplacementLabel(label: string | undefined): boolean {
  return typeof label === "string" && label.startsWith(`${PHASE_REPLACEMENT_LABEL_PREFIX}`);
}
