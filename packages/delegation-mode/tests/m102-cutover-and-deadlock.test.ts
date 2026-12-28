/**
 * M10.2 regression tests (100% generic synthetic fixtures, zero private words):
 * 1. P0 cutover pointer (`~/.pi/agent/delegation-profile.json`) via PI_CODING_AGENT_DIR / HOME /
 *    USERPROFILE, sibling `profile.local.json` + `overlays/*.md`, `sessionsRoot` precedence,
 *    normalized/deduplicated `legacySessionsDirs`, fail-open on corrupt/missing pointer, and
 *    complete skip when `PI_DELEGATION_IGNORE_HOME_PROFILE=1` or explicit config/profile provided.
 * 2. B2 `autoPauseWhenTreeIdle` fix for `pending_idle` / non-terminal tasks.
 * 3. B2 `>=15s` freeze-aware (`logicalNow()` / `isStwPaused()`) full-tree zero-execution silent
 *    deadlock detection, optional `host.reconcilePendingIdleTree?.()`, urgent daemon wakeup,
 *    parent alert routing, and alert cooldown.
 * 4. M10.2 4-role generic prompt alignment checks.
 */
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import delegationModePolicyExtension, {
  BRIDGE_SPI_SYMBOL,
  buildDelegationModePolicy,
  getOrCreateBridgeSpiRegistry,
  resolveHomeDelegationProfilePointerPath,
  type ModePolicy,
  type PauseStateSnapshot,
} from "../src/index.ts";
import { getDaemonRuntimeHandle } from "../src/daemon-runtime.ts";
import { SIBLING_BRIDGE_ROOT } from "./generic-fixture.ts";
import { pathToFileURL } from "node:url";
import {
  DAEMON_SILENT_DEADLOCK_COOLDOWN_MS,
  DAEMON_SILENT_DEADLOCK_THRESHOLD_MS,
  DaemonPulseEngine,
  evaluateSilentDeadlockState,
  readTriggersFile,
  type DaemonPulseListedWorker,
} from "../src/daemon-pulse.ts";
import {
  applyPauseStateSnapshot,
  resetPauseClockForTests,
} from "../src/pause-clock.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "HOME",
  "USERPROFILE",
  "PI_DELEGATION_IGNORE_HOME_PROFILE",
  "PI_DELEGATION_PROFILE_CONFIG_PATH",
  "PI_DELEGATION_PROFILE_DIR",
  "PI_DELEGATION_SESSIONS_DIR",
  "PI_DELEGATION_META_MEMORY_DIR",
  "PI_DELEGATION_SESSION_STATE_DIR",
  "PI_DELEGATION_PERSISTENT_ROOT",
  "PI_DELEGATION_ROLE",
] as const;

const savedEnv = new Map<string, string | undefined>();
for (const key of ENV_KEYS) {
  savedEnv.set(key, process.env[key]);
  delete process.env[key];
}

const tempDirs: string[] = [];
const savedRegistry = (globalThis as Record<symbol, unknown>)[BRIDGE_SPI_SYMBOL];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function clearEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function pauseSnap(paused: boolean, offsetMs: number, pausedAt?: number): PauseStateSnapshot {
  return {
    paused,
    epoch: paused ? 1 : 2,
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    pausedOffsetMs: offsetMs,
    staggerMs: 0,
    inFlightCount: 0,
    frozenWaiterCount: 0,
    staggering: false,
  };
}

class FakeScheduler {
  private nextId = 1;
  private tasks = new Map<number, { delayMs: number; onFire: () => void }>();

  schedule = (delayMs: number, onFire: () => void): number => {
    const id = this.nextId++;
    this.tasks.set(id, { delayMs, onFire });
    return id;
  };

  cancel = (handle: unknown): void => {
    this.tasks.delete(handle as number);
  };

  pending(): Array<{ id: number; delayMs: number }> {
    return [...this.tasks.entries()].map(([id, entry]) => ({ id, delayMs: entry.delayMs }));
  }

  fireDelay(delayMs: number): boolean {
    for (const [id, entry] of this.tasks) {
      if (entry.delayMs === delayMs) {
        this.tasks.delete(id);
        entry.onFire();
        return true;
      }
    }
    return false;
  }
}

afterEach(() => {
  resetPauseClockForTests();
  const g = globalThis as Record<symbol, unknown>;
  try {
    (g[BRIDGE_SPI_SYMBOL] as { dispose?: () => void } | undefined)?.dispose?.();
  } catch {
    // ignore
  }
  if (savedRegistry === undefined) delete g[BRIDGE_SPI_SYMBOL];
  else g[BRIDGE_SPI_SYMBOL] = savedRegistry;
  clearEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

process.once("exit", () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function createSyntheticProfileBundle(root: string): {
  homeDir: string;
  agentDir: string;
  pointerPath: string;
  profileDir: string;
  localProfilePath: string;
  sessionsDir: string;
  legacyDirA: string;
  legacyDirB: string;
  overlaysDir: string;
  metaDir: string;
} {
  const homeDir = join(root, "home");
  const agentDir = join(homeDir, ".pi", "agent");
  const profileDir = join(root, "custom-profile");
  const overlaysDir = join(profileDir, "overlays");
  const sessionsDir = join(root, "new-sessions");
  const legacyDirA = join(root, "legacy-sessions-a");
  const legacyDirB = join(root, "legacy-sessions-b");
  const metaDir = join(root, "meta-memory");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(overlaysDir, { recursive: true });
  mkdirSync(legacyDirA, { recursive: true });
  mkdirSync(legacyDirB, { recursive: true });
  copyFileSync(join(POLICY_DIR, "policy.config.json"), join(profileDir, "policy.config.json"));

  const localProfilePath = join(profileDir, "profile.local.json");
  writeFileSync(
    localProfilePath,
    JSON.stringify(
      {
        profileId: "synthetic-m102-pointer",
        sessionsDir,
        legacySessionsDirs: [
          legacyDirA,
          join(legacyDirA, "."), // duplicate after resolve normalization
          "../legacy-sessions-b", // relative to profileDir
        ],
        metaMemoryDir: metaDir,
        overlaysDir: "./overlays",
        extraToolsByProfile: {
          worker: ["synthetic_extra_tool"],
          daemon: [],
        },
        topologyOverrides: {
          maxTotalWorkers: 9,
        },
        modelPolicy: {
          primaryModel: "example-provider/pointer-fast-free",
        },
        errorHandling: {
          freeTierModels: ["example-provider/pointer-fast-free"],
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(overlaysDir, "orchestrator.md"),
    "SYNTHETIC_OVERLAY_ORCHESTRATOR_MARKER",
    "utf8",
  );
  writeFileSync(
    join(overlaysDir, "worker--pi-rpc.md"),
    "SYNTHETIC_OVERLAY_WORKER_PIRPC_MARKER",
    "utf8",
  );

  const pointerPath = join(agentDir, "delegation-profile.json");
  // Store a relative profilePath resolved against pointer directory (agentDir).
  writeFileSync(
    pointerPath,
    JSON.stringify({ profilePath: "../../../custom-profile/profile.local.json" }, null, 2),
    "utf8",
  );

  return {
    homeDir,
    agentDir,
    pointerPath,
    profileDir,
    localProfilePath,
    sessionsDir,
    legacyDirA,
    legacyDirB,
    overlaysDir,
    metaDir,
  };
}

test("M102-P0-1: home pointer auto-loads relative profilePath, profile.local.json, overlays/*.md, sessionsRoot and deduped legacySessionsDirs", () => {
  clearEnv();
  const root = makeTempDir("m102-ptr-home-");
  const fx = createSyntheticProfileBundle(root);
  process.env.HOME = fx.homeDir;

  assert.equal(resolveHomeDelegationProfilePointerPath(), fx.pointerPath);
  const policy = buildDelegationModePolicy();
  assert.equal(policy.profileDir, resolve(fx.profileDir));
  assert.equal(policy.policyConfigPath, join(resolve(fx.profileDir), "policy.config.json"));
  assert.equal(policy.sessionsRoot, resolve(fx.sessionsDir));
  assert.deepEqual(policy.legacySessionsDirs, [resolve(fx.legacyDirA), resolve(fx.legacyDirB)]);
  assert.deepEqual(policy.extraSnapshotDirs, [
    { sourceDir: resolve(fx.overlaysDir), targetSubdir: "overlays" },
  ]);
  assert.equal(policy.topology.maxTotalWorkers, 9);
  assert.ok(policy.topology.profiles.worker?.tools.includes("synthetic_extra_tool"));
  assert.equal(policy.modelStrategy?.getPriorityChain("worker")[0], "example-provider/pointer-fast-free");
  assert.deepEqual(policy.errorHandling?.freeTierModels, ["example-provider/pointer-fast-free"]);

  const env = policy.extraWorkerEnv?.({
    workerName: "w1",
    profile: "worker",
    persistentRoot: root,
  });
  assert.equal(env?.PI_DELEGATION_META_MEMORY_DIR, resolve(fx.metaDir));

  const orchPrompt = policy.resolveSystemPrompt?.({
    profile: "orchestrator",
    backend: "pi-rpc",
    workerName: "orch",
    profileDir: policy.profileDir,
    readOnly: false,
    tools: ["read"],
  });
  const orchText = typeof orchPrompt === "string" ? orchPrompt : orchPrompt?.content ?? "";
  assert.ok(orchText.includes("SYNTHETIC_OVERLAY_ORCHESTRATOR_MARKER"));

  const workerPrompt = policy.resolveSystemPrompt?.({
    profile: "worker",
    backend: "pi-rpc",
    workerName: "w1",
    profileDir: policy.profileDir,
    readOnly: false,
    tools: ["read"],
  });
  const workerText = typeof workerPrompt === "string" ? workerPrompt : workerPrompt?.content ?? "";
  assert.ok(workerText.includes("SYNTHETIC_OVERLAY_WORKER_PIRPC_MARKER"));

  // Explicit env & option sessionsRoot still outrank profile.local.json sessionsDir.
  process.env.PI_DELEGATION_SESSIONS_DIR = "D:/env-override/sessions";
  assert.equal(buildDelegationModePolicy().sessionsRoot, "D:/env-override/sessions");
  assert.equal(
    buildDelegationModePolicy({ sessionsRoot: "D:/opt-override/sessions" }).sessionsRoot,
    "D:/opt-override/sessions",
  );
  delete process.env.PI_DELEGATION_SESSIONS_DIR;
});

test("M102-P0-2: pointer precedence PI_CODING_AGENT_DIR > HOME > USERPROFILE, and default extension entrypoint wires ModePolicy", () => {
  clearEnv();
  const root = makeTempDir("m102-ptr-prec-");
  const fx = createSyntheticProfileBundle(root);
  const altAgentDir = join(root, "alt-agent");
  const altProfileDir = join(root, "alt-profile");
  mkdirSync(altAgentDir, { recursive: true });
  mkdirSync(altProfileDir, { recursive: true });
  writeFileSync(
    join(altProfileDir, "profile.local.json"),
    JSON.stringify({
      sessionsDir: join(root, "alt-sessions"),
      legacySessionsDirs: [join(root, "alt-legacy")],
    }),
    "utf8",
  );
  writeFileSync(
    join(altAgentDir, "delegation-profile.json"),
    JSON.stringify({ profilePath: join(altProfileDir, "profile.local.json") }),
    "utf8",
  );

  // USERPROFILE fallback when neither PI_CODING_AGENT_DIR nor HOME is set.
  process.env.USERPROFILE = fx.homeDir;
  assert.equal(buildDelegationModePolicy().sessionsRoot, resolve(fx.sessionsDir));

  // PI_CODING_AGENT_DIR overrides both HOME and USERPROFILE.
  process.env.HOME = fx.homeDir;
  process.env.PI_CODING_AGENT_DIR = altAgentDir;
  assert.equal(resolveHomeDelegationProfilePointerPath(), join(resolve(altAgentDir), "delegation-profile.json"));
  const g = globalThis as Record<symbol, unknown>;
  delete g[BRIDGE_SPI_SYMBOL];
  delegationModePolicyExtension({});
  const registered = getOrCreateBridgeSpiRegistry().getLatestPolicy() as ModePolicy | undefined;
  assert.ok(registered);
  assert.equal(registered!.sessionsRoot, resolve(join(root, "alt-sessions")));
  assert.deepEqual(registered!.legacySessionsDirs, [resolve(join(root, "alt-legacy"))]);
  // Pure profile.local.json without sibling policy.config.json must store persistentRoot
  // in the external local profile dir, never inside the extension dist/ directory.
  const handle = getDaemonRuntimeHandle(registered!);
  assert.equal(handle?.getPersistentRoot?.(), resolve(altProfileDir));
});

test("M102-P0-3: PI_DELEGATION_IGNORE_HOME_PROFILE=1 and explicit config/profileConfigPath skip pointer; corrupt/missing pointer fails open", () => {
  clearEnv();
  const root = makeTempDir("m102-ptr-skip-");
  const fx = createSyntheticProfileBundle(root);
  process.env.HOME = fx.homeDir;

  // 1. Ignore flag completely skips even a valid pointer.
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  assert.equal(resolveHomeDelegationProfilePointerPath(), undefined);
  const ignored = buildDelegationModePolicy();
  assert.notEqual(ignored.sessionsRoot, resolve(fx.sessionsDir));
  assert.equal(ignored.legacySessionsDirs, undefined);
  delete process.env.PI_DELEGATION_IGNORE_HOME_PROFILE;

  // 2. Explicit options.config skips pointer.
  const baseConfig = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8"));
  const withExplicitConfig = buildDelegationModePolicy({ config: baseConfig });
  assert.notEqual(withExplicitConfig.sessionsRoot, resolve(fx.sessionsDir));
  assert.equal(withExplicitConfig.legacySessionsDirs, undefined);

  // 3. Explicit options.profileConfigPath skips pointer.
  const explicitLocal = join(root, "explicit.local.json");
  writeFileSync(explicitLocal, JSON.stringify({ sessionsDir: join(root, "explicit-sessions") }), "utf8");
  const withExplicitLocal = buildDelegationModePolicy({ profileConfigPath: explicitLocal });
  assert.equal(withExplicitLocal.sessionsRoot, resolve(join(root, "explicit-sessions")));

  // 4. Explicit env PI_DELEGATION_PROFILE_CONFIG_PATH skips pointer.
  process.env.PI_DELEGATION_PROFILE_CONFIG_PATH = explicitLocal;
  assert.equal(buildDelegationModePolicy().sessionsRoot, resolve(join(root, "explicit-sessions")));
  delete process.env.PI_DELEGATION_PROFILE_CONFIG_PATH;

  // 4b. Explicit policyConfigPath, profileDir, and PI_DELEGATION_PROFILE_DIR skip home pointer too.
  const explicitPolicyPath = join(POLICY_DIR, "policy.config.json");
  const withExplicitPolicyPath = buildDelegationModePolicy({ policyConfigPath: explicitPolicyPath });
  assert.notEqual(withExplicitPolicyPath.sessionsRoot, resolve(fx.sessionsDir));
  assert.equal(withExplicitPolicyPath.legacySessionsDirs, undefined);

  const withExplicitProfileDir = buildDelegationModePolicy({ profileDir: POLICY_DIR });
  assert.notEqual(withExplicitProfileDir.sessionsRoot, resolve(fx.sessionsDir));
  assert.equal(withExplicitProfileDir.legacySessionsDirs, undefined);

  process.env.PI_DELEGATION_PROFILE_DIR = POLICY_DIR;
  const withEnvProfileDir = buildDelegationModePolicy();
  assert.notEqual(withEnvProfileDir.sessionsRoot, resolve(fx.sessionsDir));
  assert.equal(withEnvProfileDir.legacySessionsDirs, undefined);
  delete process.env.PI_DELEGATION_PROFILE_DIR;

  // 5. Corrupt pointer JSON fails open with warning (never throws).
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    writeFileSync(fx.pointerPath, "{not-valid-json", "utf8");
    const corrupt = buildDelegationModePolicy();
    assert.equal(corrupt.id, "delegation-mode");
    assert.equal(corrupt.legacySessionsDirs, undefined);
    assert.ok(warnings.some((w) => w.includes("Invalid profile pointer JSON")));

    // 6. Missing target fails open with warning.
    warnings.length = 0;
    writeFileSync(fx.pointerPath, JSON.stringify({ profilePath: "./missing.json" }), "utf8");
    const missing = buildDelegationModePolicy();
    assert.equal(missing.id, "delegation-mode");
    assert.ok(warnings.some((w) => w.includes("does not exist")));
  } finally {
    console.warn = origWarn;
  }
});

test("M102-B2-1: autoPauseWhenTreeIdle does not skip trees stuck in pending_idle or with non-terminal tasks", () => {
  const root = makeTempDir("m102-b2-idle-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  let clock = 1_700_000_000_000;
  const scheduler = new FakeScheduler();
  const delivered: string[] = [];
  const metrics: Array<Record<string, unknown>> = [];
  let workers: DaemonPulseListedWorker[] = [
    { name: "daemon", profile: "daemon", status: "idle", lifecycle: "active", resident: true },
    { name: "orch-main", profile: "orchestrator", status: "pending_idle", lifecycle: "active", resident: false },
  ];
  const engine = new DaemonPulseEngine({
    stateDir,
    now: () => clock,
    scheduleTimer: scheduler.schedule,
    cancelTimer: scheduler.cancel,
    host: () => ({ listWorkers: () => workers }),
    deliver: (msg) => {
      delivered.push(msg);
      return true;
    },
    metrics: (ev) => metrics.push(ev),
  });
  try {
    engine.onPolicyAction({
      worker: "daemon",
      profile: "daemon",
      action: "daemon_triggers",
      payload: { action: "add_timer", kind: "periodic", intervalSec: 15, prompt: "check-pending", maxRuns: 5, id: "t-pending" },
    });

    clock += 15_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 1, "pending_idle tree must NOT be skipped as idle");
    assert.equal(readTriggersFile(stateDir).timers[0]!.runs, 1);
    assert.equal(metrics.some((m) => m.type === "pulse_timer_skipped_idle"), false);

    // Idle worker with explicit non-terminal task must also NOT be skipped.
    engine.onBridgeEvent({ type: "turn_settled", worker: "daemon", profile: "daemon", at: clock });
    workers = [
      {
        name: "w-task",
        profile: "worker",
        status: "idle",
        lifecycle: "active",
        resident: false,
        hasNonTerminalTask: true,
      },
    ];
    clock += 15_000;
    assert.equal(scheduler.fireDelay(15_000), true);
    assert.equal(scheduler.fireDelay(350), true);
    assert.equal(delivered.length, 2, "non-terminal task tree must NOT be skipped as idle");
  } finally {
    engine.dispose();
  }
});

test("M102-B2-2: evaluateSilentDeadlockState enforces all four zero-execution conditions", () => {
  assert.equal(evaluateSilentDeadlockState([]).deadlocked, false);
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "daemon", status: "pending_idle", resident: true },
      { name: "w-idle", status: "idle", lifecycle: "active" },
    ]).deadlocked,
    false,
  );
  // Executing sibling suppresses deadlock.
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active" },
      { name: "w-run", status: "running_tool", lifecycle: "active" },
    ]).deadlocked,
    false,
  );
  // Live bg job suppresses deadlock.
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active", activeBgJobCount: 1 },
    ]).deadlocked,
    false,
  );
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active", bgJobs: [{ status: "running" }] },
    ]).deadlocked,
    false,
  );
  // Exited/completed/detached bg job does NOT suppress deadlock.
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active", bgJobs: [{ status: "exited" }] },
    ]).deadlocked,
    true,
  );
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active", bgJobs: [{ status: "running", detached: true }] },
    ]).deadlocked,
    true,
  );
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active", bgJobs: [{ status: "running", detach: true }] },
    ]).deadlocked,
    true,
  );
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active", bgJobs: [{ status: "detached" }] },
    ]).deadlocked,
    true,
  );
  // Canonical plural fields from intersession-bridge WorkerHealthSnapshot also work directly.
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "leaf", status: "idle", lifecycle: "active", hasNonTerminalTasks: true, liveBgJobCount: 0 },
    ]).deadlocked,
    true,
  );
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "leaf", status: "pending_idle", lifecycle: "active", hasNonTerminalTasks: true, liveBgJobCount: 1 },
    ]).deadlocked,
    false,
  );
  // waiting_ask_tool & quotaHalted suppress deadlock.
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active" },
      { name: "w-ask", status: "waiting_ask_tool", lifecycle: "active" },
    ]).deadlocked,
    false,
  );
  assert.equal(
    evaluateSilentDeadlockState([
      { name: "orch-main", status: "pending_idle", lifecycle: "active" },
      { name: "w-q", status: "idle", lifecycle: "active", quotaHalted: true },
    ]).deadlocked,
    false,
  );
  // Pure pending_idle tree with 0 executing, 0 live bg, 0 ask, 0 quotaHalted => deadlocked!
  const hit = evaluateSilentDeadlockState([
    { name: "orch-main", status: "pending_idle", lifecycle: "active" },
    { name: "w-stuck", status: "pending_idle", lifecycle: "active", parent: "orch-main" },
  ]);
  assert.equal(hit.deadlocked, true);
  assert.deepEqual(hit.nonTerminalWorkers, ["orch-main", "w-stuck"]);
});

test("M102-B2-3: >=15s freeze-aware silent deadlock calls reconcilePendingIdleTree first, then urgently wakes daemon & alerts parent with cooldown", async () => {
  const root = makeTempDir("m102-b2-dl-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  let wall = 1_700_000_000_000;
  const scheduler = new FakeScheduler();
  const daemonWakeups: string[] = [];
  const parentAlerts: Array<{ target: string; message: string; urgent?: boolean; caller?: string }> = [];
  const metrics: Array<Record<string, unknown>> = [];
  let reconcileCalls = 0;
  let resolveOnReconcile = false;
  let workers: DaemonPulseListedWorker[] = [
    { name: "orch-main", profile: "orchestrator", parent: "proxy", status: "pending_idle", lifecycle: "active" },
    { name: "w-leaf", profile: "worker", parent: "orch-main", status: "pending_idle", lifecycle: "active" },
  ];

  const engine = new DaemonPulseEngine({
    stateDir,
    now: () => wall,
    rootActor: "proxy",
    scheduleTimer: scheduler.schedule,
    cancelTimer: scheduler.cancel,
    enableSilentDeadlockWatch: true,
    host: () => ({
      listWorkers: () => workers,
      reconcilePendingIdleTree: () => {
        reconcileCalls += 1;
        if (resolveOnReconcile) {
          workers = [
            { name: "orch-main", profile: "orchestrator", parent: "proxy", status: "idle", lifecycle: "active" },
          ];
        }
      },
      deliverAdvisory: (target, message, options) => {
        parentAlerts.push({ target, message, urgent: options?.urgent, caller: options?.caller });
        return { ok: true };
      },
    }),
    deliver: (msg) => {
      daemonWakeups.push(msg);
      return true;
    },
    metrics: (ev) => metrics.push(ev),
  });
  try {
    assert.equal(DAEMON_SILENT_DEADLOCK_THRESHOLD_MS, 15_000);
    assert.equal(DAEMON_SILENT_DEADLOCK_COOLDOWN_MS, 60_000);

    // First observation starts logical timer at wall=T+0.
    const r0 = await engine.checkSilentDeadlock();
    assert.equal(r0.deadlocked, true);
    assert.equal(r0.alerted, false);
    assert.equal(reconcileCalls, 0);

    // Advance 10s, then freeze for 30s — frozen time MUST NOT count toward 15s!
    wall += 10_000;
    const r10 = await engine.checkSilentDeadlock();
    assert.equal(r10.alerted, false);
    assert.equal(r10.elapsedMs, 10_000);

    engine.onPauseStateChanged(pauseSnap(true, 0, wall), applyPauseStateSnapshot(pauseSnap(true, 0, wall), wall));
    wall += 30_000;
    const frozenCheck = await engine.checkSilentDeadlock();
    assert.equal(frozenCheck.alerted, false);
    assert.equal(reconcileCalls, 0, "must not reconcile while /freeze paused");

    engine.onPauseStateChanged(pauseSnap(false, 30_000), applyPauseStateSnapshot(pauseSnap(false, 30_000), wall));
    // Wall is +40s, logical is +10s; +4s more => logical +14s (< 15s).
    wall += 4_000;
    const r14 = await engine.checkSilentDeadlock();
    assert.equal(r14.alerted, false);
    assert.equal(r14.elapsedMs, 14_000);
    assert.equal(reconcileCalls, 0);

    // +1s more => logical +15s: reconcile resolves first case with ZERO alerts!
    resolveOnReconcile = true;
    wall += 1_000;
    const rResolved = await engine.checkSilentDeadlock();
    assert.equal(reconcileCalls, 1);
    assert.equal(rResolved.reconciled, true);
    assert.equal(rResolved.deadlocked, false);
    assert.equal(rResolved.alerted, false);
    assert.equal(daemonWakeups.length, 0);
    assert.equal(parentAlerts.length, 0);
    assert.ok(metrics.some((m) => m.type === "pulse_silent_deadlock_reconciled"));

    // Second deadlock where reconciliation cannot resolve => immediate daemon wakeup + urgent parent alert.
    resolveOnReconcile = false;
    workers = [
      { name: "orch-main", profile: "orchestrator", parent: "proxy", status: "pending_idle", lifecycle: "active" },
      { name: "w-leaf", profile: "worker", parent: "orch-main", status: "pending_idle", lifecycle: "active" },
    ];
    await engine.checkSilentDeadlock(); // start timer
    wall += 15_000;
    const rAlert = await engine.checkSilentDeadlock();
    assert.equal(reconcileCalls, 2);
    assert.equal(rAlert.reconciled, true);
    assert.equal(rAlert.deadlocked, true);
    assert.equal(rAlert.alerted, true);
    assert.equal(daemonWakeups.length, 1, "daemon woken immediately without waiting 350ms debounce");
    assert.match(daemonWakeups[0]!, /silent_deadlock:/);
    assert.deepEqual(
      parentAlerts.map((a) => a.target).sort(),
      ["orch-main", "proxy"],
      "deadlocked orchestrator escalates to proxy and deadlocked leaf alerts orch-main",
    );
    assert.ok(parentAlerts.every((a) => a.urgent === true && a.caller === "daemon"));

    // Cooldown suppresses immediate repeat alert.
    wall += 15_000;
    const rCooldown = await engine.checkSilentDeadlock();
    assert.equal(rCooldown.alerted, false);
    assert.equal(reconcileCalls, 2);
  } finally {
    engine.dispose();
  }
});

test("M102-PROMPTS-1: generic role prompts align all 7 M10.2 contracts with zero private words", () => {
  const required = [
    "K=6",
    "context_guidance",
    "skeleton=true",
    "pending_idle",
    "reconcilePendingIdleTree",
    "suspendReason",
    "/delegation model",
    "/delegation errors",
    "/freeze",
  ];
  for (const name of ["proxy.md", "orchestrator.md", "daemon.md", "README.md"]) {
    const content = readFileSync(join(POLICY_DIR, name), "utf8");
    for (const token of required) {
      assert.ok(content.includes(token), `${name} missing M10.2 contract token: ${token}`);
    }
  }
  const workerContent = readFileSync(join(POLICY_DIR, "worker.md"), "utf8");
  assert.ok(workerContent.includes("K=6"));
  assert.ok(workerContent.includes("context_guidance"));
  assert.ok(workerContent.includes("接新单不看 `%` 水位"));
  assert.ok(workerContent.includes("detach: true"));
  assert.ok(readFileSync(join(POLICY_DIR, "orchestrator.md"), "utf8").includes("worker_bind"));
  assert.ok(readFileSync(join(POLICY_DIR, "proxy.md"), "utf8").includes("detach: true"));
  assert.ok(readFileSync(join(POLICY_DIR, "daemon.md"), "utf8").includes("detach: true"));
});

test("M102-P1-1: cross-package contract feeds real WorkerManager.getWorkersHealthSnapshot() into evaluateSilentDeadlockState()", async () => {
  const bridgeRoot = process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;
  const loadBridge = async (rel: string): Promise<Record<string, any>> =>
    (await import(pathToFileURL(join(bridgeRoot, rel)).href)) as Record<string, any>;

  const helpers = await loadBridge("tests/helpers.ts");
  const { store } = helpers.createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const orchMock = helpers.createMockRpcClient();
  const leafMock = helpers.createMockRpcClient();
  const queue = [orchMock.client, leafMock.client];
  const manager = helpers.createManager(store, leafMock.client, {
    createClient: () => queue.shift() ?? leafMock.client,
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
  });

  await manager.bind({ name: "orch", cwd: process.cwd(), profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: process.cwd(), parent: "orch", profile: "worker" });
  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "coord", acceptance: ["ok"] });
  await manager.dispatch({ taskId: "T-LEAF", worker: "leaf", goal: "work", acceptance: ["ok"] });

  // 1. Live non-detached bg_run blocks leaf pending_idle -> MUST NOT be deadlocked,
  //    and activeExecutionCount must NOT count pending_idle or liveBgJobCount.
  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: {
        activeJobs: [
          { id: "bg-live", jobId: "bg-live", command: "sleep 30", status: "running", pid: process.pid },
        ],
      },
    },
  });
  store.updateWorker("leaf", { status: "pending_idle" });
  store.updateWorker("orch", { status: "pending_idle" });

  const snapWithBg = manager.getWorkersHealthSnapshot();
  const leafWithBg = snapWithBg.find((w: Record<string, any>) => w.name === "leaf")!;
  assert.equal(leafWithBg.hasNonTerminalTasks, true);
  assert.equal(leafWithBg.liveBgJobCount, 1);
  assert.equal(leafWithBg.activeExecutionCount, 0);
  const evalWithBg = evaluateSilentDeadlockState(snapWithBg);
  assert.equal(evalWithBg.deadlocked, false);
  assert.ok(evalWithBg.bgJobWorkers.includes("leaf"));

  // 2. Replace with detached service (detach: true) and hold a fresh non-terminal task in
  //    pending_idle -> 0 blocking bg jobs, 0 executing streams, 0 ask/quotaHalted => MUST detect deadlock!
  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: {
        activeJobs: [
          { id: "bg-svc", jobId: "bg-svc", command: "server", status: "running", pid: process.pid, detach: true },
        ],
      },
    },
  });
  await manager.dispatch({ taskId: "T-LEAF-2", worker: "leaf", goal: "stuck", acceptance: ["ok"] });
  store.updateWorker("leaf", { status: "pending_idle" });
  store.updateWorker("orch", { status: "pending_idle" });

  const snapDetached = manager.getWorkersHealthSnapshot();
  const leafDetached = snapDetached.find((w: Record<string, any>) => w.name === "leaf")!;
  assert.equal(leafDetached.hasNonTerminalTasks, true);
  assert.equal(leafDetached.liveBgJobCount, 0);
  assert.equal(leafDetached.activeExecutionCount, 0);
  const evalDeadlock = evaluateSilentDeadlockState(snapDetached);
  assert.equal(evalDeadlock.deadlocked, true);
  assert.deepEqual([...evalDeadlock.nonTerminalWorkers].sort(), ["leaf", "orch"]);
});
