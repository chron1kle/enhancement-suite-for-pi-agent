import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  BRIDGE_SPI_SYMBOL,
  getBridgeSpiRegistry,
  ModelPriorityManager,
  PassThroughModelStrategy,
  resetBridgeSpiRegistry,
  type BridgeHost,
  type InPlaceErrorRetryDecision,
  type ModePolicy,
  type TopologyPolicySpec,
} from "../src/index.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import type { TurnSettledNotice, WorkerThinkingLevel } from "../src/types.ts";
import { WorkerManager, type WorkerErrorNotice } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  SYNTHETIC_MODEL_CATALOG,
  waitForMicrotasks,
} from "./helpers.ts";

interface RecordedPiHarness {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  sm: SessionManager;
  commands: Array<{ name: string; opts: any }>;
  shortcuts: Array<{ key: string; opts: any }>;
  tools: Array<{ name: string; tool: any }>;
  events: Array<{ event: string; handler: (...args: any[]) => any }>;
  sentMessages: Array<{ message: any; options: any }>;
  notifications: Array<{ msg: string; level?: string }>;
  invalidate: () => void;
  getStaleAppendAttempts: () => number;
}

function createRecordedPi(cwd = process.cwd()): RecordedPiHarness {
  const sm = SessionManager.inMemory();
  const commands: Array<{ name: string; opts: any }> = [];
  const shortcuts: Array<{ key: string; opts: any }> = [];
  const tools: Array<{ name: string; tool: any }> = [];
  const events: Array<{ event: string; handler: (...args: any[]) => any }> = [];
  const sentMessages: Array<{ message: any; options: any }> = [];
  const notifications: Array<{ msg: string; level?: string }> = [];
  let invalidated = false;
  let staleAppendAttempts = 0;

  const pi = {
    registerCommand(name: string, opts: any) {
      commands.push({ name, opts });
    },
    registerShortcut(key: string, opts: any) {
      shortcuts.push({ key, opts });
    },
    registerTool(tool: any) {
      tools.push({ name: tool.name, tool });
    },
    on(event: string, handler: (...args: any[]) => any) {
      events.push({ event, handler });
      return () => {};
    },
    appendEntry(customType: string, data?: unknown) {
      if (invalidated) {
        staleAppendAttempts += 1;
        throw new Error("appendEntry called on invalidated ExtensionAPI");
      }
      sm.appendCustomEntry(customType, data);
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage(message: any, options: any) {
      sentMessages.push({ message, options });
    },
    sendUserMessage() {},
  } as unknown as ExtensionAPI;

  const ctx = {
    sessionManager: sm,
    cwd,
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

  return {
    pi,
    ctx,
    sm,
    commands,
    shortcuts,
    tools,
    events,
    sentMessages,
    notifications,
    invalidate: () => {
      invalidated = true;
    },
    getStaleAppendAttempts: () => staleAppendAttempts,
  };
}

function withCleanWorkerEnv<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const keys = [
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_WORKER_TOOLS",
    "PI_DELEGATION_IPC_URL",
    "PI_DELEGATION_IPC_TOKEN",
    "PI_DELEGATION_WORKER_NAME",
    "PI_DELEGATION_PROFILE",
    "PI_BRIDGE_POLICY_CONFIG",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_LEDGER_PATH",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  const restore = () => {
    resetBridgeSpiRegistry();
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<T>).then === "function") {
      return (res as Promise<T>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test("standalone [bridge] registers zero commands, shortcuts, tools, or event hooks without a ModePolicy", async () => {
  await withCleanWorkerEnv(async () => {
    resetBridgeSpiRegistry();
    const g = globalThis as Record<symbol, unknown>;
    assert.equal(BRIDGE_SPI_SYMBOL, Symbol.for("pi.intersession.bridge.v1"));

    const harness = createRecordedPi();
    delegationPolicyExtension(harness.pi);

    assert.equal(g[BRIDGE_SPI_SYMBOL], getBridgeSpiRegistry());
    assert.equal(harness.commands.length, 0, "standalone bridge must register zero commands");
    assert.equal(harness.shortcuts.length, 0, "standalone bridge must register zero shortcuts");
    assert.equal(harness.tools.length, 0, "standalone bridge must register zero tools");
    assert.equal(harness.events.length, 0, "standalone bridge must register zero event hooks");
  });
});

test("bidirectional SPI late-binding works in both [bridge, policy] and [policy, bridge] load orders", async () => {
  await withCleanWorkerEnv(async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-spi-order-"));
    try {
      const buildPolicy = (): ModePolicy =>
        createSyntheticModePolicy({
          id: "late-bind-policy",
          commandName: "orch-cmd",
          shortcut: "ctrl+alt+p",
          profileDir: dir,
          sessionsRoot: join(dir, "sessions"),
          fallbackFrontstageInstructions: "SYNTHETIC_FRONTSTAGE_INSTRUCTIONS",
        });

      // Case 1: [bridge, policy]
      resetBridgeSpiRegistry();
      const first = createRecordedPi(dir);
      delegationPolicyExtension(first.pi);
      assert.equal(first.commands.length, 0);
      getBridgeSpiRegistry().registerPolicy(buildPolicy());

      assert.deepEqual(
        first.commands.map((c) => c.name),
        ["orch-cmd", "freeze", "unfreeze", "stop", "hold"],
      );
      assert.deepEqual(
        first.shortcuts.map((s) => s.key),
        ["ctrl+alt+p", "shift+alt+m", "alt+shift+q"],
      );
      assert.equal(first.tools.length, 12, "expected 12 foreground control tools");
      assert.ok(first.events.some((e) => e.event === "before_agent_start"));
      assert.ok(first.events.some((e) => e.event === "context"));

      await first.commands[0]!.opts.handler("on", first.ctx);
      const bas1 = first.events.find((e) => e.event === "before_agent_start")!;
      const injected1 = await bas1.handler({ messageType: "user", systemPrompt: "BASE" });
      assert.equal(injected1.message, undefined, "before_agent_start must not persist a custom user message");
      assert.match(String(injected1.systemPrompt), /^BASE\n\n.*SYNTHETIC_FRONTSTAGE_INSTRUCTIONS/);
      assert.equal(
        await bas1.handler({ messageType: "user", systemPrompt: injected1.systemPrompt }),
        undefined,
        "before_agent_start must be idempotent when instructions are already present",
      );
      const injectedCustom = await bas1.handler({ messageType: "custom", systemPrompt: "BASE_CUSTOM" });
      assert.equal(injectedCustom.message, undefined);
      assert.match(String(injectedCustom.systemPrompt), /^BASE_CUSTOM\n\n.*SYNTHETIC_FRONTSTAGE_INSTRUCTIONS/);
      const ctxHandler1 = first.events.find((e) => e.event === "context")!;
      const ctxStripped1 = ctxHandler1.handler({
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
          { role: "custom", customType: "delegation-mode-context", content: "LEGACY_PROXY", display: false, timestamp: 2 },
        ],
      });
      assert.ok(
        ctxStripped1.messages.every(
          (m: { role?: string; customType?: string }) => m.customType !== "delegation-mode-context",
        ),
        "context hook must strip legacy persisted delegation-mode-context entries",
      );
      await first.commands[0]!.opts.handler("off", first.ctx);
      const ctxOffStripped = ctxHandler1.handler({
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
          { role: "custom", customType: "delegation-mode-context", content: "LEGACY_PROXY", display: false, timestamp: 2 },
        ],
      });
      assert.equal(ctxOffStripped.messages.length, 1, "legacy delegation-mode-context must be stripped even when mode is off");

      // Case 2: [policy, bridge]
      resetBridgeSpiRegistry();
      getBridgeSpiRegistry().registerPolicy(buildPolicy());
      const second = createRecordedPi(dir);
      delegationPolicyExtension(second.pi);

      assert.deepEqual(
        second.commands.map((c) => c.name),
        ["orch-cmd", "freeze", "unfreeze", "stop", "hold"],
      );
      assert.deepEqual(
        second.shortcuts.map((s) => s.key),
        ["ctrl+alt+p", "shift+alt+m", "alt+shift+q"],
      );
      assert.equal(second.tools.length, 12);
      await second.commands[0]!.opts.handler("on", second.ctx);
      const bas2 = second.events.find((e) => e.event === "before_agent_start")!;
      const injected2 = await bas2.handler({ messageType: "user", systemPrompt: "BASE" });
      assert.equal(injected2.message, undefined, "before_agent_start must not persist a custom user message");
      assert.match(String(injected2.systemPrompt), /^BASE\n\n.*SYNTHETIC_FRONTSTAGE_INSTRUCTIONS/);
      await second.commands[0]!.opts.handler("off", second.ctx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("/reload idempotency disposes prior host silently without persisting onto stale ExtensionAPI and avoids duplicate registrations", async () => {
  await withCleanWorkerEnv(async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-spi-reload-"));
    try {
      resetBridgeSpiRegistry();
      const policy = createSyntheticModePolicy({
        commandName: "orch-reload",
        profileDir: dir,
        sessionsRoot: join(dir, "sessions"),
      });

      // Cycle 1: mount [bridge, policy] and enable mode so state store has dirty state.
      const host1 = createRecordedPi(dir);
      delegationPolicyExtension(host1.pi);
      getBridgeSpiRegistry().registerPolicy(policy);
      await host1.commands[0]!.opts.handler("on", host1.ctx);

      // Simulate /reload: old pi1 becomes invalidated before new extension module instance binds host2.
      host1.invalidate();
      const host2 = createRecordedPi(dir);
      delegationPolicyExtension(host2.pi);

      assert.equal(
        host1.getStaleAppendAttempts(),
        0,
        "silent host disposal during /reload must never persist to invalidated previous pi",
      );
      assert.deepEqual(
        host2.commands.map((c) => c.name),
        ["orch-reload", "freeze", "unfreeze", "stop", "hold"],
      );
      assert.equal(host2.tools.length, 12);

      // Re-registering policy again on already-mounted host2 must remain idempotent (no duplicate commands/tools/hooks).
      const beforeEvents = host2.events.length;
      getBridgeSpiRegistry().registerPolicy(policy);
      assert.equal(host2.commands.length, 5);
      assert.equal(host2.shortcuts.length, 3);
      assert.equal(host2.tools.length, 12);
      assert.equal(host2.events.length, beforeEvents);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("PI_BRIDGE_POLICY_CONFIG gates child worker IPC tool registration by leaf vs restricted controlPlane vs parent-capable profile", async () => {
  await withCleanWorkerEnv(async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-spi-child-gate-"));
    try {
      const policyPath = join(dir, "policy.json");
      const topology: TopologyPolicySpec = {
        ...createSyntheticTopology(),
        profiles: {
          ...createSyntheticTopology().profiles,
          monitor: {
            id: "monitor",
            tools: ["read", "task_status", "worker_history", "worker_bind", "delegate_task"],
            readOnly: true,
            canSpawnChildren: false,
            controlPlane: true,
            observationScope: "all",
            allowedIpcActions: ["subtree", "status", "history"],
          },
        },
      };
      writeFileSync(policyPath, JSON.stringify({ topology }), "utf8");

      process.env.PI_DELEGATION_ROLE = "worker";
      process.env.PI_DELEGATION_IPC_URL = "http://127.0.0.1:49999";
      process.env.PI_DELEGATION_IPC_TOKEN = "secret-token";
      process.env.PI_BRIDGE_POLICY_CONFIG = policyPath;
      process.env.PI_DELEGATION_WORKER_TOOLS =
        "read,bash,worker_bind,delegate_task,task_status,worker_history,task_abort";

      // 1. Leaf profile ("worker"): zero IPC tools and zero context hook registered even with IPC env present.
      process.env.PI_DELEGATION_WORKER_NAME = "leaf-w";
      process.env.PI_DELEGATION_PROFILE = "worker";
      const leafHarness = createRecordedPi(dir);
      delegationPolicyExtension(leafHarness.pi);
      assert.deepEqual(leafHarness.tools.map((t) => t.name), []);
      assert.equal(leafHarness.events.filter((e) => e.event === "context").length, 0);

      // 2. Restricted controlPlane profile ("monitor"): only status + history (+ context hook), never worker_bind/delegate_task/task_abort.
      process.env.PI_DELEGATION_WORKER_NAME = "mon-w";
      process.env.PI_DELEGATION_PROFILE = "monitor";
      const monHarness = createRecordedPi(dir);
      delegationPolicyExtension(monHarness.pi);
      assert.deepEqual(
        monHarness.tools.map((t) => t.name).sort(),
        ["task_status", "worker_history"],
      );
      assert.equal(monHarness.events.filter((e) => e.event === "context").length, 1);

      // 3. Parent-capable profile ("orchestrator"): mounts all env-authorized IPC tools.
      process.env.PI_DELEGATION_WORKER_NAME = "orch-w";
      process.env.PI_DELEGATION_PROFILE = "orchestrator";
      const orchHarness = createRecordedPi(dir);
      delegationPolicyExtension(orchHarness.pi);
      const registered = new Set(orchHarness.tools.map((t) => t.name));
      assert.ok(registered.has("worker_bind"));
      assert.ok(registered.has("delegate_task"));
      assert.ok(registered.has("task_status"));
      assert.ok(registered.has("worker_history"));
      assert.ok(registered.has("task_abort"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("pi-rpc HTTP 400 thinking-level error triggers automatic in-place downgrade up to 3 retries without cooldown or spurious error", async () => {
  const DOWNGRADE_STEPS: Partial<Record<WorkerThinkingLevel, WorkerThinkingLevel>> = {
    xhigh: "high",
    high: "medium",
    medium: "low",
  };
  const priority = new ModelPriorityManager({
    profileChains: { worker: ["synth/alpha-pro", "synth/beta-standard"] },
    resolveThinkingDowngradeOnError(errorMessage, currentLevel, _model, backend) {
      if (backend && backend !== "pi-rpc") return undefined;
      if (!/HTTP 400.*thinking/i.test(errorMessage) || !currentLevel) return undefined;
      return DOWNGRADE_STEPS[currentLevel];
    },
  });

  const xhighCatalog = SYNTHETIC_MODEL_CATALOG.map((m) => ({
    ...m,
    thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  }));

  // Case A: 2 consecutive HTTP 400 thinking errors downgrade xhigh -> high -> medium and settle cleanly on attempt 3.
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      thinkingLevel: "xhigh",
      availableModels: xhighCatalog,
    });
    const errors: WorkerErrorNotice[] = [];
    const settled: TurnSettledNotice[] = [];
    const manager = createManager(store, mock.client, {
      modelPriority: priority,
      onWorkerError: (e) => void errors.push(e),
      onTurnSettled: (s) => void settled.push(s),
    });

    const bound = await manager.bind({ name: "w-down", cwd: "D:/tmp", profile: "worker" });
    assert.equal(bound.thinkingLevel, "xhigh");

    await manager.dispatch({
      taskId: "T-DOWN-OK",
      worker: "w-down",
      goal: "Complete with downgraded thinking",
      acceptance: ["settled"],
    });

    // Attempt 1 (xhigh) fails with HTTP 400 thinking error -> auto-downgrades to high & re-prompts.
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "HTTP 400 invalid thinking_budget for level",
        timestamp: 1_000,
        content: [],
      },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();

    // Attempt 2 (high) fails with HTTP 400 thinking error -> auto-downgrades to medium & re-prompts.
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "HTTP 400 invalid thinking_budget for level",
        timestamp: 2_000,
        content: [],
      },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();

    // Attempt 3 (medium) succeeds cleanly.
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        timestamp: 3_000,
        content: [{ type: "text", text: "Succeeded on medium thinking." }],
      },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();

    assert.equal(mock.promptCalls.length, 3, "must issue initial prompt plus 2 in-place retries");
    assert.equal(mock.promptCalls[1], mock.promptCalls[0]);
    assert.equal(mock.promptCalls[2], mock.promptCalls[0]);
    assert.equal(store.getWorker("w-down")?.thinkingLevel, "medium");
    assert.equal(store.getWorker("w-down")?.model, "synth/alpha-pro");
    assert.equal(priority.isInCooldown(), false, "thinking downgrade retry must not trigger model cooldown");
    assert.equal(errors.length, 0, "transient downgraded attempts must not emit spurious worker error");
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.taskStatus, "SETTLED");
  }

  // Case B: Strictly capped at 3 retries (4 total attempts: xhigh -> high -> medium -> low -> FAILED).
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      thinkingLevel: "xhigh",
      availableModels: xhighCatalog,
    });
    const errors: WorkerErrorNotice[] = [];
    const settled: TurnSettledNotice[] = [];
    const manager = createManager(store, mock.client, {
      modelPriority: priority,
      onWorkerError: (e) => void errors.push(e),
      onTurnSettled: (s) => void settled.push(s),
    });

    await manager.bind({ name: "w-cap", cwd: "D:/tmp", profile: "worker" });
    await manager.dispatch({
      taskId: "T-DOWN-CAP",
      worker: "w-cap",
      goal: "Exhaust downgrade retries",
      acceptance: ["done"],
    });

    for (let i = 1; i <= 4; i += 1) {
      mock.emit({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "HTTP 400 invalid thinking level",
          timestamp: i * 1_000,
          content: [],
        },
      } as unknown as JsonAgentSessionEvent);
      mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
      await waitForMicrotasks();
    }

    assert.equal(mock.promptCalls.length, 4, "1 initial + 3 retries max");
    assert.deepEqual(
      mock.setThinkingLevelCalls.map((c) => c.level),
      ["high", "medium", "low", "xhigh"],
      "must downgrade high -> medium -> low across the 3 retries, then restore desired xhigh on 4th-attempt cooldown fallback",
    );
    assert.equal(errors.length, 1, "4th failure after 3 retries surfaces error");
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.taskStatus, "FAILED");
    assert.equal(
      store.getWorker("w-cap")?.model,
      "synth/beta-standard",
      "exhausted 4th failure falls through to standard model cooldown fallback",
    );
  }
});

test("cross-Jiti getBridgeSpiRegistry() reuses duck-typed foreign registries and migrates pre-seeded latestPolicy objects", async () => {
  await withCleanWorkerEnv(async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-spi-cross-jiti-"));
    try {
      const g = globalThis as Record<symbol, unknown>;

      // Case 1: Foreign Jiti loader places a duck-typed registry object (not instanceof BridgeSpiRegistry)
      // on globalThis[BRIDGE_SPI_SYMBOL] and registers a policy BEFORE Bridge loads.
      resetBridgeSpiRegistry();
      let foreignHost: BridgeHost | undefined;
      let foreignPolicy: ModePolicy | undefined;
      let disposedCount = 0;
      const foreignRegistry = {
        registerBridgeHost(host: BridgeHost) {
          foreignHost = host;
          if (foreignPolicy) host.mountPolicy(foreignPolicy);
        },
        registerPolicy(policy: ModePolicy) {
          foreignPolicy = policy;
          foreignHost?.mountPolicy(policy);
        },
        dispose() {
          disposedCount += 1;
          foreignHost?.dispose();
          foreignHost = undefined;
          foreignPolicy = undefined;
        },
      };
      g[BRIDGE_SPI_SYMBOL] = foreignRegistry;

      const policy1 = createSyntheticModePolicy({
        id: "foreign-jiti-policy",
        commandName: "orch-foreign",
        shortcut: "ctrl+alt+y",
        profileDir: dir,
        sessionsRoot: join(dir, "sessions"),
      });
      getBridgeSpiRegistry().registerPolicy(policy1);
      assert.equal(getBridgeSpiRegistry(), foreignRegistry as unknown);

      const h1 = createRecordedPi(dir);
      delegationPolicyExtension(h1.pi);
      assert.deepEqual(
        h1.commands.map((c) => c.name),
        ["orch-foreign", "freeze", "unfreeze", "stop", "hold"],
      );
      assert.equal(h1.tools.length, 12);

      resetBridgeSpiRegistry();
      assert.equal(disposedCount, 1);

      // Case 2: Minimal pre-seeded object with only `latestPolicy` (without methods) migrates cleanly into BridgeSpiRegistry.
      const policy2 = createSyntheticModePolicy({
        id: "migrated-seed-policy",
        commandName: "orch-migrated",
        profileDir: dir,
        sessionsRoot: join(dir, "sessions"),
      });
      g[BRIDGE_SPI_SYMBOL] = { latestPolicy: policy2 };
      const migrated = getBridgeSpiRegistry();
      assert.equal(migrated.getLatestPolicy()?.id, "migrated-seed-policy");

      const h2 = createRecordedPi(dir);
      delegationPolicyExtension(h2.pi);
      assert.deepEqual(
        h2.commands.map((c) => c.name),
        ["orch-migrated", "freeze", "unfreeze", "stop", "hold"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("pi-rpc resolveInPlaceRetryOnError retries on original model without cooldown, supports abort cancellation, and falls back after exhaustion", async () => {
  const passThrough = new PassThroughModelStrategy();
  assert.equal(passThrough.resolveInPlaceRetryOnError("502", 1, "synth/alpha-pro", "worker", "pi-rpc"), undefined);
  const emptyMgr = new ModelPriorityManager();
  assert.equal(emptyMgr.resolveInPlaceRetryOnError("502", 1, "synth/alpha-pro", "worker", "pi-rpc"), undefined);

  const retryHookCalls: Array<{ err: string; attempt: number; model?: string; profile?: string; backend?: string }> = [];
  const priority = new ModelPriorityManager({
    profileChains: { worker: ["synth/alpha-pro", "synth/beta-standard"] },
    resolveThinkingDowngradeOnError(errorMessage, currentLevel) {
      if (/thinking/i.test(errorMessage) && currentLevel === "xhigh") return "high";
      return undefined;
    },
    resolveInPlaceRetryOnError(errorMessage, attempt, model, profile, backend): InPlaceErrorRetryDecision | undefined {
      retryHookCalls.push({ err: errorMessage, attempt, model, profile, backend });
      if (backend && backend !== "pi-rpc") return undefined;
      if (!/502|terminated|econnreset/i.test(errorMessage)) return undefined;
      return { delayMs: 25, maxRetries: 2, reason: "transient upstream disconnect" };
    },
  });

  // Case A: Recovers on in-place retry #2 without cooldown, model switch, or spurious parent error;
  // subsequent task starts again at attempt=1.
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      thinkingLevel: "high",
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const errors: WorkerErrorNotice[] = [];
    const settled: TurnSettledNotice[] = [];
    const manager = createManager(store, mock.client, {
      modelPriority: priority,
      onWorkerError: (e) => void errors.push(e),
      onTurnSettled: (s) => void settled.push(s),
    });

    await manager.bind({ name: "w-in-place", cwd: "D:/tmp", profile: "worker" });
    await manager.dispatch({
      taskId: "T-IPR-1",
      worker: "w-in-place",
      goal: "Survive transient 502",
      acceptance: ["settled"],
    });

    for (const [idx, msg] of ["HTTP 502 Bad Gateway", "terminated unexpectedly"].entries()) {
      mock.emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: msg, timestamp: (idx + 1) * 1_000, content: [] },
      } as unknown as JsonAgentSessionEvent);
      mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
      await new Promise((r) => setTimeout(r, 45));
    }

    assert.equal(mock.promptCalls.length, 3, "initial + 2 in-place retries");
    assert.equal(mock.promptCalls[1], mock.promptCalls[0]);
    assert.equal(mock.promptCalls[2], mock.promptCalls[0]);
    assert.equal(errors.length, 0);
    assert.equal(priority.isInCooldown(), false);
    assert.equal(mock.setModelCalls.length, 0);
    assert.ok(
      manager.getLiveSnapshot("w-in-place", 10).lines.some((l) => l.includes("In-place retry (1/2)")),
    );

    mock.emit({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", timestamp: 3_000, content: [{ type: "text", text: "Recovered cleanly" }] },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();

    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.taskStatus, "SETTLED");
    assert.equal(store.getWorker("w-in-place")?.status, "idle");

    // Next task resets attempt counter back to 1
    retryHookCalls.length = 0;
    await manager.dispatch({
      taskId: "T-IPR-1B",
      worker: "w-in-place",
      goal: "Verify attempt counter reset",
      acceptance: ["ok"],
    });
    mock.emit({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 502", timestamp: 4_000, content: [] },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(retryHookCalls[0]?.attempt, 1);
    await manager.stopAll();
    manager.dispose();
  }

  // Case B: Exhausting maxRetries=2 falls through to markError + model cooldown fallback.
  {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      thinkingLevel: "high",
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const errors: WorkerErrorNotice[] = [];
    const settled: TurnSettledNotice[] = [];
    const manager = createManager(store, mock.client, {
      modelPriority: priority,
      onWorkerError: (e) => void errors.push(e),
      onTurnSettled: (s) => void settled.push(s),
    });

    await manager.bind({ name: "w-exhaust", cwd: "D:/tmp", profile: "worker" });
    await manager.dispatch({
      taskId: "T-IPR-2",
      worker: "w-exhaust",
      goal: "Exhaust in-place retries",
      acceptance: ["fallback"],
    });

    for (let i = 1; i <= 3; i += 1) {
      mock.emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 502 upstream down", timestamp: i * 1_000, content: [] },
      } as unknown as JsonAgentSessionEvent);
      mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
      await new Promise((r) => setTimeout(r, 45));
    }

    assert.equal(mock.promptCalls.length, 3, "1 initial + 2 retries before exhaustion");
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.cooldownTriggered, true);
    assert.equal(errors[0]!.fallbackModel, "synth/beta-standard");
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.taskStatus, "FAILED");
    assert.equal(store.getWorker("w-exhaust")?.model, "synth/beta-standard");
    await manager.stopAll();
    manager.dispose();
  }

  // Case C: abort() during long delayMs sleep immediately cancels retry timer without re-prompting or markError.
  {
    priority.clearCooldown();
    const longDelayPriority = new ModelPriorityManager({
      profileChains: { worker: ["synth/alpha-pro", "synth/beta-standard"] },
      resolveInPlaceRetryOnError: () => ({ delayMs: 10_000, maxRetries: 2, reason: "long sleep" }),
    });
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient({
      model: { provider: "synth", id: "alpha-pro" },
      thinkingLevel: "high",
      availableModels: [...SYNTHETIC_MODEL_CATALOG],
    });
    const errors: WorkerErrorNotice[] = [];
    const manager = createManager(store, mock.client, {
      modelPriority: longDelayPriority,
      onWorkerError: (e) => void errors.push(e),
    });

    await manager.bind({ name: "w-abort-sleep", cwd: "D:/tmp", profile: "worker" });
    await manager.dispatch({
      taskId: "T-IPR-ABORT",
      worker: "w-abort-sleep",
      goal: "Abort during retry sleep",
      acceptance: ["aborted"],
    });
    mock.emit({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "ECONNRESET", timestamp: 1_000, content: [] },
    } as unknown as JsonAgentSessionEvent);
    mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
    await waitForMicrotasks();

    const startedAt = Date.now();
    await manager.abort("T-IPR-ABORT", { caller: "proxy", reason: "cancelled by user" });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1_000, `abort took ${elapsed}ms; in-place retry timer was not cancelled immediately`);
    assert.equal(mock.promptCalls.length, 1, "cancelled retry must never fire second prompt");
    assert.equal(errors.length, 0);
    assert.equal(store.getTask("T-IPR-ABORT")?.status, "ABORTED");
    await manager.stopAll();
    manager.dispose();
  }
});

test("per-backend BackendPolicySpec forwards probeIntervalMs/maxZeroActivityMs to AgyCliAdapter with zero parent timer wakeups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-spi-probe-policy-"));
  let manager: WorkerManager | undefined;
  try {
    const store = new DelegationStateStore({ appendEntry: () => {} } as never, join(dir, "ledger.jsonl"));
    store.setMode({ enabled: true, epoch: 1 });
    const orchMock = createMockRpcClient();
    const piLeafMock = createMockRpcClient();
    const parentNotices: Array<{ parent: string; text: string; kind: string }> = [];
    const seenRunnerConfigs: Array<{ probeIntervalMs?: number; maxZeroActivityMs?: number }> = [];
    let releaseAgy: (() => void) | undefined;

    manager = new WorkerManager(store, {
      profileDir: dir,
      cliPath: "cli.js",
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
      defaultTools: ["read", "bash"],
      allowedWorkerTools: ["read", "bash"],
      backendPolicies: {
        "agy-cli": { probeIntervalMs: 25, maxZeroActivityMs: 250 },
      },
      agyProbeProcessTree: () => ({
        alive: true,
        childPids: [4242],
        cpuTimeMs: 120,
        ioBytes: 4096,
      }),
      createClient: (opts) =>
        opts.env?.PI_DELEGATION_WORKER_NAME === "orch" ? orchMock.client : piLeafMock.client,
      agyRunner: async (req) => {
        seenRunnerConfigs.push({
          probeIntervalMs: req.probeIntervalMs,
          maxZeroActivityMs: req.maxZeroActivityMs,
        });
        req.onSpawnPid?.(1111);
        await new Promise<void>((resolve) => {
          releaseAgy = resolve;
        });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ conversation_id: "c-spi-1", status: "SUCCESS", response: "ok" }),
          stderr: "",
        };
      },
      onParentNotice: async (parent, text, kind) => {
        parentNotices.push({ parent, text, kind });
      },
    });

    await manager.bind({ name: "orch", cwd: dir, profile: "orchestrator", tools: ["read"] });
    await manager.bind({ name: "pi-leaf", cwd: dir, parent: "orch", profile: "worker", tools: ["read"] });
    await manager.bind({
      name: "agy-leaf",
      cwd: dir,
      parent: "orch",
      profile: "worker",
      backend: "agy-cli",
      tools: ["read"],
    });

    // Orch enters pending_idle so it is an online parent-capable node.
    await manager.dispatch({
      taskId: "T-ORCH",
      worker: "orch",
      goal: "Supervise children",
      acceptance: ["ok"],
    });
    orchMock.emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "supervising" }], timestamp: 500, stopReason: "stop" },
    } as never);
    orchMock.emit({ type: "agent_settled", aborted: false } as never);
    await waitForMicrotasks();

    piLeafMock.setState({ isStreaming: true });
    await manager.dispatch({ taskId: "T-PI", worker: "pi-leaf", goal: "Silent pi-rpc", acceptance: ["ok"] });
    await manager.dispatch({ taskId: "T-AGY", worker: "agy-leaf", goal: "Probed agy-cli", acceptance: ["ok"] });

    // Wait long enough for multiple 25ms probe ticks to detect childPids=[4242] and update TUI live stream.
    const deadline = Date.now() + 2_000;
    while (
      Date.now() < deadline &&
      !manager.getLiveSnapshot("agy-leaf", 10).lines.some((l) => l.includes("[probe]"))
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.deepEqual(seenRunnerConfigs, [{ probeIntervalMs: 25, maxZeroActivityMs: 250 }]);
    assert.ok(
      manager.getLiveSnapshot("agy-leaf", 10).lines.some((l) => l.includes("[probe]")),
      "probe_activity must surface in TUI live snapshot for agy-leaf",
    );
    assert.equal(
      parentNotices.length,
      0,
      "active probe ticks and in-flight pi-rpc/agy-cli execution must never disturb parent orchestrator",
    );

    releaseAgy?.();
    await waitForMicrotasks();
  } finally {
    await manager?.stopAll();
    manager?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
