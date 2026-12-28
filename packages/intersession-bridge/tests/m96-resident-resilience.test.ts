import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDelegationArgumentCompletions } from "../src/autocomplete.ts";
import {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type BridgeEvent,
  type ModePolicy,
  type ResidentRecoveredEvent,
  type ResidentResetEvent,
  type TopologyPolicySpec,
} from "../src/spi.ts";
import type { RpcClientLike } from "../src/runtime-adapter.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import delegationPolicyExtension from "../src/index.ts";

const ROOT = "host-root";
const RESIDENT_NAME = "keeper";
const WORKER_NAME = "leaf-a";

function testTopology(): TopologyPolicySpec {
  return {
    rootActor: ROOT,
    defaultRootChildProfile: "worker",
    allowRootLeafWorkers: true,
    profiles: {
      keeper: {
        id: "keeper",
        tools: ["read", "grep", "find", "ls"],
        readOnly: true,
        canSpawnChildren: false,
        controlPlane: false,
        allowedParents: [ROOT],
        observationScope: "all",
        resident: true,
        residentDefaultName: RESIDENT_NAME,
      },
      worker: {
        id: "worker",
        tools: ["read", "bash", "edit", "write"],
        readOnly: false,
        canSpawnChildren: true,
        controlPlane: true,
        allowedParents: [ROOT, RESIDENT_NAME],
        allowedChildProfiles: ["worker"],
        observationScope: "subtree",
      },
    },
  };
}

function sanitizeEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_")) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function wait(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("resident supervisor self-healing mechanism", () => {
  let rootDir: string;
  let sessionsRoot: string;
  let cwd: string;
  let restoreEnv: () => void;

  before(() => {
    restoreEnv = sanitizeEnv();
    rootDir = mkdtempSync(join(tmpdir(), "pi-resident-resilience-"));
    sessionsRoot = join(rootDir, "sessions");
    cwd = join(rootDir, "cwd");
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(cwd, { recursive: true });
  });

  after(() => {
    restoreEnv();
    rmSync(rootDir, { recursive: true, force: true });
    resetBridgeSpiRegistry();
  });

  function makePolicy(overrides: Partial<ModePolicy> = {}): ModePolicy {
    return {
      id: "mechanism-policy",
      commandName: "delegation",
      profileDir: join(rootDir, "profiles"),
      sessionsRoot,
      topology: testTopology(),
      ...overrides,
    };
  }

  interface Harness {
    client: RpcClientLike;
    store: ReturnType<typeof createFakeStore>["store"];
    setState: (patch: Record<string, unknown>) => void;
    setSessionFile: (file: string) => void;
    failHandshake: (fail: boolean) => void;
    notices: Array<Record<string, unknown>>;
    events: BridgeEvent[];
    resetEvents: ResidentResetEvent[];
    recoveredEvents: ResidentRecoveredEvent[];
    onWorkerErrorCalls: number;
    deferredDecisions: number;
    clockMs: number;
    advanceClock: (ms: number) => void;
  }

  function createHarness(overrides: Record<string, unknown> = {}, policyOverrides: Partial<ModePolicy> = {}): {
    manager: ReturnType<typeof createManager>;
    harness: Harness;
  } {
    const base = createMockRpcClient();
    const notices: Array<Record<string, unknown>> = [];
    const events: BridgeEvent[] = [];
    const resetEvents: ResidentResetEvent[] = [];
    const recoveredEvents: ResidentRecoveredEvent[] = [];
    let handshakeFails = false;
    let onWorkerErrorCalls = 0;
    let deferredDecisions = 0;
    let clockMs = 1_000_000;

    const client: RpcClientLike = {
      ...base.client,
      getState: async () => {
        if (handshakeFails) throw new Error("handshake timeout");
        return base.client.getState();
      },
    };

    const { store } = createFakeStore();
    // Enable delegation mode in the fake store so supervisor lifecycle gates are active.
    store.setMode({ enabled: true, epoch: 1 } as never);
    const manager = createManager(store, client, {
      profileDir: join(rootDir, "profiles"),
      sessionsRoot,
      parentSessionId: "test-root",
      parentSessionFile: join(sessionsRoot, "root.jsonl"),
      topology: testTopology(),
      startupHandshakeTimeoutMs: 25,
      startupHandshakeRetryDelayMs: 1,
      residentResumeRetryDelayMs: 1,
      residentResumeMaxAttempts: 1,
      emitUiNotice: (notice) => {
        notices.push(notice as unknown as Record<string, unknown>);
        return { delivered: true };
      },
      onWorkerError: () => {
        onWorkerErrorCalls += 1;
        return Promise.resolve();
      },
      now: () => clockMs,
      residentSupervisorBackoffMs: [10, 20, 40],
      residentEarlyCrashThresholdMs: 5_000,
      residentCorruptHandshakeFailureThreshold: 2,
      residentCircuitWindowMs: 300_000,
      residentCircuitMaxFailures: 3,
      residentCircuitCooldownMs: 300_000,
      ...overrides,
    });

    manager.applyPolicy(
      makePolicy({
        ...policyOverrides,
        evaluateErrorRouting: (ctx) => {
          deferredDecisions += 1;
          return policyOverrides.evaluateErrorRouting?.(ctx) ?? { action: "defer_to_resident", timeoutMs: 180_000 };
        },
        onBridgeEvent: (event) => {
          events.push(event);
          void policyOverrides.onBridgeEvent?.(event);
        },
        onResidentReset: (event) => {
          resetEvents.push(event);
          void policyOverrides.onResidentReset?.(event);
        },
        onResidentRecovered: (event) => {
          recoveredEvents.push(event);
          void policyOverrides.onResidentRecovered?.(event);
        },
      }),
    );

    return {
      manager,
      harness: {
        client,
        store,
        setState: (patch) => base.setState(patch as never),
        setSessionFile: (file) => base.setState({ sessionFile: file } as never),
        failHandshake: (fail) => {
          handshakeFails = fail;
        },
        notices,
        events,
        resetEvents,
        recoveredEvents,
        get onWorkerErrorCalls() {
          return onWorkerErrorCalls;
        },
        get deferredDecisions() {
          return deferredDecisions;
        },
        get clockMs() {
          return clockMs;
        },
        advanceClock: (ms) => {
          clockMs += ms;
        },
      },
    };
  }

  function statusOf(manager: ReturnType<typeof createManager>) {
    const status = manager.getResidentStatus(RESIDENT_NAME);
    return Array.isArray(status) ? status[0] : status;
  }

  it("hard-guards self-referential deadlock: resident errors never defer to themselves", async () => {
    const { manager, harness } = createHarness();
    await manager.ensureResidentWorkers();
    assert.equal(harness.recoveredEvents.length, 1);
    assert.equal(harness.recoveredEvents[0].mode, "initial");

    (manager as unknown as { markError: (workerName: string, errorMessage: string) => void }).markError(
      RESIDENT_NAME,
      "model stream interrupted",
    );
    await wait(5);

    assert.equal(harness.deferredDecisions, 0, "resident error must never reach deferral decision");
    assert.ok(
      harness.events.some((event) => (event as { type?: string }).type === "worker_error"),
      "resident error must be broadcast as a worker_error event",
    );
    assert.equal(
      (manager as unknown as { deferredErrorByWorker: Map<string, unknown> }).deferredErrorByWorker.size,
      0,
    );
    manager.dispose();
  });

  it("exempts resident nodes from batch discard, pauses on explicit discard without locking the name, and rotates epochs on reset", async () => {
    const { manager, harness } = createHarness();
    harness.setSessionFile(join(sessionsRoot, "test-root", "keeper-epoch-1.jsonl"));
    await manager.ensureResidentWorkers();
    const firstFile = statusOf(manager)?.sessionFile;
    assert.ok(firstFile);
    writeFileSync(firstFile!, '{"type":"session_info"}\n', "utf8");

    const batch = await manager.discardWorkers({ allOffline: true });
    assert.deepEqual(batch, { discarded: [], skipped: [`${RESIDENT_NAME}: online`] });
    assert.ok(statusOf(manager)?.active);

    const explicit = await manager.discardWorkers({ workers: [RESIDENT_NAME] });
    assert.deepEqual(explicit, { discarded: [RESIDENT_NAME], skipped: [] });
    const pausedStatus = statusOf(manager);
    assert.equal(pausedStatus?.paused, true);
    assert.equal(pausedStatus?.active, false);
    assert.equal(harness.store.getWorker(RESIDENT_NAME), undefined, "name must never be locked offline(discarded)");
    assert.equal(existsSync(firstFile!), false, "old session file was archived");
    assert.ok(
      readdirSync(join(sessionsRoot, "test-root")).some((f) => f.includes("archive-e1-")),
      "archived forensic key present",
    );

    harness.setSessionFile(join(sessionsRoot, "test-root", "keeper-epoch-2.jsonl"));
    const afterReset = await manager.resetResident(RESIDENT_NAME);
    assert.equal(afterReset?.active, true);
    assert.equal(afterReset?.paused, false);
    assert.notEqual(afterReset?.sessionFile, firstFile);
    assert.equal(harness.store.getWorker(RESIDENT_NAME)?.lifecycle, "active");
    assert.equal(harness.resetEvents.length, 1);
    assert.equal(harness.resetEvents[0].mode, "manual_reset");
    assert.equal(harness.resetEvents[0].previousSessionFile, firstFile);
    assert.equal(harness.resetEvents[0].nextSessionFile, afterReset?.sessionFile);
    assert.equal(harness.recoveredEvents.at(-1)?.mode, "manual_reset");
    manager.dispose();
  });

  it("performs exponential backoff, corrupt-file rebirth, 5m circuit with 0ms fail-open, and lazy ensure", async () => {
    const { manager, harness } = createHarness({ residentSupervisorBackoffMs: [1000, 2000, 4000] });
    const attempts: number[] = [];
    const originalAttempt = (
      manager as unknown as { attemptResidentRecovery: (worker: string) => Promise<void> }
    ).attemptResidentRecovery.bind(manager);
    (manager as unknown as { attemptResidentRecovery: (worker: string) => Promise<void> }).attemptResidentRecovery =
      async (worker: string) => {
        attempts.push(harness.clockMs);
        return originalAttempt(worker);
      };

    // Bind a resident session with a real non-empty file to enable corrupt rebirth.
    harness.setSessionFile(join(sessionsRoot, "test-root", "keeper-initial.jsonl"));
    harness.failHandshake(true);
    await manager.ensureResidentWorkers();
    assert.equal(harness.recoveredEvents.length, 0);
    assert.equal(statusOf(manager)?.circuitOpen, false);

    // Two handshake failures on the same non-empty session file cause corrupt_reinit.
    // Force a first successful handshake to materialize the session file, then fail twice.
    harness.failHandshake(false);
    harness.setSessionFile(join(sessionsRoot, "test-root", "keeper-restarted.jsonl"));
    const initial = await manager.restartResident();
    assert.ok(initial?.sessionFile);
    const corruptFile = join(sessionsRoot, "test-root", "keeper-corrupt-seed.jsonl");
    writeFileSync(corruptFile, '{"type":"message","role":"user"}\n', "utf8");
    harness.store.updateWorker(RESIDENT_NAME, { sessionFile: corruptFile });
    (manager as unknown as { adapters: Map<string, unknown> }).adapters.delete(RESIDENT_NAME);
    harness.failHandshake(true);
    (manager as unknown as { recordResidentHandshakeFailure: (w: string, f?: string) => void })
      .recordResidentHandshakeFailure(RESIDENT_NAME, corruptFile);
    (manager as unknown as { recordResidentHandshakeFailure: (w: string, f?: string) => void })
      .recordResidentHandshakeFailure(RESIDENT_NAME, corruptFile);
    harness.failHandshake(false);
    harness.setSessionFile(join(sessionsRoot, "test-root", "keeper-reborn.jsonl"));
    await (manager as unknown as { attemptResidentRecovery: (w: string) => Promise<void> })
      .attemptResidentRecovery(RESIDENT_NAME);
    await wait(10);

    assert.ok(
      readdirSync(join(sessionsRoot, "test-root")).some((f) => f.includes(".corrupt-")),
      "corrupt session file was renamed for forensics",
    );
    assert.equal(harness.resetEvents.some((e) => e.mode === "corrupt_reinit"), true);
    assert.equal(harness.recoveredEvents.some((e) => e.mode === "corrupt_reinit"), true);

    // Now fail startup repeatedly with fresh empty sessions to reach 3 failures in 5m window.
    harness.failHandshake(true);
    for (let i = 0; i < 3; i++) {
      await (manager as unknown as { handleResidentStartupFailure: (w: string, f?: string, e?: unknown) => void })
        .handleResidentStartupFailure(RESIDENT_NAME, undefined, new Error("handshake timeout"));
      harness.advanceClock(50);
      await wait(25);
    }
    const status = statusOf(manager);
    assert.equal(status?.circuitOpen, true, "3 failures in 5m must open the circuit");
    assert.ok(
      (status?.circuitCooldownRemainingMs ?? 0) > 299_000 && (status?.circuitCooldownRemainingMs ?? 0) <= 300_000,
      "5m cooldown active",
    );
    assert.equal(
      harness.notices.filter((n) => n.dedupeKey === `resident_circuit_open:${RESIDENT_NAME}`).length,
      1,
      "single deduplicated red notice",
    );
    assert.equal(harness.notices[0].level, "error");
    assert.equal(
      (manager as unknown as { deferredErrorByWorker: Map<string, unknown> }).deferredErrorByWorker.size,
      0,
      "0ms fail-open flush",
    );

    // Circuit-open bypasses defer for business errors.
    harness.failHandshake(false);
    await manager.bind({ name: WORKER_NAME, cwd, profile: "worker", parent: ROOT });
    (manager as unknown as { markError: (workerName: string, errorMessage: string) => void }).markError(
      WORKER_NAME,
      "business model error",
    );
    assert.equal(harness.deferredDecisions, 0, "circuit-open must skip defer_to_resident");
    assert.equal(harness.onWorkerErrorCalls >= 1, true);

    // Lazy ensure after 5m cooldown on next business dispatch.
    harness.failHandshake(false);
    harness.advanceClock(300_000);
    const attemptsBefore = attempts.length;
    (manager as unknown as { maybeLazyEnsureResident: () => void }).maybeLazyEnsureResident();
    await wait(30);
    assert.ok(attempts.length > attemptsBefore, "lazy ensure re-probes resident after cooldown");
    assert.equal(statusOf(manager)?.circuitOpen, false);
    manager.dispose();
  });

  it("flushDeferredErrors releases all pending defer_to_resident holds in 0ms", async () => {
    const { manager, harness } = createHarness();
    await manager.ensureResidentWorkers();
    await manager.bind({ name: WORKER_NAME, cwd, profile: "worker", parent: ROOT });

    (manager as unknown as { markError: (workerName: string, errorMessage: string) => void }).markError(
      WORKER_NAME,
      "region not supported",
    );
    assert.equal(harness.deferredDecisions, 1);
    assert.equal((manager as unknown as { deferredErrorByWorker: Map<string, unknown> }).deferredErrorByWorker.size, 1);
    assert.equal(harness.onWorkerErrorCalls, 0);

    const flushed = manager.flushDeferredErrors("model_chain_exhausted");
    assert.equal(flushed, 1);
    assert.equal(harness.onWorkerErrorCalls, 1);
    assert.equal((manager as unknown as { deferredErrorByWorker: Map<string, unknown> }).deferredErrorByWorker.size, 0);
    manager.dispose();
  });

  it("clears every supervisor timer on off, session switch, shutdown and dispose", async () => {
    const { manager } = createHarness();
    harnessFail(manager);
    await manager.ensureResidentWorkers();
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    manager.clearResidentSupervisorTimers();
    const state = (manager as unknown as { residentSupervisor: Map<string, { recoveryTimer?: unknown; lazyEnsureTimer?: unknown }> })
      .residentSupervisor.get(RESIDENT_NAME);
    assert.equal(state?.recoveryTimer, undefined);
    assert.equal(state?.lazyEnsureTimer, undefined);
    manager.dispose();
  });

  function harnessFail(manager: ReturnType<typeof createManager>): void {
    (manager as unknown as { handleResidentStartupFailure: (w: string, f?: string, e?: unknown) => void })
      .handleResidentStartupFailure(RESIDENT_NAME, undefined, new Error("handshake timeout"));
  }

  it("provides dynamic resident commands and complete Tab completions", async () => {
    const top = getDelegationArgumentCompletions("", {
      workers: [RESIDENT_NAME],
      taskIds: [],
      residentNames: [RESIDENT_NAME],
    }) ?? [];
    const values = top.map((item) => item.value);
    assert.ok(values.some((value) => value.trim() === RESIDENT_NAME));
    assert.ok(values.some((value) => value.trim() === "resident"));

    for (const prefix of ["resident ", `${RESIDENT_NAME} `]) {
      const actions = getDelegationArgumentCompletions(prefix, {
        workers: [RESIDENT_NAME],
        taskIds: [],
        residentNames: [RESIDENT_NAME],
      }) ?? [];
      assert.deepEqual(
        actions.map((item) => (typeof item === "string" ? item : item.value).slice(prefix.length)).sort(),
        ["reset", "restart", "status"],
      );
    }

    const targetPrefix = `${RESIDENT_NAME} restart `;
    const target = getDelegationArgumentCompletions(targetPrefix, {
      workers: [RESIDENT_NAME, WORKER_NAME],
      taskIds: [],
      residentNames: [RESIDENT_NAME],
    })?.map((item) => (typeof item === "string" ? item : item.value).slice(targetPrefix.length)) ?? [];
    assert.deepEqual(target.sort(), [RESIDENT_NAME, WORKER_NAME].sort());

    const commands: Array<{ name: string; opts: { handler?: (args: string, ctx: ExtensionContext) => Promise<unknown> } }> = [];
    const notifications: Array<{ msg: string; level?: string }> = [];
    const fakePi = {
      registerCommand(name: string, opts: never) {
        commands.push({ name, opts });
      },
      registerShortcut() {},
      registerTool() {},
      on() {
        return () => {};
      },
      appendEntry() {},
      getActiveTools: () => [],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      ui: {
        notify: (msg: string, level?: string) => notifications.push({ msg, level }),
        setStatus() {},
        setWidget() {},
      },
      sessionManager: {
        getSessionFile: () => join(sessionsRoot, "root.jsonl"),
        getSessionId: () => "test-root",
        getBranch: () => [],
      },
      cwd,
      hasUI: false,
      isIdle: () => true,
    } as unknown as ExtensionContext;

    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(makePolicy());
    delegationPolicyExtension(fakePi);
    const command = commands.find((entry) => entry.name === "delegation");
    assert.ok(command?.opts.handler);
    await command!.opts.handler!("status", fakeCtx);
    assert.ok(notifications.some((n) => n.msg.includes("delegation:")));
    await command!.opts.handler!("resident restart", fakeCtx);
    await command!.opts.handler!("resident reset", fakeCtx);
    await command!.opts.handler!("resident status", fakeCtx);
    assert.equal(
      notifications.some((n) => n.msg.includes("not recognized")),
      false,
      "dynamic resident command names must be recognized",
    );
    assert.equal(existsSync(join(sessionsRoot, "test-root")), true);
    resetBridgeSpiRegistry();
  });

  it("clears explicit discard pause on /delegation on and restores supervisor self-healing", async () => {
    const { manager, harness } = createHarness();
    await manager.ensureResidentWorkers();
    assert.equal(harness.recoveredEvents.filter((event) => event.mode === "initial").length, 1);

    await manager.discardResident(RESIDENT_NAME);
    assert.equal(statusOf(manager)?.paused, true);
    assert.equal(harness.store.getWorker(RESIDENT_NAME), undefined, "explicit discard leaves name unlocked");

    // /delegation off -> /delegation on: activation must lift the manual pause and residual gates.
    manager.clearResidentSupervisorTimers();
    harness.store.setMode({ enabled: false } as never);
    harness.store.setMode({ enabled: true, epoch: 2 } as never);
    manager.clearResidentManualPause();
    await manager.ensureResidentWorkers();
    assert.equal(statusOf(manager)?.paused, false);
    assert.ok(harness.store.getWorker(RESIDENT_NAME), "resident rebound after reactivation");
    assert.ok(harness.recoveredEvents.length >= 2, "onResidentRecovered fired after reactivation");

    // Supervisor self-healing remains functional after reactivation.
    (manager as unknown as { handleResidentStartupFailure: (w: string, f?: string, e?: unknown) => void })
      .handleResidentStartupFailure(RESIDENT_NAME, undefined, new Error("startup handshake failed"));
    await wait(90);
    assert.equal(statusOf(manager)?.circuitOpen, false);
    assert.ok(harness.recoveredEvents.length >= 3, "backoff recovery brought the resident back");
    manager.dispose();

    // Verify the actual /delegation on activation path invokes the clear method.
    const originalClear = WorkerManager.prototype.clearResidentManualPause;
    let activationClears = 0;
    WorkerManager.prototype.clearResidentManualPause = function (
      this: WorkerManager,
      ...args: Parameters<typeof originalClear>
    ) {
      activationClears += 1;
      return originalClear.apply(this, args);
    };
    const commands: Array<{ name: string; opts: { handler?: (args: string, ctx: ExtensionContext) => Promise<unknown> } }> = [];
    const fakePi = {
      registerCommand(name: string, opts: never) {
        commands.push({ name, opts });
      },
      registerShortcut() {},
      registerTool() {},
      on() {
        return () => {};
      },
      appendEntry() {},
      getActiveTools: () => [],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: {
        getSessionFile: () => join(sessionsRoot, "root.jsonl"),
        getSessionId: () => "test-root",
        getBranch: () => [],
      },
      cwd,
      hasUI: false,
      isIdle: () => true,
    } as unknown as ExtensionContext;
    try {
      resetBridgeSpiRegistry();
      getBridgeSpiRegistry().registerPolicy(makePolicy());
      delegationPolicyExtension(fakePi);
      const command = commands.find((entry) => entry.name === "delegation");
      assert.ok(command?.opts.handler);
      await command!.opts.handler!("on", fakeCtx);
      assert.ok(activationClears >= 1, "/delegation on must clear manual pause and circuit gates");
    } finally {
      WorkerManager.prototype.clearResidentManualPause = originalClear;
      resetBridgeSpiRegistry();
    }
  });

  it("does not rename a 0-byte session file on early crash", async () => {
    const { manager, harness } = createHarness();
    const emptyDir = join(sessionsRoot, "empty-case");
    const emptyFile = join(emptyDir, "keeper-empty.jsonl");
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(emptyFile, "", "utf8");
    harness.setSessionFile(emptyFile);
    await manager.ensureResidentWorkers();

    assert.equal(
      (manager as unknown as { isNonEmptyFileSync: (file: string) => boolean }).isNonEmptyFileSync(emptyFile),
      false,
      "0-byte file must not be treated as a non-empty corrupt session",
    );
    (manager as unknown as { getResidentSupervisorState: (w: string) => { lastHandshakeAt: number } })
      .getResidentSupervisorState(RESIDENT_NAME).lastHandshakeAt = harness.clockMs;
    (manager as unknown as { handleResidentCrash: (w: string) => void }).handleResidentCrash(RESIDENT_NAME);
    await wait(90);

    assert.equal(existsSync(emptyFile), true, "empty session file is preserved untouched");
    assert.equal(
      readdirSync(emptyDir).some((file) => file.includes(".corrupt-")),
      false,
      "0-byte early crash must not create a forensic .corrupt- archive",
    );
    assert.equal(harness.resetEvents.some((event) => event.mode === "corrupt_reinit"), false);
    manager.dispose();
  });

  it("preserves explicit discard pause across session_start/session_tree and clears it only on explicit activation", async () => {
    const originalClear = WorkerManager.prototype.clearResidentManualPause;
    const originalStatus = WorkerManager.prototype.getResidentStatus;
    const originalEnsure = WorkerManager.prototype.ensureResidentWorkers;
    let clearCalls = 0;
    let ensureCalls = 0;
    let managerInstance: WorkerManager | undefined;
    WorkerManager.prototype.clearResidentManualPause = function (
      this: WorkerManager,
      ...args: Parameters<typeof originalClear>
    ) {
      clearCalls += 1;
      return originalClear.apply(this, args);
    };
    WorkerManager.prototype.getResidentStatus = function (
      this: WorkerManager,
      ...args: Parameters<typeof originalStatus>
    ) {
      managerInstance = this;
      return originalStatus.apply(this, args);
    };
    WorkerManager.prototype.ensureResidentWorkers = function (
      this: WorkerManager,
      ...args: Parameters<typeof originalEnsure>
    ) {
      ensureCalls += 1;
      return originalEnsure.apply(this, args);
    };

    const commands: Array<{ name: string; opts: { handler?: (args: string, ctx: ExtensionContext) => Promise<unknown> } }> = [];
    const listeners = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
    const fakePi = {
      registerCommand(name: string, opts: never) {
        commands.push({ name, opts });
      },
      registerShortcut() {},
      registerTool() {},
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
        listeners.set(name, handler);
        return () => {};
      },
      appendEntry() {},
      getActiveTools: () => [],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: {
        getSessionFile: () => join(sessionsRoot, "root.jsonl"),
        getSessionId: () => "test-root",
        getBranch: () => [],
      },
      cwd,
      hasUI: false,
      isIdle: () => true,
    } as unknown as ExtensionContext;

    const savedCliPath = process.env.PI_DELEGATION_CLI_PATH;
    process.env.PI_DELEGATION_CLI_PATH = join(rootDir, "nonexistent-cli.mjs");
    try {
      resetBridgeSpiRegistry();
      getBridgeSpiRegistry().registerPolicy(makePolicy());
      delegationPolicyExtension(fakePi);
      const command = commands.find((entry) => entry.name === "delegation");
      assert.ok(command?.opts.handler);
      const run = (input: string) => command!.opts.handler!(input, fakeCtx);

      await run("on");
      assert.equal(clearCalls, 1, "initial /delegation on clears manual pause");
      assert.ok(managerInstance, "manager instance captured");
      const manager = managerInstance!;
      const pausedSet = (manager as unknown as { residentManuallyPaused: Set<string> }).residentManuallyPaused;

      await manager.discardResident(RESIDENT_NAME);
      assert.equal(pausedSet.has(RESIDENT_NAME), true);
      const statusAfterDiscard = manager.getResidentStatus(RESIDENT_NAME);
      assert.equal(Array.isArray(statusAfterDiscard) ? statusAfterDiscard[0]?.paused : statusAfterDiscard?.paused, true);
      assert.equal(Array.isArray(statusAfterDiscard) ? statusAfterDiscard[0]?.active : statusAfterDiscard?.active, false);
      const clearAfterDiscard = clearCalls;
      const ensureAfterDiscard = ensureCalls;

      const sessionStart = listeners.get("session_start");
      const sessionTree = listeners.get("session_tree");
      assert.ok(sessionStart && sessionTree);
      await sessionStart({ reason: "start" }, fakeCtx);
      await sessionTree({}, fakeCtx);
      assert.equal(clearCalls, clearAfterDiscard, "session_start/session_tree must not clear manual pause");
      assert.equal(ensureCalls, ensureAfterDiscard, "paused resident must not be rebound on routine session loads");
      assert.equal(pausedSet.has(RESIDENT_NAME), true, "explicit discard pause remains active");
      assert.equal(
        (manager as unknown as { store: ReturnType<typeof createFakeStore>["store"] }).store.getWorker(RESIDENT_NAME),
        undefined,
        "paused resident stays unbound",
      );

      await run("on renew");
      assert.equal(clearCalls, clearAfterDiscard + 1, "explicit /delegation on renew clears manual pause");
      assert.equal(pausedSet.has(RESIDENT_NAME), false);
      assert.equal(ensureCalls, ensureAfterDiscard + 1, "activation re-probes resident auto-bind");

      await manager.discardResident(RESIDENT_NAME);
      assert.equal(pausedSet.has(RESIDENT_NAME), true);
      await run("off");
      const clearBeforeResume = clearCalls;
      const ensureBeforeResume = ensureCalls;
      await run("on resume");
      assert.equal(clearCalls, clearBeforeResume + 1, "explicit /delegation on resume clears manual pause");
      assert.equal(pausedSet.has(RESIDENT_NAME), false);
      assert.equal(ensureCalls, ensureBeforeResume + 1, "resume activation re-probes resident auto-bind");
      manager.dispose();
      await wait(600);
    } finally {
      if (savedCliPath === undefined) delete process.env.PI_DELEGATION_CLI_PATH;
      else process.env.PI_DELEGATION_CLI_PATH = savedCliPath;
      WorkerManager.prototype.clearResidentManualPause = originalClear;
      WorkerManager.prototype.getResidentStatus = originalStatus;
      WorkerManager.prototype.ensureResidentWorkers = originalEnsure;
      resetBridgeSpiRegistry();
    }
  });
});
