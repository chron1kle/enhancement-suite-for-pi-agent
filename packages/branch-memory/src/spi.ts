/**
 * M10.6: read-only cross-package SPI exposed via globalThis[Symbol.for("pi.branchMemory.spi.v1")].
 *
 * Consumers (e.g. self-compaction structured task archiving) can reverse-lookup the offline
 * branch-memory interaction range for a session entry range without importing this package.
 * No consumer may mutate branch-memory state through this SPI.
 */
export const BRANCH_MEMORY_SPI_SYMBOL = Symbol.for("pi.branchMemory.spi.v1");

export interface ResolveInteractionRangeInput {
  startEntryId?: string;
  endEntryId?: string;
  entryIds?: string[];
}

export interface ResolveInteractionRangeResult {
  interactionIds: string[];
  startInteractionId?: string;
  endInteractionId?: string;
  count: number;
}

export interface BranchMemorySpi {
  readonly version: 1;
  resolveInteractionRange(input: ResolveInteractionRangeInput): ResolveInteractionRangeResult;
}

type ResolveInteractionRangeFn = (
  input: ResolveInteractionRangeInput,
) => ResolveInteractionRangeResult;

function emptyResult(): ResolveInteractionRangeResult {
  return { interactionIds: [], count: 0 };
}

function normalizeResult(
  raw: ResolveInteractionRangeResult | undefined,
): ResolveInteractionRangeResult {
  if (!raw || !Array.isArray(raw.interactionIds)) return emptyResult();
  const interactionIds = raw.interactionIds.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  if (interactionIds.length === 0) return emptyResult();
  const startInteractionId =
    typeof raw.startInteractionId === "string" && raw.startInteractionId
      ? raw.startInteractionId
      : interactionIds[0];
  const endInteractionId =
    typeof raw.endInteractionId === "string" && raw.endInteractionId
      ? raw.endInteractionId
      : interactionIds[interactionIds.length - 1];
  return {
    interactionIds: [...interactionIds],
    ...(startInteractionId ? { startInteractionId } : {}),
    ...(endInteractionId ? { endInteractionId } : {}),
    count: interactionIds.length,
  };
}

/** Active per-session resolvers in this process (supports concurrent child sessions). */
const activeResolvers = new Set<ResolveInteractionRangeFn>();

const sharedFacadeSpi: BranchMemorySpi = {
  version: 1,
  resolveInteractionRange(input) {
    for (const resolver of [...activeResolvers]) {
      try {
        const result = normalizeResult(resolver(input ?? {}));
        if (result.interactionIds.length > 0) return result;
      } catch {
        // A failing session resolver must never break other active sessions.
      }
    }
    return emptyResult();
  },
};

/**
 * Mount the read-only SPI on globalThis. Multiple concurrent session instances in the same
 * process share the single global facade, so resolving an entry range looks up whichever
 * active session store contains those entry IDs. Unmounting one session removes only its
 * resolver; the global reference is deleted once the last active session unmounts.
 */
export function mountBranchMemorySpi(resolve: ResolveInteractionRangeFn): () => void {
  activeResolvers.add(resolve);
  (globalThis as Record<symbol, unknown>)[BRANCH_MEMORY_SPI_SYMBOL] = sharedFacadeSpi;
  let unmounted = false;
  return () => {
    if (unmounted) return;
    unmounted = true;
    activeResolvers.delete(resolve);
    const registry = globalThis as Record<symbol, unknown>;
    if (activeResolvers.size === 0 && registry[BRANCH_MEMORY_SPI_SYMBOL] === sharedFacadeSpi) {
      delete registry[BRANCH_MEMORY_SPI_SYMBOL];
    }
  };
}

/** Read the currently mounted SPI (undefined when no branch-memory session is active). */
export function getMountedBranchMemorySpi(): BranchMemorySpi | undefined {
  const raw = (globalThis as Record<symbol, unknown>)[BRANCH_MEMORY_SPI_SYMBOL];
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as { resolveInteractionRange?: unknown };
  if (typeof candidate.resolveInteractionRange !== "function") return undefined;
  return raw as BranchMemorySpi;
}
