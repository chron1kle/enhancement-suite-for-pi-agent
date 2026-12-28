import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGY_CLI_PRIMITIVES, PI_RPC_PRIMITIVES } from "../src/backend-registry.ts";
import {
  deriveEffectiveCapabilityBook,
  filterToolsByPrimitives,
  formatCapabilitySummary,
  validateProfileAdmission,
} from "../src/capability-book.ts";
import { formatTopologySnapshot } from "../src/ipc-tools.ts";
import { buildTopologySnapshot } from "../src/topology.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
} from "./helpers.ts";

const synthTopology = createSyntheticTopology();

test("deriveEffectiveCapabilityBook derives accurate northbound capabilities for pi-rpc and agy-cli", () => {
  const piBook = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    primitives: PI_RPC_PRIMITIVES,
    profile: "orchestrator",
    profilePolicy: synthTopology.profiles.orchestrator,
    requestedTools: [
      "read",
      "bash",
      "ask_user",
      "bg_run",
      "worker_bind",
      "delegate_task",
    ],
  });
  assert.equal(piBook.steerMode, "live_and_idle");
  assert.equal(piBook.modelSwitchMode, "hot_in_session");
  assert.equal(piBook.verificationBasis, "objective_tool_telemetry");
  assert.equal(piBook.canSpawnSubworkers, true);
  assert.equal(piBook.unavailableParentActions.length, 0);
  assert.ok(formatCapabilitySummary(piBook).includes("steer=live_and_idle"));
  assert.ok(formatCapabilitySummary(piBook).includes("model=hot_in_session"));

  const agyBook = deriveEffectiveCapabilityBook({
    backend: "agy-cli",
    primitives: AGY_CLI_PRIMITIVES,
    profile: "worker",
    profilePolicy: synthTopology.profiles.worker,
    requestedTools: ["read", "bash", "ask_user", "bg_run", "worker_bind"],
  });
  assert.equal(agyBook.steerMode, "idle_only");
  assert.equal(agyBook.modelSwitchMode, "next_turn_in_session");
  assert.equal(agyBook.verificationBasis, "artifact_and_history");
  assert.equal(agyBook.canSpawnSubworkers, false);
  assert.deepEqual(agyBook.effectiveWorkerTools, ["read", "bash"]);
  const unavailable = new Set(agyBook.unavailableParentActions.map((a) => a.action));
  assert.ok(unavailable.has("task_steer_live"));
  assert.ok(unavailable.has("worker_answer"));
  assert.ok(unavailable.has("bg_jobs"));
  assert.ok(unavailable.has("spawn_subworkers"));
});

test("filterToolsByPrimitives strips unsupported bridge tools", () => {
  const filtered = filterToolsByPrimitives(
    ["read", "edit", "ask_user", "bg_run", "bg_status", "bg_stop", "worker_bind", "delegate_task"],
    AGY_CLI_PRIMITIVES,
  );
  assert.deepEqual(filtered, ["read", "edit"]);

  const piFiltered = filterToolsByPrimitives(
    ["read", "ask_user", "bg_run", "worker_bind"],
    PI_RPC_PRIMITIVES,
  );
  assert.deepEqual(piFiltered, ["read", "ask_user", "bg_run", "worker_bind"]);
});

test("profile admission rejects agy-cli for orchestrator and daemon, allows worker and read-only", async () => {
  const orchCheck = validateProfileAdmission(
    "orchestrator",
    AGY_CLI_PRIMITIVES,
    "agy-cli",
    synthTopology.profiles.orchestrator,
  );
  assert.equal(orchCheck.admitted, false);
  assert.match(orchCheck.reason ?? "", /mountControlPlaneIpc/i);

  const daemonCheck = validateProfileAdmission(
    "daemon",
    AGY_CLI_PRIMITIVES,
    "agy-cli",
    synthTopology.profiles.daemon,
  );
  assert.equal(daemonCheck.admitted, false);

  const workerCheck = validateProfileAdmission(
    "worker",
    AGY_CLI_PRIMITIVES,
    "agy-cli",
    synthTopology.profiles.worker,
  );
  assert.equal(workerCheck.admitted, true);

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);

  await assert.rejects(
    () =>
      manager.bind({
        name: "agy-orch",
        cwd: "D:/tmp",
        backend: "agy-cli",
        profile: "orchestrator",
      }),
    /Profile "orchestrator" cannot be admitted.*mountControlPlaneIpc/i,
  );

  await assert.rejects(
    () =>
      manager.bind({
        name: "agy-daemon",
        cwd: "D:/tmp",
        backend: "agy",
        profile: "daemon",
      }),
    /Profile "daemon" is currently suspended/i,
  );
});

test("profile and normalized backend are immutable across online and offline re-binds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cap-immut-"));
  try {
    const sessionFile = join(dir, "w-immut.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile });
    const manager = createManager(store, mock.client);

    const first = await manager.bind({
      name: "w-immut",
      cwd: "D:/tmp",
      backend: "pi",
      profile: "worker",
    });
    assert.equal(first.backend, "pi-rpc");
    assert.equal(first.profile, "worker");

    // Online re-bind with different profile must fail
    await assert.rejects(
      () =>
        manager.bind({
          name: "w-immut",
          cwd: "D:/tmp",
          backend: "pi-rpc",
          profile: "orchestrator",
        }),
      /immutable/i,
    );

    // Online re-bind with different backend must fail
    await assert.rejects(
      () =>
        manager.bind({
          name: "w-immut",
          cwd: "D:/tmp",
          backend: "agy-cli",
          profile: "worker",
        }),
      /immutable/i,
    );

    // Unbind with mode="suspend" leaves worker offline(suspended) in state store for later resume
    await manager.unbind("w-immut", { mode: "suspend" });
    assert.equal(store.getWorker("w-immut")?.status, "offline");
    assert.equal(store.getWorker("w-immut")?.lifecycle, "suspended");

    // Offline re-bind with different profile must still fail
    await assert.rejects(
      () =>
        manager.bind({
          name: "w-immut",
          cwd: "D:/tmp",
          backend: "pi-rpc",
          profile: "read-only",
        }),
      /immutable/i,
    );

    // Offline re-bind with different backend must still fail
    await assert.rejects(
      () =>
        manager.bind({
          name: "w-immut",
          cwd: "D:/tmp",
          backend: "agy",
          profile: "worker",
        }),
      /immutable/i,
    );

    // Offline re-bind with same normalized backend ("pi" -> "pi-rpc") and same profile succeeds
    const resumed = await manager.bind({
      name: "w-immut",
      cwd: "D:/tmp",
      backend: "pi",
      profile: "worker",
    });
    assert.equal(resumed.status, "idle");
    assert.equal(resumed.backend, "pi-rpc");
    assert.equal(resumed.profile, "worker");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Subtree Topology Status renders backend and capability summary", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);

  await manager.bind({
    name: "orch1",
    cwd: "D:/tmp",
    backend: "pi-rpc",
    profile: "orchestrator",
  });

  const snapshot = buildTopologySnapshot(store.listWorkers(), store.listTasks(), [], "proxy");
  const rendered = formatTopologySnapshot(snapshot);
  assert.ok(rendered.includes("backend=pi-rpc"));
  assert.ok(
    rendered.includes("cap=[steer=live_and_idle,model=hot_in_session,verify=objective_tool_telemetry"),
  );
});
