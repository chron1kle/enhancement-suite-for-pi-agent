import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { isFocusable, type TUI } from "@earendil-works/pi-tui";
import { AgyCliAdapter, type AgyProcessRunner } from "../src/agy-adapter.ts";
import {
  getDelegationArgumentCompletions,
  KNOWN_DELEGATION_SUBCOMMANDS,
} from "../src/autocomplete.ts";
import delegationPolicyExtension from "../src/index.ts";
import { PiRpcAdapter } from "../src/runtime-adapter.ts";
import { resetSessionLeaseRegistry, sessionLeasePaths } from "../src/session-lease.ts";
import { resetBridgeSpiRegistry } from "../src/spi.ts";
import { StwPauseController } from "../src/stw-pause.ts";
import {
  registerWorkerForceStopHook,
  STW_STOP_FILE_ENV,
  StwStopController,
} from "../src/stw-stop.ts";
import {
  buildVisibleTreeRows,
  canDirectSteerEntry,
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  formatStopBanner,
  type DelegationPanelData,
  type SessionFullscreenOptions,
} from "../src/tui-panel.ts";
import { registerWorkerTools } from "../src/worker-tools.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
} from "./helpers.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
} as any;

function fakeTui(): TUI {
  return {
    terminal: { rows: 30, columns: 100 },
    requestRender: () => {},
    setCursor: () => {},
    hideCursor: () => {},
    showCursor: () => {},
    setFocus: () => {},
  } as unknown as TUI;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(15);
  }
  assert.ok(predicate(), "timed out waiting for condition");
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeHostHarness(sessionFile: string, cwd: string) {
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const notifications: Array<{ message: string; level: string }> = [];
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  const sentMessages: Array<{ msg: any; opts?: any }> = [];
  let idle = true;
  const pi = {
    registerCommand: (name: string, spec: any) => {
      commands.set(name, spec);
    },
    registerShortcut: () => {},
    registerTool: () => {},
    on: (event: string, fn: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage: (msg: any, opts?: any) => {
      sentMessages.push({ msg, opts });
    },
    sendUserMessage: (msg: any, opts?: any) => {
      sentMessages.push({ msg, opts });
    },
    getActiveTools: () => [],
    setActiveTools: () => {},
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    hasUI: true,
    mode: "rpc",
    isIdle: () => idle,
    ui: {
      theme: THEME,
      notify: (message: string, level = "info") => {
        notifications.push({ message, level });
      },
      setStatus: () => {},
      setWidget: () => {},
      setEditorComponent: () => {},
      addAutocompleteProvider: () => {},
      confirm: async () => true,
      select: async () => undefined,
      input: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => "root-sess-m104b",
      getSessionFile: () => sessionFile,
      getBranch: () => entries,
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    commands,
    handlers,
    notifications,
    entries,
    sentMessages,
    setIdle: (next: boolean) => {
      idle = next;
    },
    emit: async (event: string, payload: unknown) => {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx);
      }
    },
  };
}

function makeRichMockClient(overrides: Parameters<typeof createMockRpcClient>[0] = {}) {
  const base = createMockRpcClient(overrides);
  const steerCalls: string[] = [];
  const followUpCalls: string[] = [];
  let abortCalls = 0;
  let clearQueueCalls = 0;
  const origClient = base.client;
  const client = {
    ...origClient,
    steer: async (msg: string) => {
      steerCalls.push(msg);
      return "queued";
    },
    followUp: async (msg: string) => {
      followUpCalls.push(msg);
      return "queued";
    },
    abort: async () => {
      abortCalls += 1;
    },
    clearQueue: async () => {
      clearQueueCalls += 1;
      return { steering: ["s1"], followUp: ["f1"] };
    },
  };
  return {
    ...base,
    client,
    steerCalls,
    followUpCalls,
    get abortCalls() {
      return abortCalls;
    },
    get clearQueueCalls() {
      return clearQueueCalls;
    },
  };
}

describe("M10.4b Requirement 1: /stop [force|clear], lease gate, stoppedWaiting & integrations", () => {
  it("registers top-level /stop + /delegation stop with completions, works when !ctx.isIdle(), and preserves /delegation resume", async () => {
    const dir = makeTempDir("m104b-cmd-");
    const prevRole = process.env.PI_DELEGATION_ROLE;
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    try {
      const sessionFile = join(dir, "main.jsonl");
      writeFileSync(sessionFile, "", "utf8");
      const harness = createFakeHostHarness(sessionFile, dir);
      const { getBridgeSpiRegistry } = await import("../src/spi.ts");
      delegationPolicyExtension(harness.pi);
      const host = getBridgeSpiRegistry().getActiveHost();
      assert.ok(host, "BridgeHost must register");
      const policy = createSyntheticModePolicy({ profileDir: dir });
      host.mountPolicy(policy);

      await harness.emit("session_start", { reason: "startup" });

      assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("stop"), true);
      assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("resume"), true);
      const stopCmd = harness.commands.get("stop");
      const freezeCmd = harness.commands.get("freeze");
      assert.ok(stopCmd, "top-level /stop must be registered");
      assert.ok(freezeCmd, "top-level /freeze must be registered");

      const stopCompletions = stopCmd.getArgumentCompletions("");
      assert.deepEqual(
        stopCompletions.map((item: any) => item.value),
        ["soft", "force", "clear", "help"],
      );
      const delegationStopCompletions = getDelegationArgumentCompletions("stop ", {
        workers: [],
        taskIds: [],
      });
      assert.deepEqual(
        delegationStopCompletions?.map((item) => item.value),
        ["stop force", "stop clear"],
      );
      assert.equal(
        getDelegationArgumentCompletions("resume ", { workers: [], taskIds: [] }),
        null,
      );

      // Must NOT be blocked by !ctx.isIdle().
      harness.setIdle(false);
      harness.notifications.length = 0;
      await stopCmd.handler("", harness.ctx);
      assert.ok(
        harness.notifications.some((n) => /No active non-exempt workers/i.test(n.message)),
        "top-level /stop must execute even when !ctx.isIdle()",
      );
      harness.notifications.length = 0;
      await harness.commands.get("delegation").handler("stop clear", harness.ctx);
      assert.ok(
        !harness.notifications.some((n) => /only accepted while idle/i.test(n.message)),
        "/delegation stop must bypass idle guard",
      );

      // Unknown argument gives usage warning.
      harness.notifications.length = 0;
      await stopCmd.handler("bogus", harness.ctx);
      assert.ok(harness.notifications.some((n) => /Usage: \/stop \[soft\|force\|clear\|help\]/i.test(n.message)));

      host.dispose();
    } finally {
      if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
      else process.env.PI_DELEGATION_ROLE = prevRole;
      resetBridgeSpiRegistry();
      resetSessionLeaseRegistry();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces M10 single-writer write lease gate on /stop, /delegation stop, /freeze and /delegation freeze", async () => {
    const dir = makeTempDir("m104b-lease-");
    const prevRole = process.env.PI_DELEGATION_ROLE;
    delete process.env.PI_DELEGATION_ROLE;
    resetBridgeSpiRegistry();
    resetSessionLeaseRegistry();
    try {
      const sessionFile = join(dir, "main.jsonl");
      writeFileSync(sessionFile, "", "utf8");
      // Write a foreign live owner lease using our parent pid (guaranteed alive during test).
      const leaseOwnerPid = process.ppid > 0 ? process.ppid : process.pid;
      // Ensure foreign PID differs from current process PID; use current process as owner only if ppid invalid.
      const paths = sessionLeasePaths(sessionFile);
      writeFileSync(
        paths.leasePath,
        JSON.stringify({
          version: 1,
          sessionFile: paths.sessionFile,
          pid: leaseOwnerPid === process.pid ? process.pid + 99999 : leaseOwnerPid,
          ownerNonce: "foreign-owner-nonce",
          hostname: "local",
          acquiredAt: Date.now(),
          heartbeatAt: Date.now(),
        }),
        "utf8",
      );

      const harness = createFakeHostHarness(sessionFile, dir);
      const { getBridgeSpiRegistry } = await import("../src/spi.ts");
      delegationPolicyExtension(harness.pi);
      const host = getBridgeSpiRegistry().getActiveHost()!;
      host.mountPolicy(createSyntheticModePolicy({ profileDir: dir }));
      await harness.emit("session_start", { reason: "startup" });

      const stopCmd = harness.commands.get("stop");
      const freezeCmd = harness.commands.get("freeze");
      const delCmd = harness.commands.get("delegation");

      for (const [label, run] of [
        ["/stop", () => stopCmd.handler("", harness.ctx)],
        ["/stop force", () => stopCmd.handler("force", harness.ctx)],
        ["/stop clear", () => stopCmd.handler("clear", harness.ctx)],
        ["/delegation stop", () => delCmd.handler("stop", harness.ctx)],
        ["/freeze on", () => freezeCmd.handler("on", harness.ctx)],
        ["/freeze status", () => freezeCmd.handler("status", harness.ctx)],
        ["/delegation freeze on", () => delCmd.handler("freeze on", harness.ctx)],
      ] as const) {
        harness.notifications.length = 0;
        await run();
        assert.ok(
          harness.notifications.some(
            (n) => n.level === "warning" && /read-only secondary mode/i.test(n.message) && /takeover/i.test(n.message),
          ),
          `${label} must be rejected with takeover guidance in secondary mode`,
        );
      }
      assert.equal(host.isPaused?.(), false, "secondary /freeze must not close pause gate");

      host.dispose();
    } finally {
      if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
      else process.env.PI_DELEGATION_ROLE = prevRole;
      resetBridgeSpiRegistry();
      resetSessionLeaseRegistry();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers force-stop tool_call interceptor FIRST in worker role and blocks with terminate:true", async () => {
    const dir = makeTempDir("m104b-worker-init-");
    const stopFile = join(dir, "stw-stop.json");
    const prevEnv = {
      role: process.env.PI_DELEGATION_ROLE,
      name: process.env.PI_DELEGATION_WORKER_NAME,
      tools: process.env.PI_DELEGATION_WORKER_TOOLS,
      stopFile: process.env[STW_STOP_FILE_ENV],
    };
    try {
      const writer = new StwStopController({ stopFile, isWriter: true });
      writer.setWorkerStop("worker-a", { mode: "force", reason: "operator hard stop" });
      writer.dispose();

      process.env.PI_DELEGATION_ROLE = "worker";
      process.env.PI_DELEGATION_WORKER_NAME = "worker-a";
      process.env.PI_DELEGATION_WORKER_TOOLS = "ask_user,bg_run,bg_status,bg_stop";
      process.env[STW_STOP_FILE_ENV] = stopFile;

      const toolCallHandlers: Array<(...args: any[]) => any> = [];
      const pi = {
        on: (event: string, fn: (...args: any[]) => any) => {
          if (event === "tool_call") toolCallHandlers.push(fn);
        },
        registerTool: () => {},
        appendEntry: () => {},
        sendUserMessage: () => {},
      } as unknown as ExtensionAPI;

      delegationPolicyExtension(pi);
      assert.ok(toolCallHandlers.length >= 1, "worker must register force-stop tool_call handler");
      // Simulate another extension registering a later tool_call handler that allows calls.
      let laterCalled = false;
      toolCallHandlers.push(() => {
        laterCalled = true;
        return undefined;
      });
      const res = await toolCallHandlers[0]!({ toolName: "bash" }, {});
      assert.equal(res?.block, true);
      assert.equal(res?.terminate, true);
      assert.match(String(res?.reason ?? ""), /^\[FORCE_STOPPED\]/);
      assert.equal(laterCalled, false, "first tool_call handler must short-circuit");
    } finally {
      if (prevEnv.role === undefined) delete process.env.PI_DELEGATION_ROLE;
      else process.env.PI_DELEGATION_ROLE = prevEnv.role;
      if (prevEnv.name === undefined) delete process.env.PI_DELEGATION_WORKER_NAME;
      else process.env.PI_DELEGATION_WORKER_NAME = prevEnv.name;
      if (prevEnv.tools === undefined) delete process.env.PI_DELEGATION_WORKER_TOOLS;
      else process.env.PI_DELEGATION_WORKER_TOOLS = prevEnv.tools;
      if (prevEnv.stopFile === undefined) delete process.env[STW_STOP_FILE_ENV];
      else process.env[STW_STOP_FILE_ENV] = prevEnv.stopFile;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("soft /stop vs hard /stop force on pi-rpc (steer/followUp, clearQueue, tool_call terminate) and /freeze overlay", async () => {
    const dir = makeTempDir("m104b-pirpc-");
    const stopFile = join(dir, "stw-stop.json");
    const pauseFile = join(dir, "stw-pause.json");
    try {
      const stopWriter = new StwStopController({ stopFile, isWriter: true });
      const pauseController = new StwPauseController({ pauseFile, isWriter: true });
      const mocks: Array<ReturnType<typeof makeRichMockClient>> = [];
      const { store } = createFakeStore();
      const dummyClient = makeRichMockClient().client;
      const manager = createManager(store, dummyClient, {
        profileDir: dir,
        createClient: () => {
          const mock = makeRichMockClient({ isStreaming: true });
          mocks.push(mock);
          return mock.client;
        },
      });
      manager.setStwController(pauseController);
      manager.setStopController(stopWriter);

      await manager.bind({ name: "worker-stream", cwd: dir, sessionFile: join(dir, "a.jsonl") });
      await manager.bind({ name: "worker-idle-stream", cwd: dir, sessionFile: join(dir, "b.jsonl") });
      await manager.bind({ name: "worker-freeze", cwd: dir, sessionFile: join(dir, "c.jsonl") });
      const [mockA, mockB, mockC] = mocks as [
        ReturnType<typeof makeRichMockClient>,
        ReturnType<typeof makeRichMockClient>,
        ReturnType<typeof makeRichMockClient>,
      ];
      mockB.setState({ isStreaming: false });

      await manager.dispatch({ taskId: "T-A", worker: "worker-stream", goal: "run A", acceptance: ["ok"] });
      await manager.dispatch({ taskId: "T-B", worker: "worker-idle-stream", goal: "run B", acceptance: ["ok"] });
      mockB.setState({ isStreaming: false });

      // 1. Soft /stop while NOT frozen: streaming worker gets steer; non-streaming gets followUp.
      const softRes = await manager.requestStop("soft");
      assert.deepEqual(softRes.stopped.sort(), ["worker-idle-stream", "worker-stream"]);
      assert.equal(mockA.steerCalls.length, 1);
      assert.match(mockA.steerCalls[0]!, /\[STOP REQUESTED\]/);
      assert.equal(mockA.abortCalls, 0);
      assert.equal(mockB.followUpCalls.length, 1);
      assert.equal(store.getWorker("worker-stream")?.stoppedWaiting?.mode, "soft");
      assert.equal(store.getTask("T-A")?.status, "RUNNING");

      // 2. Hard /stop force upgrades soft -> force, writes stw-stop.json, calls clearQueue(), NEVER calls abort().
      const forceRes = await manager.requestStop("force", { reason: "halt now" });
      assert.ok(forceRes.stopped.includes("worker-stream"));
      assert.equal(mockA.clearQueueCalls, 1);
      assert.equal(mockA.abortCalls, 0, "pi-rpc /stop force must NOT call abort()");
      assert.equal(store.getWorker("worker-stream")?.stoppedWaiting?.mode, "force");
      assert.equal(store.getTask("T-A")?.status, "RUNNING");

      // Worker-side reader observes stw-stop.json and intercepts tool_call with terminate:true.
      const workerReader = new StwStopController({ stopFile, isWriter: false });
      const workerHandlers: Array<() => any> = [];
      registerWorkerForceStopHook(
        { on: (_evt: string, fn: () => any) => workerHandlers.push(fn) } as unknown as ExtensionAPI,
        { workerName: "worker-stream", stopController: workerReader },
      );
      const intercepted = workerHandlers[0]!();
      assert.deepEqual(intercepted, {
        block: true,
        reason: "[FORCE_STOPPED] halt now",
        terminate: true,
      });

      // Verify PiRpcAdapter.clearQueue() delegates cleanly to RpcClientLike.clearQueue().
      const directAdapter = new PiRpcAdapter(mockA.client);
      const cleared = await directAdapter.clearQueue();
      assert.deepEqual(cleared, { steering: ["s1"], followUp: ["f1"] });
      assert.equal(mockA.clearQueueCalls, 2);

      // 3. Soft /stop during /freeze on: marks stoppedWaiting + queuedForUnfreeze without blocking;
      // delivers on the FIRST beat of /unfreeze.
      await manager.dispatch({ taskId: "T-C", worker: "worker-freeze", goal: "run C", acceptance: ["ok"] });
      await manager.clearStop("worker-stream");
      await manager.clearStop("worker-idle-stream");
      assert.equal(workerReader.isWorkerForceStopped("worker-stream"), false);

      pauseController.setPaused(true);
      manager.onPauseStateChanged(true);
      const freezeSoftRes = await manager.requestStop("soft");
      assert.ok(freezeSoftRes.queuedForUnfreeze.includes("worker-freeze"));
      assert.equal(mockC.steerCalls.length, 0, "must not steer while frozen");
      assert.equal(store.getWorker("worker-freeze")?.stoppedWaiting?.pendingDeliveryAfterUnfreeze, true);

      pauseController.setPaused(false);
      manager.onPauseStateChanged(false);
      await waitUntil(() => mockC.steerCalls.length === 1);
      assert.equal(store.getWorker("worker-freeze")?.stoppedWaiting?.pendingDeliveryAfterUnfreeze, false);
      assert.match(mockC.steerCalls[0]!, /\[STOP REQUESTED\]/);

      // Persist + reload preserves stoppedWaiting without modifying WorkerStatus enum.
      const { store: reloadedStore, context } = createFakeStore([
        {
          type: "custom",
          customType: "delegation-state",
          data: {
            mode: store.getMode(),
            workers: { "worker-freeze": store.getWorker("worker-freeze") },
            tasks: { "T-C": store.getTask("T-C") },
          },
        },
      ]);
      reloadedStore.load(context);
      assert.equal(reloadedStore.getWorker("worker-freeze")?.stoppedWaiting?.mode, "soft");
      assert.notEqual(reloadedStore.getWorker("worker-freeze")?.status, "pending_idle");

      workerReader.dispose();
      stopWriter.dispose();
      pauseController.dispose();
      await manager.stopAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("soft /stop and hard /stop force on agy-cli preserve remoteSessionId for -r continuation", async () => {
    const dir = makeTempDir("m104b-agy-");
    const stopFile = join(dir, "stw-stop.json");
    try {
      const calls: Array<{ args: string[]; aborted: boolean }> = [];
      let releaseFirstTurn: (() => void) | undefined;
      const runner: AgyProcessRunner = async ({ args, signal }) => {
        const entry = { args: [...args], aborted: false };
        calls.push(entry);
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
            signal.addEventListener(
              "abort",
              () => {
                entry.aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          if (entry.aborted) {
            return { exitCode: 130, stdout: "", stderr: "aborted", aborted: true };
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ conversation_id: "agy-conv-12345", response: "resumed ok" }),
          stderr: "",
          aborted: false,
        };
      };

      const stopWriter = new StwStopController({ stopFile, isWriter: true });
      const { store } = createFakeStore();
      const adapter = new AgyCliAdapter({
        cwd: dir,
        sessionFile: join(dir, "agy.jsonl"),
        remoteSessionId: "agy-conv-12345",
        runner,
      });
      const manager = createManager(store, makeRichMockClient().client, {
        profileDir: dir,
        createAdapter: () => adapter,
      });
      manager.setStopController(stopWriter);

      await manager.bind({
        name: "agy-worker",
        backend: "agy-cli",
        cwd: dir,
        sessionFile: join(dir, "agy.jsonl"),
        remoteSessionId: "agy-conv-12345",
      });
      await manager.dispatch({ taskId: "T-AGY", worker: "agy-worker", goal: "long run", acceptance: ["ok"] });
      await waitUntil(() => calls.length === 1);
      await adapter.followUp("queued follow-up");
      assert.equal((await adapter.getState()).pendingMessageCount, 1);

      // Soft stop clears followUpQueue and does NOT abort the active turn.
      const softRes = await manager.requestStop("soft");
      assert.deepEqual(softRes.agyPendingNaturalEnd, ["agy-worker"]);
      assert.equal((await adapter.getState()).pendingMessageCount, 0);
      assert.equal(calls[0]!.aborted, false);
      assert.equal(store.getTask("T-AGY")?.status, "RUNNING");

      // Hard stop aborts process tree, preserves remoteSessionId, keeps task RUNNING + stoppedWaiting.
      const forceRes = await manager.requestStop("force", { reason: "kill agy turn" });
      assert.deepEqual(forceRes.agyAbortedForResume, ["agy-worker"]);
      assert.equal(calls[0]!.aborted, true);
      assert.equal(store.getWorker("agy-worker")?.remoteSessionId, "agy-conv-12345");
      assert.equal(store.getWorker("agy-worker")?.stoppedWaiting?.mode, "force");
      assert.equal(store.getWorker("agy-worker")?.status, "idle");
      assert.equal(store.getTask("T-AGY")?.status, "RUNNING", "task must stay RUNNING, not ABORTED");

      // direct-steer resumes agy-cli via -r <remoteSessionId> and clears stoppedWaiting.
      const ds = await manager.directSteer("agy-worker", "continue from saved checkpoint");
      assert.equal(ds.delivered, true);
      assert.equal(store.getWorker("agy-worker")?.stoppedWaiting, undefined);
      assert.equal(stopWriter.isWorkerStopped("agy-worker"), false);
      await waitUntil(() => calls.length === 2);
      assert.ok(
        calls[1]!.args.includes("-r") && calls[1]!.args.includes("agy-conv-12345"),
        `expected -r agy-conv-12345 in ${JSON.stringify(calls[1]!.args)}`,
      );

      releaseFirstTurn?.();
      stopWriter.dispose();
      await manager.stopAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stages non-detach bg_* exit auto-wakeups while stop-latched and flushes after clear", async () => {
    const dir = makeTempDir("m104b-bg-");
    const stopFile = join(dir, "stw-stop.json");
    try {
      const stopWriter = new StwStopController({ stopFile, isWriter: true });
      stopWriter.setWorkerStop("bg-worker", { mode: "soft", reason: "paused" });

      const userMessages: Array<{ msg: string; opts: unknown }> = [];
      const appended: Array<{ type: string; data: unknown }> = [];
      const tools = new Map<string, any>();
      const handlers = new Map<string, Array<(...args: any[]) => any>>();
      const pi = {
        on: (event: string, fn: (...args: any[]) => any) => {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        registerTool: (spec: any) => {
          tools.set(spec.name, spec);
        },
        appendEntry: (type: string, data: unknown) => {
          appended.push({ type, data });
        },
        sendUserMessage: (msg: string, opts: unknown) => {
          userMessages.push({ msg, opts });
        },
      } as unknown as ExtensionAPI;

      registerWorkerTools(pi, {
        allowedTools: ["bg_run", "bg_status", "bg_stop"],
        workerName: "bg-worker",
        stopController: stopWriter,
      });

      const bgRun = tools.get("bg_run");
      await bgRun.execute(
        "tc-1",
        { command: `${JSON.stringify(process.execPath)} -e "console.log('done')"` },
        undefined,
        undefined,
        { hasUI: false },
      );

      await waitUntil(() => appended.some((entry) => entry.type === "delegation-bg-state"));
      // Give the event loop extra headroom to prove no premature wakeup fires while latched.
      await wait(120);
      assert.equal(userMessages.length, 0, "bg exit must NOT wake worker while stop latch is active");

      // Detached job exit must never enqueue a wakeup even after clear.
      await bgRun.execute(
        "tc-2",
        { command: `${JSON.stringify(process.execPath)} -e "console.log('svc')"`, detach: true },
        undefined,
        undefined,
        { hasUI: false },
      );
      await wait(150);

      // Clear stop latch -> staged non-detached wakeup flushes once!
      stopWriter.clearWorkerStop("bg-worker");
      await waitUntil(() => userMessages.length === 1);
      assert.match(userMessages[0]!.msg, /\[后台任务完成\]/);
      assert.deepEqual(userMessages[0]!.opts, { deliverAs: "followUp" });
      await wait(80);
      assert.equal(userMessages.length, 1, "detached job must not produce a second wakeup");

      for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, {});
      stopWriter.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("short-circuits agent_settled, exempts 3m idle suspend & reconcilePendingIdleTree, blocks dispatch, and auto-clears on steer/abort/unbind", async () => {
    const dir = makeTempDir("m104b-lifecycle-");
    const stopFile = join(dir, "stw-stop.json");
    try {
      const stopWriter = new StwStopController({ stopFile, isWriter: true });
      const mocks: Array<ReturnType<typeof makeRichMockClient>> = [];
      let judgeCalls = 0;
      let evalSettlementCalls = 0;
      let errorNotices = 0;
      let settledNotices = 0;
      const { store } = createFakeStore();
      const manager = createManager(store, makeRichMockClient().client, {
        profileDir: dir,
        leafIdleSuspendMs: 40,
        degenerationJudgeModel: "test/judge",
        degenerationJudge: async () => {
          judgeCalls += 1;
          return { valid: false, reason: "degen", source: "judge" };
        },
        onWorkerError: () => {
          errorNotices += 1;
        },
        onTurnSettled: () => {
          settledNotices += 1;
        },
        createClient: () => {
          const mock = makeRichMockClient({ isStreaming: true });
          mocks.push(mock);
          return mock.client;
        },
        modelPriority: {
          cooldownMs: 30_000,
          preferredModel: "anthropic/claude-sonnet-4-5",
          fallbackModel: "openai/gpt-5",
          getPriorityChain: () => [],
          getProfileChains: () => ({}),
          isPreferredModel: () => true,
          isFallbackModel: () => false,
          isModelInCooldown: () => false,
          isInCooldown: () => false,
          getActiveCooldowns: () => [],
          getCooldownStatus: () => ({ active: false, model: "", fallbackModel: "", remainingMs: 0 }),
          clearCooldown: () => {},
          selectDefaultModel: () => ({}),
          clampThinkingLevel: (l) => l,
          recordError: () => ({ triggered: false }),
          recordManualFallback: () => ({ triggered: false }),
          shouldRecoverToPreferred: () => undefined,
          evaluateTurnSettlement: () => {
            evalSettlementCalls += 1;
            return { action: "hold_and_retry", retryMode: "same_model", reason: "soft_reject_empty_turn" };
          },
          resolveThinkingDowngradeOnError: () => "low",
          resolveInPlaceRetryOnError: () => ({ delayMs: 0, maxRetries: 2 }),
        },
      });
      manager.setStopController(stopWriter);

      await manager.bind({ name: "worker-x", cwd: dir, sessionFile: join(dir, "x.jsonl") });
      const mock = mocks[0]!;
      await manager.dispatch({ taskId: "T-X", worker: "worker-x", goal: "work", acceptance: ["ok"] });

      await manager.requestStop("soft");
      assert.equal(store.getWorker("worker-x")?.stoppedWaiting?.mode, "soft");

      // Emit an error + empty turn + agent_settled -> must short-circuit before ALL recovery hooks.
      mock.emit({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "HTTP 500 upstream error",
          content: [],
          timestamp: Date.now(),
        },
      } as unknown as JsonAgentSessionEvent);
      mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
      await wait(120);

      assert.equal(judgeCalls, 0, "degeneration judge must not run while stoppedWaiting");
      assert.equal(evalSettlementCalls, 0, "evaluateTurnSettlement must not run while stoppedWaiting");
      assert.equal(errorNotices, 0, "onWorkerError must not fire while stoppedWaiting");
      assert.equal(settledNotices, 0, "onTurnSettled must not fire while stoppedWaiting");
      assert.equal(store.getWorker("worker-x")?.status, "idle", "worker parks quietly in idle");
      assert.equal(store.getTask("T-X")?.status, "RUNNING", "task stays non-terminal RUNNING");
      assert.equal(store.getWorker("worker-x")?.stoppedWaiting?.mode, "soft");

      // 3m leaf idle auto-suspend exemption (leafIdleSuspendMs is 40ms here).
      await wait(120);
      assert.equal(store.getWorker("worker-x")?.status, "idle", "must NOT auto-suspend while stoppedWaiting");
      assert.equal(store.getWorker("worker-x")?.lifecycle ?? "active", "active");

      // reconcilePendingIdleTree must NOT converge a stoppedWaiting node's task.
      store.updateWorker("worker-x", { status: "pending_idle" });
      const rec = manager.reconcilePendingIdleTree();
      assert.equal(rec.converged.includes("worker-x"), false);
      assert.equal(store.getTask("T-X")?.status, "RUNNING");

      // delegation-bg-state entry with 0 active jobs must NOT converge task while stoppedWaiting.
      mock.emit({
        type: "entry_appended",
        entry: { customType: "delegation-bg-state", data: { activeJobs: [] } },
      } as unknown as JsonAgentSessionEvent);
      assert.equal(store.getTask("T-X")?.status, "RUNNING");

      // Mis-dispatch rejected with clear guidance.
      store.updateWorker("worker-x", { status: "idle" });
      await assert.rejects(
        () => manager.dispatch({ taskId: "T-NEW", worker: "worker-x", goal: "dup", acceptance: ["ok"] }),
        /stopped-waiting.*task_steer.*direct-steer.*\/stop clear/i,
      );

      // direct-steer allowed on idle + stoppedWaiting and auto-clears overlay & stop-gate file.
      mock.setState({ isStreaming: false });
      await manager.directSteer("worker-x", "resume now");
      assert.equal(store.getWorker("worker-x")?.stoppedWaiting, undefined);
      assert.equal(stopWriter.isWorkerStopped("worker-x"), false);

      // task_steer also clears overlay & stop-gate file.
      await manager.requestStop("force");
      assert.equal(stopWriter.isWorkerForceStopped("worker-x"), true);
      await manager.steer("T-X", "keep going");
      assert.equal(store.getWorker("worker-x")?.stoppedWaiting, undefined);
      assert.equal(stopWriter.isWorkerStopped("worker-x"), false);

      // task_abort clears overlay & stop-gate file and aborts task.
      await manager.requestStop("force");
      assert.equal(stopWriter.isWorkerForceStopped("worker-x"), true);
      await manager.abort("T-X", { reason: "done" });
      assert.equal(store.getWorker("worker-x")?.stoppedWaiting, undefined);
      assert.equal(stopWriter.isWorkerStopped("worker-x"), false);
      assert.equal(store.getTask("T-X")?.status, "ABORTED");

      // worker_unbind clears overlay & stop-gate file.
      await manager.dispatch({ taskId: "T-Y", worker: "worker-x", goal: "work 2", acceptance: ["ok"] });
      await manager.requestStop("soft");
      assert.equal(stopWriter.isWorkerStopped("worker-x"), true);
      await manager.unbind("worker-x", { mode: "suspend" });
      assert.equal(store.getWorker("worker-x")?.stoppedWaiting, undefined);
      assert.equal(stopWriter.isWorkerStopped("worker-x"), false);

      stopWriter.dispose();
      await manager.stopAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exempts resident:true (generic profile id), housekeepingWorkers, and preserves waiting_ask_tool", async () => {
    const dir = makeTempDir("m104b-exempt-");
    const stopFile = join(dir, "stw-stop.json");
    try {
      const stopWriter = new StwStopController({ stopFile, isWriter: true });
      const mocks: Array<ReturnType<typeof makeRichMockClient>> = [];
      const { store } = createFakeStore();
      const policy = createSyntheticModePolicy({ profileDir: dir });
      policy.topology.profiles.monitor = {
        id: "monitor",
        tools: ["read"],
        resident: true,
        residentDefaultName: "watch-node",
        canSpawnChildren: false,
      };
      const manager = createManager(store, makeRichMockClient().client, {
        profileDir: dir,
        topology: policy.topology,
        createClient: () => {
          const mock = makeRichMockClient({ isStreaming: true });
          mocks.push(mock);
          return mock.client;
        },
      });
      manager.setStopController(stopWriter);

      await manager.bind({ name: "watch-node", profile: "monitor", cwd: dir, sessionFile: join(dir, "r.jsonl") });
      await manager.bind({ name: "ask-worker", cwd: dir, sessionFile: join(dir, "a.jsonl") });
      await manager.bind({ name: "hk-worker", cwd: dir, sessionFile: join(dir, "h.jsonl") });
      const mockAsk = mocks[1]!;
      const mockHk = mocks[2]!;
      mockHk.setState({ isStreaming: false });

      await manager.dispatch({ taskId: "T-ASK", worker: "ask-worker", goal: "ask", acceptance: ["ok"] });
      mockAsk.emit({
        type: "extension_ui_request",
        id: "req-1",
        method: "select",
        title: "[ask_user] choose one?",
        options: ["a", "b"],
      } as unknown as JsonAgentSessionEvent);
      assert.equal(store.getWorker("ask-worker")?.status, "waiting_ask_tool");

      // Mark hk-worker as idle then launch a silent t1 housekeeping turn.
      store.updateWorker("hk-worker", { status: "idle" });
      await manager.contextGuidance(manager.getRootActor(), "hk-worker", { note: "tidy", wakeIdle: true });
      assert.equal(store.getWorker("hk-worker")?.status, "waiting_llm");

      const res = await manager.requestStop("force");
      assert.ok(res.skipped.some((s) => s.includes("watch-node") && s.includes("resident")));
      assert.ok(res.skipped.some((s) => s.includes("ask-worker") && s.includes("waiting_ask_tool")));
      assert.ok(res.skipped.some((s) => s.includes("hk-worker") && s.includes("housekeeping")));
      assert.equal(manager.getPendingAsks("ask-worker").length, 1, "pending ask must NOT be cancelled");
      assert.equal(store.getWorker("watch-node")?.stoppedWaiting, undefined);
      assert.equal(store.getWorker("hk-worker")?.stoppedWaiting, undefined);

      stopWriter.dispose();
      await manager.stopAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders stopping / stopped-waiting badges and banners in TUI while preserving writable Focusable contracts and 0 new DECSET", () => {
    const entries: DelegationPanelData["workers"] = [
      {
        binding: {
          name: "w-stopping",
          cwd: "/tmp",
          cliPath: "cli.js",
          profileDir: "/tmp",
          tools: [],
          backend: "pi-rpc",
          profile: "worker",
          status: "running_tool",
          children: [],
          boundAt: 1,
          lastSeen: 1,
          stateUpdatedAt: 1,
          stoppedWaiting: { mode: "soft", requestedAt: 10 },
        },
        live: { worker: "w-stopping", activity: "stopping", updatedAt: 1, lines: [] },
      },
      {
        binding: {
          name: "w-parked",
          cwd: "/tmp",
          cliPath: "cli.js",
          profileDir: "/tmp",
          tools: [],
          backend: "agy-cli",
          profile: "worker",
          status: "idle",
          children: [],
          boundAt: 1,
          lastSeen: 1,
          stateUpdatedAt: 1,
          stoppedWaiting: { mode: "force", requestedAt: 20, pendingDeliveryAfterUnfreeze: true },
        },
        live: { worker: "w-parked", activity: "stopped-waiting", updatedAt: 1, lines: [] },
      },
    ];

    const { rows } = buildVisibleTreeRows(entries, "root");
    assert.equal(rows.find((r) => r.name === "w-stopping")?.badgeLabel, "stopping");
    assert.equal(rows.find((r) => r.name === "w-parked")?.badgeLabel, "stopped-waiting");
    assert.equal(canDirectSteerEntry(entries[1]!).allowed, true, "stoppedWaiting idle allows direct-steer");
    const banner = formatStopBanner(entries)!;
    assert.match(banner, /STOPPED-WAITING: 2 node\(s\)/);
    assert.match(banner, /1 stopping/);
    assert.match(banner, /1 parked/);
    assert.match(banner, /1 queued for \/unfreeze/);

    const data: DelegationPanelData = {
      summary: {
        enabled: true,
        epoch: 1,
        deleted: false,
        active: 1,
        pendingIdle: 0,
        completeIdle: 1,
        ready: 0,
        offline: 0,
        error: 0,
        totalWorkers: 2,
      },
      workers: entries,
      expanded: true,
      tailLines: 3,
      maxVisibleRows: 6,
      rootActor: "root",
      rootBusy: false,
    };

    const tui = fakeTui();
    const widget = createDelegationLiveWidget(tui, THEME, () => data, () => () => {});
    try {
      assert.equal(isFocusable(widget), true);
      const lines = widget.render(120);
      assert.ok(lines.some((l) => l.includes("STOPPED-WAITING")));
      assert.ok(lines.some((l) => l.includes("stopping")));
      assert.ok(lines.some((l) => l.includes("stopped-waiting")));
      // Zero DECSET sequences emitted.
      assert.equal(lines.join("\n").includes("\u001b[?"), false);
      // Mouse wheel on banner row is ignored (header row count includes stop banner).
      assert.equal(widget.handleMouse!({ type: "wheel", x: 0, y: 1, wheelDelta: 1 } as any), undefined);
      const desc = Object.getOwnPropertyDescriptor(widget, "focused");
      assert.equal(typeof desc?.set, "function");
    } finally {
      widget.dispose();
    }

    const fsOpts: SessionFullscreenOptions = {
      initialTarget: "w-parked",
      getRootActor: () => "root",
      getRootStatus: () => ({ busy: false }),
      getEntries: () => entries,
      getTreeData: () => data,
      getActiveTarget: () => "w-parked",
      setActiveTarget: () => {},
      onSwitchToRoot: () => {},
      onReturnFocus: () => {},
      onDirectSteer: async (worker, instruction) => ({
        worker,
        instruction,
        at: Date.now(),
        recentLines: [],
        memoTargets: [],
        delivered: true,
      }),
      onAbort: async () => {},
      loadHistory: async () => [],
      subscribe: () => () => {},
    };
    const fsComp = createSessionFullscreenComponent(tui, THEME, () => {}, fsOpts);
    try {
      assert.equal(isFocusable(fsComp), true);
      const fsLines = fsComp.render(120);
      assert.ok(fsLines.some((l) => l.includes("Stopped-waiting (force, queued for /unfreeze)")));
      assert.equal(fsLines.join("\n").includes("\u001b[?"), false);
    } finally {
      fsComp.dispose!();
    }

    const stwStopSource = readFileSync(join(import.meta.dirname, "..", "src", "stw-stop.ts"), "utf8");
    assert.equal(stwStopSource.includes("\\x1b[?") || stwStopSource.includes("\\u001b[?"), false);
  });
});
