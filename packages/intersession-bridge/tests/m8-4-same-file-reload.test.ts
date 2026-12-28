import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  isSameSessionFilePath,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { deriveLiveTelemetryPath, DelegationStateStore } from "../src/state.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
} from "./helpers.ts";

const STATE_ENTRY_TYPE = "delegation-state";

type CommandMap = Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;

/** Open a real trailing-edge coalesced structural write (no immediate append). */
async function openPendingStructuralWrite(commands: CommandMap, ctx: ExtensionContext): Promise<void> {
  await commands.get("delegation")!.handler("off", ctx);
  await commands.get("delegation")!.handler("on resume", ctx);
}

function makeFakePi(): {
  pi: ExtensionAPI;
  appended: Array<{ customType: string; data: unknown }>;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  tools: Map<string, { execute: (...args: any[]) => Promise<any> }>;
} {
  const appended: Array<{ customType: string; data: unknown }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(spec: { name: string; execute: (...args: any[]) => Promise<any> }) {
      tools.set(spec.name, spec);
    },
    registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, opts);
    },
    registerShortcut() {},
    appendEntry(customType: string, data?: unknown) {
      appended.push({ customType, data });
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  return { pi, appended, handlers, commands, tools };
}

/** Capture the store instance built inside the extension so tests can inspect the latch. */
function spyReloadStore(): { store?: DelegationStateStore; restore(): void } {
  const original = DelegationStateStore.prototype.suppressStructuralWritesForReload;
  const box: { store?: DelegationStateStore; restore(): void } = {
    restore: () => {
      DelegationStateStore.prototype.suppressStructuralWritesForReload = original;
    },
  };
  DelegationStateStore.prototype.suppressStructuralWritesForReload = function (
    this: DelegationStateStore,
    file?: string,
  ) {
    box.store = this;
    return original.call(this, file);
  };
  return box;
}

function seedWorkerBranch(sm: SessionManager, dir: string): void {
  const now = Date.now();
  sm.appendCustomEntry(STATE_ENTRY_TYPE, {
    mode: {
      enabled: true,
      epoch: 7,
      toolsBeforeDelegation: ["read", "bash"],
      updatedAt: now,
      deleted: false,
    },
    workers: {
      w1: {
        name: "w1",
        cwd: dir,
        cliPath: "cli.js",
        profileDir: dir,
        tools: ["read", "bash"],
        backend: "pi-rpc",
        profile: "orchestrator",
        status: "idle",
        lifecycle: "active",
        parent: "proxy",
        children: [],
        depth: 1,
        boundAt: now,
        lastSeen: now,
        stateUpdatedAt: now,
      },
    },
    tasks: {},
  });
}

test("isSameSessionFilePath: empty, relative, slashes, case, symlink and different files", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m84-path-"));
  try {
    const file = join(dir, "Session.JSONL");
    writeFileSync(file, "");
    const link = join(dir, "linked.jsonl");
    try {
      symlinkSync(file, link);
    } catch {
      // Symlink creation may be restricted; the fallback path still covers resolve().
    }

    assert.equal(isSameSessionFilePath(undefined, file), false);
    assert.equal(isSameSessionFilePath(file, undefined), false);
    assert.equal(isSameSessionFilePath("", file), false);
    assert.equal(isSameSessionFilePath(file, "  "), false);
    assert.equal(isSameSessionFilePath(file, file), true);
    assert.equal(isSameSessionFilePath(`  ${file}  `, file), true);
    assert.equal(isSameSessionFilePath(relative(process.cwd(), file), file), true);
    assert.equal(isSameSessionFilePath(file.replace(/\\/g, "/"), file), true);
    assert.equal(isSameSessionFilePath(file, join(dir, "other.jsonl")), false);

    if (existsSync(link)) {
      assert.equal(isSameSessionFilePath(link, file), true, "symlink resolves to same file");
    }

    // Injected platform exercises the Windows case-insensitive comparison on every host.
    assert.equal(
      isSameSessionFilePath("D:\\Sessions\\Main.jsonl", "d:/sessions/MAIN.jsonl", "win32"),
      true,
    );
    assert.equal(
      isSameSessionFilePath("D:\\Sessions\\Main.jsonl", "D:\\Sessions\\Other.jsonl", "win32"),
      false,
    );
    assert.equal(
      isSameSessionFilePath("D:\\Sessions\\Main.jsonl", undefined, "win32"),
      false,
    );

    // Injected POSIX platform on a Windows host must NOT use win32 resolution
    // (which would treat `\` as a separator and fold case via NTFS realpath).
    assert.equal(
      isSameSessionFilePath("PACKAGE.JSON", "package.json", "linux"),
      false,
      "POSIX emulation must stay case-sensitive",
    );
    assert.equal(
      isSameSessionFilePath("/a/b\\c.jsonl", "/a/b/c.jsonl", "linux"),
      false,
      "POSIX emulation must treat backslash as a literal, not a separator",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("structural suppression: running worker suspends with 0 appendEntry, sidecar flushes, fingerprint stays dirty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-store-"));
  try {
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
    } as unknown as ExtensionAPI;
    const sessionFile = join(dir, "main.jsonl");
    const livePath = deriveLiveTelemetryPath(sessionFile)!;
    const store = new DelegationStateStore(pi, {
      sessionId: "main-session",
      sessionFile,
      structuralCoalesceMs: 200,
      liveThrottleMs: 60_000,
    });
    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, {
      createAdapter: () => createPiRpcAdapter(mock.client),
    });

    await manager.bind({ name: "w1", cwd: dir, tools: ["read"] });
    assert.equal(store.getWorker("w1")?.status !== undefined, true);
    assert.equal(store.getStructuralWriteSuppressionDepth(), 0);

    // Open a trailing-edge 200ms structural write window.
    store.setMode({ enabled: true, epoch: store.getMode().epoch + 1 });
    const before = appended.length;

    store.cancelPendingStructuralWrite();
    await store.withStructuralWritesSuppressed(async () => {
      await manager.stopAll({ suspendForResume: true, reason: "suspended" });
      store.flushLiveSync();
    });

    assert.equal(appended.length, before, "same-file reload must never append delegation-state");
    assert.equal(store.getWorker("w1")?.status, "offline");
    assert.equal(store.getWorker("w1")?.lifecycle, "suspended");
    assert.equal(existsSync(livePath), true, "live sidecar must be flushed");
    const live = JSON.parse(readFileSync(livePath, "utf8"));
    assert.equal(live.workers.w1.status, "offline");

    // The cancelled trailing timer must not fire later.
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(appended.length, before, "cancelled timer must not append after 200ms");

    // Fingerprint was not advanced: a later structural change still persists normally.
    assert.equal(store.getStructuralWriteSuppressionDepth(), 0);
    store.setMode({ enabled: true, epoch: store.getMode().epoch + 1 });
    assert.equal(appended.length, before + 1, "old session resumes normal structural writes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("same-file session_before_switch + session_shutdown: 0 appendEntry, worker suspended, sidecar flushed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-switch-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    const livePath = deriveLiveTelemetryPath(mainFile)!;
    seedWorkerBranch(sm, dir);

    const { pi, appended, handlers, commands } = makeFakePi();
    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    assert.ok(appended.length > 0, "session_start establishes a structural baseline");

    // Open a trailing-edge 200ms structural write window immediately before the in-place reload.
    await openPendingStructuralWrite(commands, ctx);
    const before = appended.length;

    for (const h of handlers.get("session_before_switch") ?? []) {
      await h({ type: "session_before_switch", reason: "resume", targetSessionFile: mainFile }, ctx);
    }
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({ type: "session_shutdown", reason: "resume", targetSessionFile: mainFile }, ctx);
    }

    assert.equal(appended.length, before, "same-file reload must append nothing to the JSONL");
    assert.equal(existsSync(livePath), true, "live sidecar must be refreshed");
    const live = JSON.parse(readFileSync(livePath, "utf8"));
    assert.equal(live.workers.w1.status, "offline", "worker was suspended into the sidecar");

    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(appended.length, before, "no delayed structural append after teardown");
  } finally {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancelled same-file switch keeps the old session able to persist structural writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-cancel-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    seedWorkerBranch(sm, dir);
    const { pi, appended, handlers, commands } = makeFakePi();
    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    await openPendingStructuralWrite(commands, ctx);
    const before = appended.length;

    // Simulate a same-file switch that another extension cancels: no session_shutdown.
    for (const h of handlers.get("session_before_switch") ?? []) {
      await h({ type: "session_before_switch", reason: "resume", targetSessionFile: mainFile }, ctx);
    }
    assert.equal(appended.length, before);

    await commands.get("delegation")!.handler("renew", ctx);
    assert.ok(appended.length > before, "old session still writes delegation-state after cancellation");
  } finally {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("different-file resume and new switch keep full flushSync persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-other-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    const otherFile = join(dir, "other.jsonl");
    seedWorkerBranch(sm, dir);
    const { pi, appended, handlers, commands } = makeFakePi();
    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);

    for (const event of [
      { type: "session_before_switch", reason: "resume", targetSessionFile: otherFile },
      { type: "session_before_switch", reason: "new", targetSessionFile: undefined },
    ]) {
      await openPendingStructuralWrite(commands, ctx);
      const before = appended.length;
      for (const h of handlers.get("session_before_switch") ?? []) await h(event, ctx);
      assert.equal(
        appended.length,
        before + 1,
        `${event.reason} to a different target must flush delegation-state`,
      );
      assert.equal(appended.at(-1)?.customType, STATE_ENTRY_TYPE);
    }

    // New session starts with structural writes fully enabled.
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    await openPendingStructuralWrite(commands, ctx);
    const before = appended.length;
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({ type: "session_shutdown", reason: "quit", targetSessionFile: mainFile }, ctx);
    }
    assert.equal(appended.length, before + 1, "quit teardown still flushes normally");
  } finally {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("two-hook gap: in-flight delivery is drained and offline-guarded with 0 appendEntry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-gap-"));
  try {
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
    } as unknown as ExtensionAPI;
    const store = new DelegationStateStore(pi, {
      sessionId: "main-session",
      sessionFile: join(dir, "main.jsonl"),
      structuralCoalesceMs: 200,
      liveThrottleMs: 60_000,
    });
    store.setMode({ enabled: true, epoch: 1 });

    let releaseSettled!: () => void;
    const settledGate = new Promise<void>((resolve) => {
      releaseSettled = resolve;
    });
    let markEntered!: () => void;
    const settledEntered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });

    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, {
      onTurnSettled: async () => {
        markEntered();
        await settledGate;
      },
    });
    await manager.bind({ name: "w1", cwd: dir, tools: ["read"] });
    await manager.dispatch({
      taskId: "T-GAP",
      worker: "w1",
      goal: "drain me",
      acceptance: ["settled"],
      replyTo: "proxy",
    });

    // Suspended in-flight delivery chain: onTurnSettled is entered but unresolved.
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        timestamp: 1_000,
        stopReason: "stop",
      },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await settledEntered;

    const before = appended.length;
    // Simulate the same-file session_before_switch critical section.
    store.cancelPendingStructuralWrite();
    manager.blockIpcWritesForReload();
    await assert.rejects(
      () => manager.dispatchIpc("proxy", "bind", { name: "w2", cwd: dir }),
      /temporarily blocked/,
      "IPC writes are fast-rejected during the reload barrier",
    );
    const switchWork = store.withStructuralWritesSuppressed(async () => {
      // stopAll() must drain the suspended delivery while suppression is active.
      await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    });
    // The chained callback resumes mid-drain; offline guards must skip its writes.
    releaseSettled();
    await switchWork;
    manager.setIpcWriteBlocked(false);

    assert.equal(appended.length, before, "no pi.appendEntry across the two-hook gap");
    assert.equal(store.getWorker("w1")?.status, "offline");
    assert.equal(
      store.getWorker("w1")?.lastProcessedOutputAt,
      undefined,
      "post-await store write was suppressed by the offline guard",
    );
    // The barrier auto-clears, so a cancelled switch does not lock IPC forever.
    await manager.dispatchIpc("proxy", "status", {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("suppression depth unwinds on throw; flushSync during suppression appends nothing; cancelled pending write is later flushed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-dirty-"));
  try {
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
    } as unknown as ExtensionAPI;
    const store = new DelegationStateStore(pi, {
      sessionId: "main-session",
      sessionFile: join(dir, "main.jsonl"),
      structuralCoalesceMs: 200,
      liveThrottleMs: 60_000,
    });
    store.setMode({ enabled: true, epoch: 1 });

    // A throwing scope must restore the depth counter.
    await assert.rejects(
      () =>
        store.withStructuralWritesSuppressed(async () => {
          assert.equal(store.getStructuralWriteSuppressionDepth(), 1);
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(store.getStructuralWriteSuppressionDepth(), 0, "depth restored after throw");

    // Open a trailing-edge pending write while the (now disabled) mode changes.
    store.setMode({ enabled: false, epoch: 2 });
    const before = appended.length;
    store.cancelPendingStructuralWrite();

    // flushSync inside a suppression scope must not append, and must not lose dirty state.
    await store.withStructuralWritesSuppressed(() => {
      store.flushSync();
    });
    assert.equal(appended.length, before, "flushSync during suppression appends nothing");

    // A cancelled switch followed by a plain flushSync (quit/fork/tree) persists state.
    store.flushSync();
    assert.equal(appended.length, before + 1, "dirty state is persisted after cancellation");
    assert.equal((appended.at(-1)?.data as { mode: { enabled: boolean } }).mode.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("async gap: path-keyed latch blocks every structural write path while the sidecar still flushes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-latch-"));
  try {
    const appended: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
    } as unknown as ExtensionAPI;
    const sessionFile = join(dir, "main.jsonl");
    const livePath = deriveLiveTelemetryPath(sessionFile)!;
    const store = new DelegationStateStore(pi, {
      sessionId: "main-session",
      sessionFile,
      structuralCoalesceMs: 200,
      liveThrottleMs: 60_000,
    });
    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, {
      createAdapter: () => createPiRpcAdapter(mock.client),
    });

    await manager.bind({ name: "w1", cwd: dir, tools: ["read"] });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    store.setMode({ enabled: true, epoch: 1 });
    store.flushSync();
    // Open a genuine pending trailing-edge window: the first change arms the
    // cooldown timer, the second only marks dirty without appending.
    store.setMode({ enabled: true, epoch: 2 });
    store.setMode({ enabled: true, epoch: 3 });
    const baseline = appended.length;
    assert.ok(baseline >= 2, "baseline persisted with a live cooldown timer");

    // before_switch(same-file): arm the persistent, path-keyed latch.
    store.suppressStructuralWritesForReload(sessionFile);
    manager.blockIpcWritesForReload();
    assert.equal(store.isStructuralWritesSuppressedForReload(sessionFile), true);
    assert.equal(
      store.isStructuralWritesSuppressedForReload(join(dir, "other.jsonl")),
      false,
      "latch is keyed to the reloaded path only",
    );

    // (1) delayed worker-state patch; (2) deferred flushSync hook in the gap.
    store.updateWorker("w1", { status: "offline", lifecycle: "suspended" });
    store.flushSync();
    // (3) the disarmed trailing-edge timer must not fire past the coalesce window.
    t.mock.timers.tick(300);
    // (4) a delayed child IPC write request is fast-rejected.
    await assert.rejects(
      () => manager.dispatchIpc("proxy", "bind", { name: "w2", cwd: dir }),
      /temporarily blocked/,
    );

    // session_shutdown(same-file): hold the barrier; the 2000ms timer alone
    // must not release it mid-gap.
    manager.holdIpcWriteBlockForReload();
    t.mock.timers.tick(2500);
    await assert.rejects(
      () => manager.dispatchIpc("proxy", "bind", { name: "w3", cwd: dir }),
      /temporarily blocked/,
      "IPC barrier stays held past the bounded timer once the reload is confirmed",
    );
    // (5) a late state write + flush after teardown is still latched.
    store.setMode({ enabled: false, epoch: 4 });
    store.flushSync();

    assert.equal(appended.length, baseline, "no delegation-state append anywhere in the gap");

    // Sidecar flush is intentionally allowed during the gap.
    store.flushLiveSync();
    assert.equal(existsSync(livePath), true, "live sidecar still flushes in the gap");
    const live = JSON.parse(readFileSync(livePath, "utf8"));
    assert.equal(
      live.workers.w1.status,
      "offline",
      "offline worker state reaches the sidecar during the gap",
    );

    // session_start(new runtime): explicit release restores structural writes.
    store.resetStructuralWritesSuppression();
    manager.setIpcWriteBlocked(false);
    assert.equal(store.isStructuralWritesSuppressedForReload(sessionFile), false);
    store.flushSync();
    assert.equal(appended.length, baseline + 1, "structural writes resume after session_start");
    assert.equal((appended.at(-1)?.data as { mode: { enabled: boolean } }).mode.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hooks: same-file latch survives shutdown until session_start, then writes resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-hookgap-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    const livePath = deriveLiveTelemetryPath(mainFile)!;
    seedWorkerBranch(sm, dir);
    const { pi, appended, handlers, commands } = makeFakePi();
    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    await openPendingStructuralWrite(commands, ctx);
    const before = appended.length;

    for (const h of handlers.get("session_before_switch") ?? []) {
      await h({ type: "session_before_switch", reason: "resume", targetSessionFile: mainFile }, ctx);
    }
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({ type: "session_shutdown", reason: "resume", targetSessionFile: mainFile }, ctx);
    }

    assert.equal(appended.length, before, "no append between before_switch and shutdown");
    assert.equal(existsSync(livePath), true, "sidecar refreshed across the gap");
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(appended.length, before, "no delayed append after teardown");

    // New runtime is live: session_start clears the latch, normal writes resume.
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    await commands.get("delegation")!.handler("renew", ctx);
    assert.ok(appended.length > before, "structural writes resume after session_start");
    assert.equal(appended.at(-1)?.customType, STATE_ENTRY_TYPE);
  } finally {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("reload and fork lifecycle hooks keep normal flushSync persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-reload-fork-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    seedWorkerBranch(sm, dir);
    const { pi, appended, handlers, commands } = makeFakePi();
    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const ctx = {
      sessionManager: sm,
      cwd: dir,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);

    // session_before_fork must flush normally.
    await openPendingStructuralWrite(commands, ctx);
    let before = appended.length;
    for (const h of handlers.get("session_before_fork") ?? []) await h({}, ctx);
    assert.equal(appended.length, before + 1, "fork flushes delegation-state");

    // reload shutdown is a genuine teardown (reason != resume) and must flush.
    await openPendingStructuralWrite(commands, ctx);
    before = appended.length;
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({ type: "session_shutdown", reason: "reload", targetSessionFile: mainFile }, ctx);
    }
    assert.equal(appended.length, before + 1, "reload flushes delegation-state");
    assert.equal(appended.at(-1)?.customType, STATE_ENTRY_TYPE);
  } finally {
    resetBridgeSpiRegistry();
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancelled same-file switch: live-session signals release the latch and restore persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-cancel-paths-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");

  type Fired = {
    handlers: Map<string, Array<(...args: any[]) => any>>;
    commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
    tools: Map<string, { execute: (...args: any[]) => Promise<any> }>;
    ctx: ExtensionContext;
    mainFile: string;
  };
  const cases: Array<{ name: string; fire: (f: Fired) => Promise<void> }> = [
    {
      name: "quit shutdown",
      fire: async ({ handlers, ctx, mainFile }) => {
        for (const h of handlers.get("session_shutdown") ?? []) {
          await h({ type: "session_shutdown", reason: "quit", targetSessionFile: mainFile }, ctx);
        }
      },
    },
    {
      name: "reload shutdown",
      fire: async ({ handlers, ctx, mainFile }) => {
        for (const h of handlers.get("session_shutdown") ?? []) {
          await h({ type: "session_shutdown", reason: "reload", targetSessionFile: mainFile }, ctx);
        }
      },
    },
    {
      name: "fork",
      fire: async ({ handlers, ctx }) => {
        for (const h of handlers.get("session_before_fork") ?? []) await h({}, ctx);
      },
    },
    {
      name: "tree",
      fire: async ({ handlers, ctx }) => {
        for (const h of handlers.get("session_before_tree") ?? []) await h({}, ctx);
      },
    },
    {
      name: "session_tree",
      fire: async ({ handlers, ctx }) => {
        for (const h of handlers.get("session_tree") ?? []) await h({}, ctx);
      },
    },
    {
      name: "user message",
      fire: async ({ handlers }) => {
        for (const h of handlers.get("before_agent_start") ?? []) {
          await h({ messageType: "user" });
        }
      },
    },
    {
      name: "slash status",
      fire: async ({ commands, ctx }) => {
        await commands.get("delegation")!.handler("status", ctx);
      },
    },
    {
      name: "delegation_control tool",
      fire: async ({ tools, ctx }) => {
        await tools.get("delegation_control")!.execute("t1", { action: "status" }, undefined, undefined, ctx);
      },
    },
    {
      name: "worker_bind tool",
      fire: async ({ tools, ctx }) => {
        // Aborted signal still runs the live-session callback at the top of the
        // handler, but avoids spawning a real child that would lock the temp dir.
        const aborted = new AbortController();
        aborted.abort();
        await tools.get("worker_bind")!.execute(
          "t2",
          { name: "w2", cwd: dir },
          aborted.signal,
          undefined,
          ctx,
        );
      },
    },
  ];

  try {
    for (const c of cases) {
      const spy = spyReloadStore();
      resetBridgeSpiRegistry();
      try {
        const sm = SessionManager.create(dir, dir);
        const mainFile = sm.getSessionFile()!;
        seedWorkerBranch(sm, dir);
        const { pi, appended, handlers, commands, tools } = makeFakePi();
        delegationPolicyExtension(pi);
        getBridgeSpiRegistry().registerPolicy(
          createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
        );
        const ctx = {
          sessionManager: sm,
          cwd: dir,
          mode: "rpc",
          hasUI: false,
          isIdle: () => true,
          ui: {
            notify() {},
            setStatus() {},
            setWidget() {},
            addAutocompleteProvider() {},
            confirm: async () => true,
          },
        } as unknown as ExtensionContext;

        for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
        await openPendingStructuralWrite(commands, ctx);
        const before = appended.length;

        // Another extension cancels the same-file switch: only before_switch fires.
        for (const h of handlers.get("session_before_switch") ?? []) {
          await h({ type: "session_before_switch", reason: "resume", targetSessionFile: mainFile }, ctx);
        }
        assert.equal(appended.length, before, `${c.name}: latch blocks writes`);
        assert.ok(spy.store, `${c.name}: store captured`);
        assert.equal(spy.store!.isStructuralWritesSuppressedForReload(mainFile), true);

        await c.fire({ handlers, commands, tools, ctx, mainFile });

        assert.equal(
          spy.store!.isStructuralWritesSuppressedForReload(mainFile),
          false,
          `${c.name}: releases the cancelled-switch latch`,
        );
        // Some signals (tree/user turn) only release the latch; prove a fresh
        // structural change now reaches the JSONL instead of being silently eaten.
        spy.store!.setMode({ enabled: false, epoch: 12_345 });
        spy.store!.flushSync();
        assert.ok(appended.length > before, `${c.name}: structural writes resume`);
        assert.equal(appended.at(-1)?.customType, STATE_ENTRY_TYPE);
      } finally {
        // Clear this case's live/cooldown timers before the shared temp dir is removed.
        spy.store?.disposeSilently();
        spy.restore();
        resetBridgeSpiRegistry();
      }
    }
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("shutdown-only same-file reload keeps the latch through the gap until session_start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m84-shutdown-only-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  const originalHold = WorkerManager.prototype.holdIpcWriteBlockForReload;
  let capturedManager: WorkerManager | undefined;
  WorkerManager.prototype.holdIpcWriteBlockForReload = function (this: WorkerManager) {
    capturedManager = this;
    return originalHold.call(this);
  };
  try {
    const sm = SessionManager.create(dir, dir);
    const mainFile = sm.getSessionFile()!;
    seedWorkerBranch(sm, dir);
    const spy = spyReloadStore();
    resetBridgeSpiRegistry();
    try {
      const { pi, appended, handlers, commands } = makeFakePi();
      delegationPolicyExtension(pi);
      getBridgeSpiRegistry().registerPolicy(
        createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
      );
      const ctx = {
        sessionManager: sm,
        cwd: dir,
        mode: "rpc",
        hasUI: false,
        isIdle: () => true,
        ui: {
          notify() {},
          setStatus() {},
          setWidget() {},
          addAutocompleteProvider() {},
          confirm: async () => true,
        },
      } as unknown as ExtensionContext;

      for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
      await openPendingStructuralWrite(commands, ctx);
      const before = appended.length;

      // No same-file before_switch: shutdown alone must still arm the latch.
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h({ type: "session_shutdown", reason: "resume", targetSessionFile: mainFile }, ctx);
      }
      assert.ok(spy.store, "shutdown-only armed the persistent latch");
      assert.equal(spy.store!.isStructuralWritesSuppressedForReload(mainFile), true);

      // Late structural writes plus an IPC write inside the gap are all blocked.
      spy.store!.setMode({ enabled: false, epoch: 99 });
      spy.store!.flushSync();
      await assert.rejects(
        () => capturedManager!.dispatchIpc("proxy", "bind", { name: "w9", cwd: dir }),
        /temporarily blocked/,
      );
      assert.equal(appended.length, before, "no append between shutdown and session_start");

      for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
      assert.equal(spy.store!.isStructuralWritesSuppressedForReload(mainFile), false);
      spy.store!.flushSync();
      assert.ok(appended.length > before, "structural writes resume after session_start");
      assert.equal(appended.at(-1)?.customType, STATE_ENTRY_TYPE);
    } finally {
      spy.restore();
      resetBridgeSpiRegistry();
    }
  } finally {
    WorkerManager.prototype.holdIpcWriteBlockForReload = originalHold;
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(dir, { recursive: true, force: true });
  }
});
