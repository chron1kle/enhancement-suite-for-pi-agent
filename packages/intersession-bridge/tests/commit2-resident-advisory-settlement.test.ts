import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  ModelPriorityManager,
  PROXY_TOOLS,
  buildTurnSettledMessageDetails,
  runDelegationGc,
  type BridgeEvent,
} from "../src/index.ts";
import { registerIpcTools } from "../src/ipc-tools.ts";
import {
  ADVISORY_STEER_HEADER,
  isAdvisorySteerHeaderLine,
  renderAgentMessageToTuiLines,
} from "../src/live-output.ts";
import {
  createPiRpcAdapter,
  extractMessageOutputTokens,
  type WorkerRuntimeAdapter,
} from "../src/runtime-adapter.ts";
import type { ProfilePolicySpec, TurnSettlementContext } from "../src/spi.ts";
import { DelegationStateStore, MAX_IN_MEMORY_TERMINAL_TASKS } from "../src/state.ts";
import { registerDelegationTools } from "../src/tools.ts";
import { canControl, classifyResumeEligibility } from "../src/topology.ts";
import {
  buildInspectBlocks,
  canDirectSteerEntry,
  INSPECT_BLOCK_LABEL,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import type {
  AdvisorySteerResult,
  IpcAction,
  TaskRecord,
  TurnSettledNotice,
  WorkerBinding,
  WorkerHistoryEntry,
} from "../src/types.ts";
import {
  MAX_SYNC_DELIVERED_ASKS,
  WorkerManager,
  type WorkerErrorNotice,
} from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
  SYNTHETIC_MODEL_CATALOG,
  waitForMicrotasks,
} from "./helpers.ts";

type MockClient = ReturnType<typeof createMockRpcClient>;

const SENTINEL_TOOLS = ["read", "advisory_steer", "task_status", "worker_history", "task_steer"];
const ALL_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "ask_user",
  "bg_run",
  "bg_status",
  "bg_stop",
  "compact_prepare",
  "compact_commit",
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
];

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function createCommit2Topology(
  options: {
    resident?: boolean;
    silentLifecycle?: boolean;
    allowIdleDirectSteer?: boolean;
    canAdviseRoot?: boolean;
    observationScope?: "subtree" | "all";
    allowedIpcActions?: IpcAction[];
    allowRootLeafWorkers?: boolean;
    advisoryHeader?: string;
  } = {},
) {
  const allowRootLeaf = options.allowRootLeafWorkers ?? true;
  const base = createSyntheticTopology({ allowRootLeafWorkers: allowRootLeaf });
  const orchestrator = base.profiles.orchestrator!;
  return {
    ...base,
    profiles: {
      ...base.profiles,
      orchestrator: {
        ...orchestrator,
        allowedChildProfiles: [...(orchestrator.allowedChildProfiles ?? []), "sentinel"],
      },
      sentinel: {
        id: "sentinel",
        description: "Resident silent sentinel",
        enabled: true,
        resident: options.resident ?? true,
        residentDefaultName: "sentinel-1",
        silentLifecycle: options.silentLifecycle ?? true,
        allowIdleDirectSteer: options.allowIdleDirectSteer ?? true,
        canAdviseRoot: options.canAdviseRoot ?? true,
        advisoryHeader: options.advisoryHeader ?? ADVISORY_STEER_HEADER,
        tools: [...SENTINEL_TOOLS],
        readOnly: true,
        canSpawnChildren: false,
        controlPlane: true,
        allowedParents: ["proxy", "orchestrator"],
        observationScope: options.observationScope ?? ("all" as const),
        allowedIpcActions: options.allowedIpcActions ?? [
          "subtree",
          "status",
          "history",
          "steer",
          "advisory_steer",
        ],
        suppressPendingIdleNotice: true,
      },
    },
  };
}

function wrappedAdapter(
  mock: MockClient,
  options: { backend?: "pi-rpc" | "agy-cli"; liveSteer?: boolean; steerCalls?: string[] } = {},
): WorkerRuntimeAdapter {
  const base = createPiRpcAdapter(mock.client);
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    backend: options.backend ?? "pi-rpc",
    capabilities: {
      ...base.capabilities,
      liveSteer: options.liveSteer ?? options.backend !== "agy-cli",
    },
    steer: async (message: string) => {
      options.steerCalls?.push(message);
      return base.steer(message);
    },
  }) as WorkerRuntimeAdapter;
}

function makeBinding(overrides: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    name: "w1",
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
    ...overrides,
  };
}

function makeEntry(binding: WorkerBinding, profilePolicy?: ProfilePolicySpec): WorkerPanelEntry {
  return {
    binding,
    live: { worker: binding.name, activity: binding.status, updatedAt: 1, lines: [] },
    ...(profilePolicy ? { profilePolicy } : {}),
  };
}

function emitAssistantTurn(
  mock: MockClient,
  timestamp: number,
  text: string,
  options: { stopReason?: string; errorMessage?: string; usage?: { output: number } } = {},
): void {
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
      stopReason: options.stopReason ?? "stop",
      ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
      ...(options.usage ? { usage: options.usage } : {}),
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
}

test("Commit 2 SPI contract: schema exposes advisory_steer + new profile fields and PROXY_TOOLS includes advisory_steer", () => {
  const schemaPath = join(process.cwd(), "schemas/mode-policy.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
    $defs: {
      IpcAction: { enum: string[] };
      ProfilePolicySpec: { properties: Record<string, unknown> };
    };
  };
  assert.ok(schema.$defs.IpcAction.enum.includes("advisory_steer"));
  for (const field of [
    "resident",
    "residentDefaultName",
    "silentLifecycle",
    "allowIdleDirectSteer",
    "canAdviseRoot",
    "advisoryHeader",
    "branchMemoryEnabled",
    "branchMemoryLight",
    "contextPhaseControl",
  ]) {
    assert.ok(schema.$defs.ProfilePolicySpec.properties[field], `missing schema field ${field}`);
  }
  assert.ok(PROXY_TOOLS.includes("advisory_steer"));
});

test("resident profile: ensureResidentWorkers auto-binds/resumes, GC/classify/unbind protect, off suspends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-commit2-res-"));
  try {
    const sentinelSession = join(dir, "sentinel-1.jsonl");
    writeFileSync(sentinelSession, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const sentinelMock = createMockRpcClient();
    sentinelMock.setState({ sessionFile: sentinelSession });
    const topology = createCommit2Topology();
    const manager = createManager(store, sentinelMock.client, {
      topology,
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
    });

    // 1. Auto-bind on ensureResidentWorkers
    const first = await manager.ensureResidentWorkers({ cwd: "D:/tmp" });
    assert.deepEqual(first.bound, ["sentinel-1"]);
    const bound = store.getWorker("sentinel-1");
    assert.ok(bound);
    assert.equal(bound!.profile, "sentinel");
    assert.equal(bound!.status, "idle");
    assert.equal(bound!.parent, "proxy");
    assert.equal(manager.isWorkerOnline("sentinel-1"), true);

    // 2. Idempotent: already online → skipped, no duplicate bind
    const second = await manager.ensureResidentWorkers({ cwd: "D:/tmp" });
    assert.deepEqual(second.bound, []);
    assert.deepEqual(second.skipped, ["sentinel-1"]);

    // 3. /delegation off path (stopAll suspend) suspends the resident normally
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    assert.equal(store.getWorker("sentinel-1")?.status, "offline");
    assert.equal(store.getWorker("sentinel-1")?.lifecycle, "suspended");

    // 4. Resume from offline(suspended)
    const third = await manager.ensureResidentWorkers({ cwd: "D:/tmp" });
    assert.deepEqual(third.resumed, ["sentinel-1"]);
    assert.equal(manager.isWorkerOnline("sentinel-1"), true);
    assert.equal(store.getWorker("sentinel-1")?.status, "idle");
    assert.equal(store.getWorker("sentinel-1")?.lifecycle, "active");

    // 5. classifyResumeEligibility protects resident even when its parent is gone (re-anchors to root)
    const orphanResident = makeBinding({
      name: "sentinel-1",
      profile: "sentinel",
      parent: "ghost-parent",
      status: "offline",
      lifecycle: "suspended",
    });
    const orphanLeaf = makeBinding({
      name: "leaf-orphan",
      profile: "worker",
      parent: "ghost-parent",
      status: "offline",
      lifecycle: "suspended",
    });
    const eligibility = classifyResumeEligibility([orphanResident, orphanLeaf], {
      limits: manager.getTopologyLimits(),
      allowRootLeafWorkers: manager.getAllowRootLeafWorkers(),
      topology,
    });
    assert.ok(eligibility.eligible.some((w) => w.name === "sentinel-1" && w.parent === "proxy"));
    assert.ok(eligibility.archived.some((w) => w.name === "leaf-orphan"));
    assert.equal(eligibility.archived.some((w) => w.name === "sentinel-1"), false);

    // 6. GC protection: runDelegationGc skips resident
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    const gcResult = await runDelegationGc(undefined, manager, undefined, {
      dryRun: true,
      scope: "all",
      includeSuspended: true,
    });
    assert.ok(gcResult.skipped.some((s) => s.includes("sentinel-1") && s.includes("resident")));
    assert.equal(gcResult.workers.includes("sentinel-1"), false);

    // 7. default unbind(discard) protects resident; explicit suspend works
    await assert.rejects(() => manager.unbind("sentinel-1"), /resident/i);
    await manager.unbind("sentinel-1", { mode: "suspend" });
    assert.equal(store.getWorker("sentinel-1")?.lifecycle, "suspended");

    // 8. discardWorkers skips resident
    const discard = await manager.discardWorkers({ allOffline: true });
    assert.ok(discard.skipped.some((s) => s.includes("sentinel-1") && s.includes("resident")));
    assert.equal(discard.discarded.includes("sentinel-1"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("silentLifecycle suppresses passive onTurnSettled/onWorkerError and direct-steer memo sync while keeping TUI + bridge events", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const sentinelMock = createMockRpcClient();
  const orchMock = createMockRpcClient();
  const settled: TurnSettledNotice[] = [];
  const errors: WorkerErrorNotice[] = [];
  const events: BridgeEvent[] = [];
  const topology = createCommit2Topology();
  const manager = createManager(store, sentinelMock.client, {
    topology,
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    onTurnSettled: (n) => void settled.push(n),
    onWorkerError: (n) => void errors.push(n),
    onBridgeEvent: (e) => void events.push(e),
    createAdapter: (_options, name) =>
      name === "orch" ? wrappedAdapter(orchMock) : wrappedAdapter(sentinelMock),
  });
  await manager.bind({
    name: "orch",
    cwd: "D:/tmp",
    profile: "orchestrator",
    tools: ["read", "worker_bind", "delegate_task", "task_status"],
  });
  await manager.bind({
    name: "sentinel-1",
    cwd: "D:/tmp",
    profile: "sentinel",
    parent: "orch",
    tools: SENTINEL_TOOLS,
  });

  // Passive onTurnSettled suppressed; TUI live output and bridge event stay visible
  await manager.dispatch({
    taskId: "T-SILENT",
    worker: "sentinel-1",
    goal: "silent work",
    acceptance: ["ok"],
  });
  emitAssistantTurn(sentinelMock, 1000, "silent output line");
  await waitForMicrotasks();
  assert.equal(settled.length, 0, "silent lifecycle must suppress passive onTurnSettled");
  assert.ok(events.some((e) => e.type === "turn_settled" && e.worker === "sentinel-1"));
  assert.ok(
    manager
      .getLiveSnapshot("sentinel-1", 10)
      .lines.join("\n")
      .includes("silent output line"),
    "TUI live output stays visible",
  );
  assert.equal(store.getTask("T-SILENT")?.status, "SETTLED");

  // Passive onWorkerError suppressed; bridge worker_error still broadcast
  emitAssistantTurn(sentinelMock, 1100, "", {
    stopReason: "error",
    errorMessage: "HTTP 502 upstream",
  });
  await waitForMicrotasks();
  assert.equal(errors.length, 0, "silent lifecycle must suppress passive onWorkerError");
  assert.ok(events.some((e) => e.type === "worker_error" && e.worker === "sentinel-1"));

  // Human directSteer on a silent worker does not sync ancestor Direct-Steer Memos
  store.updateWorker("sentinel-1", { status: "running_tool", stateUpdatedAt: Date.now() });
  sentinelMock.setState({ isStreaming: true });
  const steerResult = await manager.directSteer("sentinel-1", "stay quiet");
  assert.equal(steerResult.delivered, true);
  assert.deepEqual(steerResult.memoTargets, []);
  const orchSnapshot = manager.getTopologySnapshot("orch");
  assert.equal(
    (orchSnapshot.pendingMemos ?? []).length,
    0,
    "silent worker directSteer must not sync ancestor memos",
  );
  assert.ok(
    manager
      .getLiveSnapshot("sentinel-1", 10)
      .lines.some((line) => line.includes("direct-steer")),
    "TUI direct-steer notice stays visible",
  );
});

test("allowIdleDirectSteer: canDirectSteerEntry + directSteer wake idle worker via generic dormant prompt", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const topology = createCommit2Topology();
  const manager = createManager(store, mock.client, {
    topology,
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
  });
  await manager.bind({
    name: "sentinel-1",
    cwd: "D:/tmp",
    profile: "sentinel",
    tools: SENTINEL_TOOLS,
  });
  assert.equal(store.getWorker("sentinel-1")?.status, "idle");

  // UI gating: idle allowed only with policy flag; offline / waiting_ask_tool / error stay rejected
  const idleBinding = makeBinding({ name: "sentinel-1", status: "idle", profile: "sentinel" });
  const allowPolicy: ProfilePolicySpec = {
    id: "sentinel",
    tools: [],
    allowIdleDirectSteer: true,
  };
  assert.equal(canDirectSteerEntry(makeEntry(idleBinding)).allowed, false);
  assert.match(canDirectSteerEntry(makeEntry(idleBinding)).reason ?? "", /settled \(idle\)/i);
  assert.equal(canDirectSteerEntry(makeEntry(idleBinding, allowPolicy)).allowed, true);
  assert.equal(
    canDirectSteerEntry(makeEntry(makeBinding({ status: "waiting_ask_tool" }), allowPolicy)).allowed,
    false,
  );
  assert.equal(
    canDirectSteerEntry(makeEntry(makeBinding({ status: "offline" }), allowPolicy)).allowed,
    false,
  );
  assert.equal(
    canDirectSteerEntry(makeEntry(makeBinding({ status: "error" }), allowPolicy)).allowed,
    false,
  );

  // Manager: idle directSteer wakes via prompt without synthesizing a task record
  const result = await manager.directSteer("sentinel-1", "wake up now");
  assert.equal(result.delivered, true);
  assert.equal(mock.promptCalls.length, 1);
  assert.match(mock.promptCalls[0]!, /\[External Direct-Steer\]\nwake up now/);
  assert.equal(store.listTasks().length, 0, "idle wake must not synthesize a state.tasks record");
  assert.equal(store.getWorker("sentinel-1")?.status, "waiting_llm");
  const snapshot = manager.getLiveSnapshot("sentinel-1", 10);
  assert.ok(
    snapshot.workSegmentStartedAt !== undefined,
    "W timer segment must start on dormant wake",
  );

  // Without the policy flag, idle directSteer is still rejected
  const { store: strictStore } = createFakeStore();
  strictStore.setMode({ enabled: true, epoch: 1 });
  const strictMock = createMockRpcClient();
  const strictManager = createManager(strictStore, strictMock.client, {
    topology: createCommit2Topology({ allowIdleDirectSteer: false }),
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
  });
  await strictManager.bind({
    name: "sentinel-1",
    cwd: "D:/tmp",
    profile: "sentinel",
    tools: SENTINEL_TOOLS,
  });
  await assert.rejects(
    () => strictManager.directSteer("sentinel-1", "nope"),
    /status=idle|only allowed for in-flight/,
  );
});

test("advisory_steer: ACL, steer/memo/wake/root/agy rejection, IPC dispatch, and [Advisory Steer] rendering", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const sentinelMock = createMockRpcClient();
  const w1Mock = createMockRpcClient();
  const w2Mock = createMockRpcClient();
  const w3Mock = createMockRpcClient();
  const agyMock = createMockRpcClient();
  const steerCalls: Record<string, string[]> = { w1: [], w2: [], w3: [], agy: [] };
  const rootAdvisories: Array<{
    caller: string;
    header: string;
    message: string;
    text: string;
    urgent: boolean;
    at: number;
  }> = [];
  const topology = createCommit2Topology();
  const manager = createManager(store, sentinelMock.client, {
    topology,
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    onRootAdvisory: (notice) => {
      rootAdvisories.push(notice);
      return true;
    },
    createAdapter: (_options, name) => {
      if (name === "sentinel-1") return wrappedAdapter(sentinelMock);
      if (name === "w1") return wrappedAdapter(w1Mock, { steerCalls: steerCalls.w1! });
      if (name === "w2") return wrappedAdapter(w2Mock, { steerCalls: steerCalls.w2! });
      if (name === "w3") return wrappedAdapter(w3Mock, { steerCalls: steerCalls.w3! });
      return wrappedAdapter(agyMock, {
        backend: "agy-cli",
        liveSteer: false,
        steerCalls: steerCalls.agy!,
      });
    },
  });
  await manager.bind({
    name: "sentinel-1",
    cwd: "D:/tmp",
    profile: "sentinel",
    tools: SENTINEL_TOOLS,
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", profile: "worker", tools: ["read"] });
  await manager.bind({ name: "w2", cwd: "D:/tmp", profile: "worker", tools: ["read"] });
  await manager.bind({ name: "w3", cwd: "D:/tmp", profile: "worker", tools: ["read"] });
  await manager.bind({
    name: "agy1",
    cwd: "D:/tmp",
    profile: "worker",
    backend: "agy-cli",
    tools: ["read"],
  });

  // ACL: observationScope=all + allowedIpcActions authorizes cross-tree advisory_steer
  const workers = store.listWorkers();
  const limits = manager.getTopologyLimits();
  assert.equal(
    canControl("sentinel-1", "w1", "advisory_steer", workers, limits, { topology }).allowed,
    true,
  );
  assert.equal(
    canControl("sentinel-1", "proxy", "advisory_steer", workers, limits, { topology }).allowed,
    true,
    "canAdviseRoot authorizes root-targeted advisory_steer",
  );
  const noGrantTopology = createCommit2Topology({
    canAdviseRoot: false,
    observationScope: "subtree",
    allowedIpcActions: ["subtree", "status", "history", "steer"],
  });
  assert.equal(
    canControl("sentinel-1", "w1", "advisory_steer", workers, limits, {
      topology: noGrantTopology,
    }).allowed,
    false,
  );
  assert.equal(
    canControl("sentinel-1", "proxy", "advisory_steer", workers, limits, {
      topology: noGrantTopology,
    }).allowed,
    false,
  );

  // Running pi-rpc target → adapter.steer
  store.updateWorker("w1", { status: "running_tool", stateUpdatedAt: Date.now() });
  w1Mock.setState({ isStreaming: true });
  const steerRes = await manager.advisorySteer("sentinel-1", "w1", "check the flags");
  assert.equal(steerRes.delivered, true);
  assert.equal(steerRes.mode, "steer");
  assert.equal(
    steerCalls.w1!.at(-1),
    `${ADVISORY_STEER_HEADER} from=sentinel-1\ncheck the flags`,
  );

  // idle / pending_idle default → pending memo piggyback
  store.updateWorker("w2", { status: "idle", stateUpdatedAt: Date.now() });
  const memoRes = await manager.advisorySteer("sentinel-1", "w2", "memo piggyback");
  assert.equal(memoRes.delivered, true);
  assert.equal(memoRes.mode, "memo");
  const w2Snapshot = manager.getTopologySnapshot("w2");
  assert.match((w2Snapshot.pendingMemos ?? []).join("\n"), /\[Advisory Steer\] from=sentinel-1/);
  assert.match((w2Snapshot.pendingMemos ?? []).join("\n"), /memo piggyback/);

  // urgent: true wakes a pending_idle target immediately via prompt
  store.updateWorker("w3", { status: "pending_idle", stateUpdatedAt: Date.now() });
  const wakeRes = await manager.advisorySteer("sentinel-1", "w3", "urgent note", { urgent: true });
  assert.equal(wakeRes.delivered, true);
  assert.equal(wakeRes.mode, "wake");
  assert.match(w3Mock.promptCalls.at(-1) ?? "", /\[Advisory Steer\] from=sentinel-1\nurgent note/);
  assert.equal(store.getWorker("w3")?.status, "waiting_llm");

  // agy-cli target → friendly rejection referencing its own harness + probe
  const agyRes = await manager.advisorySteer("sentinel-1", "agy1", "hello cli");
  assert.equal(agyRes.delivered, false);
  assert.equal(agyRes.mode, "rejected");
  assert.match(agyRes.reason ?? "", /harness/i);
  assert.match(agyRes.reason ?? "", /probe/i);

  // Root target (canAdviseRoot) → onRootAdvisory (host wires pi.sendMessage followUp)
  const rootRes = await manager.advisorySteer("sentinel-1", "proxy", "root note");
  assert.equal(rootRes.delivered, true);
  assert.equal(rootRes.mode, "root");
  assert.equal(rootAdvisories.length, 1);
  assert.equal(rootAdvisories[0]!.caller, "sentinel-1");
  assert.equal(rootAdvisories[0]!.header, ADVISORY_STEER_HEADER);
  assert.match(rootAdvisories[0]!.text, /^\[Advisory Steer\] from=sentinel-1\nroot note$/);
  assert.equal(rootAdvisories[0]!.urgent, false);

  // IPC dispatch routes advisory_steer through the same authorization + delivery
  store.updateWorker("w2", { status: "idle", stateUpdatedAt: Date.now() });
  const ipcResult = (await manager.dispatchIpc("sentinel-1", "advisory_steer", {
    worker: "w2",
    message: "ipc memo",
  })) as AdvisorySteerResult;
  assert.equal(ipcResult.delivered, true);
  assert.equal(ipcResult.mode, "memo");

  // tui-panel: InspectBlockKind advisory_steer label + classification before Task Steer / Direct-Steer
  assert.equal(INSPECT_BLOCK_LABEL.advisory_steer, "[Advisory Steer]");
  const history: WorkerHistoryEntry[] = [
    {
      index: 0,
      role: "user",
      text: "[Advisory Steer] from=sentinel-1\ncheck the flags",
      source: "online",
    },
    { index: 1, role: "user", text: "[Task Steer #T-9] normal steer", source: "online" },
    { index: 2, role: "user", text: "[External Direct-Steer]\nhuman steer", source: "online" },
  ];
  const blocks = buildInspectBlocks(history, [
    "[Advisory Steer] from=sentinel-1",
    "check the flags",
  ]);
  assert.equal(blocks[0]!.kind, "advisory_steer");
  assert.ok(blocks.some((b) => b.kind === "task_steer"));
  assert.ok(blocks.some((b) => b.kind === "direct_steer"));
  assert.ok(blocks.some((b) => b.kind === "advisory_steer" && b.lines.some((l) => l.includes("from=sentinel-1"))));

  // live-output: user message folding + header predicate
  assert.equal(INSPECT_BLOCK_LABEL.advisory_steer, ADVISORY_STEER_HEADER);
  assert.equal(ADVISORY_STEER_HEADER, "[Advisory Steer]");
  assert.equal(isAdvisorySteerHeaderLine("[Advisory Steer] from=x"), true);
  assert.equal(isAdvisorySteerHeaderLine("[Steer from Daemon] check flags"), true);
  assert.equal(isAdvisorySteerHeaderLine("[Steer from sentinel-1] check flags"), true);
  assert.equal(isAdvisorySteerHeaderLine("[Custom Advisory] from=x", "[Custom Advisory]"), true);
  assert.equal(isAdvisorySteerHeaderLine("[Custom Advisory] from=x"), false);
  assert.equal(isAdvisorySteerHeaderLine("[Task Steer #T-1] x"), false);
  assert.equal(isAdvisorySteerHeaderLine("[External Direct-Steer]"), false);
  assert.equal(isAdvisorySteerHeaderLine("[Direct-Steer Memo] x"), false);
  assert.equal(isAdvisorySteerHeaderLine("[Steer] x"), false);
  assert.equal(
    buildInspectBlocks([], ["[Steer from Daemon] check flags"])[0]!.kind,
    "advisory_steer",
    "[Steer from ...] lines must classify as advisory_steer",
  );
  assert.deepEqual(
    renderAgentMessageToTuiLines({
      role: "user",
      content: "[Advisory Steer] from=sentinel-1\ncheck the flags",
    }),
    ["> [Advisory Steer] from=sentinel-1 check the flags"],
  );

  // ipc-tools + foreground tools register advisory_steer
  const registeredIpcTools: string[] = [];
  registerIpcTools(
    {
      registerTool: (tool: { name: string }) => registeredIpcTools.push(tool.name),
      on: () => {},
    } as unknown as ExtensionAPI,
    {
      url: "http://127.0.0.1:1",
      token: "tok",
      workerName: "sentinel-1",
      profile: "sentinel",
      allowedTools: ["advisory_steer"],
      allowedActions: ["advisory_steer"],
    },
  );
  assert.deepEqual(registeredIpcTools, ["advisory_steer"]);

  const registeredProxyTools: string[] = [];
  registerDelegationTools(
    {
      registerTool: (tool: { name: string }) => registeredProxyTools.push(tool.name),
    } as unknown as ExtensionAPI,
    manager,
    {
      isEnabled: () => true,
      enter: async () => {},
      exit: async () => {},
      remove: async () => {},
      status: async () => [],
      gc: async () => ({
        workers: [],
        tasks: [],
        files: [],
        skipped: [],
        groups: { removed: [], kept: [] },
        dryRun: false,
      }),
      getWorkerNames: () => [],
    },
  );
  assert.ok(registeredProxyTools.includes("advisory_steer"));
});

test("turnOutputTokens accumulates reported usage.output and falls back to ceil(chars/4) estimates", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: TurnSettledNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    onTurnSettled: (n) => void notices.push(n),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({
    taskId: "T-OUT-1",
    worker: "w1",
    goal: "count output",
    acceptance: ["ok"],
  });
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "part one" }],
      timestamp: 5000,
      stopReason: "toolUse",
      usage: { output: 120 },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "part two" }],
      timestamp: 5001,
      stopReason: "stop",
      usage: { output: 30 },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.turnOutputTokens, 150);
  assert.equal(notices[0]!.turnOutputTokensEstimated, false);

  // No usage → ceil(chars/4) estimate flagged estimated
  await manager.dispatch({
    taskId: "T-OUT-2",
    worker: "w1",
    goal: "estimate output",
    acceptance: ["ok"],
  });
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(40) }],
      timestamp: 6000,
      stopReason: "stop",
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(notices.length, 2);
  assert.equal(notices[1]!.turnOutputTokens, Math.ceil(40 / 4));
  assert.equal(notices[1]!.turnOutputTokensEstimated, true);

  // runtime helper
  assert.equal(extractMessageOutputTokens({ usage: { output: 12 } }), 12);
  assert.equal(extractMessageOutputTokens({}), undefined);
});

test("evaluateTurnSettlement hold_and_retry: soft rejection retries same model without error notice and respects maxAttempts", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const settled: TurnSettledNotice[] = [];
  const errors: WorkerErrorNotice[] = [];
  const events: BridgeEvent[] = [];
  const contexts: TurnSettlementContext[] = [];
  const strategy = new ModelPriorityManager({
    evaluateTurnSettlement: (context) => {
      contexts.push({ ...context });
      if (!context.errorMessage?.includes("soft reject")) return undefined;
      if (context.attempt > 2) return "deliver";
      return {
        action: "hold_and_retry",
        retryMode: "same_model",
        delayMs: 0,
        promptOverride: `retry prompt #${context.attempt}`,
        reason: "soft rejection",
        marker: "[SOFT_REJECT]",
        maxAttempts: 2,
      };
    },
  });
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    modelPriority: strategy,
    onTurnSettled: (n) => void settled.push(n),
    onWorkerError: (n) => void errors.push(n),
    onBridgeEvent: (e) => void events.push(e),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-HOLD", worker: "w1", goal: "hold me", acceptance: ["ok"] });

  const emitErrorTurn = (timestamp: number): void => {
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "soft refusal text" }],
        timestamp,
        stopReason: "error",
        errorMessage: "soft reject from provider",
      },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  };

  emitErrorTurn(7000);
  await waitForMicrotasks();
  assert.equal(errors.length, 0, "held settlement must not emit a passive error notice");
  assert.equal(settled.length, 0, "held settlement must not deliver turn_settled notice");
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0]!.attempt, 1);
  assert.equal(contexts[0]!.errorMessage, "Error: soft reject from provider");
  assert.ok(contexts[0]!.classified);
  assert.equal(mock.promptCalls.at(-1), "retry prompt #1");
  assert.equal(store.getTask("T-HOLD")?.status, "RUNNING");
  assert.equal(store.getWorker("w1")?.status, "waiting_llm");
  const heldEvents = events.filter((e) => e.type === "settlement_held");
  assert.equal(heldEvents.length, 1);
  assert.equal(heldEvents[0]!.retryMode, "same_model");
  assert.equal(heldEvents[0]!.attempt, 1);
  assert.equal(heldEvents[0]!.maxAttempts, 2);
  assert.equal(heldEvents[0]!.marker, "[SOFT_REJECT]");

  emitErrorTurn(7001);
  await waitForMicrotasks();
  assert.equal(errors.length, 0);
  assert.equal(contexts.length, 2);
  assert.equal(contexts[1]!.attempt, 2);
  assert.equal(mock.promptCalls.at(-1), "retry prompt #2");
  assert.equal(events.filter((e) => e.type === "settlement_held").length, 2);

  // Attempts exhausted → normal error delivery
  emitErrorTurn(7002);
  await waitForMicrotasks();
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.worker, "w1");
  assert.ok(settled.some((n) => n.error), "error settlement delivered after maxAttempts");
});

test("evaluateTurnSettlement switch_model detours without interrupt/pin, probes back, recomputes thinking, and excludes the detour model during observation", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "synth", id: "alpha-pro" },
    availableModels: [...SYNTHETIC_MODEL_CATALOG],
  });
  const events: BridgeEvent[] = [];
  const contexts: TurnSettlementContext[] = [];
  const strategy = new ModelPriorityManager({
    evaluateTurnSettlement: (context) => {
      contexts.push({ ...context });
      if (!context.errorMessage?.includes("detour me")) return undefined;
      return {
        action: "hold_and_retry",
        retryMode: "switch_model",
        targetModel: "synth/beta-standard",
        delayMs: 0,
        promptOverride: "detour prompt",
        reason: "detour",
        maxAttempts: 3,
        probeBackAfterMs: 25,
      };
    },
  });
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    modelPriority: strategy,
    onBridgeEvent: (e) => void events.push(e),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
  mock.setModelCalls.length = 0;
  mock.setThinkingLevelCalls.length = 0;
  await manager.dispatch({
    taskId: "T-DETOUR",
    worker: "w1",
    goal: "detour flow",
    acceptance: ["ok"],
  });

  emitAssistantTurn(mock, 8000, "", {
    stopReason: "error",
    errorMessage: "detour me now",
  });
  await waitUntil(() => store.getWorker("w1")?.model === "synth/beta-standard");
  assert.ok(
    mock.setModelCalls.some((c) => c.provider === "synth" && c.modelId === "beta-standard"),
  );
  const detoured = store.getWorker("w1")!;
  assert.equal(detoured.pinnedModel === true, false, "detour must never pin the model");
  assert.equal(detoured.pinnedThinkingLevel, false);
  assert.equal(
    detoured.desiredThinkingLevel,
    "xhigh",
    "unpinned thinking level is recomputed from the target model default",
  );
  const internal = manager as unknown as {
    modelSwitchAbortByWorker: Set<string>;
  };
  assert.equal(
    internal.modelSwitchAbortByWorker.has("w1"),
    false,
    "detour must never arm modelSwitchAbortByWorker",
  );
  const detouredEvent = events.find((e) => e.type === "model_detoured");
  assert.ok(detouredEvent);
  assert.equal(detouredEvent!.fromModel, "synth/alpha-pro");
  assert.equal(detouredEvent!.toModel, "synth/beta-standard");
  assert.equal(detouredEvent!.probeBackAfterMs, 25);
  assert.equal(mock.promptCalls.at(-1), "detour prompt");

  // Settle the detour turn so the probe-back timer runs against an idle worker.
  emitAssistantTurn(mock, 8001, "detour done");
  await waitUntil(() => store.getWorker("w1")?.model === "synth/alpha-pro");
  assert.equal(mock.setModelCalls.at(-1)?.modelId, "alpha-pro");
  assert.ok(events.some((e) => e.type === "probe_back_succeeded" && e.toModel === "synth/alpha-pro"));
  const restored = store.getWorker("w1")!;
  assert.equal(restored.pinnedModel === true, false);
  assert.equal(restored.desiredThinkingLevel, "xhigh");
  assert.equal(
    mock.setThinkingLevelCalls.some((c) => c.model === "synth/alpha-pro"),
    true,
    "probe-back recomputes and re-applies the unlocked default thinking level",
  );

  // Observation window: starts from the first agent_start after probe-back.
  mock.emit({ type: "agent_start" } as unknown as JsonAgentSessionEvent);
  const setModelCountBefore = mock.setModelCalls.length;
  const promptCountBefore = mock.promptCalls.length;
  emitAssistantTurn(mock, 8002, "", {
    stopReason: "error",
    errorMessage: "detour me again",
  });
  await waitUntil(() => mock.promptCalls.length > promptCountBefore);
  const latestContext = contexts.at(-1)!;
  assert.equal(latestContext.observationActive, true);
  assert.deepEqual(latestContext.excludedModels, ["synth/beta-standard"]);
  assert.equal(
    mock.setModelCalls.length,
    setModelCountBefore,
    "excluded detour model must not be selected again during the observation window",
  );
  const heldAfterObservation = events.filter((e) => e.type === "settlement_held").at(-1)!;
  assert.equal(heldAfterObservation.retryMode, "same_model");
  assert.equal(heldAfterObservation.targetModel, undefined);
  assert.equal(mock.promptCalls.at(-1), "detour prompt");
});

test("detour probe-back defers while running and runs at settle; probe_back_failed is broadcast on error", async () => {
  // Part 1: deferred probe-back
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const events: BridgeEvent[] = [];
    let holdOnce = true;
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        if (!holdOnce || !context.errorMessage?.includes("detour once")) return undefined;
        holdOnce = false;
        return {
          action: "hold_and_retry",
          retryMode: "switch_model",
          targetModel: "synth/beta-standard",
          delayMs: 0,
          promptOverride: "detour once prompt",
          probeBackAfterMs: 20,
          maxAttempts: 1,
        };
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
      onBridgeEvent: (e) => void events.push(e),
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
    mock.setModelCalls.length = 0;
    await manager.dispatch({
      taskId: "T-DEFER",
      worker: "w1",
      goal: "deferred probe back",
      acceptance: ["ok"],
    });
    mock.setState({ isStreaming: true });
    emitAssistantTurn(mock, 9000, "", {
      stopReason: "error",
      errorMessage: "detour once error",
    });
    await waitUntil(() => store.getWorker("w1")?.model === "synth/beta-standard");
    // The worker is still running (waiting_llm + streaming) when the probe timer fires.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      store.getWorker("w1")?.model,
      "synth/beta-standard",
      "probe-back must defer while the worker is running",
    );
    assert.equal(mock.setModelCalls.some((c) => c.modelId === "alpha-pro"), false);

    // Settle the deferred turn: the pending probe-back runs at settle.
    mock.setState({ isStreaming: false });
    emitAssistantTurn(mock, 9001, "detour done");
    await waitUntil(() => store.getWorker("w1")?.model === "synth/alpha-pro");
    assert.ok(
      events.some((e) => e.type === "probe_back_succeeded" && e.toModel === "synth/alpha-pro"),
    );
  }

  // Part 2: probe_back_failed broadcast when the restore setModel throws
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const events: BridgeEvent[] = [];
    let holdOnce = true;
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        if (!holdOnce || !context.errorMessage?.includes("detour fail")) return undefined;
        holdOnce = false;
        return {
          action: "hold_and_retry",
          retryMode: "switch_model",
          targetModel: "synth/beta-standard",
          delayMs: 0,
          promptOverride: "detour fail prompt",
          probeBackAfterMs: 20,
          maxAttempts: 1,
        };
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
      onBridgeEvent: (e) => void events.push(e),
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
    await manager.dispatch({
      taskId: "T-FAIL",
      worker: "w1",
      goal: "probe fail",
      acceptance: ["ok"],
    });
    emitAssistantTurn(mock, 9500, "", {
      stopReason: "error",
      errorMessage: "detour fail error",
    });
    await waitUntil(() => store.getWorker("w1")?.model === "synth/beta-standard");
    const origSetModel = mock.client.setModel!.bind(mock.client);
    mock.client.setModel = async (provider: string, modelId: string) => {
      if (modelId === "alpha-pro") throw new Error("probe back boom");
      return origSetModel(provider, modelId);
    };
    emitAssistantTurn(mock, 9501, "detour done");
    await waitUntil(() => events.some((e) => e.type === "probe_back_failed"));
    const failed = events.find((e) => e.type === "probe_back_failed")!;
    assert.match(failed.reason ?? "", /probe back boom/);
    assert.equal(failed.toModel, "synth/alpha-pro");
    assert.equal(store.getWorker("w1")?.model, "synth/beta-standard");
  }
});

test("evaluateTurnSettlement priority: pending work, abort, suppression, thinkingDowngrade, inPlaceRetry, pi-rpc-only", async () => {
  // 1. pending bg jobs → not evaluated
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const contexts: TurnSettlementContext[] = [];
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        contexts.push(context);
        return undefined;
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
    await manager.dispatch({ taskId: "T-PEND", worker: "w1", goal: "pending job", acceptance: ["ok"] });
    mock.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "delegation-bg-state",
        data: { activeJobs: [{ id: "bg-1", status: "running", command: "sleep 10" }] },
      },
    } as unknown as JsonAgentSessionEvent);
    emitAssistantTurn(mock, 100, "", { stopReason: "error", errorMessage: "upstream failed" });
    await waitForMicrotasks();
    assert.equal(contexts.length, 0, "pending bg jobs must skip settlement hold evaluation");
  }

  // 2. explicit abort → not evaluated
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const contexts: TurnSettlementContext[] = [];
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        contexts.push(context);
        return undefined;
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
    await manager.dispatch({ taskId: "T-ABORT", worker: "w1", goal: "abort me", acceptance: ["ok"] });
    mock.setState({ isStreaming: true });
    await manager.abort("T-ABORT");
    mock.emit({ type: "agent_settled", aborted: true } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();
    assert.equal(contexts.length, 0, "explicit abort must skip settlement hold evaluation");
  }

  // 3. shouldSuppressAutoFallbackOnError wins over evaluateTurnSettlement
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const contexts: TurnSettlementContext[] = [];
    const errors: WorkerErrorNotice[] = [];
    const strategy = new ModelPriorityManager({
      shouldSuppressAutoFallbackOnError: (errorMessage) =>
        /quota/i.test(errorMessage)
          ? { suppress: true, marker: "[QUOTA_HALT]", reason: "quota exhausted", skipCooldown: true }
          : undefined,
      evaluateTurnSettlement: (context) => {
        contexts.push(context);
        return undefined;
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
      onWorkerError: (n) => void errors.push(n),
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
    await manager.dispatch({ taskId: "T-SUPP", worker: "w1", goal: "quota", acceptance: ["ok"] });
    emitAssistantTurn(mock, 200, "", { stopReason: "error", errorMessage: "quota exceeded" });
    await waitForMicrotasks();
    assert.equal(contexts.length, 0, "auto-fallback suppression wins over settlement hold");
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.autoFallbackSuppressed, true);
    assert.equal(errors[0]!.suppressionMarker, "[QUOTA_HALT]");
  }

  // 4. thinkingDowngrade retry takes precedence
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
      availableThinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
    });
    const contexts: TurnSettlementContext[] = [];
    const strategy = new ModelPriorityManager({
      resolveThinkingDowngradeOnError: (errorMessage, currentLevel) =>
        /thinking/i.test(errorMessage) && currentLevel === "xhigh" ? "high" : undefined,
      evaluateTurnSettlement: (context) => {
        contexts.push(context);
        return undefined;
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
    await manager.dispatch({ taskId: "T-DOWN", worker: "w1", goal: "thinking", acceptance: ["ok"] });
    emitAssistantTurn(mock, 300, "", {
      stopReason: "error",
      errorMessage: "HTTP 400 unsupported thinking level",
    });
    await waitForMicrotasks();
    assert.equal(contexts.length, 0, "thinking downgrade retry wins over settlement hold");
    assert.ok(mock.setThinkingLevelCalls.some((c) => c.level === "high"));
  }

  // 5. inPlaceRetry takes precedence
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const contexts: TurnSettlementContext[] = [];
    const strategy = new ModelPriorityManager({
      resolveInPlaceRetryOnError: (errorMessage) =>
        /econnreset/i.test(errorMessage) ? { delayMs: 0, maxRetries: 1, reason: "reset" } : undefined,
      evaluateTurnSettlement: (context) => {
        contexts.push(context);
        return undefined;
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
    await manager.dispatch({ taskId: "T-RETRY", worker: "w1", goal: "retry", acceptance: ["ok"] });
    emitAssistantTurn(mock, 400, "", {
      stopReason: "error",
      errorMessage: "econnreset by peer",
    });
    await waitForMicrotasks();
    assert.equal(contexts.length, 0, "in-place retry wins over settlement hold");
  }

  // 6. non-pi-rpc (agy-cli) is never evaluated
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const agyMock = createMockRpcClient();
    const contexts: TurnSettlementContext[] = [];
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        contexts.push(context);
        return undefined;
      },
    });
    const manager = createManager(store, agyMock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
      createAdapter: () => wrappedAdapter(agyMock, { backend: "agy-cli", liveSteer: false }),
    });
    await manager.bind({
      name: "agy1",
      cwd: "D:/tmp",
      profile: "worker",
      backend: "agy-cli",
      tools: ["read"],
    });
    await manager.dispatch({ taskId: "T-AGY", worker: "agy1", goal: "agy", acceptance: ["ok"] });
    emitAssistantTurn(agyMock, 500, "", { stopReason: "error", errorMessage: "agy failed" });
    await waitForMicrotasks();
    assert.equal(contexts.length, 0, "evaluateTurnSettlement is pi-rpc only");
  }
});

test("deliverWorkerInjection idle branch drains pending physical prune before prompting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-c2-prune-"));
  try {
    const sessionFile = join(dir, "worker.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile });
    mock.client.switchSession = async () => ({ cancelled: false });
    const order: string[] = [];
    const adapter = createPiRpcAdapter(mock.client);
    const origPrompt = adapter.prompt.bind(adapter);
    adapter.prompt = async (msg: string) => {
      order.push("prompt");
      return origPrompt(msg);
    };
    const manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: () => adapter,
      physicalPruneRunner: async () => {
        order.push("prune");
        return { ok: true, prunedEntries: 2 };
      },
    });
    await manager.bind({ name: "w-idle", cwd: dir, tools: ["read"], sessionFile });
    // Arm pendingPhysicalPrune via a self-context-fold entry.
    mock.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b1", ranges: [] } },
    } as unknown as JsonAgentSessionEvent);
    const delivered = await manager.injectToWorker("w-idle", "hello idle");
    assert.equal(delivered, true);
    assert.deepEqual(order, ["prune", "prompt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executePhysicalPrune failure re-arms pendingPhysicalPrune so the marker is not lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-c2-prune-fail-"));
  try {
    const sessionFile = join(dir, "worker.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile });
    let pruneCalls = 0;
    const manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: () => createPiRpcAdapter(mock.client),
      physicalPruneRunner: async () => {
        pruneCalls += 1;
        throw new Error("simulated prune crash");
      },
    });
    await manager.bind({ name: "w-fail", cwd: dir, tools: ["read"], sessionFile });
    mock.emit({
      type: "entry_appended",
      entry: { type: "custom", customType: "self-context-fold", data: { batchId: "b1", ranges: [] } },
    } as unknown as JsonAgentSessionEvent);
    const internal = manager as unknown as {
      awaitPendingPhysicalPrune: (worker: string) => Promise<void>;
    };
    await internal.awaitPendingPhysicalPrune("w-fail");
    assert.equal(pruneCalls, 1);
    await internal.awaitPendingPhysicalPrune("w-fail");
    assert.equal(pruneCalls, 2, "failed prune must keep pendingPhysicalPrune armed for retry");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DelegationStateStore bounds in-memory terminal tasks and syncDeliveredAsks is capacity-capped", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const makeTask = (id: string, status: TaskRecord["status"], timestamp: number): TaskRecord => ({
    taskId: id,
    worker: "w1",
    spec: { taskId: id, worker: "w1", goal: "g", acceptance: ["ok"] },
    status,
    dispatchedAt: timestamp,
    ...(status === "RUNNING" || status === "DISPATCHED" ? {} : { settledAt: timestamp }),
  });
  store.setTask(makeTask("ACTIVE-1", "RUNNING", 1));
  const total = MAX_IN_MEMORY_TERMINAL_TASKS + 5;
  for (let i = 1; i <= total; i += 1) {
    store.setTask(makeTask(`TERM-${String(i).padStart(3, "0")}`, "SETTLED", i * 10));
  }
  assert.equal(store.listTasks().length, 1 + MAX_IN_MEMORY_TERMINAL_TASKS);
  assert.ok(store.getTask("ACTIVE-1"), "non-terminal tasks are never evicted");
  assert.equal(store.getTask("TERM-001"), undefined, "oldest terminal task evicted");
  assert.ok(
    store.getTask(`TERM-${String(total).padStart(3, "0")}`),
    "newest terminal task kept",
  );

  // syncDeliveredAsks cap: emit more UI requests than the cap
  const { store: store2 } = createFakeStore();
  store2.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store2, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  for (let i = 0; i < MAX_SYNC_DELIVERED_ASKS + 12; i += 1) {
    mock.emit({
      type: "extension_ui_request",
      id: `req-${i}`,
      method: "confirm",
      title: `q${i}`,
    } as unknown as JsonAgentSessionEvent);
  }
  const delivered = (manager as unknown as { syncDeliveredAsks: Set<string> }).syncDeliveredAsks;
  assert.equal(delivered.size, MAX_SYNC_DELIVERED_ASKS);
  assert.equal(delivered.has("req-0"), false, "oldest delivered-ask key evicted");
  assert.equal(delivered.has(`req-${MAX_SYNC_DELIVERED_ASKS + 11}`), true);
});

test("notifiedErrorKeys clears only the acting worker's domain so sibling dedupe keys survive", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock1 = createMockRpcClient();
  const mock2 = createMockRpcClient();
  const errors: WorkerErrorNotice[] = [];
  const manager = createManager(store, mock1.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    onWorkerError: (n) => void errors.push(n),
    createAdapter: (_options, name) => wrappedAdapter(name === "w1" ? mock1 : mock2),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.bind({ name: "w2", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-E1", worker: "w1", goal: "err", acceptance: ["ok"] });
  const emitError = (mock: MockClient, timestamp: number): void => {
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        timestamp,
        stopReason: "error",
        errorMessage: "HTTP 502 upstream",
      },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  };
  emitError(mock1, 1100);
  await waitForMicrotasks();
  assert.equal(errors.length, 1);

  // A sibling worker's agent_start must not wipe w1's dedupe key.
  mock2.emit({ type: "agent_start" } as unknown as JsonAgentSessionEvent);
  await manager.dispatch({ taskId: "T-E1", worker: "w1", goal: "err", acceptance: ["ok"] });
  emitError(mock1, 1101);
  await waitForMicrotasks();
  assert.equal(errors.length, 1, "sibling agent_start must not clear w1's dedupe key");

  // w1's own agent_start clears only its own domain → the same error notifies again.
  mock1.emit({ type: "agent_start" } as unknown as JsonAgentSessionEvent);
  store.updateWorker("w1", { status: "idle", stateUpdatedAt: Date.now() });
  await manager.dispatch({ taskId: "T-E1", worker: "w1", goal: "err", acceptance: ["ok"] });
  emitError(mock1, 1102);
  await waitForMicrotasks();
  assert.equal(errors.length, 2, "own agent_start clears only its own domain");
});

test("detour model switch is serialized with pending model ops and cancels when an interrupt lands mid-wait", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    model: { provider: "synth", id: "alpha-pro" },
    availableModels: [...SYNTHETIC_MODEL_CATALOG],
  });
  const events: BridgeEvent[] = [];
  let holdOnce = true;
  const strategy = new ModelPriorityManager({
    evaluateTurnSettlement: (context) => {
      if (!holdOnce || !context.errorMessage?.includes("detour race")) return undefined;
      holdOnce = false;
      return {
        action: "hold_and_retry",
        retryMode: "switch_model",
        targetModel: "synth/beta-standard",
        delayMs: 0,
        promptOverride: "detour race prompt",
        probeBackAfterMs: 5_000,
        maxAttempts: 1,
      };
    },
  });
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    modelPriority: strategy,
    onBridgeEvent: (e) => void events.push(e),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
  mock.setModelCalls.length = 0;
  await manager.dispatch({ taskId: "T-RACE", worker: "w1", goal: "race", acceptance: ["ok"] });

  // Simulate an in-flight model op (e.g. cooldown fallback) holding the worker's model-op slot.
  let releaseSlow!: () => void;
  const slowOp = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const internal = manager as unknown as {
    pendingModelOpByWorker: Map<string, Promise<void>>;
    explicitAbortPending: Set<string>;
  };
  internal.pendingModelOpByWorker.set("w1", slowOp);

  const promptsBeforeHold = mock.promptCalls.length;
  emitAssistantTurn(mock, 12000, "", { stopReason: "error", errorMessage: "detour race error" });
  await waitForMicrotasks();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    mock.setModelCalls.some((c) => c.modelId === "beta-standard"),
    false,
    "detour switch must wait for the pending model op to finish",
  );
  assert.equal(events.some((e) => e.type === "model_detoured"), false);

  // An interrupt that lands while the detour switch is waiting must cancel it.
  internal.explicitAbortPending.add("w1");
  releaseSlow();
  await waitForMicrotasks();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    mock.setModelCalls.some((c) => c.modelId === "beta-standard"),
    false,
    "cancelled detour switch must not call setModel",
  );
  assert.equal(events.some((e) => e.type === "model_detoured"), false);
  assert.equal(store.getWorker("w1")?.model, "synth/alpha-pro");
  assert.equal(
    mock.promptCalls.length,
    promptsBeforeHold,
    "cancelled hold must not re-prompt the worker",
  );
});

test("detour probe-back waits for pending model ops, defers on interrupt, and probe_back_failed leaves no stale excludedModels", async () => {
  // Part 1: interrupt while probe-back is waiting on a pending model op → defer, then run at next settle
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const events: BridgeEvent[] = [];
    let holdOnce = true;
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        if (!holdOnce || !context.errorMessage?.includes("probe race")) return undefined;
        holdOnce = false;
        return {
          action: "hold_and_retry",
          retryMode: "switch_model",
          targetModel: "synth/beta-standard",
          delayMs: 0,
          promptOverride: "probe race prompt",
          probeBackAfterMs: 20,
          maxAttempts: 1,
        };
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
      onBridgeEvent: (e) => void events.push(e),
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
    mock.setModelCalls.length = 0;
    await manager.dispatch({ taskId: "T-PRACE", worker: "w1", goal: "probe race", acceptance: ["ok"] });
    emitAssistantTurn(mock, 13000, "", { stopReason: "error", errorMessage: "probe race error" });
    await waitUntil(() => store.getWorker("w1")?.model === "synth/beta-standard");

    const internal = manager as unknown as {
      pendingModelOpByWorker: Map<string, Promise<void>>;
      explicitAbortPending: Set<string>;
      detourStateByWorker: Map<string, { probeBackPending?: boolean }>;
    };
    let releaseSlow!: () => void;
    const slowOp = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    internal.pendingModelOpByWorker.set("w1", slowOp);
    internal.explicitAbortPending.add("w1");

    // Settle the detour turn so the probe-back timer fires against an idle worker, but the
    // pending model op + interrupt hold it back.
    emitAssistantTurn(mock, 13001, "detour done");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(mock.setModelCalls.some((c) => c.modelId === "alpha-pro"), false);
    releaseSlow();
    await waitForMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      store.getWorker("w1")?.model,
      "synth/beta-standard",
      "interrupted probe-back must defer instead of restoring the model",
    );
    assert.equal(events.some((e) => e.type === "probe_back_succeeded"), false);
    assert.equal(
      internal.detourStateByWorker.get("w1")?.probeBackPending,
      true,
      "interrupted probe-back must stay pending for the next settle",
    );

    // Clear the interrupt and settle again → the deferred probe-back now restores the model.
    internal.explicitAbortPending.delete("w1");
    emitAssistantTurn(mock, 13002, "second settle");
    await waitUntil(() => store.getWorker("w1")?.model === "synth/alpha-pro");
    assert.ok(events.some((e) => e.type === "probe_back_succeeded" && e.toModel === "synth/alpha-pro"));
  }

  // Part 2: probe_back_failed must not leave the detour model in excludedModels
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const events: BridgeEvent[] = [];
    let holdOnce = true;
    const strategy = new ModelPriorityManager({
      evaluateTurnSettlement: (context) => {
        if (!holdOnce || !context.errorMessage?.includes("probe fail")) return undefined;
        holdOnce = false;
        return {
          action: "hold_and_retry",
          retryMode: "switch_model",
          targetModel: "synth/beta-standard",
          delayMs: 0,
          promptOverride: "probe fail prompt",
          probeBackAfterMs: 20,
          maxAttempts: 1,
        };
      },
    });
    const manager = createManager(store, mock.client, {
      allowedWorkerTools: ALL_TOOLS,
      defaultTools: ["read"],
      modelPriority: strategy,
      onBridgeEvent: (e) => void events.push(e),
    });
    await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"], model: "synth/alpha-pro" });
    await manager.dispatch({ taskId: "T-PFAIL", worker: "w1", goal: "probe fail", acceptance: ["ok"] });
    emitAssistantTurn(mock, 14000, "", { stopReason: "error", errorMessage: "probe fail error" });
    await waitUntil(() => store.getWorker("w1")?.model === "synth/beta-standard");
    const origSetModel = mock.client.setModel!.bind(mock.client);
    mock.client.setModel = async (provider: string, modelId: string) => {
      if (modelId === "alpha-pro") throw new Error("probe back boom");
      return origSetModel(provider, modelId);
    };
    emitAssistantTurn(mock, 14001, "detour done");
    await waitUntil(() => events.some((e) => e.type === "probe_back_failed"));
    const detourStates = (
      manager as unknown as {
        detourStateByWorker: Map<string, { excludedModels: Set<string> }>;
      }
    ).detourStateByWorker;
    const state = detourStates.get("w1");
    assert.ok(state, "detour state must survive a failed probe-back");
    assert.equal(
      state!.excludedModels.has("synth/beta-standard"),
      false,
      "failed probe-back must not record the detour model as excluded",
    );
    assert.equal(state!.excludedModels.size, 0);
  }
});

test("accumulateTurnOutputTokens ignores errorMessage when estimating output tokens from text", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: TurnSettledNotice[] = [];
  const errors: WorkerErrorNotice[] = [];
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    onTurnSettled: (n) => void notices.push(n),
    onWorkerError: (n) => void errors.push(n),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", tools: ["read"] });
  await manager.dispatch({ taskId: "T-ERRTOK", worker: "w1", goal: "error only", acceptance: ["ok"] });
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      timestamp: 15000,
      stopReason: "error",
      errorMessage: "E".repeat(400),
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(errors.length, 1);
  const settled = notices.at(-1);
  assert.ok(settled, "error turns still deliver a settled notice");
  assert.equal(
    settled!.turnOutputTokens,
    undefined,
    "a zero-body error message must not be estimated as output tokens",
  );

  // A message that reports usage.output still counts even when it carries an errorMessage.
  await manager.dispatch({ taskId: "T-ERRTOK-2", worker: "w1", goal: "error with usage", acceptance: ["ok"] });
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      timestamp: 15001,
      stopReason: "error",
      errorMessage: "E".repeat(400),
      usage: { output: 7 },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(notices.at(-1)!.turnOutputTokens, 7);
  assert.equal(notices.at(-1)!.turnOutputTokensEstimated, false);
});

test("directSteer rejection wording drops the idle exclusion when allowIdleDirectSteer is enabled", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    topology: createCommit2Topology(),
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
  });
  await manager.bind({
    name: "sentinel-1",
    cwd: "D:/tmp",
    profile: "sentinel",
    tools: SENTINEL_TOOLS,
  });
  store.updateWorker("sentinel-1", { status: "waiting_ask_tool", stateUpdatedAt: Date.now() });
  await assert.rejects(
    () => manager.directSteer("sentinel-1", "nope"),
    (error: Error) => {
      assert.match(error.message, /pending_idle \/ idle/);
      assert.match(error.message, /error or waiting_ask_tool/);
      assert.doesNotMatch(error.message, /never for idle/);
      return true;
    },
  );
});

test("ensureResidentWorkers surfaces resident bind failures as live notices", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const topology = createCommit2Topology({ resident: true });
  const manager = createManager(store, mock.client, {
    topology,
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    createAdapter: () => {
      throw new Error("adapter boot exploded");
    },
  });
  const result = await manager.ensureResidentWorkers({ cwd: "D:/tmp" });
  assert.deepEqual(result.bound, []);
  assert.deepEqual(result.resumed, []);
  assert.deepEqual(result.skipped, ["sentinel-1"]);
  const lines = manager.getLiveSnapshot("sentinel-1", 10).lines.join("\n");
  assert.match(lines, /Resident worker bind failed: adapter boot exploded/);
});

test("custom advisoryHeader from profile policy drives composed advisory text and header recognition", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const sentinelMock = createMockRpcClient();
  const w1Mock = createMockRpcClient();
  const steerCalls: string[] = [];
  const topology = createCommit2Topology({ advisoryHeader: "[Custom Advisory]" });
  const manager = createManager(store, sentinelMock.client, {
    topology,
    allowedWorkerTools: ALL_TOOLS,
    defaultTools: ["read"],
    createAdapter: (_options, name) =>
      name === "sentinel-1"
        ? wrappedAdapter(sentinelMock)
        : wrappedAdapter(w1Mock, { steerCalls }),
  });
  await manager.bind({ name: "sentinel-1", cwd: "D:/tmp", profile: "sentinel", tools: SENTINEL_TOOLS });
  await manager.bind({ name: "w1", cwd: "D:/tmp", profile: "worker", tools: ["read"] });
  store.updateWorker("w1", { status: "running_tool", stateUpdatedAt: Date.now() });
  w1Mock.setState({ isStreaming: true });
  const res = await manager.advisorySteer("sentinel-1", "w1", "custom header note");
  assert.equal(res.delivered, true);
  assert.equal(steerCalls.at(-1), "[Custom Advisory] from=sentinel-1\ncustom header note");
  const block = buildInspectBlocks(
    [{ index: 0, role: "user", text: steerCalls.at(-1)!, source: "online" }],
    [],
    "[Custom Advisory]",
  )[0]!;
  assert.equal(block.kind, "advisory_steer");
  assert.equal(
    buildInspectBlocks(
      [{ index: 0, role: "user", text: steerCalls.at(-1)!, source: "online" }],
      [],
    )[0]!.kind,
    "task",
    "without the policy header the custom tag is not guessed as an advisory header",
  );
});

test("buildTurnSettledMessageDetails forwards turnOutputTokens telemetry", () => {
  const details = buildTurnSettledMessageDetails({
    worker: "w1",
    taskId: "T-1",
    text: "done",
    taskStatus: "SETTLED",
    telemetry: {
      tools: [],
      bash: [],
      durationMs: 1,
    },
    turnOutputTokens: 150,
    turnOutputTokensEstimated: false,
  } as unknown as TurnSettledNotice);
  assert.equal(details.turnOutputTokens, 150);
  assert.equal(details.turnOutputTokensEstimated, false);
  assert.equal(details.worker, "w1");
});
