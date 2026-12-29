import type { ProfilePolicySpec } from "./spi.ts";
import type {
  EffectiveCapabilityBook,
  NorthboundModelSwitchMode,
  SouthboundCliPrimitives,
  SteerMode,
  UnavailableActionReason,
  VerificationBasis,
  WorkerBackend,
} from "./types.ts";

const BG_TOOLS = new Set(["bg_run", "bg_status", "bg_stop"]);
const SELF_COMPACTION_TOOLS = new Set(["compact_prepare", "compact_commit", "phase_transition"]);
const MCP_TOOL_RE = /^mcp__/i;
const CONTROL_PLANE_TOOLS = new Set([
  "worker_bind",
  "worker_unbind",
  "worker_model",
  "delegate_task",
  "task_status",
  "task_steer",
  "task_abort",
  "worker_history",
  "worker_answer",
  "advisory_steer",
  "context_guidance",
]);

/**
 * When a profile policy explicitly disallows spawning or control-plane access,
 * prevent granting control-plane tools to that profile.
 */
export function assertLeafControlToolsAllowed(
  profile: string,
  tools: readonly string[],
  profilePolicy?: ProfilePolicySpec,
): void {
  if (!profilePolicy) return;
  if (profilePolicy.canSpawnChildren || profilePolicy.controlPlane) return;
  const normalized = profile.trim().toLowerCase() || profilePolicy.id;
  const escalation = tools.filter((tool) => CONTROL_PLANE_TOOLS.has(tool.trim()));
  if (escalation.length > 0) {
    throw new Error(
      `Profile "${normalized}" cannot be granted control-plane tools [${escalation.join(", ")}]; policy does not authorize control-plane access.`,
    );
  }
}

export interface ProfileAdmissionResult {
  admitted: boolean;
  missingPrimitives: string[];
  reason?: string;
}

/**
 * Validate whether a backend's southbound primitives satisfy the minimum
 * requirements of a requested worker profile.
 */
export function validateProfileAdmission(
  profile: string,
  primitives: SouthboundCliPrimitives,
  backend?: WorkerBackend,
  profilePolicy?: ProfilePolicySpec,
): ProfileAdmissionResult {
  const normalized = profile.trim().toLowerCase() || profilePolicy?.id || "default";
  const missing: string[] = [];

  if (profilePolicy?.enabled === false) {
    return {
      admitted: false,
      missingPrimitives: [],
      reason: profilePolicy.disabledReason?.trim() || `Profile "${normalized}" is currently disabled.`,
    };
  }

  if (!primitives.execution.runTurn) {
    missing.push("execution.runTurn");
  }

  const requiresControlPlaneIpc =
    profilePolicy?.canSpawnChildren === true || profilePolicy?.controlPlane === true;
  if (requiresControlPlaneIpc) {
    if (!primitives.bridge.mountControlPlaneIpc) {
      missing.push("bridge.mountControlPlaneIpc");
    }
  }

  if (missing.length > 0) {
    const backendLabel = backend ? `backend "${backend}"` : "this backend";
    const hint = requiresControlPlaneIpc
      ? ' Use a backend that supports control-plane IPC (e.g. "pi-rpc"), or bind with a leaf profile.'
      : "";
    return {
      admitted: false,
      missingPrimitives: missing,
      reason: `Profile "${normalized}" cannot be admitted on ${backendLabel}: missing required southbound primitive(s) [${missing.join(", ")}].${hint}`,
    };
  }

  return { admitted: true, missingPrimitives: [] };
}

export interface DeriveCapabilityBookInput {
  backend: WorkerBackend;
  profile: string;
  primitives: SouthboundCliPrimitives;
  requestedTools: readonly string[];
  profilePolicy?: ProfilePolicySpec;
  canSpawnChildren?: boolean;
}

/**
 * Filter worker tools against southbound CLI primitives so a worker is never
 * promised bridge tools its runtime cannot physically support.
 */
export function filterToolsByPrimitives(
  requestedTools: readonly string[],
  primitives: SouthboundCliPrimitives,
): string[] {
  const effective: string[] = [];
  for (const raw of requestedTools) {
    const tool = raw.trim();
    if (!tool || effective.includes(tool)) continue;
    if (tool === "ask_user" && !primitives.bridge.interactiveUiSuspend) continue;
    if (BG_TOOLS.has(tool) && !primitives.bridge.managedBgLifecycle) continue;
    if (CONTROL_PLANE_TOOLS.has(tool) && !primitives.bridge.mountControlPlaneIpc) continue;
    // session_report is a least-privilege leaf tool, but it still requires control-plane IPC.
    // Backends without mountControlPlaneIpc (e.g. agy-cli leaves) silently strip it.
    if (tool === "session_report" && !primitives.bridge.mountControlPlaneIpc) continue;
    if (SELF_COMPACTION_TOOLS.has(tool) && !primitives.bridge.selfCompaction) continue;
    // Pi-extension mcp__* tools cannot mount on non-persistent, IPC-less backends (e.g. agy-cli).
    if (
      MCP_TOOL_RE.test(tool) &&
      !primitives.bridge.mountControlPlaneIpc &&
      !primitives.execution.persistentProcess
    ) {
      continue;
    }
    effective.push(tool);
  }
  return effective;
}

/**
 * Derive the northbound EffectiveCapabilityBook from
 * SouthboundCliPrimitives × profile × requestedTools.
 */
export function deriveEffectiveCapabilityBook(
  input: DeriveCapabilityBookInput,
): EffectiveCapabilityBook {
  const normalizedProfile = input.profile.trim().toLowerCase() || input.profilePolicy?.id || "default";
  const { primitives } = input;
  const effectiveWorkerTools = filterToolsByPrimitives(input.requestedTools, primitives);

  const steerMode: SteerMode = primitives.execution.steerActiveTurn
    ? "live_and_idle"
    : primitives.execution.runTurn
      ? "idle_only"
      : "unsupported";

  const modelSwitchMode: NorthboundModelSwitchMode =
    primitives.model.switchModelMode === "hot"
      ? "hot_in_session"
      : primitives.model.switchModelMode === "next_turn"
        ? "next_turn_in_session"
        : "unsupported";

  const verificationBasis: VerificationBasis = primitives.observation.nativeToolTelemetry
    ? "objective_tool_telemetry"
    : "artifact_and_history";

  const policyAllowsSpawn = Boolean(
    input.canSpawnChildren ?? input.profilePolicy?.canSpawnChildren,
  );
  const canSpawnSubworkers =
    primitives.bridge.mountControlPlaneIpc && policyAllowsSpawn;

  // A backend primitive alone does not prove the worker can self-compact: when an
  // explicit effective tool set is configured, both compaction tools must be present.
  // Empty tool sets keep the legacy primitive-only behavior for compatibility.
  const selfCompaction =
    primitives.bridge.selfCompaction &&
    input.profilePolicy?.selfCompaction !== false &&
    input.profilePolicy?.noExtensions !== true &&
    input.profilePolicy?.noTools !== true &&
    (effectiveWorkerTools.length === 0 ||
      (effectiveWorkerTools.includes("compact_prepare") &&
        effectiveWorkerTools.includes("compact_commit")));

  const availableParentActions: string[] = [];
  const unavailableParentActions: UnavailableActionReason[] = [];

  const addAction = (action: string, ok: boolean, reason: string): void => {
    if (ok) availableParentActions.push(action);
    else unavailableParentActions.push({ action, reason });
  };

  addAction(
    "delegate_task",
    primitives.execution.runTurn,
    "backend does not support executing turns",
  );
  addAction("task_status", true, "");
  addAction(
    "task_abort",
    primitives.execution.abortTurn,
    "backend does not support aborting in-flight turns",
  );
  addAction(
    "worker_history",
    primitives.observation.readHistory,
    "backend does not expose readable turn history",
  );
  addAction(
    "task_steer_live",
    primitives.execution.steerActiveTurn,
    "backend does not support live steering while a turn is running (wait for settle or call task_abort first)",
  );
  addAction(
    "task_steer_idle",
    primitives.execution.runTurn,
    "backend does not support follow-up turns",
  );
  addAction(
    "worker_model_list",
    primitives.model.listModels,
    "backend does not support listing available models",
  );
  addAction(
    "worker_model_switch",
    primitives.model.switchModelMode !== "unsupported",
    "backend does not support switching models in-session",
  );
  addAction(
    "worker_answer",
    primitives.bridge.interactiveUiSuspend,
    "backend does not support interactive UI suspension (ask_user)",
  );
  addAction(
    "bg_jobs",
    primitives.bridge.managedBgLifecycle,
    "backend does not support managed background job lifecycle (bg_*)",
  );
  addAction(
    "spawn_subworkers",
    canSpawnSubworkers,
    !primitives.bridge.mountControlPlaneIpc
      ? "backend does not support mounting the control-plane IPC bridge"
      : `profile "${normalizedProfile}" does not authorize spawning subworkers`,
  );

  return {
    backend: input.backend,
    profile: normalizedProfile,
    availableParentActions,
    unavailableParentActions,
    steerMode,
    modelSwitchMode,
    verificationBasis,
    canSpawnSubworkers,
    selfCompaction,
    effectiveWorkerTools,
  };
}

/** Compact single-line capability summary for status, bind results, and topology snapshots. */
export function formatCapabilitySummary(book?: EffectiveCapabilityBook): string {
  if (!book) return "";
  return [
    `steer=${book.steerMode}`,
    `model=${book.modelSwitchMode}`,
    `verify=${book.verificationBasis}`,
    `subworkers=${book.canSpawnSubworkers ? "yes" : "no"}`,
    `self-compact=${book.selfCompaction ? "yes" : "no"}`,
  ].join(",");
}
