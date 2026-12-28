import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager, type ContextEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, {
  formatProxyControlSnapshot,
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { DelegationIpcServer } from "../src/ipc-server.ts";
import { formatTopologySnapshot, registerIpcTools } from "../src/ipc-tools.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
} from "./helpers.ts";

function fakePi() {
  let contextHandler: ((event: ContextEvent) => Promise<{ messages: unknown[] } | undefined>) | undefined;
  let writes = 0;
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      if (event === "context") contextHandler = handler;
      return () => {};
    },
    registerTool() {},
    appendEntry() { writes += 1; },
    sendMessage() { writes += 1; },
    sendUserMessage() { writes += 1; },
  } as unknown as ExtensionAPI;
  return { pi, getHandler: () => contextHandler, getWrites: () => writes };
}

test("context hook injects topology at request tail for orchestrator only", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, {
    allowedWorkerTools: ["task_status", "read"],
    defaultTools: ["task_status", "read"],
    maxDepth: 3,
  });
  await manager.bind({ name: "root", cwd: "D:/tmp", tools: ["task_status"], profile: "orchestrator" });
  await manager.bind({ name: "sub", cwd: "D:/tmp", tools: ["read"], parent: "root" });
  await assert.rejects(
    () => manager.bind({ name: "daemon", cwd: "D:/tmp", tools: ["task_status"], profile: "daemon" }),
    /Profile "daemon" is currently suspended/,
  );

  const server = new DelegationIpcServer(
    (token) => manager.resolveIpcCaller(token),
    (caller, action, args) => manager.dispatchIpc(caller, action, args),
  );
  const url = await server.start();
  try {
    const orchestrator = fakePi();
    registerIpcTools(orchestrator.pi, {
      url,
      token: manager.issueIpcToken("root"),
      workerName: "root",
      profile: "orchestrator",
      allowedTools: ["task_status"],
    });
    const context = {
      type: "context" as const,
      messages: [{ role: "user" as const, content: "prefix", timestamp: 1 }],
    };
    const injected = await orchestrator.getHandler()?.(context);
    assert.ok(injected);
    assert.deepEqual(injected.messages[0], context.messages[0]);
    const tail = injected.messages.at(-1) as { role: string; content: string };
    assert.equal(tail.role, "user");
    assert.match(tail.content, /^\[Subtree Topology Status\]/);
    assert.match(tail.content, /sub \[depth=2 status=/);
    assert.equal(orchestrator.getWrites(), 0, "injection must not persist a session entry");

    const snapshot = manager.getTopologySnapshot("root");
    assert.match(formatTopologySnapshot(snapshot), /\[Subtree Topology Status\]/);

    const leaf = fakePi();
    registerIpcTools(leaf.pi, {
      url,
      token: manager.issueIpcToken("sub"),
      workerName: "sub",
      profile: "worker",
      allowedTools: ["task_status"],
    });
    assert.equal(await leaf.getHandler()?.(context), undefined, "leaf workers must not receive topology noise");
  } finally {
    await server.stop();
  }
});

function extractText(msg: unknown): string {
  const m = msg as { content?: unknown };
  if (typeof m?.content === "string") return m.content;
  if (Array.isArray(m?.content)) {
    return m.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

test("formatProxyControlSnapshot renders backend capabilities, cooldown state, and hierarchical worker tree", async () => {
  let clock = 1_700_000_000_000;
  const modelPriority = new ModelPriorityManager({
    preferredModel: "synth/alpha",
    fallbackModel: "synth/beta",
    cooldownMs: 8 * 60_000,
    now: () => clock,
  });
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, {
    modelPriority,
    maxDepth: 2,
    maxTotalWorkers: 12,
    allowedWorkerTools: ["read", "bash", "edit", "write", "compact_prepare", "compact_commit"],
  });

  // Empty state
  const emptySnap = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(emptySnap, /^\[Delegation Control Snapshot\]/);
  assert.match(emptySnap, /backends:.*pi-rpc\(persistent,telemetry,ask,bg,self-compact,ipc\)/);
  assert.match(emptySnap, /agy-cli\(on-demand,resume\)/);
  assert.match(emptySnap, /profiles: orchestrator, worker, read-only, daemon \| quota: workers=0\/12, currentMaxDepth=0/);
  assert.match(emptySnap, /modelPriority: alpha > beta \(8m cooldown\) \| activeCooldown: none/);
  assert.match(emptySnap, /workers: \(none bound\)/);

  // Populate tree + trigger cooldown
  await manager.bind({ name: "orch-a", cwd: "D:/tmp", profile: "orchestrator" });
  await manager.bind({ name: "sub-b", cwd: "D:/tmp", parent: "orch-a", backend: "agy-cli", profile: "read-only" });
  store.updateWorker("orch-a", {
    contextUsage: { usedTokens: 48_000, contextWindow: 1_000_000, percent: 5, updatedAt: clock },
    messageCount: 14,
  });
  modelPriority.recordManualFallback(
    modelPriority.preferredModel,
    modelPriority.fallbackModel,
    "rate limit test",
    5,
  );

  const populated = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(populated, /quota: workers=2\/12, currentMaxDepth=2/);
  assert.match(populated, /activeCooldown: alpha -> beta \(remaining=300s, reason=rate limit test\)/);
  assert.match(
    populated,
    /orch-a \| depth=1 \| profile=orchestrator \| backend=pi-rpc \| status=idle \| model=.* \| ctx=48k\/1000k\(5%\) \| msgs=14 \| cap=\[.*self-compact=yes.*\] \| task=none/,
  );
  assert.match(
    populated,
    /  └─ sub-b \| depth=2 \| profile=read-only \| backend=agy-cli \| status=idle \| model=.* \| ctx=n\/a \| msgs=0 \| cap=\[.*self-compact=no.*\] \| task=none/,
  );

  // Unbinding sub-b leaves offline history visible, while active quota & depth exclude offline nodes
  await manager.unbind("sub-b");
  const afterUnbind = formatProxyControlSnapshot(manager.getProxyControlSnapshotInput());
  assert.match(afterUnbind, /quota: workers=1\/12, currentMaxDepth=1/);
  assert.match(afterUnbind, /sub-b \| depth=2 \| profile=read-only \| backend=agy-cli \| status=offline/);
});

test("Proxy pi.on(context) injects [Delegation Control Snapshot] only when enabled and chains cleanly with self-compaction", async () => {
  const isolatedEnvKeys = [
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_WORKER_TOOLS",
    "PI_DELEGATION_IPC_URL",
    "PI_DELEGATION_IPC_TOKEN",
    "PI_DELEGATION_WORKER_NAME",
    "PI_DELEGATION_PROFILE",
    "PI_DELEGATION_LEDGER_PATH",
  ] as const;
  const prevEnv = new Map<string, string | undefined>();
  for (const key of isolatedEnvKeys) {
    prevEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    resetBridgeSpiRegistry();
    const sm = SessionManager.inMemory();
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    let appendCallsDuringContext = 0;
    let inContextHook = false;

    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerTool() {},
      registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, opts);
      },
      registerShortcut() {},
      appendEntry(customType: string, data?: unknown) {
        if (inContextHook) appendCallsDuringContext += 1;
        sm.appendCustomEntry(customType, data);
      },
      getActiveTools() {
        return ["read", "bash"];
      },
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;

    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(createSyntheticModePolicy());

    const ctx = {
      sessionManager: sm,
      cwd: process.cwd(),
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

    const runContextChain = async (initial: unknown[]) => {
      inContextHook = true;
      let msgs = initial.slice();
      try {
        for (const h of handlers.get("context") ?? []) {
          const res = await h({ type: "context", messages: msgs }, ctx);
          if (res?.messages) msgs = res.messages;
        }
      } finally {
        inContextHook = false;
      }
      return msgs;
    };

    const baseMsgs = [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }];

    // 1. Delegation Mode OFF -> no snapshot injected
    const offMsgs = await runContextChain(baseMsgs);
    assert.equal(offMsgs.length, 1);
    assert.equal(offMsgs.some((m) => extractText(m).includes("[Delegation Control Snapshot]")), false);

    // 2. Enable Delegation Mode via /delegation on -> snapshot injected at tail, zero JSONL writes
    await commands.get("delegation")!.handler("on", ctx);
    const onMsgs = await runContextChain(baseMsgs);
    assert.equal(onMsgs.length, 2);
    assert.match(extractText(onMsgs[1]), /^\[Delegation Control Snapshot\]/);
    assert.match(extractText(onMsgs[1]), /workers: \(none bound\)/);
    assert.equal(appendCallsDuringContext, 0, "context snapshot must never write to JSONL");

    // 3. Chain compatibility with a second context handler (e.g. pi-self-compaction-extension)
    pi.on("context", (event) => ({
      messages: [
        ...event.messages,
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: "[Working Memory] ctx=~48k/1000k (4.8%) | unfolded=24 | folds=0" }],
          timestamp: 2,
        },
      ],
    }));
    const chainedMsgs = await runContextChain(baseMsgs);
    assert.equal(chainedMsgs.length, 3);
    assert.equal(extractText(chainedMsgs[0]), "hello");
    assert.match(extractText(chainedMsgs[1]), /^\[Delegation Control Snapshot\]/);
    assert.match(extractText(chainedMsgs[2]), /^\[Working Memory\]/);

    // 4. Clean up via /delegation off -> stops IPC server & disables injection
    await commands.get("delegation")!.handler("off", ctx);
    const afterOffMsgs = await runContextChain(baseMsgs);
    assert.equal(afterOffMsgs.some((m) => extractText(m).includes("[Delegation Control Snapshot]")), false);
    assert.equal(afterOffMsgs.some((m) => extractText(m).includes("[Working Memory]")), true);

    // 5. Worker child process (PI_DELEGATION_ROLE=worker) must NOT register Proxy snapshot hook
    process.env.PI_DELEGATION_ROLE = "worker";
    process.env.PI_DELEGATION_PROFILE = "worker";
    process.env.PI_DELEGATION_WORKER_TOOLS = "read,bash";
    const workerHandlers = new Map<string, Array<(...args: any[]) => any>>();
    const workerPi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = workerHandlers.get(event) ?? [];
        list.push(handler);
        workerHandlers.set(event, list);
        return () => {};
      },
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      appendEntry() {},
    } as unknown as ExtensionAPI;
    delegationPolicyExtension(workerPi);
    assert.equal((workerHandlers.get("context") ?? []).length, 0);
  } finally {
    resetBridgeSpiRegistry();
    for (const [key, value] of prevEnv.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
