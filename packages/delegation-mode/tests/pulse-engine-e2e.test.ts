/**
 * Cross-repo real-integration E2E suite for Daemon Pulse Engine v3.
 *
 * Loads the two base main repos directly through `pathToFileURL(...)`:
 *   - bridge main repo:  <sibling-intersession-bridge>
 *   - self-compaction:   <sibling-self-compaction>
 * (override with PI_BRIDGE_TEST_ROOT / PI_SELF_COMPACT_TEST_ROOT), and drives the staging
 * policy package (index.ts / daemon-runtime.ts / daemon-pulse.ts / daemon-tools.ts) through
 * real WorkerManager + DelegationIpcServer + SPI registry wiring.
 *
 * Covers the 10 end-to-end scenarios:
 *   1. PI_SELF_COMPACTION_DISABLED env bypass (real self-compaction worktree)
 *   2. Real IpcServer POST /ipc/policy-action auth (daemon 200 vs worker 403)
 *   3. Timer coalescing (350ms inbox) + autoPauseWhenTreeIdle via real host.listWorkers()
 *   4. Busy-daemon queueing (no interruption) + merged watch hits + turn_settled boundary flush
 *   5. Real WorkerManager.unbind(discard) → worker_unbound auto-unregister + ledger
 *   6. Cross-chunk assistant / >12KB tool_result / stderr for pi-rpc + agy-cli (3A, anti-self, short-circuit)
 *   7. ReDoS regex static rejection + 4KB frame text truncation
 *   8. Multi-turn 2A projection + pin/ledger + real context hook + rotation shards & GC
 *   9. dispose() zero leak + /reload remaining-time rearm + fork wipe
 *  10. Legacy host graceful degradation (404 policy-action, missing rotateWorkerSession/listWorkers)
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

import delegationModePolicyExtension, {BRIDGE_SPI_SYMBOL, buildDaemonWorkerEnv, buildDelegationModePolicy, getOrCreateBridgeSpiRegistry, type BridgeHost, type ModePolicy} from "../src/index.ts";
import {wireDaemonRuntime, type DaemonRuntimeHandle} from "../src/daemon-runtime.ts";
import {DAEMON_PULSE_AGY_CLI_HINT, DAEMON_PULSE_ROTATE_OPTIONS, buildDaemonPulseSnapshot, projectDaemonPulseContext, readPulseMemoryFile, readTriggersFile, triggersFilePath, writeTriggersFile} from "../src/daemon-pulse.ts";
import {daemonToolDefinitions, registerDaemonTools, resetDaemonTools} from "../src/daemon-tools.ts";

type AnyRecord = Record<string, any>;

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const STAGING_DIR = dirname(TESTS_DIR);
const BRIDGE_WORKTREE = (
  process.env.PI_BRIDGE_ROOT ||
  process.env.PI_BRIDGE_TEST_ROOT?.trim() ||
  SIBLING_BRIDGE_ROOT
).replace(/\\/g, "/");
const SELF_COMPACT_WORKTREE = (
  process.env.PI_SELF_COMPACT_TEST_ROOT?.trim() ||
  SIBLING_SELF_COMPACTION_ROOT
).replace(/\\/g, "/");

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

// ---------------------------------------------------------------------------
// Worktree dynamic loaders
// ---------------------------------------------------------------------------

async function importWorktreeModule(root: string, rel: string): Promise<AnyRecord> {
  return (await import(pathToFileURL(join(root, rel)).href)) as AnyRecord;
}

interface BridgeWorktree {
  WorkerManager: any;
  DelegationIpcServer: any;
  defaultAgyProcessRunner: any;
  sessionGroupDir: (root: string, parentSessionId: string) => string;
  gcOrphanSessionFiles: any;
  runDelegationGc: any;
  DelegationStateStore: any;
}

let bridgeModulesPromise: Promise<BridgeWorktree> | undefined;

function loadBridgeWorktree(): Promise<BridgeWorktree> {
  if (!bridgeModulesPromise) {
    bridgeModulesPromise = (async () => {
      const [workerManager, ipcServer, agyAdapter, sessionStorage, bridgeIndex, state] = await Promise.all([
        importWorktreeModule(BRIDGE_WORKTREE, "src/worker-manager.ts"),
        importWorktreeModule(BRIDGE_WORKTREE, "src/ipc-server.ts"),
        importWorktreeModule(BRIDGE_WORKTREE, "src/agy-adapter.ts"),
        importWorktreeModule(BRIDGE_WORKTREE, "src/session-storage.ts"),
        importWorktreeModule(BRIDGE_WORKTREE, "src/index.ts"),
        importWorktreeModule(BRIDGE_WORKTREE, "src/state.ts"),
      ]);
      return {
        WorkerManager: workerManager.WorkerManager,
        DelegationIpcServer: ipcServer.DelegationIpcServer,
        defaultAgyProcessRunner: agyAdapter.defaultAgyProcessRunner,
        sessionGroupDir: sessionStorage.sessionGroupDir,
        gcOrphanSessionFiles: sessionStorage.gcOrphanSessionFiles,
        runDelegationGc: bridgeIndex.runDelegationGc,
        DelegationStateStore: state.DelegationStateStore,
      };
    })();
  }
  return bridgeModulesPromise;
}

let selfCompactPromise: Promise<AnyRecord> | undefined;

function loadSelfCompactionWorktree(): Promise<AnyRecord> {
  if (!selfCompactPromise) {
    selfCompactPromise = importWorktreeModule(SELF_COMPACT_WORKTREE, "src/index.ts");
  }
  return selfCompactPromise;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

async function withEnv<T>(
  patch: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const keys = Object.keys(patch);
  const previous = new Map<string, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
    const value = patch[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(stepMs);
  }
  return predicate();
}

function readMetricsLines(stateDir: string): AnyRecord[] {
  const file = join(stateDir, "metrics.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as AnyRecord;
      } catch {
        return undefined;
      }
    })
    .filter((entry): entry is AnyRecord => Boolean(entry));
}

/**
 * Rewrite persisted timers so their next run happens `offsetMs` from now.
 * `updatedAt: 1` guarantees the on-disk signature (`mtimeMs:size`) changes even when two
 * writes land in the same millisecond, so `maybeSyncFromDisk(true)` always reloads.
 */
function rearmTimersSoon(stateDir: string, offsets: Record<string, number>): void {
  const file = readTriggersFile(stateDir);
  const now = Date.now();
  for (const timer of file.timers) {
    const offset = offsets[timer.id];
    if (typeof offset === "number") timer.nextRunAt = now + offset;
  }
  writeTriggersFile(stateDir, {
    version: 1,
    updatedAt: 1,
    timers: file.timers,
    watches: file.watches,
  });
}

function resetSpiRegistry(): void {
  const globalStore = globalThis as unknown as Record<symbol, AnyRecord | undefined>;
  const existing = globalStore[BRIDGE_SPI_SYMBOL];
  if (existing && typeof existing.dispose === "function") {
    try {
      existing.dispose();
    } catch {
      // best-effort cleanup
    }
  }
  delete globalStore[BRIDGE_SPI_SYMBOL];
}

function findTool(defs: AnyRecord[], name: string): AnyRecord {
  const def = defs.find((entry) => entry.name === name);
  assert.ok(def, `tool ${name} must be defined`);
  return def;
}

// ---------------------------------------------------------------------------
// Mock pi-rpc client + harness
// ---------------------------------------------------------------------------

function createMockRpc() {
  const listeners = new Set<(event: unknown) => void>();
  let state: AnyRecord = {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    messageCount: 0,
    model: { provider: "example-provider", id: "example-model" },
    thinkingLevel: "medium",
  };
  let stderrText = "";
  let lastAssistantText: string | null = null;
  let messages: unknown[] = [];
  const switchCalls: string[] = [];
  const client: AnyRecord = {
    start: async () => {},
    stop: async () => {},
    onEvent: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    prompt: async () => "started",
    steer: async () => "queued",
    followUp: async () => "queued",
    abort: async () => {},
    getState: async () => ({ ...state }),
    getLastAssistantText: async () => lastAssistantText,
    getMessages: async () => messages,
    getEntries: async () => ({ entries: [], leafId: null }),
    getStderr: () => stderrText,
    respondToUi: async () => {},
    getAvailableModels: async () => [
      {
        provider: "example-provider",
        id: "example-model",
        name: "Example Model",
        reasoning: true,
        contextWindow: 200000,
      },
    ],
    getAvailableThinkingLevels: async () => ["off", "low", "medium", "high"],
    setModel: async (provider: string, modelId: string) => {
      state = { ...state, model: { provider, id: modelId } };
      return { provider, id: modelId };
    },
    setThinkingLevel: async (level: string) => {
      state = { ...state, thinkingLevel: level };
    },
    promptAndWait: async () => [],
    switchSession: async (sessionPath: string) => {
      switchCalls.push(sessionPath);
      state = { ...state, sessionFile: sessionPath };
      return { cancelled: false };
    },
  };
  return {
    client,
    emit: (event: unknown) => {
      for (const listener of [...listeners]) listener(event);
    },
    setState: (patch: AnyRecord) => {
      state = { ...state, ...patch };
    },
    setStderr: (text: string) => {
      stderrText = text;
    },
    setMessages: (next: unknown[]) => {
      messages = next;
    },
    switchCalls,
  };
}

interface HarnessOptions {
  bindDaemon?: boolean;
  bindOrch?: boolean;
  bindWorkers?: string[];
  bindAgy?: string[];
  withHost?: boolean;
  hostOverrides?: AnyRecord;
  ipc?: boolean;
  agyRunner?: (req: AnyRecord) => Promise<AnyRecord>;
}

interface Harness {
  root: string;
  sessionsRoot: string;
  mainSessionId: string;
  mainSessionFile: string;
  groupDir: string;
  stateDir: string;
  store: AnyRecord;
  manager: AnyRecord;
  policy: ModePolicy;
  runtime: DaemonRuntimeHandle;
  ipcServer?: AnyRecord;
  ipcUrl: string;
  advisories: Array<{ message: string; target?: string }>;
  frames: AnyRecord[];
  mocks: Map<string, ReturnType<typeof createMockRpc>>;
  workerEnvs: Map<string, Record<string, string>>;
  handleEvent: (worker: string, event: AnyRecord) => void;
  cleanup: () => Promise<void>;
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const bridge = await loadBridgeWorktree();
  resetSpiRegistry();

  const root = mkdtempSync(join(tmpdir(), "pulse-e2e-"));
  const sessionsRoot = join(root, "sessions");
  mkdirSync(sessionsRoot, { recursive: true });
  const mainSessionId = "main";
  const mainSessionFile = join(root, "main.jsonl");
  const groupDir = bridge.sessionGroupDir(sessionsRoot, mainSessionId);
  const stateDir = join(groupDir, "daemon-state");
  mkdirSync(stateDir, { recursive: true });

  const advisories: Array<{ message: string; target?: string }> = [];
  const policy = buildTestPolicy({ profileDir: STAGING_DIR, sessionsRoot });
  const runtime = wireDaemonRuntime(policy, {
    stateDir,
    targetDaemonWorker: "daemon",
    onAdvisory: (message: string, target?: string) => {
      advisories.push({ message, target });
    },
  });

  const frames: AnyRecord[] = [];
  const originalOnFrame = policy.onWorkerOutputFrame;
  if (typeof originalOnFrame === "function") {
    policy.onWorkerOutputFrame = (frame) => {
      frames.push(frame as unknown as AnyRecord);
      return originalOnFrame(frame);
    };
  }

  const store = new bridge.DelegationStateStore({ appendEntry: () => {} });
  store.setMode({ enabled: true, epoch: 1 });
  store.setRootActor("proxy");

  const mocks = new Map<string, ReturnType<typeof createMockRpc>>();
  const workerEnvs = new Map<string, Record<string, string>>();
  const agyRunner =
    options.agyRunner ?? (async () => ({ exitCode: 0, stdout: "", stderr: "" }));

  const managerOptions: AnyRecord = {
    profileDir: STAGING_DIR,
    cliPath: "cli.js",
    defaultTools: [],
    allowedWorkerTools: [],
    topology: policy.topology,
    allowRootLeafWorkers: false,
    sessionsRoot,
    agyRunner,
    createClient: (rpcOptions: AnyRecord) => {
      const args = Array.isArray(rpcOptions?.args) ? rpcOptions.args : [];
      const nameIdx = args.indexOf("--name");
      const name = nameIdx >= 0 ? String(args[nameIdx + 1]) : `worker-${mocks.size}`;
      const mock = createMockRpc();
      mocks.set(name, mock);
      workerEnvs.set(name, { ...(rpcOptions?.env ?? {}) });
      return mock.client;
    },
  };

  const manager = new bridge.WorkerManager(store, managerOptions);
  manager.setMainSession(mainSessionId, mainSessionFile);

  let ipcServer: AnyRecord | undefined;
  let ipcUrl = "";
  if (options.ipc !== false) {
    ipcServer = new bridge.DelegationIpcServer(
      (token: string) => manager.resolveIpcCaller(token),
      (caller: string, action: string, args: AnyRecord, signal?: AbortSignal) =>
        manager.dispatchIpc(caller, action, args, signal),
    );
    ipcUrl = await ipcServer!.start();
    managerOptions.ipcUrl = ipcUrl;
  }

  manager.applyPolicy(policy);

  if (options.withHost !== false) {
    const registry = getOrCreateBridgeSpiRegistry();
    const host: AnyRecord = {
      mountPolicy: (p: ModePolicy) => {
        manager.applyPolicy(p);
      },
      dispose: () => {},
      emitUiNotice: () => ({ delivered: true }),
      deliverAdvisory: (target: string, message: string) => {
        advisories.push({ message, target });
        return { ok: true };
      },
      rotateWorkerSession: (target: string, opts?: AnyRecord) =>
        manager.rotateWorkerSession(target, opts),
      listWorkers: () => manager.listWorkers(),
      ...(options.hostOverrides ?? {}),
    };
    registry.registerBridgeHost(host as unknown as BridgeHost);
  }

  if (options.bindDaemon !== false) {
    await manager.bind({ name: "daemon", cwd: root, profile: "daemon" });
  }
  if (options.bindOrch !== false) {
    await manager.bind({ name: "orch-main", cwd: root, profile: "orchestrator" });
  }
  for (const name of options.bindWorkers ?? []) {
    await manager.bind({ name, cwd: root, profile: "worker", caller: "orch-main" });
  }
  for (const name of options.bindAgy ?? []) {
    await manager.bind({
      name,
      cwd: root,
      profile: "read-only",
      backend: "agy-cli",
      caller: "orch-main",
    });
  }

  const handleEvent = (worker: string, event: AnyRecord): void => {
    (manager as AnyRecord).handleEvent(worker, event);
  };

  const cleanup = async () => {
    try {
      runtime.dispose();
    } catch {
      // ignore
    }
    try {
      manager.dispose();
    } catch {
      // ignore
    }
    try {
      if (ipcServer) await ipcServer.stop();
    } catch {
      // ignore
    }
    try {
      store.dispose?.();
    } catch {
      // ignore
    }
    resetSpiRegistry();
    resetDaemonTools();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  return {
    root,
    sessionsRoot,
    mainSessionId,
    mainSessionFile,
    groupDir,
    stateDir,
    store,
    manager,
    policy,
    runtime,
    ipcServer,
    ipcUrl,
    advisories,
    frames,
    mocks,
    workerEnvs,
    handleEvent,
    cleanup,
  };
}

function emitTurnSettled(harness: Harness, extra: AnyRecord = {}): void {
  (harness.policy as AnyRecord).onBridgeEvent?.({
    type: "turn_settled",
    worker: "daemon",
    profile: "daemon",
    at: Date.now(),
    toolCallCount: 0,
    recentToolSummary: "",
    ...extra,
  });
}

function daemonPulseCall(harness: Harness, action: string, payload: AnyRecord): AnyRecord {
  const engine = harness.runtime.getPulseEngine();
  assert.ok(engine, "pulse engine must be mounted");
  return (engine as AnyRecord).onPolicyAction({
    worker: "daemon",
    profile: "daemon",
    action,
    payload,
  }) as AnyRecord;
}

// ---------------------------------------------------------------------------
// Scenario 1: PI_SELF_COMPACTION_DISABLED env bypass (real self-compaction worktree)
// ---------------------------------------------------------------------------

test("E2E-1: daemon env injects PI_SELF_COMPACTION_DISABLED=1 and bypasses real self-compaction worktree", async () => {
  const config = JSON.parse(
    readFileSync(join(STAGING_DIR, "policy.config.json"), "utf8"),
  ) as AnyRecord;
  const daemonProfile = config.topology.profiles.daemon;
  assert.deepEqual(daemonProfile.tools, [
    "task_status",
    "worker_history",
    "worker_model",
    "advisory_steer",
    "daemon_l0_control",
    "daemon_meta_memory",
    "daemon_triggers",
    "daemon_memory_pin",
  ]);
  assert.equal(daemonProfile.allowPolicyAction, true);
  assert.ok(
    Array.isArray(daemonProfile.allowedIpcActions) &&
      daemonProfile.allowedIpcActions.includes("policy_action"),
  );

  const daemonEnv = buildDaemonWorkerEnv(STAGING_DIR, {
    workerName: "daemon",
    profile: "daemon",
    persistentRoot: "/tmp/pulse-root",
    sessionGroupDir: "/tmp/pulse-root/group",
  });
  assert.equal(daemonEnv.PI_SELF_COMPACTION_DISABLED, "1");
  assert.equal(daemonEnv.PI_DELEGATION_SESSION_STATE_DIR, join("/tmp/pulse-root/group", "daemon-state"));
  const workerEnv = buildDaemonWorkerEnv(STAGING_DIR, {
    workerName: "w-1",
    profile: "worker",
    persistentRoot: "/tmp/pulse-root",
  });
  assert.equal(workerEnv.PI_SELF_COMPACTION_DISABLED, undefined);
  assert.equal(workerEnv.PI_DELEGATION_SESSION_STATE_DIR, join("/tmp/pulse-root", "daemon", "state"));

  // Real WorkerManager.bind captures the env passed to the subprocess client.
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const boundDaemonEnv = h.workerEnvs.get("daemon");
    const boundWorkerEnv = h.workerEnvs.get("w-1");
    assert.ok(boundDaemonEnv && boundWorkerEnv, "bind must capture worker env");
    assert.equal(boundDaemonEnv.PI_SELF_COMPACTION_DISABLED, "1");
    assert.equal(boundDaemonEnv.PI_DELEGATION_SESSION_STATE_DIR, join(h.groupDir, "daemon-state"));
    assert.ok(boundDaemonEnv.PI_DELEGATION_IPC_URL, "daemon gets an IPC url");
    assert.equal(boundWorkerEnv.PI_SELF_COMPACTION_DISABLED, undefined);
  } finally {
    await h.cleanup();
  }

  // Real self-compaction worktree default export: disabled → zero registrations.
  const selfCompact = await loadSelfCompactionWorktree();
  const makeRecorder = () => {
    const calls = { tools: [] as string[], commands: [] as string[], events: [] as string[] };
    const pi = {
      registerTool: (def: AnyRecord) => {
        calls.tools.push(String(def?.name ?? def));
      },
      registerCommand: (name: string) => {
        calls.commands.push(String(name));
      },
      on: (event: string) => {
        calls.events.push(String(event));
      },
      appendEntry: () => {},
    };
    return { calls, pi };
  };

  const disabled = makeRecorder();
  await withEnv({ PI_SELF_COMPACTION_DISABLED: "1" }, () => {
    selfCompact.default(disabled.pi);
  });
  assert.deepEqual(disabled.calls.tools, []);
  assert.deepEqual(disabled.calls.commands, []);
  // M9.4 three-tier [[retain]] registers exactly one context hook even when
  // self-compaction is disabled (0 tools, 0 commands, 0 lifecycle hooks).
  assert.deepEqual(disabled.calls.events, ["context"]);

  const enabled = makeRecorder();
  // M10.7.1 managed leaf sessions inject PI_CONTEXT_PHASE_CONTROL=1; this legacy
  // assertion verifies the default-off self-compaction surface. Isolate per test.
  const savedPhaseControl = process.env.PI_CONTEXT_PHASE_CONTROL;
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
  try {
    await withEnv({ PI_SELF_COMPACTION_DISABLED: undefined }, () => {
      selfCompact.default(enabled.pi);
    });
  } finally {
    if (savedPhaseControl === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
    else process.env.PI_CONTEXT_PHASE_CONTROL = savedPhaseControl;
  }
  assert.deepEqual([...enabled.calls.tools].sort(), ["compact_commit", "compact_prepare"]);
  assert.ok(enabled.calls.commands.includes("self-compact"));
  assert.ok(enabled.calls.events.includes("context"));
  assert.ok(enabled.calls.events.includes("tool_call"));
});

// ---------------------------------------------------------------------------
// Scenario 2: real IpcServer + POST /ipc/policy-action auth & execution
// ---------------------------------------------------------------------------

test("E2E-2: real DelegationIpcServer + POST /ipc/policy-action auth (daemon 200 vs worker 403)", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");
    const daemonToken = h.manager.issueIpcToken("daemon");
    assert.ok(daemonToken);

    const post = async (token: string | undefined, body: AnyRecord) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token !== undefined) headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${h.ipcUrl}/ipc/policy-action`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as AnyRecord };
    };

    const addTimer = await post(daemonToken, {
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "one_shot", delaySec: 30, prompt: "check w-1 status", id: "t-http" },
    });
    assert.equal(addTimer.status, 200);
    assert.equal(addTimer.json.ok, true);
    assert.equal(addTimer.json.result.ok, true);
    assert.equal(addTimer.json.result.degraded, false);
    assert.equal(addTimer.json.result.timer.id, "t-http");

    const addWatch = await post(daemonToken, {
      action: "daemon_triggers",
      payload: { action: "add_watch", keywords: ["NEEDLE"], targetWorker: "w-1", id: "w-http" },
    });
    assert.equal(addWatch.status, 200);
    assert.equal(addWatch.json.result.ok, true);

    const addPin = await post(daemonToken, {
      action: "daemon_memory_pin",
      payload: { action: "pin", content: "keep an eye on w-1", label: "focus", id: "p-http" },
    });
    assert.equal(addPin.status, 200);
    assert.equal(addPin.json.result.ok, true);

    const listed = await post(daemonToken, {
      action: "daemon_triggers",
      payload: { action: "list" },
    });
    assert.equal(listed.status, 200);
    assert.ok(listed.json.result.timers.some((t: AnyRecord) => t.id === "t-http"));
    assert.ok(listed.json.result.watches.some((w: AnyRecord) => w.id === "w-http"));

    const pins = await post(daemonToken, {
      action: "daemon_memory_pin",
      payload: { action: "list_pins" },
    });
    assert.equal(pins.status, 200);
    assert.ok(pins.json.result.pins.some((p: AnyRecord) => p.id === "p-http"));

    // Host engine memory is updated immediately.
    const snapshot = engine.getStatusSnapshot();
    assert.ok(snapshot.timers.some((t) => t.id === "t-http"));
    assert.ok(snapshot.watches.some((w) => w.id === "w-http"));
    assert.ok(snapshot.pins.some((p) => p.id === "p-http"));

    const persisted = readTriggersFile(h.stateDir);
    assert.ok(persisted.timers.some((t) => t.id === "t-http"));
    assert.ok(persisted.watches.some((w) => w.id === "w-http"));
    assert.ok(readPulseMemoryFile(h.stateDir).pins.some((p) => p.id === "p-http"));

    // Plain worker (allowPolicyAction not granted) → 403.
    const workerToken = h.manager.issueIpcToken("w-1");
    const denied = await post(workerToken, {
      action: "daemon_triggers",
      payload: { action: "list" },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.ok, false);
    assert.match(String(denied.json.error), /allowPolicyAction/);

    // Missing bearer token → 401.
    const unauth = await post(undefined, {
      action: "daemon_triggers",
      payload: { action: "list" },
    });
    assert.equal(unauth.status, 401);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 3: coalescing timer wakeup + autoPauseWhenTreeIdle
// ---------------------------------------------------------------------------

test("E2E-3: timers coalesce through the 350ms inbox and autoPauseWhenTreeIdle uses real host.listWorkers()", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");

    assert.equal(
      daemonPulseCall(h, "daemon_triggers", { action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "timer A", id: "t-a" }).ok,
      true,
    );
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", { action: "add_timer", kind: "one_shot", delaySec: 5, prompt: "timer B", id: "t-b" }).ok,
      true,
    );

    rearmTimersSoon(h.stateDir, { "t-a": 120, "t-b": 140 });
    engine.getStatusSnapshot();

    const delivered = await waitFor(() => h.advisories.length === 1, 3000);
    assert.ok(delivered, "two near-simultaneous timers must produce one coalesced wakeup");
    await wait(500);
    assert.equal(h.advisories.length, 1, "coalescing inbox must merge both timers into exactly one wakeup");
    const message = h.advisories[0].message;
    assert.match(message, /^\[Daemon Pulse Wakeup\]/);
    assert.match(message, /entries=2/);
    assert.match(message, /\[timer\] id=t-a/);
    assert.match(message, /\[timer\] id=t-b/);
    assert.equal(h.advisories[0].target, "daemon");

    // Reset daemonInFlight at the turn boundary.
    emitTurnSettled(h);

    // Periodic timer with autoPauseWhenTreeIdle (default true).
    const periodic = daemonPulseCall(h, "daemon_triggers", {
      action: "add_timer",
      kind: "periodic",
      intervalSec: 15,
      maxRuns: 3,
      prompt: "periodic patrol",
      id: "t-periodic",
    });
    assert.equal(periodic.ok, true);
    assert.equal(periodic.timer.autoPauseWhenTreeIdle, true);

    const beforeIdle = h.advisories.length;
    rearmTimersSoon(h.stateDir, { "t-periodic": 100 });
    engine.getStatusSnapshot();
    await wait(650);
    assert.equal(h.advisories.length, beforeIdle, "idle tree must skip the periodic wakeup");
    const afterSkip = readTriggersFile(h.stateDir).timers.find((t) => t.id === "t-periodic");
    assert.ok(afterSkip, "periodic timer must still exist after idle skip");
    assert.equal(afterSkip.runs, 0, "idle skip must not consume maxRuns");
    assert.ok(
      afterSkip.nextRunAt > Date.now() + 10_000,
      "skipped timer must be re-armed for its next interval",
    );

    // Activate a business node through the real manager event path.
    h.handleEvent("w-1", {
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    assert.equal(
      h.manager.listWorkers().find((w: AnyRecord) => w.name === "w-1").status,
      "running_tool",
    );

    rearmTimersSoon(h.stateDir, { "t-periodic": 100 });
    engine.getStatusSnapshot();
    const delivered2 = await waitFor(() => h.advisories.length === beforeIdle + 1, 3000);
    assert.ok(delivered2, "active business node must let the periodic timer fire");
    assert.match(h.advisories[h.advisories.length - 1].message, /\[timer\] id=t-periodic/);
    const afterFire = readTriggersFile(h.stateDir).timers.find((t) => t.id === "t-periodic");
    assert.ok(afterFire, "periodic timer must remain until maxRuns is exhausted");
    assert.equal(afterFire.runs, 1);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 4: busy-daemon queueing + merged watch hitCount + turn_settled flush
// ---------------------------------------------------------------------------

test("E2E-4: busy daemon queues without interruption, merges watch hits, flushes once at turn_settled", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");

    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_watch",
        keywords: ["NEEDLE_BUSY"],
        targetWorker: "w-1",
        sources: ["stderr", "assistant"],
        cooldownSec: 5,
        id: "w-busy",
      }).ok,
      true,
    );
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_timer",
        kind: "one_shot",
        delaySec: 5,
        prompt: "busy timer",
        id: "t-busy",
      }).ok,
      true,
    );

    // Daemon becomes busy through a real event → status waiting_llm.
    h.handleEvent("daemon", { type: "agent_start" });
    assert.equal(
      h.manager.listWorkers().find((w: AnyRecord) => w.name === "daemon").status,
      "waiting_llm",
    );

    rearmTimersSoon(h.stateDir, { "t-busy": 100 });
    engine.getStatusSnapshot();
    await wait(300);
    assert.equal(h.advisories.length, 0, "busy daemon must not be interrupted by a timer wakeup");

    const longLine = `prefix NEEDLE_BUSY three ${"x".repeat(600)}`;
    h.handleEvent("w-1", { type: "stderr_line", line: "prefix NEEDLE_BUSY one" });
    h.handleEvent("w-1", { type: "stderr_line", line: "prefix NEEDLE_BUSY two" });
    h.handleEvent("w-1", { type: "stderr_line", line: longLine });
    await wait(500);
    assert.equal(h.advisories.length, 0, "queued wakeups must wait for the turn boundary");
    const queued = engine.getStatusSnapshot();
    assert.equal(queued.inbox, 2, "inbox holds one timer entry + one merged watch entry");
    assert.equal(queued.daemonInFlight, false);

    // Daemon settles its turn → boundary flush. On a real host the rotation settles first
    // (P1-1: rotationPending), then the queued wakeup is flushed from its `.finally()`.
    h.store.updateWorker("daemon", { status: "idle" });
    emitTurnSettled(h);
    const flushed = await waitFor(() => h.advisories.length === 1, 2000);
    assert.ok(flushed, "turn_settled must flush queued wakeups at the turn boundary");
    const message = h.advisories[0].message;
    assert.match(message, /entries=2/);
    assert.match(message, /\[timer\] id=t-busy/);
    assert.match(message, /\[watch\] id=w-busy/);
    assert.match(message, /hitCount=3/);
    const sampleMatch = /sample="([^"]*)"/.exec(message);
    assert.ok(sampleMatch, "watch entry must carry a bounded sample");
    assert.ok(sampleMatch[1].length <= 300, `sample must be <= 300 chars, got ${sampleMatch[1].length}`);
    assert.match(sampleMatch[1], /NEEDLE_BUSY three/);
    assert.ok(!sampleMatch[1].includes("x".repeat(320)), "oversized sample must be clipped");
    assert.equal(engine.getStatusSnapshot().inbox, 0);

    // The pulse turn that consumed the flushed wakeup records the wake sources + note.
    emitTurnSettled(h, {
      toolCallCount: 2,
      recentToolSummary: "task_status w-1",
      replyPreview: "handled busy queue",
    });
    const memory = readPulseMemoryFile(h.stateDir);
    assert.equal(memory.ledger.length, 2);
    const lastLedger = memory.ledger[memory.ledger.length - 1];
    assert.match(lastLedger, /wake=timer:t-busy\+watch:w-busyx3/);
    assert.match(lastLedger, /tools=2/);
    assert.match(lastLedger, /recent=task_status w-1/);
    assert.match(lastLedger, /note=handled busy queue/);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 5: real WorkerManager.unbind(discard) → worker_unbound cleanup
// ---------------------------------------------------------------------------

test("E2E-5: real WorkerManager.unbind(discard) emits worker_unbound and auto-unregisters triggers", async () => {
  const h = await createHarness({ bindWorkers: ["w-1", "w-2"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");

    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_timer",
        kind: "one_shot",
        delaySec: 60,
        prompt: "watch w-2",
        targetWorker: "w-2",
        id: "t-w2",
      }).ok,
      true,
    );
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_timer",
        kind: "one_shot",
        delaySec: 60,
        prompt: "watch w-1",
        targetWorker: "w-1",
        id: "t-w1",
      }).ok,
      true,
    );
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_watch",
        keywords: ["KILL_ME"],
        targetWorker: "w-2",
        id: "w-w2",
      }).ok,
      true,
    );
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_watch",
        keywords: ["KEEP_ME"],
        targetWorker: "w-1",
        id: "w-w1",
      }).ok,
      true,
    );

    await h.manager.unbind("w-2", { mode: "discard" });

    const triggers = readTriggersFile(h.stateDir);
    assert.deepEqual(triggers.timers.map((t) => t.id), ["t-w1"]);
    assert.deepEqual(triggers.watches.map((w) => w.id), ["w-w1"]);

    const snapshot = engine.getStatusSnapshot();
    assert.deepEqual(snapshot.timers.map((t) => t.id), ["t-w1"]);
    assert.deepEqual(snapshot.watches.map((w) => w.id), ["w-w1"]);

    const memory = readPulseMemoryFile(h.stateDir);
    const last = memory.ledger[memory.ledger.length - 1];
    assert.ok(last, "worker_unbound must append a pulse ledger line");
    assert.match(last, /event=worker_unbound/);
    assert.match(last, /worker=w-2/);
    assert.match(last, /lifecycle=discarded/);
    assert.match(last, /removed=timers:1,watches:1/);

    const metrics = readMetricsLines(h.stateDir);
    assert.ok(
      metrics.some((entry) => entry.type === "pulse_worker_unbound_cleanup"),
      "worker_unbound cleanup must be recorded in metrics.jsonl",
    );
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 6: output frames (cross-chunk assistant / big tool_result / stderr) + 3A
// ---------------------------------------------------------------------------

test("E2E-6: cross-chunk assistant, >12KB tool_result and stderr from pi-rpc + agy-cli (3A, anti-self, short-circuit)", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"], bindAgy: ["agy-1"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");

    // (a) Zero watchers → hasActiveOutputWatchers() === false and no frame callback at all.
    assert.equal(h.policy.hasActiveOutputWatchers?.(), false);
    h.handleEvent("w-1", { type: "stderr_line", line: "NEEDLE6 before any watch" });
    h.handleEvent("w-1", {
      type: "tool_execution_start",
      toolCallId: "tc-pre",
      toolName: "bash",
      args: { command: "echo pre" },
    });
    assert.equal(
      h.frames.length,
      0,
      "no watcher => bridge must short-circuit before policy.onWorkerOutputFrame",
    );

    // (b) Register a watch.
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_watch",
        keywords: ["NEEDLE6"],
        targetWorker: "*",
        sources: ["assistant", "tool_result", "stderr"],
        cooldownSec: 5,
        id: "w-6",
      }).ok,
      true,
    );
    assert.equal(h.policy.hasActiveOutputWatchers?.(), true);

    // (c) Anti self-excitation: daemon is resident + silentLifecycle → never emits frames.
    h.handleEvent("daemon", { type: "stderr_line", line: "NEEDLE6 daemon self" });
    h.handleEvent("daemon", { type: "message_start", message: { role: "assistant" } });
    h.handleEvent("daemon", {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "NEEDLE6 daemon self\n" },
    });
    assert.ok(
      h.frames.every((f) => f.worker !== "daemon"),
      "daemon (resident/silent) output must never loop back into output frames",
    );
    // message_start/message_update flip the daemon binding to waiting_llm; settle it back.
    h.store.updateWorker("daemon", { status: "idle" });

    // (d) Cross-chunk assistant with ANSI + interaction_summary + message_end tail flush.
    h.handleEvent("w-1", { type: "message_start", message: { role: "assistant" } });
    h.handleEvent("w-1", {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "prefix \u001b[31mNEEDLE" },
    });
    h.handleEvent("w-1", {
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        delta: "6\u001b[0m <interaction_summary>hidden</interaction_summary> tail\n",
      },
    });
    h.handleEvent("w-1", { type: "message_start", message: { role: "assistant" } });
    h.handleEvent("w-1", {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "tail NEEDLE6_TAILFLUSH" },
    });
    h.handleEvent("w-1", {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "tail NEEDLE6_TAILFLUSH" }] },
    });

    // (e) >12KB tool_result with keyword on line 20 (bypasses TUI 4-line truncation).
    const bigLines: string[] = [];
    for (let i = 1; i <= 24; i += 1) {
      bigLines.push(`line ${i} ${"z".repeat(600)}${i === 20 ? " NEEDLE6_BIGTOOL" : ""}`);
    }
    const bigText = bigLines.join("\n");
    assert.ok(bigText.length > 12 * 1024, "fixture must exceed 12KB");
    h.handleEvent("w-1", {
      type: "tool_execution_start",
      toolCallId: "tc-big",
      toolName: "bash",
      args: { command: "big-output" },
    });
    h.handleEvent("w-1", {
      type: "tool_execution_end",
      toolCallId: "tc-big",
      toolName: "bash",
      result: { content: [{ type: "text", text: bigText }] },
      isError: false,
    });

    // (f) pi-rpc stderr via verifyWorkers → live.ingestStderr.
    const w1Mock = h.mocks.get("w-1");
    assert.ok(w1Mock, "mock rpc for w-1 must exist");
    w1Mock.setStderr("warn NEEDLE6_STDERR pi-rpc line\n");
    await h.manager.verifyWorkers("w-1");

    // (g) agy-cli stderr_line.
    h.handleEvent("agy-1", { type: "stderr_line", line: "agy NEEDLE6_AGY stderr" });

    // Frame assertions.
    const assistantFrames = h.frames.filter((f) => f.worker === "w-1" && f.source === "assistant");
    assert.ok(
      assistantFrames.some((f) => String(f.text).includes("NEEDLE6")),
      "cross-chunk assistant line must be captured",
    );
    assert.ok(
      assistantFrames.some((f) => String(f.text).includes("NEEDLE6_TAILFLUSH")),
      "message_end tail must be flushed",
    );
    assert.ok(assistantFrames.every((f) => !String(f.text).includes("\u001b[")));
    assert.ok(
      assistantFrames.every((f) => !String(f.text).includes("hidden")),
      "interaction_summary content must be filtered",
    );

    const bigFrame = h.frames.find(
      (f) => f.worker === "w-1" && f.source === "tool_result" && f.toolName === "bash",
    );
    assert.ok(bigFrame, "big tool_result frame must be emitted");
    assert.ok(
      String(bigFrame.text).length > 12 * 1024,
      "tool_result frame must keep > 12KB (TUI only keeps 4 lines)",
    );
    assert.match(String(bigFrame.text), /NEEDLE6_BIGTOOL/);
    assert.match(String(bigFrame.text), /line 20 /);

    const stderrFrames = h.frames.filter((f) => f.worker === "w-1" && f.source === "stderr");
    assert.ok(stderrFrames.some((f) => String(f.text).includes("NEEDLE6_STDERR")));

    const agyFrames = h.frames.filter((f) => f.worker === "agy-1" && f.source === "stderr");
    assert.ok(agyFrames.some((f) => String(f.text).includes("NEEDLE6_AGY")));
    const agyFrame = agyFrames[agyFrames.length - 1];
    assert.equal(agyFrame.backend, "agy-cli");
    assert.equal(agyFrame.parent, "orch-main");

    // (h) Real AgyCliAdapter stderr line flushing via defaultAgyProcessRunner.
    const bridge = await loadBridgeWorktree();
    const flushedLines: string[] = [];
    const runResult = await bridge.defaultAgyProcessRunner({
      command: process.execPath,
      args: ["-e", "process.stderr.write('alpha\\nbeta\\ngamma-without-newline')"],
      cwd: h.root,
      env: {},
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      onStderrLine: (line: string) => flushedLines.push(line),
    });
    assert.equal(runResult.exitCode, 0);
    assert.deepEqual(flushedLines, ["alpha", "beta", "gamma-without-newline"]);

    // (i) agy-cli wakeup payload carries 3A routing hint.
    const delivered = await waitFor(() => h.advisories.length >= 1, 3000);
    assert.ok(delivered, "watch hits must produce a wakeup");
    const message = h.advisories[0].message;
    assert.match(message, /\[watch\] id=w-6/);
    assert.match(message, /backend=agy-cli/);
    assert.match(message, /parent=orch-main/);
    assert.ok(message.includes(DAEMON_PULSE_AGY_CLI_HINT));
    assert.match(message, /⚠ backend=agy-cli, parent=orch-main/);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 7: ReDoS static rejection + 4KB frame text truncation
// ---------------------------------------------------------------------------

test("E2E-7: dangerous regexes are rejected statically and watch matching truncates frames at 4KB", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const dangerous = [
      "(a+)+",
      "([a-z]+)*",
      "(.*a){2,}",
      "(a|b+)+",
      "(\\w+)+",
      "(foo)\\1",
      "a".repeat(161),
    ];
    for (const pattern of dangerous) {
      const res = daemonPulseCall(h, "daemon_triggers", {
        action: "add_watch",
        regex: pattern,
        targetWorker: "w-1",
      });
      assert.equal(res.ok, false, `regex ${pattern} must be rejected`);
      assert.match(String(res.error), /^regex_/);
    }
    assert.equal(readTriggersFile(h.stateDir).watches.length, 0);

    // Rejection also works through the real HTTP route.
    const daemonToken = h.manager.issueIpcToken("daemon");
    const httpRes = await fetch(`${h.ipcUrl}/ipc/policy-action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${daemonToken}`,
      },
      body: JSON.stringify({
        action: "daemon_triggers",
        payload: { action: "add_watch", regex: "(a+)+", targetWorker: "w-1" },
      }),
    });
    assert.equal(httpRes.status, 200);
    const httpJson = (await httpRes.json()) as AnyRecord;
    assert.equal(httpJson.ok, true);
    assert.equal(httpJson.result.ok, false);
    assert.match(String(httpJson.result.error), /^regex_/);

    // Safe regex registers normally.
    const safe = daemonPulseCall(h, "daemon_triggers", {
      action: "add_watch",
      regex: "ERR_CODE_[0-9]{3}",
      targetWorker: "w-1",
      sources: ["stderr"],
      id: "w-safe",
    });
    assert.equal(safe.ok, true);
    assert.equal(h.policy.hasActiveOutputWatchers?.(), true);

    // Keyword beyond the first 4096 chars must not match.
    h.policy.onWorkerOutputFrame?.({
      worker: "w-1",
      profile: "worker",
      source: "stderr",
      text: `${"x".repeat(4200)} ERR_CODE_777`,
      at: Date.now(),
    });
    assert.equal(
      readTriggersFile(h.stateDir).watches.find((w) => w.id === "w-safe")?.hits,
      0,
      "frames must be truncated to 4096 chars before matching",
    );

    // Keyword inside the first 4096 chars matches.
    h.policy.onWorkerOutputFrame?.({
      worker: "w-1",
      profile: "worker",
      source: "stderr",
      text: "ERR_CODE_123 happened",
      at: Date.now(),
    });
    assert.equal(
      readTriggersFile(h.stateDir).watches.find((w) => w.id === "w-safe")?.hits,
      1,
    );
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 8: multi-turn 2A projection + pin/ledger + real context hook + rotation/GC
// ---------------------------------------------------------------------------

test("E2E-8: multi-turn 2A projection, pin/ledger, real context hook, rotation shards and GC protection", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");
    const daemonToken = h.manager.issueIpcToken("daemon");

    const registration = registerDaemonTools({
      profile: "daemon",
      stateDir: h.stateDir,
      ipcUrl: h.ipcUrl,
      ipcToken: daemonToken,
    });
    assert.ok(registration, "daemon tools must register for the daemon profile");
    const toolDefs = daemonToolDefinitions(registration) as AnyRecord[];
    const pinTool = findTool(toolDefs, "daemon_memory_pin");
    const triggersTool = findTool(toolDefs, "daemon_triggers");

    const pinRes = await pinTool.execute("call-pin", {
      action: "pin",
      content: "watch w-1 closely",
      label: "focus",
      id: "pin-1",
    });
    assert.equal(pinRes.details.ok, true);
    assert.equal(pinRes.details.degraded, false);
    assert.equal(
      (await triggersTool.execute("call-timer", {
        action: "add_timer",
        kind: "one_shot",
        delaySec: 300,
        prompt: "recheck w-1",
        id: "t-proj",
      })).details.ok,
      true,
    );
    assert.equal(
      (await triggersTool.execute("call-watch", {
        action: "add_watch",
        keywords: ["PROJ_KEY"],
        targetWorker: "w-1",
        id: "w-proj",
      })).details.ok,
      true,
    );
    assert.equal(
      (await pinTool.execute("call-note", { action: "set_turn_note", note: "checked w-1, all green" })).details.ok,
      true,
    );

    // turn_settled writes the single-line ledger using the pending turn note.
    emitTurnSettled(h, {
      toolCallCount: 4,
      recentToolSummary: "daemon_triggers daemon_memory_pin task_status",
      replyPreview: "all good",
    });
    const memory = readPulseMemoryFile(h.stateDir);
    assert.equal(memory.ledger.length, 1);
    assert.match(memory.ledger[0], /note=checked w-1, all green/);
    assert.equal(memory.pendingTurnNote ?? "", "");
    // P1-1: this turn_settled starts a rotation attempt (below_threshold here); wait until the
    // engine is idle again so the rotation rounds below start from a clean slate.
    const idleBeforeRounds = await waitFor(() => !engine.isDaemonBusy(), 2000);
    assert.ok(idleBeforeRounds, "rotation attempt from the ledger turn_settled must settle");

    // 3 simulated pulse turns: old turns carry huge tool results; current turn must survive.
    const oldBig = "OLD_BIG_TOOL_RESULT_".repeat(400);
    const messages: AnyRecord[] = [
      {
        role: "user",
        content:
          "[Daemon Pulse Wakeup] at=2026-01-01T00:00:00.000Z entries=1 hits=1：\n1. [timer] id=t-old prompt=\"old pulse 1\"",
      },
      { role: "assistant", content: [{ type: "toolCall", id: "old-1", name: "worker_history", arguments: { worker: "w-1" } }] },
      { role: "toolResult", toolCallId: "old-1", toolName: "worker_history", content: [{ type: "text", text: `OLD1 ${oldBig}` }], isError: false },
      { role: "assistant", content: [{ type: "text", text: "old answer 1" }] },
      {
        role: "user",
        content:
          "[Daemon Pulse Wakeup] at=2026-01-01T00:05:00.000Z entries=1 hits=1：\n1. [timer] id=t-old2 prompt=\"old pulse 2\"",
      },
      { role: "assistant", content: [{ type: "toolCall", id: "old-2", name: "task_status", arguments: {} }] },
      { role: "toolResult", toolCallId: "old-2", toolName: "task_status", content: [{ type: "text", text: `OLD2 ${oldBig}` }], isError: false },
      { role: "assistant", content: [{ type: "text", text: "old answer 2" }] },
      {
        role: "user",
        content:
          "[Daemon Pulse Wakeup] at=2026-01-01T00:10:00.000Z entries=1 hits=1：\n1. [timer] id=t-proj prompt=\"recheck w-1\"",
      },
      { role: "assistant", content: [{ type: "toolCall", id: "cur-1", name: "task_status", arguments: {} }] },
      { role: "toolResult", toolCallId: "cur-1", toolName: "task_status", content: [{ type: "text", text: "CURRENT_TOOL_RESULT_KEPT" }], isError: false },
      { role: "assistant", content: [{ type: "text", text: "current pulse answer" }] },
      { role: "user", content: [{ type: "text", text: "[Subtree Topology Status]\n- w-1 worker idle" }] },
    ];

    // Real pi.on("context") handler registered by the daemon extension hooks.
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakePi = {
      registerTool: () => {},
      registerCommand: () => {},
      on: (event: string, handler: (...args: any[]) => any) => {
        handlers.set(event, handler);
      },
      appendEntry: () => {},
    };
    const metaDir = join(h.root, "meta-memory");
    await withEnv(
      {
        PI_DELEGATION_PROFILE: "daemon",
        PI_DELEGATION_ROLE: "worker",
        PI_DELEGATION_SESSION_STATE_DIR: h.stateDir,
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
        PI_DELEGATION_IPC_URL: h.ipcUrl,
        PI_DELEGATION_IPC_TOKEN: daemonToken,
      },
      () => {
        delegationModePolicyExtension(fakePi);
      },
    );
    const contextHandler = handlers.get("context");
    assert.ok(contextHandler, "daemon worker hooks must register a context handler");
    const projectedResult = await withEnv(
      { PI_DELEGATION_PROFILE: "daemon", PI_DELEGATION_SESSION_STATE_DIR: h.stateDir },
      () => contextHandler({ type: "context", messages }),
    );
    assert.ok(projectedResult && Array.isArray(projectedResult.messages));
    const projected = projectedResult.messages as AnyRecord[];

    assert.equal(projected[0].role, "user");
    const header = String(projected[0].content);
    assert.match(header, /^\[Daemon Working Set\]/);
    assert.match(header, /Timers \(1\):/);
    assert.match(header, /\[t-proj\] one_shot/);
    assert.match(header, /prompt="recheck w-1"/);
    assert.match(header, /Watchers \(1\):/);
    assert.match(header, /\[w-proj\] target=w-1/);
    assert.match(header, /Pins \(1\):/);
    assert.match(header, /watch w-1 closely/);
    assert.match(header, /\[Daemon Recent Pulse Ledger\]/);
    assert.match(header, /note=checked w-1, all green/);

    const serialized = JSON.stringify(projected);
    assert.equal(serialized.includes("OLD_BIG_TOOL_RESULT_"), false, "old turn toolResults must evaporate 100%");
    assert.equal(serialized.includes("old answer 1"), false);
    assert.equal(serialized.includes("old pulse 1"), false);
    assert.equal(serialized.includes("old-1"), false);
    assert.equal(serialized.includes("old-2"), false);

    // Current pulse turn intact: user wakeup, assistant(toolCall), toolResult pair, topology tail.
    assert.ok(projected.some((m) => m.role === "user" && String(m.content).includes("[Daemon Pulse Wakeup]")));
    assert.ok(
      projected.some(
        (m) =>
          m.role === "assistant" &&
          Array.isArray(m.content) &&
          m.content.some((b: AnyRecord) => b.type === "toolCall" && b.id === "cur-1"),
      ),
      "current pulse toolCall must be kept",
    );
    const curToolResult = projected.find((m) => m.role === "toolResult" && m.toolCallId === "cur-1");
    assert.ok(curToolResult, "current pulse toolResult must be kept paired with its toolCall");
    assert.match(JSON.stringify(curToolResult.content), /CURRENT_TOOL_RESULT_KEPT/);
    assert.match(
      JSON.stringify(projected[projected.length - 1].content),
      /\[Subtree Topology Status\]/,
      "trailing topology snapshot must stay last",
    );

    // Pure function parity with the handler output.
    const snapshot = buildDaemonPulseSnapshot(h.stateDir, Date.now());
    const direct = projectDaemonPulseContext(messages, snapshot, 1700000000000);
    assert.equal(direct.length, projected.length);
    assert.equal(JSON.stringify(direct.slice(1)), JSON.stringify(projected.slice(1)));
    assert.match(String(direct[0].content), /^\[Daemon Working Set\]/);
    assert.match(String(direct[0].content), /\[Daemon Recent Pulse Ledger\]/);

    // --- real idle rotation through WorkerManager.rotateWorkerSession ---
    const daemonBinding = h.store.getWorker("daemon");
    assert.ok(daemonBinding?.sessionFile, "daemon binding must have an allocated session file");
    const sessionDir = dirname(daemonBinding.sessionFile);
    const bigJsonl = (label: string) =>
      Array.from({ length: 420 }, (_, i) =>
        JSON.stringify({ type: "message", id: `${label}-${i}`, text: `payload ${i} ${"p".repeat(20)}` }),
      ).join("\n") + "\n";

    const rotations: Array<{ before: string; after: string; archive: string }> = [];
    for (let round = 0; round < 3; round += 1) {
      const before = h.store.getWorker("daemon").sessionFile as string;
      writeFileSync(before, bigJsonl(`round-${round}`));
      const mock = h.mocks.get("daemon");
      assert.ok(mock, "daemon mock rpc must exist");
      const switchCountBefore = mock.switchCalls.length;
      const stem = basename(before, ".jsonl");
      emitTurnSettled(h, { toolCallCount: 0, recentToolSummary: "", replyPreview: `rotation ${round}` });
      const rotated = await waitFor(
        () => h.store.getWorker("daemon").sessionFile !== before && !engine.isDaemonBusy(),
        4000,
      );
      assert.ok(rotated, `turn_settled must trigger idle rotation (round ${round})`);
      const after = h.store.getWorker("daemon").sessionFile as string;
      assert.ok(existsSync(after), "next session shard must exist");
      assert.ok(mock.switchCalls.length > switchCountBefore, "adapter.switchSession must be called");
      assert.equal(mock.switchCalls[mock.switchCalls.length - 1], after);
      const archiveName = readdirSync(sessionDir).find(
        (name) => name.startsWith(`${stem}-archive-`) && name.endsWith(".jsonl"),
      );
      assert.ok(archiveName, "rotation must archive the previous shard");
      rotations.push({ before, after, archive: join(sessionDir, archiveName) });
    }
    // Strict contract: after the 3rd rotation the oldest archive is pruned across random stems;
    // only the newest two archives survive on disk and in binding.archiveSessionFiles.
    assert.equal(
      existsSync(rotations[0].archive),
      false,
      "oldest rotation archive must be pruned after the 3rd rotation",
    );
    assert.ok(existsSync(rotations[1].archive), "second rotation archive must be kept");
    assert.ok(existsSync(rotations[2].archive), "third rotation archive must be kept");
    const expectedArchiveNames = [basename(rotations[1].archive), basename(rotations[2].archive)].sort();
    const diskArchivesBeforeGc = readdirSync(sessionDir).filter(
      (name) => name.includes("-archive-") && name.endsWith(".jsonl"),
    );
    assert.equal(
      diskArchivesBeforeGc.length,
      2,
      `maxArchiveShards=2 must keep exactly 2 archives on disk, got ${diskArchivesBeforeGc.length}`,
    );
    assert.deepEqual(
      [...diskArchivesBeforeGc].sort(),
      expectedArchiveNames,
      "disk archives must be exactly the newest two rotation shards",
    );
    const bindingArchives = h.store.getWorker("daemon").archiveSessionFiles;
    assert.equal(
      bindingArchives?.length,
      2,
      "binding.archiveSessionFiles must persist exactly the 2 retained archives",
    );
    assert.deepEqual(
      [...bindingArchives].map((file: string) => basename(file)).sort(),
      expectedArchiveNames,
      "binding.archiveSessionFiles must match the newest two rotation shards",
    );

    // GC must never sweep rotation archives of a surviving worker.
    const bridge = await loadBridgeWorktree();
    const ctx = { sessionManager: { getBranch: () => [], getSessionId: () => h.mainSessionId } };
    const gcResult = await bridge.runDelegationGc(ctx, h.manager, h.sessionsRoot, {});
    assert.ok(Array.isArray(gcResult.files));
    const diskArchivesAfterGc = readdirSync(sessionDir).filter(
      (name) => name.includes("-archive-") && name.endsWith(".jsonl"),
    );
    assert.equal(
      diskArchivesAfterGc.length,
      2,
      `GC must keep both surviving archive shards, got ${diskArchivesAfterGc.length} (swept=${JSON.stringify(gcResult.files)})`,
    );
    assert.ok(
      existsSync(rotations[1].archive) && existsSync(rotations[2].archive),
      "GC must not delete rotation archives of a surviving worker",
    );
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 9: dispose() zero leak + /reload remaining-time rearm + fork wipe
// ---------------------------------------------------------------------------

test("E2E-9: dispose() leaves zero timers, /reload rearms remaining time, fork wipes daemon-state", async () => {
  const h = await createHarness({ bindWorkers: ["w-1"] });
  try {
    const engine = h.runtime.getPulseEngine();
    assert.ok(engine, "pulse engine must be mounted");
    assert.equal(
      daemonPulseCall(h, "daemon_triggers", {
        action: "add_timer",
        kind: "one_shot",
        delaySec: 60,
        prompt: "reload timer",
        id: "t-reload",
      }).ok,
      true,
    );
    assert.ok(existsSync(triggersFilePath(h.stateDir)));

    // Arm near-future, then dispose → zero ghost callbacks.
    rearmTimersSoon(h.stateDir, { "t-reload": 120 });
    engine.getStatusSnapshot();
    h.runtime.dispose();
    assert.equal(engine.isDisposed(), true);
    assert.equal(h.runtime.getPulseEngine(), undefined);
    await wait(500);
    assert.equal(h.advisories.length, 0, "dispose() must cancel armed timers (zero ghost wakeups)");

    // /reload simulation: rebuild runtime on the same stateDir; remaining time is rearmed.
    rearmTimersSoon(h.stateDir, { "t-reload": 350 });
    const reloadPolicy = buildTestPolicy({
      profileDir: STAGING_DIR,
      sessionsRoot: h.sessionsRoot,
    });
    const reloadAdvisories: Array<{ message: string; target?: string }> = [];
    const reloadHandle = wireDaemonRuntime(reloadPolicy, {
      stateDir: h.stateDir,
      targetDaemonWorker: "daemon",
      onAdvisory: (message: string, target?: string) => {
        reloadAdvisories.push({ message, target });
      },
    });
    try {
      assert.ok(reloadHandle.getPulseEngine(), "reloaded runtime must mount a fresh engine");
      const startedAt = Date.now();
      const reloaded = await waitFor(() => reloadAdvisories.length === 1, 3000);
      assert.ok(reloaded, "reloaded runtime must rearm the persisted timer");
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed >= 200, `timer must honor remaining time (fired after ${elapsed}ms)`);
      assert.match(reloadAdvisories[0].message, /id=t-reload/);
      assert.match(reloadAdvisories[0].message, /reload timer/);
    } finally {
      reloadHandle.dispose();
    }

    // fork: dispose old engine + wipe daemon-state.
    const forkHarness = await createHarness({ bindWorkers: ["w-1"] });
    try {
      const forkEngine = forkHarness.runtime.getPulseEngine();
      assert.ok(forkEngine, "fork harness pulse engine must be mounted");
      assert.equal(
        daemonPulseCall(forkHarness, "daemon_triggers", {
          action: "add_timer",
          kind: "one_shot",
          delaySec: 60,
          prompt: "fork timer",
          id: "t-fork",
        }).ok,
        true,
      );
      assert.ok(existsSync(triggersFilePath(forkHarness.stateDir)));
      rearmTimersSoon(forkHarness.stateDir, { "t-fork": 150 });
      forkEngine.getStatusSnapshot();

      forkHarness.runtime.switchSession({
        reason: "fork",
        rootSessionId: "forked-root",
        persistentRoot: forkHarness.root,
        sessionGroupDir: forkHarness.groupDir,
      });

      assert.equal(forkEngine.isDisposed(), true, "fork must dispose the old pulse engine");
      assert.equal(
        existsSync(triggersFilePath(forkHarness.stateDir)),
        false,
        "fork must wipe daemon-state",
      );
      const freshEngine = forkHarness.runtime.getPulseEngine();
      assert.ok(freshEngine && freshEngine !== forkEngine, "fork must rebuild a clean engine");
      assert.equal(freshEngine.getStatusSnapshot().timers.length, 0);
      await wait(500);
      assert.equal(forkHarness.advisories.length, 0, "old timers must not fire after fork");
    } finally {
      await forkHarness.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 10: legacy host graceful degradation (404 policy-action, no SPI extras)
// ---------------------------------------------------------------------------

test("E2E-10: legacy host without /ipc/policy-action, rotateWorkerSession or listWorkers degrades gracefully", async () => {
  const legacyServer = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Unknown IPC action" }));
  });
  await new Promise<void>((resolve) => legacyServer.listen(0, "127.0.0.1", () => resolve()));
  const address = legacyServer.address();
  const legacyUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const legacyRoot = mkdtempSync(join(tmpdir(), "pulse-e2e-legacy-"));
  try {
    const stateDir = join(legacyRoot, "daemon-state");
    mkdirSync(stateDir, { recursive: true });
    const registration = registerDaemonTools({
      profile: "daemon",
      stateDir,
      ipcUrl: legacyUrl,
      ipcToken: "legacy-token",
    });
    assert.ok(registration);
    const defs = daemonToolDefinitions(registration) as AnyRecord[];
    const triggersTool = findTool(defs, "daemon_triggers");
    const pinTool = findTool(defs, "daemon_memory_pin");

    // Legacy 404 → local atomic fallback with degraded: true.
    const timerRes = await triggersTool.execute("legacy-1", {
      action: "add_timer",
      kind: "one_shot",
      delaySec: 30,
      prompt: "legacy timer",
      id: "t-legacy",
    });
    assert.equal(timerRes.details.ok, true);
    assert.equal(timerRes.details.degraded, true);
    assert.ok(existsSync(triggersFilePath(stateDir)));
    assert.ok(readTriggersFile(stateDir).timers.some((t) => t.id === "t-legacy"));

    const pinRes = await pinTool.execute("legacy-2", {
      action: "pin",
      content: "legacy pin",
      id: "pin-legacy",
    });
    assert.equal(pinRes.details.ok, true);
    assert.equal(pinRes.details.degraded, true);
    assert.ok(readPulseMemoryFile(stateDir).pins.some((p) => p.id === "pin-legacy"));

    // Legacy host: BridgeHost without rotateWorkerSession / listWorkers.
    const h = await createHarness({
      bindWorkers: ["w-1"],
      hostOverrides: { rotateWorkerSession: undefined, listWorkers: undefined },
    });
    try {
      const engine = h.runtime.getPulseEngine();
      assert.ok(engine, "pulse engine must be mounted");
      const meta = (await (h.policy as AnyRecord).onPolicyAction?.({
        worker: "daemon",
        profile: "daemon",
        action: "resolve_worker_meta",
        payload: { target: "agy-1" },
      })) as AnyRecord;
      assert.deepEqual(meta, { found: false, unsupported: true, target: "agy-1" });

      // autoPauseWhenTreeIdle without host.listWorkers → graceful normal fire.
      assert.equal(
        daemonPulseCall(h, "daemon_triggers", {
          action: "add_timer",
          kind: "periodic",
          intervalSec: 15,
          maxRuns: 5,
          prompt: "no listWorkers fallback",
          id: "t-fallback",
        }).ok,
        true,
      );
      rearmTimersSoon(h.stateDir, { "t-fallback": 100 });
      engine.getStatusSnapshot();
      const delivered = await waitFor(() => h.advisories.length === 1, 3000);
      assert.ok(delivered, "autoPauseWhenTreeIdle must fall back to normal firing without host.listWorkers");
      assert.match(h.advisories[0].message, /id=t-fallback/);
      assert.equal(
        readTriggersFile(h.stateDir).timers.find((t) => t.id === "t-fallback")?.runs,
        1,
      );

      // turn_settled without rotateWorkerSession must not crash and still records the ledger.
      emitTurnSettled(h, {
        toolCallCount: 1,
        recentToolSummary: "daemon_triggers",
        replyPreview: "legacy settled",
      });
      const memory = readPulseMemoryFile(h.stateDir);
      assert.ok(memory.ledger.length >= 1);
      assert.match(memory.ledger[memory.ledger.length - 1], /note=legacy settled/);

      // tool_call guard against a legacy 404 → gracefully skipped (no block, no crash).
      const handlers = new Map<string, (...args: any[]) => any>();
      const fakePi = {
        registerTool: () => {},
        registerCommand: () => {},
        on: (event: string, handler: (...args: any[]) => any) => {
          handlers.set(event, handler);
        },
        appendEntry: () => {},
      };
      await withEnv(
        {
          PI_DELEGATION_PROFILE: "daemon",
          PI_DELEGATION_ROLE: "worker",
          PI_DELEGATION_SESSION_STATE_DIR: stateDir,
          PI_DELEGATION_META_MEMORY_DIR: join(legacyRoot, "meta"),
          PI_DELEGATION_IPC_URL: legacyUrl,
          PI_DELEGATION_IPC_TOKEN: "legacy-token",
        },
        () => {
          delegationModePolicyExtension(fakePi);
        },
      );
      const toolCallHandler = handlers.get("tool_call");
      assert.ok(toolCallHandler, "daemon worker hooks must register a tool_call handler");
      const guardResult = await withEnv(
        { PI_DELEGATION_IPC_URL: legacyUrl, PI_DELEGATION_IPC_TOKEN: "legacy-token" },
        () => toolCallHandler({ toolName: "advisory_steer", input: { worker: "agy-1", message: "legacy host" } }),
      );
      assert.equal(guardResult, undefined, "legacy 404 must not block advisory_steer");
    } finally {
      await h.cleanup();
    }
  } finally {
    await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
    resetDaemonTools();
    try {
      rmSync(legacyRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});
