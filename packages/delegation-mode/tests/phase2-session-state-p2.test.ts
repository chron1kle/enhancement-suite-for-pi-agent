import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {buildDelegationModePolicy, type ModePolicy} from "../src/index.ts";
import {DaemonBridgeObserver, DaemonSettlementController, wireDaemonRuntime} from "../src/daemon-runtime.ts";
import {DaemonL0Control, DaemonMetaMemory, DaemonPathTraversalError, METRICS_TOOL_MAX_CHARS, daemonToolDefinitions, formatMetricsForTool, resolveDaemonPath, resolveDaemonStateDir, resolveMetaMemoryDir} from "../src/daemon-tools.ts";
import {atomicWriteFileSync} from "../src/atomic-fs.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

// M9.5 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs). Clear them before
// any test runs and restore the original values when the test process exits.
const __HOST_ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const __savedHostEnv = new Map<string, string | undefined>();
for (const __key of Object.keys(process.env)) {
  if (__key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (__HOST_ENV_PREFIXES.some((__prefix) => __key.startsWith(__prefix))) {
    __savedHostEnv.set(__key, process.env[__key]);
    delete process.env[__key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [__key, __value] of __savedHostEnv) {
    if (__value === undefined) delete process.env[__key];
    else process.env[__key] = __value;
  }
});

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const T = 1_700_900_000_000;

const ENV_KEYS = [
  "PI_DELEGATION_SESSION_STATE_DIR",
  "PI_DELEGATION_META_MEMORY_DIR",
  "PI_DELEGATION_PERSISTENT_ROOT",
] as const;

function withCleanEnv<T>(fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const restore = (): void => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  let result: T;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof (result as { then?: unknown }).then === "function") {
    return (result as unknown as Promise<unknown>).finally(restore) as unknown as T;
  }
  restore();
  return result;
}

function tempRoot(prefix = "phase2-state-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function daemonEvent(contextTokens: number, at: number) {
  return {
    type: "settled",
    backend: "pi-rpc",
    profile: "daemon",
    worker: "daemon",
    toolCallCount: 0,
    contextTokens,
    at,
  };
}

// ---------------------------------------------------------------------------
// 1. Phase 1 P2 fix: business worker context tokens never corrupt troughSinceAlert
// ---------------------------------------------------------------------------
test("P2-TROUGH: business worker low context tokens never disturb daemon pulse self-protection", () => {
  const root = tempRoot();
  try {
    const advisories: string[] = [];
    let clock = T;
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => clock,
      onAdvisory: (message) => advisories.push(message),
    });
    // v3: 180k sits below the 220k hard line; the obsolete 160k self-compaction warning is gone.
    observer.onBridgeEvent(daemonEvent(180_000, T));
    assert.equal(advisories.length, 0, "below 220k emits nothing in pulse v3");
    // Business worker at 1k tokens must never trigger daemon self-protection.
    clock = T + 1_000;
    observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "worker",
      worker: "leaf-a",
      toolCallCount: 2,
      contextTokens: 1_000,
      at: clock,
    });
    assert.equal(advisories.length, 0, "a business worker's low context must not emit daemon advisories");
    // Daemon crosses the 220k hard line -> exactly one in-place switch advisory.
    clock = T + 2_000;
    observer.onBridgeEvent(daemonEvent(225_000, clock));
    assert.equal(advisories.length, 1, "220k hard line switches daemon once");
    assert.match(advisories[0]!, /\[DAEMON_SELF_SWITCH\]/);
    assert.equal(
      observer.readMetrics().filter((e) => e.type === "daemon_self_switch").length,
      1,
    );
    // One switch per observer instance: later high-context daemon events stay quiet.
    clock = T + 3_000;
    observer.onBridgeEvent(daemonEvent(230_000, clock));
    assert.equal(advisories.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-TROUGH: business worker at 350k still patrols while daemon self-protection stays isolated", () => {
  const root = tempRoot();
  try {
    const advisories: string[] = [];
    let clock = T;
    const observer = new DaemonBridgeObserver({ selfProtectModel: "example-provider/fast-free", selfProtectThinking: "high",
      rootDir: root,
      now: () => clock,
      onAdvisory: (message) => advisories.push(message),
    });
    observer.onBridgeEvent(daemonEvent(180_000, clock));
    assert.equal(advisories.length, 0);
    // A business worker at 350k fires the leaf high-water patrol but must not emit daemon
    // self-protection advisories.
    const workerDecision = observer.onBridgeEvent({
      type: "settled",
      backend: "pi-rpc",
      profile: "worker",
      worker: "leaf-b",
      contextTokens: 350_000,
    });
    assert.equal(workerDecision.reason, "context_high_water");
    assert.equal(advisories.length, 0, "leaf 350k patrol must not emit daemon self-protection");
    clock = T + 1_000;
    observer.onBridgeEvent(daemonEvent(165_000, clock));
    assert.equal(advisories.length, 0);
    clock = T + 2_000;
    observer.onBridgeEvent(daemonEvent(225_000, clock));
    assert.equal(advisories.length, 1);
    assert.match(advisories[0]!, /\[DAEMON_SELF_SWITCH\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Expired activeBorrow scrubbing on controller load + atomic writes
// ---------------------------------------------------------------------------
test("STATE-BORROW: expired activeBorrow (probeBackAt <= now) is cleared and persisted atomically on load", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    const stateFile = join(root, "state", "runtime-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify(
        {
          activeBorrow: {
            fromModel: "example-provider/orch-tertiary",
            toModel: "example-provider/fast-free",
            reason: "soft_reject_empty_turn",
            startedAt: T - 400_000,
            probeBackAt: T - 1,
          },
          lastTemporaryModel: "example-provider/fast-free",
        },
        null,
        2,
      ),
      "utf8",
    );
    const controller = new DaemonSettlementController({ rootDir: root, now: () => T });
    assert.equal(controller.getState().activeBorrow, undefined, "expired borrow must be cleared");
    assert.equal(controller.getState().lastTemporaryModel, "example-provider/fast-free");
    const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    assert.equal(persisted.activeBorrow, undefined, "cleared borrow must be persisted atomically");
    assert.equal(persisted.lastTemporaryModel, "example-provider/fast-free");
    // No temp leftovers from the atomic write.
    const leftovers = (readFileSync(stateFile, "utf8").length > 0) && existsSync(`${stateFile}.tmp`);
    assert.equal(leftovers, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("STATE-BORROW: a still-valid activeBorrow survives controller reload", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    const stateFile = join(root, "state", "runtime-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify({
        activeBorrow: {
          fromModel: "m1",
          toModel: "m2",
          reason: "soft_reject_empty_turn",
          startedAt: T,
          probeBackAt: T + 100_000,
        },
      }),
      "utf8",
    );
    const controller = new DaemonSettlementController({ rootDir: root, now: () => T });
    assert.equal(controller.getState().activeBorrow?.toModel, "m2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("STATE-ATOMIC: atomicWriteFileSync overwrites cleanly and leaves no .tmp files", () => {
  const root = tempRoot();
  try {
    const file = join(root, "nested", "file.json");
    atomicWriteFileSync(file, "first");
    assert.equal(readFileSync(file, "utf8"), "first");
    atomicWriteFileSync(file, "second");
    assert.equal(readFileSync(file, "utf8"), "second");
    assert.deepEqual(readdirSync(join(root, "nested")), ["file.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. readMetrics tail / grep / 24k head+tail budget
// ---------------------------------------------------------------------------
test("STATE-METRICS: readMetrics supports backward-compatible number, tail, grep and limit", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      lines.push(
        JSON.stringify({
          at: T + i,
          type: i % 4 === 0 ? "l0_ERROR" : "l0_settlement",
          profile: i % 3 === 0 ? "daemon" : "worker",
          seq: i,
        }),
      );
    }
    writeFileSync(join(root, "state", "metrics.jsonl"), `${lines.join("\n")}\n`, "utf8");
    const l0 = new DaemonL0Control({ rootDir: root });

    // Backward-compatible numeric signature: newest N events.
    const newest = l0.readMetrics(3);
    assert.deepEqual(newest.map((e) => e.seq), [9, 10, 11]);
    // Options object with tail (default true).
    assert.deepEqual(l0.readMetrics({ limit: 4 }).map((e) => e.seq), [8, 9, 10, 11]);
    assert.deepEqual(l0.readMetrics({ limit: 4, tail: false }).map((e) => e.seq), [0, 1, 2, 3]);
    // Case-insensitive grep over the serialized JSON line.
    const errors = l0.readMetrics({ grep: "l0_error" });
    assert.deepEqual(errors.map((e) => e.seq), [0, 4, 8]);
    assert.deepEqual(l0.readMetrics({ grep: "L0_ERROR", limit: 2 }).map((e) => e.seq), [4, 8]);
    assert.deepEqual(l0.readMetrics({ grep: "daemon", limit: 2 }).map((e) => e.seq), [6, 9]);
    assert.deepEqual(l0.readMetrics({ limit: 0 }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("STATE-METRICS: formatMetricsForTool and daemon_l0_control.readMetrics enforce 24_000 char head+tail budget", async () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      lines.push(
        JSON.stringify({
          at: T + i,
          type: "bridge_tool_end",
          seq: i,
          payload: `seq-${i}-` + "x".repeat(400),
        }),
      );
    }
    writeFileSync(join(root, "state", "metrics.jsonl"), `${lines.join("\n")}\n`, "utf8");
    const l0 = new DaemonL0Control({ rootDir: root });

    const events = l0.readMetrics({ limit: 300 });
    assert.equal(events.length, 300);
    const formatted = formatMetricsForTool(events);
    assert.equal(METRICS_TOOL_MAX_CHARS, 24_000);
    assert.equal(formatted.length <= 24_000, true, `formatted length ${formatted.length} must fit 24k`);
    assert.match(formatted, /\[truncated \d+ chars\]/);
    assert.ok(formatted.startsWith(JSON.stringify(events[0])), "head preserved");
    assert.ok(formatted.endsWith(JSON.stringify(events[299])), "tail preserved");

    const definitions = daemonToolDefinitions({
      daemon_l0_control: l0,
      daemon_meta_memory: new DaemonMetaMemory({ rootDir: root }),
    }) as Array<{
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
    }>;
    const l0Def = definitions.find((d) => d.name === "daemon_l0_control");
    assert.ok(l0Def);
    const result = await l0Def!.execute("call-1", { action: "readMetrics", limit: 300 });
    const text = result.content[0]!.text;
    assert.equal(text.length <= 24_000, true, `tool text ${text.length} must be budgeted`);
    assert.match(text, /\[truncated \d+ chars\]/);
    assert.ok(text.startsWith(JSON.stringify(events[0])), "head preserved");
    assert.ok(text.endsWith(JSON.stringify(events[299])), "tail preserved");
    assert.equal(result.details.truncated, true);
    assert.equal(result.details.count, 300);

    // grep narrows the set and avoids truncation when small.
    const filtered = await l0Def!.execute("call-2", {
      action: "readMetrics",
      grep: "seq-42-",
      limit: 10,
    });
    const filteredText = filtered.content[0]!.text;
    assert.match(filteredText, /"seq":42/);
    assert.equal(filteredText.includes("[truncated "), false);
    assert.equal(filtered.details.truncated, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. resolveDaemonStateDir / resolveMetaMemoryDir precedence + sandbox
// ---------------------------------------------------------------------------
test("STATE-RESOLVE: stateDir/metaMemoryDir precedence honors options > env > persistentRoot > rootDir", () => {
  withCleanEnv(() => {
    const root = tempRoot();
    try {
      // Defaults: never os.tmpdir() based, rooted at rootDir.
      assert.equal(resolveDaemonStateDir({ rootDir: root }), join(root, "state"));
      assert.equal(resolveMetaMemoryDir({ rootDir: root }), join(root, "meta-memory"));

      // Persistent root fallback for meta memory only.
      const persistent = join(root, "persistent");
      process.env.PI_DELEGATION_PERSISTENT_ROOT = persistent;
      assert.equal(
        resolveMetaMemoryDir({ rootDir: root }),
        join(persistent, "daemon", "meta-memory"),
      );
      assert.equal(
        resolveDaemonStateDir({ rootDir: root }),
        join(root, "state"),
        "persistent root must not change stateDir default",
      );

      // Explicit env dirs win over persistent root / rootDir.
      const envMeta = join(root, "env-meta");
      const envState = join(root, "env-state");
      process.env.PI_DELEGATION_META_MEMORY_DIR = envMeta;
      process.env.PI_DELEGATION_SESSION_STATE_DIR = envState;
      assert.equal(resolveMetaMemoryDir({ rootDir: root }), envMeta);
      assert.equal(resolveDaemonStateDir({ rootDir: root }), envState);

      // Explicit options win over env.
      const optMeta = join(root, "opt-meta");
      const optState = join(root, "opt-state");
      assert.equal(resolveMetaMemoryDir({ rootDir: root, metaMemoryDir: optMeta }), optMeta);
      assert.equal(resolveDaemonStateDir({ rootDir: root, stateDir: optState }), optState);

      // Sandbox roots reject traversal segments / null bytes.
      assert.throws(
        () => resolveDaemonStateDir({ stateDir: join("..", "evil-state") }),
        DaemonPathTraversalError,
      );
      assert.throws(
        () => resolveMetaMemoryDir({ metaMemoryDir: "bad\0dir" }),
        DaemonPathTraversalError,
      );
      // Relative sandbox paths under the resolved dirs stay guarded.
      assert.throws(() => resolveDaemonPath("../escape.json", envState), DaemonPathTraversalError);
      assert.throws(() => resolveDaemonPath("C:\\abs\\escape.json", envMeta), DaemonPathTraversalError);
      assert.equal(resolveDaemonPath("metrics.jsonl", envState), join(envState, "metrics.jsonl"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("STATE-RESOLVE: DaemonL0Control/DaemonMetaMemory honor PI_DELEGATION_SESSION_STATE_DIR env", () => {
  withCleanEnv(() => {
    const root = tempRoot();
    try {
      const envState = join(root, "session-group", "daemon-state");
      process.env.PI_DELEGATION_SESSION_STATE_DIR = envState;
      const l0 = new DaemonL0Control({ rootDir: root, now: () => T });
      l0.setSoftRejectTokenThreshold(9, 60_000);
      assert.ok(existsSync(join(envState, "policy-overrides.json")));
      assert.equal(existsSync(join(root, "state", "policy-overrides.json")), false);

      const meta = new DaemonMetaMemory({ rootDir: root });
      const proposal = meta.draftProposal("p1", "content");
      assert.equal(proposal, join(envState, "proposals", "p1.md"));
      assert.deepEqual(meta.listProposals(), ["p1.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. onSessionChanged: session-scoped stateDir switching + fork clean reset
// ---------------------------------------------------------------------------
test("STATE-SESSION: onSessionChanged switches stateDir to <sessionGroupDir>/daemon-state and fork wipes inherited state", async () => {
  withCleanEnv(async () => {
    const root = tempRoot();
    try {
      const policy: ModePolicy = buildTestPolicy({ profileDir: POLICY_DIR });
      let clock = T;
      const handle = wireDaemonRuntime(policy, { rootDir: root, now: () => clock });
      assert.equal(handle.getStateDir(), join(root, "state"));

      const groupDir = join(root, "sessions", "root-1");
      await policy.onSessionChanged!({
        rootSessionId: "root-1",
        sessionGroupDir: groupDir,
        reason: "start",
        persistentRoot: root,
      });
      const sessionStateDir = join(groupDir, "daemon-state");
      assert.equal(handle.getStateDir(), sessionStateDir);

      // Runtime state now lands in the session-scoped dir, not the legacy rootDir/state.
      const controller = handle.getController();
      assert.ok(controller);
      controller!.settle({
        backend: "pi-rpc",
        profile: "daemon",
        httpStatus: 200,
        toolCallCount: 0,
        outputTokens: 0,
        now: clock,
      });
      assert.ok(existsSync(join(sessionStateDir, "runtime-state.json")));
      assert.ok(controller!.getState().activeBorrow, "settle created a borrow in the session state");
      assert.equal(existsSync(join(root, "state", "runtime-state.json")), false);

      // Observer telemetry also lands in the session-scoped dir.
      handle.getObserver()!.onBridgeEvent({
        type: "settled",
        backend: "pi-rpc",
        profile: "worker",
        worker: "w1",
        toolCallCount: 1,
      });
      assert.ok(existsSync(join(sessionStateDir, "metrics.jsonl")));
      assert.equal(existsSync(join(root, "state", "metrics.jsonl")), false);

      // Simulate a fork: the bridge copies the group dir (including daemon-state with inherited
      // borrow state + counters) and notifies reason="fork". The fork must start clean.
      assert.ok(existsSync(join(sessionStateDir, "runtime-state.json")));
      assert.ok(existsSync(join(sessionStateDir, "metrics.jsonl")));
      await policy.onSessionChanged!({
        rootSessionId: "root-2",
        sessionGroupDir: groupDir,
        reason: "fork",
        persistentRoot: root,
      });
      assert.equal(existsSync(join(sessionStateDir, "runtime-state.json")), false, "fork wipes inherited runtime state");
      assert.equal(existsSync(join(sessionStateDir, "metrics.jsonl")), false, "fork wipes inherited metrics/counters");
      const forked = handle.getController();
      assert.ok(forked);
      assert.equal(forked!.getState().activeBorrow, undefined, "fork has zero inherited borrow state");
      assert.deepEqual(handle.getObserver()!.readMetrics(), [], "fork observer counters are fresh");

      // No sessionGroupDir -> persistentRoot/daemon/state.
      await policy.onSessionChanged!({ reason: "switch", persistentRoot: root });
      assert.equal(handle.getStateDir(), join(root, "daemon", "state"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("STATE-ENV: policy.extraWorkerEnv injects persistent meta-memory dir + session-scoped state dir", () => {
  const policy = buildTestPolicy({ profileDir: POLICY_DIR });
  assert.equal(typeof policy.extraWorkerEnv, "function");
  const withGroup = policy.extraWorkerEnv!({
    workerName: "daemon",
    profile: "daemon",
    persistentRoot: "/persistent/root",
    sessionGroupDir: "/persistent/root/sessions/group-1",
  });
  assert.deepEqual(withGroup, {
    PI_DELEGATION_META_MEMORY_DIR: join("/persistent/root", "daemon", "meta-memory"),
    PI_DELEGATION_SESSION_STATE_DIR: join(
      "/persistent/root/sessions/group-1",
      "daemon-state",
    ),
    PI_SELF_COMPACTION_DISABLED: "1",
  });
  const withoutGroup = policy.extraWorkerEnv!({
    workerName: "worker",
    profile: "worker",
    persistentRoot: "/persistent/root",
  });
  assert.deepEqual(withoutGroup, {
    PI_DELEGATION_META_MEMORY_DIR: join("/persistent/root", "daemon", "meta-memory"),
    PI_DELEGATION_SESSION_STATE_DIR: join("/persistent/root", "daemon", "state"),
  });
});

// ---------------------------------------------------------------------------
// 6. Docs synced with Phase 2
// ---------------------------------------------------------------------------
test("STATE-DOCS: daemon.md/proxy.md/README document Phase 2 architecture, /axioms and gc force", () => {
  const read = (name: string) => readFileSync(join(POLICY_DIR, name), "utf8");
  const daemonMd = read("daemon.md");
  assert.match(daemonMd, /Stage 1/);
  assert.match(daemonMd, /希波克拉底|Hippocratic/);
  assert.match(daemonMd, /五步临床诊断循环|Five-Step Clinical/);
  assert.match(daemonMd, /recentlyDiscarded/);
  assert.match(daemonMd, /30\s*(m|分钟)/);
  assert.match(daemonMd, /observations\.jsonl/);
  assert.match(daemonMd, /cases\.json/);
  assert.match(daemonMd, /core-axioms\.json/);
  assert.match(daemonMd, /antiTrigger/);
  assert.match(daemonMd, /12_000/);
  assert.match(daemonMd, /getCase/);

  for (const name of ["proxy.md", "README.md"] as const) {
    const doc = read(name);
    assert.match(doc, /\/axioms/, `${name} must document /axioms`);
    assert.match(doc, /gc force/, `${name} must document /delegation gc force`);
    assert.match(doc, /core-axioms\.json/, `${name} must document Tier-1 core-axioms.json`);
    assert.match(doc, /antiTrigger/, `${name} must document antiTrigger`);
    assert.match(doc, /跨会话公理同步/, `${name} must document cross-window axiom sync`);
    assert.match(doc, /observations\.jsonl/, `${name} must document Tier-3 observations.jsonl`);
    assert.match(doc, /daemon-state/, `${name} must document session-scoped daemon-state`);
  }
});
