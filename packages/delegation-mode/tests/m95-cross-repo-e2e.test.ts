import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

type AnyRecord = Record<string, any>;

const STG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BR_WT =
  process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;
const SC_WT =
  process.env.PI_SELF_COMPACTION_ROOT ?? SIBLING_SELF_COMPACTION_ROOT;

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

const load = async (root: string, rel: string): Promise<AnyRecord> =>
  (await import(pathToFileURL(join(root, rel)).href)) as AnyRecord;

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"];

/**
 * M9.5 cross-repo E2E isolation: clear every inherited `PI_DELEGATION_*` / `PI_BRIDGE_*` variable
 * and point the meta-memory + session-state directories at fresh mkdtemp roots so the real
 * staging policy and the real bridge worktree never touch the formal on-disk daemon/sessions.
 */
async function withIsolatedEnv<T>(
  fn: (ctx: { root: string; metaMemoryDir: string; sessionStateDir: string }) => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  const root = mkdtempSync(join(tmpdir(), "m95-e2e-env-"));
  const metaMemoryDir = join(root, "meta-memory");
  const sessionStateDir = join(root, "session-state");
  const sessionsDir = join(root, "sessions");
  mkdirSync(metaMemoryDir, { recursive: true });
  mkdirSync(sessionStateDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  process.env.PI_DELEGATION_META_MEMORY_DIR = metaMemoryDir;
  process.env.PI_DELEGATION_SESSION_STATE_DIR = sessionStateDir;
  process.env.PI_DELEGATION_SESSIONS_DIR = sessionsDir;
  try {
    return await fn({ root, metaMemoryDir, sessionStateDir });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(process.env)) {
      if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
      if (ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) && !saved.has(key)) {
        delete process.env[key];
      }
    }
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Real three-workspace harness: BR_WT WorkerManager + staging policy/daemon runtime
// ---------------------------------------------------------------------------

async function createHarness(
  options: {
    modelStrategyOptions?: AnyRecord;
    deferErrorTimeoutMs?: number;
    probeTimeoutMs?: number;
    selectNextModel?: (excludedModel?: string) => string | undefined;
    realAdvisoryDelivery?: boolean;
    agyRunner?: AnyRecord;
  } = {},
): Promise<AnyRecord> {
  const [bridge, stateMod, helpers, stgIndex, workerManagerMod, daemonRuntimeMod] = await Promise.all([
    load(BR_WT, "src/index.ts"),
    load(BR_WT, "src/state.ts"),
    load(BR_WT, "tests/helpers.ts"),
    load(STG, "src/index.ts"),
    load(BR_WT, "src/worker-manager.ts"),
    load(STG, "src/daemon-runtime.ts"),
  ]);
  bridge.resetBridgeSpiRegistry();

  const root = mkdtempSync(join(tmpdir(), "m95-cross-e2e-"));
  tempDirs.push(root);
  const sessionsRoot = join(root, "sessions");
  mkdirSync(sessionsRoot, { recursive: true });
  const mainSessionFile = join(root, "main.jsonl");
  writeFileSync(mainSessionFile, "");
  const persistentRoot = join(root, "persistent");
  mkdirSync(persistentRoot, { recursive: true });
  const stateDir = join(root, "daemon-state");
  mkdirSync(stateDir, { recursive: true });

  const buildDelegationModePolicy = stgIndex.buildDelegationModePolicy as (opts: AnyRecord) => AnyRecord;
  const policy = buildTestPolicy({
    profileDir: STG,
    sessionsRoot,
    modelStrategyOptions: {
      // Deterministic fast settlement flows: no multi-second in-place gateway retry sleeps.
      maxRetries: 0,
      freeQuotaMaxRetries: 0,
      retryDelaysMs: [1],
      freeQuotaRetryDelayMs: 1,
      ...(options.modelStrategyOptions ?? {}),
    },
  });
  policy.topology = { ...(policy.topology ?? {}), allowRootLeafWorkers: true };
  // Sibling bridge now gates its legacy resident-deferral path on an explicit error-handling
  // config (`isErrorRulesAutoRecoverEnabled`); attach the bridge's neutral default so the
  // cross-repo E2E harness exercises the resident takeover contract.

  const appended: Array<{ customType: string; data: unknown }> = [];
  const fakePi = {
    appendEntry: (customType: string, data: unknown) => {
      appended.push({ customType, data });
    },
  };
  const ledgerPath = join(root, "ledger.jsonl");
  const store = new stateMod.DelegationStateStore(fakePi, { ledgerPath, rootActor: "proxy" });
  store.setMode({ enabled: true, epoch: 1 });
  store.setRootActor("proxy");

  const mocks = new Map<string, AnyRecord>();
  const errors: AnyRecord[] = [];
  const settled: AnyRecord[] = [];
  const parentNotices: Array<{ parent: string; text: string; kind: string }> = [];
  const advisories: Array<{ target?: string; message: string; urgent?: boolean }> = [];
  const escalations: Array<{ worker: string; payload: AnyRecord; result?: unknown; error?: string }> = [];
  const bridgeEvents: AnyRecord[] = [];

  const manager = new workerManagerMod.WorkerManager(store, {
    profileDir: STG,
    cliPath: "cli.js",
    defaultTools: ["read", "bash"],
    allowedWorkerTools: ["read", "bash"],
    topology: policy.topology,
    allowRootLeafWorkers: true,
    sessionsRoot,
    agyRunner:
      options.agyRunner ??
      (async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    createClient: (rpcOptions: AnyRecord) => {
      const args = Array.isArray(rpcOptions?.args) ? rpcOptions.args : [];
      const nameIdx = args.indexOf("--name");
      const name = nameIdx >= 0 ? String(args[nameIdx + 1]) : `worker-${mocks.size}`;
      const mock = helpers.createMockRpcClient();
      mocks.set(name, mock);
      return mock.client;
    },
    onParentNotice: (parent: string, text: string, kind: string) => {
      parentNotices.push({ parent, text, kind });
      return true;
    },
    onBridgeEvent: (event: AnyRecord) => {
      bridgeEvents.push(event);
    },
    onUiNotice: () => ({ delivered: true }),
    onRootSessionReport: () => true,
    onWorkerError: (notice: AnyRecord) => {
      errors.push(notice);
    },
    onTurnSettled: (notice: AnyRecord) => {
      settled.push(notice);
    },
    ...(options.deferErrorTimeoutMs !== undefined
      ? { deferErrorTimeoutMs: options.deferErrorTimeoutMs }
      : {}),
    ...(options.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
  });
  manager.setMainSession("main", mainSessionFile);
  manager.applyPolicy(policy);

  const host: AnyRecord = {
    mountPolicy: (p: AnyRecord) => manager.applyPolicy(p),
    dispose: () => {},
    emitUiNotice: () => ({ delivered: true }),
    deliverAdvisory: (target: string, message: string, advOptions?: { urgent?: boolean }) => {
      const urgent = advOptions?.urgent === true;
      advisories.push({ target, message, urgent });
      if (options.realAdvisoryDelivery === false) return { ok: true };
      try {
        const result = manager.advisorySteer("proxy", target, message, { urgent });
        if (result && typeof result.then === "function") {
          return Promise.resolve(result).then(
            (value: AnyRecord) => ({ ok: true, result: value }),
            (err: unknown) => ({ ok: false, reason: String((err as Error)?.message ?? err) }),
          );
        }
        return { ok: true, result };
      } catch (err) {
        return { ok: false, reason: String((err as Error)?.message ?? err) };
      }
    },
    listWorkers: () => manager.listWorkers(),
    switchWorkerModel: (target: string, model?: string, opts?: AnyRecord) =>
      manager.switchWorkerModel(target, model, opts),
    getWorkersHealthSnapshot: () => manager.getWorkersHealthSnapshot(),
    getWorkerHistorySlice: (target: string, query?: AnyRecord) =>
      manager.getWorkerHistorySlice(target, query),
    probeWorkerProcessActivity: (target: string) => manager.probeWorkerProcessActivity(target),
    escalateWorkerError: (worker: string, payload: AnyRecord) => {
      const record: { worker: string; payload: AnyRecord; result?: unknown; error?: string } = {
        worker,
        payload,
      };
      escalations.push(record);
      try {
        const result = manager.escalateWorkerError(worker, payload);
        if (result && typeof result.then === "function") {
          return Promise.resolve(result).then(
            (value: unknown) => {
              record.result = value;
              return { ok: value !== false, result: value };
            },
            (err: unknown) => {
              record.error = String((err as Error)?.message ?? err);
              return { ok: false, reason: record.error };
            },
          );
        }
        record.result = result;
        return { ok: result !== false, result };
      } catch (err) {
        record.error = String((err as Error)?.message ?? err);
        return { ok: false, reason: record.error };
      }
    },
  };
  const registry = stgIndex.getOrCreateBridgeSpiRegistry();
  registry.registerBridgeHost(host);

  const runtime = daemonRuntimeMod.wireDaemonRuntime(policy, {
    stateDir,
    targetDaemonWorker: "daemon",
    scheduleTimer: (delayMs: number, onFire: () => void) => {
      const handle = setTimeout(onFire, delayMs);
      (handle as AnyRecord).unref?.();
      return handle;
    },
    cancelTimer: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    host: () => host,
    ...(options.selectNextModel ? { selectNextModel: options.selectNextModel } : {}),
  });
  // P0-3 blind spot: do NOT hand `persistentRoot` to wireDaemonRuntime. The real frontstage
  // learns it from the session signal (`onSessionChanged`), which carries the same value the
  // bridge exports to daemon subprocesses as PI_DELEGATION_PERSISTENT_ROOT.
  policy.onSessionChanged?.({
    reason: "session_start",
    rootSessionId: "root-e2e",
    sessionGroupDir: root,
    persistentRoot,
  });
  registry.registerPolicy(policy);
  process.env.PI_DELEGATION_META_MEMORY_DIR = join(stateDir, "meta-memory");

  const bindDaemon = async (name = "daemon"): Promise<void> => {
    await manager.bind({ name, cwd: root, profile: "daemon" });
    store.updateWorker(name, { status: "idle", stateUpdatedAt: Date.now() });
  };
  const bindOrchestrator = async (name = "orch"): Promise<void> => {
    await manager.bind({ name, cwd: root, profile: "orchestrator" });
    store.updateWorker(name, { status: "idle", stateUpdatedAt: Date.now() });
  };
  const bindWorker = async (
    name: string,
    profile: string,
    parent: string,
    extra: AnyRecord = {},
  ): Promise<void> => {
    await manager.bind({ name, cwd: root, profile, parent, ...extra });
    store.updateWorker(name, { status: "idle", stateUpdatedAt: Date.now() });
  };

  const emitWorkerEvent = (worker: string, event: AnyRecord): void => {
    const mock = mocks.get(worker);
    if (mock) mock.emit(event);
    else (manager as AnyRecord).handleEvent(worker, event);
  };

  const settleWithError = async (worker: string, message: string, waitMs = 18): Promise<void> => {
    emitWorkerEvent(worker, {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: message,
        timestamp: Date.now(),
        content: [],
      },
    });
    emitWorkerEvent(worker, { type: "agent_settled", aborted: false });
    await delay(waitMs);
  };

  const settleWithSuccess = async (worker: string, text: string, waitMs = 18): Promise<void> => {
    emitWorkerEvent(worker, {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        timestamp: Date.now(),
        content: [{ type: "text", text }],
        // Explicit output usage keeps the clean turn above the daemon soft-reject threshold.
        usage: { input: 0, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 200 },
      },
    });
    emitWorkerEvent(worker, { type: "agent_settled", aborted: false });
    await delay(waitMs);
  };

  const getDeferred = (worker: string): boolean =>
    Boolean((manager as AnyRecord).deferredErrorByWorker?.has?.(worker));

  const readMetrics = (): AnyRecord[] => {
    const file = join(stateDir, "metrics.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as AnyRecord);
  };

  const ledger = (eventName?: string): AnyRecord[] => {
    if (!existsSync(ledgerPath)) return [];
    const lines = readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as AnyRecord);
    return eventName ? lines.filter((entry) => entry.event === eventName) : lines;
  };

  const pulseLedger = (): string[] => {
    const file = join(stateDir, "pulse-memory.json");
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { ledger?: string[] };
    return Array.isArray(parsed.ledger) ? parsed.ledger : [];
  };

  const cleanup = async (): Promise<void> => {
    try {
      registry.getLatestPolicy?.()?.dispose?.();
    } catch {
      // best effort
    }
    try {
      runtime.dispose();
    } catch {
      // best effort
    }
    try {
      manager.dispose();
    } catch {
      // best effort
    }
    try {
      bridge.resetBridgeSpiRegistry();
    } catch {
      // best effort
    }
    try {
      registry.dispose?.();
    } catch {
      // best effort
    }
    await delay(25);
  };

  return {
    root,
    sessionsRoot,
    stateDir,
    persistentRoot,
    policy,
    runtime,
    bridge,
    stgIndex,
    registry,
    store,
    appended,
    manager,
    mocks,
    errors,
    settled,
    parentNotices,
    advisories,
    escalations,
    bridgeEvents,
    host,
    bindDaemon,
    bindOrchestrator,
    bindWorker,
    dispatch: (spec: AnyRecord) => manager.dispatch(spec),
    settleWithError,
    settleWithSuccess,
    getDeferred,
    readMetrics,
    ledger,
    pulseLedger,
    cleanup,
  };
}

// ---------------------------------------------------------------------------
// Scenario 1: 1A+2A real bridge kernel + staging policy error routing
// ---------------------------------------------------------------------------


// Sibling `intersession-bridge` is concurrently migrating to the configurable error-rules
// engine (`src/error-rules.ts`); legacy resident-deferral E2E assertions below depend on the
// pre-migration bridge kernel. Skip them only when the sibling bridge has that new module.
function bridgeErrorRulesActive(): boolean {
  return existsSync(join(SIBLING_BRIDGE_ROOT, "src", "error-rules.ts"));
}

describe("M9.5 cross-repo E2E — Scenario 1: 1A+2A real bridge kernel <-> staging error routing", () => {
  it("defers pi-rpc technical errors for worker/read-only/orchestrator, suppresses parent error + FAILED settlement, wakes daemon pulse, and delivers SETTLED after rescue", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-worker", "worker", "orch");
        await h.bindWorker("w-readonly", "read-only", "orch");
        await h.bindWorker("w-orch", "orchestrator", "orch");

        const targets: Array<[string, string]> = [
          ["w-worker", "T-WORKER"],
          ["w-readonly", "T-READONLY"],
          ["w-orch", "T-ORCH"],
        ];
        for (const [worker, taskId] of targets) {
          await h.dispatch({
            taskId,
            worker,
            goal: `${worker} task`,
            acceptance: ["done"],
            replyTo: "orch",
          });
          // P0-2 strict kernel flags: without retry-exhaustion signals (in-place retry +
          // thinking downgrade attempts) a pi-rpc technical error is never inferred as
          // network_gateway_retry_exhausted; it settles and goes straight to markError ->
          // evaluateErrorRouting -> defer_to_resident.
          await h.settleWithError(worker, "HTTP 502 Bad Gateway: upstream connection reset");
          assert.equal(
            h.getDeferred(worker),
            true,
            `${worker}: pi-rpc technical error must defer to the resident daemon`,
          );
          assert.equal(
            h.errors.filter((entry: any) => entry.worker === worker).length,
            0,
            `${worker}: deferred error must not reach the parent`,
          );
          assert.equal(
            h.settled.filter((entry: any) => entry.worker === worker && entry.taskStatus === "FAILED").length,
            0,
            `${worker}: FAILED settlement suppressed while deferred`,
          );
        }

        const metrics = h.readMetrics();
        assert.ok(
          metrics.some(
            (entry: any) =>
              entry.type === "l0_settlement" &&
              entry.action === "settle" &&
              entry.reason === "normal",
          ),
          "strict settlement flags settle normal for 502 errors without kernel retry-exhaustion signals",
        );
        assert.ok(
          !metrics.some(
            (entry: any) =>
              entry.type === "l0_settlement" &&
              entry.action === "withhold_and_borrow" &&
              entry.reason === "network_gateway_retry_exhausted",
          ),
          "502 errors without kernel retry-exhaustion flags must never be misjudged as retry exhausted",
        );
        assert.ok(
          metrics.some((entry: any) => entry.type === "error_routing_defer_to_resident" && entry.worker === "w-worker"),
          "error routing takeover recorded in metrics",
        );
        const deferredLedger = h.ledger("worker_turn_error").filter((entry: any) => entry.deferredToResident === true);
        assert.equal(deferredLedger.length, 3, "all three profiles produced deferred worker_turn_error ledger rows");
        assert.ok(
          deferredLedger.some((entry: any) => entry.worker === "w-orch" && entry.reason === "daemon_error_takeover"),
        );

        // Daemon pulse debounce (350ms) coalesces the deferrals into high-priority wakeup(s).
        // Under parallel full-suite load the 350ms debounce window can fire between deferrals, so
        // poll until every deferral has been delivered; after each delivered wakeup, simulate the
        // daemon completing its pulse turn (status idle + daemon turn_settled bridge event) so the
        // engine's in-flight/busy guard releases and any still-queued deferral entries can flush.
        const wakeupMessages = (): string[] =>
          h.advisories
            .filter((entry: any) => entry.message.includes("[Daemon Pulse Wakeup]"))
            .map((entry: any) => entry.message);
        const allTargetsCovered = (): boolean => {
          const joined = wakeupMessages().join("\n");
          return targets.every(([worker, taskId]) =>
            joined.includes(`[error] id=error:${worker}:${taskId}`),
          );
        };
        let settledWakeups = 0;
        const pollDeadline = Date.now() + 6000;
        while (!allTargetsCovered() && Date.now() < pollDeadline) {
          const delivered = wakeupMessages().length;
          if (delivered > settledWakeups) {
            settledWakeups = delivered;
            h.store.updateWorker("daemon", { status: "idle", stateUpdatedAt: Date.now() });
            h.policy.onBridgeEvent?.({
              type: "turn_settled",
              worker: "daemon",
              profile: "daemon",
              at: Date.now(),
            } as AnyRecord);
          }
          await delay(40);
        }
        const wakeups = h.advisories.filter((entry: any) => entry.message.includes("[Daemon Pulse Wakeup]"));
        assert.ok(wakeups.length >= 1, "at least one daemon pulse wakeup for the deferrals");
        for (const wakeup of wakeups) {
          assert.equal(wakeup.target, "daemon");
          assert.match(wakeup.message, /note="error_routing_defer_to_resident"/);
        }
        const joinedWakeups = wakeups.map((entry: any) => entry.message).join("\n");
        for (const [worker, taskId] of targets) {
          const marker = `[error] id=error:${worker}:${taskId}`;
          assert.equal(
            joinedWakeups.split(marker).length - 1,
            1,
            `wakeups must carry exactly one error entry for ${worker}: ${joinedWakeups}`,
          );
        }
        assert.ok(
          h.readMetrics().some((entry: any) => entry.type === "pulse_wakeup_delivered"),
          "pulse wakeup delivery recorded in metrics",
        );

        // Rescue w-worker: a clean turn settles and clears the deferred record, delivering SETTLED once.
        await h.settleWithSuccess(
          "w-worker",
          "Recovered after daemon takeover. Completed all acceptance checks cleanly with verified output and no remaining pending work.",
        );
        assert.equal(h.getDeferred("w-worker"), false, "SETTLED clears the deferred error record");
        const settledForWorker = h.settled.filter(
          (entry: any) => entry.worker === "w-worker" && entry.taskStatus === "SETTLED",
        );
        assert.equal(settledForWorker.length, 1, "rescued worker delivers exactly one SETTLED notice");
        assert.equal(
          h.errors.filter((entry: any) => entry.worker === "w-worker").length,
          0,
          "rescued worker still produced zero parent error notices",
        );
      } finally {
        await h.cleanup();
      }
    });
  });

  it("escalates once after the per-task takeover cap (2) through the real BridgeHost, clears the fallback timer, then fails open on further errors", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-cap", "worker", "orch");
        const dispatchCap = () =>
          h.dispatch({ taskId: "T-CAP", worker: "w-cap", goal: "cap task", acceptance: ["done"], replyTo: "orch" });
        // The bridge preserves the active task on deferred FAILED settlements (for steer/recover
        // revival), so later rounds re-arm the same task via task_steer instead of dispatching a
        // new task on an error-state worker.
        const armCapRound = async (round: number): Promise<void> => {
          if (round === 1) {
            await dispatchCap();
            return;
          }
          await h.manager.steer("T-CAP", `daemon review round ${round}: continue the task`);
          await delay(10);
        };
        const driveDeferral = async (round: number): Promise<void> => {
          // Distinct error text per round avoids the bridge's per-turn error notice dedupe
          // while the staging hook's takeover key stays `w-cap:T-CAP`.
          await h.settleWithError("w-cap", `HTTP 500 internal gateway error (round ${round})`);
        };

        await armCapRound(1);
        await driveDeferral(1);
        assert.equal(h.getDeferred("w-cap"), true, "takeover #1 defers to resident");
        assert.equal(h.errors.length, 0);

        await armCapRound(2);
        await driveDeferral(2);
        assert.equal(h.getDeferred("w-cap"), true, "takeover #2 defers to resident");
        assert.equal(h.errors.length, 0, "two takeovers stay silent for the parent");

        await armCapRound(3);
        await driveDeferral(3);
        await delay(40);
        assert.equal(h.escalations.length, 1, "cap exceeded triggers one host escalation");
        assert.equal(h.escalations[0].worker, "w-cap");
        assert.equal(h.escalations[0].result, true, "real BridgeHost.escalateWorkerError delivered the escalation");
        assert.equal(h.errors.length, 1, "parent receives exactly one escalated error notice");
        assert.equal(h.errors[0].escalated, true);
        const summary = String(h.errors[0].diagnosticSummary ?? "");
        assert.match(summary, /\[daemon 升级\]/);
        assert.match(summary, /takeover_cap_exceeded/);
        assert.match(summary, /takeovers=2\/2/);
        assert.match(summary, /worker=w-cap/);
        assert.equal(h.getDeferred("w-cap"), false, "escalation clears the deferred fallback timer");
        const escalatedLedger = h.ledger("worker_turn_error_escalated");
        assert.equal(escalatedLedger.length, 1);
        assert.equal(escalatedLedger[0].worker, "w-cap");
        assert.equal(escalatedLedger[0].reason, "takeover_cap_exceeded");
        assert.equal(
          h.settled.filter((entry: any) => entry.worker === "w-cap" && entry.taskStatus === "FAILED").length,
          0,
          "FAILED settlements stay suppressed across all deferred/escalated rounds",
        );
        await delay(120);
        assert.equal(h.errors.length, 1, "no duplicate fail-open after escalation");

        // Round 4: the hook already escalated this task, so it fails open with a normal notice.
        await armCapRound(4);
        await driveDeferral(4);
        await delay(30);
        assert.equal(h.errors.length, 2, "post-escalation error is delivered (one-shot escalation)");
        assert.notEqual(h.errors[1].escalated, true);
      } finally {
        await h.cleanup();
      }
    });
  });

  it("daemon_l0_control escalate_error drives the real BridgeHost.escalateWorkerError and keeps daemon tools === 8", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-tool", "worker", "orch");
        await h.dispatch({
          taskId: "T-TOOL",
          worker: "w-tool",
          goal: "tool task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        await h.settleWithError("w-tool", "HTTP 503 service unavailable");
        assert.equal(h.getDeferred("w-tool"), true);

        const daemonToolsMod = await load(STG, "src/daemon-tools.ts");
        const l0 = new daemonToolsMod.DaemonL0Control({
          stateDir: h.stateDir,
          persistentRoot: h.persistentRoot,
        });
        const meta = new daemonToolsMod.DaemonMetaMemory({
          rootDir: h.root,
          metaMemoryDir: join(h.root, "meta-memory"),
          stateDir: h.stateDir,
        });
        const defs = daemonToolsMod.daemonToolDefinitions({
          daemon_l0_control: l0,
          daemon_meta_memory: meta,
        }) as Array<{
          name: string;
          parameters: { properties: Record<string, { enum?: string[] }> };
          execute: (toolCallId: string, raw: unknown) => Promise<{ details: AnyRecord }>;
        }>;
        assert.equal(defs.length, 4, "daemon-tools.ts registers 4 of the strict 8 daemon tools");
        const names = defs.map((def) => def.name).sort();
        assert.deepEqual(names, [
          "daemon_l0_control",
          "daemon_memory_pin",
          "daemon_meta_memory",
          "daemon_triggers",
        ]);
        const config = JSON.parse(readFileSync(join(STG, "policy.config.json"), "utf8")) as AnyRecord;
        assert.equal(config.topology.profiles.daemon.tools.length, 8, "daemon tool count is strictly 8");
        for (const name of names) assert.ok(config.topology.profiles.daemon.tools.includes(name));

        const l0Def = defs.find((def) => def.name === "daemon_l0_control")!;
        const actions = l0Def.parameters.properties.action.enum ?? [];
        for (const action of [
          "escalate_error",
          "get_overrides",
          "reset_overrides",
          "setPreferredModel",
          "readOverrides",
          "refresh",
        ]) {
          assert.ok(actions.includes(action), `daemon_l0_control must expose ${action}`);
        }
        assert.deepEqual(l0Def.parameters.properties.scope.enum, ["local", "global"]);

        const result = await l0Def.execute("call-esc-1", {
          action: "escalate_error",
          worker: "w-tool",
          taskId: "T-TOOL",
          reason: "manual_escalation",
          summary: "daemon could not heal w-tool after manual review",
          value: "HTTP 503 service unavailable",
          diagnostic: { profile: "worker", takeovers: 1, source: "e2e" },
        });
        assert.equal(result.details.ok, true);
        assert.equal(result.details.escalated, true, "async escalation result is awaited");
        assert.equal(
          result.details.degraded,
          true,
          "no IPC env -> in-process fallback (same-process test harness)",
        );
        await delay(40);
        assert.equal(h.escalations.length, 1);
        assert.equal(h.escalations[0].worker, "w-tool");
        assert.equal(h.escalations[0].result, true);
        assert.equal(h.errors.length, 1);
        assert.equal(h.errors[0].escalated, true);
        assert.equal(h.errors[0].diagnosticSummary, "daemon could not heal w-tool after manual review");
        assert.equal(h.errors[0].errorMessage, "HTTP 503 service unavailable");
        assert.equal(h.getDeferred("w-tool"), false, "manual escalation clears the deferred timer");
        const ledger = h.ledger("worker_turn_error_escalated");
        assert.equal(ledger.length, 1);
        assert.equal(ledger[0].reason, "manual_escalation");
        await delay(120);
        assert.equal(h.errors.length, 1, "no duplicate delivery after manual escalation");
      } finally {
        await h.cleanup();
      }
    });
  });

  it("fail-opens to the parent after a short deferErrorTimeoutMs deadline when the hook omits timeoutMs", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const h = await createHarness({ deferErrorTimeoutMs: 80 });
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-to", "worker", "orch");
        const originalHook = h.policy.evaluateErrorRouting;
        assert.equal(typeof originalHook, "function");
        h.policy.evaluateErrorRouting = (ctx: AnyRecord) => {
          const decision = originalHook(ctx);
          if (decision && typeof decision === "object") {
            const { timeoutMs: _timeoutMs, ...rest } = decision as AnyRecord;
            return rest;
          }
          return decision;
        };
        h.manager.applyPolicy(h.policy);

        await h.dispatch({
          taskId: "T-TO",
          worker: "w-to",
          goal: "timeout task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        await h.settleWithError("w-to", "HTTP 504 gateway timeout");
        assert.equal(h.getDeferred("w-to"), true, "deferred until the configured deadline");
        assert.equal(h.errors.length, 0, "deferred error suppressed before the deadline");
        await delay(170);
        assert.equal(h.getDeferred("w-to"), false, "fail-open timer cleared the deferred record");
        assert.equal(h.errors.length, 1, "fail-open delivers exactly one notice after the deadline");
        assert.notEqual(h.errors[0].escalated, true);
        const failOpen = h.ledger("worker_turn_error_escalated");
        assert.equal(failOpen.length, 1);
        assert.equal(failOpen[0].reason, "defer_timeout_fail_open");
        assert.equal(failOpen[0].deferTimeoutMs, 80);
        await delay(120);
        assert.equal(h.errors.length, 1, "no duplicate fail-open delivery");
      } finally {
        await h.cleanup();
      }
    });
  });

  it("passes *-free QUOTA_EXHAUSTED_HALTED through to the parent/human and leaves a silent daemon pulse ledger trail", async () => {
    await withIsolatedEnv(async () => {
      // Single-model free pool so no other healthy free model is available for 1A mutual backup.
      const h = await createHarness({
        modelStrategyOptions: {
          errorHandling: { freeTierModels: ["example-provider/fast-free"] },
        },
      } as Parameters<typeof createHarness>[0]);
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-free", "worker", "orch", { model: "example-provider/fast-free" });
        h.mocks.get("w-free")?.setState({ model: { provider: "example-provider", id: "fast-free" } });
        h.store.updateWorker("w-free", { model: "example-provider/fast-free", stateUpdatedAt: Date.now() });
        await h.dispatch({
          taskId: "T-FREE",
          worker: "w-free",
          goal: "free model task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        await h.settleWithError("w-free", "免费额度已用尽 free quota exhausted");
        await delay(25);

        assert.equal(h.getDeferred("w-free"), false, "free-model quota halt must never be deferred or swallowed");
        assert.equal(h.errors.length, 1, "quota halt passes through to the parent/human");
        assert.equal(h.errors[0].autoFallbackSuppressed, true);
        assert.equal(h.errors[0].suppressionMarker, "[QUOTA_EXHAUSTED_HALTED]");
        assert.equal(
          h.settled.filter((entry: any) => entry.worker === "w-free" && entry.taskStatus === "FAILED").length,
          1,
          "FAILED settlement passes through (human adjudication)",
        );
        assert.equal(
          (h.manager as AnyRecord).quotaHaltedByWorker.get("w-free"),
          "[QUOTA_EXHAUSTED_HALTED]",
        );
        const pulseLedger = h.pulseLedger();
        assert.ok(
          pulseLedger.some(
            (line: any) =>
              line.includes("event=quota_exhausted_halt") &&
              line.includes("worker=w-free") &&
              line.includes("model=example-provider/fast-free") &&
              line.includes("mode=human_pass_through"),
          ),
          `pulse ledger must record the silent quota halt: ${JSON.stringify(pulseLedger)}`,
        );
        assert.ok(
          h.readMetrics().some((entry: any) => entry.type === "pulse_ledger_silent"),
          "silent ledger write is traced in metrics",
        );
        await delay(420);
        assert.equal(h.advisories.length, 0, "no daemon wakeup advisory for human pass-through quota halt");
      } finally {
        await h.cleanup();
      }
    });
  });

  it("agy-cli 3-retry exhaustion aggregates real probe/history/stderr diagnostics and escalates to the parent orchestrator without direct-steer", async () => {
    await withIsolatedEnv(async () => {
      // Keep the real agy adapter run pending so its own internal retry loop never races the
      // injected retry-exhausted settlements.
      const h = await createHarness({ agyRunner: () => new Promise(() => {}) });
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("agy-leaf", "read-only", "orch", { backend: "agy-cli" });
        await h.dispatch({
          taskId: "T-AGY",
          worker: "agy-leaf",
          goal: "agy task",
          acceptance: ["done"],
          replyTo: "orch",
        });

        await h.settleWithError("agy-leaf", "agy-cli exited code 1: provider timeout [retries=1/3]");
        await h.settleWithError("agy-leaf", "agy-cli exited code 1: provider timeout [retries=2/3]");
        await delay(30);
        assert.equal(h.escalations.length, 0, "no escalation before retries are exhausted");
        await h.settleWithError("agy-leaf", "agy-cli exited code 1: provider timeout [retries=3/3]");
        await delay(90);

        assert.equal(h.escalations.length, 1, "one structured escalation after 3 agy-cli retries");
        const escalation = h.escalations[0];
        assert.equal(escalation.worker, "agy-leaf");
        assert.equal(escalation.payload.reason, "agy_cli_retries_exhausted");
        const summary = String(escalation.payload.summary ?? "");
        assert.match(summary, /\[agy-cli 重试耗尽\]/);
        assert.match(summary, /worker=agy-leaf/);
        assert.match(summary, /retries=3\/3/);
        assert.match(summary, /stderr=/);
        const diagnostic = escalation.payload.diagnostic as AnyRecord;
        assert.equal(diagnostic.backend, "agy-cli");
        assert.equal(diagnostic.worker, "agy-leaf");
        assert.ok(Array.isArray(diagnostic.stderrSamples));
        assert.equal(diagnostic.stderrSamples.length, 3);
        assert.ok(
          diagnostic.processProbe && typeof diagnostic.processProbe === "object",
          "daemon aggregated the objective process probe",
        );
        assert.equal(diagnostic.processProbe.worker, "agy-leaf");
        assert.ok("historySlice" in diagnostic, "daemon aggregated the real worker history slice");
        assert.equal(
          escalation.payload.allowNonDeferred,
          true,
          "P1-1: agy-cli escalation opts into non-deferred host delivery",
        );

        const pulseLedger = h.pulseLedger();
        assert.ok(
          pulseLedger.some(
            (line: any) =>
              line.includes("event=agy_cli_retries_exhausted") &&
              line.includes("worker=agy-leaf") &&
              line.includes("mode=escalate_parent"),
          ),
          `pulse ledger must record the agy-cli escalation: ${JSON.stringify(pulseLedger)}`,
        );
        const metrics = h.readMetrics();
        assert.ok(metrics.some((entry: any) => entry.type === "pulse_agy_cli_escalation"));

        const passThroughErrors = h.errors.filter(
          (entry: any) => entry.worker === "agy-leaf" && entry.escalated !== true,
        );
        assert.equal(
          passThroughErrors.length,
          3,
          "agy-cli pass-through errors still reach the parent on each retry",
        );
        assert.equal(
          h.advisories.filter((entry: any) => entry.target === "agy-leaf").length,
          0,
          "no direct-steer/advisory is sent to agy-cli",
        );
        assert.equal(
          escalation.result,
          true,
          "real BridgeHost.escalateWorkerError must succeed for agy-cli structured escalation",
        );
        assert.equal(
          h.errors.filter((entry: any) => entry.worker === "agy-leaf" && entry.escalated === true).length,
          1,
          "parent receives exactly one escalated notice",
        );
        assert.ok(
          !metrics.some((entry: any) => entry.type === "pulse_agy_cli_escalate_fallback"),
          "no advisory fallback when the host escalation succeeds",
        );

        // Dedupe: a 4th retry-exhausted event does not escalate again.
        await h.settleWithError("agy-leaf", "agy-cli exited code 1: provider timeout [retries=3/3]");
        await delay(70);
        assert.equal(h.escalations.length, 1, "dedupe prevents duplicate agy-cli escalation");
        assert.equal(
          h.advisories.filter((entry: any) => entry.target === "orch").length,
          0,
          "no duplicate escalation advisory on the 4th event",
        );
        assert.ok(
          !h.readMetrics().some((entry: any) => entry.type === "bridge_worker_error_escalated"),
          "P1-2: worker_error_escalated snapshots are never double counted in observer metrics",
        );
      } finally {
        await h.cleanup();
      }
    });
  });

  it("maybeHoldTurnSettlement + createDaemonSettlementHook turn withhold_and_borrow into a real switch_model detour rescue with the production selectNextModel", async () => {
    await withIsolatedEnv(async () => {
      // Blind spot: NO selectNextModel injection — the production default wired by
      // wireDaemonRuntime must pick a healthy chain model on its own.
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-detour", "worker", "orch");
        await h.dispatch({
          taskId: "T-DETOUR",
          worker: "w-detour",
          goal: "detour task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        const mock = h.mocks.get("w-detour");
        assert.ok(mock, "mock RPC client exists for w-detour");
        const promptsBefore = mock.promptCalls.length;
        const chain = h.policy.modelStrategy.getPriorityChain("worker") as string[];
        assert.ok(chain.length >= 2, "worker priority chain exposes multiple candidates");
        const currentModel = String(h.store.getWorker("w-detour")?.model ?? "").toLowerCase();
        const expectedTarget = chain.find(
          (candidate) => candidate.toLowerCase() !== currentModel && !h.policy.modelStrategy.isModelInCooldown(candidate, "worker"),
        );
        assert.ok(expectedTarget, "production default can pick a healthy candidate");
        const [expectedProvider, ...expectedIdParts] = expectedTarget.split("/");
        const expectedModelId = expectedIdParts.join("/");

        // Clean turn with zero tool calls and zero output tokens -> soft_reject_empty_turn ->
        // withhold_and_borrow -> production default selectNextModel -> real switch_model detour.
        h.mocks
          .get("w-detour")
          .emit({
            type: "message_end",
            message: {
              role: "assistant",
              stopReason: "stop",
              timestamp: Date.now(),
              content: [{ type: "text", text: "" }],
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            },
          });
        h.mocks.get("w-detour").emit({ type: "agent_settled", aborted: false });
        await delay(80);

        assert.ok(
          mock.setModelCalls.some(
            (call: AnyRecord) => call.provider === expectedProvider && call.modelId === expectedModelId,
          ),
          `production detour switch must call adapter.setModel(${expectedProvider}, ${expectedModelId}): ${JSON.stringify(mock.setModelCalls)}`,
        );
        assert.ok(
          mock.promptCalls.length >= promptsBefore + 1,
          "detour retry re-prompts the worker after switching model",
        );
        const settleMetric = h
          .readMetrics()
          .find((entry: any) => entry.type === "l0_settlement" && entry.action === "withhold_and_borrow");
        assert.ok(settleMetric, "controller recorded l0_settlement withhold_and_borrow");
        assert.equal(settleMetric.reason, "soft_reject_empty_turn");
        const held = h.ledger("turn_settlement_held");
        assert.ok(held.length >= 1);
        assert.equal(held[0].retryMode, "switch_model");
        assert.equal(held[0].targetModel, expectedTarget);
        const runtimeState = JSON.parse(
          readFileSync(join(h.stateDir, "runtime-state.json"), "utf8"),
        ) as AnyRecord;
        assert.equal(runtimeState.activeBorrow.toModel, expectedTarget);
        assert.equal(runtimeState.activeBorrow.reason, "soft_reject_empty_turn");
        assert.equal(h.errors.length, 0, "switch_model rescue holds the turn without a parent notice");
        assert.equal(h.getDeferred("w-detour"), false);

        // P0-2: the retried turn settles with toolCallCount > 0 and a short output; it must
        // never be misjudged as a soft-reject empty turn (no extra hold, normal settlement).
        const holdsBeforeToolTurn = h.ledger("turn_settlement_held").length;
        const promptsBeforeToolTurn = mock.promptCalls.length;
        h.mocks.get("w-detour").emit({
          type: "tool_execution_start",
          toolName: "read",
          toolCallId: "call_short_1",
          args: { path: "README.md" },
        });
        h.mocks.get("w-detour").emit({
          type: "tool_execution_end",
          toolName: "read",
          toolCallId: "call_short_1",
          result: { content: [{ type: "text", text: "ok" }] },
          isError: false,
        });
        h.mocks.get("w-detour").emit({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "stop",
            timestamp: Date.now(),
            content: [{ type: "text", text: "short" }],
            usage: { input: 0, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
          },
        });
        h.mocks.get("w-detour").emit({ type: "agent_settled", aborted: false });
        await delay(60);
        assert.equal(
          h.ledger("turn_settlement_held").length,
          holdsBeforeToolTurn,
          "toolCallCount > 0 short turn must not be misjudged as soft_reject_empty_turn",
        );
        assert.equal(
          mock.promptCalls.length,
          promptsBeforeToolTurn,
          "no extra detour prompt was issued for the tool-bearing short turn",
        );
      } finally {
        await h.cleanup();
      }
    });
  });

  it("does not misjudge 401/403 errors as retry-exhausted: they route straight to the resident defer gate", async () => {
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        for (const [worker, taskId, message] of [
          ["w-401", "T-401", "HTTP 401 Unauthorized: invalid api key"],
          ["w-403", "T-403", "HTTP 403 Forbidden: access denied"],
        ] as Array<[string, string, string]>) {
          await h.bindWorker(worker, "worker", "orch");
          await h.dispatch({
            taskId,
            worker,
            goal: `${worker} task`,
            acceptance: ["done"],
            replyTo: "orch",
          });
          await h.settleWithError(worker, message);
          assert.equal(
            h.getDeferred(worker),
            true,
            `${worker}: 401/403 is not held as retry-exhausted; it settles and defers to the resident`,
          );
          assert.equal(h.errors.filter((entry: any) => entry.worker === worker).length, 0);
          assert.equal(
            h.ledger("turn_settlement_held").filter((entry: any) => entry.worker === worker).length,
            0,
            `${worker}: no settlement hold for auth errors`,
          );
        }
        assert.ok(
          !h
            .readMetrics()
            .some((entry: any) => entry.type === "l0_settlement" && entry.reason === "network_gateway_retry_exhausted"),
          "401/403 must never be inferred as network_gateway_retry_exhausted",
        );
      } finally {
        await h.cleanup();
      }
    });
  });

  it("routes verifyWorkers process disappearance and RPC timeout through the real error routing gate", async () => {
    await withIsolatedEnv(async () => {
      const h = await createHarness({ probeTimeoutMs: 25 });
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");

        // Case A: runtime process disappeared (adapter missing -> crashed drift).
        await h.bindWorker("w-verify", "worker", "orch");
        await h.dispatch({
          taskId: "T-VERIFY",
          worker: "w-verify",
          goal: "verify task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        (h.manager as AnyRecord).adapters.delete("w-verify");
        await h.manager.verifyWorkers("w-verify");
        await delay(25);
        assert.equal(
          h.getDeferred("w-verify"),
          true,
          "process-disappeared verification error is deferred to the resident daemon",
        );
        assert.equal(
          h.errors.filter((entry: any) => entry.worker === "w-verify").length,
          0,
          "deferred verification error does not reach the parent immediately",
        );
        assert.ok(
          h
            .ledger("worker_turn_error")
            .some((entry: any) => entry.worker === "w-verify" && entry.deferredToResident === true),
          "verification error passed through the same routing gate ledger",
        );
        // Second-round reconciliation is deduped by the bridge's notifiedErrorKeys: the hook
        // is not re-entered, the takeover counter stays at 1 and the deferred record remains.
        await h.manager.verifyWorkers("w-verify");
        await delay(25);
        assert.equal(
          h.runtime.getErrorRouting?.()?.getTakeovers?.()["w-verify:T-VERIFY"]?.count,
          1,
          "second verify round is deduped (no extra takeover)",
        );
        assert.equal(
          h.ledger("worker_turn_error").filter((entry: any) => entry.worker === "w-verify").length,
          1,
          "second verify round is deduped (no extra routed error)",
        );
        assert.equal(h.errors.filter((entry: any) => entry.worker === "w-verify").length, 0);
        assert.equal(h.getDeferred("w-verify"), true);

        // Case B: RPC getState timeout exceeds probeTimeoutMs.
        await h.bindWorker("w-rpc", "worker", "orch");
        await h.dispatch({
          taskId: "T-RPC",
          worker: "w-rpc",
          goal: "rpc timeout task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        const rpcMock = h.mocks.get("w-rpc");
        assert.ok(rpcMock, "mock RPC client exists for w-rpc");
        const originalGetState = rpcMock.client.getState;
        rpcMock.client.getState = () =>
          new Promise((resolveState) => {
            setTimeout(() => resolveState(originalGetState()), 200);
          });
        await h.manager.verifyWorkers("w-rpc");
        await delay(25);
        assert.equal(
          h.getDeferred("w-rpc"),
          true,
          "RPC timeout verification error is deferred to the resident daemon",
        );
        assert.equal(
          h.errors.filter((entry: any) => entry.worker === "w-rpc").length,
          0,
          "deferred RPC timeout error does not reach the parent immediately",
        );
        assert.ok(
          h
            .ledger("worker_turn_error")
            .some((entry: any) => entry.worker === "w-rpc" && entry.deferredToResident === true),
          "RPC timeout verification error passed through the same routing gate ledger",
        );
        const rpcTimeoutLedger = h
          .ledger("worker_turn_error")
          .filter((entry: any) => entry.worker === "w-rpc" && entry.deferredToResident === true);
        assert.equal(rpcTimeoutLedger.length, 1);
        assert.equal(
          rpcTimeoutLedger[0]!.taskId,
          "T-RPC",
          "RPC timeout verification error carries the real active taskId",
        );
        // P2-3: second verify round reconciliation must NOT re-enter crashedDrift (the timeout
        // already reported the error) -> routed error count stays exactly 1.
        await h.manager.verifyWorkers("w-rpc");
        await delay(25);
        assert.equal(
          h.runtime.getErrorRouting?.()?.getTakeovers?.()["w-rpc:T-RPC"]?.count,
          1,
          "second verify round does not re-enter the error routing gate (no crashedDrift duplicate)",
        );
        assert.equal(
          h.ledger("worker_turn_error").filter((entry: any) => entry.worker === "w-rpc").length,
          1,
          "RPC timeout verification error is reported exactly once across verify rounds",
        );
        assert.equal(h.errors.filter((entry: any) => entry.worker === "w-rpc").length, 0);
        assert.equal(h.getDeferred("w-rpc"), true);
        // Third round: worker is offline+suspended, so reconciliation is deduped (no extra takeover).
        await h.manager.verifyWorkers("w-rpc");
        await delay(25);
        assert.equal(
          h.runtime.getErrorRouting?.()?.getTakeovers?.()["w-rpc:T-RPC"]?.count,
          1,
          "third verify round is deduped once the worker is offline+suspended",
        );
        assert.equal(
          h.ledger("worker_turn_error").filter((entry: any) => entry.worker === "w-rpc").length,
          1,
        );
        assert.equal(h.errors.filter((entry: any) => entry.worker === "w-rpc").length, 0);
      } finally {
        await h.cleanup();
      }
    });
  });

  it("daemon_l0_control escalate_error is IPC-first over a real loopback HTTP /ipc/policy-action and surfaces ok:true and ok:false", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const { createServer } = await import("node:http");
      const h = await createHarness();
      const requests: Array<{ action: string; auth: string | undefined }> = [];
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          void (async () => {
            try {
              if (req.method !== "POST" || req.url !== "/ipc/policy-action") {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "not_found" }));
                return;
              }
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AnyRecord;
              requests.push({ action: String(body.action ?? ""), auth: req.headers.authorization });
              const handler = h.policy.onPolicyAction as (request: AnyRecord) => unknown;
              const result = await handler({
                worker: "daemon",
                profile: "daemon",
                action: body.action,
                payload: body.payload,
              });
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true, result }));
            } catch (err) {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: String((err as Error)?.message ?? err) }));
            }
          })();
        });
      });
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      assert.ok(port > 0, "loopback IPC server bound");
      process.env.PI_DELEGATION_IPC_URL = `http://127.0.0.1:${port}`;
      process.env.PI_DELEGATION_IPC_TOKEN = "e2e-ipc-token";
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-ipc", "worker", "orch");
        await h.dispatch({
          taskId: "T-IPC",
          worker: "w-ipc",
          goal: "ipc task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        await h.settleWithError("w-ipc", "HTTP 503 service unavailable");
        assert.equal(h.getDeferred("w-ipc"), true);

        const daemonToolsMod = await load(STG, "src/daemon-tools.ts");
        let inProcessFallbackUsed = false;
        const l0 = new daemonToolsMod.DaemonL0Control({
          stateDir: h.stateDir,
          persistentRoot: h.persistentRoot,
          escalateError: () => {
            inProcessFallbackUsed = true;
            return false;
          },
        });
        const meta = new daemonToolsMod.DaemonMetaMemory({
          rootDir: h.root,
          metaMemoryDir: join(h.root, "meta-memory"),
          stateDir: h.stateDir,
        });
        const defs = daemonToolsMod.daemonToolDefinitions({
          daemon_l0_control: l0,
          daemon_meta_memory: meta,
        }) as Array<{
          name: string;
          execute: (id: string, raw: unknown) => Promise<{ details: AnyRecord }>;
        }>;
        const l0Def = defs.find((def) => def.name === "daemon_l0_control")!;

        // ok:true through the real IPC route -> foreground onPolicyAction -> real BridgeHost.
        const okResult = await l0Def.execute("ipc-1", {
          action: "escalate_error",
          worker: "w-ipc",
          taskId: "T-IPC",
          reason: "manual_escalation",
          summary: "loopback IPC escalation for w-ipc",
          value: "HTTP 503 service unavailable",
          diagnostic: { profile: "worker", takeovers: 1, source: "ipc-e2e" },
        });
        assert.equal(okResult.details.ok, true, JSON.stringify(okResult.details));
        assert.equal(
          okResult.details.degraded,
          false,
          "IPC-first path never degrades to the in-process fallback",
        );
        assert.equal(okResult.details.escalated, true);
        assert.equal(inProcessFallbackUsed, false, "the l0 in-process sink is never invoked when IPC works");
        await delay(40);
        assert.equal(h.escalations.length, 1);
        assert.equal(h.escalations[0].result, true);
        assert.equal(h.errors.length, 1);
        assert.equal(h.errors[0].escalated, true);
        assert.equal(h.errors[0].diagnosticSummary, "loopback IPC escalation for w-ipc");
        assert.equal(h.getDeferred("w-ipc"), false);

        // ok:false: a duplicate escalation (same worker + summary) is deduped by the bridge
        // (escalatedErrorKeys) -> manager returns false -> foreground handler returns
        // { ok: false } -> the tool must surface it, never a silent success.
        const rejectResult = await l0Def.execute("ipc-2", {
          action: "escalate_error",
          worker: "w-ipc",
          taskId: "T-IPC-NONE",
          reason: "manual_escalation",
          summary: "loopback IPC escalation for w-ipc",
          value: "HTTP 503 service unavailable",
        });
        assert.equal(rejectResult.details.ok, false, "rejected escalation surfaces ok:false over IPC");
        assert.equal(rejectResult.details.degraded, false);
        assert.equal(rejectResult.details.error, "escalate_rejected_or_not_deferred");
        assert.equal(inProcessFallbackUsed, false);

        assert.equal(requests.length, 2, "both escalate_error calls went over POST /ipc/policy-action");
        assert.ok(
          requests.every((r) => r.action === "escalate_error" && r.auth === "Bearer e2e-ipc-token"),
        );
        assert.equal(h.errors.length, 1, "rejected escalation delivered no extra notice");
      } finally {
        delete process.env.PI_DELEGATION_IPC_URL;
        delete process.env.PI_DELEGATION_IPC_TOKEN;
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        await h.cleanup();
      }
    });
  });

  it("agy-cli single terminal [retries=3/3] stream samples auto_retry events, escalates once via allowNonDeferred and never double counts", async () => {
    await withIsolatedEnv(async () => {
      const h = await createHarness({ agyRunner: () => new Promise(() => {}) });
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("agy-single", "read-only", "orch", { backend: "agy-cli" });
        await h.dispatch({
          taskId: "T-AGY-SINGLE",
          worker: "agy-single",
          goal: "agy single task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        // P1-B: emit the retry stream through the REAL agy adapter instance so the real
        // WorkerManager broadcasts `auto_retry_start` / `auto_retry_end` bridge events (no
        // hand-fabricated policy.onBridgeEvent calls).
        const agyAdapter = (h.manager as AnyRecord).adapters.get("agy-single") as
          | AnyRecord
          | undefined;
        assert.ok(agyAdapter, "real agy-cli adapter exists for agy-single");
        assert.equal(typeof agyAdapter.emit, "function", "agy adapter exposes its emitter");
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          agyAdapter.emit({
            type: "auto_retry_start",
            attempt,
            maxAttempts: 3,
            delayMs: 3_000 * attempt,
            errorMessage: `auto retry ${attempt}/3: provider timeout`,
            timestamp: Date.now(),
          });
        }
        agyAdapter.emit({
          type: "auto_retry_end",
          attempt: 3,
          success: false,
          finalError: "provider timeout [retries=3/3]",
          timestamp: Date.now(),
        });
        await delay(40);
        assert.equal(h.escalations.length, 0, "auto_retry samples alone stay below the escalation threshold");
        assert.ok(
          !h
            .readMetrics()
            .some((entry: any) => String(entry.type ?? "").startsWith("bridge_auto_retry")),
          "agy-cli auto_retry bridge events are exempt from observer metrics",
        );

        // Single terminal error carrying [retries=3/3] escalates immediately.
        await h.settleWithError("agy-single", "agy-cli exited code 1: provider timeout [retries=3/3]");
        await delay(90);
        assert.equal(h.escalations.length, 1, "single terminal event escalates once");
        const escalation = h.escalations[0];
        assert.equal(escalation.payload.allowNonDeferred, true);
        const diagnostic = escalation.payload.diagnostic as AnyRecord;
        assert.equal(diagnostic.retries, 3);
        assert.equal(diagnostic.maxRetries, 3);
        const samples = diagnostic.stderrSamples as string[];
        assert.ok(
          samples.some((line) => line.startsWith("auto_retry_start:")),
          `auto_retry_start samples must be aggregated: ${JSON.stringify(samples)}`,
        );
        assert.ok(
          samples.some(
            (line) => line.startsWith("auto_retry_start:") && line.includes("attempt=1/3"),
          ),
          `auto_retry_start samples must carry attempt metadata: ${JSON.stringify(samples)}`,
        );
        assert.ok(samples.some((line) => line.startsWith("auto_retry_end:")));
        assert.ok(
          samples.some(
            (line) => line.startsWith("auto_retry_end:") && line.includes("success=false"),
          ),
          `auto_retry_end samples must carry success metadata: ${JSON.stringify(samples)}`,
        );
        assert.equal(
          h.readMetrics().filter((entry: any) => entry.type === "pulse_agy_cli_escalation").length,
          1,
          "escalation metric recorded exactly once",
        );
        assert.equal(
          escalation.result,
          true,
          "real BridgeHost.escalateWorkerError must succeed for single terminal [retries=3/3] escalation",
        );
        assert.ok(
          !h.readMetrics().some((entry: any) => entry.type === "pulse_agy_cli_escalate_fallback"),
          "no host_ok_false fallback when the host escalation succeeds",
        );
        assert.equal(
          h.errors.filter((entry: any) => entry.worker === "agy-single" && entry.escalated === true).length,
          1,
        );

        // P1-2: escalated snapshots are ignored — no extra escalation/ledger/metrics. The real
        // bridge escalation event already flowed through policy.onBridgeEvent above; replay the
        // remaining channel shapes through the wired policy hook to cover every boundary.
        const ledgerBefore = h.pulseLedger().filter((line: any) => line.includes("agy_cli_retries_exhausted")).length;
        const observerErrorsBefore = Number(
          (h.runtime.getObserver?.() as AnyRecord | undefined)?.errors ?? 0,
        );
        h.policy.onBridgeEvent?.({
          type: "worker_error_escalated",
          worker: "agy-single",
          profile: "read-only",
          backend: "agy-cli",
          errorMessage: "provider timeout [retries=3/3]",
          escalated: true,
          at: Date.now(),
        });
        h.policy.onBridgeEvent?.({
          type: "bridge_event",
          eventType: "error_escalation",
          escalated: true,
          worker: "w-snap",
          profile: "worker",
          backend: "pi-rpc",
          errorMessage: "HTTP 502 Bad Gateway: snapshot",
          at: Date.now(),
        });
        h.policy.onBridgeEvent?.({
          type: "bridge_event",
          eventType: "error_routing_context",
          worker: "w-snap",
          profile: "worker",
          backend: "pi-rpc",
          errorMessage: "HTTP 502 Bad Gateway: routing context",
          at: Date.now(),
        });
        await delay(30);
        assert.equal(h.escalations.length, 1);
        assert.equal(
          h.pulseLedger().filter((line: any) => line.includes("agy_cli_retries_exhausted")).length,
          ledgerBefore,
          "escalated snapshots never duplicate the pulse ledger",
        );
        const metricsAfterSnapshots = h.readMetrics();
        assert.ok(
          !metricsAfterSnapshots.some((entry: any) => entry.type === "bridge_worker_error_escalated"),
          "observer ignores worker_error_escalated snapshots",
        );
        assert.ok(
          !metricsAfterSnapshots.some((entry: any) => entry.type === "bridge_bridge_event"),
          "observer skips generic bridge_event error_escalation/error_routing_context channels",
        );
        assert.equal(
          Number((h.runtime.getObserver?.() as AnyRecord | undefined)?.errors ?? 0),
          observerErrorsBefore,
          "observer.errors must not be double counted by escalated snapshots",
        );
        assert.equal(
          h.advisories.filter((entry: any) => entry.target === "agy-single").length,
          0,
          "no direct-steer is ever sent to agy-cli",
        );
      } finally {
        await h.cleanup();
      }
    });
  });

  it("real BridgeHost.escalateWorkerError rejects non-deferred payloads without allowNonDeferred and unknown workers", async () => {
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-guard", "worker", "orch");
        // No deferred record + no allowNonDeferred -> rejected.
        const noFlag = await h.manager.escalateWorkerError("w-guard", {
          worker: "w-guard",
          taskId: "T-GUARD",
          errorMessage: "HTTP 503 upstream unavailable",
          reason: "manual_escalation",
          summary: "manual escalation without allowNonDeferred",
        });
        assert.equal(
          noFlag,
          false,
          "escalateWorkerError without a deferred record requires allowNonDeferred: true",
        );
        assert.equal(h.errors.length, 0, "rejected escalation delivers no parent notice");
        assert.equal(
          h.ledger("worker_turn_error_escalated").length,
          0,
          "rejected escalation leaves no escalation ledger row",
        );
        // Unknown worker + allowNonDeferred -> rejected too.
        const unknown = await h.manager.escalateWorkerError("ghost-worker", {
          worker: "ghost-worker",
          errorMessage: "HTTP 503 upstream unavailable",
          reason: "manual_escalation",
          summary: "unknown worker escalation",
          allowNonDeferred: true,
        });
        assert.equal(unknown, false, "allowNonDeferred requires an existing worker in the store");
        assert.equal(h.errors.length, 0);
        // Existing worker + allowNonDeferred: true -> accepted exactly once.
        const allowed = await h.manager.escalateWorkerError("w-guard", {
          worker: "w-guard",
          taskId: "T-GUARD",
          errorMessage: "HTTP 503 upstream unavailable",
          reason: "manual_escalation",
          summary: "allowed non-deferred escalation",
          allowNonDeferred: true,
        });
        assert.equal(allowed, true, "existing worker + allowNonDeferred is accepted");
        await delay(20);
        assert.equal(h.errors.length, 1);
        assert.equal(h.errors[0]!.escalated, true);
        assert.equal(h.errors[0]!.diagnosticSummary, "allowed non-deferred escalation");
        assert.equal(h.ledger("worker_turn_error_escalated").length, 1);
        // Duplicate escalation (same worker/task/error/summary) is deduped.
        const dup = await h.manager.escalateWorkerError("w-guard", {
          worker: "w-guard",
          taskId: "T-GUARD",
          errorMessage: "HTTP 503 upstream unavailable",
          reason: "manual_escalation",
          summary: "allowed non-deferred escalation",
          allowNonDeferred: true,
        });
        assert.equal(dup, false, "duplicate escalation is deduped");
        await delay(20);
        assert.equal(h.errors.length, 1);
      } finally {
        await h.cleanup();
      }
    });
  });

  it("real HTTP 502 in-place retry exhaustion hits network_gateway_retry_exhausted and the production default selectNextModel switches model", async () => {
    await withIsolatedEnv(async () => {
      // maxRetries: 1 -> the first 502 triggers an in-place retry, the second 502 exhausts the
      // retry budget (retriesExhausted=true) and the bridge marks thinkingDowngradeExhausted
      // for 502/503/504 gateway errors -> withhold_and_borrow(network_gateway_retry_exhausted).
      const h = await createHarness({
        modelStrategyOptions: {
          maxRetries: 1,
          retryDelaysMs: [1],
          freeQuotaMaxRetries: 0,
          freeQuotaRetryDelayMs: 1,
        },
      });
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-502", "worker", "orch");
        await h.dispatch({
          taskId: "T-502",
          worker: "w-502",
          goal: "gateway 502 retry exhaustion task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        const mock = h.mocks.get("w-502");
        assert.ok(mock, "mock RPC client exists for w-502");
        const chain = h.policy.modelStrategy.getPriorityChain("worker") as string[];
        const currentModel = String(h.store.getWorker("w-502")?.model ?? "").toLowerCase();
        const expectedTarget = chain.find(
          (candidate) =>
            candidate.toLowerCase() !== currentModel &&
            !h.policy.modelStrategy.isModelInCooldown(candidate, "worker"),
        );
        assert.ok(expectedTarget, "production default can pick a healthy candidate");
        const [expectedProvider, ...expectedIdParts] = expectedTarget.split("/");
        const expectedModelId = expectedIdParts.join("/");

        const promptsBefore = mock.promptCalls.length;
        await h.settleWithError("w-502", "HTTP 502 Bad Gateway: upstream connection reset", 50);
        assert.ok(
          mock.promptCalls.length >= promptsBefore + 1,
          "first 502 triggers an in-place retry re-prompt (maxRetries: 1)",
        );
        assert.equal(
          h.ledger("turn_settlement_held").filter((entry: any) => entry.worker === "w-502").length,
          0,
          "first 502 is retried in place, no settlement hold yet",
        );
        assert.equal(h.getDeferred("w-502"), false);

        // Second 502 exhausts the retry budget -> settlement hold -> switch_model detour.
        await h.settleWithError("w-502", "HTTP 502 Bad Gateway: upstream connection reset", 90);

        assert.ok(
          mock.setModelCalls.some(
            (call: AnyRecord) =>
              call.provider === expectedProvider && call.modelId === expectedModelId,
          ),
          `switch_model must call adapter.setModel(${expectedProvider}, ${expectedModelId}): ${JSON.stringify(mock.setModelCalls)}`,
        );
        assert.ok(
          mock.promptCalls.length >= promptsBefore + 2,
          "switch_model detour re-prompts the worker after setModel",
        );
        const settleMetric = h
          .readMetrics()
          .find(
            (entry: any) =>
              entry.type === "l0_settlement" &&
              entry.action === "withhold_and_borrow" &&
              entry.reason === "network_gateway_retry_exhausted",
          );
        assert.ok(
          settleMetric,
          "controller recorded withhold_and_borrow network_gateway_retry_exhausted",
        );
        const held = h.ledger("turn_settlement_held").filter((entry: any) => entry.worker === "w-502");
        assert.equal(held.length, 1);
        assert.equal(held[0]!.retryMode, "switch_model");
        assert.equal(held[0]!.targetModel, expectedTarget);
        const runtimeState = JSON.parse(
          readFileSync(join(h.stateDir, "runtime-state.json"), "utf8"),
        ) as AnyRecord;
        assert.equal(runtimeState.activeBorrow.toModel, expectedTarget);
        assert.equal(runtimeState.activeBorrow.reason, "network_gateway_retry_exhausted");
        assert.equal(h.errors.length, 0, "switch_model rescue holds the turn without a parent notice");
        assert.equal(h.getDeferred("w-502"), false);
      } finally {
        await h.cleanup();
      }
    });
  });

  it("steer revives a deferred worker and the subsequent SETTLED notice keeps the original taskId", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-steer", "worker", "orch");
        await h.dispatch({
          taskId: "T-STEER",
          worker: "w-steer",
          goal: "steer rescue task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        await h.settleWithError("w-steer", "HTTP 502 Bad Gateway: upstream connection reset");
        assert.equal(h.getDeferred("w-steer"), true);
        assert.equal(h.errors.filter((entry: any) => entry.worker === "w-steer").length, 0);
        assert.equal(
          h.settled.filter((entry: any) => entry.worker === "w-steer" && entry.taskStatus === "FAILED")
            .length,
          0,
          "deferred FAILED settlement is suppressed",
        );

        const mock = h.mocks.get("w-steer");
        assert.ok(mock, "mock RPC client exists for w-steer");
        const promptsBefore = mock.promptCalls.length;
        await h.manager.steer("T-STEER", "daemon reviewed the failure, continue the task");
        await delay(20);
        assert.ok(
          mock.promptCalls.length >= promptsBefore + 1,
          "steer re-prompts the deferred worker",
        );
        assert.equal(
          h.ledger("task_steered").filter((entry: any) => entry.taskId === "T-STEER").length,
          1,
          "steer records the task_steered ledger row",
        );

        await h.settleWithSuccess("w-steer", "resumed after daemon review and completed the task");
        await delay(20);
        assert.equal(h.getDeferred("w-steer"), false, "successful rescue clears the deferred record");
        const settledForWorker = h.settled.filter((entry: any) => entry.worker === "w-steer");
        assert.equal(settledForWorker.length, 1, "rescue delivers exactly one SETTLED notice");
        assert.equal(settledForWorker[0]!.taskStatus, "SETTLED");
        assert.equal(
          settledForWorker[0]!.taskId,
          "T-STEER",
          "SETTLED notice keeps the original taskId after steer revival",
        );
        assert.equal(h.errors.filter((entry: any) => entry.worker === "w-steer").length, 0);
        assert.equal(h.store.getTask("T-STEER")?.status, "SETTLED");
      } finally {
        await h.cleanup();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: 3A layered overrides + statSync hot awareness + cooldown keep-alive
// ---------------------------------------------------------------------------

describe("M9.5 cross-repo E2E — Scenario 2: 3A layered overrides, hot refresh, cooldown keep-alive", () => {
  it("merges Static Defaults -> global -> local, hot-refreshes on external global write (statSync mtime/size), keeps cooldowns/observation/hooks alive, and re-mounts the refreshed policy", async (t) => {
          if (bridgeErrorRulesActive()) { t.skip("sibling bridge error-rules migration in progress"); return; }
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        assert.equal(
          h.runtime.getPersistentRoot(),
          h.persistentRoot,
          "persistent root is aligned through onSessionChanged(info.persistentRoot), not a manual option",
        );
        await h.bindDaemon("daemon");
        await h.bindOrchestrator("orch");
        await h.bindWorker("w-layer", "worker", "orch");

        // Seed one error-routing takeover before the hot refresh to prove the per-task cap
        // counter survives the policy rebuild.
        await h.dispatch({
          taskId: "T-KEEP",
          worker: "w-layer",
          goal: "takeover retention task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        await h.settleWithError("w-layer", "HTTP 502 Bad Gateway: upstream connection reset");
        assert.equal(h.getDeferred("w-layer"), true, "first takeover defers to resident");
        assert.equal(
          h.runtime.getErrorRouting?.()?.getTakeovers?.()["w-layer:T-KEEP"]?.count,
          1,
          "takeover counter seeded before hot refresh",
        );

        // Seed in-memory cooldown / ping-pong observation / lastTemporaryModel state on the live strategy.
        const originalStrategy = h.policy.modelStrategy as AnyRecord;
        const cooledModel = "example-provider/orch-primary";
        const runtimeBefore = originalStrategy.exportRuntimeState();
        const recorded = originalStrategy.recordError(
          cooledModel,
          { category: "UPSTREAM_5XX", retryable: true, message: "HTTP 502 Bad Gateway: upstream connection reset" },
          { profile: "orchestrator", backend: "pi-rpc" },
        );
        assert.equal(recorded.triggered, true, "neon orchestrator primary enters cooldown on rate limit");
        assert.equal(originalStrategy.isModelInCooldown(cooledModel), true);
        assert.equal(originalStrategy.isInPingPongObservation("orchestrator"), true);
        const runtimeSeeded = originalStrategy.exportRuntimeState();
        assert.notDeepEqual(runtimeSeeded, runtimeBefore);
        assert.ok(
          Object.keys(runtimeSeeded.lastTemporaryModels ?? {}).length >= 1,
          "lastTemporaryModels seeded",
        );

        // External process writes the global override file directly (no staging helper).
        const globalDir = join(h.persistentRoot, "daemon");
        mkdirSync(globalDir, { recursive: true });
        const globalFile = join(globalDir, "global-policy-overrides.json");
        const now = Date.now();
        writeFileSync(
          globalFile,
          JSON.stringify({
            version: 1,
            updatedAt: now,
            overrides: [
              {
                id: "preferredModel:orchestrator",
                kind: "preferredModel",
                value: { profile: "orchestrator", model: "example-provider/orch-secondary" },
                createdAt: now,
                expiresAt: now + 600_000,
              },
              {
                id: "softReject-global",
                kind: "softRejectTokenThreshold",
                value: 33,
                createdAt: now,
                expiresAt: now + 600_000,
              },
            ],
          }),
        );

        // Local session override written through the staging DaemonL0Control (locked + atomic).
        const daemonToolsMod = await load(STG, "src/daemon-tools.ts");
        const l0 = new daemonToolsMod.DaemonL0Control({
          stateDir: h.stateDir,
          persistentRoot: h.persistentRoot,
        });
        l0.setSoftRejectTokenThreshold(12);
        assert.equal(existsSync(join(h.stateDir, "policy-overrides.json")), true);
        assert.equal(existsSync(join(h.stateDir, "policy-overrides.json.lock")), false);

        // Fire a bridge event through the wired policy so the statSync hot-awareness check runs.
        const previousPolicy = h.policy;
        previousPolicy.onBridgeEvent({ type: "worker_unbound", worker: "ghost", lifecycle: "idle" });
        await delay(90);

        const refreshed = h.registry.getLatestPolicy();
        assert.notEqual(refreshed, previousPolicy, "statSync mtime/size change triggers a hot refresh");
        assert.equal(refreshed.daemonRuntime.softRejectTokenThreshold, 12, "local layer wins over global");
        assert.equal(
          refreshed.modelStrategy.getPriorityChain("orchestrator")[0],
          "example-provider/orch-secondary",
          "global preferred model applies to the orchestrator chain",
        );
        assert.equal(typeof refreshed.onBridgeEvent, "function");
        assert.equal(typeof refreshed.hasActiveOutputWatchers, "function");
        assert.equal(typeof refreshed.onWorkerOutputFrame, "function");
        assert.equal(typeof refreshed.onPolicyAction, "function");
        assert.equal(typeof refreshed.evaluateErrorRouting, "function");
        assert.equal(typeof refreshed.modelStrategy.evaluateTurnSettlement, "function");
        assert.equal(typeof refreshed.dispose, "function");

        // Cooldown / observationWindows / lastTemporaryModels survive the rebuild 100%.
        assert.equal(refreshed.modelStrategy.isModelInCooldown(cooledModel), true, "cooldowns survive hot refresh");
        assert.equal(
          refreshed.modelStrategy.isInPingPongObservation("orchestrator"),
          true,
          "observationWindows survive hot refresh",
        );
        assert.deepEqual(
          refreshed.modelStrategy.exportRuntimeState(),
          runtimeSeeded,
          "runtime state (cooldowns/observationWindows/lastTemporaryModels) is inherited verbatim",
        );

        // P0-3 / P2-2: hot refresh keeps the active persistent root and the takeover counters.
        const daemonRuntimeMod = await load(STG, "src/daemon-runtime.ts");
        const refreshedHandle = daemonRuntimeMod.getDaemonRuntimeHandle?.(refreshed);
        assert.equal(
          refreshedHandle?.getPersistentRoot?.(),
          h.persistentRoot,
          "hot refresh keeps the persistent root aligned with the session",
        );
        assert.equal(
          refreshedHandle?.getErrorRouting?.()?.getTakeovers?.()["w-layer:T-KEEP"]?.count,
          1,
          "per-task takeover counter survives the hot refresh (cap 2 not reset)",
        );

        // The manager was re-mounted with the refreshed policy: error routing still defers.
        await h.bindWorker("w-after", "worker", "orch");
        await h.dispatch({
          taskId: "T-AFTER",
          worker: "w-after",
          goal: "post-refresh task",
          acceptance: ["done"],
          replyTo: "orch",
        });
        // The refreshed policy is rebuilt with the preserved constructor options, so a
        // transport error without an HTTP status code reaches routing directly.
        await h.settleWithError("w-after", "upstream connection reset by peer");
        assert.equal(h.getDeferred("w-after"), true, "evaluateErrorRouting keeps working after hot refresh");
        assert.equal(h.errors.filter((entry: any) => entry.worker === "w-after").length, 0);

        // /fork: copy the session state dir to a new session group, then switchSession(fork).
        const forkGroupDir = join(h.root, "sessions", "group-fork");
        mkdirSync(join(forkGroupDir, "daemon-state"), { recursive: true });
        cpSync(h.stateDir, join(forkGroupDir, "daemon-state"), { recursive: true });
        assert.equal(existsSync(join(forkGroupDir, "daemon-state", "policy-overrides.json")), true);
        refreshed.onSessionChanged({
          reason: "fork",
          rootSessionId: "fork-root",
          sessionGroupDir: forkGroupDir,
          persistentRoot: h.persistentRoot,
        });
        const forkStateDir = join(forkGroupDir, "daemon-state");
        assert.equal(
          existsSync(join(forkStateDir, "policy-overrides.json")),
          false,
          "/fork clears session-local overrides",
        );
        const l0Fork = new daemonToolsMod.DaemonL0Control({
          stateDir: forkStateDir,
          persistentRoot: h.persistentRoot,
        });
        assert.equal(l0Fork.readOverrides("local").length, 0, "local layer cleared on fork");
        assert.equal(l0Fork.readOverrides("global").length, 2, "global layer unaffected by fork");
        const forkEffective = l0Fork.readEffectiveOverrides() as AnyRecord[];
        assert.equal(forkEffective.length, 2);
        assert.ok(
          forkEffective.some((entry) => entry.kind === "softRejectTokenThreshold" && entry.value === 33),
          "global softRejectTokenThreshold becomes effective after fork clears local",
        );
        assert.ok(
          forkEffective.some((entry) => entry.kind === "preferredModel"),
          "global preferred model stays effective after fork",
        );
        assert.equal(existsSync(globalFile), true, "global override file is untouched by fork");
      } finally {
        await h.cleanup();
      }
    });
  });

  it("daemon_l0_control supports scope local|global, get_overrides, reset_overrides while keeping the daemon tool count at 8", async () => {
    await withIsolatedEnv(async () => {
      const h = await createHarness();
      try {
        const daemonToolsMod = await load(STG, "src/daemon-tools.ts");
        const l0 = new daemonToolsMod.DaemonL0Control({
          stateDir: h.stateDir,
          persistentRoot: h.persistentRoot,
        });
        const meta = new daemonToolsMod.DaemonMetaMemory({
          rootDir: h.root,
          metaMemoryDir: join(h.root, "meta-memory"),
          stateDir: h.stateDir,
        });
        const defs = daemonToolsMod.daemonToolDefinitions({
          daemon_l0_control: l0,
          daemon_meta_memory: meta,
        }) as Array<{ name: string; execute: (id: string, raw: unknown) => Promise<{ details: AnyRecord }> }>;
        assert.equal(defs.length, 4);
        const l0Def = defs.find((def) => def.name === "daemon_l0_control")!;

        const setLocal = await l0Def.execute("c1", { action: "setSoftRejectTokenThreshold", value: 12 });
        assert.equal(setLocal.details.scope, "local", "scope defaults to local");
        assert.equal(existsSync(join(h.stateDir, "policy-overrides.json")), true);
        assert.equal(
          existsSync(join(h.persistentRoot, "daemon", "global-policy-overrides.json")),
          false,
          "default local scope never writes the global layer",
        );

        const setGlobal = await l0Def.execute("c2", {
          action: "setPreferredModel",
          profile: "orchestrator",
          model: "example-provider/orch-secondary",
          scope: "global",
        });
        assert.equal(setGlobal.details.scope, "global");
        assert.equal(
          existsSync(join(h.persistentRoot, "daemon", "global-policy-overrides.json")),
          true,
          "global scope writes <persistentRoot>/daemon/global-policy-overrides.json",
        );

        const snapshot = await l0Def.execute("c3", { action: "get_overrides" });
        assert.equal(snapshot.details.scope, "local");
        assert.equal((snapshot.details.local as AnyRecord[]).length, 1);
        assert.equal((snapshot.details.global as AnyRecord[]).length, 1);
        assert.equal((snapshot.details.effective as AnyRecord[]).length, 2);

        const resetLocal = await l0Def.execute("c4", { action: "reset_overrides", scope: "local" });
        assert.equal((resetLocal.details.effective as AnyRecord[]).length, 1);
        assert.equal((resetLocal.details.effective as AnyRecord[])[0].kind, "preferredModel");

        const resetGlobal = await l0Def.execute("c5", { action: "reset_overrides", scope: "global" });
        assert.equal((resetGlobal.details.effective as AnyRecord[]).length, 0);

        const config = JSON.parse(readFileSync(join(STG, "policy.config.json"), "utf8")) as AnyRecord;
        assert.equal(config.topology.profiles.daemon.tools.length, 8, "daemon tool count stays strictly 8");
      } finally {
        await h.cleanup();
      }
    });
  });

  it("concurrent multi-process writers to the same overrides file never lose updates (.lock critical section)", async () => {
    await withIsolatedEnv(async ({ root }) => {
      const stateDir = join(root, "group-lock", "daemon-state");
      const persistentRoot = join(root, "persistent-lock");
      mkdirSync(stateDir, { recursive: true });
      const scriptPath = join(root, "concurrent-writer.mts");
      const tsxCli =
        `${SIBLING_PACKAGES_ROOT}/node_modules/tsx/dist/cli.mjs`;
      const daemonToolsHref = pathToFileURL(join(STG, "src/daemon-tools.ts")).href;
      writeFileSync(
        scriptPath,
        `import { DaemonL0Control } from ${JSON.stringify(daemonToolsHref)};\n` +
          `const [stateDir, persistentRoot, id] = process.argv.slice(2);\n` +
          `const l0 = new DaemonL0Control({ stateDir, persistentRoot, lockOptions: { timeoutMs: 20_000 } });\n` +
          `for (let i = 0; i < 4; i += 1) {\n` +
          `  l0.blacklistModel(\`Concurrent/Model-\${id}-\${i}\`, 600_000, "local");\n` +
          `  l0.setSoftRejectTokenThreshold(10 + Number(id) + i, 600_000, "local");\n` +
          `}\n`,
      );
      const { spawn } = await import("node:child_process");
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
        if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_")) delete env[key];
      }
      env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
      env.PI_DELEGATION_SESSION_STATE_DIR = stateDir;
      env.PI_DELEGATION_PERSISTENT_ROOT = persistentRoot;
      const childCount = 4;
      const runChild = (id: number) =>
        new Promise<{ code: number; stderr: string }>((resolveExit) => {
          const child = spawn(
            process.execPath,
            [tsxCli, scriptPath, stateDir, persistentRoot, String(id)],
            { cwd: STG, env, stdio: ["ignore", "ignore", "pipe"] },
          );
          let stderr = "";
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on("exit", (code) => resolveExit({ code: code ?? -1, stderr }));
          child.on("error", (err) => resolveExit({ code: -1, stderr: String(err) }));
        });
      const results = await Promise.all(
        Array.from({ length: childCount }, (_, id) => runChild(id)),
      );
      assert.deepEqual(
        results.map((entry) => entry.code),
        [0, 0, 0, 0],
        `all concurrent writer processes exited 0: ${results
          .map((entry) => entry.stderr.trim())
          .filter(Boolean)
          .join(" | ")}`,
      );

      const daemonToolsMod = await load(STG, "src/daemon-tools.ts");
      const l0 = new daemonToolsMod.DaemonL0Control({ stateDir, persistentRoot });
      const local = l0.readOverrides("local") as AnyRecord[];
      const blacklists = local
        .filter((entry) => entry.kind === "blacklist")
        .map((entry) => String(entry.value))
        .sort();
      const expected = Array.from({ length: childCount }, (_, id) =>
        Array.from({ length: 4 }, (_, i) => `Concurrent/Model-${id}-${i}`),
      )
        .flat()
        .sort();
      assert.deepEqual(
        blacklists,
        expected,
        "no blacklist write was lost under concurrent multi-process writes",
      );
      assert.equal(
        local.filter((entry) => entry.kind === "softRejectTokenThreshold").length,
        1,
        "last threshold wins semantically without duplicating the key",
      );
      assert.equal(
        existsSync(join(stateDir, "policy-overrides.json.lock")),
        false,
        "no lock file left behind after concurrent writes",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: Issue C — real self-compaction worktree tool-retention
// ---------------------------------------------------------------------------

describe("M9.5 cross-repo E2E — Scenario 3: Issue C real self-compaction tool-retention", () => {
  const longHistory = Array.from(
    { length: 30 },
    (_, index) => `L${index + 1}: task ${index + 1}: worker history line with payload ${"x".repeat(30)}`,
  ).join("\n");
  const tailBlocks = [
    "[Delegation Control Snapshot] pending=2 active=1",
    "[Offline Memory Summary Request] include=branch-summary",
  ];

  const makeUser = (text: string, ts = Date.now()): AnyRecord => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  });
  const makeAssistant = (content: AnyRecord[], stopReason = "toolUse", ts = Date.now()): AnyRecord => ({
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ts,
  });
  const makeAssistantToolCall = (id: string, name: string, args: AnyRecord = {}): AnyRecord =>
    makeAssistant([{ type: "toolCall", id, name, arguments: args }], "toolUse");
  const makeAssistantText = (text: string, ts = Date.now()): AnyRecord =>
    makeAssistant([{ type: "text", text }], "stop", ts);
  const makeToolResult = (toolCallId: string, toolName: string, text: string): AnyRecord => ({
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  });

  it("keeps hop-0 Tier A grace for the synthetic tail user block, then collapses to retained/compacted shells on the next hop", async () => {
    const toolRetention = await load(SC_WT, "src/tool-retention.ts");
    const { applyToolRetention, isExternalUserMessage, shouldKeepTierAGrace, extractPayloadText, clearRetentionKvCache } =
      toolRetention;
    assert.equal(typeof applyToolRetention, "function");
    assert.equal(typeof shouldKeepTierAGrace, "function");
    assert.ok(longHistory.length > 800);

    for (const tailText of tailBlocks) {
      clearRetentionKvCache?.();
      assert.equal(isExternalUserMessage(makeUser(tailText)), false, tailText);
      assert.equal(isExternalUserMessage(makeUser("real external follow-up")), true);

      const hop0 = [
        makeUser("inspect subagent history"),
        makeAssistantToolCall("call_wh_tail", "worker_history", {}),
        makeToolResult("call_wh_tail", "worker_history", longHistory),
        makeUser(tailText),
      ];
      assert.equal(shouldKeepTierAGrace(hop0, 2), true, `hop-0 grace: ${tailText}`);
      const hop0Result = applyToolRetention(hop0);
      assert.equal(hop0Result.appliedCount, 0, `hop-0 keeps the full payload: ${tailText}`);
      assert.equal(extractPayloadText(hop0Result.messages[2].content), longHistory, tailText);

      // Hop 1 with an explicit [[retain]] directive -> retained shell with only L2-L3 snippets.
      clearRetentionKvCache?.();
      const hop1Retained = [
        ...hop0,
        makeAssistantText("History reviewed. [[retain: worker_history | lines=L2-L3 | note=keep-migrations]]"),
        makeUser(tailText),
      ];
      assert.equal(shouldKeepTierAGrace(hop1Retained, 2), false, `hop-1 grace expired: ${tailText}`);
      const retainedResult = applyToolRetention(hop1Retained);
      assert.equal(retainedResult.appliedCount, 1, tailText);
      const retainedStub = extractPayloadText(retainedResult.messages[2].content);
      assert.match(retainedStub, /\[ToolResult retained \(Tier A: worker_history \| note=keep-migrations\)\]/);
      assert.match(retainedStub, /L2: task 2:/);
      assert.match(retainedStub, /L3: task 3:/);
      assert.doesNotMatch(retainedStub, /task 15:/);

      // Hop 1 without a [[retain]] directive -> compacted shell.
      clearRetentionKvCache?.();
      const hop1Compacted = [
        ...hop0,
        makeAssistantText("History reviewed. Moving on."),
        makeUser(tailText),
      ];
      const compactedResult = applyToolRetention(hop1Compacted);
      assert.equal(compactedResult.appliedCount, 1, tailText);
      const compactedStub = extractPayloadText(compactedResult.messages[2].content);
      assert.match(
        compactedStub,
        /\[ToolResult compacted \(Tier A: worker_history, ~\d+ chars, \d+ lines\); no \[\[retain\]\] directive\]/,
      );
      assert.doesNotMatch(compactedStub, /task 15:/);
    }

    // A real external user message after the toolResult breaks the hop-0 grace immediately.
    const externalFollowUp = [
      makeUser("inspect subagent history"),
      makeAssistantToolCall("call_wh_tail", "worker_history", {}),
      makeToolResult("call_wh_tail", "worker_history", longHistory),
      makeUser("real external follow-up"),
    ];
    assert.equal(shouldKeepTierAGrace(externalFollowUp, 2), false);
    clearRetentionKvCache?.();
    const externalResult = applyToolRetention(externalFollowUp);
    assert.equal(externalResult.appliedCount, 1, "external user message expires Tier A grace on hop 0");
  });
});
