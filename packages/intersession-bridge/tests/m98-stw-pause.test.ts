import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createDelegationLiveWidget,
  buildVisibleTreeRows,
  formatDelegationFooterStatus,
  renderSessionIdentityLine,
  type DelegationPanelData,
} from "../src/tui-panel.ts";
import {
  awaitActivePauseRelease,
  DEFAULT_STW_RESUME_STAGGER_MS,
  formatPauseBanner,
  MAX_STW_STAGGER_MS,
  MIN_STW_STAGGER_MS,
  parseStaggerSeconds,
  PauseAwareTimer,
  registerStwProviderHooks,
  safeWaiterActor,
  setActivePauseClock,
  StwPauseController,
  STW_LOCK_STALE_MS,
  STW_PAUSE_FILE_ENV,
  STW_PAUSE_FILE_NAME,
  STW_STAGGER_LOCK_NAME,
  STW_WAITERS_DIR,
} from "../src/stw-pause.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/spi.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import { WorkerLiveTracker } from "../src/live-output.ts";
import { buildResumeBindOptions, resolveSafeWorkerCwd } from "../src/worker-manager.ts";
import type { WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import { createAgyActivityProbeController } from "../src/agy-adapter.ts";
import delegationPolicyExtension from "../src/index.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
} from "./helpers.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
};

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(10);
  }
  assert.ok(predicate(), "timed out waiting for condition");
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

function makeFakeAdapter(onGetState?: () => void): WorkerRuntimeAdapter {
  return {
    start: async () => {},
    stop: async () => {},
    prompt: async () => {},
    steer: async () => {},
    abort: async () => {},
    setModel: async () => {},
    onEvent: () => () => {},
    getPid: () => undefined,
    getState: async () => {
      onGetState?.();
      return {
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
        messageCount: 3,
        sessionFile: undefined,
        model: { provider: "test", id: "m" },
      };
    },
    getAvailableModels: async () => [],
    getAvailableThinkingLevels: async () => ["off"],
    setThinkingLevel: async () => {},
    getHistory: async () => [],
    capabilities: {
      persistentProcess: true,
      liveSteer: true,
      sessionFileAccess: true,
      modelSwitch: true,
      thinkingLevels: true,
      history: true,
      directAbort: true,
    },
  } as unknown as WorkerRuntimeAdapter;
}

interface RecordedPi {
  pi: ExtensionAPI;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, { opts: any; handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  notices: Array<{ message: string; level?: string }>;
  userMessages: string[];
  emit(event: string, payload: unknown, ctx?: unknown): Promise<any[]>;
}

function createRecordedPi(rootSessionId: string, rootSessionFile: string): RecordedPi {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<
    string,
    { opts: any; handler: (args: string, ctx: ExtensionContext) => Promise<void> }
  >();
  const notices: Array<{ message: string; level?: string }> = [];
  const userMessages: string[] = [];
  const ctx = {
    hasUI: true,
    mode: "tui",
    isIdle: () => true,
    ui: {
      theme: THEME,
      notify: (message: string, level?: string) => notices.push({ message, level }),
      setStatus: () => {},
      setWidget: () => {},
      addAutocompleteProvider: () => {},
      custom: () => {},
    },
    sessionManager: {
      getSessionId: () => rootSessionId,
      getSessionFile: () => rootSessionFile,
      getBranch: () => [],
    },
    model: { id: "test/default" },
  } as unknown as ExtensionContext;
  const pi = {
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand: (name: string, opts: any) => {
      commands.set(name, { opts, handler: opts.handler });
    },
    registerTool: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    getActiveTools: () => ["read"],
    setActiveTools: () => {},
    sendUserMessage: (text: string) => userMessages.push(text),
    sendMessage: () => {},
    appendEntry: () => {},
    events: { emit: () => {} },
  } as unknown as ExtensionAPI;
  return {
    pi,
    handlers,
    commands,
    notices,
    userMessages,
    emit: async (event, payload, eventCtx = ctx) => {
      const results: any[] = [];
      for (const handler of handlers.get(event) ?? []) {
        results.push(await handler(payload, eventCtx));
      }
      return results;
    },
  };
}

describe("M9.8 soft pause gate (NO-GO rework)", () => {
  let rootDir: string;
  let groupDir: string;
  let pauseFile: string;
  let restoreEnv: () => void;
  const controllers: StwPauseController[] = [];

  before(() => {
    restoreEnv = sanitizeEnv();
    rootDir = mkdtempSync(join(tmpdir(), "pi-m98-stw-"));
    groupDir = join(rootDir, "test-root");
    mkdirSync(groupDir, { recursive: true });
    pauseFile = join(groupDir, STW_PAUSE_FILE_NAME);
    process.env.PI_DELEGATION_SESSIONS_DIR = join(rootDir, "sessions");
    process.env.PI_DELEGATION_SESSION_STATE_DIR = join(rootDir, "state");
    mkdirSync(process.env.PI_DELEGATION_SESSIONS_DIR, { recursive: true });
  });

  after(() => {
    for (const controller of controllers.splice(0)) controller.dispose();
    setActivePauseClock(undefined);
    resetBridgeSpiRegistry();
    restoreEnv();
    rmSync(rootDir, { recursive: true, force: true });
  });

  function writer(extra: ConstructorParameters<typeof StwPauseController>[0] = {}): StwPauseController {
    const controller = new StwPauseController({
      sessionGroupDir: groupDir,
      isWriter: true,
      actor: "m98-root",
      ...extra,
    });
    controllers.push(controller);
    return controller;
  }

  function reader(actor: string, extra: ConstructorParameters<typeof StwPauseController>[0] = {}): StwPauseController {
    const controller = new StwPauseController({
      sessionGroupDir: groupDir,
      isWriter: false,
      actor,
      ...extra,
    });
    controllers.push(controller);
    return controller;
  }

  it("SPI constants, strict stagger parsing, fail-open reads", () => {
    assert.equal(DEFAULT_STW_RESUME_STAGGER_MS, 2500);
    assert.equal(MIN_STW_STAGGER_MS, 1000);
    assert.equal(MAX_STW_STAGGER_MS, 15000);
    assert.equal(parseStaggerSeconds("2.5"), 2500);
    assert.equal(parseStaggerSeconds("1"), 1000);
    assert.equal(parseStaggerSeconds("15"), 15000);
    assert.equal(parseStaggerSeconds("0.2"), undefined, "out-of-range low must error, not clamp");
    assert.equal(parseStaggerSeconds("30"), undefined, "out-of-range high must error, not clamp");
    assert.equal(parseStaggerSeconds("abc"), undefined);
    assert.equal(safeWaiterActor("a/b:c"), "a_b_c");

    const missing = reader("fail-open-missing", { pauseFile: join(rootDir, "does-not-exist.json") });
    assert.equal(missing.isPaused(), false);
    assert.equal(missing.getPausedOffsetMs(), 0);
    const corrupt = join(rootDir, "corrupt.json");
    writeFileSync(corrupt, '{"paused":tru', "utf8");
    assert.equal(reader("fail-open-corrupt", { pauseFile: corrupt }).isPaused(), false);
  });

  it("P0-2: stagger wave is on disk BEFORE paused:false becomes visible", async () => {
    const isolated = join(rootDir, "p0-2");
    mkdirSync(isolated, { recursive: true });
    const host = writer({ sessionGroupDir: isolated });
    const observer = reader("p0-2-observer", { sessionGroupDir: isolated });
    host.setPaused(true, { staggerMs: 1000 });
    assert.equal(observer.isPaused(), true);

    // P2-#10: verify the very first read after unpause already sees the wave in place.
    host.setPaused(false, { staggerMs: 1000 });
    const pauseState = JSON.parse(readFileSync(join(isolated, STW_PAUSE_FILE_NAME), "utf8"));
    const waveState = observer.readStaggerState();
    assert.equal(waveState.resumeEpoch, pauseState.epoch, "stagger wave must precede unpause");
    assert.ok(waveState.waveStartedAtMs !== undefined && waveState.waveStartedAtMs <= pauseState.resumedAt);
    const firstWaiter = observer.awaitRelease();
    await firstWaiter;
    assert.equal(observer.readStaggerState().grantedCount, 1, "first arriving waiter consumes slot 0");
    assert.equal(observer.isPaused(), false);
  });

  it("P0-3 / P2-19: 0-byte young lock is never broken; dead/aged locks are broken", async () => {
    const isolated = join(rootDir, "p0-3");
    mkdirSync(isolated, { recursive: true });
    const lockFile = join(isolated, STW_STAGGER_LOCK_NAME);
    const host = writer({ sessionGroupDir: isolated });
    host.setPaused(true, { staggerMs: 1000 });
    host.setPaused(false, { staggerMs: 1000 });
    const epoch = host.getEpoch();

    // Create a fresh 0-byte lock (owner hasn't written PID yet): must NOT be broken.
    writeFileSync(lockFile, "", "utf8");
    const breaker = reader("p0-3-breaker", { sessionGroupDir: isolated });
    const staleCheck = (breaker as unknown as { isLockStale: (f: string) => boolean }).isLockStale.bind(breaker);
    assert.equal(staleCheck(lockFile), false, "0-byte lock at age 0 must not be broken");
    const slot = await (breaker as unknown as {
      allocateStaggerSlot: (state: unknown, signal?: AbortSignal) => Promise<number | undefined>;
    }).allocateStaggerSlot({ paused: false, epoch, staggerMs: 1000 }, undefined);
    assert.equal(slot, undefined, "lock-contention must fail open after timeout, not steal the lock");
    assert.equal(existsSync(lockFile), true, "young lock must remain intact");

    // Dead PID + aged lock: must be broken and slot allocated.
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999, createdAt: Date.now() - STW_LOCK_STALE_MS - 1000 }), "utf8");
    const old = new Date(Date.now() - STW_LOCK_STALE_MS - 1000);
    utimesSync(lockFile, old, old);
    assert.equal(staleCheck(lockFile), true, "aged dead-PID lock must be broken");
    const slot2 = await (breaker as unknown as {
      allocateStaggerSlot: (state: unknown, signal?: AbortSignal) => Promise<number | undefined>;
    }).allocateStaggerSlot({ paused: false, epoch, staggerMs: 1000 }, undefined);
    assert.equal(typeof slot2, "number", "slot allocated after breaking stale lock");
  });

  it("scenario 1: single-turn dual-hook ticket is consumed once and next hop after tool_result is re-gated", async () => {
    const host = writer();
    const child = reader("s1-child");
    const signal = new AbortController().signal;

    host.setPaused(true, { staggerMs: 1000 });
    assert.equal(child.isPaused(), true);

    const headers1 = child.awaitProviderHeaders(signal);
    let released1 = false;
    void headers1.then(() => {
      released1 = true;
    });
    await wait(120);
    assert.equal(released1, false, "headers must park while paused");

    const start = Date.now();
    host.setPaused(false, { staggerMs: 1000 });
    await headers1;
    assert.ok(Date.now() - start < 500, "first released slot is immediate");

    const requestStart = Date.now();
    await child.awaitProviderRequest(signal);
    assert.ok(Date.now() - requestStart < 200, "paired request must not take a second stagger slot");

    const nextHopStart = Date.now();
    await child.awaitProviderHeaders(signal);
    const nextHopElapsed = Date.now() - nextHopStart;
    assert.ok(
      nextHopElapsed >= 800,
      `next-hop after tool_result must be re-gated by stagger (got ${nextHopElapsed}ms)`,
    );
    assert.equal(child.isPaused(), false);
  });

  it("scenario 1b: real provider hooks + second /freeze on between headers and request", async () => {
    const isolated = join(rootDir, "s1b");
    mkdirSync(isolated, { recursive: true });
    const host = writer({ sessionGroupDir: isolated });
    const child = reader("s1b-child", { sessionGroupDir: isolated });
    setActivePauseClock(host);
    const hooksPi = createRecordedPi("s1b-root", join(isolated, "s1b.jsonl"));
    let inFlight = 0;
    let frozen = 0;
    registerStwProviderHooks(
      hooksPi.pi,
      () => child,
      {
        onGateEnter: () => { inFlight += 1; },
        onGateExit: () => { inFlight -= 1; },
      },
    );
    const signal = new AbortController().signal;
    const ctx = { ...({} as ExtensionContext), signal } as ExtensionContext;

    host.setPaused(true, { staggerMs: 1000 });
    const headers = hooksPi.emit("before_provider_headers", { type: "before_provider_headers", headers: {} }, ctx);
    await waitUntil(() => host.listActiveWaiters().some((w) => w.actor === "s1b-child"));
    assert.equal(inFlight, 1, "onGateEnter fires only when actually blocked");
    host.setPaused(false, { staggerMs: 1000 });
    await headers;
    assert.equal(inFlight, 0, "onGateExit fires on release");

    // Second freeze between headers and request must invalidate the ticket and re-park.
    host.setPaused(true, { staggerMs: 1000 });
    const request = hooksPi.emit("before_provider_request", { type: "before_provider_request", payload: {} }, ctx);
    await waitUntil(() => host.listActiveWaiters().some((w) => w.actor === "s1b-child"));
    assert.equal(inFlight, 1, "request hook blocked by second freeze");
    assert.equal(host.getPauseState().paused, true);
    assert.equal(host.getPauseState().inFlightCount, 0);
    assert.ok(host.getPauseState().frozenWaiterCount >= 1);
    host.setPaused(false, { staggerMs: 1000 });
    await request;
    assert.equal(inFlight, 0);
  });

  it("scenario 2 + P1-6: AbortSignal resolves with zero listener leak; TUI renders frozen badges", async () => {
    const host = writer();
    const child = reader("s2-child");
    host.setPaused(true, { staggerMs: 1000 });
    const ac = new AbortController();
    const waiterFile = join(groupDir, STW_WAITERS_DIR, "s2-child.json");
    const gate = child.awaitProviderHeaders(ac.signal);
    await waitUntil(() => existsSync(waiterFile));
    const data = JSON.parse(readFileSync(waiterFile, "utf8"));
    assert.equal(data.phase, "paused");
    assert.equal(data.pid, process.pid);

    const listenersBefore = getEventListeners(ac.signal, "abort").length;
    const loops = Array.from({ length: 6 }, (_, i) => reader(`s2-loop-${i}`).awaitRelease(ac.signal));
    await wait(450);
    const listenersDuring = getEventListeners(ac.signal, "abort").length;
    assert.ok(listenersDuring <= listenersBefore + 12, "raceWithAbort must not accumulate listeners across polls");
    const start = Date.now();
    ac.abort();
    await Promise.all(loops);
    await gate;
    assert.ok(Date.now() - start < 300, "abort must exit promptly with zero deadlock");
    await waitUntil(() => !existsSync(waiterFile));
    assert.equal(getEventListeners(ac.signal, "abort").length, 0, "P1-#6: zero abort listeners after abort");

    // P1-#6: normal release (no abort) must ALSO leave zero abort listeners.
    const cleanAc = new AbortController();
    host.setPaused(false, { staggerMs: 1000 });
    await reader("s2-clean-release").awaitRelease(cleanAc.signal);
    assert.equal(getEventListeners(cleanAc.signal, "abort").length, 0, "P1-#6: zero abort listeners after normal release");

    // P1-6 / P1-7: real tree rows with frozen / waiting_unfreeze badges.
    const entries = [
      {
        binding: { name: "leaf-a", status: "waiting_llm", profile: "worker", children: [] },
        live: { activity: "waiting", lines: [] },
      },
      {
        binding: { name: "leaf-b", status: "waiting_llm", profile: "worker", children: [] },
        live: { activity: "waiting", lines: [] },
      },
      {
        binding: { name: "leaf-c", status: "waiting_llm", profile: "worker", children: [] },
        live: { activity: "waiting", lines: [] },
      },
    ] as any[];
    const panelData: DelegationPanelData = {
      summary: {
        enabled: true, epoch: 1, deleted: false, active: 3, pendingIdle: 0, completeIdle: 0,
        ready: 0, offline: 0, error: 0, totalWorkers: 3,
        pauseBanner: "❄ FROZEN (0 in-flight · safe to switch network)",
      },
      workers: entries,
      expanded: true,
      tailLines: 5,
      rootActor: "m98-root",
      frozenWaiters: new Set(["leaf-a"]),
      staggeringWaiters: new Set(["leaf-b"]),
      pauseState: {
        paused: true, epoch: 1, pausedOffsetMs: 0, staggerMs: 1000,
        inFlightCount: 0, frozenWaiterCount: 0, staggering: false,
      },
    };
    const { rows } = buildVisibleTreeRows(entries, "m98-root", {
      frozenWaiters: panelData.frozenWaiters,
      staggeringWaiters: panelData.staggeringWaiters,
    });
    assert.equal(rows.find((r) => r.name === "leaf-a")?.badgeLabel, "frozen");
    assert.equal(rows.find((r) => r.name === "leaf-b")?.badgeLabel, "waiting_unfreeze");
    assert.equal(rows.find((r) => r.name === "leaf-c")?.badgeLabel, undefined);

    const widget = createDelegationLiveWidget({ requestRender: () => {} } as any, THEME as any, () => panelData, () => () => {});
    const rendered = widget.render(140).join("\n");
    assert.ok(rendered.includes("❄ FROZEN (0 in-flight · safe to switch network)"), "tree header must show pause banner");
    assert.ok(rendered.includes("frozen"), "frozen badge must be rendered");
    assert.ok(rendered.includes("waiting_unfreeze"), "waiting_unfreeze badge must be rendered");
    widget.dispose();
    const footer = formatDelegationFooterStatus(panelData.summary, true, THEME as any);
    assert.ok(footer?.includes("❄ FROZEN (0 in-flight · safe to switch network)"));
    const identity = renderSessionIdentityLine("m98-root", "m98-root", "idle", THEME as any, "default:default", "❄ FROZEN (draining: 2 in-flight)");
    assert.ok(identity.includes("❄ FROZEN (draining: 2 in-flight)"));
    assert.ok(formatDelegationFooterStatus(
      { enabled: false, epoch: 0, deleted: false, active: 0, pendingIdle: 0, completeIdle: 0, ready: 0, offline: 0, error: 0, totalWorkers: 0, pauseBanner: "❄ FROZEN (0 in-flight · safe to switch network)" },
      true, THEME as any,
    )?.includes("❄ FROZEN (0 in-flight · safe to switch network)"), "P2-16: OFF footer still shows pauseBanner");
    host.setPaused(false, { staggerMs: 1000 });
  });

  it("scenario 3: 0-Token commands, root in-flight drain, exact banner strings, Tab completions", async () => {
    const isolated = join(rootDir, "s3");
    mkdirSync(isolated, { recursive: true });
    const rootSessionFile = join(isolated, "root.jsonl");
    const recorded = createRecordedPi("s3-root", rootSessionFile);
    const policy = createSyntheticModePolicy({
      profileDir: join(rootDir, "profile"),
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      commandName: "delegation",
    });
    resetBridgeSpiRegistry();
    delegationPolicyExtension(recorded.pi);
    getBridgeSpiRegistry().registerPolicy(policy);
    const hostSpi = getBridgeSpiRegistry().getActiveHost();
    assert.ok(hostSpi);

    const cmdCtx = {
      ...({} as ExtensionContext),
      isIdle: () => true,
      ui: {
        notify: (message: string) => recorded.notices.push({ message }),
        setStatus: () => {},
        setWidget: () => {},
      },
      sessionManager: {
        getSessionId: () => "s3-root",
        getSessionFile: () => rootSessionFile,
        getBranch: () => [],
      },
    } as unknown as ExtensionContext;
    await recorded.emit("session_start", { reason: "start" }, cmdCtx);
    const freezeCmd = recorded.commands.get("freeze")!;
    await freezeCmd.handler("on", cmdCtx);
    assert.ok(recorded.notices.some((n) => n.message.includes("0 in-flight · safe to switch network")));
    assert.equal(recorded.userMessages.length, 0, "/freeze must be strictly 0-token");
    assert.equal(hostSpi?.isPaused?.(), true);
    assert.equal(hostSpi?.getPauseState?.().paused, true);
    assert.ok((hostSpi?.getPausedOffsetMs?.() ?? 0) >= 0);

    const warming = await recorded.emit("cache_warming_decision", { type: "cache_warming_decision", action: "warm" });
    assert.deepEqual(warming[0], { action: "stop" });

    const rootAc = new AbortController();
    const rootCtx = { ...({} as ExtensionContext), signal: rootAc.signal } as ExtensionContext;
    await recorded.emit("agent_start", { type: "agent_start" }, rootCtx);
    await wait(30);
    assert.equal(hostSpi?.getPauseState?.().inFlightCount, 1, "root streaming is in-flight");
    const parking = recorded.emit("before_provider_headers", { type: "before_provider_headers", headers: {} }, rootCtx);
    await waitUntil(() => (hostSpi?.getPauseState?.().frozenWaiterCount ?? 0) === 1);
    assert.equal(hostSpi?.getPauseState?.().inFlightCount, 0, "root parked at gate is not in-flight");
    rootAc.abort();
    await parking;
    await recorded.emit("agent_end", { type: "agent_end" }, rootCtx);
    await wait(30);
    assert.equal(hostSpi?.getPauseState?.().inFlightCount, 0, "drained to 0");

    assert.equal(
      formatPauseBanner({ paused: true, epoch: 1, pausedOffsetMs: 0, staggerMs: 1000, inFlightCount: 2, frozenWaiterCount: 0, staggering: false }),
      "❄ FROZEN (draining: 2 in-flight)",
    );
    assert.equal(
      formatPauseBanner({ paused: false, epoch: 2, pausedOffsetMs: 0, staggerMs: 1000, inFlightCount: 0, frozenWaiterCount: 1, staggering: true }),
      "❄ UNFREEZING (staggering release) · 1 queued",
    );

    await freezeCmd.handler("off 2", cmdCtx);
    assert.equal(hostSpi?.isPaused?.(), false);
    assert.equal(hostSpi?.getPauseState?.().staggerMs, 2000);
    await freezeCmd.handler("off 30", cmdCtx);
    assert.ok(recorded.notices.some((n) => n.message.includes("Invalid stagger seconds")));
    assert.equal(hostSpi?.getPauseState?.().staggerMs, 2000);
    const delegationCmd = recorded.commands.get("delegation")!;
    const delegationCtx = {
      ...cmdCtx,
      sessionManager: { getSessionId: () => "s3-root", getSessionFile: () => rootSessionFile, getBranch: () => [] },
    } as unknown as ExtensionContext;
    await delegationCmd.handler("freeze 3", delegationCtx);
    assert.equal(hostSpi?.isPaused?.(), true);
    assert.equal(hostSpi?.getPauseState?.().staggerMs, 3000);
    await delegationCmd.handler("freeze status", delegationCtx);
    await delegationCmd.handler("freeze off", delegationCtx);
    assert.equal(hostSpi?.isPaused?.(), false);
    await delegationCmd.handler("resume 30", delegationCtx);
    assert.equal(hostSpi?.isPaused?.(), false, "P2-17: /delegation resume 30 must not unfreeze");
    await delegationCmd.handler("unfreeze 4", delegationCtx);
    assert.equal(hostSpi?.getPauseState?.().staggerMs, 4000);
    assert.equal(recorded.userMessages.length, 0, "no delegation pause command may submit a user message");
    assert.ok(freezeCmd.opts.getArgumentCompletions("o").some((item: any) => item.value === "on"));
    assert.ok(delegationCmd.opts.getArgumentCompletions("freeze o").some((item: any) => item.value === "freeze off"));
    resetBridgeSpiRegistry();
    setActivePauseClock(undefined);
  });

  it("scenario 4: 3 real processes staggered + 4th late request joins wave + mid-countdown re-freeze", async () => {
    const host = writer();
    host.setPaused(true, { staggerMs: 1000 });

    const childScript = `
      const keepAlive = setInterval(() => {}, 1000);
      const mod = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "src/stw-pause.ts")).href)});
      const c = new mod.StwPauseController({ actor: process.env.PI_DELEGATION_WORKER_NAME, isWriter: false });
      await c.awaitProviderHeaders();
      clearInterval(keepAlive);
      process.stdout.write(JSON.stringify({ actor: process.env.PI_DELEGATION_WORKER_NAME, at: Date.now() }) + "\\n");
    `;
    const spawnChild = (actor: string) =>
      new Promise<{ actor: string; at: number }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "-e", childScript], {
          cwd: process.cwd(),
          env: { ...process.env, [STW_PAUSE_FILE_ENV]: pauseFile, PI_DELEGATION_WORKER_NAME: actor },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => { out += String(chunk); });
        child.stderr.on("data", (chunk) => { err += String(chunk); });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) return reject(new Error(`child ${actor} exited ${code}: ${err}`));
          const line = out.trim().split("\n").find((l) => l.startsWith("{"));
          resolve(JSON.parse(line ?? "{}"));
        });
      });

    const children = [spawnChild("m98-wave-a"), spawnChild("m98-wave-b"), spawnChild("m98-wave-c")];
    await waitUntil(() => ["m98-wave-a", "m98-wave-b", "m98-wave-c"].every((a) => host.listActiveWaiters().some((w) => w.actor === a)), 15_000);

    const waveStart = Date.now();
    host.setPaused(false, { staggerMs: 1000 });
    await wait(250);
    // 4th late arrival inside the wave must also take a slot.
    const late = spawnChild("m98-wave-d");
    const releases = await Promise.all([...children, late]);
    releases.sort((a, b) => a.at - b.at);
    const offsets = releases.map((r) => r.at - waveStart);
    // Windows + `tsx` child startup / 250ms poll jitter can delay the first
    // release by several hundred ms, so an absolute <400ms bound is flaky.
    // Verify slot 0 lands in the first wave window and every following slot is
    // genuinely staggered (~1000ms apart, tolerant of startup jitter).
    assert.ok(offsets[0]! < 1000, `slot 0 should release in the first wave window (got ${offsets[0]}ms)`);
    for (let i = 1; i < offsets.length; i += 1) {
      const spacing = offsets[i]! - offsets[i - 1]!;
      assert.ok(
        spacing >= 400 && spacing <= 2200,
        `slot ${i} spacing ~1000ms (got ${spacing}ms)`,
      );
    }

    const host2 = writer();
    const slot0Waiter = reader("m98-refreeze-slot0", { pauseFile: host2.pauseFile });
    host2.setPaused(true, { staggerMs: 1000 });
    const reFreezeChild = spawnChild("m98-refreeze");
    await waitUntil(() => host2.listActiveWaiters().some((w) => w.actor === "m98-refreeze"), 8_000);
    host2.setPaused(false, { staggerMs: 1000 });
    // Consume the immediate slot 0 from a local waiter before the spawned
    // child's 250ms poll lands, so the child deterministically holds a future
    // (~1000ms) stagger slot when the mid-countdown re-freeze arrives.
    await slot0Waiter.awaitRelease();
    assert.equal(host2.readStaggerState().grantedCount, 1);
    host2.setPaused(true, { staggerMs: 1000 });
    let settled = false;
    void reFreezeChild.then(() => { settled = true; });
    await wait(650);
    assert.equal(settled, false, "child must not slip through after a second freeze");
    host2.setPaused(false, { staggerMs: 1000 });
    await reFreezeChild;
    assert.equal(settled, true);
  });

  it("P1-13: compaction headers-only ticket never pollutes a normal signaled request", async () => {
    const isolated = join(rootDir, "compaction");
    mkdirSync(isolated, { recursive: true });
    const host = writer({ sessionGroupDir: isolated });
    const child = reader("compaction-child", { sessionGroupDir: isolated });
    host.setPaused(true, { staggerMs: 1000 });
    const signal = new AbortController().signal;
    const compactionHeaders = child.awaitProviderHeaders(undefined, "test/compaction");
    host.setPaused(false, { staggerMs: 1000 });
    await compactionHeaders;
    // A normal request carrying a signal must NOT consume the signal-less compaction ticket.
    let requestReleased = false;
    const request = child.awaitProviderRequest(signal, "test/primary").then(() => {
      requestReleased = true;
    });
    await wait(120);
    assert.equal(requestReleased, false, "signaled request must not eat compaction ticket");
    host.setPaused(true, { staggerMs: 1000 });
    assert.equal(requestReleased, false);
    host.setPaused(false, { staggerMs: 1000 });
    await request;
    assert.equal(requestReleased, true);
  });

  it("scenario 5: verifyWorkers read-only view, real defer timeout freeze, real cooldown behavior, real agy reset", async () => {
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    let getStateCalls = 0;
    const manager = createManager(store, rootClient.client, {
      profileDir: join(rootDir, "profile"),
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      deferErrorTimeoutMs: 300,
      createAdapter: () => makeFakeAdapter(() => { getStateCalls += 1; }),
    });
    await manager.bind({ name: "frozen-child", cwd: rootDir, tools: ["read"], profile: "worker" });
    getStateCalls = 0;
    const host = writer();
    setActivePauseClock(host);
    manager.setStwController(host);

    // P2-15: frozen status must show real bound workers.
    await manager.status(undefined);
    getStateCalls = 0;
    const statusBeforePause = store.getWorker("frozen-child")!.status;
    host.setPaused(true, { staggerMs: 1000 });
    manager.onPauseStateChanged(true);
    const frozenStatus = await manager.status(undefined);
    assert.ok(frozenStatus.some((line) => line.includes("frozen-child")), "frozen status shows bound workers");
    assert.ok(frozenStatus.some((line) => line.includes("❄ frozen+")), "frozen status shows freeze state");

    const verifyStart = Date.now();
    const verified = await manager.verifyWorkers();
    assert.equal(verified.length, 1, "P2-15: read-only worker view while frozen");
    assert.equal(getStateCalls, 0, "no 3s RPC probe while frozen");
    assert.ok(Date.now() - verifyStart < 1000);
    assert.equal(store.getWorker("frozen-child")!.status, statusBeforePause, "no error/offline marking");

    // P1-14 / P1-11: real cooldown triggers when unpaused, suppressed while paused,
    // and existing cooldown is neither pruned nor shifted incorrectly during freeze.
    host.setPaused(false, { staggerMs: 1000 });
    manager.onPauseStateChanged(false);
    const priorities = new ModelPriorityManager({
      preferredModel: "test/primary",
      fallbackModel: "test/fallback",
      cooldownMs: 10_000,
      now: () => Date.now(),
    });
    priorities.setPauseGate(() => host.isPaused());
    const classified = {
      category: "RATE_LIMIT",
      message: "HTTP 429 provider quota exceeded",
      retryable: true,
      fatal: false,
    } as any;
    const beforeFreeze = priorities.recordError("test/primary", classified, { backend: "pi-rpc" });
    assert.equal(beforeFreeze.triggered, true, "unpaused RATE_LIMIT must trigger cooldown");
    const untilBefore = beforeFreeze.entry!.cooldownUntil;
    host.setPaused(true, { staggerMs: 1000 });
    assert.equal(
      priorities.recordError("test/fallback", classified, { backend: "pi-rpc" }).triggered,
      false,
      "cooldown write suppressed while paused",
    );
    // Force wall clock past original expiry while frozen: prune must be short-circuited.
    const originalNow = (priorities as unknown as { now: () => number }).now;
    (priorities as unknown as { now: () => number }).now = () => untilBefore + 2_000;
    assert.equal(priorities.getActiveCooldowns().length, 1, "P1-11: frozen cooldown not evicted");
    const shiftDelta = 2_000;
    priorities.shiftCooldowns(shiftDelta);
    assert.equal(priorities.getActiveCooldowns().length, 1, "shifted cooldown still active");
    assert.equal(priorities.getActiveCooldowns()[0]!.cooldownUntil, untilBefore + shiftDelta);
    (priorities as unknown as { now: () => number }).now = originalNow;

    // Real deferErrorTimeoutMs expiry frozen across pause (no manual timer.pause()).
    const rootActor = manager.getRootActor();
    manager.applyPolicy(createSyntheticModePolicy({
      profileDir: rootDir,
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      topology: {
        rootActor,
        defaultRootChildProfile: "worker",
        allowRootLeafWorkers: true,
        profiles: {
          keeper: {
            id: "keeper", tools: ["read"], readOnly: true, canSpawnChildren: false,
            controlPlane: false, allowedParents: [rootActor], observationScope: "all",
            resident: true, residentDefaultName: "keeper",
          },
          worker: {
            id: "worker", tools: ["read"], readOnly: true, canSpawnChildren: false,
            controlPlane: false, allowedParents: [rootActor], observationScope: "all",
          },
        },
      },
      evaluateErrorRouting: () => ({ action: "defer_to_resident", timeoutMs: 300 }),
    }));
    await manager.bind({ name: "keeper", cwd: rootDir, tools: ["read"], profile: "keeper" });
    host.setPaused(true, { staggerMs: 1000 });
    manager.onPauseStateChanged(true);
    (manager as unknown as {
      emitRoutedError: (w: string, msg: string, opts: Record<string, unknown>) => void;
    }).emitRoutedError("frozen-child", "frozen defer test", {
      classified,
      cooldownPayload: {},
      suppressionPayload: {},
      tailLines: [],
      dedupeKey: "m98-defer-freeze",
      reason: "resident",
    });
    const deferredMap = (manager as unknown as { deferredErrorByWorker: Map<string, { timer: PauseAwareTimer }> }).deferredErrorByWorker;
    assert.equal(deferredMap.size, 1, "defer record registered");
    await wait(420);
    assert.equal(deferredMap.size, 1, "real defer timeout frozen during pause");
    host.setPaused(false, { staggerMs: 1000 });
    manager.onPauseStateChanged(false);
    await waitUntil(() => deferredMap.size === 0, 1_500);

    // Real AgyCliAdapter.resetProbeBaseline() recognition on the manager's resume path.
    let resets = 0;
    const fakeAgy = Object.assign(makeFakeAdapter(), { resetProbeBaseline: () => { resets += 1; } });
    manager.setStwController(host);
    (manager as unknown as { adapters: Map<string, WorkerRuntimeAdapter> }).adapters.set("agy-child", fakeAgy as unknown as WorkerRuntimeAdapter);
    host.setPaused(true, { staggerMs: 1000 });
    manager.onPauseStateChanged(true);
    host.setPaused(false, { staggerMs: 1000 });
    manager.onPauseStateChanged(false);
    assert.equal(resets, 1, "P1-9: real adapter.resetProbeBaseline invoked on unfreeze");

    // Agy probe tick re-checks pause after prober resolves.
    let stalled = false;
    const probe = createAgyActivityProbeController({
      probeIntervalMs: 30,
      maxZeroActivityMs: 90,
      prober: async () => ({ alive: true, childPids: [], cpuTimeMs: 1, ioBytes: 1, detail: "" }),
      onStalled: () => { stalled = true; },
    });
    host.setPaused(true, { staggerMs: 1000 });
    probe.attachPid(process.pid);
    await wait(350);
    assert.equal(stalled, false, "agy silence probe must freeze during pause");
    host.setPaused(false, { staggerMs: 1000 });
    probe.attachPid(process.pid);
    await waitUntil(() => stalled, 2_000);
    probe.dispose();
  });

  it("P2-#10 ①: real manager.onPauseStateChanged preserves Δ and resumes W across two freezes", async () => {
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    const manager = createManager(store, rootClient.client, {
      profileDir: rootDir,
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      createAdapter: () => makeFakeAdapter(),
    });
    await manager.bind({ name: "w-delta", cwd: rootDir, tools: ["read"], profile: "worker" });
    store.updateWorker("w-delta", { status: "waiting_llm", stateUpdatedAt: Date.now() });
    const host = writer();
    setActivePauseClock(host);
    manager.setStwController(host);
    const live = (manager as unknown as { live: WorkerLiveTracker }).live;
    live.onWorkStateEntered("w-delta", Date.now());
    live.noteActivity("w-delta", Date.now());
    const beforeDelta = live.getSnapshot("w-delta", 1, { workerStatus: "waiting_llm" }).lastActivityAt!;

    for (let i = 0; i < 2; i += 1) {
      host.setPaused(true, { staggerMs: 1000 });
      manager.onPauseStateChanged(true);
      await wait(180);
      host.setPaused(false, { staggerMs: 1000 });
      manager.onPauseStateChanged(false);
    }
    const snap = live.getSnapshot("w-delta", 1, { workerStatus: "waiting_llm" });
    assert.ok(snap.workSegmentStartedAt !== undefined, "resumeWorkSegment must reopen W");
    assert.ok(snap.lastActivityAt! >= beforeDelta, "resumeWorkSegment must NOT reset Δ anchor");
    assert.equal(snap.ongoingPausedMs, undefined, "no ongoing pause after unfreeze");
    const w1 = Date.now() - snap.workSegmentStartedAt!;
    await wait(200);
    const snap2 = live.getSnapshot("w-delta", 1, { workerStatus: "waiting_llm" });
    assert.ok(Date.now() - snap2.workSegmentStartedAt! > w1 + 100, "W must keep growing after unfreeze");
  });

  it("P2-#10 ②: getWorkersHealthSnapshot excludes frozen time with ZERO pre-freeze preheat", async () => {
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    let emitEvent: ((event: unknown) => void) | undefined;
    const adapter = makeFakeAdapter();
    adapter.onEvent = (cb: (event: any) => void) => {
      emitEvent = cb;
      return () => {};
    };
    const manager = createManager(store, rootClient.client, {
      profileDir: rootDir,
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      createAdapter: () => adapter,
    });
    const host = writer();
    setActivePauseClock(host);
    manager.setStwController(host);
    await manager.bind({ name: "cold-worker", cwd: rootDir, tools: ["read"], profile: "worker" });

    // Eager write sites: status + LLM reply + active tool via real event hook.
    (manager as unknown as { setObjectiveStatus: (w: string, s: string) => void })
      .setObjectiveStatus("cold-worker", "waiting_llm");
    (manager as unknown as { noteLlmReplyBoundary: (w: string, ts: number) => void })
      .noteLlmReplyBoundary("cold-worker", Date.now());
    emitEvent?.({ type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: {} });
    // Also cover direct store writes (no eager hook) for a second worker.
    store.setWorker("direct-worker", {
      ...store.getWorker("cold-worker")!,
      name: "direct-worker",
      statusEnteredAt: Date.now(),
      lastLlmReplyAt: Date.now(),
    });
    assert.equal(store.getWorker("direct-worker")?.statusEnteredAt !== undefined, true);
    // ZERO pre-freeze preheat: getWorkersHealthSnapshot() is NOT called before the freeze.
    host.setPaused(true, { staggerMs: 1000 });
    manager.onPauseStateChanged(true);
    await wait(550);
    const pausedDurationMs = host.getPauseState().pausedOffsetMs;
    host.setPaused(false, { staggerMs: 1000 });
    manager.onPauseStateChanged(false);

    // First-ever health snapshot after the full freeze+unfreeze cycle.
    const cold = manager.getWorkersHealthSnapshot().find((s) => s.name === "cold-worker")!;
    assert.ok(cold.statusDwellMs !== undefined);
    assert.ok(
      cold.statusDwellMs < pausedDurationMs * 0.5,
      `statusDwellMs (${cold.statusDwellMs}) must exclude frozen ${pausedDurationMs}ms`,
    );
    assert.ok(
      cold.oldestActiveTool!.dwellMs < pausedDurationMs * 0.5,
      `tool dwell (${cold.oldestActiveTool!.dwellMs}) must exclude frozen ${pausedDurationMs}ms`,
    );
    assert.ok(
      cold.replyDeltaMs! < pausedDurationMs * 0.5,
      `replyDeltaMs (${cold.replyDeltaMs}) must exclude frozen ${pausedDurationMs}ms`,
    );
    const direct = manager.getWorkersHealthSnapshot().find((s) => s.name === "direct-worker")!;
    assert.ok(
      direct.statusDwellMs! < pausedDurationMs * 0.5 && direct.replyDeltaMs! < pausedDurationMs * 0.5,
      "direct store writes must also be anchored at freeze entry",
    );
  });

  it("P2-#10 ②b: stale cache refresh via store.updateWorker(status) and liveSnap-only replyDelta avoid double subtraction", async () => {
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    const manager = createManager(store, rootClient.client, {
      profileDir: rootDir,
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      createAdapter: () => makeFakeAdapter(),
    });
    const host = writer();
    setActivePauseClock(host);
    manager.setStwController(host);
    await manager.bind({ name: "stale-cache", cwd: rootDir, tools: ["read"], profile: "worker" });
    // (b) Eager cache from bind() exists; now store.updateWorker changes statusEnteredAt
    // without going through setObjectiveStatus, and NO snapshot is taken before freeze.
    store.updateWorker("stale-cache", { status: "running_tool", stateUpdatedAt: Date.now() });
    // (a) binding.lastLlmReplyAt stays undefined; only liveSnap.lastLlmReplyAt is set.
    const live = (manager as unknown as { live: WorkerLiveTracker }).live;
    live.noteLlmReply("stale-cache", Date.now());
    assert.equal(store.getWorker("stale-cache")!.lastLlmReplyAt, undefined);

    host.setPaused(true, { staggerMs: 1000 });
    manager.onPauseStateChanged(true);
    await wait(500);
    const pausedDurationMs = host.getPauseState().pausedOffsetMs;
    host.setPaused(false, { staggerMs: 1000 });
    manager.onPauseStateChanged(false);

    const snap = manager.getWorkersHealthSnapshot()[0]!;
    assert.ok(
      snap.statusDwellMs! < pausedDurationMs * 0.5,
      `stale statusEnteredAt cache must be refreshed at freeze entry (${snap.statusDwellMs} vs freeze ${pausedDurationMs}ms)`,
    );
    assert.ok(
      snap.replyDeltaMs !== undefined && snap.replyDeltaMs > 0,
      "liveSnap-only replyDelta must not double-subtract frozen time to 0",
    );
    assert.ok(
      snap.replyDeltaMs < pausedDurationMs * 0.5,
      `liveSnap-only replyDelta (${snap.replyDeltaMs}) must exclude 1x frozen ${pausedDurationMs}ms`,
    );
  });

  it("P2-#10 ③: local PauseAwareTimer self-recovers across a freeze and pause() never refunds consumed active time", async () => {
    const host = writer();
    setActivePauseClock(host);
    let expired = false;
    const timer = new PauseAwareTimer(() => { expired = true; }, 300);
    await wait(100);
    host.setPaused(true, { staggerMs: 1000 });
    await wait(450);
    assert.equal(expired, false, "local timer must not expire during freeze");
    assert.ok(timer.remaining <= 210, "P2-2: active time consumed before freeze must be settled");
    timer.pause();
    host.setPaused(false, { staggerMs: 1000 });
    await wait(450);
    assert.equal(expired, false, "paused timer must stay suspended even after unfreeze");
    timer.resume();
    await waitUntil(() => expired, 1_000);
    assert.equal(expired, true, "local timer must self-recover and expire after unfreeze");
    timer.cancel();
  });

  it("scenario 6 + P2-18: buildResumeBindOptions + bind warn on missing cwd / regular file", async () => {
    const deletedCwd = join(rootDir, "deleted-worktree");
    mkdirSync(deletedCwd, { recursive: true });
    const fallbackCwd = join(rootDir, "safe-cwd");
    mkdirSync(fallbackCwd, { recursive: true });
    const regularFile = join(rootDir, "not-a-dir.txt");
    writeFileSync(regularFile, "x", "utf8");
    const sessionFile = join(rootDir, "resumed-child.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    rootClient.setState({ sessionFile });
    const notices: string[] = [];
    const manager = createManager(store, rootClient.client, {
      profileDir: fallbackCwd,
      emitUiNotice: (notice) => {
        notices.push(notice.message);
        return { delivered: true };
      },
    });
    store.setMode({ enabled: true });
    const binding = await manager.bind({
      name: "resumed-child", cwd: deletedCwd, profileDir: fallbackCwd, tools: ["read"], profile: "worker",
    });
    assert.equal(binding.cwd, deletedCwd);
    rmSync(deletedCwd, { recursive: true, force: true });

    const options = buildResumeBindOptions(binding);
    assert.equal(options.cwd, deletedCwd, "P2-18: resume options preserve original cwd for bind()'s noticed fallback");
    assert.equal(resolveSafeWorkerCwd(regularFile, fallbackCwd), fallbackCwd, "regular file is not a valid cwd");
    assert.equal(resolveSafeWorkerCwd(deletedCwd, fallbackCwd), fallbackCwd);

    // bind() must not mutate caller's options object and must emit a degraded notice.
    const callerOptions = { name: "resumed-child", cwd: deletedCwd, profileDir: fallbackCwd, tools: ["read"], profile: "worker" };
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    await manager.bind(callerOptions);
    assert.equal(callerOptions.cwd, deletedCwd, "bind must not mutate caller options.cwd");
    const resumed = store.getWorker("resumed-child");
    assert.ok(resumed?.cwd && existsSync(resumed.cwd), "resumed cwd must exist (no ENOENT)");
    assert.ok(
      notices.some((m) => m.includes("working directory fallback") || m.includes("cwd was unavailable")),
      "P2-18: degraded emitUiNotice must fire",
    );
  });

  it("P0-1 / P2-15: frozen dispatchIpcInner exempts status/abort/session_report and blocks delegate", async () => {
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    const manager = createManager(store, rootClient.client, {
      profileDir: rootDir,
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      createAdapter: () => makeFakeAdapter(),
    });
    await manager.bind({ name: "gated-child", cwd: rootDir, tools: ["read"], profile: "worker" });
    const host = writer();
    setActivePauseClock(host);
    manager.setStwController(host);
    host.setPaused(true, { staggerMs: 1000 });

    const rootCaller = manager.getRootActor();
    // P2-#10: read-only, local, cancel and drain-essential actions must not block.
    const quick = (action: any, args: Record<string, unknown> = {}) =>
      Promise.race([
        manager.dispatchIpc(rootCaller, action, args).then(() => "settled", (err: unknown) => `settled:${String(err)}`),
        wait(200).then(() => "blocked"),
      ]);
    assert.notEqual(await quick("status"), "blocked", "status exempt");
    assert.notEqual(await quick("abort", { taskId: "missing-task" }), "blocked", "abort exempt");
    assert.notEqual(await quick("answer", { requestId: "missing-req" }), "blocked", "answer exempt");
    assert.notEqual(await quick("session_report", { message: "frozen report" }), "blocked", "session_report exempt");

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(manager.dispatchIpc(rootCaller, "delegate", {
      taskId: "t-1", worker: "gated-child", goal: "g", replyTo: rootCaller,
    }, aborted.signal), /IPC delegate (was )?aborted/);

    let delegateReleased = false;
    const midWait = new AbortController();
    const abortedMid = manager.dispatchIpc(rootCaller, "delegate", {
      taskId: "t-mid", worker: "gated-child", goal: "g", replyTo: rootCaller,
    }, midWait.signal).then(() => { delegateReleased = true; });
    await wait(120);
    assert.equal(delegateReleased, false, "delegate must be gated while frozen");
    midWait.abort();
    await assert.rejects(abortedMid, /IPC delegate (was )?aborted/, "mid-wait abort must reject without slipping through");
    assert.equal(delegateReleased, false);

    const pending = manager.dispatchIpc(rootCaller, "delegate", {
      taskId: "t-2", worker: "gated-child", goal: "g", replyTo: rootCaller,
    }).then(() => { delegateReleased = true; });
    await wait(150);
    assert.equal(delegateReleased, false, "delegate must be gated while frozen");
    host.setPaused(false, { staggerMs: 1000 });
    await pending;
    assert.equal(delegateReleased, true);
  });

  it("worker env injects PI_DELEGATION_STW_PAUSE_FILE and blocks extraWorkerEnv override", async () => {
    const { store } = createFakeStore();
    const rootClient = createMockRpcClient();
    let capturedEnv: Record<string, string> | undefined;
    const manager = createManager(store, rootClient.client, {
      profileDir: rootDir,
      sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
      createAdapter: ((options: any) => {
        capturedEnv = options.env;
        return makeFakeAdapter();
      }) as any,
    });
    manager.applyPolicy(
      createSyntheticModePolicy({
        profileDir: rootDir,
        sessionsRoot: process.env.PI_DELEGATION_SESSIONS_DIR,
        topology: {
          rootActor: "host-root",
          defaultRootChildProfile: "worker",
          allowRootLeafWorkers: true,
          profiles: {
            worker: {
              id: "worker", tools: ["read"], readOnly: true,
              canSpawnChildren: false, controlPlane: false,
              allowedParents: ["host-root"], observationScope: "all",
            },
          },
        },
        extraWorkerEnv: () => ({
          [STW_PAUSE_FILE_ENV]: "C:/hijacked/stw-pause.json",
          PI_DELEGATION_WORKER_NAME: "hijacked",
          M98_CUSTOM_SAFE: "allowed",
        }),
      }),
    );
    manager.setMainSession("m98-env-session", join(process.env.PI_DELEGATION_SESSIONS_DIR!, "m98-env-session.jsonl"));
    await manager.bind({ name: "env-child", cwd: rootDir, tools: ["read"], profile: "worker" });
    assert.equal(capturedEnv?.[STW_PAUSE_FILE_ENV], join(process.env.PI_DELEGATION_SESSIONS_DIR!, "m98-env-session", STW_PAUSE_FILE_NAME));
    assert.equal(capturedEnv?.PI_DELEGATION_WORKER_NAME, "env-child");
    assert.equal(capturedEnv?.M98_CUSTOM_SAFE, "allowed");
  });
});
