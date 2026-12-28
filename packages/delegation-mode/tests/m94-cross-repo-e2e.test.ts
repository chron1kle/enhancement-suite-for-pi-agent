import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

type AnyRecord = Record<string, any>;

const STG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SC_WT = process.env.PI_SELF_COMPACTION_ROOT ?? SIBLING_SELF_COMPACTION_ROOT;
const BR_WT = process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;

// M9.5 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs). Clear them before
// any test runs and restore the original values when the test process exits.
const __HOST_ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const __savedHostEnv = new Map<string, string | undefined>();
for (const __key of Object.keys(process.env)) {
  if (__key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (__HOST_ENV_PREFIXES.some((__prefix) => __key.startsWith(__prefix))) {
    __savedHostEnv.set(__key, process.env[__key]);
    delete process.env[__key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [__key, __value] of __savedHostEnv) {
    if (__value === undefined) delete process.env[__key];
    else process.env[__key] = __value;
  }
});

const load = async (root: string, rel: string): Promise<AnyRecord> =>
  (await import(pathToFileURL(join(root, rel)).href)) as AnyRecord;

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(patch)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function fakePi(): {
  pi: AnyRecord;
  tools: Map<string, AnyRecord>;
  hooks: Map<string, Array<(event: AnyRecord, ctx: AnyRecord) => any>>;
} {
  const tools = new Map<string, AnyRecord>();
  const hooks = new Map<string, Array<(event: AnyRecord, ctx: AnyRecord) => any>>();
  const pi: AnyRecord = {
    registerTool: (def: AnyRecord) => {
      tools.set(def.name, def);
    },
    registerCommand: () => {},
    on: (name: string, handler: (event: AnyRecord, ctx: AnyRecord) => any) => {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {};
    },
  };
  return { pi, tools, hooks };
}

function fakeSessionManager(id = "m94-e2e-session"): AnyRecord {
  return {
    getSessionId: () => id,
    getBranch: () => [],
    getEntries: () => [],
    getLeafId: () => null,
  };
}

function makeUser(text: string, ts = Date.now()): AnyRecord {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

function makeAssistant(content: AnyRecord[], stopReason = "toolUse", ts = Date.now()): AnyRecord {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ts,
  };
}

function makeToolCall(id: string, name: string, args: AnyRecord = {}): AnyRecord {
  return makeAssistant([{ type: "toolCall", id, name, arguments: args }], "toolUse");
}

function makeAssistantText(text: string, stopReason = "stop"): AnyRecord {
  return makeAssistant([{ type: "text", text }], stopReason);
}

function makeToolResult(toolCallId: string, toolName: string, text: string): AnyRecord {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  };
}

const tempDirs: string[] = [];
let originalMetaMemoryDir: string | undefined;
let metaMemoryDirCaptured = false;
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  if (metaMemoryDirCaptured) {
    if (originalMetaMemoryDir === undefined) delete process.env.PI_DELEGATION_META_MEMORY_DIR;
    else process.env.PI_DELEGATION_META_MEMORY_DIR = originalMetaMemoryDir;
    metaMemoryDirCaptured = false;
  }
});

async function createBridgeHarness(options: {
  wireHost?: boolean;
  ipc?: boolean;
  onBridgeEvent?: (event: AnyRecord) => any;
  onUiNotice?: (notice: AnyRecord) => AnyRecord;
  onRootSessionReport?: (notice: AnyRecord) => boolean | void;
  scheduleTimer?: (delayMs: number, onFire: () => void) => unknown;
  cancelTimer?: (handle: unknown) => void;
} = {}): Promise<AnyRecord> {
  const [bridge, stateMod, helpers, stgIndex, workerManagerMod, ipcServerMod, daemonRuntimeMod] =
    await Promise.all([
      load(BR_WT, "src/index.ts"),
      load(BR_WT, "src/state.ts"),
      load(BR_WT, "tests/helpers.ts"),
      load(STG, "src/index.ts"),
      load(BR_WT, "src/worker-manager.ts"),
      load(BR_WT, "src/ipc-server.ts"),
      load(STG, "src/daemon-runtime.ts"),
    ]);
  bridge.resetBridgeSpiRegistry();
  const buildDelegationModePolicy = stgIndex.buildDelegationModePolicy as (opts: AnyRecord) => AnyRecord;

  const root = makeTempDir("m94-cross-e2e-");
  const sessionsRoot = join(root, "sessions");
  mkdirSync(sessionsRoot, { recursive: true });
  const mainSessionFile = join(root, "main.jsonl");
  writeFileSync(mainSessionFile, "");

  const policy = buildTestPolicy({ profileDir: STG, sessionsRoot });
  policy.topology = { ...(policy.topology ?? {}), allowRootLeafWorkers: true };
  const { store, appended } = helpers.createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  store.setRootActor("proxy");

  const mocks = new Map<string, AnyRecord>();
  const parentNotices: AnyRecord[] = [];
  const advisories: Array<{ target?: string; message: string }> = [];
  const manager = new workerManagerMod.WorkerManager(store, {
    profileDir: STG,
    cliPath: "cli.js",
    defaultTools: ["read", "bash"],
    allowedWorkerTools: ["read", "bash"],
    topology: policy.topology,
    allowRootLeafWorkers: true,
    sessionsRoot,
    agyRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    createClient: (rpcOptions: AnyRecord) => {
      const args = Array.isArray(rpcOptions?.args) ? rpcOptions.args : [];
      const nameIdx = args.indexOf("--name");
      const name = nameIdx >= 0 ? String(args[nameIdx + 1]) : `worker-${mocks.size}`;
      const mock = helpers.createMockRpcClient();
      mocks.set(name, mock);
      return mock.client;
    },
    onParentNotice: (parent: string, text: string, kind: string) => {
      parentNotices.push({ parent, text, kind });
      return true;
    },
    onBridgeEvent: (event: AnyRecord) => options.onBridgeEvent?.(event),
    onUiNotice: (notice: AnyRecord) => options.onUiNotice?.(notice) ?? { delivered: true },
    onRootSessionReport: (notice: AnyRecord) => options.onRootSessionReport?.(notice),
  });
  manager.setMainSession("main", mainSessionFile);
  manager.applyPolicy(policy);

  const handleEvent = (worker: string, event: AnyRecord): void => {
    (manager as AnyRecord).handleEvent(worker, event);
  };

  let ipcServer: AnyRecord | undefined;
  let ipcUrl = "";
  if (options.ipc !== false) {
    ipcServer = new ipcServerMod.DelegationIpcServer(
      (token: string) => manager.resolveIpcCaller(token),
      (caller: string, action: string, args: AnyRecord, signal?: AbortSignal) =>
        manager.dispatchIpc(caller, action, args, signal),
    );
    ipcUrl = await ipcServer!.start();
  }

  const host: AnyRecord = {
    mountPolicy: (p: AnyRecord) => manager.applyPolicy(p),
    dispose: () => {},
    emitUiNotice: () => ({ delivered: true }),
    deliverAdvisory: (target: string, message: string) => {
      advisories.push({ target, message });
      return { ok: true };
    },
    rotateWorkerSession: (target: string, opts?: AnyRecord) =>
      manager.rotateWorkerSession(target, opts),
    listWorkers: () => manager.listWorkers(),
    switchWorkerModel: (target: string, model?: string, opts?: AnyRecord) =>
      manager.switchWorkerModel(target, model, opts),
    getWorkersHealthSnapshot: () => manager.getWorkersHealthSnapshot(),
    getWorkerHistorySlice: (target: string, query?: AnyRecord) =>
      manager.getWorkerHistorySlice(target, query),
    probeWorkerProcessActivity: (target: string) =>
      manager.probeWorkerProcessActivity(target),
  };
  if (options.wireHost !== false) {
    stgIndex.getOrCreateBridgeSpiRegistry().registerBridgeHost(host);
  }

  const runtime = daemonRuntimeMod.wireDaemonRuntime(policy, {
    stateDir: join(root, "daemon-state"),
    targetDaemonWorker: "daemon",
    scheduleTimer: options.scheduleTimer ?? (() => 0),
    cancelTimer: options.cancelTimer ?? (() => {}),
    host: () => host,
  });
  if (!metaMemoryDirCaptured) {
    originalMetaMemoryDir = process.env.PI_DELEGATION_META_MEMORY_DIR;
    metaMemoryDirCaptured = true;
  }
  process.env.PI_DELEGATION_META_MEMORY_DIR = join(root, "daemon-state", "meta-memory");

  return {
    root,
    sessionsRoot,
    mainSessionFile,
    stateDir: join(root, "daemon-state"),
    policy,
    runtime,
    bridge,
    stateMod,
    helpers,
    store,
    appended,
    manager,
    mocks,
    parentNotices,
    advisories,
    host,
    ipcServer,
    ipcUrl,
    handleEvent,
    cleanup: async () => {
      try {
        runtime.dispose();
      } catch {
        // best effort
      }
      try {
        manager.dispose();
      } catch {
        // best effort
      }
      if (ipcServer) {
        try {
          await ipcServer.stop();
        } catch {
          // best effort
        }
      }
      try {
        bridge.resetBridgeSpiRegistry();
      } catch {
        // best effort
      }
      const stgIndex = await load(STG, "src/index.ts");
      stgIndex.getOrCreateBridgeSpiRegistry().dispose?.();
      await new Promise((done) => setTimeout(done, 40));
    },
  };
}

// ---------------------------------------------------------------------------
// E2E Scenario 1: Bridge worker_history -> Self-Compaction Tier A/B/C retention
// ---------------------------------------------------------------------------

describe("M9.4 cross-repo E2E — Scenario 1: worker_history -> self-compaction retention", () => {
  it("local + IPC worker_history produce L<n> lines and tag-free [[retain]] footer; SC Tier A grace, burn-after-reading, KV byte identity, Tier B + working memory savings", async () => {
    const [sc, brTools, ipcTools, historyFormat, harness] = await Promise.all([
      load(SC_WT, "src/index.ts"),
      load(BR_WT, "src/tools.ts"),
      load(BR_WT, "src/ipc-tools.ts"),
      load(BR_WT, "src/history-format.ts"),
      createBridgeHarness(),
    ]);
    try {
      await harness.manager.bind({ name: "leaf", cwd: harness.root, profile: "worker" });

      const detailText = [
        "L1: [1] 2026-12-22T10:00:00Z (assistant) starting diagnostic",
        "L2: [2] 2026-12-22T10:00:01Z (toolResult) first important finding: exact cache key",
        "L3: [3] 2026-12-22T10:00:02Z (toolResult) second important finding: retry counter guard",
        "L4: [4] 2026-12-22T10:00:03Z (assistant) verifying adapter boundary",
        "L5: [5] 2026-12-22T10:00:04Z (toolResult) " + "padding payload for retention threshold ".repeat(8),
        "L6: [6] 2026-12-22T10:00:05Z (assistant) summary ready",
      ].join("\n");
      const expectedEntries: AnyRecord[] = [
        { index: 1, id: "e1", timestamp: "2026-12-22T10:00:00Z", role: "assistant", text: detailText, source: "rpc" },
        { index: 2, id: "e2", timestamp: "2026-12-22T10:00:06Z", role: "assistant", text: "Later history entry with additional context for list formatting.", source: "rpc" },
        { index: 3, id: "e3", timestamp: "2026-12-22T10:00:07Z", role: "toolResult", text: "Tool payload " + "detail line ".repeat(24), source: "rpc" },
        { index: 4, id: "e4", timestamp: "2026-12-22T10:00:08Z", role: "assistant", text: "Another assistant entry " + "with extra context ".repeat(20), source: "rpc" },
      ];
      harness.manager.history = async (_worker: string, query: AnyRecord = {}) => {
        if (typeof query.entryId === "string") {
          return expectedEntries.filter((entry) => entry.id === query.entryId || String(entry.index) === query.entryId);
        }
        return expectedEntries.slice();
      };

      const localPi = fakePi();
      brTools.registerDelegationTools(localPi.pi, harness.manager, {
        isEnabled: () => true,
        enter: async () => {},
        exit: async () => {},
        remove: async () => {},
        status: async () => ["ok"],
        gc: async () => ({ workers: [], tasks: [], files: [], groups: { removed: [] } }),
        getWorkerNames: () => ["leaf"],
      });
      const localTool = localPi.tools.get("worker_history");
      assert.ok(localTool, "real local worker_history tool must be registered");

      const detail = await localTool.execute("call_local_detail", { worker: "leaf", entryId: "1" });
      const detailOut = String(detail.content[0].text);
      assert.match(detailOut, /L1: \[1\]/, "single entry must preserve physical lines with L<n>: prefix");
      assert.match(detailOut, /L6: \[6\]/, "all physical lines must be numbered");
      assert.match(
        detailOut,
        /\[\[retain: worker_history \| items=entryId=1 \| lines=L1-L6 \| note=[^\]]+\]\]/,
        "long single-entry output must get square-bracket retain footer",
      );
      assert.equal(/<[a-zA-Z_][^>]*>/.test(detailOut), false, "zero XML tags in retention output");
      const lastLine = detailOut.split("\n").at(-1) ?? "";
      assert.ok(
        lastLine.startsWith("Hint: ") || lastLine === detail.details.retainFooter,
        "last line is either the P1-B Hint footer or the legacy bare retain directive",
      );
      assert.ok(
        lastLine.includes(detail.details.retainFooter),
        "last line must carry the exact retainFooter directive",
      );

      const list = await localTool.execute("call_local_list", { worker: "leaf", limit: 50 });
      const listOut = String(list.content[0].text);
      assert.match(listOut, /\[\[retain: worker_history \| items=worker=leaf:limit=50 \| lines=L1-L4 \| note=/);
      assert.equal(/<[a-zA-Z_][^>]*>/.test(listOut), false);

      // Real IPC worker_history over local HTTP, exercising the same history-format helper.
      let ipcRequests = 0;
      const server = createServer((req, res) => {
        ipcRequests++;
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const args = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AnyRecord;
          const entries = typeof args.entryId === "string"
            ? expectedEntries.filter((e) => e.id === args.entryId || String(e.index) === args.entryId)
            : expectedEntries.slice();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            result: {
              entries,
              totalCount: entries.length,
              matchedCount: entries.length,
              hasMore: false,
              truncated: false,
            },
          }));
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const ipcPi = fakePi();
        ipcTools.registerIpcTools(ipcPi.pi, {
          url: `http://127.0.0.1:${port}`,
          token: "test-token",
          workerName: "leaf",
          profile: "worker",
          allowedTools: ["worker_history"],
        });
        const ipcTool = ipcPi.tools.get("worker_history");
        assert.ok(ipcTool, "real IPC worker_history tool must be registered");
        const ipcDetail = await ipcTool.execute("call_ipc_detail", { worker: "leaf", entryId: "1" });
        assert.equal(ipcRequests, 1);
        assert.equal(String(ipcDetail.content[0].text), detailOut, "IPC and local tools must format identically");
        assert.equal(ipcDetail.details.retainFooter, detail.details.retainFooter);
      } finally {
        await new Promise<void>((done) => server.close(() => done()));
      }

      // The real footer numbers the single entry L1-L6; use an explicit L2-L3 retain directive
      // to prove exact-line survival and burning of the remaining lines.
      const directiveText = "retain: worker_history | items=entryId=1 | lines=L2-L3 | note=key facts";
      assert.equal(sc.parseRetainDirectives(`[[${directiveText}]]`).length, 1);
      const payloadText = detailOut;

      // 1-hop grace: assistant issues another toolCall without visible text -> keep full toolResult.
      const graceMessages = [
        makeUser("Inspect the worker history"),
        makeToolCall("call_wh", "worker_history", { worker: "leaf", entryId: "1" }),
        makeToolResult("call_wh", "worker_history", payloadText),
        makeToolCall("call_next", "read", { path: "check" }),
      ];
      sc.clearRetentionKvCache("scenario1");
      const grace = sc.applyToolRetention(graceMessages as any[], { sessionKey: "scenario1" });
      assert.equal(grace.appliedCount, 0, "Tier A grace keeps result on the immediately following tool-only turn");
      assert.equal(String((grace.messages[2] as AnyRecord).content[0].text), payloadText);

      // Burn-after-reading: visible assistant directive collapses with exact retained lines.
      const readMessages = [
        ...graceMessages.slice(0, 3),
        makeAssistantText(`Reviewed history.\n[[${directiveText}]]`),
        makeUser("Continue with the next step"),
      ];
      const burned = sc.applyToolRetention(readMessages as any[], { sessionKey: "scenario1" });
      assert.equal(burned.appliedCount, 1);
      assert.ok(burned.savedTokensTotal > 0, "Tier A retention must save working-memory tokens");
      const retainedText = String((burned.messages[2] as AnyRecord).content[0].text);
      const expectedSnippets = sc.extractLineSnippets(payloadText, sc.parseLineRanges("L2-L3"));
      assert.ok(retainedText.includes(expectedSnippets), "exact retained lines L2-L3 must survive");
      assert.equal(retainedText.includes("L4: [4]"), false, "non-retained lines must be burned");
      assert.match(retainedText, /\[ToolResult retained \(Tier A: worker_history/);

      // KV-cache byte identity on later hops with identical sessionKey + toolCallId.
      const laterHop = sc.applyToolRetention(
        [...readMessages, makeAssistantText("Still working"), makeUser("Next hop")] as any[],
        { sessionKey: "scenario1" },
      );
      assert.equal(String((laterHop.messages[2] as AnyRecord).content[0].text), retainedText);
      assert.equal(
        sc.getRetentionKvCacheKey("scenario1", "call_wh"),
        "scenario1:call_wh",
      );

      // PI_SELF_COMPACTION_DISABLED=1: ONLY the lightweight context hook is registered.
      withEnv({ PI_SELF_COMPACTION_DISABLED: "1" }, () => {
        sc.clearRetentionKvCache("scenario1-disabled");
        const disabledPi = fakePi();
        sc.createSelfCompactionExtension()(disabledPi.pi as any);
        assert.equal(disabledPi.tools.size, 0, "disabled mode must register zero tools");
        assert.equal((disabledPi.hooks.get("context") ?? []).length, 1);
        const ctxHook = disabledPi.hooks.get("context")![0]!;
        const result = ctxHook(
          { messages: readMessages },
          { sessionManager: fakeSessionManager("scenario1-disabled") },
        );
        assert.ok(result, "disabled-mode context hook must apply tool retention");
        assert.equal(
          String((result.messages[2] as AnyRecord).content[0].text),
          retainedText,
          "disabled mode must collapse with the same retained lines",
        );
      });

      // M9.7: Tier B abolished; >8000-char regular `read` output stays verbatim
      // in both the open turn and the settled turn (0 collapses, 0 injected reminders).
      const bigText = Array.from({ length: 220 }, (_, i) => `line ${i + 1}: ` + "x".repeat(40)).join("\n");
      assert.ok(bigText.length > 8000);
      sc.clearRetentionKvCache("scenario1-tierb");
      const openTurn = [
        makeUser("Read the large file"),
        makeToolCall("call_read", "read", { path: "big" }),
        makeToolResult("call_read", "read", bigText),
        makeAssistantText("Working on the file...", "toolUse"),
      ];
      const openResult = sc.applyToolRetention(openTurn as any[], { sessionKey: "scenario1-tierb" });
      assert.equal(openResult.appliedCount, 0, "M9.7 open turn regular read must stay verbatim");
      assert.equal(String((openResult.messages[2] as AnyRecord).content[0].text), bigText);
      assert.equal((openResult as AnyRecord).injectedReminder, undefined, "M9.7 injects zero reminder");

      const settledTurn = [
        ...openTurn.slice(0, 3),
        makeAssistantText("Finished reading."),
        makeUser("Now summarize"),
      ];
      const settledResult = sc.applyToolRetention(settledTurn as any[], { sessionKey: "scenario1-tierb" });
      assert.equal(settledResult.appliedCount, 0, "M9.7 settled turn regular read must stay verbatim");
      assert.equal(settledResult.savedTokensTotal, 0);
      assert.equal(String((settledResult.messages[2] as AnyRecord).content[0].text), bigText);
      assert.equal((settledResult as AnyRecord).injectedReminder, undefined, "M9.7 injects zero reminder after settle");
    } finally {
      await harness.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// E2E Scenario 2: real BridgeHost <-> Staging DaemonPulseEngine metric watches
// ---------------------------------------------------------------------------

describe("M9.4 cross-repo E2E — Scenario 2: BridgeHost <-> DaemonPulseEngine", () => {
  it("zero-token auto-recovery succeeds on pi-rpc stall and writes [Auto-Metric] + metrics events", async () => {
    const [harness] = await Promise.all([
      createBridgeHarness(),
    ]);
    try {
      const engine = harness.runtime.getPulseEngine();
      assert.ok(engine, "real wired pulse engine must exist");
      const now = Date.now();

      await harness.manager.bind({ name: "leaf", cwd: harness.root, profile: "worker" });
      await harness.manager.dispatch({
        taskId: "E2E-METRIC-1",
        worker: "leaf",
        goal: "Stall on a slow tool",
        acceptance: ["done"],
        replyTo: "proxy",
      });
      harness.handleEvent("leaf", { type: "agent_start" });
      harness.handleEvent("leaf", { type: "turn_start" });
      harness.handleEvent("leaf", { type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: {} });

      const before = harness.host.getWorkersHealthSnapshot();
      const leafBefore = before.find((w: AnyRecord) => w.name === "leaf");
      assert.ok(leafBefore, "real BridgeHost must expose bound worker health");
      assert.equal(typeof leafBefore.statusEnteredAt, "number", "real status transition sets statusEnteredAt");
      assert.equal(leafBefore.activeToolCount, 1, "tool_execution_start must be tracked by the real bridge");
      assert.equal(leafBefore.oldestActiveTool.toolName, "read");
      assert.equal(leafBefore.status, "running_tool");
      const promptsBeforeWatch = harness.mocks.get("leaf")?.promptCalls.length ?? 0;

      const registered = engine.onPolicyAction({
        worker: "daemon",
        profile: "daemon",
        action: "daemon_triggers",
        payload: {
          action: "add_metric_watch",
          id: "stall-recovery",
          metric: "tool_dwell_sec",
          op: ">=",
          threshold: 0,
          targetWorker: "leaf",
          targetStatus: ["running_tool"],
          wakeDaemon: "never",
          autoActions: [
            { type: "switch_model", model: "example-provider/alt-model", reason: "metric_watch:tool_dwell_sec", interrupt: true, recover: true },
            { type: "prefetch_history", limit: 20, tail: true },
            { type: "record_observation", category: "metric", summary: "tool dwell on {worker}: {metric}={value}" },
          ],
        },
      });
      assert.equal(registered.ok, true, JSON.stringify(registered));
      assert.equal(registered.metricWatch.id, "stall-recovery");

      const readMetricsEvents = (): AnyRecord[] => {
        const file = join(harness.stateDir, "metrics.jsonl");
        if (!existsSync(file)) return [];
        return readFileSync(file, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line) as AnyRecord);
      };
      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 1, "stalled pi-rpc worker must trigger the metric watch");
      const allEvents = readMetricsEvents();
      assert.equal(allEvents.filter((event) => event.type === "pulse_wakeup_delivered").length, 0,
        "wakeDaemon: never must not wake the Daemon LLM");
      const triggered = allEvents.find((event) => event.type === "metric_watch_triggered");
      assert.ok(triggered, "real metrics.jsonl must receive metric_watch_triggered");
      assert.equal(triggered.wokeDaemon, false);
      assert.equal(triggered.actionErrors.length, 0, JSON.stringify(triggered.actionErrors));
      assert.equal(triggered.actions[0].type, "switch_model");
      assert.equal(triggered.actions[1].type, "prefetch_history");
      assert.equal(triggered.actions[2].type, "record_observation");

      const setModelCalls = harness.mocks.get("leaf")?.setModelCalls ?? [];
      assert.ok(setModelCalls.length > 0, "auto switch_model must reach the real RPC adapter");
      const healthAfter = harness.host.getWorkersHealthSnapshot().find((w: AnyRecord) => w.name === "leaf");
      assert.ok(healthAfter && typeof healthAfter.statusDwellMs === "number");

      const pulseMemory = join(harness.stateDir, "pulse-memory.json");
      assert.equal(existsSync(pulseMemory), true);
      assert.match(readFileSync(pulseMemory, "utf8"), /\[Auto-Metric\]/);
      assert.equal(existsSync(join(harness.stateDir, "metrics.jsonl")), true);
    } finally {
      await harness.cleanup();
    }
  });

  it("agy-cli and quota-halted switch_model guards refuse auto-recovery and wakeDaemon:on_action_error escalates", async () => {
    const [pulse, harness] = await Promise.all([
      load(STG, "src/daemon-pulse.ts"),
      createBridgeHarness(),
    ]);
    try {
      const now = Date.now();
      const metrics: AnyRecord[] = [];
      const wakeDeliveries: Array<{ message: string; target?: string }> = [];
      const scheduled: Array<() => void> = [];
      const engine = new pulse.DaemonPulseEngine({
        stateDir: harness.stateDir,
        now: () => now,
        host: () => harness.host,
        deliver: (message: string, target?: string) => {
          wakeDeliveries.push({ message, target });
          return { ok: true };
        },
        metrics: (event: AnyRecord) => metrics.push(event),
        scheduleTimer: (delay: number, cb: () => void) => {
          scheduled.push(cb);
          return scheduled.length;
        },
        cancelTimer: () => {},
        debounceMs: 0,
      });

      await harness.manager.bind({ name: "root", cwd: harness.root, profile: "orchestrator" });
      await harness.manager.bind({ name: "sub", cwd: harness.root, profile: "orchestrator", parent: "root", caller: "root" });
      await harness.manager.bind({
        name: "agy-leaf",
        cwd: harness.root,
        profile: "read-only",
        backend: "agy-cli",
        parent: "sub",
        caller: "sub",
      });
      await harness.manager.bind({ name: "pi-leaf", cwd: harness.root, profile: "worker", parent: "sub", caller: "sub" });
      await harness.manager.dispatch({ taskId: "E2E-AGY", worker: "agy-leaf", goal: "agy stall", acceptance: ["done"], replyTo: "root" });
      await harness.manager.dispatch({ taskId: "E2E-QUOTA", worker: "pi-leaf", goal: "quota stall", acceptance: ["done"], replyTo: "root" });
      harness.handleEvent("agy-leaf", { type: "agent_start" });
      harness.handleEvent("agy-leaf", { type: "turn_start" });
      harness.handleEvent("pi-leaf", { type: "agent_start" });
      harness.handleEvent("pi-leaf", { type: "turn_start" });

      // Real bridge refuses agy-cli switches outright.
      await assert.rejects(
        () => harness.manager.switchWorkerModel("agy-leaf", "any-model", { reason: "e2e" }),
        /does not support setModel/,
      );

      // Real bridge snapshot is wrapped with the policy-side quota-halt signal for the quota watch,
      // and the real manager itself rejects automatic recovery while quota-halted.
      (harness.manager as AnyRecord).quotaHaltedByWorker.set("pi-leaf", "[QUOTA_EXHAUSTED_HALTED]");
      const baseHealth = harness.host.getWorkersHealthSnapshot.bind(harness.host);
      harness.host.getWorkersHealthSnapshot = () =>
        baseHealth().map((w: AnyRecord) =>
          w.name === "pi-leaf" ? { ...w, quotaHalted: true, model: "example-provider/free-model" } : w,
        );
      await assert.rejects(
        () => harness.manager.switchWorkerModel("pi-leaf", undefined, { recover: true }),
        /quota-halted/,
      );

      for (const [id, target] of [["agy-guard", "agy-leaf"], ["quota-guard", "pi-leaf"]] as const) {
        const result = engine.onPolicyAction({
          worker: "daemon",
          profile: "daemon",
          action: "daemon_triggers",
          payload: {
            action: "add_metric_watch",
            id,
            metric: "status_dwell_sec",
            op: ">=",
            threshold: 0,
            targetWorker: target,
            wakeDaemon: "on_action_error",
            autoActions: [
              { type: "switch_model", model: "example-provider/alt-model", reason: "e2e-guard" },
              { type: "advisory_steer", message: "Inspect stalled {worker}" },
            ],
          },
        });
        assert.equal(result.ok, true, JSON.stringify(result));
      }

      const summary = await engine.sampleMetricWatches();
      assert.equal(summary.triggered, 2, JSON.stringify(summary));
      for (const cb of [...scheduled]) cb();
      const events = metrics.filter((event) => event.type === "metric_watch_triggered");
      assert.equal(events.length, 2);
      assert.deepEqual(
        events.map((event) => event.actionErrors[0]),
        ["switch_model:agy_cli_trust_exemption", "switch_model:quota_exhausted_halted"],
      );
      assert.equal(wakeDeliveries.length, 1, "coalesced inbox must wake Daemon once for both guard failures");
      assert.match(wakeDeliveries[0]!.message, /metric|agy-guard|quota-guard/);
      assert.ok(
        events.some((event) =>
          (event.actions as AnyRecord[]).some(
            (action) =>
              action.type === "advisory_steer" &&
              action.ok === true &&
              typeof action.detail === "string" &&
              action.detail.includes("routed_to_parent"),
          ),
        ),
        "advisory_steer auto-action must route to parent when target is agy-cli",
      );
      assert.match(readFileSync(join(harness.stateDir, "pulse-memory.json"), "utf8"), /\[Auto-Metric\]/);
    } finally {
      await harness.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// E2E Scenario 3: Direct-Steer turn_start report + orthogonal W/Delta timers
// ---------------------------------------------------------------------------

describe("M9.4 cross-repo E2E — Scenario 3: Direct-Steer + W/Delta", () => {
  it("turn_start report, merged settlement, abort cleanup, W continuity and streaming delta Δ reset with zero JSONL writes", async () => {
    const [sc, harness] = await Promise.all([
      load(SC_WT, "src/index.ts"),
      createBridgeHarness(),
    ]);
    try {
      await harness.manager.bind({ name: "root", cwd: harness.root, profile: "orchestrator" });
      await harness.manager.bind({ name: "leaf", cwd: harness.root, profile: "worker", parent: "root" });
      const leafClient = harness.mocks.get("leaf");
      assert.ok(leafClient, "leaf mock client must exist");
      await harness.manager.dispatch({ taskId: "E2E-TURN", worker: "leaf", goal: "Run the task", acceptance: ["done"], replyTo: "root" });

      const rootClient = harness.mocks.get("root");
      const baselineAppendCount = harness.appended.length;
      const baselineRootPrompts = rootClient?.promptCalls.length ?? 0;

      // Fresh dispatch from complete idle starts W at 0 and opens the work segment.
      const worker0 = harness.store.getWorker("leaf");
      assert.equal(worker0?.status, "waiting_llm");
      assert.equal(typeof worker0?.statusEnteredAt, "number");

      const instruction = "Please preserve the cache key and retry guard";
      const steerResult = await harness.manager.directSteer("leaf", instruction);
      assert.equal(steerResult?.ok ?? true, true);
      assert.equal((rootClient?.promptCalls.length ?? 0) - baselineRootPrompts, 0, "no immediate ancestor memo on dispatch");
      const topology = harness.manager.getTopologySnapshot("root", {});
      const leafNode = [...topology.nodes, ...topology.root].find((n: AnyRecord) => n.name === "leaf");
      assert.ok(leafNode, "topology must include leaf");
      assert.equal(leafNode.directSteerPhase, "queued", "passive topology flag must expose queued receipts");

      harness.handleEvent("leaf", { type: "message_start", message: { role: "user", content: [{ type: "text", text: `[External Direct-Steer] ${instruction}` }] } });
      harness.handleEvent("leaf", { type: "message_end", message: { role: "user", content: [{ type: "text", text: `[External Direct-Steer] ${instruction}` }] } });
      const afterPromote = harness.manager.getTopologySnapshot("root", {});
      const promoted = [...afterPromote.nodes, ...afterPromote.root].find((n: AnyRecord) => n.name === "leaf");
      assert.equal(promoted.directSteerPhase, "responding", "user message promotes receipts to consuming_turn");

      harness.handleEvent("leaf", { type: "tool_execution_start", toolCallId: "steer-tool-1", toolName: "edit", args: {} });
      harness.handleEvent("leaf", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "I will keep both invariants." }], stopReason: "toolUse" } });
      harness.handleEvent("leaf", { type: "tool_execution_end", toolCallId: "steer-tool-1", toolName: "edit", isError: false, result: { text: "ok" } });
      harness.handleEvent("leaf", { type: "turn_start" });
      await harness.helpers.waitForMicrotasks();
      await harness.helpers.waitForMicrotasks();

      const rootTexts = [
        ...(rootClient?.promptCalls ?? []).map((text: unknown) => String(text)),
        ...(rootClient?.steerCalls ?? []).map((text: unknown) => String(text)),
        ...((harness.manager as AnyRecord).pendingMemosByWorker?.get("root") ?? []).map((text: unknown) => String(text)),
        ...harness.parentNotices.map((notice: any) => String(notice.text)),
      ].join("\n");
      assert.match(rootTexts, /\[Direct-Steer First-Turn Report\]/, "next turn_start must emit the deferred first-turn report");
      assert.match(rootTexts, /Please preserve the cache key and retry guard/);
      assert.match(rootTexts, /I will keep both invariants/);
      assert.match(rootTexts, /edit/);
      assert.match(rootTexts, /entering_next_llm_turn/);
      assert.match(rootTexts, /do NOT re-send a redundant duplicate task_steer/i);
      assert.equal(rootTexts.includes("[Direct-Steer Memo]"), false);

      // W and Δ are orthogonal: streaming deltas reset Δ without moving statusEnteredAt or JSONL.
      const beforeStream = harness.store.getWorker("leaf");
      const statusEnteredAt = beforeStream?.statusEnteredAt;
      const appendedBeforeStream = harness.appended.length;
      for (const delta of ["partial one", "partial two", "partial three"]) {
        harness.handleEvent("leaf", {
          type: "message_update",
          message: { role: "assistant" },
          assistantMessageEvent: { type: "text_delta", delta, index: 0, contentIndex: 0, partial: "" },
        });
      }
      const afterStream = harness.store.getWorker("leaf");
      assert.equal(afterStream?.statusEnteredAt, statusEnteredAt, "streaming deltas must not touch statusEnteredAt");
      assert.equal(harness.appended.length, appendedBeforeStream, "streaming deltas must never append structured JSONL");
      const liveSnap = harness.manager.getLiveSnapshot("leaf", 0);
      assert.equal(typeof liveSnap.lastDeltaAt, "number", "streaming delta must refresh pure-memory lastDeltaAt");
      assert.equal(typeof liveSnap.lastActivityAt, "number");
      assert.ok(liveSnap.silenceMs === undefined || liveSnap.silenceMs < 1000, "Δ must be recent after streaming");

      // pending_idle and waiting_ask_tool keep W accumulating, then terminal idle freezes it.
      harness.handleEvent("leaf", { type: "tool_execution_start", toolCallId: "bg-1", toolName: "bg_run", args: {} });
      harness.handleEvent("leaf", {
        type: "tool_execution_end",
        toolCallId: "bg-1",
        toolName: "bg_run",
        result: { details: { activeJobs: [{ id: "bg-1", status: "running", command: "sleep 10" }] } },
        isError: false,
      });
      harness.handleEvent("leaf", { type: "agent_settled", aborted: false, stopReason: "toolUse" });
      const pending = harness.store.getWorker("leaf");
      assert.equal(pending?.status, "pending_idle");
      assert.equal(typeof pending?.accumulatedWorkMs, "number");
      assert.equal(pending?.workSegmentStartedAt !== undefined || pending?.stateUpdatedAt !== undefined, true);

      harness.handleEvent("leaf", { type: "message_start", message: { role: "user", content: [{ type: "text", text: "continue" }] } });
      harness.handleEvent("leaf", { type: "agent_start" });
      harness.handleEvent("leaf", { type: "turn_start" });
      harness.handleEvent("leaf", { type: "extension_ui_request", id: "ask-ui-1", method: "select", title: "Proceed?", options: ["yes", "no"], toolCallId: "ask-1" });
      const asking = harness.store.getWorker("leaf");
      assert.equal(asking?.status, "waiting_ask_tool");
      await harness.manager.answerAsk("leaf", { answer: "yes", requestId: "ask-ui-1" });
      const afterAnswer = harness.store.getWorker("leaf");
      assert.equal(afterAnswer?.status, "waiting_llm");
      assert.ok((afterAnswer?.accumulatedWorkMs ?? 0) >= (pending?.accumulatedWorkMs ?? 0), "W must keep accumulating within the same task");

      // Finish the bg job so the final settlement reaches complete idle.
      harness.handleEvent("leaf", {
        type: "tool_execution_end",
        toolCallId: "bg-1",
        toolName: "bg_run",
        result: { details: { activeJobs: [] } },
        isError: false,
      });
      harness.handleEvent("leaf", { type: "agent_settled", aborted: false, stopReason: "stop" });
      // The real daemon settlement hook holds the first clean 0-tool turn (withhold_and_borrow);
      // a second settlement delivers and freezes W at complete idle.
      harness.handleEvent("leaf", { type: "agent_settled", aborted: false, stopReason: "stop" });
      const settled = harness.store.getWorker("leaf");
      assert.equal(settled?.status, "idle");
      assert.equal(typeof settled?.accumulatedWorkMs, "number");
      assert.equal(settled?.workSegmentStartedAt, undefined, "complete idle must clear the open work segment");

      // Single-turn settlement merges the Direct-Steer receipt once into the ancestor notice.
      await harness.manager.dispatch({ taskId: "E2E-TURN-2", worker: "leaf", goal: "Single turn", acceptance: ["done"], replyTo: "root" });
      const mergedSteer = await harness.manager.directSteer("leaf", "single turn steer");
      assert.equal(mergedSteer?.ok ?? true, true);
      const deliveryTexts = (): string => [
        ...(rootClient?.promptCalls ?? []).map((text: unknown) => String(text)),
        ...(rootClient?.steerCalls ?? []).map((text: unknown) => String(text)),
        ...((harness.manager as AnyRecord).pendingMemosByWorker?.get("root") ?? []).map((text: unknown) => String(text)),
        ...harness.parentNotices.map((notice: any) => String(notice.text)),
      ].join("\n");
      const beforeMergeDelivery = deliveryTexts().split("[Direct-Steer First-Turn Report]").length - 1;
      harness.handleEvent("leaf", { type: "agent_settled", aborted: false, stopReason: "stop" });
      await harness.helpers.waitForMicrotasks();
      await harness.helpers.waitForMicrotasks();
      const afterMergeDelivery = deliveryTexts();
      assert.equal(
        afterMergeDelivery.split("[Direct-Steer First-Turn Report]").length - 1 - beforeMergeDelivery,
        1,
        "single-turn settlement must merge exactly one first-turn report",
      );
      assert.ok(afterMergeDelivery.includes("settled_in_first_turn"));

      // Abort clears unconsumed receipts so they never leak to a subsequent task.
      await harness.manager.dispatch({ taskId: "E2E-TURN-3", worker: "leaf", goal: "Follow-up", acceptance: ["done"], replyTo: "root" });
      const secondSteer = await harness.manager.directSteer("leaf", "abort this follow-up");
      assert.equal(secondSteer?.ok ?? true, true);
      const beforeAbort = harness.manager.getTopologySnapshot("root", {});
      const staleNode = [...beforeAbort.nodes, ...beforeAbort.root].find((n: AnyRecord) => n.name === "leaf");
      assert.equal(staleNode?.directSteerPhase, "queued");
      await harness.manager.abort("E2E-TURN-3");
      const afterAbort = harness.manager.getTopologySnapshot("root", {});
      const clearedNode = [...afterAbort.nodes, ...afterAbort.root].find((n: AnyRecord) => n.name === "leaf");
      assert.equal(clearedNode?.directSteerPhase, undefined, "abort must clear unconsumed receipts");
      assert.equal(harness.appended.length >= baselineAppendCount, true);
    } finally {
      await harness.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// E2E Scenario 5: session_report Option 1A across real BR_WT IPC/WorkerManager
//                 and STG_PI policy + DaemonPulseEngine / DaemonBridgeObserver
// ---------------------------------------------------------------------------

describe("M9.4 cross-repo E2E — Scenario 5: session_report Option 1A (BR_WT <-> STG_PI)", () => {
  it("least-privilege leaf IPC, topology red lines, parent memo/alert rate limits, and daemon 0-token memo vs 350ms coalesced alert", async () => {
    const [ipcTools, topologyMod, tuiPanel] = await Promise.all([
      load(BR_WT, "src/ipc-tools.ts"),
      load(BR_WT, "src/topology.ts"),
      load(BR_WT, "src/tui-panel.ts"),
    ]);
    const policyConfig = JSON.parse(readFileSync(join(STG, "policy.config.json"), "utf8")) as AnyRecord;
    assert.ok(policyConfig.topology.profiles.worker.tools.includes("session_report"));
    assert.ok(policyConfig.topology.profiles.orchestrator.tools.includes("session_report"));
    assert.ok(policyConfig.topology.profiles["read-only"].tools.includes("session_report"));
    assert.equal(policyConfig.topology.profiles.daemon.tools.length, 8);
    assert.equal(policyConfig.topology.profiles.daemon.tools.includes("session_report"), false);
    assert.equal(policyConfig.topology.profiles.daemon.allowedIpcActions.includes("session_report"), false);
    assert.equal(policyConfig.frontstageTools.includes("session_report"), false);

    const bridgeEvents: AnyRecord[] = [];
    const uiNotices: AnyRecord[] = [];
    const rootSessionReports: AnyRecord[] = [];
    let wiredPolicy: AnyRecord | undefined;
    const harness = await createBridgeHarness({
      scheduleTimer: (delayMs, cb) => setTimeout(cb, delayMs),
      cancelTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
      onBridgeEvent: (event) => {
        bridgeEvents.push(event);
        wiredPolicy?.onBridgeEvent?.(event);
      },
      onUiNotice: (notice) => {
        uiNotices.push(notice);
        return { delivered: true };
      },
      onRootSessionReport: (notice) => {
        rootSessionReports.push(notice);
        return true;
      },
    });
    wiredPolicy = harness.policy;
    const readMetrics = (): AnyRecord[] => {
      const file = join(harness.stateDir, "metrics.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as AnyRecord);
    };
    const readLedger = (): string[] => {
      const file = join(harness.stateDir, "pulse-memory.json");
      if (!existsSync(file)) return [];
      return (JSON.parse(readFileSync(file, "utf8")) as { ledger?: string[] }).ledger ?? [];
    };
    try {
      // Real BR_WT topology: resident daemon + depth-1 orchestrator + two depth-2 leaves.
      await harness.manager.bind({ name: "daemon", cwd: harness.root, profile: "daemon" });
      await harness.manager.bind({ name: "orch", cwd: harness.root, profile: "orchestrator" });
      await harness.manager.bind({ name: "leaf-a", cwd: harness.root, profile: "worker", parent: "orch" });
      await harness.manager.bind({ name: "leaf-b", cwd: harness.root, profile: "worker", parent: "orch" });
      harness.store.updateWorker("daemon", { status: "idle", stateUpdatedAt: Date.now() });
      harness.store.updateWorker("orch", { status: "pending_idle", stateUpdatedAt: Date.now() });
      const orchClient = harness.mocks.get("orch");
      orchClient?.setState({ isStreaming: false });
      const orchSteerCalls: string[] = [];
      if (orchClient) {
        orchClient.promptCalls.length = 0;
        orchClient.client.steer = async (text: string) => {
          orchSteerCalls.push(text);
          return "queued";
        };
      }

      // 1. Least-privilege leaf IPC: only session_report registered, no /subtree polling hook.
      const leafToken = harness.manager.issueIpcToken("leaf-a");
      const leafPi = fakePi();
      ipcTools.registerIpcTools(leafPi.pi, {
        url: harness.ipcUrl,
        token: leafToken,
        workerName: "leaf-a",
        profile: "worker",
        allowedTools: policyConfig.topology.profiles.worker.tools,
        allowedActions: ["session_report"],
      });
      assert.deepEqual([...leafPi.tools.keys()], ["session_report"]);
      assert.equal((leafPi.hooks.get("context") ?? []).length, 0,
        "session_report-only leaf must not poll /subtree or inject [Subtree Topology Status]");
      const srTool = leafPi.tools.get("session_report")!;
      const receiptOf = (result: AnyRecord): AnyRecord => (result.details?.result ?? {}) as AnyRecord;
      const rawPost = async (action: string, args: AnyRecord = {}): Promise<{ status: number; body: AnyRecord }> => {
        const res = await fetch(`${harness.ipcUrl}/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${leafToken}` },
          body: JSON.stringify(args),
        });
        return { status: res.status, body: (await res.json()) as AnyRecord };
      };
      assert.equal((await rawPost("bind", { name: "evil" })).status, 403, "leaf /bind must be 403");
      assert.equal((await rawPost("status")).status, 403, "leaf /status must be 403");
      assert.equal((await rawPost("delegate")).status, 403, "leaf /delegate must be 403");

      // 2. Topology addressing red lines over real loopback HTTP IPC.
      const bypass = await srTool.execute("sr-bypass", { target: "proxy", message: "bypass" });
      assert.equal(bypass.isError, true);
      assert.match(String(bypass.content[0].text), /Cross-level|403/);
      const p2p = await srTool.execute("sr-p2p", { target: "leaf-b", message: "p2p" });
      assert.equal(p2p.isError, true);
      assert.match(String(p2p.content[0].text), /Topology violation|403/);

      // 3. Parent memo vs alert + 60s cooldown / 5-per-task cap / quota reset (Option 1A).
      await harness.manager.dispatch({
        taskId: "T-SR-1",
        worker: "leaf-a",
        goal: "Multi-phase implementation",
        acceptance: ["done"],
        replyTo: "orch",
      });
      const memo = await srTool.execute("sr-memo", {
        target: "parent",
        mode: "memo",
        category: "progress_milestone",
        message: "Phase A parsed",
      });
      assert.equal(memo.isError, undefined, String(memo.content[0].text));
      assert.equal(receiptOf(memo).deliveryChannel, "pending_memo");
      assert.equal(receiptOf(memo).effectiveMode, "memo");
      assert.equal(orchClient?.promptCalls.length ?? 0, 0, "memo must not wake dormant parent");
      assert.equal(orchSteerCalls.length, 0, "memo must not steer parent");
      const pending = harness.manager.getTopologySnapshot("orch", { acknowledgeMemos: false }).pendingMemos as string[];
      assert.ok(pending.some((line) =>
        line.includes("[Session Report]") &&
        line.includes("from=leaf-a") &&
        line.includes("mode=memo") &&
        line.includes("category=progress_milestone") &&
        /status=\S+/.test(line) &&
        line.includes("task=T-SR-1") &&
        line.includes("Phase A parsed"),
      ), `pendingMemos must carry the structured [Session Report] header: ${pending.join("\n")}`);
      const blocks = tuiPanel.buildInspectBlocks(
        [],
        ["↳ [Session Report -> orch] (memo/progress_milestone) Phase A parsed"],
      );
      assert.ok(blocks.some((block: AnyRecord) => block.kind === "session_report"),
        "live [Session Report] line must classify as session_report inspect block");

      const alert = await srTool.execute("sr-alert-1", {
        target: "parent",
        mode: "alert",
        category: "contract_drift",
        message: "Schema v2 detected",
      });
      assert.equal(receiptOf(alert).effectiveMode, "alert");
      assert.equal(receiptOf(alert).deliveryChannel, "wake");
      assert.equal(orchClient?.promptCalls.length ?? 0, 1, "alert must wake dormant pending_idle parent");
      assert.ok((orchClient?.promptCalls ?? []).some((text: unknown) =>
        String(text).includes("[Session Report]") &&
        String(text).includes("mode=alert") &&
        String(text).includes("category=contract_drift") &&
        String(text).includes("Schema v2 detected"),
      ));

      const immediateSecond = await srTool.execute("sr-alert-2", {
        target: "parent",
        mode: "alert",
        category: "risk_warning",
        message: "Immediate second alert",
      });
      assert.equal(immediateSecond.isError, undefined, "rate-limited alert must soft-downgrade, not throw");
      assert.equal(receiptOf(immediateSecond).effectiveMode, "memo");
      assert.equal(receiptOf(immediateSecond).rateLimited, true);
      assert.match(String(receiptOf(immediateSecond).rateLimitReason), /parent_alert_cooldown_active/);
      assert.equal(orchClient?.promptCalls.length ?? 0, 1, "cooldown downgrade causes 0 extra wakeups");

      const originalNow = Date.now;
      let fakeNow = originalNow() + 120_000;
      Date.now = () => fakeNow;
      try {
        for (let i = 2; i <= 5; i += 1) {
          fakeNow += 60_000;
          const withinQuota = await srTool.execute(`sr-alert-${i}`, {
            target: "parent",
            mode: "alert",
            message: `Alert ${i}`,
          });
          assert.equal(receiptOf(withinQuota).effectiveMode, "alert", `alert ${i}/5 within quota`);
        }
        fakeNow += 60_000;
        const capped = await srTool.execute("sr-alert-6", {
          target: "parent",
          mode: "alert",
          message: "6th alert",
        });
        assert.equal(receiptOf(capped).effectiveMode, "memo", "6th alert hits 5/task cap");
        assert.equal(receiptOf(capped).rateLimited, true);
        assert.match(String(receiptOf(capped).rateLimitReason), /parent_alert_task_cap_exceeded\(5\/task\)/);

        harness.store.setTaskStatus("T-SR-1", "SETTLED");
        harness.store.updateWorker("leaf-a", { status: "idle", stateUpdatedAt: fakeNow });
        await harness.manager.dispatch({
          taskId: "T-SR-2",
          worker: "leaf-a",
          goal: "Fresh task resets quota",
          acceptance: ["done"],
          replyTo: "orch",
        });
        fakeNow += 60_000;
        const reset = await srTool.execute("sr-alert-reset", {
          target: "parent",
          mode: "alert",
          message: "Alert on fresh task",
        });
        assert.equal(receiptOf(reset).effectiveMode, "alert", "new delegate_task resets alert quota");
      } finally {
        Date.now = originalNow;
      }

      // Depth-1 orch -> parent (proxy): memo -> root_memo + onUiNotice, 0 onRootSessionReport.
      const noticesBefore = uiNotices.length;
      const rootAlertsBefore = rootSessionReports.length;
      const orchMemo = await harness.manager.dispatchIpc("orch", "session_report", {
        target: "parent",
        mode: "memo",
        message: "Top milestone",
      }) as AnyRecord;
      assert.equal(orchMemo.deliveryChannel, "root_memo");
      assert.equal(uiNotices.length, noticesBefore + 1);
      assert.equal(uiNotices.at(-1)?.title, "Session Report: orch");
      assert.equal(uiNotices.at(-1)?.details?.effectiveMode, "memo");
      assert.equal(rootSessionReports.length, rootAlertsBefore, "root memo must not wake the root turn");
      assert.match(topologyMod.formatProxyControlSnapshot(harness.manager.getProxyControlSnapshotInput()), /recentSessionReports/);
      const orchAlert = await harness.manager.dispatchIpc("orch", "session_report", {
        target: "parent",
        mode: "alert",
        message: "Top urgent alert",
      }) as AnyRecord;
      assert.equal(orchAlert.deliveryChannel, "root_alert");
      assert.equal(rootSessionReports.length, rootAlertsBefore + 1, "root alert triggers onRootSessionReport");

      // 4. Daemon memo (0-token ledger + metrics, 0 wakeups, 0 L1 patrols).
      const daemonMemo = await srTool.execute("sr-daemon-memo", {
        target: "daemon",
        mode: "memo",
        category: "monitor_ack",
        message: "Healthy, compiling bundle",
      });
      assert.equal(receiptOf(daemonMemo).effectiveMode, "memo");
      assert.equal(receiptOf(daemonMemo).deliveryChannel, "resident_event");
      assert.equal(receiptOf(daemonMemo).target, "daemon");
      const bridgeMemo = bridgeEvents.find((event) =>
        event.type === "session_report" && event.target === "daemon" && event.reportMode === "memo");
      assert.ok(bridgeMemo, "real BR_WT BridgeEvent(type=session_report) must reach STG_PI");
      assert.equal(bridgeMemo.worker, "leaf-a");
      assert.equal(bridgeMemo.profile, "worker");
      assert.equal(bridgeMemo.category, "monitor_ack");
      assert.equal(bridgeMemo.taskId, "T-SR-2");
      assert.ok(readLedger().some((line) =>
        line.includes("[SessionReport] mode=memo") &&
        line.includes("from=leaf-a") &&
        line.includes("category=monitor_ack") &&
        line.includes("task=T-SR-2") &&
        line.includes("Healthy, compiling bundle"),
      ), `pulse-memory.json ledger must contain [SessionReport] memo: ${readLedger().join("\n")}`);
      assert.ok(readMetrics().some((event) =>
        event.type === "pulse_session_report_memo" &&
        event.worker === "leaf-a" &&
        event.target === "daemon" &&
        event.reportMode === "memo" &&
        event.category === "monitor_ack" &&
        event.taskId === "T-SR-2",
      ));
      assert.equal(harness.advisories.length, 0, "memo must cause 0 Daemon LLM wakeups");
      assert.equal(readMetrics().filter((event) => event.type === "pulse_wakeup_delivered").length, 0);
      assert.equal(readMetrics().filter((event) => event.type === "l1_patrol").length, 0,
        "session_report must not inflate DaemonBridgeObserver L1 patrol");

      // 5. Daemon alert (350ms coalesced [report:...] wakeup).
      await srTool.execute("sr-daemon-alert", {
        target: "daemon",
        mode: "alert",
        category: "monitor_request",
        message: "Watch build output for OOM",
      });
      const siblingAlert = await harness.manager.dispatchIpc("leaf-b", "session_report", {
        target: "daemon",
        mode: "alert",
        category: "monitor_request",
        message: "Watch OOM in leaf-b",
      }) as AnyRecord;
      assert.equal(siblingAlert.deliveryChannel, "resident_event");
      await new Promise((done) => setTimeout(done, 420));
      const metricsAfterAlert = readMetrics();
      assert.ok(metricsAfterAlert.some((event) =>
        event.type === "pulse_session_report_alert" &&
        event.worker === "leaf-a" &&
        event.category === "monitor_request",
      ));
      assert.equal(metricsAfterAlert.filter((event) => event.type === "pulse_wakeup_delivered").length, 1,
        "multiple alerts within 350ms must coalesce into a single wakeup");
      assert.equal(harness.advisories.length, 1);
      const wakeup = harness.advisories[0] as { target: string; message: string };
      assert.equal(wakeup.target, "daemon");
      assert.match(wakeup.message, /^\[Daemon Pulse Wakeup\]/);
      assert.match(wakeup.message, /\[report:leaf-a:monitor_request\]/);
      assert.match(wakeup.message, /\[report:leaf-b:monitor_request\]/);
      assert.match(wakeup.message, /category=monitor_request/);
      assert.match(wakeup.message, /Watch build output for OOM/);
    } finally {
      await harness.cleanup();
    }
  });
});
