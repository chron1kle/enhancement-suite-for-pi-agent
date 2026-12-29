import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { procDirForPid, runStartupOrphanSweep, writeSessionProfile } from "../src/runtime-profile.ts";
import { SessionLeaseManager, sessionLeasePaths } from "../src/session-lease.ts";
import type { BridgeEvent, ModePolicy } from "../src/spi.ts";
import {
  buildPersistedDelegationState,
  computeDelegationStateFingerprint,
  DEFAULT_STATE_ENTRY_TYPE as STATE_ENTRY_TYPE,
  DelegationStateStore,
  deriveLiveTelemetryPath,
} from "../src/state.ts";
import { STW_WAITERS_DIR, StwPauseController } from "../src/stw-pause.ts";
import {
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  matchesModelMixerKey,
} from "../src/tui-panel.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

function makeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    dim: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    inverse: (text: string) => text,
    strikethrough: (text: string) => text,
  } as unknown as Theme;
}

function makeFakeTui(): TUI & { renderCount: number } {
  const tui = {
    renderCount: 0,
    terminal: { columns: 100, rows: 30 },
    requestRender() {
      tui.renderCount += 1;
    },
    setFocus() {},
    start() {},
    stop() {},
  };
  return tui as unknown as TUI & { renderCount: number };
}

function makeExtensionHarness(
  branchEntries: Array<{ type: string; customType?: string; data?: unknown }>,
  sessionFile: string,
  dir: string,
  options: { idle?: boolean; mode?: "tui" | "headless" } = {},
) {
  let idle = options.idle ?? true;
  const notifications: Array<{ msg: string; level?: string }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const shortcuts = new Map<string, { handler: (ctx: ExtensionContext) => Promise<void> | void }>();
  const customCalls: Array<{ component: unknown; done: () => void }> = [];
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool() {},
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, spec);
    },
    registerShortcut(key: string, spec: { handler: (ctx: ExtensionContext) => Promise<void> | void }) {
      shortcuts.set(key, spec);
    },
    appendEntry(customType: string, data?: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    setModel: async () => true,
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: dir,
    hasUI: true,
    mode: options.mode ?? "tui",
    isIdle: () => idle,
    model: { provider: "mock", id: "primary-a" },
    modelRegistry: {
      getAvailable: () => [
        { provider: "mock", id: "primary-a", reasoning: true, thinkingLevels: ["low", "medium", "high"] },
        { provider: "mock", id: "alt-b", reasoning: true, thinkingLevels: ["low", "medium", "high"] },
      ],
      find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    },
    ui: {
      theme: makeTheme(),
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      setStatus() {},
      setWidget() {},
      setEditorComponent() {},
      addAutocompleteProvider() {},
      custom: async (factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => unknown) => {
        let resolveDone!: () => void;
        const donePromise = new Promise<void>((r) => {
          resolveDone = r;
        });
        const comp = factory(makeFakeTui(), makeTheme(), {}, () => resolveDone());
        customCalls.push({ component: comp, done: resolveDone });
        await donePromise;
      },
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getSessionId: () => "sess-m105a",
      getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    handlers,
    commands,
    shortcuts,
    notifications,
    customCalls,
    setIdle(value: boolean) {
      idle = value;
    },
  };
}

test("Track 1: applyPolicy reads hooks dynamically with policy as `this` and disposes old policy before swap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t1-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const events: string[] = [];
    const thisChecks: Array<{ hook: string; matchedPolicy: boolean }> = [];
    const manager = createManager(store, mock.client, { profileDir: dir });

    const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
    topology.profiles.worker = {
      ...topology.profiles.worker!,
      allowPolicyAction: true,
    };
    topology.profiles.resident = {
      id: "resident",
      tools: ["read"],
      readOnly: true,
      resident: true,
      residentDefaultName: "res-1",
      silentLifecycle: true,
    };

    const policyA: ModePolicy = {
      ...createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
      topology,
      discardGraceMs: 11_111,
      legacySessionsDirs: [join(dir, "legacy-a")],
      onBridgeEvent(event) {
        thisChecks.push({ hook: "onBridgeEvent:A", matchedPolicy: this === policyA });
        events.push(`A:${event.type}`);
      },
      onPolicyAction(req) {
        thisChecks.push({ hook: "onPolicyAction:A", matchedPolicy: this === policyA });
        return { version: "A", action: req.action };
      },
      evaluateErrorRouting() {
        thisChecks.push({ hook: "evaluateErrorRouting:A", matchedPolicy: this === policyA });
        return "deliver";
      },
      resolveSystemPrompt() {
        thisChecks.push({ hook: "resolveSystemPrompt:A", matchedPolicy: this === policyA });
        return { content: "prompt-A" };
      },
      extraWorkerEnv() {
        thisChecks.push({ hook: "extraWorkerEnv:A", matchedPolicy: this === policyA });
        return { EXTRA_TAG: "A" };
      },
      getErrorHandlingConfig() {
        thisChecks.push({ hook: "getErrorHandlingConfig:A", matchedPolicy: this === policyA });
        return { rules: [] };
      },
      dispose() {
        events.push("dispose:A");
      },
    };

    manager.applyPolicy(policyA);
    assert.equal(manager.getDiscardGraceMs(), 11_111);
    assert.deepEqual(manager.getLegacySessionsDirs(), [join(dir, "legacy-a")]);

    // Mutate hooks in place on policyA (mirrors wireDaemonRuntime on switchSession).
    policyA.discardGraceMs = 22_222;
    policyA.legacySessionsDirs = [join(dir, "legacy-b")];
    policyA.onBridgeEvent = function (event) {
      thisChecks.push({ hook: "onBridgeEvent:A2", matchedPolicy: this === policyA });
      events.push(`A2:${event.type}`);
    };
    policyA.onPolicyAction = function (req) {
      thisChecks.push({ hook: "onPolicyAction:A2", matchedPolicy: this === policyA });
      return { version: "A2", action: req.action };
    };
    policyA.evaluateErrorRouting = function () {
      thisChecks.push({ hook: "evaluateErrorRouting:A2", matchedPolicy: this === policyA });
      return "deliver";
    };
    policyA.getErrorHandlingConfig = function () {
      thisChecks.push({ hook: "getErrorHandlingConfig:A2", matchedPolicy: this === policyA });
      return { rules: [] };
    };
    policyA.resolveSystemPrompt = function () {
      thisChecks.push({ hook: "resolveSystemPrompt:A2", matchedPolicy: this === policyA });
      return { content: "prompt-A2" };
    };
    policyA.extraWorkerEnv = function () {
      thisChecks.push({ hook: "extraWorkerEnv:A2", matchedPolicy: this === policyA });
      return { EXTRA_TAG: "A2" };
    };
    policyA.hasActiveOutputWatchers = function () {
      thisChecks.push({ hook: "hasActiveOutputWatchers:A2", matchedPolicy: this === policyA });
      return true;
    };
    policyA.onWorkerOutputFrame = function () {
      thisChecks.push({ hook: "onWorkerOutputFrame:A2", matchedPolicy: this === policyA });
    };

    assert.equal(manager.getDiscardGraceMs(), 22_222);
    assert.deepEqual(manager.getLegacySessionsDirs(), [join(dir, "legacy-b")]);
    manager.refreshErrorHandlingConfig();

    await manager.bind({ name: "res-1", cwd: dir, profile: "resident" });
    await manager.bind({ name: "w-1", cwd: dir, profile: "worker" });

    const actionRes = await manager.dispatchIpc("w-1", "policy_action", { action: "ping" });
    assert.deepEqual(actionRes, { version: "A2", action: "ping" });

    // Trigger evaluateErrorRouting via markError with an online resident present.
    (manager as unknown as { markError: (w: string, msg: string) => boolean }).markError(
      "w-1",
      "transient failure",
    );
    await waitForMicrotasks();

    assert.ok(events.some((e) => e.startsWith("A2:")), "mutated onBridgeEvent must fire");
    assert.equal(events.some((e) => e.startsWith("A:")), false, "stale onBridgeEvent must never fire");
    assert.ok(thisChecks.some((c) => c.hook === "evaluateErrorRouting:A2"));
    assert.ok(thisChecks.some((c) => c.hook === "onPolicyAction:A2"));
    assert.ok(thisChecks.some((c) => c.hook === "resolveSystemPrompt:A2"));
    assert.ok(thisChecks.some((c) => c.hook === "extraWorkerEnv:A2"));
    assert.ok(thisChecks.some((c) => c.hook === "getErrorHandlingConfig:A2"));
    for (const check of thisChecks) {
      assert.equal(check.matchedPolicy, true, `expected this === policyA for ${check.hook}`);
    }

    // Swapping to policyB disposes policyA before policyB handles new events.
    const policyB: ModePolicy = {
      ...createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
      onBridgeEvent(event) {
        events.push(`B:${event.type}:${this === policyB}`);
      },
    };
    manager.applyPolicy(policyB);
    assert.equal(events.includes("dispose:A"), true);
    await manager.unbind("w-1", { mode: "suspend" });
    await waitForMicrotasks();
    assert.ok(events.some((e) => e.startsWith("B:") && e.endsWith(":true")));
    await manager.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 1: notifySessionChanged omits persistentRoot so policy.profileDir never overwrites external root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t1-notify-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    const received: Array<Record<string, unknown>> = [];
    const policy = createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") });
    policy.onSessionChanged = (info) => {
      received.push({ ...info });
    };
    resetBridgeSpiRegistry();
    const h = makeExtensionHarness([], mainFile, dir);
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(policy);

    for (const fn of h.handlers.get("session_before_fork") ?? []) await fn({}, h.ctx);
    assert.equal(received.length, 1);
    assert.equal("persistentRoot" in received[0]!, false, "persistentRoot must be omitted");
    assert.equal(received[0]!.persistentRoot, undefined);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: stopAll stops adapters in bounded concurrent batches (Promise.allSettled) and isolates errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t2-stopall-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    let activeStops = 0;
    let maxConcurrentStops = 0;
    let stopCalls = 0;
    const manager = createManager(store, createMockRpcClient().client, {
      profileDir: dir,
      createAdapter: () => {
        const mock = createMockRpcClient();
        const adapter = createPiRpcAdapter(mock.client);
        const origStop = adapter.stop.bind(adapter);
        adapter.stop = async () => {
          stopCalls += 1;
          const idx = stopCalls;
          activeStops += 1;
          maxConcurrentStops = Math.max(maxConcurrentStops, activeStops);
          await new Promise((resolve) => setTimeout(resolve, 25));
          activeStops -= 1;
          if (idx === 2) throw new Error("simulated stop failure");
          await origStop();
        };
        return adapter;
      },
    });
    for (let i = 1; i <= 7; i += 1) {
      await manager.bind({ name: `w-${i}`, cwd: dir, profile: "worker" });
    }
    await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    assert.equal(stopCalls, 7);
    assert.ok(maxConcurrentStops >= 2, `expected concurrent stopAll, got ${maxConcurrentStops}`);
    assert.ok(maxConcurrentStops <= 5, `expected bounded batch <= 5, got ${maxConcurrentStops}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: resume path avoids duplicate stopAll across session_before_switch -> session_shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t2-dedupe-stop-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  const origStopAll = WorkerManager.prototype.stopAll;
  let stopAllCount = 0;
  WorkerManager.prototype.stopAll = async function (...args) {
    stopAllCount += 1;
    return origStopAll.apply(this, args);
  };
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const h = makeExtensionHarness([], mainFile, dir);
    delegationPolicyExtension(h.pi);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);
    stopAllCount = 0;

    for (const fn of h.handlers.get("session_before_switch") ?? []) {
      await fn({ reason: "resume", targetSessionFile: mainFile }, h.ctx);
    }
    assert.equal(stopAllCount, 1);

    for (const fn of h.handlers.get("session_shutdown") ?? []) {
      await fn({ reason: "resume", targetSessionFile: mainFile }, h.ctx);
    }
    assert.equal(stopAllCount, 1, "same-file resume must not invoke stopAll twice");
  } finally {
    WorkerManager.prototype.stopAll = origStopAll;
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: agy-adapter and bg-manager use async execFile for Windows taskkill (no spawnSync)", () => {
  const agySrc = readFileSync(new URL("../src/agy-adapter.ts", import.meta.url), "utf8");
  const bgSrc = readFileSync(new URL("../src/bg-manager.ts", import.meta.url), "utf8");
  assert.equal(/spawnSync\s*\(\s*["']taskkill["']/.test(agySrc), false);
  assert.equal(/spawnSync\s*\(\s*["']taskkill["']/.test(bgSrc), false);
  assert.match(agySrc, /execFile\(\s*"taskkill"/);
  assert.match(bgSrc, /execFile\(\s*"taskkill"/);
});

test("Track 2: StwPauseController skips waitersDir I/O when unpaused and caches while paused", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t2-stw-"));
  const prevPauseFile = process.env.PI_DELEGATION_STW_PAUSE_FILE;
  const prevGroupDir = process.env.PI_DELEGATION_SESSION_GROUP_DIR;
  delete process.env.PI_DELEGATION_STW_PAUSE_FILE;
  delete process.env.PI_DELEGATION_SESSION_GROUP_DIR;
  try {
    let clock = 1_000_000;
    const controller = new StwPauseController({
      sessionGroupDir: dir,
      isWriter: true,
      actor: "root",
      now: () => clock,
      isPidAlive: () => true,
    });
    // Non-paused: creating waiters dir with a dummy file must NOT even be read.
    mkdirSync(join(dir, STW_WAITERS_DIR), { recursive: true });
    writeFileSync(
      join(dir, STW_WAITERS_DIR, "ghost.json"),
      JSON.stringify({ actor: "ghost", pid: process.pid, phase: "paused", enteredAt: clock, epoch: 0 }),
      "utf8",
    );
    assert.deepEqual(controller.listActiveWaiters(), []);

    // Paused: writeWaiter invalidates cache; reading returns w1 and caches within 500ms TTL.
    controller.setPaused(true, { now: clock });
    assert.equal(existsSync(join(dir, STW_WAITERS_DIR, "ghost.json")), false, "ghost from old epoch pruned on pause");
    controller.writeWaiter("paused", 1, undefined, "w1");
    const first = controller.listActiveWaiters();
    assert.equal(first.length, 1);
    assert.equal(first[0]!.actor, "w1");
    // Same TTL window returns the cached array reference without re-reading disk.
    const sameRef = controller.listActiveWaiters();
    assert.strictEqual(sameRef, first, "expected cached waiters array within TTL");
    // Adding a new waiter file updates waitersDir mtime/dirSig and is detected immediately.
    writeFileSync(
      join(dir, STW_WAITERS_DIR, "w2.json"),
      JSON.stringify({ actor: "w2", pid: process.pid, phase: "paused", enteredAt: clock, epoch: 1 }),
      "utf8",
    );
    const afterNewFile = controller.listActiveWaiters();
    assert.equal(afterNewFile.length, 2);
    // In-place content edit without changing dirSig stays cached until TTL expires.
    writeFileSync(
      join(dir, STW_WAITERS_DIR, "w2.json"),
      JSON.stringify({ actor: "w2-updated", pid: process.pid, phase: "paused", enteredAt: clock, epoch: 1 }),
      "utf8",
    );
    assert.strictEqual(controller.listActiveWaiters(), afterNewFile, "in-place edit stays cached before TTL");
    clock += 600;
    const afterTtl = controller.listActiveWaiters();
    assert.equal(afterTtl.some((w) => w.actor === "w2-updated"), true);

    controller.dispose();
  } finally {
    if (prevPauseFile === undefined) delete process.env.PI_DELEGATION_STW_PAUSE_FILE;
    else process.env.PI_DELEGATION_STW_PAUSE_FILE = prevPauseFile;
    if (prevGroupDir === undefined) delete process.env.PI_DELEGATION_SESSION_GROUP_DIR;
    else process.env.PI_DELEGATION_SESSION_GROUP_DIR = prevGroupDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: SessionLeaseManager caches getLeaseState within TTL while checkLease remains authoritative", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t2-lease-"));
  try {
    const sessionFile = join(dir, "main.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const owner = new SessionLeaseManager({ pid: 901, isPidAlive: () => true });
    const challenger = new SessionLeaseManager({ pid: 902, isPidAlive: () => true });
    owner.acquireLease(sessionFile);

    // Rotate the lease externally.
    challenger.takeoverLease(sessionFile);
    // Within 500ms TTL, getLeaseState serves cached owner snapshot (no per-call disk read).
    assert.equal(owner.getLeaseState(sessionFile)?.role, "owner");
    // Authoritative checkLease / isSessionWritable immediately detects nonce rotation.
    assert.equal(owner.isSessionWritable(sessionFile), false);
    assert.equal(owner.getLeaseState(sessionFile)?.role, "secondary");

    const paths = sessionLeasePaths(sessionFile);
    assert.equal(existsSync(paths.leasePath), true);
    owner.dispose();
    challenger.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: DelegationStateStore avoids JSON.parse/stringify clone and writes .delegation-live.json asynchronously", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t2-state-"));
  try {
    const sessionFile = join(dir, "main.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry(customType: string, data: unknown) {
        appended.push({ customType, data });
      },
    } as unknown as ExtensionAPI;
    const store = new DelegationStateStore(pi, {
      sessionId: "s-live",
      sessionFile,
      liveThrottleMs: 0,
    });
    store.setMode({ enabled: true, epoch: 1 });
    store.setWorker("w1", {
      name: "w1",
      cwd: dir,
      cliPath: "cli.js",
      profileDir: dir,
      tools: ["read"],
      backend: "pi-rpc",
      profile: "worker",
      status: "idle",
      children: [],
      depth: 1,
      boundAt: 1,
      lastSeen: 1,
      stateUpdatedAt: 1,
    });
    const livePath = deriveLiveTelemetryPath(sessionFile)!;
    // Rapid updates trigger queued async writes; waitForPendingLiveWrites drains cleanly.
    store.updateWorker("w1", { accumulatedWorkMs: 100 });
    store.updateWorker("w1", { accumulatedWorkMs: 250 });
    await store.waitForPendingLiveWrites();
    assert.equal(existsSync(livePath), true);
    const live = JSON.parse(readFileSync(livePath, "utf8")) as { workers: Record<string, { accumulatedWorkMs?: number }> };
    assert.equal(live.workers.w1?.accumulatedWorkMs, 250);

    // buildPersistedDelegationState + fingerprint remain non-mutating and deterministic.
    const snap = store.getSnapshot();
    const persisted = buildPersistedDelegationState(snap);
    assert.equal(
      computeDelegationStateFingerprint(persisted),
      computeDelegationStateFingerprint(buildPersistedDelegationState(snap)),
    );
    store.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: runStartupOrphanSweep runs asynchronously in chunks across >8 entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t2-sweep-"));
  try {
    const sessionsRoot = join(dir, "sessions");
    for (let i = 0; i < 12; i += 1) {
      const deadProc = procDirForPid(880_000 + i, dir);
      mkdirSync(deadProc, { recursive: true });
      writeSessionProfile(sessionsRoot, `orphan-${i}`, join(dir, `gone-${i}.jsonl`), 880_000 + i);
    }
    const promise = runStartupOrphanSweep({
      sessionsRoot,
      baseTmpDir: dir,
      currentPid: process.pid,
      isPidAlive: () => false,
    });
    assert.equal(typeof (promise as { then?: unknown }).then, "function");
    const result = await promise;
    assert.equal(result.removedProcDirs.length, 12);
    assert.equal(result.removedSessionGroups.length, 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 2: suppressed root widget stops spinner so fullscreen owns a single timer", async () => {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  let activeIntervals = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    activeIntervals += 1;
    return origSetInterval(...args);
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (id !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
    return origClearInterval(id);
  }) as typeof clearInterval;

  try {
    const listeners = new Set<() => void>();
    let suppressed = false;
    const busyEntry = {
      binding: {
        name: "w-busy",
        cwd: "D:/tmp",
        cliPath: "cli.js",
        profileDir: "D:/tmp",
        tools: ["read"],
        backend: "pi-rpc" as const,
        profile: "worker",
        status: "waiting_llm" as const,
        children: [],
        depth: 1,
        boundAt: 1,
        lastSeen: 1,
        stateUpdatedAt: 1,
      },
      live: { worker: "w-busy", activity: "thinking", lines: [] as string[], updatedAt: 1 },
    };
    const getTreeData = () => ({
      summary: {
        enabled: true,
        epoch: 1,
        deleted: false,
        active: 1,
        pendingIdle: 0,
        completeIdle: 0,
        ready: 1,
        offline: 0,
        error: 0,
        totalWorkers: 1,
      },
      workers: [busyEntry],
      expanded: true,
      tailLines: 3,
      maxVisibleRows: 6,
      rootActor: "proxy",
      rootBusy: false,
      activeSessionTarget: "proxy",
      suppressed,
    });
    const widget = createDelegationLiveWidget(
      makeFakeTui(),
      makeTheme(),
      getTreeData,
      (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    );
    assert.equal(activeIntervals, 1, "root widget starts 1 spinner when busy and unsuppressed");

    suppressed = true;
    for (const l of listeners) l();
    assert.equal(activeIntervals, 0, "root widget stops spinner while fullscreen suppresses it");

    const fsComp = createSessionFullscreenComponent(makeFakeTui(), makeTheme(), () => {}, {
      initialTarget: "w-busy",
      getRootActor: () => "proxy",
      getRootStatus: () => ({ busy: false }),
      getEntries: () => [busyEntry],
      getTreeData: () => ({ ...getTreeData(), suppressed: false }),
      getActiveTarget: () => "w-busy",
      setActiveTarget: () => {},
      onSwitchToRoot: () => {},
      onReturnFocus: () => {},
      onDirectSteer: async () => ({
        worker: "w-busy",
        instruction: "",
        at: 1,
        recentLines: [],
        memoTargets: [],
        delivered: true,
      }),
      onAbort: async () => {},
      loadHistory: async () => [],
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    });
    assert.equal(activeIntervals, 1, "fullscreen component owns exactly 1 spinner timer (embedded tree disabled)");
    fsComp.dispose();
    widget.dispose();
    assert.equal(activeIntervals, 0);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
});

test("Track 3: STREAMING_SAFE_SUBCOMMANDS allowed during waiting_llm, root mixer shows host_streaming, and shift+alt+m works in root + fullscreen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t3-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const h = makeExtensionHarness([], mainFile, dir, { idle: false });
    delegationPolicyExtension(h.pi);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    const cmd = h.commands.get("delegation")!;
    // Mutating lifecycle command remains blocked while streaming.
    await cmd.handler("bind w-new", h.ctx);
    assert.ok(h.notifications.some((n) => /only accepted while idle/i.test(n.msg)));
    h.notifications.length = 0;

    // STREAMING_SAFE_SUBCOMMANDS bypass the idle guard.
    for (const sub of ["answer", "direct-steer", "errors"]) {
      await cmd.handler(sub, h.ctx);
      assert.equal(
        h.notifications.some((n) => /only accepted while idle/i.test(n.msg)),
        false,
        `${sub} must be allowed while !ctx.isIdle()`,
      );
    }

    // `/delegation model` opens ModelMixerOverlay while streaming with root status = host_streaming.
    await cmd.handler("model", h.ctx);
    assert.equal(h.customCalls.length, 1);
    const overlay = h.customCalls[0]!.component as {
      data?: { sessions: Array<{ isRoot: boolean; status: string }> };
      render: (w: number) => string[];
    };
    const rootMixerSession = overlay.data?.sessions.find((s) => s.isRoot);
    assert.equal(rootMixerSession?.status, "host_streaming");
    assert.match(overlay.render(100).join("\n"), /Model Mixer/);
    h.customCalls[0]!.done();
    await waitForMicrotasks();

    // Root `shift+alt+m` shortcut is registered and opens ModelMixerOverlay (with delegation enabled).
    const shortcut = h.shortcuts.get("shift+alt+m");
    assert.ok(shortcut, "shift+alt+m shortcut must be registered");
    h.setIdle(true);
    await shortcut!.handler(h.ctx);
    assert.equal(h.notifications.some((n) => /currently off/i.test(n.msg)), true);

    // Key matcher accepts legacy/CSI-u/modifyOtherKeys shift+alt+m and rejects plain m / ctrl+m / alt+m / ctrl+alt+m.
    assert.equal(matchesModelMixerKey("\u001bM"), true);
    assert.equal(matchesModelMixerKey("\u001b[109;4u"), true);
    assert.equal(matchesModelMixerKey("\u001b[109:77;4u"), true);
    assert.equal(matchesModelMixerKey("\u001b[27;4;109~"), true);
    assert.equal(matchesModelMixerKey("m"), false);
    assert.equal(matchesModelMixerKey("M"), false);
    assert.equal(matchesModelMixerKey("\r"), false);
    assert.equal(matchesModelMixerKey("\u001bm"), false);
    assert.equal(matchesModelMixerKey("\u001b[109;7u"), false);
    assert.equal(matchesModelMixerKey("\u001b[109;3u"), false);

    // Fullscreen handleInput routes shift+alt+m to onOpenModelMixer and preserves draft.
    let mixerOpened = 0;
    const fsComp = createSessionFullscreenComponent(makeFakeTui(), makeTheme(), () => {}, {
      initialTarget: "w-1",
      getRootActor: () => "proxy",
      getRootStatus: () => ({ busy: true }),
      getEntries: () => [],
      getTreeData: () => ({
        summary: {
          enabled: true,
          epoch: 1,
          deleted: false,
          active: 0,
          pendingIdle: 0,
          completeIdle: 0,
          ready: 0,
          offline: 0,
          error: 0,
          totalWorkers: 0,
        },
        workers: [],
        expanded: true,
        tailLines: 3,
        maxVisibleRows: 6,
        rootActor: "proxy",
        rootBusy: true,
        activeSessionTarget: "w-1",
        suppressed: false,
      }),
      getActiveTarget: () => "w-1",
      setActiveTarget: () => {},
      onSwitchToRoot: () => {},
      onReturnFocus: () => {},
      onDirectSteer: async () => ({
        worker: "w-1",
        instruction: "",
        at: 1,
        recentLines: [],
        memoTargets: [],
        delivered: true,
      }),
      onAbort: async () => {},
      onOpenModelMixer: () => {
        mixerOpened += 1;
      },
      loadHistory: async () => [],
      subscribe: () => () => {},
    });
    fsComp.focused = true;
    fsComp.handleInput?.("h");
    fsComp.handleInput?.("i");
    fsComp.handleInput?.("\u001b[109;4u");
    assert.equal(mixerOpened, 1);
    assert.match(fsComp.render(90).join("\n"), /hi/);
    fsComp.dispose();
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 4: turn_settled BridgeEvent carries complete ordered toolNames array from telemetry.tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m105a-t4-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const settledEvents: BridgeEvent[] = [];
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      onBridgeEvent: (event) => {
        if (event.type === "turn_settled") settledEvents.push(event);
      },
    });
    await manager.bind({ name: "w-tools", cwd: dir, profile: "worker" });

    // Turn 1: multi-tool turn including repeated tool names.
    await manager.dispatch({
      taskId: "T-TOOLS-1",
      worker: "w-tools",
      goal: "Use tools",
      acceptance: ["ok"],
    });
    mock.emit({ type: "agent_start" });
    mock.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } });
    mock.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "ok", isError: false });
    mock.emit({ type: "tool_execution_start", toolCallId: "c2", toolName: "grep", args: { pattern: "foo" } });
    mock.emit({ type: "tool_execution_end", toolCallId: "c2", toolName: "grep", result: "ok", isError: false });
    mock.emit({ type: "tool_execution_start", toolCallId: "c3", toolName: "read", args: { path: "b.ts" } });
    mock.emit({ type: "tool_execution_end", toolCallId: "c3", toolName: "read", result: "ok", isError: false });
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done 1" }],
        api: "mock",
        provider: "mock",
        model: "mock-1",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1_000,
      },
    });
    mock.emit({ type: "agent_settled", aborted: false } as unknown as Parameters<typeof mock.emit>[0]);
    const wait1 = Date.now() + 2_000;
    while (settledEvents.length < 1 && Date.now() < wait1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Turn 2: zero-tool turn carries empty array [].
    await manager.dispatch({
      taskId: "T-TOOLS-2",
      worker: "w-tools",
      goal: "No tools",
      acceptance: ["ok"],
    });
    mock.emit({ type: "agent_start" });
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done 2" }],
        api: "mock",
        provider: "mock",
        model: "mock-1",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 2_000,
      },
    });
    mock.emit({ type: "agent_settled", aborted: false } as unknown as Parameters<typeof mock.emit>[0]);
    const wait2 = Date.now() + 2_000;
    while (settledEvents.length < 2 && Date.now() < wait2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(settledEvents.length, 2);
    assert.deepEqual(settledEvents[0]!.toolNames, ["read", "grep", "read"]);
    assert.deepEqual(settledEvents[1]!.toolNames, []);
    await manager.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
