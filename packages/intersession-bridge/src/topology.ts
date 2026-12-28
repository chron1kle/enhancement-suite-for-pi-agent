import type { BackendPluginDescriptor } from "./backend-registry.ts";
import { formatCapabilitySummary } from "./capability-book.ts";
import type { ProfilePolicySpec, TopologyPolicySpec } from "./spi.ts";
import type {
  ActiveModelCooldown,
  DirectSteerRecord,
  IpcAction,
  ModelCooldownStatus,
  PendingWorkerAsk,
  SessionReportRecord,
  TaskRecord,
  TopologyNode,
  TopologySnapshot,
  WorkerBinding,
  WorkerContextUsage,
} from "./types.ts";

export const PROXY = "proxy";
export const CONTROL_TOOLS = new Set([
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

export function findProfilePolicy(
  topology: TopologyPolicySpec | undefined,
  profile: string | undefined,
): ProfilePolicySpec | undefined {
  if (!topology?.profiles || !profile) return undefined;
  if (topology.profiles[profile]) return topology.profiles[profile];
  const key = profile.trim().toLowerCase();
  if (!key) return undefined;
  if (topology.profiles[key]) return topology.profiles[key];
  for (const [k, spec] of Object.entries(topology.profiles)) {
    if (k.trim().toLowerCase() === key || spec.id.trim().toLowerCase() === key) {
      return spec;
    }
  }
  return undefined;
}

export function resolveRootActor(topology?: TopologyPolicySpec, explicitRoot?: string): string {
  return explicitRoot?.trim() || topology?.rootActor?.trim() || PROXY;
}

export interface TopologyLimits {
  /** Optional depth cap. When unset or non-positive, nesting is unbounded (cycle + total caps still apply). */
  maxDepth?: number;
  maxTotalWorkers: number;
}

export interface ControlDecision {
  allowed: boolean;
  reason?: string;
}

export function depthOf(worker: WorkerBinding): number {
  return worker.depth ?? 1;
}

export function formatWorkerStatus(
  binding: Pick<WorkerBinding, "status" | "lifecycle">,
): string {
  if (binding.status === "offline") {
    const lifecycle = binding.lifecycle as string | undefined;
    return lifecycle === "discarded" || lifecycle === "retired"
      ? "offline(discarded)"
      : "offline(suspended)";
  }
  return binding.status;
}

export function countActiveWorkers(workers: WorkerBinding[] | Record<string, WorkerBinding>): number {
  const list = Array.isArray(workers) ? workers : Object.values(workers);
  let count = 0;
  for (const worker of list) {
    if (worker.status !== "offline") count += 1;
  }
  return count;
}

export function computeContextPercent(usedTokens: number, contextWindow?: number): number | undefined {
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return 0;
  const raw = (usedTokens / contextWindow) * 100;
  if (raw > 0 && raw < 1) return Math.round(raw * 10) / 10;
  return Math.round(raw);
}

function formatTokenCount(tokens: number): string {
  const clamped = Math.max(0, Math.round(tokens));
  if (clamped < 1_000) return `${clamped}`;
  if (clamped < 10_000) {
    const k = Math.round(clamped / 100) / 10;
    return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `${Math.round(clamped / 1_000)}k`;
}

/** Format WorkerContextUsage as ctx=<used>/<window>(<pct>%) or ctx=<used> (with ~ prefix when estimated). */
export function formatContextUsage(usage?: WorkerContextUsage): string | undefined {
  if (!usage || !Number.isFinite(usage.usedTokens) || usage.usedTokens < 0) return undefined;
  const prefix = usage.estimated ? "~" : "";
  const usedStr = formatTokenCount(usage.usedTokens);
  if (usage.contextWindow && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0) {
    const pct = usage.percent ?? computeContextPercent(usage.usedTokens, usage.contextWindow) ?? 0;
    return `ctx=${prefix}${usedStr}/${formatTokenCount(usage.contextWindow)}(${pct}%)`;
  }
  return `ctx=${prefix}${usedStr}`;
}

function asWorkerMap(workers: WorkerBinding[] | Record<string, WorkerBinding>): Record<string, WorkerBinding> {
  return Array.isArray(workers)
    ? Object.fromEntries(workers.map((worker) => [worker.name, worker]))
    : workers;
}

export function descendants(
  workers: WorkerBinding[] | Record<string, WorkerBinding>,
  root: string,
): string[] {
  const byName = asWorkerMap(workers);
  const result: string[] = [];
  const seen = new Set<string>([root]);
  const visit = (parent: string): void => {
    for (const worker of Object.values(byName)) {
      if (worker.parent !== parent || seen.has(worker.name)) continue;
      seen.add(worker.name);
      result.push(worker.name);
      visit(worker.name);
    }
  };
  visit(root);
  return result;
}

export function ancestors(
  workers: WorkerBinding[] | Record<string, WorkerBinding>,
  name: string,
  rootActor = PROXY,
): string[] {
  const byName = asWorkerMap(workers);
  const result: string[] = [];
  const seen = new Set<string>([name]);
  let cursor = byName[name]?.parent;
  while (cursor && cursor !== rootActor && byName[cursor] && !seen.has(cursor)) {
    seen.add(cursor);
    result.push(cursor);
    cursor = byName[cursor]?.parent;
  }
  return result;
}

export function canObserve(
  caller: string,
  target: string,
  workers: WorkerBinding[] | Record<string, WorkerBinding>,
  topology?: TopologyPolicySpec,
): boolean {
  const rootActor = resolveRootActor(topology);
  if (caller === rootActor || target === rootActor) return true;
  const byName = asWorkerMap(workers);
  const callerProfile = findProfilePolicy(topology, byName[caller]?.profile);
  if (callerProfile?.observationScope === "all") return true;
  if (caller === target) return true;
  if (descendants(workers, caller).includes(target)) return true;
  return Boolean(byName[caller]?.observeTargets?.includes(target));
}

export function validateBind(
  caller: string,
  name: string,
  parent: string | undefined,
  workers: WorkerBinding[] | Record<string, WorkerBinding>,
  limits: TopologyLimits,
  options: {
    profile?: string;
    backend?: string;
    allowRootLeafWorkers?: boolean;
    topology?: TopologyPolicySpec;
  } = {},
): ControlDecision {
  const rootActor = resolveRootActor(options.topology);
  const byName = asWorkerMap(workers);
  if (!name.trim()) return { allowed: false, reason: "Worker name is required" };
  if (name === rootActor) return { allowed: false, reason: `${rootActor} is reserved as the root` };

  const profilePolicy = findProfilePolicy(options.topology, options.profile);
  if (profilePolicy?.enabled === false) {
    return {
      allowed: false,
      reason:
        profilePolicy.disabledReason?.trim() ||
        `Profile "${options.profile ?? profilePolicy.id}" is currently disabled.`,
    };
  }

  const existing = byName[name];
  if (existing) {
    if (options.profile && options.profile !== existing.profile) {
      return {
        allowed: false,
        reason: `Cannot change profile of existing worker "${name}" from "${existing.profile}" to "${options.profile}". Worker profile and backend are immutable for its entire lifecycle; use worker_model to switch models in-session or bind a new worker.`,
      };
    }
    if (options.backend && options.backend !== existing.backend) {
      return {
        allowed: false,
        reason: `Cannot change backend of existing worker "${name}" from "${existing.backend}" to "${options.backend}". Worker profile and backend are immutable for its entire lifecycle; use worker_model to switch models in-session or bind a new worker.`,
      };
    }
    if (existing.status !== "offline") {
      return { allowed: false, reason: `Worker already exists: ${name}` };
    }
    const existingLifecycle = existing.lifecycle as string | undefined;
    if (existingLifecycle === "discarded" || existingLifecycle === "retired") {
      return {
        allowed: false,
        reason: `Cannot bind or resume worker "${name}": offline(discarded) is irreversible (run /delegation gc to remove the ledger entry or bind a new worker name).`,
      };
    }
    if (caller !== rootActor && existing.parent !== caller) {
      return { allowed: false, reason: `Worker already exists outside ${caller}'s subtree: ${name}` };
    }
  }
  if (countActiveWorkers(byName) >= limits.maxTotalWorkers) {
    return { allowed: false, reason: `Total worker limit reached (${limits.maxTotalWorkers})` };
  }
  const effectiveParent = parent ?? existing?.parent ?? rootActor;
  if (effectiveParent === name || (existing && descendants(byName, name).includes(effectiveParent))) {
    return { allowed: false, reason: `Topology cycle rejected (${effectiveParent} -> ${name})` };
  }
  if (effectiveParent !== rootActor && !byName[effectiveParent]) {
    return { allowed: false, reason: `Parent worker is not bound: ${effectiveParent}` };
  }

  const allowRootLeaf = options.allowRootLeafWorkers ?? options.topology?.allowRootLeafWorkers ?? false;
  if (effectiveParent === rootActor) {
    if (profilePolicy) {
      const rootExplicitlyAllowed = Boolean(
        profilePolicy.allowedParents?.some(
          (p) => p.trim().toLowerCase() === rootActor.toLowerCase(),
        ),
      );
      const restrictedToNonRoot =
        Boolean(profilePolicy.allowedParents?.length && !rootExplicitlyAllowed) ||
        (!profilePolicy.allowedParents?.length && profilePolicy.canSpawnChildren === false);
      if (restrictedToNonRoot && !allowRootLeaf) {
        return {
          allowed: false,
          reason: `${rootActor} cannot bind leaf profile "${options.profile ?? profilePolicy.id}" directly; delegate through a parent-capable worker.`,
        };
      }
    }
  } else {
    const parentBinding = byName[effectiveParent]!;
    const parentPolicy = findProfilePolicy(options.topology, parentBinding.profile);
    if (parentPolicy && parentPolicy.canSpawnChildren === false) {
      return {
        allowed: false,
        reason: `Parent "${effectiveParent}" (${parentBinding.profile}) cannot spawn child workers.`,
      };
    }
    if (parentPolicy?.allowedChildProfiles?.length && options.profile) {
      const targetProfileKey = options.profile.trim().toLowerCase();
      if (
        !parentPolicy.allowedChildProfiles.some(
          (allowed) => allowed.trim().toLowerCase() === targetProfileKey,
        )
      ) {
        return {
          allowed: false,
          reason: `Parent profile "${parentBinding.profile}" cannot spawn child profile "${options.profile}".`,
        };
      }
    }
    if (profilePolicy?.allowedParents?.length) {
      const parentProfileKey = parentBinding.profile.trim().toLowerCase();
      if (
        !profilePolicy.allowedParents.some(
          (allowed) => allowed.trim().toLowerCase() === parentProfileKey,
        )
      ) {
        return {
          allowed: false,
          reason: `Profile "${options.profile ?? profilePolicy.id}" cannot be bound under parent profile "${parentBinding.profile}".`,
        };
      }
    }
  }

  const parentDepth = effectiveParent === rootActor ? 0 : depthOf(byName[effectiveParent]!);
  const depthCap = Number.isInteger(limits.maxDepth) && (limits.maxDepth ?? 0) > 0 ? limits.maxDepth : undefined;
  if (depthCap !== undefined && parentDepth + 1 > depthCap) {
    return {
      allowed: false,
      reason: `Max topology depth ${depthCap} reached (${effectiveParent} -> ${name})`,
    };
  }
  return { allowed: true };
}

/**
 * ACL for IPC control actions. `bind` uses a prospective child name and parent;
 * all other actions target an existing worker.
 */
export function canControl(
  caller: string,
  target: string,
  action: IpcAction,
  workers: WorkerBinding[] | Record<string, WorkerBinding>,
  limits: TopologyLimits,
  options: {
    parent?: string;
    profile?: string;
    backend?: string;
    tools?: string[];
    allowRootLeafWorkers?: boolean;
    topology?: TopologyPolicySpec;
  } = {},
): ControlDecision {
  const rootActor = resolveRootActor(options.topology);
  const byName = asWorkerMap(workers);
  if (caller === rootActor) {
    return action === "bind"
      ? validateBind(caller, target, options.parent, byName, limits, {
          profile: options.profile,
          backend: options.backend,
          allowRootLeafWorkers: options.allowRootLeafWorkers,
          topology: options.topology,
        })
      : { allowed: true };
  }

  // ui_notice is a generic host-side UI sink. Root callers are always allowed;
  // non-root callers require an explicit profile grant, independent of the
  // allowedIpcActions list. Target may be empty (no worker involved).
  if (action === "ui_notice") {
    const callerBinding = byName[caller];
    const callerPolicy = callerBinding
      ? findProfilePolicy(options.topology, callerBinding.profile)
      : undefined;
    if (callerPolicy?.enabled === false) {
      return { allowed: false, reason: `Profile "${callerBinding?.profile ?? "unknown"}" is disabled.` };
    }
    if (callerPolicy?.allowUiNotice === true) return { allowed: true };
    return { allowed: false, reason: `Profile "${callerBinding?.profile ?? "unknown"}" cannot emit UI notices (allowUiNotice not granted)` };
  }

  // policy_action is a generic, opt-in handler channel. The caller must be bound
  // and its profile must explicitly grant allowPolicyAction; allowedIpcActions
  // does not implicitly authorize it.
  if (action === "policy_action") {
    const callerBinding = byName[caller];
    const callerPolicy = callerBinding
      ? findProfilePolicy(options.topology, callerBinding.profile)
      : undefined;
    if (callerPolicy?.enabled === false) {
      return { allowed: false, reason: `Profile "${callerBinding?.profile ?? "unknown"}" is disabled.` };
    }
    if (!callerBinding) {
      return { allowed: false, reason: `Unknown caller: ${caller}` };
    }
    if (callerPolicy?.allowPolicyAction === true) return { allowed: true };
    return { allowed: false, reason: `Profile "${callerBinding.profile}" cannot invoke policy actions (allowPolicyAction not granted)` };
  }

  const callerBinding = byName[caller];
  if (!callerBinding) return { allowed: false, reason: `Unknown caller: ${caller}` };

  const callerPolicy = findProfilePolicy(options.topology, callerBinding.profile);

  // session_report is a least-privilege leaf tool: a worker that carries it in its
  // effective tools (or whose profile explicitly allows the IPC action) may report
  // to its direct parent or to an online resident monitor node. This branch MUST
  // precede the generic hasPolicyControl gate below, otherwise non-controlPlane
  // leaf workers would be rejected before their targeted grant is evaluated.
  if (action === "session_report") {
    if (callerPolicy?.enabled === false) {
      return {
        allowed: false,
        reason: callerPolicy.disabledReason?.trim() || `Profile "${callerBinding.profile}" is currently disabled.`,
      };
    }
    const grantedByTools =
      (callerBinding.tools ?? []).includes("session_report") ||
      (callerPolicy?.tools ?? []).includes("session_report");
    const permitted = callerPolicy?.allowedIpcActions
      ? callerPolicy.allowedIpcActions.includes("session_report")
      : grantedByTools;
    if (!permitted) {
      return { allowed: false, reason: `Profile "${callerBinding.profile}" cannot perform action: session_report` };
    }

    const rawTarget = (target || "parent").trim();
    const directParent = callerBinding.parent?.trim() || rootActor;

    if (rawTarget === "parent") {
      if (caller === rootActor) {
        return { allowed: false, reason: `Root session has no parent for session_report` };
      }
      return { allowed: true };
    }
    if (rawTarget === directParent) {
      // Direct parent alias (a depth-1 worker's direct parent may be the root actor).
      return { allowed: true };
    }
    if (rawTarget === rootActor) {
      return {
        allowed: false,
        reason: `Cross-level session_report to "${rootActor}" is forbidden; report to target="parent" ("${directParent}") instead`,
      };
    }

    const targetBinding = byName[rawTarget];
    if (!targetBinding) {
      return { allowed: false, reason: `Unknown session_report target: ${rawTarget}` };
    }
    const targetPolicy = findProfilePolicy(options.topology, targetBinding.profile);
    if (targetPolicy?.enabled !== false && targetPolicy?.resident === true) {
      if (rawTarget === caller) return { allowed: false, reason: `Cannot send session_report to self` };
      if (targetBinding.status === "offline") {
        return { allowed: false, reason: `Resident target "${rawTarget}" is offline` };
      }
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Topology violation: "${caller}" cannot send session_report to "${rawTarget}"; only target="parent" or an online resident monitor node is permitted`,
    };
  }

  if (callerPolicy) {
    if (callerPolicy.enabled === false) {
      return {
        allowed: false,
        reason: callerPolicy.disabledReason?.trim() || `Profile "${callerBinding.profile}" is currently disabled.`,
      };
    }
    const hasPolicyControl = Boolean(
      callerPolicy.canSpawnChildren ||
        callerPolicy.controlPlane ||
        (callerPolicy.allowedIpcActions && callerPolicy.allowedIpcActions.length > 0),
    );
    if (!hasPolicyControl) {
      return { allowed: false, reason: `${caller} has no control-plane tools` };
    }
    if (callerPolicy.allowedIpcActions && !callerPolicy.allowedIpcActions.includes(action)) {
      return { allowed: false, reason: `Profile "${callerBinding.profile}" cannot perform action: ${action}` };
    }
  } else {
    const hasControlCapability = Boolean(
      callerBinding.capabilityBook?.canSpawnSubworkers ||
        (callerBinding.tools ?? []).some((tool) => CONTROL_TOOLS.has(tool.trim())),
    );
    if (!hasControlCapability) {
      return { allowed: false, reason: `${caller} has no control-plane tools` };
    }
  }

  if (action === "bind") {
    if (callerPolicy && callerPolicy.canSpawnChildren === false) {
      return { allowed: false, reason: `${caller} cannot bind child workers` };
    }
    if (options.parent && options.parent !== caller) {
      return { allowed: false, reason: "A worker can only bind children to itself" };
    }
    const decision = validateBind(caller, target, caller, byName, limits, {
      profile: options.profile,
      backend: options.backend,
      allowRootLeafWorkers: options.allowRootLeafWorkers,
      topology: options.topology,
    });
    if (!decision.allowed) return decision;
    return { allowed: true };
  }

  if (action === "advisory_steer") {
    // Root-targeted advisory requires an explicit policy grant on the caller profile.
    if (!target || target === rootActor) {
      return callerPolicy?.canAdviseRoot === true
        ? { allowed: true }
        : {
            allowed: false,
            reason: `Profile "${callerBinding.profile}" cannot advise the root session (canAdviseRoot not granted)`,
          };
    }
    const targetBinding = byName[target];
    if (!targetBinding) return { allowed: false, reason: `Unknown worker: ${target}` };
    const targetPolicy = findProfilePolicy(options.topology, targetBinding.profile);
    const crossTreeAdvisor =
      (callerPolicy?.observationScope === "all" ||
        callerPolicy?.resident === true ||
        callerPolicy?.canAdviseAny === true) &&
      Boolean(callerPolicy?.allowedIpcActions?.includes("advisory_steer"));
    if (crossTreeAdvisor) return { allowed: true };
    if (target === caller) return { allowed: true };
    if (targetPolicy?.resident === true) return { allowed: true };
    if (!descendants(workers, caller).includes(target)) {
      return { allowed: false, reason: `${caller} cannot advise non-descendant ${target}` };
    }
    return { allowed: true };
  }

  if (action === "context_guidance") {
    if (!target || target === rootActor) {
      return { allowed: false, reason: "context_guidance must target a bound descendant worker" };
    }
    const targetBinding = byName[target];
    if (!targetBinding) return { allowed: false, reason: `Unknown worker: ${target}` };
    if (!descendants(workers, caller).includes(target)) {
      return { allowed: false, reason: `${caller} cannot send context_guidance to non-descendant ${target}` };
    }
    return { allowed: true };
  }

  if (action === "status" && !target) {
    return { allowed: true };
  }

  if (!byName[target]) return { allowed: false, reason: `Unknown worker: ${target}` };
  if (action === "status" || action === "history") {
    if (!canObserve(caller, target, byName, options.topology)) {
      return { allowed: false, reason: `${caller} cannot observe non-descendant ${target}` };
    }
    return { allowed: true };
  }

  const isGlobalObserver = callerPolicy?.observationScope === "all";
  if (isGlobalObserver) {
    if (action === "unbind" && byName[target]?.createdBy !== caller) {
      return { allowed: false, reason: `${caller} can only unbind nodes it created` };
    }
    return { allowed: true };
  }

  if (!descendants(workers, caller).includes(target)) {
    return { allowed: false, reason: `${caller} cannot control non-descendant ${target}` };
  }
  return { allowed: true };
}

export function topologicalOrder(workers: WorkerBinding[]): WorkerBinding[] {
  const byName = new Map(workers.map((worker) => [worker.name, worker]));
  const visited = new Set<string>();
  const result: WorkerBinding[] = [];
  const visit = (worker: WorkerBinding): void => {
    if (visited.has(worker.name)) return;
    visited.add(worker.name);
    const parent = worker.parent && byName.get(worker.parent);
    if (parent && parent.name !== worker.name) visit(parent);
    result.push(worker);
  };
  for (const worker of [...workers].sort((a, b) => a.name.localeCompare(b.name))) visit(worker);
  return result;
}

export interface ResumeEligibilityOptions {
  limits: TopologyLimits;
  allowRootLeafWorkers?: boolean;
  topology?: TopologyPolicySpec;
}

export interface ResumeEligibility {
  eligible: WorkerBinding[];
  archived: WorkerBinding[];
  /** Explicitly manually suspended nodes never auto-resume; only manual worker_bind wakes them. */
  manualSuspended: WorkerBinding[];
  /** Pure complete-idle auto-suspended nodes stay offline for transparent dispatch auto-wake. */
  idleSuspended?: WorkerBinding[];
}

/**
 * Legacy bindings without `suspendReason` retain the historical resumable behavior
 * (verified against existing lifecycle matrix tests). Explicit `suspendReason: "manual"`
 * or `suspendReason: "idle_timeout"` is strictly respected and never auto-resumed.
 */
function isManualSuspended(worker: WorkerBinding): boolean {
  return worker.suspendReason === "manual";
}

/** True for a pure complete-idle auto-suspended leaf (transparent wake on dispatch only). */
export function isIdleTimeoutSuspended(worker: WorkerBinding): boolean {
  return worker.suspendReason === "idle_timeout";
}

/**
 * Split persisted workers into resumable nodes and topology-incompatible historical
 * leftovers that should be silently discarded instead of producing one bind error each.
 */
export function classifyResumeEligibility(
  workers: WorkerBinding[],
  options: ResumeEligibilityOptions,
): ResumeEligibility {
  const rootActor = resolveRootActor(options.topology);
  const allowRootLeaf = options.allowRootLeafWorkers ?? options.topology?.allowRootLeafWorkers ?? false;
  const byName = new Map(workers.map((worker) => [worker.name, worker]));
  const eligible: WorkerBinding[] = [];
  const manualSuspended: WorkerBinding[] = [];
  const idleSuspended: WorkerBinding[] = [];
  const archivedNames = new Set<string>();
  // Names that are permanently non-resumable: discarded/retired, manual suspend, or
  // topology-incompatible archived nodes. Pure complete-idle (`idle_timeout`) nodes
  // stay out of `blocked` because they remain transparently wakeable and must NEVER
  // cause their `lifecycle` descendants to be archived.
  const blocked = new Set<string>();

  for (const worker of topologicalOrder(workers)) {
    const lifecycle = worker.lifecycle as string | undefined;
    if (lifecycle === "discarded" || lifecycle === "retired") {
      blocked.add(worker.name);
      continue;
    }
    if (isManualSuspended(worker)) {
      manualSuspended.push(worker);
      blocked.add(worker.name);
      continue;
    }
    if (isIdleTimeoutSuspended(worker)) {
      idleSuspended.push(worker);
      continue;
    }
    const profilePolicy = findProfilePolicy(options.topology, worker.profile);
    const parent = worker.parent;
    // Resident nodes of an enabled resident profile are never silently archived.
    if (profilePolicy?.enabled !== false && profilePolicy?.resident === true) {
      const parentBinding = parent && parent !== rootActor ? byName.get(parent) : undefined;
      const parentLifecycle = parentBinding?.lifecycle as string | undefined;
      const parentBlocked = Boolean(
        parent &&
          parent !== rootActor &&
          (!parentBinding ||
            parentLifecycle === "discarded" ||
            parentLifecycle === "retired" ||
            blocked.has(parent)),
      );
      eligible.push(parentBlocked ? { ...worker, parent: rootActor } : worker);
      continue;
    }
    let incompatible = false;

    if (profilePolicy?.enabled === false) {
      incompatible = true;
    } else if (!parent || parent === rootActor) {
      const rootExplicitlyAllowed = Boolean(
        profilePolicy?.allowedParents?.some(
          (p) => p.trim().toLowerCase() === rootActor.toLowerCase(),
        ),
      );
      const restrictedToNonRoot = Boolean(
        profilePolicy &&
          ((profilePolicy.allowedParents?.length && !rootExplicitlyAllowed) ||
            (!profilePolicy.allowedParents?.length && profilePolicy.canSpawnChildren === false)),
      );
      if (!allowRootLeaf && restrictedToNonRoot) {
        incompatible = true;
      }
    } else {
      const parentBinding = byName.get(parent);
      const parentLifecycle = parentBinding?.lifecycle as string | undefined;
      if (
        !parentBinding ||
        parentLifecycle === "discarded" ||
        parentLifecycle === "retired" ||
        blocked.has(parent)
      ) {
        incompatible = true;
      }
      // Note: `idle_timeout` parents are intentionally excluded from `blocked` because
      // they remain transparently wakeable, so their `lifecycle` children stay eligible.
    }

    if (incompatible) {
      archivedNames.add(worker.name);
      blocked.add(worker.name);
    } else {
      eligible.push(worker);
    }
  }

  // Parent-first traversal already yields topological order for eligible nodes;
  // report archived nodes in the caller's original order.
  return { eligible, archived: workers.filter((worker) => archivedNames.has(worker.name)), manualSuspended, idleSuspended };
}

export function treePrefix(depth: number, isLast: boolean): string {
  if (depth <= 1) return "";
  return `${"  ".repeat(depth - 1)}${isLast ? "└─ " : "├─ "}`;
}

export function buildTopologySnapshot(
  workers: WorkerBinding[],
  tasks: TaskRecord[],
  asks: PendingWorkerAsk[],
  caller: string,
  options?: {
    topology?: TopologyPolicySpec;
    directSteerPhases?: Record<string, "queued" | "responding">;
  },
): TopologySnapshot {
  const visible = workers.filter((worker) =>
    canObserve(caller, worker.name, workers, options?.topology),
  );
  const visibleNames = new Set(visible.map((worker) => worker.name));
  const activeTasks = new Map<string, TaskRecord[]>();
  for (const task of tasks) {
    if (task.status === "SETTLED" || task.status === "FAILED" || task.status === "ABORTED") continue;
    const list = activeTasks.get(task.worker) ?? [];
    list.push(task);
    activeTasks.set(task.worker, list);
  }
  const askByWorker = new Map<string, PendingWorkerAsk>();
  for (const ask of asks) if (!askByWorker.has(ask.worker)) askByWorker.set(ask.worker, ask);

  const nodes = new Map<string, TopologyNode>();
  for (const worker of visible) {
    const ask = askByWorker.get(worker.name);
    const capabilitySummary = formatCapabilitySummary(worker.capabilityBook);
    const profilePolicy = findProfilePolicy(options?.topology, worker.profile);
    const canSpawnChildren = Boolean(
      profilePolicy?.canSpawnChildren ?? worker.capabilityBook?.canSpawnSubworkers,
    );
    nodes.set(worker.name, {
      name: worker.name,
      ...(worker.parent && visibleNames.has(worker.parent) ? { parent: worker.parent } : {}),
      depth: depthOf(worker),
      status: worker.status,
      ...(worker.lifecycle ? { lifecycle: worker.lifecycle } : {}),
      profile: worker.profile,
      ...(options?.directSteerPhases?.[worker.name]
        ? { directSteerPhase: options.directSteerPhases[worker.name] }
        : {}),
      canSpawnChildren,
      backend: worker.backend,
      ...(worker.model ? { model: worker.model } : {}),
      ...(worker.thinkingLevel ? { thinkingLevel: worker.thinkingLevel } : {}),
      ...(worker.fallbackFrom ? { fallbackFrom: worker.fallbackFrom } : {}),
      ...(capabilitySummary ? { capabilitySummary } : {}),
      ...(worker.contextUsage ? { contextUsage: worker.contextUsage } : {}),
      ...(worker.messageCount !== undefined ? { messageCount: worker.messageCount } : {}),
      children: [],
      activeTasks: (activeTasks.get(worker.name) ?? []).map((task) => ({
        taskId: task.taskId,
        status: task.status,
        ...(task.workerState ? { workerState: task.workerState } : {}),
      })),
      ...(ask ? { pendingAsk: { requestId: ask.requestId, question: ask.question, urgency: ask.urgency } } : {}),
      ...(worker.lastError ? { error: worker.lastError } : {}),
    });
  }
  const roots: TopologyNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parent ? nodes.get(node.parent) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (list: TopologyNode[]): void => {
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const node of list) sortNodes(node.children);
  };
  sortNodes(roots);

  const flattened = (): TopologyNode[] => {
    const result: TopologyNode[] = [];
    const walk = (list: TopologyNode[]): void => {
      for (const node of list) {
        result.push(node);
        walk(node.children);
      }
    };
    walk(roots);
    return result;
  };

  return {
    caller,
    root: roots,
    nodes: flattened(),
    ...(options?.topology?.depthNoticeThreshold !== undefined
      ? { depthNoticeThreshold: options.topology.depthNoticeThreshold }
      : {}),
    generatedAt: Date.now(),
  };
}

export interface ProxyControlSnapshotInput {
  backends: BackendPluginDescriptor[];
  profiles: string[];
  limits: TopologyLimits;
  topology?: TopologyPolicySpec;
  depthNoticeThreshold?: number;
  rootActor?: string;
  formatShortModelLabel?: (model: string) => string;
  modelPriority: {
    preferredModel: string;
    fallbackModel: string;
    cooldownMs: number;
    cooldownStatus: ModelCooldownStatus;
    /** Optional per-profile tiered model chains (applies to pi-rpc). */
    profileChains?: Record<string, string[]>;
  };
  workers: WorkerBinding[];
  tasks: TaskRecord[];
  asks: PendingWorkerAsk[];
  recentDirectSteers?: DirectSteerRecord[];
  recentSessionReports?: SessionReportRecord[];
}

function defaultShortModelLabel(model: string): string {
  if (!model) return "";
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function formatProfileModelTiers(profileChains?: Record<string, string[]>): string {
  if (!profileChains) return "";
  const entries = Object.entries(profileChains).filter(([, chain]) => chain.length > 0);
  if (entries.length === 0) return "";

  const grouped: Array<{ labels: string[]; chainKey: string; chain: string[] }> = [];
  for (const [key, chain] of entries) {
    const chainKey = chain.join(" > ");
    const existing = grouped.find((g) => g.chainKey === chainKey);
    if (existing) {
      existing.labels.push(key);
    } else {
      grouped.push({ labels: [key], chainKey, chain });
    }
  }
  return grouped.map((g) => `${g.labels.join("/")}=[${g.chainKey}]`).join(" | ");
}

export function formatActiveCooldownsSummary(
  activeCooldowns?: readonly ActiveModelCooldown[],
  legacyFallbackStatus?: ModelCooldownStatus,
  formatLabel: (model: string) => string = defaultShortModelLabel,
): string {
  const list: readonly ActiveModelCooldown[] =
    activeCooldowns && activeCooldowns.length > 0
      ? activeCooldowns
      : legacyFallbackStatus?.active
        ? [
            {
              model: legacyFallbackStatus.model,
              ...(legacyFallbackStatus.fallbackModel
                ? { fallbackModel: legacyFallbackStatus.fallbackModel }
                : {}),
              reason: legacyFallbackStatus.reason ?? "",
              triggeredAt: legacyFallbackStatus.triggeredAt ?? 0,
              cooldownUntil: legacyFallbackStatus.cooldownUntil ?? 0,
              remainingMs: legacyFallbackStatus.remainingMs,
            },
          ]
        : [];
  if (list.length === 0) return "none";
  return list
    .map((entry) => {
      const target = entry.fallbackModel ? formatLabel(entry.fallbackModel) : "exhausted";
      return `${formatLabel(entry.model)} -> ${target} (remaining=${Math.ceil(entry.remainingMs / 1_000)}s${entry.reason ? `, reason=${entry.reason}` : ""})`;
    })
    .join("; ");
}

function summarizeBackendCapabilities(plugin: BackendPluginDescriptor): string {
  const p = plugin.primitives;
  const tags: string[] = [];
  if (p.execution.persistentProcess) {
    tags.push("persistent");
  } else {
    tags.push("on-demand");
    if (p.execution.resumeTurn) tags.push("resume");
  }
  if (p.observation.nativeToolTelemetry) tags.push("telemetry");
  if (p.bridge.interactiveUiSuspend) tags.push("ask");
  if (p.bridge.managedBgLifecycle) tags.push("bg");
  if (p.bridge.selfCompaction) tags.push("self-compact");
  if (p.bridge.mountControlPlaneIpc) tags.push("ipc");
  return `${plugin.id}(${tags.join(",")})`;
}

function formatWorkerTaskSummary(workerName: string, tasks: TaskRecord[]): string {
  const own = tasks.filter((t) => t.worker === workerName);
  if (own.length === 0) return "none";
  const active = own
    .filter((t) => t.status !== "SETTLED" && t.status !== "FAILED" && t.status !== "ABORTED")
    .sort((a, b) => (b.stateUpdatedAt ?? b.dispatchedAt) - (a.stateUpdatedAt ?? a.dispatchedAt));
  if (active.length > 0) {
    const t = active[0]!;
    return `${t.taskId}:${t.workerState ?? t.status}`;
  }
  const latest = own.sort(
    (a, b) => (b.settledAt ?? b.stateUpdatedAt ?? b.dispatchedAt) - (a.settledAt ?? a.stateUpdatedAt ?? a.dispatchedAt),
  )[0]!;
  return `${latest.taskId}:${latest.status}`;
}

/**
 * Format the temporary `[Delegation Control Snapshot]` appended to the tail of each
 * Proxy LLM request via `pi.on("context")` (never persisted to session JSONL).
 */
export function formatProxyControlSnapshot(input: ProxyControlSnapshotInput): string {
  const rootActor = resolveRootActor(input.topology, input.rootActor);
  const formatLabel = input.formatShortModelLabel ?? defaultShortModelLabel;
  const backendSummary = input.backends.map(summarizeBackendCapabilities).join(" | ") || "(none)";
  const profileList = input.profiles.length > 0 ? input.profiles.join(", ") : "(none)";
  const activeWorkers = input.workers.filter((w) => w.status !== "offline");
  const currentMaxDepth = activeWorkers.reduce((max, w) => Math.max(max, depthOf(w)), 0);
  const depthThreshold = input.depthNoticeThreshold ?? input.topology?.depthNoticeThreshold;
  const isParentCapable = (w: WorkerBinding): boolean =>
    Boolean(findProfilePolicy(input.topology, w.profile)?.canSpawnChildren ?? w.capabilityBook?.canSpawnSubworkers);
  const hasDeepBranching =
    depthThreshold !== undefined &&
    depthThreshold > 0 &&
    activeWorkers.some((w) => isParentCapable(w) && depthOf(w) >= depthThreshold);
  const cooldownMin = Math.max(1, Math.round(input.modelPriority.cooldownMs / 60_000));
  const pref = formatLabel(input.modelPriority.preferredModel);
  const fall = formatLabel(input.modelPriority.fallbackModel);
  const cd = input.modelPriority.cooldownStatus;
  const activeCooldown = formatActiveCooldownsSummary(cd.activeCooldowns, cd, formatLabel);
  const tiersSummary = formatProfileModelTiers(input.modelPriority.profileChains);
  const prioritySummary =
    pref && fall
      ? `${pref} > ${fall} (${cooldownMin}m cooldown)`
      : pref
        ? `${pref} (${cooldownMin}m cooldown)`
        : "pass-through";

  const lines: string[] = [
    "[Delegation Control Snapshot]",
    `backends: ${backendSummary}`,
    `profiles: ${profileList} | quota: workers=${activeWorkers.length}/${input.limits.maxTotalWorkers}, currentMaxDepth=${currentMaxDepth}`,
    `modelPriority: ${prioritySummary} | activeCooldown: ${activeCooldown}`,
    ...(tiersSummary ? [`modelTiers (pi-rpc): ${tiersSummary}`] : []),
  ];

  if (input.workers.length === 0) {
    lines.push("workers: (none bound)");
    return lines.join("\n");
  }

  lines.push("workers:");
  const byName = new Map(input.workers.map((w) => [w.name, w]));
  const childrenByParent = new Map<string, WorkerBinding[]>();
  const roots: WorkerBinding[] = [];

  for (const w of input.workers) {
    if (w.parent && w.parent !== rootActor && byName.has(w.parent)) {
      const list = childrenByParent.get(w.parent) ?? [];
      list.push(w);
      childrenByParent.set(w.parent, list);
    } else {
      roots.push(w);
    }
  }
  roots.sort((a, b) => a.name.localeCompare(b.name));
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }

  const askByWorker = new Map<string, PendingWorkerAsk>();
  for (const ask of input.asks) {
    if (!askByWorker.has(ask.worker)) askByWorker.set(ask.worker, ask);
  }

  const walk = (list: WorkerBinding[], depth: number): void => {
    for (let i = 0; i < list.length; i++) {
      const w = list[i]!;
      const isLast = i === list.length - 1;
      const prefix = depth === 0 ? "" : `${"  ".repeat(depth)}${isLast ? "└─ " : "├─ "}`;
      const baseModel = w.model
        ? `${w.model}${w.thinkingLevel ? `:${w.thinkingLevel}` : ""}`
        : "default";
      const modelLabel = w.fallbackFrom ? `${baseModel}(fallback)` : baseModel;
      const ctxLabel = formatContextUsage(w.contextUsage) ?? "ctx=n/a";
      const msgsLabel = `msgs=${w.messageCount !== undefined ? w.messageCount : "n/a"}`;
      const capSummary = formatCapabilitySummary(w.capabilityBook) ?? "n/a";
      const taskLabel = formatWorkerTaskSummary(w.name, input.tasks);
      const ask = askByWorker.get(w.name);
      const extras = [
        ask ? `ask=${ask.requestId}` : "",
        w.lastError ? `error=${w.lastError.replace(/\s+/g, " ").slice(0, 80)}` : "",
      ].filter(Boolean);
      const extraSuffix = extras.length > 0 ? ` | ${extras.join(" | ")}` : "";
      lines.push(
        `${prefix}${w.name} | depth=${depthOf(w)} | profile=${w.profile} | backend=${w.backend} | status=${formatWorkerStatus(w)} | model=${modelLabel} | ${ctxLabel} | ${msgsLabel} | cap=[${capSummary}] | task=${taskLabel}${extraSuffix}`,
      );
      const children = childrenByParent.get(w.name);
      if (children?.length) {
        walk(children, depth + 1);
      }
    }
  };

  walk(roots, 0);
  if (input.recentDirectSteers?.length) {
    lines.push("", "recentDirectSteers:");
    for (const steer of input.recentDirectSteers) {
      const targets = steer.memoTargets.length ? steer.memoTargets.join(",") : "none";
      const excerpt = steer.recentLines.slice(-2).join(" / ").replace(/\s+/g, " ").slice(0, 160);
      lines.push(
        `  - ${new Date(steer.at).toISOString()} ${steer.worker}: ${steer.instruction.replace(/\s+/g, " ").slice(0, 180)} | memos=[${targets}] | tail=${excerpt}`,
      );
    }
  }
  if (input.recentSessionReports?.length) {
    lines.push("", "recentSessionReports:");
    for (const report of input.recentSessionReports) {
      const excerpt = report.message.replace(/\s+/g, " ").slice(0, 180);
      const rate = report.rateLimited ? ` | rate=${report.rateLimitReason ?? "limited"}` : "";
      lines.push(
        `  - ${new Date(report.at).toISOString()} ${report.from} -> ${report.target} [${report.targetKind}/${report.effectiveMode}${report.category ? `/${report.category}` : ""}] ${excerpt} | delivered=${report.delivered}${rate}`,
      );
    }
  }
  if (hasDeepBranching) {
    lines.push(`[DEPTH_NOTICE] Deep nesting detected (depth >= ${depthThreshold}); audit whether intermediate pass-through coordinators can be consolidated.`);
  }
  return lines.join("\n");
}
