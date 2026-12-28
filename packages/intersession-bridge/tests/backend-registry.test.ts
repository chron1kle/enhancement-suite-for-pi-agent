import assert from "node:assert/strict";
import test from "node:test";
import type { JsonAgentSessionEvent, RpcSessionState } from "@earendil-works/pi-coding-agent";
import {
  BackendRegistry,
  classifyCommonError,
  createDefaultBackendRegistry,
  type BackendPluginDescriptor,
} from "../src/backend-registry.ts";
import type { WorkerRuntimeAdapter } from "../src/runtime-adapter.ts";
import type { SouthboundCliPrimitives, TurnSettledNotice } from "../src/types.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { createFakeStore, waitForMicrotasks } from "./helpers.ts";

const MOCK_CLI_PRIMITIVES: SouthboundCliPrimitives = {
  execution: {
    persistentProcess: true,
    runTurn: true,
    resumeTurn: true,
    steerActiveTurn: false,
    abortTurn: true,
  },
  model: {
    listModels: false,
    switchModelMode: "next_turn",
  },
  observation: {
    liveOutputDelta: true,
    nativeToolTelemetry: false,
    readHistory: true,
  },
  bridge: {
    interactiveUiSuspend: false,
    managedBgLifecycle: false,
    mountControlPlaneIpc: false,
    selfCompaction: false,
  },
};

function createCustomMockAdapter(): {
  adapter: WorkerRuntimeAdapter;
  emit: (event: JsonAgentSessionEvent) => void;
  prompts: string[];
} {
  const listeners = new Set<(event: JsonAgentSessionEvent) => void>();
  const prompts: string[] = [];
  let state = {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    messageCount: 0,
    model: { provider: "mock", id: "mock-model-1" },
  } as unknown as RpcSessionState;

  const adapter: WorkerRuntimeAdapter = {
    backend: "mock-cli",
    capabilities: {
      liveSteer: false,
      hotModelSwitch: false,
      nativeToolTelemetry: false,
      interactiveAsk: false,
      persistentProcess: true,
    },
    start: async () => {},
    stop: async () => {},
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt: async (message) => {
      prompts.push(message);
      state = { ...state, isStreaming: true, messageCount: state.messageCount + 1 } as RpcSessionState;
      return "started";
    },
    steer: async () => "queued",
    followUp: async () => "queued",
    abort: async () => {
      state = { ...state, isStreaming: false } as RpcSessionState;
    },
    getState: async () => state,
    getLastAssistantText: async () => "Mock CLI completed task cleanly.",
    getMessages: async () => [],
    getStderr: () => "",
    respondToUi: async () => {},
  };

  return {
    adapter,
    emit: (event) => {
      if (event.type === "agent_settled") {
        state = { ...state, isStreaming: false } as RpcSessionState;
      }
      for (const listener of listeners) listener(event);
    },
    prompts,
  };
}

test("third-party CLI backend plugin registers and runs bind -> dispatch -> SETTLED without modifying WorkerManager", async () => {
  const registry = createDefaultBackendRegistry();
  const mockHarness = createCustomMockAdapter();

  const mockPlugin: BackendPluginDescriptor = {
    id: "mock-cli",
    aliases: ["mock"],
    displayName: "Mock CLI",
    description: "Third-party mock CLI backend plugin for decoupling verification",
    primitives: MOCK_CLI_PRIMITIVES,
    defaultProvider: "mock",
    allowUnlistedBareModel: true,
    classifyError: classifyCommonError,
    createAdapter: () => mockHarness.adapter,
  };
  registry.register(mockPlugin);

  assert.ok(registry.list().some((plugin) => plugin.id === "mock-cli"));
  assert.equal(registry.normalizeId("mock"), "mock-cli");
  assert.equal(registry.resolve("mock")?.id, "mock-cli");

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const settled: TurnSettledNotice[] = [];

  const manager = new WorkerManager(store, {
    profileDir: "D:/tmp",
    cliPath: "cli.js",
    defaultTools: ["read", "bash"],
    allowedWorkerTools: ["read", "bash"],
    allowRootLeafWorkers: true,
    backendRegistry: registry,
    onTurnSettled: async (notice) => {
      settled.push(notice);
    },
  });

  const binding = await manager.bind({
    name: "m1",
    cwd: "D:/tmp",
    backend: "mock",
  });
  assert.equal(binding.backend, "mock-cli");
  assert.equal(binding.capabilityBook?.backend, "mock-cli");
  assert.equal(binding.capabilityBook?.steerMode, "idle_only");
  assert.equal(binding.capabilityBook?.modelSwitchMode, "next_turn_in_session");

  await manager.dispatch({
    taskId: "T-MOCK-1",
    worker: "m1",
    goal: "Run mock verification",
    acceptance: ["returns settled notice"],
    replyTo: "proxy",
  });
  assert.equal(mockHarness.prompts.length, 1);

  const now = Date.now();
  mockHarness.emit({
    type: "message_end",
    message: {
      role: "assistant",
      timestamp: now,
      content: [{ type: "text", text: "Mock CLI completed task cleanly." }],
    },
  } as unknown as JsonAgentSessionEvent);
  mockHarness.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.worker, "m1");
  assert.equal(settled[0]!.taskStatus, "SETTLED");
  assert.equal(settled[0]!.text, "Mock CLI completed task cleanly.");
  assert.equal(store.getWorker("m1")?.status, "idle");
});

test("BackendRegistry rejects unknown backends with clear registered list", async () => {
  const registry = new BackendRegistry();
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = new WorkerManager(store, {
    profileDir: "D:/tmp",
    cliPath: "cli.js",
    defaultTools: ["read"],
    allowedWorkerTools: ["read"],
    backendRegistry: createDefaultBackendRegistry(),
  });

  assert.equal(registry.list().length, 0);
  await assert.rejects(
    () => manager.bind({ name: "bad1", cwd: "D:/tmp", backend: "nonexistent-cli" }),
    /Unsupported worker backend "nonexistent-cli".*pi-rpc.*agy-cli/,
  );
});

test("classifyCommonError maps HTTP and runtime failures into structured categories", () => {
  const rateLimit = classifyCommonError("HTTP 429 Too Many Requests; retry after 45s");
  assert.equal(rateLimit.category, "RATE_LIMIT");
  assert.equal(rateLimit.retryable, true);
  assert.equal(rateLimit.retryAfterMs, 45_000);

  const notFound = classifyCommonError("404 model_not_found: example-provider/alpha-routed");
  assert.equal(notFound.category, "MODEL_NOT_FOUND");
  assert.equal(notFound.retryable, false);

  const auth = classifyCommonError("401 Unauthorized: invalid API key");
  assert.equal(auth.category, "AUTH");
  assert.equal(auth.retryable, false);

  const upstream = classifyCommonError("503 Service Unavailable: upstream overloaded");
  assert.equal(upstream.category, "UPSTREAM_5XX");
  assert.equal(upstream.retryable, true);

  const timeout = classifyCommonError("Request timed out (ETIMEDOUT)");
  assert.equal(timeout.category, "TIMEOUT");
  assert.equal(timeout.retryable, true);

  const ctx = classifyCommonError("maximum context length exceeded: 200000 tokens");
  assert.equal(ctx.category, "CONTEXT_OVERFLOW");
  assert.equal(ctx.retryable, false);

  const invalid = classifyCommonError("400 invalid_request_error: bad schema");
  assert.equal(invalid.category, "INVALID_REQUEST");
  assert.equal(invalid.retryable, false);
});
