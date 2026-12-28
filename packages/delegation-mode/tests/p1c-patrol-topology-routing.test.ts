/**
 * P1-C regression (M10.2 parent-only upgrade): 350k high-water patrol real-topology routing & resident caller passthrough.
 *
 * Covers:
 * - Every non-root worker (including `pi-rpc` with `selfCompaction === true`) routes strictly to
 *   its parent orchestrator (never direct leaf pressure) with `worker_history(skeleton=true)` and
 *   non-mandatory `context_guidance` guidance.
 * - `pi-rpc` with `selfCompaction === false` and `agy-cli` (3A trust exemption) walk up to a
 *   non-agy-cli, non-root, non-offline parent orchestrator, else degrade to dynamic `rootActor`.
 * - Root-degraded / parent-routed messages explicitly name the over-limit workers and say
 *   "非接收者自身高水位", so receivers never self-compact by mistake.
 * - Multiple over-limit workers sharing one parent deduplicate into a single aggregated delivery.
 * - No host metadata degrades to dynamic `rootActor` (`"proxy"`), never directly to a leaf name.
 * - `host.deliverAdvisory` receives `options.caller` (`"daemon"` by default or
 *   `targetDaemonWorker`), while `options.onAdvisory` keeps its 2-arg callback signature.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, getOrCreateBridgeSpiRegistry, type PauseStateSnapshot} from "../src/index.ts";
import {DEFAULT_CONTEXT_HIGH_WATER, resolvePatrolHighWaterTargets, resolvePatrolRootActor, wireDaemonRuntime, type DaemonRuntimeHandle, type PatrolTopologyWorkerLike} from "../src/daemon-runtime.ts";
import {applyPauseStateSnapshot, resetPauseClockForTests, setPauseHostProvider} from "../src/pause-clock.ts";
import {DaemonPulseEngine} from "../src/daemon-pulse.ts";

const STAGING_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const savedHostEnv = new Map<string, string | undefined>();
for (const key of Object.keys(process.env)) {
  if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    savedHostEnv.set(key, process.env[key]);
    delete process.env[key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [key, value] of savedHostEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const tempDirs: string[] = [];
const savedGlobals = new Map<symbol, unknown>();
const liveHandles: DaemonRuntimeHandle[] = [];

afterEach(() => {
  while (liveHandles.length > 0) liveHandles.pop()?.dispose();
  resetPauseClockForTests();
  setPauseHostProvider(() => getOrCreateBridgeSpiRegistry().getActiveHost() as any);
  const g = globalThis as Record<symbol, unknown>;
  for (const [sym, value] of savedGlobals) {
    if (value === undefined) delete g[sym];
    else g[sym] = value;
  }
  savedGlobals.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
});

function pauseSnapshot(paused: boolean, overrides: Partial<PauseStateSnapshot> = {}): PauseStateSnapshot {
  return {
    paused,
    epoch: paused ? 1 : 2,
    pausedOffsetMs: 0,
    staggerMs: 0,
    inFlightCount: 0,
    frozenWaiterCount: 0,
    staggering: false,
    ...overrides,
  };
}

interface AdvisoryCall {
  target: string;
  message: string;
  options?: { urgent?: boolean; caller?: string };
}

function isolateRegistry(): void {
  const g = globalThis as Record<symbol, unknown>;
  savedGlobals.set(BRIDGE_SPI_SYMBOL, g[BRIDGE_SPI_SYMBOL]);
  delete g[BRIDGE_SPI_SYMBOL];
}

function withEnv<T>(fn: (ctx: { root: string; stateDir: string }) => T): T {
  const root = mkdtempSync(join(tmpdir(), "p1c-patrol-routing-"));
  tempDirs.push(root);
  const stateDir = join(root, "daemon-state");
  mkdirSync(stateDir, { recursive: true });
  process.env.PI_DELEGATION_META_MEMORY_DIR = join(root, "meta-memory");
  process.env.PI_DELEGATION_SESSION_STATE_DIR = stateDir;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(root, "sessions");
  process.env.PI_DELEGATION_PERSISTENT_ROOT = root;
  const cleanup = (): void => {
    const idx = tempDirs.indexOf(root);
    if (idx >= 0) tempDirs.splice(idx, 1);
    rmSync(root, { recursive: true, force: true });
  };
  const result = fn({ root, stateDir });
  if (result && typeof (result as unknown as Promise<unknown>).then === "function") {
    return Promise.resolve(result).finally(cleanup) as T;
  }
  cleanup();
  return result;
}

function readMetrics(stateDir: string): Array<Record<string, unknown>> {
  const file = join(stateDir, "metrics.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function worker(overrides: PatrolTopologyWorkerLike & { name: string }): PatrolTopologyWorkerLike {
  return { status: "idle", lifecycle: "active", backend: "pi-rpc", ...overrides };
}

interface Harness {
  advisories: AdvisoryCall[];
  stateDir: string;
  handle: DaemonRuntimeHandle;
  fire: (event: Record<string, unknown>) => void;
}

function startRuntime(
  ctx: { root: string; stateDir: string },
  topology: PatrolTopologyWorkerLike[],
  wireOptions: {
    targetDaemonWorker?: string;
    rootActor?: string;
    policyRootActor?: string;
    onAdvisory?: (message: string, target: string) => unknown;
  } = {},
): Harness {
  isolateRegistry();
  const advisories: AdvisoryCall[] = [];
  const registry = getOrCreateBridgeSpiRegistry();
  registry.registerBridgeHost({
    mountPolicy: () => {},
    dispose: () => {},
    listWorkers: () => topology,
    getWorkersHealthSnapshot: () => topology,
    deliverAdvisory: (target: string, message: string, options?: { urgent?: boolean; caller?: string }) => {
      advisories.push({ target, message, options });
      return true;
    },
  } as any);
  const policy = buildTestPolicy({ profileDir: STAGING_DIR });
  if (wireOptions.policyRootActor) {
    policy.topology = {
      ...(policy.topology ?? {}),
      profiles: policy.topology?.profiles ?? {},
      rootActor: wireOptions.policyRootActor,
    };
  }
  const handle = wireDaemonRuntime(policy, {
    rootDir: ctx.root,
    stateDir: ctx.stateDir,
    persistentRoot: ctx.root,
    now: () => 1_700_000_000_000,
    ...wireOptions,
  } as any);
  liveHandles.push(handle);
  registry.registerPolicy(policy);
  return {
    advisories,
    stateDir: ctx.stateDir,
    handle,
    fire: (event) => {
      policy.onBridgeEvent?.(event as never);
    },
  };
}

describe("P1-C high-water patrol topology routing", () => {
  it("P1-C-1: pi-rpc self-compacting leaf routes strictly to its parent orchestrator (never direct leaf steer)", () => {
    withEnv((ctx) => {
      const topology = [
        worker({
          name: "m97-bridge-policy-dev",
          backend: "pi-rpc",
          parent: "orch-main",
          capabilityBook: { selfCompaction: true },
          contextTokens: 380_000,
        }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const h = startRuntime(ctx, topology);
      h.fire({
        type: "tool_result",
        worker: "m97-bridge-policy-dev",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1, "one parent-only advisory for the over-limit leaf");
      const call = h.advisories[0]!;
      assert.equal(call.target, "orch-main");
      assert.notEqual(call.target, "m97-bridge-policy-dev");
      assert.match(call.message, /下属越限节点 `m97-bridge-policy-dev` 上下文已达 380000 tokens/);
      assert.match(call.message, /非接收者自身高水位/);
      assert.match(call.message, /worker_history\(skeleton=true\)/);
      assert.match(call.message, /context_guidance/);
      assert.equal(call.options?.caller, "daemon");
      assert.equal(readMetrics(h.stateDir).some((e) => e.type === "advisory_steer" && e.target === "orch-main"), true);
      assert.equal(DEFAULT_CONTEXT_HIGH_WATER, 350_000);
    });
  });

  it("P1-C-2: pi-rpc with selfCompaction === false walks up to non-root parent orchestrator", () => {
    withEnv((ctx) => {
      const topology = [
        worker({
          name: "m97-noncompact",
          backend: "pi-rpc",
          parent: "orch-main",
          capabilityBook: { selfCompaction: false },
          contextTokens: 390_000,
        }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const h = startRuntime(ctx, topology);
      h.fire({
        type: "tool_result",
        worker: "m97-noncompact",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 390_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      const call = h.advisories[0]!;
      assert.equal(call.target, "orch-main");
      assert.match(call.message, /下属越限节点 `m97-noncompact` 上下文已达 390000 tokens/);
      assert.match(call.message, /非接收者自身高水位/);
      assert.match(call.message, /worker_history\(skeleton=true\)/);
      assert.match(call.message, /context_guidance/);
      assert.doesNotMatch(call.message, /\[worker=m97-noncompact\]/);
      assert.equal(call.options?.caller, "daemon");
    });
  });

  it("P1-C-3: agy-cli is never directly steered and walks past agy-cli ancestors to orchestrator", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "agy-leaf", backend: "agy-cli", parent: "agy-mid", contextTokens: 400_000 }),
        worker({ name: "agy-mid", backend: "agy-cli", parent: "orch-main" }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const h = startRuntime(ctx, topology);
      // Observer skips agy-cli backend events, so project the worker's high-water snapshot via
      // a non-agy-cli channel while live topology identifies it as agy-cli.
      h.fire({
        type: "tool_result",
        worker: "agy-leaf",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 400_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      const call = h.advisories[0]!;
      assert.equal(call.target, "orch-main");
      assert.notEqual(call.target, "agy-leaf");
      assert.match(call.message, /下属越限节点 `agy-leaf` 上下文已达 400000 tokens/);
      assert.match(call.message, /非接收者自身高水位/);
      assert.equal(call.options?.caller, "daemon");
    });
  });

  it("P1-C-4: no non-root parent degrades to root and explicitly names the over-limit worker", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "agy-orphan", backend: "agy-cli", parent: "proxy", contextTokens: 410_000 }),
      ];
      const h = startRuntime(ctx, topology);
      h.fire({
        type: "tool_result",
        worker: "agy-orphan",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 410_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      const call = h.advisories[0]!;
      assert.equal(call.target, "proxy");
      assert.match(call.message, /下属越限节点 `agy-orphan` 上下文已达 410000 tokens/);
      assert.match(call.message, /非接收者自身高水位/);
      assert.match(call.message, /worker_history\(skeleton=true\)/);
      assert.match(call.message, /context_guidance/);
      assert.doesNotMatch(call.message, /\[worker=agy-orphan\]/);
    });
  });

  it("P1-C-5: multiple over-limit workers sharing one parent deduplicate into one aggregated delivery", () => {
    const topology = [
      worker({ name: "leaf-a", backend: "pi-rpc", parent: "orch-main", capabilityBook: { selfCompaction: false }, contextTokens: 380_000 }),
      worker({ name: "leaf-b", backend: "pi-rpc", parent: "orch-main", selfCompaction: false, contextTokens: 395_000 }),
      worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
    ];
    const routes = resolvePatrolHighWaterTargets(
      { contextTokens: 380_000, overLimitWorkers: ["leaf-a", "leaf-b"], peakByWorker: { "leaf-a": 380_000, "leaf-b": 395_000 } },
      { listWorkers: () => topology, getWorkersHealthSnapshot: () => topology },
    );
    assert.equal(routes.length, 1, "shared parent must receive exactly one deduplicated advisory");
    const route = routes[0]!;
    assert.equal(route.target, "orch-main");
    assert.deepEqual(route.overLimitWorkers, ["leaf-a", "leaf-b"]);
    assert.equal(route.routedToParent, true);
    assert.equal(route.contextTokens, 395_000);
    assert.match(route.message, /下属越限节点 `leaf-a, leaf-b` 上下文已达 395000 tokens/);
    assert.match(route.message, /leaf-a=380000, leaf-b=395000/);
    assert.match(route.message, /非接收者自身高水位/);
  });

  it("P1-C-6: host.deliverAdvisory receives dynamic resident caller (default and custom)", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "m97-leaf", backend: "pi-rpc", parent: "orch-main", contextTokens: 380_000 }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const h = startRuntime(ctx, topology, { targetDaemonWorker: "daemon-p1c" });
      h.fire({
        type: "tool_result",
        worker: "m97-leaf",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      assert.equal(h.advisories[0]!.options?.caller, "daemon-p1c");
      assert.equal(h.advisories[0]!.target, "orch-main");
    });
  });

  it("P1-C-7: onAdvisory custom callback stays 2-arg compatible and takes precedence over host", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "m97-leaf", backend: "pi-rpc", parent: "orch-main", contextTokens: 380_000 }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const explicit: Array<{ message: string; target: string }> = [];
      const h = startRuntime(ctx, topology, {
        onAdvisory: (message, target) => {
          explicit.push({ message, target });
          return true;
        },
      });
      h.fire({
        type: "tool_result",
        worker: "m97-leaf",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 0, "host must not be called when onAdvisory is injected");
      assert.equal(explicit.length, 1);
      assert.equal(explicit[0]!.target, "orch-main");
      assert.match(explicit[0]!.message, /下属越限节点 `m97-leaf`/);
      assert.match(explicit[0]!.message, /context_guidance/);
    });
  });

  it("P1-C-8: no host metadata degrades to dynamic rootActor instead of steering leaf directly", () => {
    withEnv((ctx) => {
      const h = startRuntime(ctx, []);
      h.fire({
        type: "tool_result",
        worker: "m97-bridge-policy-dev",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      assert.equal(h.advisories[0]!.target, "proxy");
      assert.match(h.advisories[0]!.message, /下属越限节点 `m97-bridge-policy-dev`/);
      assert.equal(h.advisories[0]!.options?.caller, "daemon");
    });
  });

  it("P1-C-9: parent-chain cycle protection and offline ancestor skip degrade safely", () => {
    const topology = [
      worker({ name: "agy-a", backend: "agy-cli", parent: "agy-b" }),
      worker({ name: "agy-b", backend: "agy-cli", parent: "agy-a" }),
      worker({ name: "leaf-offline-parent", backend: "pi-rpc", selfCompaction: false, parent: "dead-orch" }),
      worker({ name: "dead-orch", backend: "pi-rpc", parent: "proxy", status: "offline" }),
      worker({ name: "mixed-a", backend: "pi-rpc", selfCompaction: false, parent: "orch-main" }),
      worker({ name: "mixed-b", backend: "pi-rpc", selfCompaction: false, parent: "orch-main" }),
      worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
    ];
    const host = { listWorkers: () => topology, getWorkersHealthSnapshot: () => topology };
    const routes = resolvePatrolHighWaterTargets(
      {
        contextTokens: 360_000,
        overLimitWorkers: ["agy-a", "leaf-offline-parent", "mixed-a", "mixed-b"],
        peakByWorker: { "agy-a": 360_000, "leaf-offline-parent": 370_000, "mixed-a": 380_000, "mixed-b": 390_000 },
      },
      host,
    );
    assert.deepEqual(
      routes.map((r) => r.target),
      ["proxy", "orch-main"],
      "cyclical agy-cli chain and offline parent fall back to root; shared orchestrator deduplicates",
    );
    assert.equal(routes[0]!.degradedToRoot, true);
    assert.deepEqual(routes[0]!.overLimitWorkers, ["agy-a", "leaf-offline-parent"]);
    assert.deepEqual(routes[1]!.overLimitWorkers, ["mixed-a", "mixed-b"]);
  });

  it("P1-C-10: empty overLimitWorkers sends no compact_prepare to daemon/proxy (metrics + wakeup only)", () => {
    withEnv((ctx) => {
      const routes = resolvePatrolHighWaterTargets(
        { contextTokens: 350_000, overLimitWorkers: [] },
        undefined,
      );
      assert.deepEqual(routes, [], "pure router must not fabricate a self-compaction target for daemon");
      const h = startRuntime(ctx, []);
      // White-box invoke the wired onPatrol callback with the defensive empty-overLimitWorkers
      // shape (normal onBridgeEvent always records the peak worker, so this is a guard test).
      const observer = h.handle.getObserver() as unknown as { onPatrol?: (stats: unknown) => void };
      observer.onPatrol?.({
        events: 1,
        toolCalls: 1,
        errors: 0,
        contextTokens: 350_000,
        reason: "context_high_water",
        workers: [],
        toolDeltas: {},
        peakByWorker: {},
        overLimitWorkers: [],
        digest: "",
        summary: "",
      });
      assert.equal(h.advisories.length, 0, "no compact_prepare advisory to daemon or proxy");
      const metrics = readMetrics(h.stateDir);
      assert.equal(metrics.some((e) => e.type === "advisory_steer"), false);
      assert.equal(
        metrics.some((e) => e.type === "advisory_steer_skipped" && e.reason === "no_over_limit_workers"),
        true,
        "skip is recorded in metrics",
      );
      const inbox = (h.handle.getPulseEngine() as unknown as { inbox?: Array<{ id?: string }> })?.inbox ?? [];
      assert.ok(
        inbox.some((e) => e.id?.startsWith("patrol:leaf_context_high_water:")),
        "patrol wakeup still enqueued",
      );
    });
  });

  it("P1-C-11: missing parent in topology snapshot terminates ascent and degrades to dynamic rootActor", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "agy-orphan", backend: "agy-cli", parent: "gc-orch", contextTokens: 380_000 }),
      ];
      const h = startRuntime(ctx, topology, { rootActor: "frontstage-root" });
      h.fire({
        type: "tool_result",
        worker: "agy-orphan",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      assert.equal(h.advisories[0]!.target, "frontstage-root", "GC'd parent must never receive a steer");
      assert.match(h.advisories[0]!.message, /下属越限节点 `agy-orphan`/);
      assert.match(h.advisories[0]!.message, /非接收者自身高水位/);
    });
  });

  it("P1-C-12: rootActor is read dynamically from policy.topology when options omit it", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "agy-orphan", backend: "agy-cli", parent: "proxy", contextTokens: 380_000 }),
      ];
      const h = startRuntime(ctx, topology, { policyRootActor: "policy-root" });
      h.fire({
        type: "tool_result",
        worker: "agy-orphan",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      assert.equal(h.advisories[0]!.target, "policy-root", "rootActor comes from policy.topology");
      assert.equal(resolvePatrolRootActor({ topology: { rootActor: "policy-root" } }), "policy-root");
      assert.equal(resolvePatrolRootActor(), "proxy");
    });
  });

  it("P1-C-13: root self + routed child share one target without claiming non-self high water; orchestrator routes to parent", () => {
    const topology = [
      worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy", contextTokens: 360_000 }),
      worker({ name: "agy-leaf", backend: "agy-cli", parent: "orch-main", contextTokens: 390_000 }),
    ];
    const routes = resolvePatrolHighWaterTargets(
      {
        contextTokens: 360_000,
        overLimitWorkers: ["orch-main", "agy-leaf"],
        peakByWorker: { "orch-main": 360_000, "agy-leaf": 390_000 },
      },
      { listWorkers: () => topology, getWorkersHealthSnapshot: () => topology },
    );
    assert.equal(routes.length, 2, "orch-main routes to proxy while agy-leaf routes to orch-main");
    const toProxy = routes.find((r) => r.target === "proxy")!;
    const toOrch = routes.find((r) => r.target === "orch-main")!;
    assert.deepEqual(toProxy.childWorkers, ["orch-main"]);
    assert.equal(toProxy.degradedToRoot, true);
    assert.deepEqual(toOrch.childWorkers, ["agy-leaf"]);
    assert.equal(toOrch.routedToParent, true);

    const mixedRoot = resolvePatrolHighWaterTargets(
      {
        contextTokens: 360_000,
        overLimitWorkers: ["proxy", "agy-leaf"],
        peakByWorker: { proxy: 360_000, "agy-leaf": 390_000 },
      },
      { listWorkers: () => [{ name: "agy-leaf", backend: "agy-cli", parent: "proxy", status: "idle", lifecycle: "active" }], getWorkersHealthSnapshot: () => [] },
    );
    assert.equal(mixedRoot.length, 1);
    assert.equal(mixedRoot[0]!.target, "proxy");
    assert.equal(mixedRoot[0]!.selfOverLimit, true);
    assert.deepEqual(mixedRoot[0]!.childWorkers, ["agy-leaf"]);
    assert.match(mixedRoot[0]!.message, /你自身及下属节点 `agy-leaf` 上下文已达高水位/);
    assert.match(mixedRoot[0]!.message, /context_guidance/);
    assert.doesNotMatch(mixedRoot[0]!.message, /非接收者自身高水位/);
  });

  it("P1-C-14: discarded/suspended/retired lifecycle is treated as offline and not steered", () => {
    for (const lifecycle of ["discarded", "suspended", "retired"]) {
      const topology = [
        worker({ name: `leaf-${lifecycle}`, backend: "pi-rpc", selfCompaction: false, parent: "orch-main", lifecycle }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const routes = resolvePatrolHighWaterTargets(
        { contextTokens: 380_000, overLimitWorkers: [`leaf-${lifecycle}`] },
        { listWorkers: () => topology, getWorkersHealthSnapshot: () => topology },
      );
      assert.equal(routes[0]!.target, "orch-main", `${lifecycle} leaf must route up`);
    }
    const retiredParent = [
      worker({ name: "leaf-x", backend: "pi-rpc", selfCompaction: false, parent: "dead-orch" }),
      worker({ name: "dead-orch", backend: "pi-rpc", parent: "proxy", lifecycle: "retired" }),
    ];
    const degraded = resolvePatrolHighWaterTargets(
      { contextTokens: 380_000, overLimitWorkers: ["leaf-x"] },
      { listWorkers: () => retiredParent, getWorkersHealthSnapshot: () => retiredParent },
    );
    assert.equal(degraded[0]!.target, "proxy", "retired parent must be skipped");
  });

  it("P1-C-15: isStwPaused() suppresses the new onPatrol topology routing loop", () => {
    withEnv((ctx) => {
      const topology = [
        worker({ name: "m97-leaf", backend: "pi-rpc", parent: "orch-main", contextTokens: 380_000 }),
        worker({ name: "orch-main", backend: "pi-rpc", profile: "orchestrator", parent: "proxy" }),
      ];
      const h = startRuntime(ctx, topology);
      applyPauseStateSnapshot(pauseSnapshot(true, { pausedOffsetMs: 0 }), 1_700_000_000_000);
      h.fire({
        type: "tool_result",
        worker: "m97-leaf",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 0, "zero topology-routed advisories while STW paused");
      assert.equal(readMetrics(h.stateDir).some((e) => e.type === "advisory_steer"), false);
      applyPauseStateSnapshot(pauseSnapshot(false, { pausedOffsetMs: 1_000 }), 1_700_000_001_000);
      h.fire({
        type: "tool_result",
        worker: "m97-leaf",
        profile: "worker",
        backend: "pi-rpc",
        contextTokens: 380_000,
        toolCallCount: 1,
      });
      assert.equal(h.advisories.length, 1);
      assert.equal(h.advisories[0]!.target, "orch-main", "routing resumes after unfreeze to parent");
    });
  });

  it("P1-C-16: daemon-pulse metric watch advisory_steer passes caller = daemon worker identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "p1c-metric-caller-"));
    tempDirs.push(root);
    const stateDir = join(root, "daemon-state");
    mkdirSync(stateDir, { recursive: true });
    const calls: AdvisoryCall[] = [];
    const engine = new DaemonPulseEngine({
      stateDir,
      now: () => 1_700_000_000_000,
      daemonWorker: "daemon-p1c",
      host: () => ({
        getWorkersHealthSnapshot: () => [
          {
            name: "w1",
            status: "running_tool",
            selfCompaction: true,
            activeToolCount: 1,
            errorStreak: 0,
            retryStreak: 0,
            oldestActiveTool: { toolCallId: "tc", toolName: "bash", startedAt: 1_699_999_880_000, dwellMs: 120_000 },
          },
        ],
        deliverAdvisory: (target: string, message: string, options?: { urgent?: boolean; caller?: string }) => {
          calls.push({ target, message, options });
          return { ok: true };
        },
      }),
      scheduleTimer: () => 0,
      cancelTimer: () => {},
    });
    try {
      engine.onPolicyAction({
        worker: "daemon-p1c",
        profile: "daemon",
        action: "daemon_triggers",
        payload: {
          action: "add_metric_watch",
          id: "mw-p1c-caller",
          metric: "tool_dwell_sec",
          op: ">",
          threshold: 60,
          targetWorker: "w1",
          wakeDaemon: "never",
          cooldownSec: 10,
          autoActions: [{ type: "advisory_steer", urgent: true, message: "dwell on {worker}" }],
        },
      });
      await engine.sampleMetricWatches();
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.target, "w1");
      assert.equal(calls[0]!.options?.urgent, true);
      assert.equal(calls[0]!.options?.caller, "daemon-p1c");
    } finally {
      engine.dispose();
    }
  });
});
