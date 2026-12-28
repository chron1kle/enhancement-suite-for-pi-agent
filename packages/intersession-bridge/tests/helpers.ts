import type {
  ExtensionAPI,
  ExtensionContext,
  JsonAgentSessionEvent,
  RpcSessionState,
} from "@earendil-works/pi-coding-agent";
import { DelegationStateStore } from "../src/state.ts";
import type { RpcClientLike, RuntimeModelInfo } from "../src/runtime-adapter.ts";
import type {
  BackendPolicySpec,
  ModePolicy,
  ModelStrategyProvider,
  TopologyPolicySpec,
} from "../src/spi.ts";
import type { WorkerThinkingLevel } from "../src/types.ts";
import { WorkerManager, type ManagerOptions } from "../src/worker-manager.ts";

export function waitForMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function createFakeStore(entries: unknown[] = []): {
  store: DelegationStateStore;
  appended: Array<{ customType: string; data: unknown }>;
  context: ExtensionContext;
} {
  const appended: Array<{ customType: string; data: unknown }> = [];
  const fakePi = {
    appendEntry: (customType: string, data: unknown) => {
      appended.push({ customType, data });
    },
  } as unknown as ExtensionAPI;
  const context = {
    sessionManager: {
      getBranch: () => entries,
    },
  } as unknown as ExtensionContext;
  return { store: new DelegationStateStore(fakePi), appended, context };
}

export function createMockRpcClient(overrides: {
  isStreaming?: boolean;
  isCompacting?: boolean;
  pendingMessageCount?: number;
  lastAssistantText?: string | null;
  getStateError?: Error;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  availableModels?: RuntimeModelInfo[];
  availableThinkingLevels?:
    | WorkerThinkingLevel[]
    | ((model: { provider: string; id: string }) => WorkerThinkingLevel[]);
  onSetThinkingLevel?: (level: WorkerThinkingLevel, model: { provider: string; id: string }) => void;
  messages?: unknown[];
  entries?: Array<Record<string, unknown>>;
  stderr?: string;
} = {}): {
  client: RpcClientLike;
  emit: (event: JsonAgentSessionEvent) => void;
  setState: (patch: Partial<RpcSessionState>) => void;
  setLastText: (text: string | null) => void;
  setMessages: (messages: unknown[]) => void;
  setStderr: (text: string) => void;
  uiResponses: Array<{ requestId: string; payload: Record<string, unknown> }>;
  setThinkingLevelCalls: Array<{ level: WorkerThinkingLevel; model: string }>;
  setModelCalls: Array<{ provider: string; modelId: string }>;
  promptCalls: string[];
} {
  const listeners = new Set<(event: JsonAgentSessionEvent) => void>();
  const uiResponses: Array<{ requestId: string; payload: Record<string, unknown> }> = [];
  const setThinkingLevelCalls: Array<{ level: WorkerThinkingLevel; model: string }> = [];
  const setModelCalls: Array<{ provider: string; modelId: string }> = [];
  const promptCalls: string[] = [];
  let messages: unknown[] = overrides.messages ?? [];
  let stderrText = overrides.stderr ?? "";
  const availableModels: RuntimeModelInfo[] = overrides.availableModels ?? [
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200000 },
    { provider: "openai", id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400000 },
    { provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, contextWindow: 1000000 },
  ];
  let state = {
    isStreaming: overrides.isStreaming ?? false,
    isCompacting: overrides.isCompacting ?? false,
    pendingMessageCount: overrides.pendingMessageCount ?? 0,
    messageCount: messages.length,
    model: overrides.model ?? { provider: "anthropic", id: "claude-sonnet-4-5" },
    thinkingLevel: overrides.thinkingLevel ?? "medium",
    sessionFile: "D:/tmp/mock-worker.jsonl",
    ...(overrides.getStateError ? {} : {}),
  } as unknown as RpcSessionState;

  const client: RpcClientLike = {
    start: async () => {},
    stop: async () => {},
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt: async (message) => {
      promptCalls.push(message);
      return "started";
    },
    steer: async () => "queued",
    followUp: async () => "queued",
    abort: async () => {},
    getState: async () => {
      if (overrides.getStateError) throw overrides.getStateError;
      return state;
    },
    getLastAssistantText: async () => overrides.lastAssistantText ?? null,
    getMessages: async () => messages,
    getEntries: async () => ({
      entries: (overrides.entries ?? []).map((entry) => ({
        id: "entry",
        type: "message",
        ...entry,
      })),
      leafId: null,
    }),
    getStderr: () => stderrText,
    respondToUi: async (requestId, payload) => {
      uiResponses.push({ requestId, payload: { ...payload } });
    },
    getAvailableModels: async () => availableModels,
    getAvailableThinkingLevels: async () => {
      const m = (state.model as { provider: string; id: string } | undefined) ?? {
        provider: "",
        id: "",
      };
      if (typeof overrides.availableThinkingLevels === "function") {
        return overrides.availableThinkingLevels(m);
      }
      return overrides.availableThinkingLevels ?? ["off", "low", "medium", "high"];
    },
    setModel: async (provider, modelId) => {
      setModelCalls.push({ provider, modelId });
      const matched = availableModels.find(
        (m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === modelId.toLowerCase(),
      );
      state = {
        ...state,
        model: (matched ?? { provider, id: modelId }) as unknown as RpcSessionState["model"],
      };
      return { provider, id: modelId };
    },
    setThinkingLevel: async (level) => {
      const m = (state.model as { provider: string; id: string } | undefined) ?? {
        provider: "",
        id: "",
      };
      overrides.onSetThinkingLevel?.(level, m);
      setThinkingLevelCalls.push({ level, model: `${m.provider}/${m.id}` });
      state = { ...state, thinkingLevel: level as RpcSessionState["thinkingLevel"] };
    },
    promptAndWait: async () => [],
  };

  return {
    client,
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    setState: (patch) => {
      state = { ...state, ...patch };
    },
    setLastText: (text) => {
      overrides.lastAssistantText = text;
    },
    setMessages: (next) => {
      messages = next;
      state = { ...state, messageCount: next.length };
    },
    setStderr: (text) => {
      stderrText = text;
    },
    uiResponses,
    setThinkingLevelCalls,
    setModelCalls,
    promptCalls,
  };
}

export const SYNTHETIC_MODEL_CATALOG = [
  { provider: "synth", id: "alpha-pro", name: "Alpha Pro", reasoning: true, contextWindow: 1_000_000 },
  { provider: "synth", id: "beta-standard", name: "Beta Standard", reasoning: true, contextWindow: 1_000_000 },
  { provider: "synth", id: "gamma-fast", name: "Gamma Fast", reasoning: true, contextWindow: 200_000 },
  { provider: "synth", id: "delta-lite", name: "Delta Lite", reasoning: true, contextWindow: 200_000 },
] as const;

export function createSyntheticTopology(
  overrides: {
    allowRootLeafWorkers?: boolean;
    defaultRootChildProfile?: string;
    maxDepth?: number;
    maxTotalWorkers?: number;
  } = {},
): TopologyPolicySpec {
  const leafTools = [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "ask_user",
    "bg_run",
    "bg_status",
    "bg_stop",
    "compact_prepare",
    "compact_commit",
  ];
  const controlTools = [
    "worker_bind",
    "worker_unbind",
    "worker_model",
    "delegate_task",
    "task_status",
    "task_steer",
    "task_abort",
    "worker_history",
    "worker_answer",
  ];
  const readOnlyTools = ["read", "grep", "find", "ls", "ask_user", "compact_prepare", "compact_commit"];
  const allowRootLeaf = overrides.allowRootLeafWorkers ?? false;
  return {
    rootActor: "proxy",
    defaultRootChildProfile:
      overrides.defaultRootChildProfile ?? (allowRootLeaf ? "worker" : "orchestrator"),
    defaultSubtreeChildProfile: "worker",
    maxTotalWorkers: overrides.maxTotalWorkers ?? 12,
    ...(overrides.maxDepth !== undefined ? { maxDepth: overrides.maxDepth } : {}),
    depthNoticeThreshold: 3,
    allowRootLeafWorkers: allowRootLeaf,
    profiles: {
      orchestrator: {
        id: "orchestrator",
        description: "Parent coordinator capable of managing subworkers",
        tools: [...leafTools, ...controlTools],
        readOnly: false,
        canSpawnChildren: true,
        controlPlane: true,
        allowedParents: ["proxy", "orchestrator"],
        allowedChildProfiles: ["orchestrator", "worker", "read-only"],
        observationScope: "subtree",
        suppressPendingIdleNotice: true,
      },
      worker: {
        id: "worker",
        description: "Writable coding leaf worker",
        tools: [...leafTools],
        readOnly: false,
        canSpawnChildren: false,
        controlPlane: false,
        allowedParents: ["orchestrator"],
        observationScope: "subtree",
      },
      "read-only": {
        id: "read-only",
        description: "Read-only inspection leaf worker",
        tools: [...readOnlyTools],
        readOnly: true,
        canSpawnChildren: false,
        controlPlane: false,
        allowedParents: ["orchestrator"],
        observationScope: "subtree",
      },
      daemon: {
        id: "daemon",
        description: "Suspended monitor profile",
        enabled: false,
        disabledReason: 'Profile "daemon" is currently suspended.',
        tools: [...readOnlyTools],
        readOnly: true,
        canSpawnChildren: false,
        controlPlane: true,
        observationScope: "all",
        allowedIpcActions: ["subtree", "status", "history", "steer", "answer", "model"],
      },
    },
  };
}

export function createSyntheticModePolicy(
  overrides: Partial<ModePolicy> & {
    profileDir?: string;
    modelStrategy?: ModelStrategyProvider;
    backends?: Record<string, BackendPolicySpec>;
  } = {},
): ModePolicy {
  return {
    ...overrides,
    id: overrides.id ?? "synthetic-delegation",
    commandName: overrides.commandName ?? "delegation",
    ...(overrides.shortcut !== undefined ? { shortcut: overrides.shortcut } : { shortcut: "ctrl+alt+o" }),
    ...(overrides.stateEntryType ? { stateEntryType: overrides.stateEntryType } : {}),
    profileDir: overrides.profileDir ?? "D:/tmp/synth-profiles",
    ...(overrides.policyConfigPath ? { policyConfigPath: overrides.policyConfigPath } : {}),
    ...(overrides.sessionsRoot ? { sessionsRoot: overrides.sessionsRoot } : {}),
    ...(overrides.runtimeSessionsRoot ? { runtimeSessionsRoot: overrides.runtimeSessionsRoot } : {}),
    ...(overrides.frontstagePromptFile ? { frontstagePromptFile: overrides.frontstagePromptFile } : {}),
    ...(overrides.fallbackFrontstageInstructions
      ? { fallbackFrontstageInstructions: overrides.fallbackFrontstageInstructions }
      : {}),
    ...(overrides.frontstageTools ? { frontstageTools: overrides.frontstageTools } : {}),
    topology: overrides.topology ?? createSyntheticTopology(),
    ...(overrides.backends ? { backends: overrides.backends } : {}),
    ...(overrides.defaultBackend ? { defaultBackend: overrides.defaultBackend } : {}),
    ...(overrides.modelStrategy ? { modelStrategy: overrides.modelStrategy } : {}),
  };
}

export function createManager(
  store: DelegationStateStore,
  client: RpcClientLike,
  options: Partial<ManagerOptions> = {},
): WorkerManager {
  const allowRootLeafWorkers = options.allowRootLeafWorkers ?? true;
  return new WorkerManager(store, {
    profileDir: "D:/tmp",
    cliPath: "cli.js",
    defaultTools: ["read", "bash", "edit", "write"],
    allowedWorkerTools: ["read", "bash", "edit", "write"],
    topology: options.topology ?? createSyntheticTopology({ allowRootLeafWorkers }),
    // Unit helpers keep legacy direct proxy->leaf binds quiet; topology tests opt out explicitly.
    allowRootLeafWorkers,
    createClient: () => client,
    ...options,
  });
}
