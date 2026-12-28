import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
  getDelegationArgumentCompletions,
  KNOWN_DELEGATION_SUBCOMMANDS,
} from "../src/autocomplete.ts";
import {
  defaultErrorHandlingConfig,
  evaluateErrorRules,
  extractHttpStatusCode,
  extractHttpStatusCodes,
  mergeErrorHandlingLayers,
  validateErrorHandlingConfig,
  validateSafeRegex,
} from "../src/error-rules.ts";
import { ErrorRulesEditorOverlay } from "../src/error-rules-editor.ts";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { DelegationIpcServer } from "../src/ipc-server.ts";
import { ModelMixerOverlay } from "../src/model-mixer-overlay.ts";
import { getMessages } from "../src/i18n/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import {
  resetSessionLeaseRegistry,
  sessionLeasePaths,
  SessionLeaseManager,
} from "../src/session-lease.ts";
import { PauseAwareTimer, StwPauseController } from "../src/stw-pause.ts";
import { createSessionFullscreenComponent, type WorkerPanelEntry } from "../src/tui-panel.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

function makeTheme(): Theme {
  return {
    fg: (_c: string, s: string) => s,
    bg: (_c: string, s: string) => s,
    bold: (s: string) => s,
    dim: (s: string) => s,
  } as unknown as Theme;
}

function makeExtensionHarness(dir: string, sessionFile: string | undefined, idleInitial = true) {
  let idle = idleInitial;
  let editorText = "";
  const notifications: Array<{ msg: string; level?: string }> = [];
  const sentUserMessages: Array<{ text: string; opts?: unknown }> = [];
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<
    string,
    {
      description?: string;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
      handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
    }
  >();
  const shortcuts = new Map<string, { handler: (ctx: ExtensionContext) => Promise<void> | void }>();
  const widgets = new Map<string, unknown>();

  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool() {},
    registerCommand(name: string, spec: any) {
      commands.set(name, spec);
    },
    registerShortcut(key: string, spec: any) {
      shortcuts.set(key, spec);
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendUserMessage(text: string, opts?: unknown) {
      sentUserMessages.push({ text, opts });
    },
    sendMessage() {},
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
    setModel: async () => false,
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionAPI;

  const ctx = {
    hasUI: true,
    mode: "tui",
    cwd: dir,
    isIdle: () => idle,
    sessionManager: {
      getSessionId: () => "sess-m106",
      getSessionFile: () => sessionFile,
      getBranch: () => [...entries],
    },
    ui: {
      theme: makeTheme(),
      notify: (msg: string, level?: string) => notifications.push({ msg, level }),
      setStatus() {},
      setWidget: (id: string, value: unknown) => {
        if (value === undefined) widgets.delete(id);
        else widgets.set(id, value);
      },
      setEditorComponent() {},
      addAutocompleteProvider() {},
      getEditorText: () => editorText,
      setEditorText: (next: string) => {
        editorText = next;
      },
      confirm: async () => true,
      custom: async () => undefined,
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    handlers,
    commands,
    shortcuts,
    widgets,
    notifications,
    sentUserMessages,
    entries,
    setIdle: (next: boolean) => {
      idle = next;
    },
    setEditorText: (next: string) => {
      editorText = next;
    },
    getEditorText: () => editorText,
  };
}

test("M10.6 Track 1: parentTaskId propagation and BridgeSpiRegistry.getTaskArchiveMetadata with evicted parent fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-t1-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  resetBridgeSpiRegistry();
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const sessionsRoot = join(dir, "sessions");
    const mainFile = join(dir, "main.jsonl");
    const leadSession = join(dir, "lead.jsonl");
    const leafSession = join(dir, "leaf.jsonl");
    writeFileSync(mainFile, "", "utf8");
    writeFileSync(leadSession, "", "utf8");
    writeFileSync(leafSession, "", "utf8");
    const topology = {
      ...createSyntheticTopology(),
      rootActor: "root",
      profiles: {
        lead: {
          id: "lead",
          tools: ["read"],
          canSpawnChildren: true,
          allowedParents: ["root"],
          allowedChildProfiles: ["worker"],
          allowedIpcActions: ["bind", "delegate", "status"] as Array<"bind" | "delegate" | "status">,
        },
        worker: {
          id: "worker",
          tools: ["read"],
          canSpawnChildren: false,
          allowedParents: ["lead"],
          allowedChildProfiles: [],
        },
      },
    };
    const manager = createManager(store, createMockRpcClient().client, {
      profileDir: dir,
      sessionsRoot,
      topology,
      parentSessionId: "root-t1",
      parentSessionFile: mainFile,
      createAdapter: (rpcOpts) => {
        const idx = (rpcOpts.args ?? []).indexOf("--session");
        const passed = idx >= 0 ? rpcOpts.args![idx + 1] : undefined;
        const m = createMockRpcClient();
        if (passed) m.setState({ sessionFile: passed });
        return createPiRpcAdapter(m.client);
      },
    });

    await manager.bind({ name: "lead-1", cwd: dir, profile: "lead", sessionFile: leadSession });
    await manager.bind({
      name: "leaf-1",
      cwd: dir,
      profile: "worker",
      parent: "lead-1",
      caller: "lead-1",
      sessionFile: leafSession,
    });
    const parentTask = await manager.dispatch({
      taskId: "T-PARENT",
      worker: "lead-1",
      goal: "Coordinate child task",
      acceptance: ["done"],
    });
    assert.equal(parentTask.parentTaskId, undefined);

    const childTask = (await manager.dispatchIpc("lead-1", "delegate", {
      taskId: "T-CHILD",
      worker: "leaf-1",
      goal: "Execute leaf step",
      acceptance: ["verified"],
      artifactPath: join(dir, "artifact.md"),
    })) as { parentTaskId?: string; spec?: { parentTaskId?: string } };
    assert.equal(childTask.parentTaskId, "T-PARENT");
    assert.equal(childTask.spec?.parentTaskId, "T-PARENT");

    const meta = manager.getTaskArchiveMetadata("T-PARENT");
    assert.ok(meta);
    assert.equal(meta.taskId, "T-PARENT");
    assert.equal(meta.isTerminal, false);
    assert.equal(meta.goal, "Coordinate child task");
    assert.equal(meta.subworkers.length, 1);
    assert.equal(meta.subworkers[0]!.worker, "leaf-1");
    assert.equal(meta.subworkers[0]!.taskId, "T-CHILD");
    assert.equal(meta.subworkers[0]!.sessionFile, leafSession);
    assert.equal(meta.subworkers[0]!.artifactPath, join(dir, "artifact.md"));

    // Simulate parent task evicted past MAX_PERSISTED_TERMINAL_TASKS while child remains.
    const stateTasks = (store as unknown as { state?: { tasks?: Record<string, unknown> } }).state?.tasks;
    if (stateTasks) delete stateTasks["T-PARENT"];
    const degraded = manager.getTaskArchiveMetadata("T-PARENT");
    assert.ok(degraded);
    assert.equal(degraded.isTerminal, true);
    assert.equal(degraded.status, undefined);
    assert.equal(degraded.subworkers.length, 1);
    assert.equal(manager.getTaskArchiveMetadata("T-MISSING"), null);

    // BridgeSpiRegistry proxies and clears cleanly on dispose().
    const spi = getBridgeSpiRegistry();
    spi.registerBridgeHost({
      mountPolicy() {},
      dispose() {},
      getTaskArchiveMetadata: (id) => manager.getTaskArchiveMetadata(id),
    });
    assert.equal(spi.getTaskArchiveMetadata("T-PARENT")?.subworkers.length, 1);
    spi.dispose();
    assert.equal(spi.getTaskArchiveMetadata("T-PARENT"), null);

    await manager.stopAll();
  } finally {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.6 Track 2: unified help/--help/-h, resident allowlist, /unfreeze alias, and streaming/read-only safety", async () => {
  assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("resident"), true);
  assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("--help"), true);
  assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("-h"), true);
  const comp = getDelegationArgumentCompletions("bind he", {
    workers: [],
    taskIds: [],
    residentNames: ["keeper"],
  });
  assert.ok(comp?.some((item) => item.value === "bind help"));

  const dir = mkdtempSync(join(tmpdir(), "pi-m106-t2-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  resetBridgeSpiRegistry();
  resetSessionLeaseRegistry();
  try {
    const mainFile = join(dir, "main.jsonl");
    const sessionsRoot = join(dir, "sessions");
    writeFileSync(mainFile, "", "utf8");
    const policy = createSyntheticModePolicy({
      profileDir: dir,
      sessionsRoot,
      topology: {
        ...createSyntheticTopology(),
        rootActor: "root",
        profiles: {
          keeper: {
            id: "keeper",
            tools: [],
            resident: true,
            residentDefaultName: "keeper",
            enabled: true,
          },
        },
      },
    });
    const h = makeExtensionHarness(dir, mainFile, false /* streaming */);
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(policy);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    // /delegation help / --help / -h / subcommand help in streaming mode never leak to sendUserMessage.
    for (const arg of ["help", "--help", "-h", "bind help", "gc --help", "keeper status"]) {
      await h.commands.get("delegation")!.handler(arg, h.ctx);
    }
    assert.equal(h.sentUserMessages.length, 0, "help and dynamic resident commands must not send user messages");
    const m = getMessages();
    assert.ok(h.notifications.some((n) => n.msg.includes(m.help.labels.intro)));
    assert.ok(h.notifications.some((n) => n.msg.includes(`bind — ${m.help.labels.help}`)));

    // /hold help/--help/-h never pushes into queue.
    for (const arg of ["help", "--help", "-h"]) {
      await h.commands.get("hold")!.handler(arg, h.ctx);
    }
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 0);
    assert.ok(h.notifications.some((n) => n.msg.includes(m.help.hold[0]!)));

    // /freeze help, /unfreeze help, /stop help work in streaming mode without errors.
    assert.ok(h.commands.has("unfreeze"), "/unfreeze alias command must be registered");
    await h.commands.get("freeze")!.handler("--help", h.ctx);
    await h.commands.get("unfreeze")!.handler("-h", h.ctx);
    await h.commands.get("stop")!.handler("help", h.ctx);
    assert.ok(h.notifications.some((n) => n.msg.includes(m.help.freeze[0]!)));
    assert.ok(h.notifications.some((n) => n.msg.includes(m.help.unfreeze[0]!)));
    assert.ok(h.notifications.some((n) => n.msg.includes(m.help.stop[0]!)));

    // /unfreeze acts as /freeze off when idle and writable.
    h.setIdle(true);
    await h.commands.get("freeze")!.handler("on", h.ctx);
    assert.equal(getBridgeSpiRegistry().getActiveHost()?.isPaused?.(), true);
    await h.commands.get("unfreeze")!.handler("2.5", h.ctx);
    assert.equal(getBridgeSpiRegistry().getActiveHost()?.isPaused?.(), false);

    // Completions include help across commands.
    assert.ok(h.commands.get("freeze")!.getArgumentCompletions?.("h")?.some((i) => i.value === "help"));
    assert.ok(h.commands.get("unfreeze")!.getArgumentCompletions?.("h")?.some((i) => i.value === "help"));
    assert.ok(h.commands.get("stop")!.getArgumentCompletions?.("h")?.some((i) => i.value === "help"));
    assert.ok(h.commands.get("hold")!.getArgumentCompletions?.("h")?.some((i) => i.value === "help"));
  } finally {
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.6 Track 3 P0/P1: sessionWritable guards, deferred lease release, transient lease/lock token, pause timer, error-rules, /hold template expansion, overlays, history isolation, IPC start race", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m106-t3-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    // 1. sessionWritable=false blocks write actions across WorkerManager & IPC; diskless session stays writable.
    const leaseMgr = new SessionLeaseManager();
    assert.equal(leaseMgr.isSessionWritable(undefined), true);
    const { store } = createFakeStore();
    const manager = createManager(store, createMockRpcClient().client, { profileDir: dir });
    manager.setSessionWritable(false);
    await assert.rejects(() => manager.unbind("w1"), /read-only/i);
    await assert.rejects(() => manager.discardWorkers({ allOffline: true }), /read-only/i);
    await assert.rejects(() => manager.steer("T1", "hi"), /read-only/i);
    await assert.rejects(() => manager.directSteer("w1", "hi"), /read-only/i);
    await assert.rejects(() => manager.abort("T1"), /read-only/i);
    await assert.rejects(() => manager.answerAsk("w1", { answer: "yes" }), /read-only/i);
    await assert.rejects(() => manager.advisorySteer("root", "w1", "msg"), /read-only/i);
    await assert.rejects(() => manager.switchWorkerModel("w1", "m2"), /read-only/i);
    await assert.rejects(() => manager.restartResident("keeper"), /read-only/i);
    await assert.rejects(() => manager.resetResident("keeper"), /read-only/i);
    await assert.rejects(() => manager.rotateWorkerSession("w1"), /read-only/i);
    await assert.rejects(() => manager.dispatchIpc("root", "delegate", { worker: "w1", goal: "g" }), /read-only/i);
    manager.dispose();

    // 2. session-lease transient partial JSON preserves owner; lock release respects owner token.
    const sessionFile = join(dir, "lease.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const lm = new SessionLeaseManager({ pid: 1001, heartbeatMs: 60_000 });
    const acquired = lm.acquireLease(sessionFile);
    assert.equal(acquired.role, "owner");
    const paths = sessionLeasePaths(sessionFile);
    const savedLeaseJson = readFileSync(paths.leasePath, "utf8");
    let lostFired = 0;
    lm.onLeaseLost(() => {
      lostFired += 1;
    });
    writeFileSync(paths.leasePath, "{partial", "utf8");
    assert.equal(lm.checkLease(sessionFile).role, "owner", "partial JSON must not falsely lose lease");
    assert.equal(lostFired, 0);
    writeFileSync(paths.leasePath, savedLeaseJson, "utf8");
    // Simulate foreign lock file with different token: releaseLease must not delete it.
    writeFileSync(paths.lockPath, JSON.stringify({ pid: 99999, createdAt: Date.now(), token: "foreign-tok" }));
    const lmForeign = new SessionLeaseManager({ pid: 1001, lockTimeoutMs: 10, staleLockMs: 60_000 });
    lmForeign.dispose();
    assert.equal(existsSync(paths.lockPath), true);
    lm.releaseLease(sessionFile);
    lm.dispose();

    // 3. PauseAwareTimer constructed while paused self-arms waitForUnfreeze() and fires on unfreeze.
    let paused = true;
    let offset = 0;
    const pausedStart = Date.now();
    let fired = false;
    const timer = new PauseAwareTimer(
      () => {
        fired = true;
      },
      20,
      {
        isPaused: () => paused,
        getPausedOffsetMs: (now) => {
          const ts = now ?? Date.now();
          return paused ? offset + Math.max(0, ts - pausedStart) : offset;
        },
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fired, false, "must not fire while paused");
    offset += Math.max(0, Date.now() - pausedStart);
    paused = false;
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(fired, true, "must fire automatically after unfreeze");
    timer.cancel();

    // StwPauseController refresh() preserves paused state across partial JSON.
    const pauseFile = join(dir, "stw-pause.json");
    const stw = new StwPauseController({ pauseFile, isWriter: true });
    stw.setPaused(true);
    assert.equal(stw.isPaused(), true);
    writeFileSync(pauseFile, "{half", "utf8");
    assert.equal(stw.refresh(true).paused, true);
    stw.dispose();

    // 4. error-rules flat + nested schema, tightened status code regex, and alternation ReDoS guard.
    assert.equal(extractHttpStatusCode("line 404"), undefined);
    assert.equal(extractHttpStatusCode("port 500"), undefined);
    assert.equal(extractHttpStatusCode("elapsed 4500ms"), undefined);
    assert.equal(extractHttpStatusCode("HTTP 502 Bad Gateway"), 502);
    assert.equal(extractHttpStatusCode('429: {"error":"quota"}'), 429);
    assert.deepEqual(extractHttpStatusCodes("429 then 502: {...}"), [429, 502]);
    assert.equal(validateSafeRegex("(a|aa)+").ok, false);
    const flatConfig = {
      rules: [
        {
          id: "flat-502",
          priority: 5,
          statusCodes: [502],
          messageAny: ["gateway"],
          delaysSec: [1],
          action: "fallback_and_recover",
        },
      ],
    };
    assert.equal(validateErrorHandlingConfig(flatConfig).ok, true);
    const merged = mergeErrorHandlingLayers(defaultErrorHandlingConfig(), flatConfig as any);
    assert.equal(
      evaluateErrorRules(merged, { rawMessage: "502: bad gateway" })?.id,
      "flat-502",
    );

    // 5. /hold template-expanded first item commits on matching user turn; non-user trigger preserves stagedConsume.
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    const h = makeExtensionHarness(dir, sessionFile, true);
    delegationPolicyExtension(h.pi);
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy({ profileDir: dir }));
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);
    await h.commands.get("hold")!.handler("/tpl-check arg1", h.ctx);
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 1);
    const inputRes = h.handlers.get("input")![0]!({ source: "interactive", text: "actual task" }, h.ctx);
    assert.equal(inputRes.action, "transform");
    // Non-user before_agent_start must NOT clear stagedConsume.
    for (const fn of h.handlers.get("before_agent_start") ?? []) {
      await fn({ messageType: "system", prompt: "unrelated", systemPrompt: "" }, h.ctx);
    }
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 1);
    // Matching user turn with expanded template prefix commits consume!
    for (const fn of h.handlers.get("before_agent_start") ?? []) {
      await fn(
        { messageType: "user", prompt: "EXPANDED TEMPLATE BODY\n\nactual task", systemPrompt: "" },
        h.ctx,
      );
    }
    assert.equal(getBridgeSpiRegistry().getHoldQueueCount(), 0);

    // 6. ErrorRulesEditorOverlay & ModelMixerOverlay short-screen cap + single done().
    let editorDoneCount = 0;
    const editor = new ErrorRulesEditorOverlay({
      tui: { requestRender() {}, terminal: { rows: 10, columns: 20 } },
      theme: makeTheme(),
      initialText: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8",
      onSave: () => ({ ok: true }),
      done: () => {
        editorDoneCount += 1;
      },
    });
    assert.ok(editor.render(20).length <= 12);
    editor.handleInput("\u001b");
    editor.dispose();
    assert.equal(editorDoneCount, 1);

    let mixerDoneCount = 0;
    const mixer = new ModelMixerOverlay({
      tui: { requestRender() {}, terminal: { rows: 10, columns: 24 } } as any,
      theme: makeTheme(),
      getData: () => ({
        sessions: [
          {
            name: "root",
            profile: "root",
            backend: "pi-rpc",
            depth: 0,
            status: "host_idle",
            isRoot: true,
            pinnedModel: false,
            model: "test/m1",
          },
        ],
        models: Array.from({ length: 12 }, (_, i) => ({
          id: `test/model-${i}`,
          provider: "test",
          modelId: `model-${i}`,
          name: `model-${i}`,
          thinkingLevels: ["low", "high"],
        })),
        priorityChains: {},
        cooldownByModel: {},
      }),
      apply: async () => ({ ok: true, message: "ok" }),
      done: () => {
        mixerDoneCount += 1;
      },
    });
    assert.ok(mixer.render(24).length <= 12);
    mixer.handleInput("\u001b");
    mixer.dispose();
    assert.equal(mixerDoneCount, 1);

    // 7. createSessionFullscreenComponent history load isolation across rapid worker switches.
    const resolvers = new Map<string, (items: any[]) => void>();
    const entryA: WorkerPanelEntry = {
      binding: {
        name: "alpha",
        cwd: dir,
        cliPath: "cli.js",
        profileDir: dir,
        tools: [],
        backend: "pi-rpc",
        profile: "worker",
        status: "idle",
        lifecycle: "active",
        children: [],
        boundAt: 1,
        lastSeen: 1,
        stateUpdatedAt: 1,
        messageCount: 1,
      },
      live: { worker: "alpha", activity: "idle", lines: [], updatedAt: 1 },
    };
    const entryB: WorkerPanelEntry = {
      ...entryA,
      binding: { ...entryA.binding, name: "beta" },
      live: { ...entryA.live, worker: "beta" },
    };
    let activeTarget = "alpha";
    const fsComp = createSessionFullscreenComponent(
      { terminal: { rows: 24, columns: 80 }, requestRender() {}, setFocus() {} } as unknown as TUI,
      makeTheme(),
      () => {},
      {
        initialTarget: "alpha",
        getRootActor: () => "root",
        getRootStatus: () => ({ busy: false }),
        getEntries: () => [entryA, entryB],
        getTreeData: () => ({
          summary: { enabled: true, epoch: 1, totalWorkers: 2, active: 0, online: 2, offline: 0, suspended: 0, discarded: 0, idle: 2, pendingIdle: 0, completeIdle: 2, error: 0, waitingAsk: 0, updatedAt: 1 } as any,
          workers: [entryA, entryB],
          expanded: true,
          tailLines: 5,
          rootActor: "root",
          rootBusy: false,
        }),
        getActiveTarget: () => activeTarget,
        setActiveTarget: (t) => {
          activeTarget = t;
        },
        onSwitchToRoot: () => {},
        onReturnFocus: () => {},
        onDirectSteer: async () => ({
          delivered: true,
          worker: "alpha",
          instruction: "",
          at: 0,
          recentLines: [],
          memoTargets: [],
          memoDelivered: [],
        }),
        onAbort: async () => {},
        loadHistory: (target) =>
          new Promise((resolve) => {
            resolvers.set(target, resolve);
          }),
        subscribe: () => () => {},
      },
    );
    fsComp.render(80);
    // Fullscreen opens focused on the tree at `alpha`: move down to `beta` and press Enter to switch.
    fsComp.handleInput!("\x1b[B");
    fsComp.handleInput!("\r");
    resolvers.get("alpha")?.([{ role: "assistant", text: "ALPHA_ONLY_SECRET" }]);
    resolvers.get("beta")?.([{ role: "assistant", text: "BETA_OK_MESSAGE" }]);
    await new Promise((r) => setTimeout(r, 20));
    const betaRendered = fsComp.render(80).join("\n");
    assert.equal(betaRendered.includes("ALPHA_ONLY_SECRET"), false);
    assert.equal(betaRendered.includes("BETA_OK_MESSAGE"), true);
    fsComp.dispose();

    // 8. DelegationIpcServer concurrent start() reuses single server and stop() cleans up cleanly.
    const ipc = new DelegationIpcServer(() => undefined, async () => ({}));
    const [u1, u2] = await Promise.all([ipc.start(), ipc.start()]);
    assert.equal(u1, u2);
    assert.equal(ipc.isRunning(), true);
    await ipc.stop();
    assert.equal(ipc.isRunning(), false);

    // 9. Confirm worker-manager.ts removed legacy standalone prune fallback paths.
    const wmSource = readFileSync(join(process.cwd(), "src", "worker-manager.ts"), "utf8");
    assert.equal(wmSource.includes("pi-enhanced-tree-extension"), false);
  } finally {
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    rmSync(dir, { recursive: true, force: true });
  }
});
