import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  BRIDGE_SPI_SYMBOL,
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type BridgeEvent,
  type ModePolicy,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { BridgeSpiRegistry, disposeModePolicy } from "../src/spi.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticModePolicy } from "./helpers.ts";

const FIXTURE_PROFILE_DIR = mkdtempSync(join(tmpdir(), "pi-pulse-v3-lifecycle-"));

function lifecyclePolicy(overrides: Partial<ModePolicy> = {}): ModePolicy {
  return createSyntheticModePolicy({
    id: "lifecycle-policy",
    profileDir: FIXTURE_PROFILE_DIR,
    ...overrides,
  });
}

test("BridgeSpiRegistry disposes the replaced policy on registerPolicy and the latest on dispose", () => {
  const disposed: string[] = [];
  const mounted: string[] = [];
  const host = {
    mountPolicy(policy: ModePolicy) {
      mounted.push(policy.id ?? "unnamed");
    },
    dispose() {},
  };
  const registry = new BridgeSpiRegistry();
  registry.registerBridgeHost(host);

  const first = lifecyclePolicy({ id: "first", dispose: () => disposed.push("first") });
  const second = lifecyclePolicy({ id: "second", dispose: () => disposed.push("second") });
  registry.registerPolicy(first);
  registry.registerPolicy(second);

  assert.deepEqual(mounted, ["first", "second"]);
  assert.deepEqual(disposed, ["first"], "replaced policy is disposed immediately");

  registry.dispose();
  assert.deepEqual(disposed, ["first", "second"], "latest policy is disposed on registry teardown");
  assert.equal(registry.getActiveHost(), undefined);
  assert.equal(registry.getLatestPolicy(), undefined);

  // WeakSet makes teardown idempotent even when called through both paths.
  disposeModePolicy(second);
  registry.dispose();
  assert.deepEqual(disposed, ["first", "second"]);
});

test("BridgeHost mounted through the extension disposes its policy on registry teardown", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-pulse-v3-lifecycle-"));
  const g = globalThis as Record<symbol, unknown>;
  const prior = g[BRIDGE_SPI_SYMBOL];
  const priorRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  resetBridgeSpiRegistry();
  try {
    const sm = SessionManager.inMemory();
    const pi = {
      registerCommand() {},
      registerShortcut() {},
      registerTool() {},
      on() {
        return () => {};
      },
      appendEntry(customType: string, data?: unknown) {
        sm.appendCustomEntry(customType, data);
      },
      getActiveTools: () => [],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;
    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    delegationPolicyExtension(pi);
    const disposed: string[] = [];
    getBridgeSpiRegistry().registerPolicy(
      lifecyclePolicy({
        id: "host-policy",
        profileDir: dir,
        sessionsRoot: join(dir, "sessions"),
        dispose: () => disposed.push("host-policy"),
      }),
    );
    // The standalone bridge registers the host lazily; force mount through the host path.
    const host = getBridgeSpiRegistry().getActiveHost();
    assert.ok(host);
    const samePolicy = getBridgeSpiRegistry().getLatestPolicy();
    assert.ok(samePolicy);
    host.mountPolicy(samePolicy);
    assert.equal(disposed.length, 0, "remounting the same policy must not dispose it");
    const replacement = lifecyclePolicy({
      id: "replacement",
      profileDir: dir,
      sessionsRoot: join(dir, "sessions"),
      dispose: () => disposed.push("replacement"),
    });
    host.mountPolicy(replacement);
    assert.deepEqual(disposed, ["host-policy"], "host.mountPolicy disposes the previous policy");
    getBridgeSpiRegistry().registerPolicy(replacement);
    resetBridgeSpiRegistry();
    assert.deepEqual(disposed, ["host-policy", "replacement"]);
  } finally {
    if (priorRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = priorRole;
    resetBridgeSpiRegistry();
    if (prior !== undefined) g[BRIDGE_SPI_SYMBOL] = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkerManager.applyPolicy and dispose/shutdownSilently tear down mounted policies at most once", () => {
  const disposed: string[] = [];
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);
  const first = lifecyclePolicy({ id: "manager-first", dispose: () => disposed.push("first") });
  const second = lifecyclePolicy({ id: "manager-second", dispose: () => disposed.push("second") });

  manager.applyPolicy(first);
  manager.applyPolicy(second);
  assert.deepEqual(disposed, ["first"], "replacing the policy disposes the old one");

  manager.shutdownSilently();
  assert.deepEqual(disposed, ["first", "second"]);
  manager.dispose();
  assert.deepEqual(disposed, ["first", "second"], "teardown is idempotent");
});

test("unbind cascade emits worker_unbound events with lifecycle state and parent", async () => {
  const events: BridgeEvent[] = [];
  const { store } = createFakeStore();
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    onBridgeEvent: (event) => {
      events.push(event);
    },
  });
  const root = mkdtempSync(join(tmpdir(), "pi-pulse-v3-unbind-"));
  try {
    const adapter = () => createPiRpcAdapter(mock.client);
    await manager.bind({
      name: "parent",
      cwd: root,
      profile: "orchestrator",
      tools: ["read"],
      sessionFile: join(root, "parent.jsonl"),
      createAdapter: adapter,
    } as Parameters<typeof manager.bind>[0]);
    await manager.bind({
      name: "child",
      cwd: root,
      profile: "worker",
      parent: "parent",
      tools: ["read"],
      sessionFile: join(root, "child.jsonl"),
      createAdapter: adapter,
    } as Parameters<typeof manager.bind>[0]);

    events.length = 0;
    await manager.unbind("parent", { mode: "suspend" });
    const suspended = events.filter((event) => event.type === "worker_unbound");
    assert.equal(suspended.length, 2, "cascade emits one event per unbound worker");
    assert.deepEqual(
      suspended.map((event) => event.worker).sort(),
      ["child", "parent"],
    );
    for (const event of suspended) {
      assert.equal(event.lifecycle, "suspended");
      assert.equal(typeof event.at, "number");
      assert.equal(event.parent, event.worker === "child" ? "parent" : "proxy");
    }
    assert.equal(store.getWorker("child")?.lifecycle, "suspended");
  } finally {
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
