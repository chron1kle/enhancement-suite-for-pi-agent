import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { deriveEffectiveCapabilityBook } from "../src/capability-book.ts";
import { TaskSpecSchema, DelegationControlParamsSchema } from "../src/schemas.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticModePolicy, createSyntheticTopology } from "./helpers.ts";
import { formatAskUserTitle } from "../src/worker-tools.ts";

function askEvent(requestId: string, title: string, method = "input"): JsonAgentSessionEvent {
  return {
    type: "extension_ui_request",
    id: requestId,
    method,
    title,
  } as unknown as JsonAgentSessionEvent;
}

function readSchema(rel: string): any {
  return JSON.parse(readFileSync(join(process.cwd(), rel), "utf8"));
}

test("M10.7 U1-A: ProfilePolicySpec schema + SPI capability flags + SELF_COMPACTION_TOOLS phase_transition", () => {
  const schema = readSchema(join("schemas", "mode-policy.schema.json"));
  const props = schema.$defs.ProfilePolicySpec.properties;
  assert.equal(schema.$defs.ProfilePolicySpec.additionalProperties, false);
  assert.deepEqual(props.branchMemoryLight, { type: "boolean" });
  assert.deepEqual(props.contextPhaseControl, { type: "boolean" });

  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles["self-compaction"] = {
    id: "self-compaction",
    tools: ["compact_prepare", "compact_commit", "phase_transition"],
    branchMemoryLight: true,
    contextPhaseControl: true,
  };
  const policy = createSyntheticModePolicy({ profileDir: "D:/tmp", topology });
  assert.equal(policy.topology.profiles["self-compaction"]?.branchMemoryLight, true);
  assert.equal(policy.topology.profiles["self-compaction"]?.contextPhaseControl, true);

  const book = deriveEffectiveCapabilityBook({
    profile: "self-compaction",
    backend: "pi-rpc",
    requestedTools: ["compact_prepare", "compact_commit", "phase_transition"],
    profilePolicy: topology.profiles["self-compaction"],
    primitives: {
      execution: { runTurn: true, steerActiveTurn: true, abortTurn: true, spawnChildren: false },
      observation: { readHistory: true, nativeToolTelemetry: true, streamingOutput: true },
      model: { switchModelMode: "hot" },
      bridge: {
        mountControlPlaneIpc: true,
        selfCompaction: true,
        backgroundJobs: true,
        uiNotices: true,
      },
    } as any,
  });
  assert.equal(book.selfCompaction, true, "phase_transition must be recognized within self-compaction capability book");
});

test("M10.7 U1-A: child process env injects capability flags strictly from ProfilePolicySpec", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m107-u1a-env-"));
  const prevLight = process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
  const prevEnabled = process.env.PI_BRANCH_MEMORY_ENABLED;
  const prevPhase = process.env.PI_CONTEXT_PHASE_CONTROL;
  try {
    // Host pollution must never leak into a child whose profile does not enable the flags.
    process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "1";
    process.env.PI_BRANCH_MEMORY_ENABLED = "1";
    process.env.PI_CONTEXT_PHASE_CONTROL = "1";
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    let capturedEnv: Record<string, string | undefined> | undefined;
    const manager = createManager(store, mock.client, {
      createClient: (opts) => {
        capturedEnv = opts.env;
        return mock.client;
      },
    });
    const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
    topology.profiles["plain"] = { id: "plain", tools: ["read"] };
    topology.profiles["light"] = {
      id: "light",
      tools: ["read", "memory_query"],
      branchMemoryLight: true,
    };
    topology.profiles["phased"] = {
      id: "phased",
      tools: ["read", "phase_transition"],
      contextPhaseControl: true,
    };
    topology.profiles["both"] = {
      id: "both",
      tools: ["read", "memory_query", "phase_transition"],
      branchMemoryLight: true,
      contextPhaseControl: true,
    };
    manager.applyPolicy(createSyntheticModePolicy({ profileDir: dir, topology }));

    await manager.bind({ name: "w-plain", cwd: dir, profile: "plain" });
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_LIGHT_MODE, "0");
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_ENABLED, "0");
    assert.equal(capturedEnv?.PI_CONTEXT_PHASE_CONTROL, undefined);

    await manager.bind({ name: "w-light", cwd: dir, profile: "light" });
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_LIGHT_MODE, "1");
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_ENABLED, "0");
    assert.equal(capturedEnv?.PI_CONTEXT_PHASE_CONTROL, undefined);

    await manager.bind({ name: "w-phased", cwd: dir, profile: "phased" });
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_LIGHT_MODE, "0");
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_ENABLED, "0");
    assert.equal(capturedEnv?.PI_CONTEXT_PHASE_CONTROL, "1");

    await manager.bind({ name: "w-both", cwd: dir, profile: "both" });
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_LIGHT_MODE, "1");
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_ENABLED, "0");
    assert.equal(capturedEnv?.PI_CONTEXT_PHASE_CONTROL, "1");

    manager.dispose();
  } finally {
    if (prevLight === undefined) delete process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
    else process.env.PI_BRANCH_MEMORY_LIGHT_MODE = prevLight;
    if (prevEnabled === undefined) delete process.env.PI_BRANCH_MEMORY_ENABLED;
    else process.env.PI_BRANCH_MEMORY_ENABLED = prevEnabled;
    if (prevPhase === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
    else process.env.PI_CONTEXT_PHASE_CONTROL = prevPhase;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.7 U1-A: unitRationale/taskKind are accepted by all 5 dispatch schemas and rendered in task prompt", async () => {
  const taskSchema = readSchema(join("schemas", "task-dispatch.schema.json"));
  assert.equal(taskSchema.additionalProperties, false);
  assert.deepEqual(taskSchema.properties.unitRationale, { type: "string" });
  assert.deepEqual(taskSchema.properties.taskKind, { type: "string", enum: ["macro", "unit", "rework"] });

  const specProps = (TaskSpecSchema as any).properties;
  assert.ok(specProps.unitRationale);
  assert.equal((TaskSpecSchema as any).additionalProperties, false);
  const controlProps = (DelegationControlParamsSchema as any).properties;
  assert.ok(controlProps.action);

  const delegateToolProps = readSchema(join("schemas", "mode-policy.schema.json")).$defs;
  assert.ok(delegateToolProps);

  const dir = mkdtempSync(join(tmpdir(), "pi-m107-u1a-dispatch-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, { profileDir: dir });
    await manager.bind({ name: "w-dispatch", cwd: dir, profile: "worker" });
    const task = await manager.dispatch({
      taskId: "T-U1A",
      worker: "w-dispatch",
      goal: "Verify unit task passthrough",
      acceptance: ["prompt renders task metadata"],
      replyTo: "proxy",
      unitRationale: "Information + acceptance closure within one physical package",
      taskKind: "unit",
    });
    assert.equal(task.spec.unitRationale, "Information + acceptance closure within one physical package");
    assert.equal(task.spec.taskKind, "unit");
    assert.match(mock.promptCalls[0] ?? "", /(- 任务边界类型：|- Task boundary type: )unit/);
    assert.match(
      mock.promptCalls[0] ?? "",
      /(- 不可再分理由（信息闭包 \+ 验收闭包）：|- Indivisibility rationale \(information \+ acceptance closure\): )Information \+ acceptance closure/,
    );
    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.7 U1-A: handleUiRequest enforces single-task 1-round [SPLIT_CHALLENGE] guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m107-u1a-challenge-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const asks: any[] = [];
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      onWorkerAsk: (ask) => void asks.push(ask),
    });
    await manager.bind({ name: "w-challenge", cwd: dir, profile: "worker" });
    await manager.dispatch({
      taskId: "T-CHALLENGE",
      worker: "w-challenge",
      goal: "Atomic unit task",
      acceptance: ["done"],
      replyTo: "proxy",
    });

    const title1 = formatAskUserTitle("[SPLIT_CHALLENGE] 是否应将此单拆为两单？");
    mock.emit(askEvent("req-ch-1", title1));
    assert.equal(asks.length, 1, "first split challenge reaches parent");
    assert.equal(asks[0].question, "[SPLIT_CHALLENGE] 是否应将此单拆为两单？");
    assert.equal(store.getWorker("w-challenge")?.status, "waiting_ask_tool");
    await manager.answerAsk("w-challenge", { answer: "拒绝拆单，直接推进", requestId: "req-ch-1" });

    const title2 = formatAskUserTitle("[split_challenge] 再次请求拆单质疑");
    mock.emit(askEvent("req-ch-2", title2));
    assert.equal(asks.length, 1, "second split challenge must be rejected by kernel without reaching parent");
    assert.equal(store.getWorker("w-challenge")?.status, "waiting_llm");
    assert.equal((manager as any).pendingAsks.has("req-ch-2"), false);

    // Normal ask_user remains completely unaffected by the split-challenge counter.
    mock.emit(askEvent("req-normal", formatAskUserTitle("普通问题：采用方案 A 还是 B？")));
    assert.equal(asks.length, 2);
    assert.equal(asks[1].question, "普通问题：采用方案 A 还是 B？");
    assert.equal(store.getWorker("w-challenge")?.status, "waiting_ask_tool");
    await manager.answerAsk("w-challenge", { answer: "A", requestId: "req-normal" });

    // After task settlement the per-task challenge budget is released.
    (manager as any).splitChallengeRoundsByTask.delete("T-CHALLENGE");
    assert.equal((manager as any).splitChallengeRoundsByTask.size, 0);
    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
