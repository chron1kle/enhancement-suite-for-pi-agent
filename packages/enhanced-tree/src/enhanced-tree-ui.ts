import { homedir } from "node:os";
import {
  DynamicBorder,
  formatReadLineRange,
  rawKeyHint,
  type KeybindingsManager,
  type SessionEntry,
  type SessionTreeNode,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  CURSOR_MARKER,
  decodePrintableKey,
  Input,
  matchesKey,
  sliceByColumn,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type Keybinding,
} from "@earendil-works/pi-tui";
import {
  allocateBreakdownBarCells,
  buildRangeCompressionProjection,
  CONTEXT_BREAKDOWN_GLYPHS,
  resolveBreakdownBarCells,
  resolveContextBreakdownSnapshot,
  resolveSnappedRange,
  SELF_COMPACTION_SPI_SYMBOL,
  type ContextBreakdownSegmentKey,
  type ContextBreakdownSnapshot,
} from "./range-compaction.ts";
import { getMessages, type BuildLocale } from "./i18n/index.ts";
import type { PseudoCompactMarkers } from "./pseudo-compact.ts";
import type {
  EnhancedTreeAction,
  FilterMode,
  SnappedRangeResolution,
} from "./types.ts";

const TREE_GUTTER_WIDTH = 2;
const MIN_VISIBLE_ANCHOR_CONTENT_WIDTH = 4;
const MAX_VISIBLE_ANCHOR_CONTENT_WIDTH = 20;
const MIN_ANCHOR_CONTEXT_WIDTH = 2;
const MAX_ANCHOR_CONTEXT_WIDTH = 12;

interface GutterSegment {
  position: number;
  show: boolean;
}

interface FlatNode {
  node: SessionTreeNode;
  indent: number;
  showConnector: boolean;
  isLast: boolean;
  gutters: GutterSegment[];
  isVirtualRootChild: boolean;
}

interface RenderedRow {
  gutter: string;
  body: string;
  anchorCol: number;
  bodyWidth: number;
  isSelected: boolean;
}

function shortenHomePath(filePath: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (!home) return filePath;
  const normalizedHome = home.replace(/\\/g, "/");
  const normalizedPath = filePath.replace(/\\/g, "/");
  if (normalizedPath === normalizedHome) return "~";
  if (normalizedPath.startsWith(`${normalizedHome}/`)) {
    return `~${filePath.slice(home.length)}`;
  }
  return filePath;
}

function renderHorizontalViewport(rows: RenderedRow[], width: number): string[] {
  const viewportWidth = Math.max(0, width - TREE_GUTTER_WIDTH);
  const maxBodyWidth = rows.reduce((max, row) => Math.max(max, row.bodyWidth), 0);
  const maxHorizontalScroll = Math.max(0, maxBodyWidth - viewportWidth);
  const selectedRow = rows.find((row) => row.isSelected);

  let horizontalScroll = 0;
  if (selectedRow && maxHorizontalScroll > 0) {
    const minVisibleAnchorContentWidth = Math.min(
      MAX_VISIBLE_ANCHOR_CONTENT_WIDTH,
      Math.max(MIN_VISIBLE_ANCHOR_CONTENT_WIDTH, Math.floor(viewportWidth / 3)),
    );
    if (selectedRow.anchorCol > viewportWidth - minVisibleAnchorContentWidth) {
      const anchorContextWidth = Math.min(
        MAX_ANCHOR_CONTEXT_WIDTH,
        Math.max(MIN_ANCHOR_CONTEXT_WIDTH, Math.floor(viewportWidth / 4)),
      );
      horizontalScroll = Math.min(maxHorizontalScroll, selectedRow.anchorCol - anchorContextWidth);
    }
  }

  return rows.map((row) => {
    const line =
      horizontalScroll > 0
        ? `${row.gutter}${sliceByColumn(row.body, horizontalScroll, viewportWidth, true)}\x1b[0m`
        : row.gutter + row.body;
    return truncateToWidth(line, width, "");
  });
}

function hasNonWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code > 0x20 && code < 0x7f) return true;
    if (text[i]!.trim().length > 0) return true;
  }
  return false;
}

function detachBoundedSlice(text: string, maxLen: number): string {
  if (maxLen <= 0 || text.length === 0) return "";
  if (text.length <= maxLen) return text;
  return Buffer.from(text.slice(0, maxLen), "utf8").toString("utf8");
}

function normalizeBounded(text: string, maxLen: number): string {
  if (maxLen <= 0 || text.length === 0) return "";
  let start = 0;
  while (start < text.length) {
    const code = text.charCodeAt(start);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      start++;
    } else if (code > 0x20 && code < 0x7f) {
      break;
    } else if (text[start]!.trim().length === 0) {
      start++;
    } else {
      break;
    }
  }
  if (start >= text.length) return "";

  let out = "";
  const limit = Math.min(text.length, start + maxLen);
  for (let i = start; i < limit; i++) {
    const ch = text[i]!;
    out += ch === "\n" || ch === "\t" || ch === "\r" ? " " : ch;
  }
  // Detach from any large source string and trim trailing whitespace
  return Buffer.from(out.trimEnd(), "utf8").toString("utf8");
}

function formatArgsPreview(args: unknown, maxLen = 40): string {
  if (args === null) return "null";
  if (args === undefined) return "{}";
  if (typeof args !== "object") {
    return detachBoundedSlice(String(args), maxLen);
  }
  let isArr = false;
  try {
    isArr = Array.isArray(args);
  } catch {
    return "{...}";
  }
  if (isArr) {
    return "[...]";
  }

  let keys: string[];
  try {
    keys = Object.keys(args as Record<string, unknown>);
  } catch {
    return "{...}";
  }

  let out = "{";
  let wroteAny = false;
  let truncated = false;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key === "toJSON") continue;

    let val: unknown;
    try {
      val = (args as Record<string, unknown>)[key];
    } catch {
      val = "[unreadable]";
    }
    if (typeof val === "undefined" || typeof val === "function" || typeof val === "symbol") {
      continue;
    }

    const prefix = wroteAny ? "," : "";
    const keyPart = `"${key.slice(0, maxLen)}":`;
    let valPart: string;
    if (val === null) {
      valPart = "null";
    } else if (typeof val === "string") {
      const budget = Math.max(4, maxLen - out.length);
      valPart = `"${detachBoundedSlice(val, budget).replace(/[\n\t\r"]/g, " ")}"`;
      if (val.length > budget) truncated = true;
    } else if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") {
      valPart = String(val).slice(0, maxLen);
    } else if (typeof val === "object") {
      let valIsArr = false;
      try {
        valIsArr = Array.isArray(val);
      } catch {
        valIsArr = false;
      }
      valPart = valIsArr ? "[...]" : "{...}";
    } else {
      valPart = String(typeof val);
    }

    out += `${prefix}${keyPart}${valPart}`;
    wroteAny = true;

    if (out.length > maxLen) {
      truncated = true;
      break;
    }
  }

  if (!truncated) {
    out += "}";
    if (out.length > maxLen) {
      return `${out.slice(0, maxLen)}...`;
    }
    return out;
  }

  return `${out.slice(0, maxLen)}...`;
}

function formatCompactTokens(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  return `${(tokens / 1000).toFixed(1)}k`;
}

const HIDDEN_TAIL_METADATA_TYPES = new Set<SessionEntry["type"]>([
  "custom",
  "label",
  "context_edit",
  "model_change",
  "thinking_level_change",
  "session_info",
  "usage",
]);

export function isHiddenTailMetadataEntry(entry: SessionEntry): boolean {
  return HIDDEN_TAIL_METADATA_TYPES.has(entry.type);
}

function isUserOrCustomMessageEntry(entry: SessionEntry): boolean {
  if (entry.type === "custom_message") return true;
  return entry.type === "message" && entry.message.role === "user";
}

function isTreeNodeItem(item: SessionEntry | SessionTreeNode): item is SessionTreeNode {
  return "entry" in item && "children" in item;
}

/**
 * In filtered tree views (other than `"all"`), if the user confirms navigation on a
 * non-user/non-custom_message node whose remaining descendant subtree is a single
 * unbranched chain consisting exclusively of hidden non-conversation metadata entries
 * leading to a leaf, advance the navigation target to that true leaf so trailing
 * metadata (e.g., `delegation-state`, `label`, `enhanced-tree-leaf-anchor`) is not orphaned.
 */
export function resolveEffectiveNavigationTarget(
  targetId: string,
  entriesOrTree: readonly SessionEntry[] | readonly SessionTreeNode[],
  visibleIdSet: ReadonlySet<string>,
  filterMode: FilterMode,
): string {
  if (filterMode === "all" || entriesOrTree.length === 0) {
    return targetId;
  }

  const entryById = new Map<string, SessionEntry>();
  const childrenById = new Map<string, SessionEntry[]>();

  if (isTreeNodeItem(entriesOrTree[0]!)) {
    const stack: SessionTreeNode[] = [...(entriesOrTree as readonly SessionTreeNode[])];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (seen.has(node.entry.id)) continue;
      seen.add(node.entry.id);
      entryById.set(node.entry.id, node.entry);
      childrenById.set(
        node.entry.id,
        node.children.map((child) => child.entry),
      );
      for (const child of node.children) {
        if (!seen.has(child.entry.id)) {
          stack.push(child);
        }
      }
    }
  } else {
    const entries = entriesOrTree as readonly SessionEntry[];
    for (const entry of entries) {
      entryById.set(entry.id, entry);
      childrenById.set(entry.id, []);
    }
    for (const entry of entries) {
      if (entry.parentId !== null && entry.parentId !== entry.id) {
        childrenById.get(entry.parentId)?.push(entry);
      }
    }
  }

  const targetEntry = entryById.get(targetId);
  if (!targetEntry || isUserOrCustomMessageEntry(targetEntry)) {
    return targetId;
  }

  let currentId = targetId;
  const visited = new Set<string>([currentId]);
  while (true) {
    const children = childrenById.get(currentId) ?? [];
    if (children.length === 0) {
      return currentId;
    }
    if (children.length > 1) {
      return targetId;
    }
    const child = children[0]!;
    if (visited.has(child.id) || visibleIdSet.has(child.id) || !isHiddenTailMetadataEntry(child)) {
      return targetId;
    }
    visited.add(child.id);
    currentId = child.id;
  }
}

const SEGMENT_THEME_COLOR: Readonly<
  Record<ContextBreakdownSegmentKey, "accent" | "borderAccent" | "warning" | "muted" | "success">
> = {
  system_tools: "accent",
  folded: "borderAccent",
  selected_or_heavy: "warning",
  normal_history: "muted",
  active_tail: "success",
};

function renderColoredBreakdownBar(
  snapshot: ContextBreakdownSnapshot,
  barCells: number,
  theme: Theme,
  highlightSelection = false,
): string {
  const width = Math.max(0, Math.floor(barCells));
  if (width === 0) return "";
  if (snapshot.totalTokens <= 0) return theme.fg("dim", "░".repeat(width));

  const counts = allocateBreakdownBarCells(snapshot.segments, width);
  let out = "";
  for (let i = 0; i < snapshot.segments.length; i++) {
    const seg = snapshot.segments[i]!;
    const count = counts[i] ?? 0;
    if (count <= 0) continue;
    const chunk = CONTEXT_BREAKDOWN_GLYPHS[seg.key].repeat(count);
    const colored = theme.fg(SEGMENT_THEME_COLOR[seg.key], chunk);
    out += highlightSelection && seg.key === "selected_or_heavy" ? theme.bold(colored) : colored;
  }
  return out;
}

export class EnhancedTreeList implements Component {
  private readonly treeRoots: SessionTreeNode[];
  private flatNodes: FlatNode[] = [];
  private filteredNodes: FlatNode[] = [];
  private selectedIndex = 0;
  private readonly currentLeafId: string | null;
  private readonly activeBranchEntries: SessionEntry[];
  private readonly maxVisibleLines: number;
  private filterMode: FilterMode = "default";
  private searchQuery = "";
  private readonly toolCallMap = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  private multipleRoots = false;
  private showLabelTimestamps = false;
  private readonly activePathIds = new Set<string>();
  private readonly compactedOutIds = new Set<string>();
  private latestCompactionBoundaryId: string | null = null;
  private latestCompactionFirstKeptIdx = -1;
  private activeBranchOrder = new Map<string, number>();
  private compactionBoundaryMarkerId: string | null = null;
  private visibleParentMap = new Map<string, string | null>();
  private visibleChildrenMap = new Map<string | null, string[]>();
  private lastSelectedId: string | null = null;
  private readonly foldedNodes = new Set<string>();
  private rangeAnchorId: string | null = null;
  private statusNotice: string | null = null;
  private branchVersion = 0;
  private filterVersion = 0;
  private readonly rangeResolutionCache = new Map<string, SnappedRangeResolution>();
  private readonly pseudoCompactMarkers: PseudoCompactMarkers;
  private readonly contextWindow?: number;
  private readonly locale?: BuildLocale;
  private rangeCacheHits = 0;
  private rangeCacheMisses = 0;

  onAction?: (action: EnhancedTreeAction) => void;
  onCopy?: (text: string | undefined) => void;
  onLabelEdit?: (entryId: string, currentLabel: string | undefined) => void;

  constructor(
    tree: SessionTreeNode[],
    currentLeafId: string | null,
    activeBranchEntries: SessionEntry[],
    maxVisibleLines: number,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    initialSelectedId?: string,
    initialFilterMode?: FilterMode,
    pseudoCompactMarkers?: PseudoCompactMarkers,
    contextWindow?: number,
    locale?: BuildLocale,
  ) {
    this.treeRoots = tree;
    this.currentLeafId = currentLeafId;
    this.activeBranchEntries = activeBranchEntries;
    this.maxVisibleLines = maxVisibleLines;
    this.filterMode = initialFilterMode ?? "default";
    this.multipleRoots = tree.length > 1;
    this.pseudoCompactMarkers = pseudoCompactMarkers ?? {
      coveredIds: new Set(),
      startIds: new Set(),
      endIds: new Set(),
    };
    this.contextWindow = contextWindow;
    this.locale = locale;
    this.flatNodes = this.flattenTree(tree);
    this.buildActivePath();
    this.applyFilter();

    const targetId = initialSelectedId ?? currentLeafId;
    this.selectedIndex = this.findNearestVisibleIndex(targetId);
    this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? null;
  }

  private findNearestVisibleIndex(entryId: string | null): number {
    if (this.filteredNodes.length === 0) return 0;

    const entryMap = new Map<string, FlatNode>();
    for (const flatNode of this.flatNodes) {
      entryMap.set(flatNode.node.entry.id, flatNode);
    }
    const visibleIdToIndex = new Map(this.filteredNodes.map((node, i) => [node.node.entry.id, i]));

    let currentId = entryId;
    while (currentId !== null) {
      const index = visibleIdToIndex.get(currentId);
      if (index !== undefined) return index;
      const node = entryMap.get(currentId);
      if (!node) break;
      currentId = node.node.entry.parentId ?? null;
    }

    return this.filteredNodes.length - 1;
  }

  private buildActivePath(): void {
    this.activePathIds.clear();
    this.compactedOutIds.clear();
    this.latestCompactionBoundaryId = null;
    this.latestCompactionFirstKeptIdx = -1;
    this.activeBranchOrder.clear();

    let orderedActive: SessionEntry[] = this.activeBranchEntries;
    if (orderedActive.length === 0 && this.currentLeafId) {
      const entryMap = new Map<string, FlatNode>();
      for (const flatNode of this.flatNodes) {
        entryMap.set(flatNode.node.entry.id, flatNode);
      }
      const reversed: SessionEntry[] = [];
      let currentId: string | null = this.currentLeafId;
      while (currentId) {
        const node = entryMap.get(currentId);
        if (!node) break;
        reversed.push(node.node.entry);
        currentId = node.node.entry.parentId ?? null;
      }
      orderedActive = reversed.reverse();
    }

    for (let i = 0; i < orderedActive.length; i++) {
      const entry = orderedActive[i]!;
      this.activePathIds.add(entry.id);
      this.activeBranchOrder.set(entry.id, i);
    }

    let latestCompactionIdx = -1;
    let latestCompaction: SessionEntry | undefined;
    for (let i = orderedActive.length - 1; i >= 0; i--) {
      if (orderedActive[i]?.type === "compaction") {
        latestCompactionIdx = i;
        latestCompaction = orderedActive[i];
        break;
      }
    }

    if (latestCompaction && latestCompaction.type === "compaction" && latestCompactionIdx >= 0) {
      const firstKeptIdx =
        latestCompaction.firstKeptEntryId === latestCompaction.id
          ? latestCompactionIdx
          : (this.activeBranchOrder.get(latestCompaction.firstKeptEntryId ?? "") ?? -1);
      if (firstKeptIdx >= 0) {
        this.latestCompactionFirstKeptIdx = firstKeptIdx;
        this.latestCompactionBoundaryId = orderedActive[firstKeptIdx]?.id ?? null;
        for (let i = 0; i < firstKeptIdx; i++) {
          this.compactedOutIds.add(orderedActive[i]!.id);
        }
      }
    }
  }

  private flattenTree(roots: SessionTreeNode[]): FlatNode[] {
    const result: FlatNode[] = [];
    this.toolCallMap.clear();
    type StackItem = [
      SessionTreeNode,
      number,
      boolean,
      boolean,
      boolean,
      GutterSegment[],
      boolean,
    ];
    const stack: StackItem[] = [];

    const containsActive = new Map<SessionTreeNode, boolean>();
    const leafId = this.currentLeafId;
    {
      const allNodes: SessionTreeNode[] = [];
      const preOrderStack = [...roots];
      while (preOrderStack.length > 0) {
        const node = preOrderStack.pop()!;
        allNodes.push(node);
        for (let i = node.children.length - 1; i >= 0; i--) {
          preOrderStack.push(node.children[i]!);
        }
      }
      for (let i = allNodes.length - 1; i >= 0; i--) {
        const node = allNodes[i]!;
        let has = leafId !== null && node.entry.id === leafId;
        for (const child of node.children) {
          if (containsActive.get(child)) has = true;
        }
        containsActive.set(node, has);
      }
    }

    const multipleRoots = roots.length > 1;
    const orderedRoots = [...roots].sort(
      (a, b) => Number(containsActive.get(b)) - Number(containsActive.get(a)),
    );
    for (let i = orderedRoots.length - 1; i >= 0; i--) {
      const isLast = i === orderedRoots.length - 1;
      stack.push([
        orderedRoots[i]!,
        multipleRoots ? 1 : 0,
        multipleRoots,
        multipleRoots,
        isLast,
        [],
        multipleRoots,
      ]);
    }

    while (stack.length > 0) {
      const [node, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild] =
        stack.pop()!;

      const entry = node.entry;
      if (entry.type === "message" && entry.message.role === "assistant") {
        const content = entry.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === "object" && block !== null && "type" in block && block.type === "toolCall") {
              const tc = block as { id: string; name: string; arguments: Record<string, unknown> };
              this.toolCallMap.set(tc.id, { name: tc.name, arguments: tc.arguments ?? {} });
            }
          }
        }
      }

      result.push({ node, indent, showConnector, isLast, gutters, isVirtualRootChild });

      const children = node.children;
      const multipleChildren = children.length > 1;
      const prioritized: SessionTreeNode[] = [];
      const rest: SessionTreeNode[] = [];
      for (const child of children) {
        if (containsActive.get(child)) prioritized.push(child);
        else rest.push(child);
      }
      const orderedChildren = [...prioritized, ...rest];

      let childIndent: number;
      if (multipleChildren) {
        childIndent = indent + 1;
      } else if (justBranched && indent > 0) {
        childIndent = indent + 1;
      } else {
        childIndent = indent;
      }

      const connectorDisplayed = showConnector && !isVirtualRootChild;
      const currentDisplayIndent = this.multipleRoots ? Math.max(0, indent - 1) : indent;
      const connectorPosition = Math.max(0, currentDisplayIndent - 1);
      const childGutters = connectorDisplayed
        ? [...gutters, { position: connectorPosition, show: !isLast }]
        : gutters;

      for (let i = orderedChildren.length - 1; i >= 0; i--) {
        const childIsLast = i === orderedChildren.length - 1;
        stack.push([
          orderedChildren[i]!,
          childIndent,
          multipleChildren,
          multipleChildren,
          childIsLast,
          childGutters,
          false,
        ]);
      }
    }

    return result;
  }

  private applyFilter(): void {
    this.filterVersion++;
    this.rangeResolutionCache.clear();
    if (this.filteredNodes.length > 0) {
      this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? this.lastSelectedId;
    }

    const searchTokens = this.searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
    this.filteredNodes = this.flatNodes.filter((flatNode) => {
      const entry = flatNode.node.entry;
      if (entry.type === "usage") return false;

      const isCurrentLeaf = entry.id === this.currentLeafId;
      if (entry.type === "message" && entry.message.role === "assistant" && !isCurrentLeaf) {
        const msg = entry.message;
        const hasText = this.hasTextContent(msg.content);
        const isErrorOrAborted =
          Boolean(msg.stopReason) && msg.stopReason !== "stop" && msg.stopReason !== "toolUse";
        if (!hasText && !isErrorOrAborted) {
          return false;
        }
      }

      let passesFilter = true;
      const isSettingsEntry =
        entry.type === "label" ||
        entry.type === "context_edit" ||
        entry.type === "custom" ||
        entry.type === "model_change" ||
        entry.type === "thinking_level_change" ||
        entry.type === "session_info";

      switch (this.filterMode) {
        case "user-only":
          passesFilter = entry.type === "message" && entry.message.role === "user";
          break;
        case "no-tools":
          passesFilter = !isSettingsEntry && !(entry.type === "message" && entry.message.role === "toolResult");
          break;
        case "labeled-only":
          passesFilter = flatNode.node.label !== undefined;
          break;
        case "all":
          passesFilter = true;
          break;
        default:
          passesFilter = !isSettingsEntry;
          break;
      }

      if (!passesFilter) return false;

      if (searchTokens.length > 0) {
        const nodeText = this.getSearchableText(flatNode.node).toLowerCase();
        return searchTokens.every((token) => nodeText.includes(token));
      }
      return true;
    });

    if (this.foldedNodes.size > 0) {
      const skipSet = new Set<string>();
      for (const flatNode of this.flatNodes) {
        const { id, parentId } = flatNode.node.entry;
        if (parentId != null && (this.foldedNodes.has(parentId) || skipSet.has(parentId))) {
          skipSet.add(id);
        }
      }
      this.filteredNodes = this.filteredNodes.filter((flatNode) => !skipSet.has(flatNode.node.entry.id));
    }

    this.recalculateVisualStructure();
    this.compactionBoundaryMarkerId = null;
    if (this.compactedOutIds.size > 0 && this.latestCompactionFirstKeptIdx >= 0) {
      const visibleIds = new Set(this.filteredNodes.map((n) => n.node.entry.id));
      if (this.latestCompactionBoundaryId && visibleIds.has(this.latestCompactionBoundaryId)) {
        this.compactionBoundaryMarkerId = this.latestCompactionBoundaryId;
      } else {
        for (const flatNode of this.filteredNodes) {
          const order = this.activeBranchOrder.get(flatNode.node.entry.id);
          if (order !== undefined && order >= this.latestCompactionFirstKeptIdx) {
            this.compactionBoundaryMarkerId = flatNode.node.entry.id;
            break;
          }
        }
      }
    }

    if (this.lastSelectedId) {
      this.selectedIndex = this.findNearestVisibleIndex(this.lastSelectedId);
    } else if (this.selectedIndex >= this.filteredNodes.length) {
      this.selectedIndex = Math.max(0, this.filteredNodes.length - 1);
    }

    if (this.filteredNodes.length > 0) {
      this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? this.lastSelectedId;
    }
  }

  private recalculateVisualStructure(): void {
    if (this.filteredNodes.length === 0) return;
    const visibleIds = new Set(this.filteredNodes.map((n) => n.node.entry.id));
    const entryMap = new Map<string, FlatNode>();
    for (const flatNode of this.flatNodes) {
      entryMap.set(flatNode.node.entry.id, flatNode);
    }

    const findVisibleAncestor = (nodeId: string): string | null => {
      let currentId = entryMap.get(nodeId)?.node.entry.parentId ?? null;
      while (currentId !== null) {
        if (visibleIds.has(currentId)) return currentId;
        currentId = entryMap.get(currentId)?.node.entry.parentId ?? null;
      }
      return null;
    };

    const visibleParent = new Map<string, string | null>();
    const visibleChildren = new Map<string | null, string[]>();
    visibleChildren.set(null, []);

    for (const flatNode of this.filteredNodes) {
      const nodeId = flatNode.node.entry.id;
      const ancestorId = findVisibleAncestor(nodeId);
      visibleParent.set(nodeId, ancestorId);
      if (!visibleChildren.has(ancestorId)) {
        visibleChildren.set(ancestorId, []);
      }
      visibleChildren.get(ancestorId)!.push(nodeId);
    }

    const visibleRootIds = visibleChildren.get(null)!;
    this.multipleRoots = visibleRootIds.length > 1;

    const filteredNodeMap = new Map<string, FlatNode>();
    for (const flatNode of this.filteredNodes) {
      filteredNodeMap.set(flatNode.node.entry.id, flatNode);
    }

    type StackItem = [string, number, boolean, boolean, boolean, GutterSegment[], boolean];
    const stack: StackItem[] = [];
    for (let i = visibleRootIds.length - 1; i >= 0; i--) {
      const isLast = i === visibleRootIds.length - 1;
      stack.push([
        visibleRootIds[i]!,
        this.multipleRoots ? 1 : 0,
        this.multipleRoots,
        this.multipleRoots,
        isLast,
        [],
        this.multipleRoots,
      ]);
    }

    while (stack.length > 0) {
      const [nodeId, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild] =
        stack.pop()!;
      const flatNode = filteredNodeMap.get(nodeId);
      if (!flatNode) continue;

      flatNode.indent = indent;
      flatNode.showConnector = showConnector;
      flatNode.isLast = isLast;
      flatNode.gutters = gutters;
      flatNode.isVirtualRootChild = isVirtualRootChild;

      const children = visibleChildren.get(nodeId) ?? [];
      const multipleChildren = children.length > 1;

      let childIndent: number;
      if (multipleChildren) {
        childIndent = indent + 1;
      } else if (justBranched && indent > 0) {
        childIndent = indent + 1;
      } else {
        childIndent = indent;
      }

      const connectorDisplayed = showConnector && !isVirtualRootChild;
      const currentDisplayIndent = this.multipleRoots ? Math.max(0, indent - 1) : indent;
      const connectorPosition = Math.max(0, currentDisplayIndent - 1);
      const childGutters = connectorDisplayed
        ? [...gutters, { position: connectorPosition, show: !isLast }]
        : gutters;

      for (let i = children.length - 1; i >= 0; i--) {
        const childIsLast = i === children.length - 1;
        stack.push([
          children[i]!,
          childIndent,
          multipleChildren,
          multipleChildren,
          childIsLast,
          childGutters,
          false,
        ]);
      }
    }

    this.visibleParentMap = visibleParent;
    this.visibleChildrenMap = visibleChildren;
  }

  private getSearchableText(node: SessionTreeNode): string {
    const entry = node.entry;
    const parts: string[] = [];
    if (node.label) parts.push(node.label);

    switch (entry.type) {
      case "message": {
        const msg = entry.message;
        parts.push(msg.role);
        if ("content" in msg && msg.content) {
          parts.push(this.extractContent(msg.content, 512));
        }
        if (msg.role === "bashExecution" && msg.command) {
          parts.push(detachBoundedSlice(msg.command, 512));
        }
        break;
      }
      case "custom_message":
        parts.push(entry.customType);
        parts.push(this.extractContent(entry.content, 512));
        break;
      case "compaction":
        parts.push("compaction");
        break;
      case "branch_summary":
        parts.push("branch summary", detachBoundedSlice(entry.summary ?? "", 512));
        break;
      case "session_info":
        parts.push("title");
        if (entry.name) parts.push(entry.name);
        break;
      case "model_change":
        parts.push("model", entry.modelId);
        break;
      case "thinking_level_change":
        parts.push("thinking", entry.thinkingLevel);
        break;
      case "custom":
        parts.push("custom", entry.customType);
        break;
      case "context_edit":
        parts.push("context edit", entry.replacement === null ? "omit" : "replace", entry.targetId);
        break;
      case "label":
        parts.push("label", entry.label ?? "");
        break;
    }
    return parts.join(" ");
  }

  invalidate(): void {}

  getSearchQuery(): string {
    return this.searchQuery;
  }

  getRangeAnchorId(): string | null {
    return this.rangeAnchorId;
  }

  getStatusNotice(): string | null {
    return this.statusNotice;
  }

  getSelectedNode(): SessionTreeNode | undefined {
    return this.filteredNodes[this.selectedIndex]?.node;
  }

  private resolveRangeCached(anchorId: string, cursorId: string): SnappedRangeResolution {
    const key = `${this.branchVersion}\0${this.filterVersion}\0${anchorId}\0${cursorId}`;
    const cached = this.rangeResolutionCache.get(key);
    if (cached !== undefined) {
      this.rangeCacheHits++;
      return cached;
    }
    this.rangeCacheMisses++;
    if (this.rangeResolutionCache.size >= 256) {
      this.rangeResolutionCache.clear();
    }
    const resolved = resolveSnappedRange(this.activeBranchEntries, anchorId, cursorId);
    this.rangeResolutionCache.set(key, resolved);
    return resolved;
  }

  getRangeResolutionCacheStats(): { hits: number; misses: number; size: number } {
    return {
      hits: this.rangeCacheHits,
      misses: this.rangeCacheMisses,
      size: this.rangeResolutionCache.size,
    };
  }

  getCurrentRangeResolution(): SnappedRangeResolution | undefined {
    if (!this.rangeAnchorId) return undefined;
    const cursorId = this.getSelectedNode()?.entry.id;
    if (!cursorId) return undefined;
    return this.resolveRangeCached(this.rangeAnchorId, cursorId);
  }

  copySelected(): void {
    const node = this.getSelectedNode();
    this.onCopy?.(node ? this.getEntryCopyText(node) : undefined);
  }

  updateNodeLabel(entryId: string, label: string | undefined, labelTimestamp?: string): void {
    for (const flatNode of this.flatNodes) {
      if (flatNode.node.entry.id === entryId) {
        flatNode.node.label = label;
        flatNode.node.labelTimestamp = label ? (labelTimestamp ?? new Date().toISOString()) : undefined;
        break;
      }
    }
  }

  private getStatusLabels(): string {
    let labels = "";
    switch (this.filterMode) {
      case "no-tools":
        labels += " [no-tools]";
        break;
      case "user-only":
        labels += " [user]";
        break;
      case "labeled-only":
        labels += " [labeled]";
        break;
      case "all":
        labels += " [all]";
        break;
    }
    if (this.showLabelTimestamps) {
      labels += " [+label time]";
    }
    if (this.rangeAnchorId) {
      labels += " [range mode]";
    }
    if (this.pseudoCompactMarkers.coveredIds.size > 0) {
      labels += ` [pending prune: ${this.pseudoCompactMarkers.endIds.size}]`;
    }
    return labels;
  }

  renderContextOverview(width: number): string[] {
    if (width <= 0) return [];
    const theme = this.theme;
    const msg = getMessages(this.locale);
    // Weakly probe globalThis[Symbol.for("pi.selfCompaction.spi.v1")] via range-compaction helper.
    void SELF_COMPACTION_SPI_SYMBOL;
    const snapshot = resolveContextBreakdownSnapshot(this.activeBranchEntries, {
      contextWindow: this.contextWindow,
      locale: this.locale,
    });
    const sourceTag = snapshot.usedProviderUsage ? msg.breakdownSourceUsage : msg.breakdownSourceEst;
    const totalStr = formatCompactTokens(snapshot.totalTokens);
    const windowStr =
      snapshot.contextWindow !== null && snapshot.percent !== null
        ? `${totalStr}/${formatCompactTokens(snapshot.contextWindow)} (${snapshot.percent.toFixed(0)}% ${sourceTag})`
        : `${totalStr} ${sourceTag}`;
    const calSuffix =
      (snapshot.calibrationDeltaTokens ?? 0) > 0
        ? ` · ${msg.breakdownCalibratedSuffix(formatCompactTokens(snapshot.calibrationDeltaTokens!))}`
        : "";
    const barCells = resolveBreakdownBarCells(width);
    const barPart =
      barCells > 0 ? `[${renderColoredBreakdownBar(snapshot, barCells, theme)}] ` : "";
    const mainLine = `  ${theme.fg("muted", `${msg.breakdownLabel}:`)} ${barPart}${windowStr}${calSuffix}`;
    const lines = [truncateToWidth(mainLine, width)];
    if (width >= 60) {
      lines.push(truncateToWidth(`  ${theme.fg("dim", msg.breakdownLegend)}`, width));
    }
    return lines;
  }

  render(width: number): string[] {
    const lines: string[] = [];
    const theme = this.theme;

    if (this.filteredNodes.length === 0) {
      lines.push(truncateToWidth(theme.fg("muted", "  No entries found"), width));
      lines.push(truncateToWidth(theme.fg("muted", `  (0/0)${this.getStatusLabels()}`), width));
      return lines;
    }

    const rangeResolution = this.getCurrentRangeResolution();
    if (rangeResolution) {
      if (rangeResolution.valid) {
        const snapHint = rangeResolution.clampedToCompactionBoundary
          ? " (clamped to compaction boundary)"
          : rangeResolution.snapped
            ? " (turn-aligned)"
            : "";
        const banner =
          `  ${theme.fg("warning", "◆ Range:")} ` +
          `${theme.bold(`${rangeResolution.rangeEntries.length} entries`)} ` +
          `(~${formatCompactTokens(rangeResolution.estimatedTokens)} tokens${snapHint}, ` +
          `keep head=${rangeResolution.headEntries.length} · tail=${rangeResolution.tailEntries.length}) ` +
          theme.fg("muted", "— Enter/Shift+C compact · Esc/Tab(anchor) clear");
        lines.push(truncateToWidth(banner, width));
        if (rangeResolution.notice) {
          lines.push(truncateToWidth(`  ${theme.fg("warning", rangeResolution.notice)}`, width));
        }
        const msg = getMessages(this.locale);
        const projection = buildRangeCompressionProjection(
          this.activeBranchEntries,
          rangeResolution,
          { contextWindow: this.contextWindow, locale: this.locale },
        );
        const barCells = resolveBreakdownBarCells(width);
        const sourceTag = projection.before.usedProviderUsage
          ? msg.breakdownSourceUsage
          : msg.breakdownSourceEst;
        const beforeBar =
          barCells > 0
            ? `[${renderColoredBreakdownBar(projection.before, barCells, theme, true)}] `
            : "";
        const afterBar =
          barCells > 0
            ? `[${renderColoredBreakdownBar(projection.after, barCells, theme, false)}] `
            : "";
        const beforeTotal = formatCompactTokens(projection.before.totalTokens);
        const afterTotal = formatCompactTokens(projection.after.totalTokens);
        const beforeLine =
          `  ${theme.fg("muted", `${msg.breakdownBeforeLabel}:`)} ${beforeBar}` +
          `${beforeTotal} (${sourceTag})`;
        const savedStr = formatCompactTokens(projection.savedTokens);
        const summaryStr = formatCompactTokens(projection.estimatedSummaryTokens);
        const deltaPctStr = projection.deltaPct.toFixed(1);
        const afterLine =
          `  ${theme.fg("muted", `${msg.breakdownAfterEstLabel}:`)} ${afterBar}` +
          `${afterTotal} · ${msg.rangeProjectionSummary(savedStr, deltaPctStr, summaryStr)}`;
        lines.push(truncateToWidth(beforeLine, width));
        lines.push(truncateToWidth(afterLine, width));
        if (projection.limitedBenefit) {
          lines.push(
            truncateToWidth(
              `  ${theme.fg("warning", msg.rangeLimitedBenefit(formatCompactTokens(projection.rangeTokens)))}`,
              width,
            ),
          );
        }
      } else {
        const banner =
          `  ${theme.fg("error", "⚠ Range invalid:")} ` +
          `${theme.fg("warning", rangeResolution.reason)} ` +
          theme.fg("muted", "— Esc/Tab(anchor) clear");
        lines.push(truncateToWidth(banner, width));
      }
      if (this.statusNotice) {
        lines.push(truncateToWidth(`  ${theme.fg("warning", this.statusNotice)}`, width));
      }
    } else if (this.statusNotice) {
      lines.push(truncateToWidth(`  ${theme.fg("warning", this.statusNotice)}`, width));
    }

    const startIndex = Math.max(
      0,
      Math.min(
        this.selectedIndex - Math.floor(this.maxVisibleLines / 2),
        this.filteredNodes.length - this.maxVisibleLines,
      ),
    );
    const endIndex = Math.min(startIndex + this.maxVisibleLines, this.filteredNodes.length);

    const renderedRows: RenderedRow[] = [];
    for (let i = startIndex; i < endIndex; i++) {
      const flatNode = this.filteredNodes[i]!;
      const entry = flatNode.node.entry;
      const isSelected = i === this.selectedIndex;
      const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
      const displayIndent = this.multipleRoots ? Math.max(0, flatNode.indent - 1) : flatNode.indent;
      const connector =
        flatNode.showConnector && !flatNode.isVirtualRootChild
          ? flatNode.isLast
            ? "└─ "
            : "├─ "
          : "";
      const connectorPosition = connector ? displayIndent - 1 : -1;

      const totalChars = displayIndent * 3;
      const prefixChars: string[] = [];
      const isFolded = this.foldedNodes.has(entry.id);
      for (let c = 0; c < totalChars; c++) {
        const level = Math.floor(c / 3);
        const posInLevel = c % 3;
        const gutter = flatNode.gutters.find((g) => g.position === level);
        if (gutter) {
          prefixChars.push(posInLevel === 0 ? (gutter.show ? "│" : " ") : " ");
        } else if (connector && level === connectorPosition) {
          if (posInLevel === 0) {
            prefixChars.push(flatNode.isLast ? "└" : "├");
          } else if (posInLevel === 1) {
            const foldable = this.isFoldable(entry.id);
            prefixChars.push(isFolded ? "⊞" : foldable ? "⊟" : "─");
          } else {
            prefixChars.push(" ");
          }
        } else {
          prefixChars.push(" ");
        }
      }
      const prefix = prefixChars.join("");
      const showsFoldInConnector = flatNode.showConnector && !flatNode.isVirtualRootChild;
      const foldMarker = isFolded && !showsFoldInConnector ? theme.fg("accent", "⊞ ") : "";

      const isOnActivePath = this.activePathIds.has(entry.id);
      const isCompactedOut = this.compactedOutIds.has(entry.id);
      const isPseudoCovered = this.pseudoCompactMarkers.coveredIds.has(entry.id);
      const isPseudoStart = this.pseudoCompactMarkers.startIds.has(entry.id);
      const isPseudoEnd = this.pseudoCompactMarkers.endIds.has(entry.id);
      const inValidRange = rangeResolution?.valid === true && rangeResolution.rangeEntryIds.has(entry.id);
      const isRangeEndpoint =
        (rangeResolution?.valid === true &&
          (entry.id === rangeResolution.startEntryId || entry.id === rangeResolution.endEntryId)) ||
        entry.id === this.rangeAnchorId;

      if (this.compactionBoundaryMarkerId && entry.id === this.compactionBoundaryMarkerId) {
        const sepBody = theme.fg(
          "borderAccent",
          "── compaction boundary (entries above are [out]) ──",
        );
        renderedRows.push({
          gutter: "  ",
          body: sepBody,
          anchorCol: 0,
          bodyWidth: visibleWidth(sepBody),
          isSelected: false,
        });
      }

      let pathMarker = "";
      if (isRangeEndpoint) {
        pathMarker = theme.fg("warning", "◆ ");
      } else if (inValidRange) {
        pathMarker = theme.fg("warning", "┃ ");
      } else if (isCompactedOut) {
        pathMarker = theme.fg("dim", "• ");
      } else if (isOnActivePath) {
        pathMarker = theme.fg("accent", "• ");
      }

      const outTag = isCompactedOut ? theme.fg("dim", "[out] ") : "";
      const pseudoTag =
        isPseudoStart || isPseudoEnd
          ? theme.fg(
              "warning",
              `${isPseudoStart ? "[pseudo-compact start]" : ""}${isPseudoStart && isPseudoEnd ? " " : ""}${isPseudoEnd ? "[pseudo-compact end]" : ""} `,
            )
          : "";
      const label = flatNode.node.label ? theme.fg("warning", `[${flatNode.node.label}] `) : "";
      const labelTimestamp =
        this.showLabelTimestamps && flatNode.node.label && flatNode.node.labelTimestamp
          ? theme.fg("muted", `${this.formatLabelTimestamp(flatNode.node.labelTimestamp)} `)
          : "";
      const rawContent = this.getEntryDisplayText(flatNode.node, isSelected);
      // SGR 9 (strikethrough) + dim, closed with SGR 29 to preserve outer selectedBg.
      const content = isPseudoCovered
        ? theme.fg("dim", `\x1b[9m${rawContent}\x1b[29m`)
        : rawContent;
      const prefixPart = theme.fg("dim", prefix) + foldMarker + pathMarker;
      const anchorCol = visibleWidth(prefixPart);

      let gutter = cursor;
      let body = prefixPart + pseudoTag + outTag + label + labelTimestamp + content;
      if (isSelected) {
        gutter = theme.bg("selectedBg", gutter);
        body = theme.bg("selectedBg", body);
      }
      renderedRows.push({ gutter, body, anchorCol, bodyWidth: visibleWidth(body), isSelected });
    }

    lines.push(...renderHorizontalViewport(renderedRows, width));
    lines.push(
      truncateToWidth(
        theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredNodes.length})${this.getStatusLabels()}`),
        width,
      ),
    );
    return lines;
  }

  private getEntryDisplayText(node: SessionTreeNode, isSelected: boolean): string {
    const entry = node.entry;
    const theme = this.theme;
    let result = "";

    switch (entry.type) {
      case "message": {
        const msg = entry.message;
        const role = msg.role;
        if (role === "user") {
          const content = normalizeBounded(this.extractContent(msg.content, 200), 200);
          result = theme.fg("accent", "user: ") + content;
        } else if (role === "assistant") {
          const textContent = normalizeBounded(this.extractContent(msg.content, 200), 200);
          if (textContent) {
            result = theme.fg("success", "assistant: ") + textContent;
          } else if (msg.stopReason === "aborted") {
            result = theme.fg("success", "assistant: ") + theme.fg("muted", "(aborted)");
          } else if (msg.errorMessage) {
            const errMsg = normalizeBounded(msg.errorMessage, 80);
            result = theme.fg("success", "assistant: ") + theme.fg("error", errMsg);
          } else {
            result = theme.fg("success", "assistant: ") + theme.fg("muted", "(no content)");
          }
        } else if (role === "toolResult") {
          const toolCall = msg.toolCallId ? this.toolCallMap.get(msg.toolCallId) : undefined;
          if (toolCall) {
            result = theme.fg("muted", this.formatToolCall(toolCall.name, toolCall.arguments));
          } else {
            result = theme.fg("muted", `[${msg.toolName ?? "tool"}]`);
          }
        } else if (role === "bashExecution") {
          result = theme.fg("dim", `[bash]: ${normalizeBounded(msg.command ?? "", 200)}`);
        } else {
          result = theme.fg("dim", `[${role}]`);
        }
        break;
      }
      case "custom_message": {
        const content = normalizeBounded(this.extractContent(entry.content, 200), 200);
        result = theme.fg("customMessageLabel", `[${entry.customType}]: `) + content;
        break;
      }
      case "compaction": {
        const tokens = Math.round(entry.tokensBefore / 1000);
        result = theme.fg("borderAccent", `[compaction: ${tokens}k tokens]`);
        break;
      }
      case "branch_summary":
        result = theme.fg("warning", "[branch summary]: ") + normalizeBounded(entry.summary ?? "", 200);
        break;
      case "model_change":
        result = theme.fg("dim", `[model: ${entry.modelId}]`);
        break;
      case "thinking_level_change":
        result = theme.fg("dim", `[thinking: ${entry.thinkingLevel}]`);
        break;
      case "custom":
        result = theme.fg("dim", `[custom: ${entry.customType}]`);
        break;
      case "context_edit":
        result = theme.fg("dim", `[context ${entry.replacement === null ? "omit" : "replace"}: ${entry.targetId}]`);
        break;
      case "label":
        result = theme.fg("dim", `[label: ${entry.label ?? "(cleared)"}]`);
        break;
      case "session_info":
        result = entry.name
          ? [theme.fg("dim", "[title: "), theme.fg("dim", entry.name), theme.fg("dim", "]")].join("")
          : [theme.fg("dim", "[title: "), theme.italic(theme.fg("dim", "empty")), theme.fg("dim", "]")].join("");
        break;
    }

    return isSelected ? theme.bold(result) : result;
  }

  private formatLabelTimestamp(timestamp: string): string {
    const date = new Date(timestamp);
    const now = new Date();
    const hours = date.getHours().toString().padStart(2, "0");
    const minutes = date.getMinutes().toString().padStart(2, "0");
    const time = `${hours}:${minutes}`;
    if (
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate()
    ) {
      return time;
    }
    const month = date.getMonth() + 1;
    const day = date.getDate();
    if (date.getFullYear() === now.getFullYear()) {
      return `${month}/${day} ${time}`;
    }
    const year = date.getFullYear().toString().slice(-2);
    return `${year}/${month}/${day} ${time}`;
  }

  private extractContent(content: unknown, maxLen = 200): string {
    if (typeof content === "string") {
      return detachBoundedSlice(content, maxLen);
    }
    if (!Array.isArray(content) || maxLen <= 0) return "";
    let result = "";
    for (const block of content) {
      if (
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        (block as { type?: string }).type === "text"
      ) {
        const text = String((block as { text?: string }).text ?? "");
        if (text.length === 0) continue;
        const remaining = maxLen - result.length;
        if (remaining <= 0) break;
        result += detachBoundedSlice(text, remaining);
        if (result.length >= maxLen) break;
      }
    }
    return result;
  }

  private extractFullContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    let result = "";
    for (const block of content) {
      if (typeof block === "object" && block !== null && "type" in block && (block as { type?: string }).type === "text") {
        result += String((block as { text?: string }).text ?? "");
      }
    }
    return result;
  }

  private getEntryCopyText(node: SessionTreeNode): string | undefined {
    const entry = node.entry;
    let text: string | undefined;
    switch (entry.type) {
      case "message":
        if (entry.message.role === "bashExecution") {
          text = entry.message.command;
        } else if ("content" in entry.message) {
          text = this.extractFullContent(entry.message.content);
          if (!text && entry.message.role === "assistant") {
            text = entry.message.errorMessage;
          }
        }
        break;
      case "custom_message":
        text = this.extractFullContent(entry.content);
        break;
      case "compaction":
        text = entry.summary;
        break;
      case "branch_summary":
        text = entry.summary;
        break;
    }
    return text?.trim() ? text : undefined;
  }

  private hasTextContent(content: unknown): boolean {
    if (typeof content === "string") return hasNonWhitespace(content);
    if (Array.isArray(content)) {
      for (const block of content) {
        if (
          typeof block === "object" &&
          block !== null &&
          "type" in block &&
          (block as { type?: string }).type === "text"
        ) {
          const text = (block as { text?: string }).text;
          if (typeof text === "string" && hasNonWhitespace(text)) return true;
        }
      }
    }
    return false;
  }

  private formatToolCall(name: string, args: Record<string, unknown>): string {
    switch (name) {
      case "read": {
        const path = shortenHomePath(String(args.path || args.file_path || ""));
        return `[read: ${path}${formatReadLineRange(args.offset as number | undefined, args.limit as number | undefined)}]`;
      }
      case "write": {
        const path = shortenHomePath(String(args.path || args.file_path || ""));
        return `[write: ${path}]`;
      }
      case "edit": {
        const path = shortenHomePath(String(args.path || args.file_path || ""));
        return `[edit: ${path}]`;
      }
      case "bash": {
        const rawCmd = String(args.command || "");
        const cmd = normalizeBounded(rawCmd, 50);
        return `[bash: ${cmd}${rawCmd.length > 50 ? "..." : ""}]`;
      }
      case "grep": {
        const pattern = detachBoundedSlice(String(args.pattern || ""), 80);
        const path = shortenHomePath(String(args.path || "."));
        return `[grep: /${pattern}/ in ${path}]`;
      }
      case "find": {
        const pattern = detachBoundedSlice(String(args.pattern || ""), 80);
        const path = shortenHomePath(String(args.path || "."));
        return `[find: ${pattern} in ${path}]`;
      }
      case "ls": {
        const path = shortenHomePath(String(args.path || "."));
        return `[ls: ${path}]`;
      }
      default: {
        return `[${name}: ${formatArgsPreview(args, 40)}]`;
      }
    }
  }

  private toggleOrSetRangeAnchor(mode: "toggle" | "reanchor"): void {
    const selectedId = this.getSelectedNode()?.entry.id;
    if (!selectedId) return;

    if (this.rangeAnchorId === null) {
      if (!this.activePathIds.has(selectedId)) {
        this.statusNotice = "Range anchor must be set on the active branch (•).";
        return;
      }
      this.rangeAnchorId = selectedId;
      this.statusNotice = null;
      return;
    }

    if (this.rangeAnchorId === selectedId) {
      this.rangeAnchorId = null;
      this.statusNotice = null;
      return;
    }

    if (mode === "toggle") {
      this.statusNotice =
        "Range already marked — press Enter or Shift+C to compact, Esc (or Tab on anchor) to clear.";
      return;
    }

    if (!this.activePathIds.has(selectedId)) {
      this.statusNotice = "Range anchor must be set on the active branch (•).";
      return;
    }

    this.rangeAnchorId = selectedId;
    this.statusNotice = null;
  }

  private triggerCompactRange(): void {
    const selectedId = this.getSelectedNode()?.entry.id;
    if (!selectedId) return;

    const anchorId = this.rangeAnchorId ?? selectedId;
    const resolution = this.resolveRangeCached(anchorId, selectedId);
    if (!resolution.valid) {
      this.statusNotice = resolution.reason;
      return;
    }

    this.statusNotice = null;
    this.onAction?.({
      type: "compact-range",
      anchorEntryId: anchorId,
      cursorEntryId: selectedId,
      startEntryId: resolution.startEntryId,
      endEntryId: resolution.endEntryId,
    });
  }

  handleInput(keyData: string): void {
    const kb = this.keybindings;
    this.statusNotice = null;

    // Range selection, compaction, prune & delete-subtree shortcuts
    // (Shift-letter shortcuts only fire when searchQuery is empty to avoid search input conflicts)
    if (matchesKey(keyData, "tab")) {
      this.toggleOrSetRangeAnchor("toggle");
      return;
    }
    if (matchesKey(keyData, "alt+p") || (!this.searchQuery && matchesKey(keyData, "shift+p"))) {
      this.onAction?.({ type: "prune-session" });
      return;
    }
    if (matchesKey(keyData, "delete") || (!this.searchQuery && matchesKey(keyData, "shift+d"))) {
      const selected = this.getSelectedNode();
      if (selected) {
        this.onAction?.({ type: "delete-subtree", targetEntryId: selected.entry.id });
      }
      return;
    }
    if (!this.searchQuery && matchesKey(keyData, "shift+m")) {
      this.toggleOrSetRangeAnchor("reanchor");
      return;
    }
    if (!this.searchQuery && matchesKey(keyData, "shift+c")) {
      this.triggerCompactRange();
      return;
    }

    if (kb.matches(keyData, "tui.select.up")) {
      if (this.filteredNodes.length > 0) {
        this.selectedIndex = this.selectedIndex === 0 ? this.filteredNodes.length - 1 : this.selectedIndex - 1;
      }
    } else if (kb.matches(keyData, "tui.select.down")) {
      if (this.filteredNodes.length > 0) {
        this.selectedIndex = this.selectedIndex === this.filteredNodes.length - 1 ? 0 : this.selectedIndex + 1;
      }
    } else if (kb.matches(keyData, "app.tree.foldOrUp")) {
      const currentId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
      if (currentId && this.isFoldable(currentId) && !this.foldedNodes.has(currentId)) {
        this.foldedNodes.add(currentId);
        this.applyFilter();
      } else {
        this.selectedIndex = this.findBranchSegmentStart("up");
      }
    } else if (kb.matches(keyData, "app.tree.unfoldOrDown")) {
      const currentId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
      if (currentId && this.foldedNodes.has(currentId)) {
        this.foldedNodes.delete(currentId);
        this.applyFilter();
      } else {
        this.selectedIndex = this.findBranchSegmentStart("down");
      }
    } else if (kb.matches(keyData, "tui.editor.cursorLeft") || kb.matches(keyData, "tui.select.pageUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisibleLines);
    } else if (kb.matches(keyData, "tui.editor.cursorRight") || kb.matches(keyData, "tui.select.pageDown")) {
      this.selectedIndex = Math.min(Math.max(0, this.filteredNodes.length - 1), this.selectedIndex + this.maxVisibleLines);
    } else if (kb.matches(keyData, "tui.select.confirm")) {
      if (this.rangeAnchorId) {
        this.triggerCompactRange();
        return;
      }
      const selected = this.filteredNodes[this.selectedIndex];
      if (selected) {
        const visibleIdSet = new Set(this.filteredNodes.map((n) => n.node.entry.id));
        const targetEntryId = resolveEffectiveNavigationTarget(
          selected.node.entry.id,
          this.treeRoots,
          visibleIdSet,
          this.filterMode,
        );
        this.onAction?.({ type: "navigate", targetEntryId });
      }
    } else if (kb.matches(keyData, "app.message.copy")) {
      this.copySelected();
    } else if (kb.matches(keyData, "tui.select.cancel")) {
      if (this.searchQuery) {
        this.searchQuery = "";
        this.foldedNodes.clear();
        this.applyFilter();
      } else if (this.rangeAnchorId) {
        this.rangeAnchorId = null;
      } else {
        this.onAction?.({ type: "cancel" });
      }
    } else if (kb.matches(keyData, "app.tree.filter.default")) {
      this.filterMode = "default";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.noTools")) {
      this.filterMode = this.filterMode === "no-tools" ? "default" : "no-tools";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.userOnly")) {
      this.filterMode = this.filterMode === "user-only" ? "default" : "user-only";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.labeledOnly")) {
      this.filterMode = this.filterMode === "labeled-only" ? "default" : "labeled-only";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.all")) {
      this.filterMode = this.filterMode === "all" ? "default" : "all";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.cycleBackward")) {
      const modes: FilterMode[] = ["default", "no-tools", "user-only", "labeled-only", "all"];
      const currentIndex = modes.indexOf(this.filterMode);
      this.filterMode = modes[(currentIndex - 1 + modes.length) % modes.length]!;
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.cycleForward")) {
      const modes: FilterMode[] = ["default", "no-tools", "user-only", "labeled-only", "all"];
      const currentIndex = modes.indexOf(this.filterMode);
      this.filterMode = modes[(currentIndex + 1) % modes.length]!;
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "tui.editor.deleteCharBackward")) {
      if (this.searchQuery.length > 0) {
        this.searchQuery = this.searchQuery.slice(0, -1);
        this.foldedNodes.clear();
        this.applyFilter();
      }
    } else if (kb.matches(keyData, "app.tree.editLabel")) {
      const selected = this.filteredNodes[this.selectedIndex];
      if (selected && this.onLabelEdit) {
        this.onLabelEdit(selected.node.entry.id, selected.node.label);
      }
    } else if (kb.matches(keyData, "app.tree.toggleLabelTimestamp")) {
      this.showLabelTimestamps = !this.showLabelTimestamps;
    } else {
      const printable = decodePrintableKey(keyData);
      if (printable !== undefined) {
        this.searchQuery += printable;
        this.foldedNodes.clear();
        this.applyFilter();
        return;
      }
      const hasControlChars = [...keyData].some((ch) => {
        const code = ch.charCodeAt(0);
        return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
      });
      if (!hasControlChars && keyData.length > 0) {
        this.searchQuery += keyData;
        this.foldedNodes.clear();
        this.applyFilter();
      }
    }
  }

  private isFoldable(entryId: string): boolean {
    const children = this.visibleChildrenMap.get(entryId);
    if (!children || children.length === 0) return false;
    const parentId = this.visibleParentMap.get(entryId);
    if (parentId === null || parentId === undefined) return true;
    const siblings = this.visibleChildrenMap.get(parentId);
    return siblings !== undefined && siblings.length > 1;
  }

  private findBranchSegmentStart(direction: "up" | "down"): number {
    const selectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
    if (!selectedId) return this.selectedIndex;
    const indexByEntryId = new Map(this.filteredNodes.map((node, i) => [node.node.entry.id, i]));
    let currentId = selectedId;

    if (direction === "down") {
      while (true) {
        const children = this.visibleChildrenMap.get(currentId) ?? [];
        if (children.length === 0) return indexByEntryId.get(currentId) ?? this.selectedIndex;
        if (children.length > 1) return indexByEntryId.get(children[0]!) ?? this.selectedIndex;
        currentId = children[0]!;
      }
    }

    while (true) {
      const parentId = this.visibleParentMap.get(currentId) ?? null;
      if (parentId === null) return indexByEntryId.get(currentId) ?? this.selectedIndex;
      const children = this.visibleChildrenMap.get(parentId) ?? [];
      if (children.length > 1) {
        const segmentStart = indexByEntryId.get(currentId) ?? this.selectedIndex;
        if (segmentStart < this.selectedIndex) return segmentStart;
      }
      currentId = parentId;
    }
  }
}

class SearchLine implements Component {
  focused = false;
  constructor(
    private readonly treeList: EnhancedTreeList,
    private readonly theme: Theme,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    if (width <= 0) return [""];
    const query = this.treeList.getSearchQuery();
    const line = query
      ? `  ${this.theme.fg("muted", "Type to search:")} ${this.theme.fg("accent", query)}`
      : `  ${this.theme.fg("muted", "Type to search:")} `;
    if (!this.focused) return [truncateToWidth(line, width)];
    const content = truncateToWidth(line, Math.max(0, width - 1));
    return [`${content}${CURSOR_MARKER}\x1b[7m \x1b[27m`];
  }

  handleInput(_keyData: string): void {}
}

interface HelpItem {
  keys?: Keybinding[];
  rawKeys?: string;
  label: string;
  labelFirst?: boolean;
}

const ENHANCED_TREE_HELP_ITEMS: HelpItem[] = [
  { keys: ["tui.select.up", "tui.select.down"], label: "move" },
  { keys: ["tui.editor.cursorLeft", "tui.editor.cursorRight"], label: "page" },
  { keys: ["app.tree.foldOrUp", "app.tree.unfoldOrDown"], label: "branch" },
  { rawKeys: "Tab/Shift+M", label: "mark range" },
  { rawKeys: "Shift+C", label: "compact range" },
  { rawKeys: "Alt+P/Shift+P", label: "prune" },
  { rawKeys: "Del/Shift+D", label: "delete subtree" },
  { keys: ["app.message.copy"], label: "copy" },
  { keys: ["app.tree.editLabel"], label: "label" },
  { keys: ["app.tree.toggleLabelTimestamp"], label: "label time" },
  {
    keys: [
      "app.tree.filter.default",
      "app.tree.filter.noTools",
      "app.tree.filter.userOnly",
      "app.tree.filter.labeledOnly",
      "app.tree.filter.all",
    ],
    label: "filters",
    labelFirst: true,
  },
  { keys: ["app.tree.filter.cycleForward", "app.tree.filter.cycleBackward"], label: "cycle", labelFirst: true },
];

function compactRawKeys(keys: string[]): string {
  if (keys.length === 1) return keys[0]!;
  const parts = keys.map((key) => {
    const separatorIndex = key.lastIndexOf("+");
    return separatorIndex === -1
      ? { prefix: "", suffix: key }
      : { prefix: key.slice(0, separatorIndex + 1), suffix: key.slice(separatorIndex + 1) };
  });
  const prefix = parts[0]?.prefix ?? "";
  return prefix && parts.every((part) => part.prefix === prefix)
    ? `${prefix}${parts.map((part) => part.suffix).join("/")}`
    : keys.join("/");
}

class EnhancedTreeHelp implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
  ) {}

  invalidate(): void {}

  private formatHelpKeys(ids: Keybinding[]): string {
    const keys: string[] = [];
    for (const id of ids) {
      const key = this.keybindings.getKeys(id)[0];
      if (key !== undefined) keys.push(key);
    }
    if (keys.length === 0) return "";
    return compactRawKeys(keys)
      .replace(/\bpageUp\b/gi, "pgup")
      .replace(/\bpageDown\b/gi, "pgdn")
      .replace(/\bup\b/gi, "↑")
      .replace(/\bdown\b/gi, "↓")
      .replace(/\bleft\b/gi, "←")
      .replace(/\bright\b/gi, "→");
  }

  render(width: number): string[] {
    const items = ENHANCED_TREE_HELP_ITEMS.map(({ keys, rawKeys, label, labelFirst }) => {
      const text = rawKeys ?? (keys ? this.formatHelpKeys(keys) : "");
      if (!text) return label;
      return labelFirst ? `${label} ${text}` : `${text} ${label}`;
    });
    const availableWidth = Math.max(1, width);
    const indent = "  ";
    const separator = " · ";
    const lines: string[] = [];
    let currentLine = "";

    for (const item of items) {
      const candidate = currentLine
        ? `${currentLine}${separator}${item}`
        : visibleWidth(`${indent}${item}`) <= availableWidth
          ? `${indent}${item}`
          : item;
      if (!currentLine || visibleWidth(candidate) <= availableWidth) {
        currentLine = candidate;
        continue;
      }
      lines.push(...wrapTextWithAnsi(currentLine.trimEnd(), availableWidth));
      currentLine = visibleWidth(`${indent}${item}`) <= availableWidth ? `${indent}${item}` : item;
    }
    if (currentLine) {
      lines.push(...wrapTextWithAnsi(currentLine.trimEnd(), availableWidth));
    }
    return lines.map((line) => this.theme.fg("muted", line));
  }
}

class LabelInput implements Component, Focusable {
  private readonly input: Input;
  onSubmit?: (entryId: string, label: string | undefined) => void;
  onCancel?: () => void;

  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  constructor(
    private readonly entryId: string,
    currentLabel: string | undefined,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
  ) {
    this.input = new Input();
    if (currentLabel) {
      this.input.setValue(currentLabel);
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const lines: string[] = [];
    const indent = "  ";
    const availableWidth = Math.max(1, width - indent.length);
    lines.push(truncateToWidth(`${indent}${this.theme.fg("muted", "Label (empty to remove):")}`, width));
    lines.push(...this.input.render(availableWidth).map((line) => truncateToWidth(`${indent}${line}`, width)));
    lines.push(
      truncateToWidth(
        `${indent}${rawKeyHint("Enter", "save")}  ${rawKeyHint("Esc", "cancel")}`,
        width,
      ),
    );
    return lines;
  }

  handleInput(keyData: string): void {
    if (this.keybindings.matches(keyData, "tui.select.confirm")) {
      const value = this.input.getValue().trim();
      this.onSubmit?.(this.entryId, value || undefined);
    } else if (this.keybindings.matches(keyData, "tui.select.cancel")) {
      this.onCancel?.();
    } else {
      this.input.handleInput(keyData);
    }
  }
}

class ContextOverviewLine implements Component {
  constructor(private readonly treeList: EnhancedTreeList) {}
  invalidate(): void {}
  render(width: number): string[] {
    return this.treeList.renderContextOverview(width);
  }
}

export class EnhancedTreeSelectorComponent extends Container implements Focusable {
  private readonly treeList: EnhancedTreeList;
  private readonly searchLine: SearchLine;
  private labelInput: LabelInput | null = null;
  private readonly labelInputContainer: Container;
  private readonly treeContainer: Container;
  onCopy?: (text: string | undefined) => void;

  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchLine.focused = value && this.labelInput === null;
    if (this.labelInput) {
      this.labelInput.focused = value;
    }
  }

  constructor(
    tree: SessionTreeNode[],
    currentLeafId: string | null,
    activeBranchEntries: SessionEntry[],
    terminalHeight: number,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    onAction: (action: EnhancedTreeAction) => void,
    private readonly onLabelChangeCallback?: (entryId: string, label: string | undefined) => void,
    initialSelectedId?: string,
    initialFilterMode?: FilterMode,
    pseudoCompactMarkers?: PseudoCompactMarkers,
    contextWindow?: number,
    locale?: BuildLocale,
  ) {
    super();
    const maxVisibleLines = Math.max(5, Math.floor(terminalHeight / 2));
    const borderColor = (s: string) => this.theme.fg("border", s);

    this.treeList = new EnhancedTreeList(
      tree,
      currentLeafId,
      activeBranchEntries,
      maxVisibleLines,
      theme,
      keybindings,
      initialSelectedId,
      initialFilterMode,
      pseudoCompactMarkers,
      contextWindow,
      locale,
    );
    this.treeList.onAction = onAction;
    this.treeList.onCopy = (text) => this.onCopy?.(text);
    this.treeList.onLabelEdit = (entryId, currentLabel) => this.showLabelInput(entryId, currentLabel);

    this.searchLine = new SearchLine(this.treeList, theme);
    this.treeContainer = new Container();
    this.treeContainer.addChild(this.treeList);
    this.labelInputContainer = new Container();

    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder(borderColor));
    this.addChild(new Text(theme.bold("  Enhanced Session Tree"), 1, 0));
    this.addChild(new EnhancedTreeHelp(theme, keybindings));
    this.addChild(this.searchLine);
    this.addChild(new ContextOverviewLine(this.treeList));
    this.addChild(new DynamicBorder(borderColor));
    this.addChild(new Spacer(1));
    this.addChild(this.treeContainer);
    this.addChild(this.labelInputContainer);
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder(borderColor));

    if (tree.length === 0) {
      setTimeout(() => onAction({ type: "cancel" }), 100);
    }
  }

  private showLabelInput(entryId: string, currentLabel: string | undefined): void {
    this.labelInput = new LabelInput(entryId, currentLabel, this.theme, this.keybindings);
    this.labelInput.onSubmit = (id, label) => {
      this.treeList.updateNodeLabel(id, label);
      this.onLabelChangeCallback?.(id, label);
      this.hideLabelInput();
    };
    this.labelInput.onCancel = () => this.hideLabelInput();
    this.focused = this._focused;
    this.treeContainer.clear();
    this.labelInputContainer.clear();
    this.labelInputContainer.addChild(this.labelInput);
  }

  private hideLabelInput(): void {
    this.labelInput = null;
    this.focused = this._focused;
    this.labelInputContainer.clear();
    this.treeContainer.clear();
    this.treeContainer.addChild(this.treeList);
  }

  get capturesViewportInput(): boolean {
    return this.labelInput === null;
  }

  handleInput(keyData: string): void {
    if (this.labelInput) {
      this.labelInput.handleInput(keyData);
    } else {
      this.treeList.handleInput(keyData);
    }
  }

  getTreeList(): EnhancedTreeList {
    return this.treeList;
  }
}
