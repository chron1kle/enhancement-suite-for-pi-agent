import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  parseDelegationGcArgs,
  resetBridgeSpiRegistry,
  runDelegationGc,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { sessionGroupDir } from "../src/session-storage.ts";
import { DelegationStateStore } from "../src/state.ts";
import { registerDelegationTools } from "../src/tools.ts";
import { formatWorkerStatus } from "../src/topology.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  waitForMicrotasks,
} from "./helpers.ts";

function setupExtensionHarness(sessionsRoot: string, sm = SessionManager.inMemory()) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const tools = new Map<string, { parameters: any; execute: (...args: any[]) => Promise<any> }>();
  const notifications: Array<{ msg: string; level?: string }> = [];

  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: { name: string; parameters: any; execute: (...args: any[]) => Promise<any> }) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, opts);
    },
    registerShortcut() {},
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;

  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = sessionsRoot;

  resetBridgeSpiRegistry();
  delegationPolicyExtension(pi);
  getBridgeSpiRegistry().registerPolicy(
    createSyntheticModePolicy({ profileDir: sessionsRoot, sessionsRoot }),
  );

  const ctx = {
    sessionManager: sm,
    cwd: sessionsRoot,
    mode: "rpc",
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify: (msg: string, level?: string) => notifications.push({ msg, level }),
      setStatus() {},
      setWidget() {},
      addAutocompleteProvider() {},
      confirm: async () => true,
    },
  } as unknown as ExtensionContext;

  const restoreEnv = () => {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
  };

  return { sm, handlers, commands, tools, notifications, ctx, restoreEnv };
}

test("Module 5: worker_unbind(mode='discard'|'suspend'), one-way irreversibility, and task_status formatting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m62-mod5-"));
  try {
    const sessionFile = join(dir, "mock-session.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile });
    const manager = createManager(store, mock.client);

    await manager.bind({ name: "orch", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
    await manager.bind({ name: "w-susp", cwd: "D:/tmp", tools: ["read"], parent: "orch" });
    await manager.bind({ name: "w-disc", cwd: "D:/tmp", tools: ["read"], parent: "orch" });
    assert.deepEqual(store.getWorker("orch")?.children.sort(), ["w-disc", "w-susp"]);

    // Suspend keeps parent.children link and allows later re-bind/resume.
    await manager.unbind("w-susp", { mode: "suspend" });
    const susp = store.getWorker("w-susp")!;
    assert.equal(susp.status, "offline");
    assert.equal(susp.lifecycle, "suspended");
    assert.equal(susp.offlineReason, "suspended");
    assert.equal(susp.discardedAt, undefined);
    assert.equal(formatWorkerStatus(susp), "offline(suspended)");
    assert.ok(store.getWorker("orch")?.children.includes("w-susp"));

    // Default mode="discard" (and explicit tools.ts worker_unbind) enters irreversible offline(discarded) & detaches parent.
    let unbindToolExecute: ((id: string, params: Record<string, unknown>) => Promise<any>) | undefined;
    let statusToolExecute: ((id: string, params: Record<string, unknown>) => Promise<any>) | undefined;
    registerDelegationTools(
      {
        registerTool: (tool: { name: string; execute: (...args: any[]) => Promise<any> }) => {
          if (tool.name === "worker_unbind") unbindToolExecute = tool.execute;
          if (tool.name === "task_status") statusToolExecute = tool.execute;
        },
      } as unknown as ExtensionAPI,
      manager,
      {
        isEnabled: () => true,
        enter: async () => {},
        exit: async () => {},
        remove: async () => {},
        status: async () => [],
        gc: async () => ({ workers: [], tasks: [], files: [], skipped: [], groups: { removed: [], kept: [] }, dryRun: false }),
        getWorkerNames: () => [],
      },
    );
    assert.ok(unbindToolExecute && statusToolExecute);

    const unbindRes = await unbindToolExecute!("tc-ub", { name: "w-disc" });
    assert.match(unbindRes.content[0].text, /offline\(discarded\)/);
    const disc = store.getWorker("w-disc")!;
    assert.equal(disc.status, "offline");
    assert.equal(disc.lifecycle, "discarded");
    assert.equal(typeof disc.discardedAt, "number");
    assert.equal(formatWorkerStatus(disc), "offline(discarded)");
    assert.equal(store.getWorker("orch")?.children.includes("w-disc"), false);

    // task_status verification output clearly distinguishes offline(suspended) vs offline(discarded).
    const verified = await manager.verifyWorkers();
    assert.equal(verified.find((v) => v.worker === "w-susp")?.lifecycle, "suspended");
    assert.equal(verified.find((v) => v.worker === "w-disc")?.lifecycle, "discarded");
    const statusRes = await statusToolExecute!("tc-st", {});
    assert.match(statusRes.content[0].text, /w-susp: binding=offline\(suspended\)/);
    assert.match(statusRes.content[0].text, /w-disc: binding=offline\(discarded\)/);

    // One-way irreversibility: cannot re-bind, cannot suspend via unbind or stopAll, and verifyWorkers preserves discarded.
    await assert.rejects(
      () => manager.bind({ name: "w-disc", cwd: "D:/tmp", tools: ["read"], parent: "orch" }),
      /offline\(discarded\) is irreversible/,
    );
    await assert.rejects(
      () => manager.unbind("w-disc", { mode: "suspend" }),
      /offline\(discarded\) is irreversible/,
    );
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    assert.equal(store.getWorker("w-disc")?.lifecycle, "discarded");
    assert.equal(store.getWorker("w-disc")?.discardedAt, disc.discardedAt);

    // IPC unbind supports mode="suspend" and rejects mode="suspend" on already discarded worker.
    await manager.bind({ name: "orch", cwd: "D:/tmp", tools: ["read"], profile: "orchestrator" });
    await manager.bind({ name: "w-susp", cwd: "D:/tmp", tools: ["read"], parent: "orch" });
    const ipcSusp = (await manager.dispatchIpc("orch", "unbind", { worker: "w-susp", mode: "suspend" })) as {
      lifecycle: string;
      mode: string;
    };
    assert.equal(ipcSusp.lifecycle, "suspended");
    assert.equal(ipcSusp.mode, "suspend");

    // Re-bind w-susp succeeds since it was suspended!
    const resumed = await manager.bind({ name: "w-susp", cwd: "D:/tmp", tools: ["read"], parent: "orch" });
    assert.equal(resumed.status, "idle");
    assert.equal(resumed.lifecycle, "active");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Legacy retired/retiredAt state migrates cleanly to discarded/discardedAt on DelegationStateStore.load().
  const { store: legacyStore, context: legacyCtx } = createFakeStore([
    {
      type: "custom",
      customType: "delegation-state",
      data: {
        mode: { enabled: true, epoch: 1, updatedAt: 10 },
        workers: {
          "old-node": {
            name: "old-node",
            cwd: "D:/tmp",
            cliPath: "cli.js",
            profileDir: "D:/tmp",
            tools: ["read"],
            backend: "pi-rpc",
            profile: "worker",
            status: "offline",
            lifecycle: "retired",
            retiredAt: 4_321,
            children: [],
            boundAt: 1,
            lastSeen: 2,
            stateUpdatedAt: 3,
          },
        },
        tasks: {},
      },
    },
  ]);
  legacyStore.load(legacyCtx);
  const migrated = legacyStore.getWorker("old-node")!;
  assert.equal(migrated.lifecycle, "discarded");
  assert.equal(migrated.discardedAt, 4_321);
  assert.equal((migrated as { retiredAt?: number }).retiredAt, undefined);
});

test("Module 5: discardWorkers, /delegation discard, /delegation unbind [discard|suspend], and delegation_control(action='discard')", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-m62-discard-"));
  try {
    const sm = SessionManager.inMemory();
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 1 },
      workers: {
        "susp-parent": {
          name: "susp-parent",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "orchestrator",
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          children: ["susp-child"],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
        "susp-child": {
          name: "susp-child",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "worker",
          parent: "susp-parent",
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          children: [],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
        "susp-extra": {
          name: "susp-extra",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "orchestrator",
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          children: [],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
        "already-disc": {
          name: "already-disc",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "orchestrator",
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "discarded",
          discardedAt: 50,
          children: [],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
      },
      tasks: {},
    });

    const harness = setupExtensionHarness(root, sm);
    try {
      for (const h of harness.handlers.get("session_start") ?? []) {
        await h({}, harness.ctx);
      }

      // Invalid unbind 2nd token is rejected cleanly.
      await harness.commands.get("delegation")!.handler("unbind susp-parent bogus", harness.ctx);
      assert.match(harness.notifications.at(-1)?.msg ?? "", /Invalid unbind mode/);

      // /delegation discard cannot mix "all" with explicit worker names.
      await harness.commands.get("delegation")!.handler("discard all susp-extra", harness.ctx);
      assert.match(harness.notifications.at(-1)?.msg ?? "", /Cannot combine "all"/);

      // /delegation discard susp-parent cascades to susp-child and detaches from susp-parent.
      await harness.commands.get("delegation")!.handler("discard susp-parent already-disc missing-w", harness.ctx);
      const cliMsg = harness.notifications.at(-1)?.msg ?? "";
      assert.match(cliMsg, /Discarded 2 worker\(s\): susp-child, susp-parent/);
      assert.match(cliMsg, /already-disc: already discarded/);
      assert.match(cliMsg, /missing-w: unknown worker/);

      // delegation_control(action="discard", allOffline=true) upgrades remaining susp-extra!
      const controlTool = harness.tools.get("delegation_control")!;
      const ctrlRes = await controlTool.execute(
        "tc-disc-all",
        { action: "discard", allOffline: true },
        undefined,
        undefined,
        harness.ctx,
      );
      assert.match(ctrlRes.content[0].text, /Discarded 1 worker\(s\): susp-extra/);
      assert.match(ctrlRes.content[0].text, /already discarded/);

      // Verify state entry persisted with discarded workers and detached children.
      const store = new DelegationStateStore(
        { appendEntry: () => {} } as unknown as ExtensionAPI,
      );
      store.load(harness.ctx);
      assert.equal(store.getWorker("susp-parent")?.lifecycle, "discarded");
      assert.equal(store.getWorker("susp-child")?.lifecycle, "discarded");
      assert.deepEqual(store.getWorker("susp-parent")?.children, []);
      assert.equal(store.getWorker("susp-extra")?.lifecycle, "discarded");
    } finally {
      for (const h of harness.handlers.get("session_shutdown") ?? []) {
        await h({}, harness.ctx);
      }
      harness.restoreEnv();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Module 5: positional /delegation gc modifiers, conflict rejection, and reverse orphan .jsonl sweep", async () => {
  // Parser unit checks
  assert.deepEqual(parseDelegationGcArgs(["w1", "discarded", "ignore-branches", "keep-tasks", "preview"]), {
    workers: ["w1"],
    scope: "discarded",
    discardedOnly: true,
    keepFiles: false,
    keepTasks: true,
    ignoreBranches: true,
    dryRun: true,
  });
  assert.deepEqual(parseDelegationGcArgs(["all", "keep-files"]), {
    scope: "all",
    includeSuspended: true,
    keepFiles: true,
    keepTasks: false,
    ignoreBranches: false,
    dryRun: false,
  });
  assert.throws(
    () => parseDelegationGcArgs(["discarded", "all"]),
    /Conflicting GC scope modifiers: cannot combine "discarded" and "all"/,
  );
  assert.throws(
    () => parseDelegationGcArgs(["--discarded-only", "--all"]),
    /Conflicting GC scope modifiers/,
  );
  assert.throws(() => parseDelegationGcArgs(["--bogus-flag"]), /Unknown GC flag: --bogus-flag/);

  const root = await mkdtemp(join(tmpdir(), "pi-m62-gc-pos-"));
  try {
    const sm = SessionManager.inMemory();
    const sessionId = sm.getSessionId();
    const group = sessionGroupDir(root, sessionId);
    await mkdir(group, { recursive: true });

    const suspendedFile = join(group, "suspended.jsonl");
    const discardedFile = join(group, "discarded.jsonl");
    const sideBranchFile = join(group, "side-branch-orphan.jsonl");
    const trueOrphanFile = join(group, "true-orphan.jsonl");
    for (const f of [suspendedFile, discardedFile, sideBranchFile, trueOrphanFile]) {
      await writeFile(f, "", "utf8");
    }

    // Side branch keeps sideBranchFile referenced (as suspended).
    const anchor = sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 1 },
      workers: {
        "side-w": {
          name: "side-w",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "orchestrator",
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          sessionFile: sideBranchFile,
          children: [],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
      },
      tasks: {},
    });
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "side" }], timestamp: 2 });

    // Active branch has suspended + discarded (and NO side-w in ledger, so sideBranchFile is an orphan
    // on active branch unless protected by side-branch reference).
    sm.branch(anchor);
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 3 },
      workers: {
        "susp-w": {
          name: "susp-w",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "orchestrator",
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          sessionFile: suspendedFile,
          children: [],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
        "disc-w": {
          name: "disc-w",
          cwd: root,
          cliPath: "cli.js",
          profileDir: root,
          tools: ["read"],
          backend: "pi-rpc",
          profile: "orchestrator",
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "discarded",
          discardedAt: 10,
          sessionFile: discardedFile,
          children: [],
          boundAt: 1,
          lastSeen: 2,
          stateUpdatedAt: 3,
        },
      },
      tasks: {},
    });

    const harness = setupExtensionHarness(root, sm);
    try {
      for (const h of harness.handlers.get("session_start") ?? []) {
        await h({}, harness.ctx);
      }

      // 1. Conflicting positional modifiers via CLI and delegation_control tool are rejected.
      await harness.commands.get("delegation")!.handler("gc discarded all", harness.ctx);
      assert.match(harness.notifications.at(-1)?.msg ?? "", /Conflicting GC scope modifiers/);
      assert.equal(harness.notifications.at(-1)?.level, "error");

      const controlTool = harness.tools.get("delegation_control")!;
      const conflictTool = await controlTool.execute(
        "tc-gc-conflict",
        { action: "gc", scope: "discarded", includeSuspended: true },
        undefined,
        undefined,
        harness.ctx,
      );
      assert.equal(conflictTool.isError, true);
      assert.match(conflictTool.content[0].text, /Conflicting GC scope modifiers/);

      // 2. Positional "preview" reports discarded + true-orphan while protecting suspended + side-branch files!
      await harness.commands.get("delegation")!.handler("gc preview", harness.ctx);
      const previewMsg = harness.notifications.at(-1)?.msg ?? "";
      assert.match(previewMsg, /Dry run: GC: workers=1/);
      assert.match(previewMsg, /files=2/);
      assert.match(previewMsg, /susp-w: suspended \(pass "all" to collect\)/);
      assert.equal(existsSync(discardedFile), true);
      assert.equal(existsSync(trueOrphanFile), true);

      // 3. Default /delegation gc sweeps discardedFile + trueOrphanFile, keeps suspendedFile + sideBranchFile.
      await harness.commands.get("delegation")!.handler("gc", harness.ctx);
      assert.equal(existsSync(discardedFile), false);
      assert.equal(existsSync(trueOrphanFile), false);
      assert.equal(existsSync(suspendedFile), true, "suspended worker file survives default GC");
      assert.equal(existsSync(sideBranchFile), true, "other-branch file survives default GC");

      // 4. Even with 0 ledger targets, /delegation gc ignore-branches still runs reverse orphan sweep on sideBranchFile!
      await harness.commands.get("delegation")!.handler("gc ignore-branches", harness.ctx);
      assert.equal(existsSync(sideBranchFile), false, "reverse orphan sweep removes unreferenced file when ignore-branches is set");
      assert.equal(existsSync(suspendedFile), true, "retained suspended worker still protects its own .jsonl");

      // 5. /delegation gc all collects suspended worker & deletes its .jsonl.
      await harness.commands.get("delegation")!.handler("gc all", harness.ctx);
      assert.equal(existsSync(suspendedFile), false);

      // 6. Verify runDelegationGc also rejects conflicting options directly.
      const { store } = createFakeStore();
      const mgr = createManager(store, createMockRpcClient().client);
      await assert.rejects(
        () => runDelegationGc(harness.ctx, mgr, root, { scope: "all", discardedOnly: true }),
        /Conflicting GC scope modifiers/,
      );
    } finally {
      for (const h of harness.handlers.get("session_shutdown") ?? []) {
        await h({}, harness.ctx);
      }
      harness.restoreEnv();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("P1 #4 & P2 #2: discarding a child with an active RUNNING task aborts its TaskRecord, converges pending_idle parent, and GC clears timers before removeWorkers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m62-p1-4-"));
  let manager: WorkerManager | undefined;
  try {
    const ledgerPath = join(dir, "ledger.jsonl");
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, ledgerPath);
    store.setMode({ enabled: true, epoch: 1 });

    const orch = createMockRpcClient();
    const leaf1 = createMockRpcClient();
    const leaf2 = createMockRpcClient();

    manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      defaultTools: ["read"],
      allowedWorkerTools: ["read"],
      allowRootLeafWorkers: true,
      createAdapter: (_opts, name) => {
        if (name === "orch") return createPiRpcAdapter(orch.client);
        if (name === "leaf1") return createPiRpcAdapter(leaf1.client);
        return createPiRpcAdapter(leaf2.client);
      },
    });

    await manager.bind({ name: "orch", cwd: dir, tools: ["read"], profile: "orchestrator" });
    await manager.bind({ name: "leaf1", cwd: dir, tools: ["read"], parent: "orch" });
    await manager.bind({ name: "leaf2", cwd: dir, tools: ["read"], parent: "orch" });

    await manager.dispatch({
      taskId: "T-ORCH-1",
      worker: "orch",
      goal: "Supervise leaf1",
      acceptance: ["done"],
      replyTo: "proxy",
    });
    leaf1.setState({ isStreaming: true });
    await manager.dispatch({
      taskId: "T-LEAF-1",
      worker: "leaf1",
      goal: "Running child task",
      acceptance: ["done"],
      replyTo: "orch",
    });
    orch.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "waiting on leaf1" }],
        timestamp: 1_000,
        stopReason: "stop",
      },
    } as never);
    orch.emit({ type: "agent_settled", aborted: false } as never);
    await waitForMicrotasks();

    assert.equal(store.getWorker("orch")?.status, "pending_idle");
    assert.equal(store.getTask("T-ORCH-1")?.status, "RUNNING");
    assert.equal(store.getTask("T-LEAF-1")?.status, "RUNNING");

    // 1. Discard online child leaf1 while T-LEAF-1 is RUNNING -> aborts T-LEAF-1 & converges orch to idle/SETTLED!
    await manager.unbind("leaf1", { mode: "discard" });
    assert.equal(store.getWorker("leaf1")?.status, "offline");
    assert.equal(store.getWorker("leaf1")?.lifecycle, "discarded");
    assert.equal(store.getTask("T-LEAF-1")?.status, "ABORTED");
    assert.equal(store.getTask("T-LEAF-1")?.workerState, "offline");
    assert.equal(typeof store.getTask("T-LEAF-1")?.settledAt, "number");
    assert.equal(store.getWorker("orch")?.status, "idle");
    assert.equal(store.getTask("T-ORCH-1")?.status, "SETTLED");

    // 2. Suspend leaf2 with active RUNNING task, then upgrade via discardWorkers -> aborts T-LEAF-2 & converges orch!
    await manager.dispatch({
      taskId: "T-ORCH-2",
      worker: "orch",
      goal: "Supervise leaf2",
      acceptance: ["done"],
      replyTo: "proxy",
    });
    leaf2.setState({ isStreaming: true });
    await manager.dispatch({
      taskId: "T-LEAF-2",
      worker: "leaf2",
      goal: "Suspended child task",
      acceptance: ["done"],
      replyTo: "orch",
    });
    orch.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "waiting on leaf2" }],
        timestamp: 2_000,
        stopReason: "stop",
      },
    } as never);
    orch.emit({ type: "agent_settled", aborted: false } as never);
    await waitForMicrotasks();
    assert.equal(store.getWorker("orch")?.status, "pending_idle");

    await manager.unbind("leaf2", { mode: "suspend" });
    assert.equal(store.getWorker("leaf2")?.lifecycle, "suspended");
    assert.equal(store.getTask("T-LEAF-2")?.status, "RUNNING");
    assert.equal(store.getWorker("orch")?.status, "pending_idle");

    const discarded = await manager.discardWorkers({ workers: ["leaf2"] });
    assert.deepEqual(discarded.discarded, ["leaf2"]);
    assert.equal(store.getTask("T-LEAF-2")?.status, "ABORTED");
    assert.equal(store.getTask("T-LEAF-2")?.workerState, "offline");
    assert.equal(store.getWorker("orch")?.status, "idle");
    assert.equal(store.getTask("T-ORCH-2")?.status, "SETTLED");

    const ledgerEvents = readFileSync(ledgerPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { event: string; taskId?: string });
    assert.ok(ledgerEvents.some((e) => e.event === "task_aborted" && e.taskId === "T-LEAF-1"));
    assert.ok(ledgerEvents.some((e) => e.event === "task_aborted" && e.taskId === "T-LEAF-2"));

    // 3. P2 #2: removeWorkersForGc clears worker retry timers/state BEFORE store.removeWorkers drops tasks.
    const internal = manager as unknown as {
      inPlaceRetryTimers: Map<string, { timer: ReturnType<typeof setTimeout>; cancel: () => void }>;
      inPlaceErrorRetryAttemptsByWorker: Map<string, number>;
    };
    let timerCancelled = false;
    const dummyRetryTimer = setTimeout(() => {}, 60_000);
    internal.inPlaceRetryTimers.set("leaf1", {
      timer: dummyRetryTimer,
      cancel: () => {
        clearTimeout(dummyRetryTimer);
        timerCancelled = true;
      },
    });
    internal.inPlaceErrorRetryAttemptsByWorker.set("leaf1", 2);
    const gcRes = manager.removeWorkersForGc(["leaf1"]);
    assert.deepEqual(gcRes.workers, ["leaf1"]);
    assert.equal(timerCancelled, true);
    assert.equal(internal.inPlaceRetryTimers.has("leaf1"), false);
    assert.equal(internal.inPlaceErrorRetryAttemptsByWorker.has("leaf1"), false);
  } finally {
    await manager?.stopAll();
    manager?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
