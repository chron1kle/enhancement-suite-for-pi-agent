import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ContextEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  type BridgeHost,
} from "../src/index.ts";
import { DelegationIpcServer } from "../src/ipc-server.ts";
import { canControl } from "../src/topology.ts";
import type { IpcAction, WorkerBinding } from "../src/types.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

const LIMITS = { maxTotalWorkers: 12 };

function worker(name: string, profile: string): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile,
    status: "idle",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
  };
}

test("canControl rejects ui_notice from a disabled profile even with allowUiNotice grant", () => {
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.notifier = {
    id: "notifier",
    tools: ["read"],
    enabled: false,
    allowUiNotice: true,
  };
  const workers = [worker("n", "notifier")];

  const decision = canControl("n", "", "ui_notice", workers, LIMITS, { topology });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason ?? "", /disabled/);

  // Root remains allowed independent of any profile state.
  assert.equal(canControl("proxy", "", "ui_notice", workers, LIMITS, { topology }).allowed, true);
});

test("canControl allows ui_notice for root and gates non-root on allowUiNotice only", () => {
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.notifier = {
    id: "notifier",
    tools: ["read"],
    canSpawnChildren: false,
    allowedIpcActions: [],
    allowUiNotice: true,
  };
  const workers = [worker("n", "notifier"), worker("w", "worker")];

  // Root always allowed, independent of allowedIpcActions.
  assert.equal(canControl("proxy", "", "ui_notice", workers, LIMITS, { topology }).allowed, true);

  // Non-root with explicit profile grant is allowed even with empty allowedIpcActions.
  const granted = canControl("n", "", "ui_notice", workers, LIMITS, { topology });
  assert.equal(granted.allowed, true);

  // Non-root without grant is forbidden.
  const denied = canControl("w", "", "ui_notice", workers, LIMITS, { topology });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason ?? "", /allowUiNotice/);

  // Unknown caller is forbidden.
  assert.equal(canControl("ghost", "", "ui_notice", workers, LIMITS, { topology }).allowed, false);
});

test("ui_notice dispatch validates payload and forwards to the host sink", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const notices: Array<Record<string, unknown>> = [];
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.notifier = { id: "notifier", tools: ["read"], allowUiNotice: true };
  const manager = createManager(store, createMockRpcClient().client, {
    topology,
    onUiNotice: (notice) => {
      notices.push({ ...notice });
      return { delivered: true };
    },
  });
  await manager.bind({ name: "n", cwd: "D:/tmp", profile: "notifier", tools: ["read"] });

  const result = (await manager.dispatchIpc("n", "ui_notice", {
    title: "Heading",
    message: "Body",
    level: "warning",
    dedupeKey: "k1",
    details: { a: 1 },
  })) as { delivered: boolean };
  assert.equal(result.delivered, true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.title, "Heading");
  assert.equal(notices[0]!.level, "warning");
  assert.deepEqual(notices[0]!.details, { a: 1 });

  await assert.rejects(
    () => manager.dispatchIpc("n", "ui_notice", { title: "x" }),
    /message string/,
  );
  await assert.rejects(
    () => manager.dispatchIpc("w", "ui_notice", { title: "x", message: "y" }),
    /cannot emit UI notices|Unknown worker/,
  );
});

test("POST /ipc/ui-notice, /ui-notice, /ui_notice enforce bearer auth and profile grant", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.notifier = { id: "notifier", tools: ["read"], allowUiNotice: true };
  const manager = createManager(store, createMockRpcClient().client, {
    topology,
    onUiNotice: () => ({ delivered: true }),
  });
  await manager.bind({ name: "n", cwd: "D:/tmp", profile: "notifier", tools: ["read"] });
  await manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"] });

  const server = new DelegationIpcServer(
    (token) => manager.resolveIpcCaller(token),
    (caller, action, args) => manager.dispatchIpc(caller, action, args),
  );
  const url = await server.start();
  const body = { title: "Heading", message: "Body" };
  const post = (route: string, token: string) =>
    fetch(`${url}/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  try {
    for (const route of ["ipc/ui-notice", "ui-notice", "ui_notice"]) {
      const unauthorized = await post(route, "bad-token");
      assert.equal(unauthorized.status, 401);
      const ok = await post(route, manager.issueIpcToken("n"));
      assert.equal(ok.status, 200, `${route} must be authorized for granted profile`);
      const forbidden = await post(route, manager.issueIpcToken("w"));
      assert.equal(forbidden.status, 403, `${route} must be forbidden without allowUiNotice`);
    }
  } finally {
    await server.stop();
  }
});

interface Harness {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  sent: Array<{ message: any; options: any }>;
  notifications: Array<{ msg: string; level?: string }>;
  contextHandler: ((event: ContextEvent) => any) | undefined;
  events: Array<{ event: string; handler: (...args: any[]) => any }>;
}

function makeHarness(): Harness {
  const sm = SessionManager.inMemory();
  const sent: Array<{ message: any; options: any }> = [];
  const notifications: Array<{ msg: string; level?: string }> = [];
  const events: Array<{ event: string; handler: (...args: any[]) => any }> = [];
  let contextHandler: ((event: ContextEvent) => any) | undefined;
  const pi = {
    registerCommand() {},
    registerShortcut() {},
    registerTool() {},
    on(event: string, handler: (...args: any[]) => any) {
      events.push({ event, handler });
      if (event === "context") contextHandler = handler;
      return () => {};
    },
    appendEntry() {},
    getActiveTools: () => ["read"],
    setActiveTools() {},
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: sm,
    cwd: process.cwd(),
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
  return { pi, ctx, sent, notifications, get contextHandler() { return contextHandler; }, events };
}

async function withHostRole<T>(fn: () => T | Promise<T>): Promise<T> {
  const saved = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = saved;
  }
}

test("host.emitUiNotice deduplicates, notifies UI, and sends a non-triggering display message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p2-ui-host-"));
  try {
    await withHostRole(async () => {
      resetBridgeSpiRegistry();
      const harness = makeHarness();
      delegationPolicyExtension(harness.pi);
      getBridgeSpiRegistry().registerPolicy(
        createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
      );
      // Bind latestUiCtx via session_start so the ui.notify path is exercised.
      const startHandler = harness.events.find((e) => e.event === "session_start")!.handler;
      await startHandler({ reason: "start" }, harness.ctx);
      const host = getBridgeSpiRegistry().getActiveHost() as BridgeHost | undefined;
    assert.ok(host?.emitUiNotice, "host must expose emitUiNotice");

    const first = host!.emitUiNotice!({
      title: "T",
      message: "M",
      level: "warning",
      dedupeKey: "same-key",
      details: { k: 1 },
    });
    assert.equal(first.delivered, true);
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.sent[0]!.message.customType, "delegation-ui-notice");
    assert.equal(harness.sent[0]!.message.display, true);
    assert.equal(harness.sent[0]!.options.triggerTurn, false);
    assert.equal(harness.notifications.length, 1);

    const second = host!.emitUiNotice!({
      title: "T",
      message: "M",
      dedupeKey: "same-key",
    });
    assert.equal(second.delivered, false);
    assert.equal(second.deduplicated, true);
    assert.equal(harness.sent.length, 1, "dedupeKey must suppress duplicate delivery");

    // Distinct key is delivered.
    host!.emitUiNotice!({ title: "T2", message: "M2", dedupeKey: "other-key" });
    assert.equal(harness.sent.length, 2);
    });
  } finally {
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("context hook always strips delegation-ui-notice even when mode is off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p2-ui-ctx-"));
  try {
    await withHostRole(async () => {
    resetBridgeSpiRegistry();
    const harness = makeHarness();
    delegationPolicyExtension(harness.pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    assert.ok(harness.contextHandler, "context hook must be mounted after policy registration");

    const event = {
      type: "context",
      messages: [
        { role: "user", content: "keep", timestamp: 1 },
        { role: "custom", customType: "delegation-ui-notice", content: "leak", timestamp: 2 },
        { role: "custom", customType: "delegation-turn", content: "keep-notice", timestamp: 3 },
      ],
    } as unknown as ContextEvent;

    // Mode is OFF (never entered) -> still strips the UI notice.
    const result = await harness.contextHandler!(event);
    assert.ok(result, "hook must return a rewritten message list when a notice was stripped");
    const customTypes = result.messages
      .filter((m: any) => m.role === "custom")
      .map((m: any) => m.customType);
    assert.deepEqual(customTypes, ["delegation-turn"]);
    assert.equal(result.messages.length, 2);
    });
  } finally {
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});
