import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_DISCARD_GC_GRACE_MS } from "../src/index.ts";
import { upsertDiscardLedgerEntry } from "../src/runtime-profile.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

test("getRecentlyDiscarded defaults to configured policy.discardGraceMs (aligned with runDelegationGc)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-grace-fallback-"));
  try {
    const { store } = createFakeStore();
    const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: root });
    manager.setMainSession("main", join(root, "main.jsonl"));
    manager.applyPolicy({
      ...createSyntheticModePolicy(),
      discardGraceMs: 2 * 60_000,
    });
    const now = Date.now();
    upsertDiscardLedgerEntry(root, "main", {
      name: "old",
      profile: "worker",
      backend: "pi-rpc",
      discardedAt: now - 3 * 60_000,
    });

    assert.equal(manager.getDiscardGraceMs(), 2 * 60_000);
    assert.deepEqual(
      manager.getRecentlyDiscarded({ now, caller: "proxy" }),
      [],
      "policy grace must replace the 30m default",
    );
    assert.equal(
      manager.getRecentlyDiscarded({ now, graceMs: DEFAULT_DISCARD_GC_GRACE_MS, caller: "proxy" }).length,
      1,
      "explicit graceMs must still override the policy default",
    );
    const statusLines = await manager.status(undefined, { caller: "proxy" });
    assert.equal(
      statusLines.some((line) => line.includes("recentlyDiscarded")),
      false,
      "status() must use the same policy grace window",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bind blocks extraWorkerEnv from overriding frozen snapshot env keys", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  let capturedEnv: Record<string, string> | undefined;
  const manager = createManager(store, mock.client, {
    createClient: (opts) => {
      capturedEnv = opts.env;
      return mock.client;
    },
  });
  manager.applyPolicy({
    ...createSyntheticModePolicy({
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
    }),
    extraWorkerEnv: () => ({
      PI_BRIDGE_POLICY_CONFIG: "/evil/policy.config.json",
      PI_DELEGATION_PROFILE_DIR: "/evil/profiles",
      PI_CUSTOM_OK: "kept",
    }),
  });
  await manager.bind({ name: "w1", cwd: "D:/tmp", profile: "worker", tools: ["read"] });
  assert.ok(capturedEnv, "worker spawn env must be captured");
  assert.equal(
    capturedEnv!.PI_BRIDGE_POLICY_CONFIG,
    undefined,
    "frozen policy config path must not be redirectable",
  );
  assert.notEqual(
    capturedEnv!.PI_DELEGATION_PROFILE_DIR,
    "/evil/profiles",
    "frozen profile dir must not be redirectable",
  );
  assert.equal(capturedEnv!.PI_CUSTOM_OK, "kept", "benign extra env must still pass through");
  assert.equal(capturedEnv!.PI_DELEGATION_ROLE, "worker");
});
