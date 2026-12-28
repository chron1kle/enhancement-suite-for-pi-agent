import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RangeCompactionSummary } from "./types.ts";

/**
 * M10.3.4 方案 C: pseudo-compact 延迟物理收敛。
 *
 * All cross-package state travels through the well-known BridgeSpiRegistry symbol;
 * this module intentionally has zero imports from intersession-bridge or delegation-mode.
 */
export const BRIDGE_ACTIVITY_SYMBOL = Symbol.for("pi.intersession.bridge.v1");
export const PSEUDO_COMPACT_CUSTOM_TYPE = "enhanced-tree-pseudo-compact";
export const PSEUDO_COMPACT_DEBOUNCE_MS = 2000;

export interface PseudoCompactRecord {
  /** Entry ID of the append-only marker custom entry (when available). */
  markerId?: string;
  startId: string;
  endId: string;
  summaryResult: RangeCompactionSummary;
  label?: string;
  createdAt: string;
  estimatedTokensBefore?: number;
  compactedEntryCount?: number;
}

export interface PendingPseudoCompactNotice {
  pendingCount: number;
  deferredByDraft?: boolean;
  /** M10.5b: number of messages held in the main-session hold-and-prepend queue. */
  heldQueueCount?: number;
  /** M10.5b: true when the pending hold queue caused the deferral (even if a weak SPI reports count 0). */
  deferredByHold?: boolean;
}

export interface LinkedBridgeActivity {
  hasNonIdleOnlineWorkers(): boolean;
  hasAboveEditorStatusWidget(): boolean;
  hasBridgeHost(): boolean;
  hasPendingHoldQueue(): boolean;
  getHoldQueueCount(): number;
  setPendingPseudoCompactNotice(notice: PendingPseudoCompactNotice): void;
  subscribeOnlineActivityChanged(listener: () => void): () => void;
  subscribeHoldQueueChanged(listener: () => void): () => void;
  /** M10.8: optional weak read of bridge capabilities. */
  getBridgeActivityCapabilities?(): {
    subwaveArchive?: boolean;
    managedNodeSnapshot?: boolean;
    selfPruneEligibility?: boolean;
  } | undefined;
  /** M10.8: optional weak read of a managed node snapshot. */
  getManagedNodeSnapshot?(worker?: string): {
    worker?: string;
    canSpawn: boolean;
    pendingIdle: boolean;
    settledSubtasks: Array<{
      taskId: string;
      worker: string;
      parentTaskId?: string;
      status?: string;
      isTerminal: boolean;
      dispatchedAt?: number;
      settledAt?: number;
      sessionFile?: string;
      artifactPath?: string;
    }>;
  } | null;
}

interface BridgeSpiLike {
  hasNonIdleOnlineWorkers?(): boolean;
  getOnlineActivitySpi?(): LinkedBridgeActivity | undefined;
  hasAboveEditorStatusWidget?(): boolean;
  hasPendingHoldQueue?(): boolean;
  getHoldQueueCount?(): number;
  subscribeHoldQueueChanged?(listener: () => void): () => void;
  getActiveHost?(): unknown;
  activeHost?: unknown;
  setPendingPseudoCompactNotice?(notice: PendingPseudoCompactNotice): void;
  subscribeOnlineActivityChanged?(listener: () => void): () => void;
  getSubwaveArchiveCandidates?(scope?: { parentTaskId?: string; worker?: string; limit?: number }): unknown[];
  getManagedNodeSnapshot?(worker?: string): {
    worker?: string;
    canSpawn: boolean;
    pendingIdle: boolean;
    settledSubtasks: Array<{
      taskId: string;
      worker: string;
      parentTaskId?: string;
      status?: string;
      isTerminal: boolean;
      dispatchedAt?: number;
      settledAt?: number;
      sessionFile?: string;
      artifactPath?: string;
    }>;
  } | null;
  getBridgeActivityCapabilities?(): {
    subwaveArchive: boolean;
    managedNodeSnapshot: boolean;
    selfPruneEligibility: boolean;
  };
}

function readBridgeSpiLike(): BridgeSpiLike | undefined {
  const value = (globalThis as Record<symbol, unknown>)[BRIDGE_ACTIVITY_SYMBOL];
  if (typeof value !== "object" || value === null) return undefined;
  return value as BridgeSpiLike;
}

function readActivitySpi(): BridgeSpiLike | undefined {
  const spi = readBridgeSpiLike();
  if (!spi) return undefined;
  try {
    const activity = spi.getOnlineActivitySpi?.();
    if (activity && typeof activity === "object") return activity as BridgeSpiLike;
  } catch {
    // Best-effort weak probe.
  }
  return spi;
}

/**
 * Weak probe: every call dynamically re-reads `globalThis[BRIDGE_ACTIVITY_SYMBOL]`
 * and its `getOnlineActivitySpi?.()`, so loading order reversal (enhanced-tree before
 * intersession-bridge) and `/reload` both work. Absent bridge means no active child
 * agents (fully backward compatible).
 */
export function readLinkedBridgeActivity(): LinkedBridgeActivity {
  const listeners = new Set<() => void>();
  let attachedSpi: BridgeSpiLike | undefined;
  let unsubscribeAttached: (() => void) | undefined;
  let attachedSubscribe: ((listener: () => void) => () => void) | undefined;
  const holdListeners = new Set<() => void>();
  let attachedHoldSpi: BridgeSpiLike | undefined;
  let unsubscribeHoldAttached: (() => void) | undefined;
  let attachedHoldSubscribe: ((listener: () => void) => () => void) | undefined;

  const ensureHoldSubscribed = (): void => {
    if (holdListeners.size === 0) return;
    const spi = readBridgeSpiLike();
    const subscribe = spi?.subscribeHoldQueueChanged;
    if (typeof subscribe !== "function") {
      if (unsubscribeHoldAttached) {
        try {
          unsubscribeHoldAttached();
        } catch {
          // Best-effort detach of a stale registration.
        }
        unsubscribeHoldAttached = undefined;
        attachedHoldSpi = undefined;
        attachedHoldSubscribe = undefined;
      }
      return;
    }
    if (attachedHoldSpi === spi && attachedHoldSubscribe === subscribe && unsubscribeHoldAttached) {
      return;
    }
    if (unsubscribeHoldAttached) {
      try {
        unsubscribeHoldAttached();
      } catch {
        // Best-effort detach of a stale registration.
      }
      unsubscribeHoldAttached = undefined;
      attachedHoldSpi = undefined;
      attachedHoldSubscribe = undefined;
    }
    attachedHoldSpi = spi;
    attachedHoldSubscribe = subscribe;
    try {
      const unsub = subscribe.call(spi, () => {
        for (const listener of [...holdListeners]) {
          try {
            listener();
          } catch {
            // A consumer failure must never break hold-queue broadcast.
          }
        }
      });
      // A non-function return must never be retained as an attached handle;
      // otherwise stale subscriptions block later re-attach on /reload.
      if (typeof unsub === "function") {
        unsubscribeHoldAttached = unsub;
      } else {
        unsubscribeHoldAttached = undefined;
        attachedHoldSpi = undefined;
        attachedHoldSubscribe = undefined;
      }
    } catch {
      unsubscribeHoldAttached = undefined;
      attachedHoldSpi = undefined;
      attachedHoldSubscribe = undefined;
    }
  };

  const ensureSubscribed = (): void => {
    if (listeners.size === 0) return;
    const spi = readBridgeSpiLike();
    const subscribe = spi?.subscribeOnlineActivityChanged;
    if (typeof subscribe !== "function") {
      if (unsubscribeAttached) {
        try {
          unsubscribeAttached();
        } catch {
          // Best-effort detach of a stale registration.
        }
        unsubscribeAttached = undefined;
        attachedSpi = undefined;
        attachedSubscribe = undefined;
      }
      return;
    }
    if (attachedSpi === spi && attachedSubscribe === subscribe && unsubscribeAttached) return;
    if (unsubscribeAttached) {
      try {
        unsubscribeAttached();
      } catch {
        // Best-effort detach of a stale registration.
      }
      unsubscribeAttached = undefined;
      attachedSpi = undefined;
      attachedSubscribe = undefined;
    }
    attachedSpi = spi;
    attachedSubscribe = subscribe;
    try {
      unsubscribeAttached = subscribe.call(spi, () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // A consumer failure must never break bridge broadcast.
          }
        }
      });
    } catch {
      unsubscribeAttached = undefined;
    }
  };

  return {
    hasNonIdleOnlineWorkers: () => {
      ensureSubscribed();
      try {
        const spi = readActivitySpi();
        if (spi?.hasNonIdleOnlineWorkers) return spi.hasNonIdleOnlineWorkers();
      } catch {
        // Best-effort weak read; never break enhanced-tree when bridge is unavailable.
      }
      return false;
    },
    hasAboveEditorStatusWidget: () => {
      ensureSubscribed();
      try {
        const spi = readActivitySpi();
        if (spi?.hasAboveEditorStatusWidget) return spi.hasAboveEditorStatusWidget();
      } catch {
        // Best-effort weak read.
      }
      return false;
    },
    hasBridgeHost: () => {
      ensureSubscribed();
      try {
        const spi = readBridgeSpiLike();
        if (!spi) return false;
        if (typeof spi.getActiveHost === "function" && spi.getActiveHost()) return true;
        if (spi.activeHost) return true;
        if (spi.getOnlineActivitySpi?.()) return true;
      } catch {
        // Best-effort weak read.
      }
      return false;
    },
    getBridgeActivityCapabilities: () => {
      try {
        const spi = readBridgeSpiLike();
        if (typeof spi?.getBridgeActivityCapabilities === "function") {
          return spi.getBridgeActivityCapabilities();
        }
      } catch {
        // Best-effort weak read.
      }
      return undefined;
    },
    getManagedNodeSnapshot: (worker?: string) => {
      try {
        const spi = readBridgeSpiLike();
        if (typeof spi?.getManagedNodeSnapshot === "function") {
          return spi.getManagedNodeSnapshot(worker);
        }
      } catch {
        // Best-effort weak read.
      }
      return null;
    },
    hasPendingHoldQueue: () => {
      ensureSubscribed();
      ensureHoldSubscribed();
      try {
        const spi = readBridgeSpiLike();
        if (typeof spi?.hasPendingHoldQueue === "function") {
          return spi.hasPendingHoldQueue() === true;
        }
        const activity = readActivitySpi();
        if (typeof activity?.hasPendingHoldQueue === "function") {
          return activity.hasPendingHoldQueue() === true;
        }
      } catch {
        // Best-effort weak read; never break enhanced-tree when bridge is unavailable.
      }
      return false;
    },
    getHoldQueueCount: () => {
      ensureSubscribed();
      ensureHoldSubscribed();
      try {
        const spi = readBridgeSpiLike();
        if (typeof spi?.getHoldQueueCount === "function") {
          const count = spi.getHoldQueueCount();
          return typeof count === "number" && Number.isFinite(count) && count > 0
            ? Math.floor(count)
            : 0;
        }
        const activity = readActivitySpi();
        if (typeof activity?.getHoldQueueCount === "function") {
          const count = activity.getHoldQueueCount();
          return typeof count === "number" && Number.isFinite(count) && count > 0
            ? Math.floor(count)
            : 0;
        }
      } catch {
        // Best-effort weak read.
      }
      return 0;
    },
    setPendingPseudoCompactNotice: (notice) => {
      ensureSubscribed();
      try {
        readBridgeSpiLike()?.setPendingPseudoCompactNotice?.(notice);
      } catch {
        // Best-effort state sync.
      }
    },
    subscribeOnlineActivityChanged: (listener) => {
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && unsubscribeAttached) {
          try {
            unsubscribeAttached();
          } catch {
            // Best-effort detach.
          }
          unsubscribeAttached = undefined;
          attachedSpi = undefined;
          attachedSubscribe = undefined;
        }
      };
    },
    subscribeHoldQueueChanged: (listener) => {
      holdListeners.add(listener);
      ensureHoldSubscribed();
      return () => {
        holdListeners.delete(listener);
        if (holdListeners.size === 0 && typeof unsubscribeHoldAttached === "function") {
          try {
            unsubscribeHoldAttached();
          } catch {
            // Best-effort detach.
          }
          unsubscribeHoldAttached = undefined;
          attachedHoldSpi = undefined;
          attachedHoldSubscribe = undefined;
        }
      };
    },
  };
}

export function isPseudoCompactEntry(
  entry: SessionEntry | undefined,
): entry is Extract<SessionEntry, { type: "custom" }> {
  return entry?.type === "custom" && entry.customType === PSEUDO_COMPACT_CUSTOM_TYPE;
}

export function isSummaryResultLike(value: unknown): value is RangeCompactionSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.summary === "string" &&
    Array.isArray(rec.readFiles) &&
    Array.isArray(rec.modifiedFiles)
  );
}

export function parsePseudoCompactPayload(
  data: unknown,
  markerId?: string,
): PseudoCompactRecord | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const rec = data as Record<string, unknown>;
  if (rec.version !== 1 && rec.version !== undefined) return undefined;
  if (typeof rec.startId !== "string" || typeof rec.endId !== "string") return undefined;
  if (!rec.startId || !rec.endId) return undefined;
  if (!isSummaryResultLike(rec.summaryResult)) return undefined;
  return {
    ...(markerId ? { markerId } : {}),
    startId: rec.startId,
    endId: rec.endId,
    summaryResult: rec.summaryResult,
    ...(typeof rec.label === "string" && rec.label ? { label: rec.label } : {}),
    ...(typeof rec.createdAt === "string" && rec.createdAt
      ? { createdAt: rec.createdAt }
      : { createdAt: new Date(0).toISOString() }),
    ...(typeof rec.estimatedTokensBefore === "number"
      ? { estimatedTokensBefore: rec.estimatedTokensBefore }
      : {}),
    ...(typeof rec.compactedEntryCount === "number"
      ? { compactedEntryCount: rec.compactedEntryCount }
      : {}),
  };
}

export function buildPseudoCompactPayload(record: PseudoCompactRecord): Record<string, unknown> {
  return {
    version: 1,
    startId: record.startId,
    endId: record.endId,
    summaryResult: record.summaryResult,
    ...(record.label ? { label: record.label } : {}),
    createdAt: record.createdAt,
    ...(record.estimatedTokensBefore !== undefined
      ? { estimatedTokensBefore: record.estimatedTokensBefore }
      : {}),
    ...(record.compactedEntryCount !== undefined
      ? { compactedEntryCount: record.compactedEntryCount }
      : {}),
  };
}

/** Restore unconverged pseudo-compact records from the active branch (survives restarts). */
export function extractPseudoCompactRecords(
  branch: readonly SessionEntry[],
): PseudoCompactRecord[] {
  const records: PseudoCompactRecord[] = [];
  const seen = new Set<string>();
  for (const entry of branch) {
    if (!isPseudoCompactEntry(entry)) continue;
    const parsed = parsePseudoCompactPayload(entry.data, entry.id);
    if (!parsed) continue;
    const key = `${parsed.startId}\0${parsed.endId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    records.push(parsed);
  }
  return records;
}

export function branchIndexById(
  branch: readonly SessionEntry[],
): Map<string, number> {
  return new Map(branch.map((entry, index) => [entry.id, index]));
}

export interface PseudoCompactMarkers {
  coveredIds: Set<string>;
  startIds: Set<string>;
  endIds: Set<string>;
}

export function computePseudoCompactMarkers(
  records: readonly PseudoCompactRecord[],
  branch: readonly SessionEntry[],
): PseudoCompactMarkers {
  const coveredIds = new Set<string>();
  const startIds = new Set<string>();
  const endIds = new Set<string>();
  const indexById = branchIndexById(branch);
  for (const record of records) {
    const a = indexById.get(record.startId);
    const b = indexById.get(record.endId);
    if (a === undefined || b === undefined) continue;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    startIds.add(branch[lo]!.id);
    endIds.add(branch[hi]!.id);
    for (let i = lo; i <= hi; i++) {
      coveredIds.add(branch[i]!.id);
    }
  }
  return { coveredIds, startIds, endIds };
}

/**
 * Strict "bypass-only" selection rule: a new selection must be completely disjoint
 * from every existing pseudo-compact interval. Endpoint hits, partial overlaps and
 * full containment are all rejected.
 */
export function validatePseudoCompactSelection(
  records: readonly PseudoCompactRecord[],
  branch: readonly SessionEntry[],
  anchorId: string,
  cursorId: string,
): { valid: true } | { valid: false; reason: string } {
  if (records.length === 0) return { valid: true };
  const indexById = branchIndexById(branch);
  const a = indexById.get(anchorId);
  const b = indexById.get(cursorId);
  if (a === undefined || b === undefined) return { valid: true };
  const newLo = Math.min(a, b);
  const newHi = Math.max(a, b);

  for (const record of records) {
    const x = indexById.get(record.startId);
    const y = indexById.get(record.endId);
    if (x === undefined || y === undefined) continue;
    const lo = Math.min(x, y);
    const hi = Math.max(x, y);
    if (a >= lo && a <= hi) {
      return { valid: false, reason: "Selection start falls inside an existing pseudo-compact interval; bypass it." };
    }
    if (b >= lo && b <= hi) {
      return { valid: false, reason: "Selection end falls inside an existing pseudo-compact interval; bypass it." };
    }
    if (newLo <= lo && newHi >= hi) {
      return { valid: false, reason: "Selection fully encloses an existing pseudo-compact interval; bypass it." };
    }
    if (newLo <= hi && newHi >= lo) {
      return { valid: false, reason: "Selection partially overlaps an existing pseudo-compact interval; bypass it." };
    }
  }
  return { valid: true };
}

export function formatPendingPseudoCompactAboveEditor(
  notice: PendingPseudoCompactNotice,
): string | undefined {
  if (notice.pendingCount <= 0) return undefined;
  const core = `⚠ Pending prune: ${notice.pendingCount}`;
  const suffix = notice.deferredByDraft
    ? (notice.deferredByHold === true || (notice.heldQueueCount ?? 0) > 0)
      ? " · deferred: held/unsent draft (clear or send to resume)"
      : " · deferred: unsent draft in editor (clear or send to resume)"
    : " · auto compact+prune & reload on all complete idle (do not leave unsent drafts)";
  return `${core}${suffix}`;
}

export function hasUnsentDraft(text: unknown): boolean {
  return typeof text === "string" && text.trim().length > 0;
}

export function appendPseudoCompactMarker(
  pi: ExtensionAPI,
  record: PseudoCompactRecord,
): void {
  pi.appendEntry(PSEUDO_COMPACT_CUSTOM_TYPE, buildPseudoCompactPayload(record));
}
