import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  SYNTHETIC_MODEL_CATALOG,
} from "./helpers.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import type { BridgeEvent, ErrorRoutingContext, TopologyPolicySpec, TurnSettlementContext } from "../src/spi.ts";
import type { TurnSettledNotice } from "../src/types.ts";
import type { WorkerErrorNotice, WorkerManager } from "../src/worker-manager.ts";

const CARETAKER = "caretaker";
const LEAF = "leaf";

function createRoutingTopology(): TopologyPolicySpec {
  const base = createSyntheticTopology({ allowRootLeafWorkers: true });
  const leafTools = ["read", "bash", "edit", "write"];
  return {
    ...base,
    rootActor: "rootActor",
    defaultRootChildProfile: LEAF,
    defaultSubtreeChildProfile: LEAF,
    profiles: {
      ...base.profiles,
      [CARETAKER]: {
        id: CARETAKER,
        description: "Resident caretaker worker",
        tools: leafTools,
        readOnly: false,
        canSpawnChildren: true,
        controlPlane: true,
        allowedParents: ["rootActor"],
        allowedChildProfiles: [LEAF],
        observationScope: "subtree",
        resident: true,
        suppressPendingIdleNotice: true,
      },
      [LEAF]: {
        id: LEAF,
        description: "Leaf worker",
        tools: leafTools,
        readOnly: false,
        canSpawnChildren: false,
        controlPlane: false,
        allowedParents: ["rootActor", CARETAKER],
        observationScope: "subtree",
      },
      quiet: {
        id: "quiet",
        description: "Quiet leaf worker",
        tools: leafTools,
        readOnly: false,
        canSpawnChildren: false,
        controlPlane: false,
        allowedParents: ["rootActor", CARETAKER],
        observationScope: "subtree",
        silentLifecycle: true,
      },
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settleWithError(
  mock: ReturnType<typeof createMockRpcClient>,
  message: string,
): Promise<void> {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
      content: [],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await delay(10);
}

async function settleWithSuccess(mock: ReturnType<typeof createMockRpcClient>): Promise<void> {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "Recovered successfully." }],
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await delay(10);
}

function createHarness(options: {
  errorRouting?: (ctx: ErrorRoutingContext) => unknown;
  modelPriority?: ModelPriorityManager;
  deferErrorTimeoutMs?: number;
  probeTimeoutMs?: number;
  bindResident?: string;
  bindLeaf?: string;
  leafProfile?: string;
} = {}) {
  const topology = createRoutingTopology();
  const { store, appended } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const clientsByName = new Map<string, ReturnType<typeof createMockRpcClient>>();
  if (options.bindLeaf) clientsByName.set(options.bindLeaf, mock);
  const errors: WorkerErrorNotice[] = [];
  const settled: TurnSettledNotice[] = [];
  const bridgeEvents: BridgeEvent[] = [];
  const manager = createManager(store, mock.client, {
    topology,
    allowRootLeafWorkers: true,
    onWorkerError: (notice) => void errors.push(notice),
    onTurnSettled: (notice) => void settled.push(notice),
    onBridgeEvent: (event) => void bridgeEvents.push(event),
    createClient: (rpcOptions) => {
      const args = rpcOptions.args ?? [];
      const nameIndex = args.indexOf("--name");
      const name = nameIndex >= 0 ? args[nameIndex + 1] ?? "" : "";
      let client = clientsByName.get(name);
      if (!client) {
        client = createMockRpcClient();
        clientsByName.set(name, client);
      }
      return client.client;
    },
    ...(options.deferErrorTimeoutMs !== undefined
      ? { deferErrorTimeoutMs: options.deferErrorTimeoutMs }
      : {}),
    ...(options.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
  });
  manager.applyPolicy(
    createSyntheticModePolicy({
      topology,
      ...(options.modelPriority ? { modelStrategy: options.modelPriority } : {}),
      ...(options.errorRouting
        ? { evaluateErrorRouting: options.errorRouting as never }
        : {}),
    }),
  );
  return { topology, store, appended, mock, errors, settled, bridgeEvents, manager };
}

test("M9.5 defer_to_resident suppresses parent worker_error and FAILED turn settlement", async () => {
  const contexts: ErrorRoutingContext[] = [];
  const h = createHarness({
    errorRouting: (ctx) => {
      contexts.push(ctx);
      return { action: "defer_to_resident", reason: "caretaker_takes_over" };
    },
    bindResident: "caretaker-1",
    bindLeaf: "leaf-1",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-1", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-DEFER-1",
    worker: "leaf-1",
    goal: "Run a task under resident supervision",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "runtime failure needing caretaker recovery");

  assert.equal(contexts.length, 1);
  assert.equal(contexts[0]!.worker, "leaf-1");
  assert.equal(contexts[0]!.resident, "caretaker-1");
  assert.equal(contexts[0]!.taskId, "T-DEFER-1");
  assert.equal(h.errors.length, 0, "deferred error must not reach parent");
  assert.equal(
    h.settled.filter((notice) => notice.taskStatus === "FAILED").length,
    0,
    "deferred FAILED settlement must not reach parent",
  );
});

test("M9.5 fail-open: no online resident delivers error and FAILED settlement directly", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident" }),
    bindLeaf: "leaf-no-resident",
  });
  await h.manager.bind({ name: "leaf-no-resident", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-NO-RESIDENT",
    worker: "leaf-no-resident",
    goal: "Run without caretaker",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "no resident available");

  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!.errorMessage, /no resident available/);
  assert.equal(h.settled.filter((notice) => notice.taskStatus === "FAILED").length, 1);
});

test("M9.5 fail-open: resident-reported errors bypass the deferral gate", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident" }),
    bindResident: "caretaker-a",
    bindLeaf: "caretaker-b",
  });
  await h.manager.bind({ name: "caretaker-a", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "caretaker-b", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.dispatch({
    taskId: "T-RESIDENT-ERROR",
    worker: "caretaker-b",
    goal: "Resident owns its own error",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "resident internal failure");

  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0]!.worker, "caretaker-b");
  assert.equal(h.settled.filter((notice) => notice.taskStatus === "FAILED").length, 1);
});

test("M9.5 fail-open: silentLifecycle errors bypass the deferral gate", async () => {
  const contexts: ErrorRoutingContext[] = [];
  const h = createHarness({
    errorRouting: (ctx) => {
      contexts.push(ctx);
      return { action: "defer_to_resident" };
    },
    bindResident: "caretaker-1",
    bindLeaf: "quiet-1",
    leafProfile: "quiet",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "quiet-1", cwd: "D:/tmp", profile: "quiet" });
  await h.manager.dispatch({
    taskId: "T-QUIET-ERROR",
    worker: "quiet-1",
    goal: "Quiet worker error",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "quiet worker does not defer");

  assert.equal(h.errors.length, 0, "silent lifecycle still suppresses passive notices");
  assert.equal(h.settled.length, 0, "silent lifecycle suppresses passive settlement");
  assert.equal(contexts.length, 0, "silent lifecycle bypasses the deferral hook entirely");
  assert.equal(h.store.getWorker("quiet-1")?.status, "error");
  assert.match(h.store.getWorker("quiet-1")?.lastError ?? "", /quiet worker does not defer/);
});

test("M9.5 fail-open: a throwing policy hook delivers directly", async () => {
  const h = createHarness({
    errorRouting: () => {
      throw new Error("policy hook failed");
    },
    bindResident: "caretaker-1",
    bindLeaf: "leaf-throw",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-throw", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-HOOK-THROW",
    worker: "leaf-throw",
    goal: "Hook throws",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "hook failure");

  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!.errorMessage, /hook failure/);
  assert.equal(h.settled.filter((notice) => notice.taskStatus === "FAILED").length, 1);
});

test("M9.5 fail-open: short deferral timeout reports to parent after deadline", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 30 }),
    bindResident: "caretaker-1",
    bindLeaf: "leaf-timeout",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-timeout", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-TIMEOUT",
    worker: "leaf-timeout",
    goal: "Deferral times out",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "deferred but never rescued");
  assert.equal(h.errors.length, 0, "deferral suppresses immediate parent notice");
  await delay(80);
  assert.equal(h.errors.length, 1, "timeout fallback must report once");
  assert.match(h.errors[0]!.errorMessage, /deferred but never rescued/);
});

test("M9.5 fail-open: manager-level deferErrorTimeoutMs overrides the default deadline", async () => {
  const h = createHarness({
    errorRouting: () => "defer_to_resident",
    deferErrorTimeoutMs: 25,
    bindResident: "caretaker-1",
    bindLeaf: "leaf-config-timeout",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-config-timeout", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-CONFIG-TIMEOUT",
    worker: "leaf-config-timeout",
    goal: "Configured deadline",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "configured deadline elapsed");
  assert.equal(h.errors.length, 0);
  await delay(80);
  assert.equal(h.errors.length, 1);
});

test("M9.5 resident rescue settles normally with zero error notices", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 5_000 }),
    bindResident: "caretaker-1",
    bindLeaf: "leaf-rescued",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-rescued", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-RESCUED",
    worker: "leaf-rescued",
    goal: "Recover and finish cleanly",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "temporary failure");
  assert.equal(h.errors.length, 0);
  await settleWithSuccess(h.mock);
  await delay(60);

  assert.equal(h.errors.length, 0, "recovered task must not disturb parent with errors");
  assert.equal(
    h.settled.filter((notice) => notice.taskStatus === "SETTLED").length,
    1,
    "recovered task must deliver one normal SETTLED notice",
  );
  assert.equal(h.settled.filter((notice) => notice.taskStatus === "FAILED").length, 0);
});

test("M9.5 escalateWorkerError delivers one diagnostic summary and clears the fallback timer", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 30 }),
    bindResident: "caretaker-1",
    bindLeaf: "leaf-escalate",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-escalate", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-ESCALATE",
    worker: "leaf-escalate",
    goal: "Caretaker escalates after failed recovery",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "caretaker could not recover");

  const delivered = await h.manager.escalateWorkerError("leaf-escalate", {
    reason: "recovery_exhausted",
    diagnosticSummary: "caretaker tried twice and gave up",
  });
  assert.equal(delivered, true);
  await delay(80);
  assert.equal(h.errors.length, 1, "escalation must deliver exactly one parent notice");
  assert.equal(h.errors[0]!.escalated, true);
  assert.equal(h.errors[0]!.diagnosticSummary, "caretaker tried twice and gave up");
  assert.equal(
    await h.manager.escalateWorkerError("leaf-escalate", {
      diagnosticSummary: "caretaker tried twice and gave up",
    }),
    false,
    "escalation is one-shot",
  );
});

test("M9.5 maybeHoldTurnSettlement switch_model detour retries with a target model", async () => {
  const targetModel = "synth/beta-standard";
  const priority = new ModelPriorityManager({
    profileChains: { [LEAF]: ["synth/alpha-pro", targetModel] },
    evaluateTurnSettlement: () => ({
      action: "hold_and_retry",
      retryMode: "switch_model",
      targetModel,
      reason: "detour_for_recovery",
      probeBackAfterMs: 5_000,
    }),
  });
  const h = createHarness({
    modelPriority: priority,
    errorRouting: () => "deliver",
    bindLeaf: "leaf-detour",
  });
  await h.manager.bind({
    name: "leaf-detour",
    cwd: "D:/tmp",
    profile: LEAF,
    model: "synth/alpha-pro",
  });
  await h.manager.dispatch({
    taskId: "T-SWITCH-MODEL",
    worker: "leaf-detour",
    goal: "Recover through a detour model",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "detour required");
  await delay(20);

  assert.ok(
    h.mock.setModelCalls.some((call) => `${call.provider}/${call.modelId}` === targetModel),
    "switch_model hold must apply the target model",
  );
  assert.ok(h.mock.promptCalls.length >= 2, "detour must re-prompt the worker");
  assert.equal(h.settled.filter((notice) => notice.taskStatus === "FAILED").length, 0);
});

test("M9.5 verifyWorkers reports a vanished runtime process through the routing gate", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 10 }),
    bindResident: "caretaker-1",
    bindLeaf: "leaf-crashed",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-crashed", cwd: "D:/tmp", profile: LEAF });
  const adapters = (h.manager as unknown as { adapters: Map<string, unknown> }).adapters;
  adapters.delete("leaf-crashed");
  await h.manager.verifyWorkers("leaf-crashed");
  assert.equal(h.errors.length, 0, "verification error is deferred first");
  await delay(60);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!.errorMessage, /runtime process disappeared/);
  assert.equal(h.store.getWorker("leaf-crashed")?.status, "offline");
});

test("M9.5 verifyWorkers reports RPC timeouts through the routing gate", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 10 }),
    probeTimeoutMs: 15,
    bindResident: "caretaker-1",
    bindLeaf: "leaf-rpc-timeout",
  });
  await h.manager.bind({ name: "caretaker-1", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-rpc-timeout", cwd: "D:/tmp", profile: LEAF });
  const client = h.mock.client;
  client.getState = async () => {
    await delay(100);
    return {} as never;
  };
  await h.manager.verifyWorkers("leaf-rpc-timeout");
  assert.equal(h.errors.length, 0);
  await delay(60);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!.errorMessage, /RPC getState timeout/);
  assert.equal(h.store.getWorker("leaf-rpc-timeout")?.status, "error");
});

test("M9.5 P0-2: bridge_event and settlement_held carry full turn signals", async () => {
  const seenContexts: Array<Record<string, unknown>> = [];
  const priority = new ModelPriorityManager({
    evaluateTurnSettlement: (ctx) => {
      seenContexts.push(ctx as unknown as Record<string, unknown>);
      return { action: "hold_and_retry", retryMode: "same_model", reason: "signal_probe" };
    },
  });
  const h = createHarness({
    modelPriority: priority,
    errorRouting: () => "deliver",
    bindLeaf: "leaf-signals",
  });
  await h.manager.bind({ name: "leaf-signals", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-SIGNALS",
    worker: "leaf-signals",
    goal: "Expose real settlement signals",
    acceptance: ["done"],
  });
  h.mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "read",
    args: { path: "a.txt" },
  } as unknown as JsonAgentSessionEvent);
  await settleWithError(h.mock, "HTTP 429 quota limit");

  const contextEvents = h.bridgeEvents.filter(
    (event) => event.type === "bridge_event" && event.eventType === "error_routing_context",
  );
  assert.equal(contextEvents.length, 1);
  const ctx = contextEvents[0]!;
  assert.equal(ctx.toolCallCount, 1);
  assert.equal(ctx.pendingAsk, false);
  assert.equal(ctx.pendingBackground, false);
  assert.equal(ctx.pendingSubtree, false);
  assert.equal(ctx.retriesExhausted, false);
  assert.equal(ctx.thinkingDowngradeExhausted, true, "HTTP 429 is not a thinking-downgrade error");
  assert.equal(ctx.quotaHalted, false);
  assert.equal(ctx.httpStatus, 429);
  assert.equal(seenContexts[0]!.toolCallCount, 1);
  assert.equal(seenContexts[0]!.httpStatus, 429);
  assert.equal(seenContexts[0]!.quotaHalted, false);

  const held = h.bridgeEvents.find((event) => event.type === "settlement_held");
  assert.ok(held, "settlement_held must be broadcast");
  assert.equal(held.toolCallCount, 1);
  assert.equal(held.quotaHalted, false);
  assert.equal(held.httpStatus, 429);
});

test("M9.5 P1-1: escalateWorkerError works without a deferred record and emits diagnostic bridge_event", async () => {
  const h = createHarness({
    errorRouting: () => "deliver",
    bindLeaf: "leaf-direct-escalate",
  });
  await h.manager.bind({ name: "leaf-direct-escalate", cwd: "D:/tmp", profile: LEAF });
  const delivered = await h.manager.escalateWorkerError("leaf-direct-escalate", {
    errorMessage: "residence recovery failed",
    allowNonDeferred: true,
    escalationSource: "resident",
    summary: "diagnostic summary from incumbent",
    diagnostic: { attempts: 2, cause: "unrecoverable" },
    reason: "recovery_exhausted",
  });
  assert.equal(delivered, true);
  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0]!.escalated, true);
  assert.equal(h.errors[0]!.escalationSource, "resident");
  assert.equal(h.errors[0]!.diagnosticSummary, "diagnostic summary from incumbent");
  const escalation = h.bridgeEvents.find((event) => event.eventType === "error_escalation");
  assert.ok(escalation);
  assert.equal(escalation.type, "bridge_event");
  assert.equal(escalation.severity, "error");
  assert.equal(escalation.escalationSource, "resident");
  assert.equal(escalation.diagnosticSummary, "diagnostic summary from incumbent");
  assert.deepEqual(escalation.diagnostic, { attempts: 2, cause: "unrecoverable" });
  assert.equal(escalation.escalated, true);
  assert.equal(escalation.deferredToResident, false);
});

test("M9.5 P1-2: escalation carries quotaHalted and escalationSource", async () => {
  const priority = new ModelPriorityManager({
    shouldSuppressAutoFallbackOnError: () => ({
      suppress: true,
      marker: "[QUOTA_EXHAUSTED_HALTED]",
      reason: "quota exhausted",
    }),
  });
  const h = createHarness({
    modelPriority: priority,
    errorRouting: () => "deliver",
    bindLeaf: "leaf-quota",
  });
  await h.manager.bind({ name: "leaf-quota", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-QUOTA",
    worker: "leaf-quota",
    goal: "Quota halted escalation",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "HTTP 429 quota exhausted");
  assert.equal(h.errors[0]!.autoFallbackSuppressed, true);

  await h.manager.escalateWorkerError("leaf-quota", {
    errorMessage: "HTTP 429 quota exhausted",
    allowNonDeferred: true,
    summary: "quota halt confirmed",
    escalationSource: "resident",
  });
  const escalation = h.bridgeEvents.filter((event) => event.eventType === "error_escalation").at(-1);
  assert.ok(escalation);
  assert.equal(escalation.quotaHalted, true);
  assert.equal(escalation.escalationSource, "resident");
});

test("M9.5 P2-1/P2-3/P2-4: timeout fail-open delivers once and marks active task FAILED", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 25 }),
    probeTimeoutMs: 15,
    bindResident: "caretaker-2",
    bindLeaf: "leaf-timeout-task",
  });
  await h.manager.bind({ name: "caretaker-2", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-timeout-task", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-TIMEOUT-TASK",
    worker: "leaf-timeout-task",
    goal: "Active task during deferred verification error",
    acceptance: ["done"],
  });
  const client = h.mock.client;
  client.getState = async () => {
    await delay(100);
    return {} as never;
  };
  await h.manager.verifyWorkers("leaf-timeout-task");
  assert.equal(h.errors.length, 0);

  const activeTasks = (h.manager as unknown as { activeTaskByWorker: Map<string, string> })
    .activeTaskByWorker;
  assert.equal(activeTasks.get("leaf-timeout-task"), "T-TIMEOUT-TASK");
  await delay(90);
  assert.equal(h.errors.length, 1, "timeout fail-open must deliver exactly one parent notice");
  assert.equal(h.errors[0]!.escalationSource, "kernel");
  assert.equal(h.store.getTask("T-TIMEOUT-TASK")?.status, "FAILED");
  assert.equal(activeTasks.get("leaf-timeout-task"), undefined, "no dangling active task");
  const kernelEscalations = h.bridgeEvents.filter(
    (event) => event.eventType === "error_escalation" && event.escalationSource === "kernel",
  );
  assert.equal(kernelEscalations.length, 1);
});

test("M9.5 Round2 P1-B-1: allowNonDeferred gate and taskId-scoped escalation key", async () => {
  const h = createHarness({
    errorRouting: () => "deliver",
    bindLeaf: "leaf-esc-gate",
  });
  await h.manager.bind({ name: "leaf-esc-gate", cwd: "D:/tmp", profile: LEAF });

  assert.equal(
    await h.manager.escalateWorkerError("missing-worker", { errorMessage: "missing" }),
    false,
    "unknown worker must be rejected without allowNonDeferred",
  );
  assert.equal(
    await h.manager.escalateWorkerError("missing-worker", {
      errorMessage: "missing",
      allowNonDeferred: true,
    }),
    false,
    "unknown worker must be rejected even with allowNonDeferred",
  );
  assert.equal(
    await h.manager.escalateWorkerError("leaf-esc-gate", { errorMessage: "unbound diagnostic" }),
    false,
    "bound worker without deferred record requires allowNonDeferred",
  );
  assert.equal(h.errors.length, 0);

  await h.manager.dispatch({
    taskId: "T-ESC-A",
    worker: "leaf-esc-gate",
    goal: "First failing task",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "shared failure");
  assert.equal(
    await h.manager.escalateWorkerError("leaf-esc-gate", {
      taskId: "T-ESC-A",
      errorMessage: "shared failure",
      allowNonDeferred: true,
    }),
    true,
  );
  const keys = (h.manager as unknown as { escalatedErrorKeys: Set<string> }).escalatedErrorKeys;
  assert.ok(keys.has("leaf-esc-gate:T-ESC-A:shared failure"));

  await h.manager.dispatch({
    taskId: "T-ESC-B",
    worker: "leaf-esc-gate",
    goal: "Second failing task",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "shared failure");
  assert.equal(
    await h.manager.escalateWorkerError("leaf-esc-gate", {
      taskId: "T-ESC-B",
      errorMessage: "shared failure",
      allowNonDeferred: true,
    }),
    true,
    "a new task on the same worker must not be deduped against an earlier task",
  );
  assert.ok(keys.has("leaf-esc-gate:T-ESC-B:shared failure"));
  assert.equal(h.errors.filter((notice) => notice.escalated).length, 2);
});

test("M9.5 Round2 P1-B-2: auto_retry_start and auto_retry_end broadcast bridge events", async () => {
  const h = createHarness({ bindLeaf: "leaf-auto-retry" });
  await h.manager.bind({ name: "leaf-auto-retry", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-AUTO-RETRY",
    worker: "leaf-auto-retry",
    goal: "Auto retry event stream",
    acceptance: ["done"],
  });
  h.mock.emit({
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 250,
    errorMessage: "HTTP 503 upstream unavailable",
    timestamp: 1700000000000,
  } as unknown as JsonAgentSessionEvent);
  h.mock.emit({
    type: "auto_retry_end",
    attempt: 3,
    success: false,
    finalError: "HTTP 503 still unavailable",
    timestamp: 1700000001000,
  } as unknown as JsonAgentSessionEvent);
  await delay(10);

  const started = h.bridgeEvents.find((event) => event.type === "auto_retry_start");
  assert.ok(started, "auto_retry_start must be broadcast");
  assert.equal(started.worker, "leaf-auto-retry");
  assert.equal(started.at, 1700000000000);
  assert.equal(started.taskId, "T-AUTO-RETRY");
  assert.equal(started.profile, LEAF);
  assert.equal(started.attempt, 1);
  assert.equal(started.maxAttempts, 3);
  assert.equal(started.delayMs, 250);
  assert.equal(started.errorMessage, "HTTP 503 upstream unavailable");

  const ended = h.bridgeEvents.find((event) => event.type === "auto_retry_end");
  assert.ok(ended, "auto_retry_end must be broadcast");
  assert.equal(ended.worker, "leaf-auto-retry");
  assert.equal(ended.at, 1700000001000);
  assert.equal(ended.taskId, "T-AUTO-RETRY");
  assert.equal(ended.success, false);
  assert.equal(ended.finalError, "HTTP 503 still unavailable");
  assert.equal(h.errors.length, 0, "transient retry events must not emit error notices");
});

test("M9.5 Round2 P1-C: gateway retry exhaustion and thinking-downgrade exhaustion signals", async () => {
  const contexts: TurnSettlementContext[] = [];
  const priority = new ModelPriorityManager({
    resolveThinkingDowngradeOnError: (errorMessage, currentLevel) =>
      /thinking level not supported/.test(errorMessage) && currentLevel === "high"
        ? "low"
        : undefined,
    resolveInPlaceRetryOnError: (errorMessage) =>
      /HTTP 50[234]/.test(errorMessage)
        ? { delayMs: 0, maxRetries: 2, reason: "gateway" }
        : undefined,
    evaluateTurnSettlement: (ctx) => {
      contexts.push(ctx);
      return "deliver";
    },
  });
  const h = createHarness({
    modelPriority: priority,
    errorRouting: () => "deliver",
    bindLeaf: "leaf-signals",
  });
  await h.manager.bind({ name: "leaf-signals", cwd: "D:/tmp", profile: LEAF, thinkingLevel: "high" });
  await h.manager.dispatch({
    taskId: "T-502",
    worker: "leaf-signals",
    goal: "Gateway retry exhaustion",
    acceptance: ["done"],
  });

  await settleWithError(h.mock, "HTTP 502 Bad Gateway");
  await delay(20);
  assert.equal(h.mock.promptCalls.length, 2, "first gateway error triggers in-place retry");
  await settleWithError(h.mock, "HTTP 502 Bad Gateway");
  await delay(20);
  assert.equal(h.mock.promptCalls.length, 3, "second gateway error triggers in-place retry");
  await settleWithError(h.mock, "HTTP 502 Bad Gateway");
  const gateway = contexts.at(-1)!;
  assert.equal(gateway.retriesExhausted, true);
  assert.equal(gateway.thinkingDowngradeExhausted, true);
  assert.equal(gateway.httpStatus, 502);

  await h.manager.dispatch({
    taskId: "T-401",
    worker: "leaf-signals",
    goal: "Non-retryable auth failure",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "HTTP 401 unauthorized");
  const auth = contexts.at(-1)!;
  assert.equal(auth.retriesExhausted, false);
  assert.equal(auth.thinkingDowngradeExhausted, true);
  assert.equal(auth.httpStatus, 401);

  await h.manager.dispatch({
    taskId: "T-400",
    worker: "leaf-signals",
    goal: "Thinking downgrade exhaustion",
    acceptance: ["done"],
  });
  const beforeThinking = h.mock.promptCalls.length;
  await settleWithError(h.mock, "HTTP 400 thinking level not supported");
  assert.equal(
    h.mock.promptCalls.length,
    beforeThinking + 1,
    "first thinking error triggers downgrade retry",
  );
  assert.equal(h.store.getWorker("leaf-signals")?.thinkingLevel, "low");
  await settleWithError(h.mock, "HTTP 400 thinking level not supported");
  const downgrade = contexts.at(-1)!;
  assert.equal(downgrade.thinkingDowngradeExhausted, true);
  assert.equal(downgrade.httpStatus, 400);
});

test("M9.5 Round2 P2-1: escalation clears deferred timer and prevents duplicate fail-open", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 60 }),
    deferErrorTimeoutMs: 60,
    bindResident: "resident-timer",
    bindLeaf: "leaf-timer",
  });
  await h.manager.bind({ name: "resident-timer", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-timer", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-TIMER",
    worker: "leaf-timer",
    goal: "Deferred error with escalation",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "deferred diagnostic error");
  assert.equal(h.errors.length, 0);
  const deferred = (h.manager as unknown as { deferredErrorByWorker: Map<string, unknown> })
    .deferredErrorByWorker;
  assert.ok(deferred.has("leaf-timer"));

  assert.equal(
    await h.manager.escalateWorkerError("leaf-timer", { summary: "structured diagnostic" }),
    true,
  );
  assert.equal(deferred.has("leaf-timer"), false);
  assert.equal(h.errors.length, 1);
  await delay(110);
  assert.equal(h.errors.length, 1, "cleared defer timer must not fail open later");
});

test("M9.5 Round2 P2-3: deferred suppression keeps task recoverable and dispatch clears stale defer", async () => {
  const h = createHarness({
    errorRouting: () => ({ action: "defer_to_resident", timeoutMs: 400 }),
    deferErrorTimeoutMs: 400,
    bindResident: "resident-recover",
    bindLeaf: "leaf-recover",
  });
  await h.manager.bind({ name: "resident-recover", cwd: "D:/tmp", profile: CARETAKER });
  await h.manager.bind({ name: "leaf-recover", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-KEEP",
    worker: "leaf-recover",
    goal: "Recoverable deferred failure",
    acceptance: ["done"],
  });
  await settleWithError(h.mock, "recoverable runtime error");
  const activeTasks = (h.manager as unknown as { activeTaskByWorker: Map<string, string> })
    .activeTaskByWorker;
  assert.notEqual(h.store.getTask("T-KEEP")?.status, "FAILED", "task must stay non-FAILED");
  assert.equal(activeTasks.get("leaf-recover"), "T-KEEP", "active task must stay reachable");
  assert.equal(
    h.settled.filter((notice) => notice.taskStatus === "FAILED").length,
    0,
  );

  await settleWithSuccess(h.mock);
  const keepSettled = h.settled.find((notice) => notice.taskId === "T-KEEP");
  assert.equal(keepSettled?.taskStatus, "SETTLED", "rescued task must settle under original taskId");
  assert.equal(activeTasks.get("leaf-recover"), undefined);
  assert.equal(h.errors.length, 0);

  const routingOutlet = h.manager as unknown as {
    emitRoutedError: (
      worker: string,
      errorMessage: string,
      options: {
        classified: { category: string };
        cooldownPayload: Record<string, unknown>;
        suppressionPayload: Record<string, unknown>;
        tailLines: string[];
        dedupeKey: string;
      },
    ) => void;
    deferredErrorByWorker: Map<string, unknown>;
  };
  routingOutlet.emitRoutedError("leaf-recover", "stale deferred error", {
    classified: { category: "UNKNOWN" },
    cooldownPayload: {},
    suppressionPayload: {},
    tailLines: [],
    dedupeKey: "leaf-recover:none:stale deferred error",
  });
  const deferred = routingOutlet.deferredErrorByWorker;
  assert.ok(deferred.has("leaf-recover"));
  await h.manager.dispatch({
    taskId: "T-FRESH",
    worker: "leaf-recover",
    goal: "Fresh task clears stale defer",
    acceptance: ["done"],
  });
  assert.equal(deferred.has("leaf-recover"), false, "dispatch must clear stale deferral");
  await settleWithError(h.mock, "fresh task error");
  assert.equal(deferred.has("leaf-recover"), true, "fresh task error creates its own deferral");
  const freshRecord = deferred.get("leaf-recover") as { taskId?: string; errorMessage?: string };
  assert.equal(freshRecord.taskId, "T-FRESH");
  assert.equal(freshRecord.errorMessage, "Error: fresh task error");
});

test("M9.5 Round2 P2-4: RPC timeout reports activeTaskId and suppresses duplicate crashedDrift", async () => {
  const h = createHarness({
    errorRouting: () => "deliver",
    probeTimeoutMs: 15,
    bindLeaf: "leaf-crash",
  });
  await h.manager.bind({ name: "leaf-crash", cwd: "D:/tmp", profile: LEAF });
  await h.manager.dispatch({
    taskId: "T-CRASH",
    worker: "leaf-crash",
    goal: "RPC timeout reporting",
    acceptance: ["done"],
  });
  h.mock.client.getState = async () => {
    await delay(120);
    return {} as never;
  };
  await h.manager.verifyWorkers("leaf-crash");
  assert.equal(h.errors.length, 1);
  const notifiedKeys = (h.manager as unknown as { notifiedErrorKeys: Set<string> })
    .notifiedErrorKeys;
  assert.ok(
    [...notifiedKeys].some(
      (key) => key.startsWith("leaf-crash:T-CRASH:RPC getState timeout for leaf-crash"),
    ),
    "RPC timeout report must carry activeTaskId",
  );
  const crashReports = h.errors.filter((notice) =>
    notice.errorMessage.includes("runtime process disappeared"),
  );
  assert.equal(crashReports.length, 0);

  await h.manager.verifyWorkers("leaf-crash");
  assert.equal(h.errors.length, 1, "next verification pass must not duplicate crashedDrift report");
});
