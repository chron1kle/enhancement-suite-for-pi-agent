/**
 * Read-only bridge to the cross-package session lease registry published by the
 * delegation owner. No registry => standalone Pi mount => writes stay enabled.
 */
export const SESSION_LEASE_REGISTRY_SYMBOL = Symbol.for("pi.agentSuite.sessionLease.v1");

export interface SessionLeaseState {
  role: "owner" | "secondary" | "none";
  sessionFile?: string;
  ownerPid?: number;
  ownerNonce?: string;
  reason?: string;
}

export interface SessionLeaseRegistry {
  isSessionWritable(sessionFile?: string): boolean;
  getLeaseState(sessionFile?: string): SessionLeaseState | undefined;
  onLeaseLost?(listener: (state: unknown) => void): () => void;
}

export const SESSION_READ_ONLY_HINT =
  "Run /delegation takeover to claim write ownership.";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asLeaseState(value: unknown): SessionLeaseState | undefined {
  const rec = asRecord(value);
  if (!rec || (rec.role !== "owner" && rec.role !== "secondary" && rec.role !== "none")) {
    return undefined;
  }
  return {
    role: rec.role,
    ...(typeof rec.sessionFile === "string" ? { sessionFile: rec.sessionFile } : {}),
    ...(typeof rec.ownerPid === "number" ? { ownerPid: rec.ownerPid } : {}),
    ...(typeof rec.ownerNonce === "string" ? { ownerNonce: rec.ownerNonce } : {}),
    ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
  };
}

/** Adapt the global lease contract into a typed facade without unsafe host casts. */
export function getSessionLeaseRegistry(): SessionLeaseRegistry | undefined {
  const raw = asRecord(Reflect.get(globalThis, SESSION_LEASE_REGISTRY_SYMBOL));
  if (!raw || typeof raw.isSessionWritable !== "function") return undefined;
  // Always invoke methods through `.call(raw, ...)` so class instances published on
  // globalThis (such as SessionLeaseManager with private `this.states`) keep `this` bound.
  const isWritableFn = raw.isSessionWritable as (sessionFile?: string) => boolean;
  const getStateFn =
    typeof raw.getLeaseState === "function"
      ? (raw.getLeaseState as (sessionFile?: string) => unknown)
      : undefined;
  const onLostFn =
    typeof raw.onLeaseLost === "function"
      ? (raw.onLeaseLost as (listener: (state: unknown) => void) => () => void)
      : undefined;
  return {
    isSessionWritable: (sessionFile?: string) => isWritableFn.call(raw, sessionFile),
    getLeaseState: (sessionFile?: string) =>
      getStateFn ? asLeaseState(getStateFn.call(raw, sessionFile)) : undefined,
    ...(onLostFn
      ? {
          onLeaseLost: (listener: (state: unknown) => void) =>
            onLostFn.call(raw, listener),
        }
      : {}),
  };
}

export function getSessionLeaseState(sessionFile?: string): SessionLeaseState | undefined {
  try {
    return getSessionLeaseRegistry()?.getLeaseState(sessionFile);
  } catch {
    return undefined;
  }
}

/** Backward-compatible default: standalone mounts without a lease registry remain writable. */
export function isSessionWritable(sessionFile?: string): boolean {
  const registry = getSessionLeaseRegistry();
  if (!registry) return true;
  try {
    return registry.isSessionWritable(sessionFile) !== false;
  } catch {
    // Fail closed: a throwing lease registry must never silently grant write access.
    return false;
  }
}

export function readOnlySecondaryMessage(sessionFile?: string): string {
  const ownerPid = getSessionLeaseState(sessionFile)?.ownerPid ?? "unknown";
  return `Error: Session is in Read-Only Secondary Mode (owned by PID ${ownerPid}). ${SESSION_READ_ONLY_HINT}`;
}
