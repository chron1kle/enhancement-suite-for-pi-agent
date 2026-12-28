import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  Editor,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  setKeybindings,
} from "@earendil-works/pi-tui";
import delegationPolicyExtension from "../src/index.ts";
import { getDelegationArgumentCompletions } from "../src/autocomplete.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/spi.ts";
import { DEFAULT_STATE_ENTRY_TYPE as STATE_ENTRY_TYPE } from "../src/state.ts";
import { DelegationCustomEditor } from "../src/tui-panel.ts";
import type { WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import { registerWorkerTools } from "../src/worker-tools.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticModePolicy, waitForMicrotasks } from "./helpers.ts";

function makeExtensionHarness(
  branchEntries: Array<{ type: string; customType?: string; data?: any }>,
  sessionFile: string,
  dir: string,
  options: { idle?: boolean } = {},
) {
  const notifications: Array<{ msg: string; level?: string }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const customCalls: Array<{ factory: (...args: any[]) => any; done: () => void }> = [];
  let idle = options.idle ?? true;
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
    mode: "tui",
    isIdle: () => idle,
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
      custom(factory: (...args: any[]) => any) {
        let component: any;
        const done = () => {};
        customCalls.push({ factory, done });
        component = factory(
          { terminal: { rows: 40, columns: 100 }, requestRender() {}, setFocus() {} },
          ctx.ui.theme,
          {},
          done,
        );
        return Promise.resolve();
      },
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getSessionId: () => "sess-m1071",
      getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionContext;
  return {
    pi,
    ctx,
    handlers,
    commands,
    notifications,
    customCalls,
    setIdle: (next: boolean) => {
      idle = next;
    },
  };
}

test("M10.7.1-1: slow/concurrent worker exit + concurrent verifyWorkers produces 0 [crashed], 0 live adapters, lifecycle suspend", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  let stopCalls = 0;
  const baseAdapter = createSlowStopAdapter(mock.client, async () => {
    stopCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Late unexpected-exit event after controlled teardown must be ignored.
    mock.emit({ type: "extension_error", message: "child exited unexpectedly" } as unknown as JsonAgentSessionEvent);
  });
  const workerErrors: string[] = [];
  const manager = createManager(store, mock.client, {
    createAdapter: () => baseAdapter,
    onWorkerError: (notice) => {
      workerErrors.push(notice.errorMessage);
      return Promise.resolve();
    },
  });
  await manager.bind({ name: "w-slow", cwd: process.cwd(), profile: "worker" });
  assert.equal(store.getWorker("w-slow")?.status, "idle");

  // Concurrent verifyWorkers + controlled stopAll must never observe [crashed].
  const verification = Promise.all([
    manager.verifyWorkers(),
    manager.stopAll({ suspendForResume: true, reason: "shutdown" }),
    manager.verifyWorkers("w-slow"),
  ]);
  await verification;

  assert.equal(stopCalls, 1, "concurrent stopWorker calls must be single-flight");
  assert.equal((manager as any).adapters.size, 0, "0 live managed adapters after stopAll");
  assert.equal(workerErrors.length, 0, "0 [crashed] / onWorkerError during controlled teardown");
  const binding = store.getWorker("w-slow");
  assert.equal(binding?.status, "offline");
  assert.equal(binding?.lifecycle, "suspended");
  assert.equal(binding?.suspendReason, "lifecycle");
  assert.notEqual(binding?.offlineReason, "crashed");
  manager.dispose();
});

function createSlowStopAdapter(
  client: ReturnType<typeof createMockRpcClient>["client"],
  onStop: () => Promise<void>,
): WorkerRuntimeAdapter {
  const listeners = new Set<(event: JsonAgentSessionEvent) => void>();
  return {
    backend: "pi-rpc",
    capabilities: {
      persistentProcess: true,
      liveSteer: true,
      hotModelSwitch: true,
      nativeToolTelemetry: true,
      interactiveAsk: true,
    },
    start: () => client.start(),
    stop: async () => {
      await onStop();
      await client.stop();
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt: (...args) => client.prompt(...args),
    steer: (...args) => client.steer(...args),
    followUp: (...args) => client.followUp(...args),
    abort: () => client.abort(),
    getState: () => client.getState(),
    getLastAssistantText: () => client.getLastAssistantText(),
    getMessages: () => client.getMessages?.() ?? Promise.resolve([]),
    getStderr: () => client.getStderr?.() ?? "",
    respondToUi: (...args) => client.respondToUi!(...args),
    setModel: (...args) => client.setModel!(...args),
    getAvailableModels: () => client.getAvailableModels!(),
    getAvailableThinkingLevels: () => client.getAvailableThinkingLevels!(),
    promptAndWait: (...args) => client.promptAndWait!(...args),
    getPid: () => process.pid,
  };
}

test("M10.7.1-2: /reload ordered complete teardown -> safe standby enabled=false -> manual /delegation on resumes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m1071-reload-"));
  const mainFile = join(dir, "main.jsonl");
  await writeFile(mainFile, "", "utf8");
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const branch: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: { enabled: true, epoch: 1, lastHostPid: process.pid, cleanShutdown: false, updatedAt: Date.now() },
          workers: {},
          tasks: {},
        },
      },
    ];
    const h = makeExtensionHarness(branch, mainFile, dir, { idle: true });
    delegationPolicyExtension(h.pi);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);
    const cmd = h.commands.get("delegation")!;
    await cmd.handler("on", h.ctx);
    assert.equal(branch.at(-1)?.data.mode.enabled, true);

    // Simulate an online worker prior to /reload.
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, { profileDir: dir });
    await manager.bind({ name: "w-online", cwd: dir, profile: "worker" });
    await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    assert.equal(store.getWorker("w-online")?.offlineReason, "shutdown");
    assert.equal(store.getWorker("w-online")?.suspendReason, "lifecycle");
    manager.dispose();

    // Real /reload hooks on the extension runtime.
    for (const fn of h.handlers.get("session_shutdown") ?? []) {
      await fn({ type: "session_shutdown", reason: "reload", targetSessionFile: mainFile }, h.ctx);
    }
    assert.equal(branch.at(-1)?.data.mode.enabled, false, "reload teardown persists safe standby");
    assert.equal(branch.at(-1)?.data.mode.cleanShutdown, true);

    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "reload" }, h.ctx);
    assert.equal(branch.at(-1)?.data.mode.enabled, false, "same-PID reload stays in safe standby (no auto-rebind)");

    // Plain /delegation on resumes the safe standby state.
    await cmd.handler("on resume", h.ctx);
    assert.equal(branch.at(-1)?.data.mode.enabled, true);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    await rm(dir, { recursive: true, force: true });
  }
});

test("M10.7.1-3: bg_run zero-job + followUpPending / active RPC turn never prematurely SETTLEs", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
  });
  await manager.bind({ name: "leaf", cwd: process.cwd(), profile: "worker" });
  await manager.dispatch({ taskId: "T-LEAF", worker: "leaf", goal: "bg job", acceptance: ["ok"] });

  const bgState = (activeJobs: any[], followUpPending: boolean) =>
    mock.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "delegation-bg-state",
        data: { activeJobs, followUpPending },
      },
    } as unknown as JsonAgentSessionEvent);

  // Job exits while RPC turn is still running_tool with followUp wakeup pending.
  mock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-bg",
    toolName: "bg_run",
    args: {},
  } as unknown as JsonAgentSessionEvent);
  bgState([], true);
  assert.equal(store.getTask("T-LEAF")?.status, "RUNNING", "followUpPending must block settlement");
  assert.equal(store.getWorker("leaf")?.status, "running_tool");

  // Even if a stale zero-job state arrives before agent_end, active RPC turn protects it.
  bgState([], false);
  assert.equal(store.getTask("T-LEAF")?.status, "RUNNING", "active RPC turn must block settlement");

  // agent_end clears the followUp latch, but agent_settled/delivery has not yet arrived.
  mock.emit({ type: "agent_end" } as unknown as JsonAgentSessionEvent);
  bgState([], false);
  assert.equal(store.getTask("T-LEAF")?.status, "RUNNING", "agent_settled has not arrived yet");

  // Now the leaf's own RPC turn settles naturally.
  mock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: 2_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(store.getTask("T-LEAF")?.status, "SETTLED");
  manager.dispose();
});

test("M10.7.1-4: parent pending_idle protected by direct child active state / non-detach bg, auto-converges on idle", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const orchMock = createMockRpcClient();
  const leafMock = createMockRpcClient();
  const queue = [orchMock.client, leafMock.client];
  const manager = createManager(store, leafMock.client, {
    createClient: () => queue.shift() ?? leafMock.client,
    allowedWorkerTools: ["bg_run", "bg_status", "bg_stop"],
    defaultTools: ["bg_run", "bg_status", "bg_stop"],
  });
  await manager.bind({ name: "orch", cwd: process.cwd(), profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: process.cwd(), parent: "orch", profile: "worker" });
  await manager.dispatch({ taskId: "T-ORCH", worker: "orch", goal: "supervise", acceptance: ["ok"] });
  store.updateWorker("orch", { status: "pending_idle", stateUpdatedAt: Date.now() });
  // No non-terminal TaskRecord on leaf, but it is actively executing an RPC tool turn.
  store.updateWorker("leaf", { status: "running_tool", stateUpdatedAt: Date.now() });
  assert.equal(manager.hasNonTerminalChildTasks("orch"), true);
  assert.equal(manager.shouldRemainPendingIdle("orch"), true);
  assert.equal(manager.reconcilePendingIdleTree().converged.includes("orch"), false);

  // Still active via waiting_llm.
  store.updateWorker("leaf", { status: "waiting_llm" });
  assert.equal(manager.shouldRemainPendingIdle("orch"), true);

  // Non-detached bg job blocks too; detached service does not.
  store.updateWorker("leaf", { status: "idle" });
  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: { activeJobs: [{ id: "bg-blocking", jobId: "bg-blocking", command: "build", status: "running", pid: process.pid }] },
    },
  } as unknown as JsonAgentSessionEvent);
  assert.equal(manager.shouldRemainPendingIdle("orch"), true);

  leafMock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "delegation-bg-state",
      data: { activeJobs: [{ id: "bg-svc", jobId: "bg-svc", command: "server", status: "running", pid: process.pid, detach: true }] },
    },
  } as unknown as JsonAgentSessionEvent);
  assert.equal(manager.shouldRemainPendingIdle("orch"), false);
  assert.equal(store.getWorker("orch")?.status, "idle", "detached service must not block parent convergence");
  assert.equal(store.getTask("T-ORCH")?.status, "SETTLED");
  manager.dispose();
});

test("M10.7.1-5: branchMemoryEnabled/Light dual explicit env keys resist host and extraWorkerEnv pollution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m1071-env-"));
  const prevEnabled = process.env.PI_BRANCH_MEMORY_ENABLED;
  const prevLight = process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
  try {
    process.env.PI_BRANCH_MEMORY_ENABLED = "1";
    process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "1";
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    let capturedEnv: Record<string, string | undefined> | undefined;
    const manager = createManager(store, createMockRpcClient().client, {
      createClient: (opts) => {
        capturedEnv = opts.env;
        return createMockRpcClient().client;
      },
    });
    manager.applyPolicy(
      createSyntheticModePolicy({
        profileDir: dir,
        extraWorkerEnv: () => ({
          PI_BRANCH_MEMORY_ENABLED: "1",
          PI_BRANCH_MEMORY_LIGHT_MODE: "1",
          PI_CUSTOM_SAFE: "ok",
        }),
      }),
    );
    await manager.bind({ name: "w-disabled", cwd: dir, profile: "plain" });
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_ENABLED, "0");
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_LIGHT_MODE, "0");
    assert.equal(capturedEnv?.PI_CUSTOM_SAFE, "ok");

    const topology = (createSyntheticModePolicy({ profileDir: dir }).topology)!;
    topology.profiles["full"] = {
      id: "full",
      tools: ["read", "memory_query"],
      branchMemoryEnabled: true,
      branchMemoryLight: true,
    };
    manager.applyPolicy(createSyntheticModePolicy({ profileDir: dir, topology }));
    await manager.bind({ name: "w-enabled", cwd: dir, profile: "full" });
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_ENABLED, "1");
    assert.equal(capturedEnv?.PI_BRANCH_MEMORY_LIGHT_MODE, "1");
    manager.dispose();
  } finally {
    if (prevEnabled === undefined) delete process.env.PI_BRANCH_MEMORY_ENABLED;
    else process.env.PI_BRANCH_MEMORY_ENABLED = prevEnabled;
    if (prevLight === undefined) delete process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
    else process.env.PI_BRANCH_MEMORY_LIGHT_MODE = prevLight;
    await rm(dir, { recursive: true, force: true });
  }
});

test("M10.7.1-6: streaming-safe /delegation model intercepted at editor submit boundary, cleared and never steered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-m1071-stream-"));
  const mainFile = join(dir, "main.jsonl");
  await writeFile(mainFile, "", "utf8");
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const h = makeExtensionHarness([], mainFile, dir, { idle: false });
    delegationPolicyExtension(h.pi);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "startup" }, h.ctx);

    // Replicate InteractiveMode.setCustomEditorComponent wiring onto a real Editor.
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
    const tui = { terminal: { rows: 40, columns: 100 }, requestRender() {}, setFocus() {} };
    const submitted: string[] = [];
    const defaultEditor = new Editor(tui as any, { borderColor: (s: string) => s } as any);
    defaultEditor.onSubmit = (text: string) => submitted.push(text);
    const provider = new CombinedAutocompleteProvider(
      [
        {
          name: "delegation",
          description: "Delegation control plane",
          getArgumentCompletions: (arg) =>
            getDelegationArgumentCompletions(arg, { workers: ["w-1"], taskIds: ["T-1"] }),
        },
      ],
      dir,
      null,
    );
    defaultEditor.setAutocompleteProvider(provider);
    const customEditor = new DelegationCustomEditor(tui as any, { borderColor: (s: string) => s } as any, new KeybindingsManager(TUI_KEYBINDINGS) as any, {
      canFocusTree: () => false,
      focusTree: () => {},
      onBeforeSubmit: (text) => {
        const inputHandlers = h.handlers.get("input") ?? [];
        for (const handler of inputHandlers) {
          const res = handler({ source: "interactive", text });
          if (res?.action === "handled") return true;
        }
        return false;
      },
    });
    customEditor.onSubmit = defaultEditor.onSubmit;

    const typeAndSubmit = async (text: string) => {
      for (const ch of text) {
        customEditor.handleInput(ch);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (customEditor.isShowingAutocomplete()) {
        // First Enter accepts the autocomplete suggestion, matching upstream Editor behavior.
        customEditor.handleInput("\r");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      customEditor.handleInput("\r");
      await waitForMicrotasks();
    };

    await typeAndSubmit("/delegation model");
    assert.equal(customEditor.getText(), "", "streaming-safe command clears the editor");
    assert.deepEqual(submitted, [], "never falls through to upstream onSubmit / steer queue");
    assert.equal(h.customCalls.length, 1, "ModelMixerOverlay opened during streaming");
    const overlay = h.customCalls[0]!.factory(
      tui,
      h.ctx.ui.theme,
      {},
      h.customCalls[0]!.done,
    );
    assert.match(overlay.render(100).join("\n"), /Model Mixer/);
    assert.equal(overlay.data.sessions.find((s: any) => s.isRoot)?.status, "host_streaming");

    // Same command with a help flag / sub-argument is also streaming-safe (no duplicate overlay while open).
    await typeAndSubmit("/delegation model help");
    assert.equal(customEditor.getText(), "");
    assert.deepEqual(submitted, []);

    // Non-streaming-safe command is NOT intercepted by the guard (falls through to host onSubmit).
    await typeAndSubmit("/delegation on");
    assert.deepEqual(submitted, ["/delegation on"], "non-safe command must not be intercepted");
    submitted.length = 0;

    // After streaming ends, normal command dispatch path works as before.
    h.setIdle(true);
    await h.commands.get("delegation")!.handler("model", h.ctx);
    assert.equal(h.customCalls.length, 3);

    // P2-4: whitespace separator ("\t" / multiple spaces) must be treated identically,
    // while prefix lookalikes and non-safe subcommands remain unintercepted.
    h.setIdle(false);
    const handled = (text: string) =>
      (h.handlers.get("input") ?? []).some((fn) => fn({ source: "interactive", text })?.action === "handled");
    const beforeTab = h.customCalls.length;
    assert.equal(handled("/delegation\tmodel"), true, "tab separator must trigger streaming-safe model");
    await waitForMicrotasks();
    assert.equal(h.customCalls.length, beforeTab + 1);
    assert.equal(handled("/delegation  model"), true, "multi-space separator must trigger streaming-safe model");
    await waitForMicrotasks();
    assert.equal(h.customCalls.length, beforeTab + 2);
    assert.equal(handled("/delegation\tmodelx"), false, "prefix lookalike must not be intercepted");
    assert.equal(handled("/delegation\ton"), false, "non-safe subcommand must not be intercepted");
    assert.equal(handled("/hold\tlist"), true, "tab separator must also work for /hold list");
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    await rm(dir, { recursive: true, force: true });
  }
});

function createTestAdapter(
  client: ReturnType<typeof createMockRpcClient>["client"],
  hooks: {
    start?: () => Promise<void>;
    stop?: () => Promise<void>;
    getState?: () => Promise<any>;
  } = {},
): WorkerRuntimeAdapter {
  return {
    backend: "pi-rpc",
    capabilities: {
      persistentProcess: true,
      liveSteer: true,
      hotModelSwitch: true,
      nativeToolTelemetry: true,
      interactiveAsk: true,
    },
    start: () => hooks.start?.() ?? client.start(),
    stop: () => hooks.stop?.() ?? client.stop(),
    onEvent: (listener) => client.onEvent(listener),
    prompt: (...args) => client.prompt(...args),
    steer: (...args) => client.steer(...args),
    followUp: (...args) => client.followUp(...args),
    abort: () => client.abort(),
    getState: () => hooks.getState?.() ?? client.getState(),
    getLastAssistantText: () => client.getLastAssistantText(),
    getMessages: () => client.getMessages?.() ?? Promise.resolve([]),
    getStderr: () => client.getStderr?.() ?? "",
    respondToUi: (...args) => client.respondToUi!(...args),
    setAutoRetry: (enabled) => client.setAutoRetry!(enabled),
    getAvailableModels: () => client.getAvailableModels!(),
    getAvailableThinkingLevels: () => client.getAvailableThinkingLevels!(),
    promptAndWait: (...args) => client.promptAndWait!(...args),
    getPid: () => process.pid,
  };
}

test("M10.7.1 U4 P1-1: failed bind rollback releases controlledStoppingWorkers so same-name retry events flow", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const firstMock = createMockRpcClient();
  const retryMock = createMockRpcClient();
  let bindAttempt = 0;
  const workerErrors: string[] = [];
  const manager = createManager(store, firstMock.client, {
    onWorkerError: (notice) => {
      workerErrors.push(notice.errorMessage);
      return Promise.resolve();
    },
    createAdapter: () => {
      bindAttempt += 1;
      if (bindAttempt === 1) {
        return createTestAdapter(firstMock.client, {
          start: async () => {
            throw new Error("spawn failed");
          },
        });
      }
      return createTestAdapter(retryMock.client);
    },
  });
  await assert.rejects(() => manager.bind({ name: "w-retry", cwd: process.cwd(), profile: "worker" }), /spawn failed/);
  assert.equal((manager as any).controlledStoppingWorkers.has("w-retry"), false, "reapFailedBindAdapter must release controlled-stop marker");
  assert.equal(store.getWorker("w-retry"), undefined, "failed brand-new bind must be fully rolled back");

  // Immediate same-name retry succeeds.
  const bound = await manager.bind({ name: "w-retry", cwd: process.cwd(), profile: "worker" });
  assert.equal(bound.status, "idle");
  assert.equal((manager as any).controlledStoppingWorkers.has("w-retry"), false);
  await manager.dispatch({ taskId: "T-RETRY", worker: "w-retry", goal: "deliver", acceptance: ["ok"] });
  retryMock.emit({ type: "agent_start" } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("w-retry")?.status, "waiting_llm", "agent_start must reach handleEvent");
  retryMock.emit({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "read",
    args: { path: "x.ts" },
  } as unknown as JsonAgentSessionEvent);
  assert.equal(store.getWorker("w-retry")?.status, "running_tool", "tool telemetry must reach handleEvent");
  retryMock.emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", isError: false } as unknown as JsonAgentSessionEvent);
  retryMock.emit({ type: "agent_end" } as unknown as JsonAgentSessionEvent);
  retryMock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  retryMock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(store.getTask("T-RETRY")?.status, "SETTLED", "TaskRecord must settle on retried worker");

  const verified = await manager.verifyWorkers("w-retry");
  assert.equal(verified[0]?.worker, "w-retry", "verifyWorkers must not skip retried worker");
  workerErrors.length = 0;
  (manager as any).reportVerificationError("w-retry", "transient verification probe error");
  assert.equal(workerErrors.length, 1, "reportVerificationError must not be suppressed on retried worker");
  manager.dispose();
});

test("M10.7.1 U4 P1-1/P2-2: bindWithStartupRetry auto-second attempt clears controlled-stop and coldReentryStandby", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const firstMock = createMockRpcClient();
  const retryMock = createMockRpcClient();
  let attempt = 0;
  const workerErrors: string[] = [];
  const manager = createManager(store, firstMock.client, {
    residentResumeMaxAttempts: 2,
    residentResumeRetryDelayMs: 1,
    startupHandshakeTimeoutMs: 20,
    startupHandshakeRetryDelayMs: 1,
    onWorkerError: (notice) => {
      workerErrors.push(notice.errorMessage);
      return Promise.resolve();
    },
    createAdapter: () => {
      attempt += 1;
      if (attempt === 1) {
        return createTestAdapter(firstMock.client, {
          getState: async () => {
            throw new Error("Timeout waiting for response to get_state");
          },
        });
      }
      return createTestAdapter(retryMock.client);
    },
  });
  manager.markColdReentryStandby({ unclean: true, reason: "unclean_host_exit" });
  assert.equal((manager as any).coldReentryStandby, true);

  const bound = await (manager as any).bindWithStartupRetry({ name: "w-auto", cwd: process.cwd(), profile: "worker" });
  assert.equal(attempt, 2, "bindWithStartupRetry must perform the automatic second attempt");
  assert.equal(bound.status, "idle");
  assert.equal((manager as any).controlledStoppingWorkers.has("w-auto"), false);
  assert.equal((manager as any).coldReentryStandby, false, "successful bind must lift cold-reentry suppression");
  await manager.dispatch({ taskId: "T-AUTO", worker: "w-auto", goal: "deliver", acceptance: ["ok"] });
  retryMock.emit({ type: "agent_start" } as unknown as JsonAgentSessionEvent);
  retryMock.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2_000, stopReason: "stop" },
  } as unknown as JsonAgentSessionEvent);
  retryMock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();
  assert.equal(store.getTask("T-AUTO")?.status, "SETTLED");
  (manager as any).reportVerificationError("w-auto", "post-rebind error");
  assert.equal(workerErrors.length, 1, "verify/report error must not be suppressed after cold reentry bind");
  manager.dispose();
});

test("M10.7.1 U4 P2-1: detach job exit does not clear followUpPending while non-detach wakeups remain", async () => {
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const entries: Array<{ customType: string; data: any }> = [];
  const pi = {
    on(event: string, handler: (...args: any[]) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool(t: any) {
      tools.set(t.name, t);
    },
    sendUserMessage() {},
    sendMessage() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data });
    },
  } as unknown as ExtensionAPI;
  registerWorkerTools(pi, { allowedTools: ["bg_run", "bg_status", "bg_stop"] });
  for (const fn of handlers.get("agent_start") ?? []) fn();
  const run = tools.get("bg_run")!;
  const status = tools.get("bg_status")!;
  const shortCmd = `"${process.execPath}" -e "process.exit(0)"`;

  await run.execute("tc-1", { command: shortCmd, label: "normal" }, undefined, undefined, {});
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !entries.some((e) => e.data?.followUpPending === true)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(entries.some((e) => e.data?.followUpPending === true), true, "non-detach exit must set followUpPending");

  const detached = await run.execute("tc-2", { command: shortCmd, label: "detached", detach: true }, undefined, undefined, {});
  const detachedId = detached.details.job.id as string;
  while (Date.now() < deadline) {
    const st = await status.execute("tc-st", { jobId: detachedId }, undefined, undefined, {});
    if (st.details.job.status === "exited") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const last = entries.at(-1);
  assert.equal(last?.data?.followUpPending, true, "detach exit must preserve pending non-detach followUp wakeup latch");
  for (const fn of handlers.get("session_shutdown") ?? []) fn();
});

test("M10.7.1 U4 P2-3: markColdReentryStandby resets stoppingAll on store exception", () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  store.setWorker("w-standby", {
    name: "w-standby",
    cwd: process.cwd(),
    cliPath: "cli.js",
    profileDir: process.cwd(),
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    lifecycle: "active",
    children: [],
    boundAt: 1,
    lastSeen: 1,
    stateUpdatedAt: 1,
  });
  const { client } = createMockRpcClient();
  const manager = createManager(store, client);
  const originalPatch = store.patchWorkers.bind(store);
  (store as any).patchWorkers = () => {
    throw new Error("injected store failure");
  };
  try {
    assert.throws(() => manager.markColdReentryStandby({ unclean: true }), /injected store failure/);
  } finally {
    (store as any).patchWorkers = originalPatch;
  }
  assert.equal((manager as any).stoppingAll, false, "stoppingAll must be reset on exception path");
  assert.equal((manager as any).controlledStoppingWorkers.size, 0);
  manager.dispose();
});
