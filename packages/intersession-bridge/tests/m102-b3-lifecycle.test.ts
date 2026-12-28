import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension from "../src/index.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/spi.ts";
import { DEFAULT_STATE_ENTRY_TYPE as STATE_ENTRY_TYPE } from "../src/state.ts";
import { classifyResumeEligibility } from "../src/topology.ts";
import { getMessages } from "../src/i18n/index.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticModePolicy } from "./helpers.ts";

function makeExtensionHarness(branchEntries: Array<{ type: string; customType?: string; data?: any }>, sessionFile: string, dir: string) {
  const notifications: Array<{ msg: string; level?: string }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool() {},
    registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, opts);
    },
    registerShortcut() {},
    appendEntry(customType: string, data?: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir,
    hasUI: true,
    ui: {
      theme: {
        fg: (_c: string, s: string) => s,
        bg: (_c: string, s: string) => s,
        dim: (s: string) => s,
        bold: (s: string) => s,
      },
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      setStatus() {},
      setWidget() {},
      setEditorComponent() {},
      addAutocompleteProvider() {},
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getSessionId: () => "sess-b3",
      getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionContext;
  return { pi, ctx, handlers, commands, notifications };
}

test("B3-1: suspendReason distinguishes manual vs lifecycle and manual nodes never auto-resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m102-b3-1-"));
  try {
    const manualSession = join(dir, "orch-manual.jsonl");
    await writeFile(manualSession, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile: manualSession });
    const manager = createManager(store, mock.client);

    await manager.bind({ name: "orch-manual", cwd: process.cwd(), profile: "orchestrator" });
    await manager.bind({ name: "orch-life", cwd: process.cwd(), profile: "orchestrator" });

    await manager.unbind("orch-manual", { mode: "suspend" });
    assert.equal(store.getWorker("orch-manual")?.suspendReason, "manual");

    await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    assert.equal(store.getWorker("orch-life")?.suspendReason, "lifecycle");
    assert.equal(store.getWorker("orch-manual")?.suspendReason, "manual", "stopAll must not overwrite manual suspendReason");

    const classified = classifyResumeEligibility(store.listWorkers(), {
      limits: manager.getTopologyLimits(),
      allowRootLeafWorkers: true,
      topology: manager.getTopology(),
    });
    assert.deepEqual(classified.eligible.map((w) => w.name), ["orch-life"]);
    assert.deepEqual(classified.manualSuspended.map((w) => w.name), ["orch-manual"]);

    // Explicit manual worker_bind wakes the manual node and clears suspendReason on active bind.
    const woken = await manager.bind({ name: "orch-manual", cwd: process.cwd(), profile: "orchestrator" });
    assert.equal(woken.status, "idle");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("B3-2: same-PID /reload restores only onlineBeforeReload while cross-PID crash/clean reentry and fork isolate safely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m102-b3-"));
  const mainFile = join(dir, "main.jsonl");
  const wOnlineFile = join(dir, "w-online.jsonl");
  const wManualFile = join(dir, "w-manual.jsonl");
  await writeFile(mainFile, "", "utf8");
  await writeFile(wOnlineFile, "", "utf8");
  await writeFile(wManualFile, "", "utf8");

  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    // 1. Cross-PID UNCLEAN crash reentry -> standby enabled=false, running tasks ABORTED, warning notified.
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "s1") }));
    const crashBranch: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: { enabled: true, epoch: 2, lastHostPid: process.pid + 50_000, cleanShutdown: false, updatedAt: Date.now() },
          workers: {
            "w-online": {
              name: "w-online",
              cwd: dir,
              cliPath: "cli.js",
              profileDir: dir,
              tools: ["read"],
              backend: "pi-rpc",
              profile: "orchestrator",
              sessionFile: wOnlineFile,
              status: "running_tool",
              lifecycle: "active",
              children: [],
              boundAt: 1,
              lastSeen: 1,
              stateUpdatedAt: 1,
            },
          },
          tasks: {
            "T-CRASH": {
              taskId: "T-CRASH",
              worker: "w-online",
              spec: { taskId: "T-CRASH", worker: "w-online", goal: "run", acceptance: ["ok"] },
              status: "RUNNING",
              stateUpdatedAt: 1,
              dispatchedAt: 1,
            },
          },
        },
      },
    ];
    const hCrash = makeExtensionHarness(crashBranch, mainFile, dir);
    delegationPolicyExtension(hCrash.pi);
    for (const fn of hCrash.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, hCrash.ctx);

    const afterCrash = crashBranch.at(-1)?.data;
    assert.equal(afterCrash.mode.enabled, false, "crash cold reentry must enter safe standby enabled=false");
    assert.equal(afterCrash.workers["w-online"].status, "offline");
    assert.equal(afterCrash.workers["w-online"].suspendReason, "lifecycle");
    assert.equal(afterCrash.tasks["T-CRASH"].status, "ABORTED");
    assert.equal(afterCrash.tasks["T-CRASH"].lastError, "unclean_host_exit");
    assert.equal(typeof afterCrash.tasks["T-CRASH"].settledAt, "number");
    assert.ok(hCrash.notifications.some((n) => n.msg.includes(getMessages().worker.crashDetected)));

    // 1b. Legacy snapshot with lastHostPid === undefined AND active workers/tasks enters cold standby safely.
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "s1b") }));
    const legacyFile = join(dir, "legacy.jsonl");
    await writeFile(legacyFile, "", "utf8");
    const legacyBranch: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: { enabled: true, epoch: 2, updatedAt: Date.now() },
          workers: { ...crashBranch[0]!.data.workers },
          tasks: { ...crashBranch[0]!.data.tasks },
        },
      },
    ];
    const hLegacy = makeExtensionHarness(legacyBranch, legacyFile, dir);
    delegationPolicyExtension(hLegacy.pi);
    for (const fn of hLegacy.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, hLegacy.ctx);
    const afterLegacy = legacyBranch.at(-1)?.data;
    assert.equal(afterLegacy.mode.enabled, false, "legacy snapshot with online worker must enter cold standby");
    assert.equal(afterLegacy.workers["w-online"].status, "offline");
    assert.equal(afterLegacy.tasks["T-CRASH"].status, "ABORTED");
    assert.equal(typeof afterLegacy.tasks["T-CRASH"].settledAt, "number");

    // 2. Cross-PID CLEAN shutdown reentry -> standby enabled=false, no crash warning.
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "s2") }));
    const cleanBranch: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: { enabled: true, epoch: 3, lastHostPid: process.pid + 50_001, cleanShutdown: true, updatedAt: Date.now() },
          workers: {},
          tasks: {},
        },
      },
    ];
    const hClean = makeExtensionHarness(cleanBranch, join(dir, "clean.jsonl"), dir);
    await writeFile(join(dir, "clean.jsonl"), "", "utf8");
    delegationPolicyExtension(hClean.pi);
    for (const fn of hClean.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, hClean.ctx);
    assert.equal(cleanBranch.at(-1)?.data.mode.enabled, false);
    assert.equal(hClean.notifications.some((n) => n.msg.includes(getMessages().worker.crashDetected)), false);

    // 3. Same-PID /reload -> unified safe standby (enabled=false, lifecycle-suspended
    //    preserved, zero crash / zero auto-rebind; manual /delegation on resumes).
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "s3") }));
    const reloadFile = join(dir, "reload.jsonl");
    await writeFile(reloadFile, "", "utf8");
    const reloadBranch: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: {
            enabled: true,
            epoch: 4,
            lastHostPid: process.pid,
            cleanShutdown: true,
            onlineBeforeReload: [],
            updatedAt: Date.now(),
          },
          workers: {
            "w-manual": {
              name: "w-manual",
              cwd: dir,
              cliPath: "cli.js",
              profileDir: dir,
              tools: ["read"],
              backend: "pi-rpc",
              profile: "orchestrator",
              sessionFile: wManualFile,
              status: "offline",
              lifecycle: "suspended",
              offlineReason: "suspended",
              suspendReason: "manual",
              children: [],
              boundAt: 1,
              lastSeen: 1,
              stateUpdatedAt: 1,
            },
          },
          tasks: {},
        },
      },
    ];
    const hReload = makeExtensionHarness(reloadBranch, reloadFile, dir);
    delegationPolicyExtension(hReload.pi);
    for (const fn of hReload.handlers.get("session_start") ?? []) await fn({ reason: "reload" }, hReload.ctx);
    assert.equal(reloadBranch.at(-1)?.data.mode.enabled, false);
    assert.equal(reloadBranch.at(-1)?.data.workers["w-manual"].status, "offline");
    assert.equal(reloadBranch.at(-1)?.data.workers["w-manual"].suspendReason, "manual");

    // 4. session_start(reason="fork") -> resetForFork isolates inherited workers & in-flight tasks.
    const forkFile = join(dir, "fork.jsonl");
    await writeFile(forkFile, "", "utf8");
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "s4") }));
    const forkBranch: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: { enabled: true, epoch: 5, lastHostPid: process.pid, updatedAt: Date.now() },
          workers: { ...crashBranch[0]!.data.workers },
          tasks: { ...crashBranch[0]!.data.tasks },
        },
      },
    ];
    const hFork = makeExtensionHarness(forkBranch, forkFile, dir);
    delegationPolicyExtension(hFork.pi);
    for (const fn of hFork.handlers.get("session_start") ?? []) await fn({ reason: "fork" }, hFork.ctx);
    const afterFork = forkBranch.at(-1)?.data;
    assert.deepEqual(afterFork.workers, {});
    assert.deepEqual(afterFork.tasks, {});
    assert.equal(afterFork.mode.enabled, false);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    await rm(dir, { recursive: true, force: true });
  }
});
