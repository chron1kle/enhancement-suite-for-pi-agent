import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatWorkerHistoryText } from "../src/history-format.ts";
import { registerIpcTools } from "../src/ipc-tools.ts";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
} from "../src/index.ts";
import { ADVISORY_STEER_HEADER } from "../src/live-output.ts";
import { filterHistory } from "../src/runtime-adapter.ts";
import type { TopologyPolicySpec } from "../src/spi.ts";
import type { WorkerHistoryEntry } from "../src/types.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

const LONG_LINE = "x".repeat(700);
const LONG_TEXT = `first line\n${LONG_LINE}\nlast line`;

function makeEntry(overrides: Partial<WorkerHistoryEntry> = {}): WorkerHistoryEntry {
  return {
    index: 1,
    id: "e1",
    role: "assistant",
    text: LONG_TEXT,
    source: "online",
    ...overrides,
  };
}

function createFakePiHarness(): {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  tools: Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; details?: Record<string, unknown> }> }>;
} {
  const tools = new Map<
    string,
    { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; details?: Record<string, unknown> }> }
  >();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => tools.set(tool.name, tool as never),
    registerCommand: () => {},
    registerShortcut: () => {},
    on: () => () => {},
    appendEntry: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    sendMessage: () => {},
    sendUserMessage: () => {},
    hasUI: false,
    events: new Map(),
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: {
      getBranch: () => [],
      getSessionFile: () => undefined,
    },
    cwd: process.cwd(),
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      addAutocompleteProvider: () => {},
      confirm: async () => true,
    },
  } as unknown as ExtensionContext;
  return { pi, ctx, tools };
}

// ---------------------------------------------------------------------------
// P1-A: worker_history full-text rendering & entryId/[index] compatibility
// ---------------------------------------------------------------------------

test("P1-A: raw=true with limit<=3 renders full multi-line text; limit>3 or raw=false keeps 280-char slice", () => {
  const entries = [makeEntry()];
  const full = formatWorkerHistoryText({
    worker: "leaf",
    entries,
    raw: true,
    limit: 3,
  });
  assert.match(full.output, /^\[1\|id=e1\] unknown \(assistant\)/m);
  assert.match(full.output, /L1: first line/);
  assert.match(full.output, new RegExp(`L2: ${LONG_LINE}`), "raw+limit<=3 must not slice at 280 chars");
  assert.match(full.output, /L3: last line/);
  assert.equal(full.lineCount, 3);

  const noLimit = formatWorkerHistoryText({ worker: "leaf", entries, raw: true });
  assert.equal(noLimit.output.includes("L2: "), false, "raw without limit uses the compact path");
  assert.equal(noLimit.output.includes(LONG_LINE), false, "compact path slices at 280 chars");

  const largeLimit = formatWorkerHistoryText({ worker: "leaf", entries, raw: true, limit: 4 });
  assert.equal(largeLimit.output.includes(LONG_LINE), false, "limit>3 keeps 280-char slicing");
  assert.equal(largeLimit.lineCount, 1);

  const rawFalse = formatWorkerHistoryText({ worker: "leaf", entries, raw: false, limit: 3 });
  assert.equal(rawFalse.output.includes(LONG_LINE), false);

  const byEntryId = formatWorkerHistoryText({ worker: "leaf", entries, entryId: "e1", limit: 20 });
  assert.ok(byEntryId.output.includes(LONG_LINE), "entryId alone forces full text");
});

test("P1-A: heading includes |id=<entry.id> only when a non-empty id exists", () => {
  const formatted = formatWorkerHistoryText({
    worker: "leaf",
    entries: [
      makeEntry({ index: 2, id: "short-id", text: "alpha" }),
      makeEntry({ index: 3, id: "", text: "beta" }),
      makeEntry({ index: 4, id: undefined, text: "gamma" }),
    ],
    raw: true,
    limit: 3,
  });
  assert.match(formatted.output, /^\[2\|id=short-id\] unknown \(assistant\)/m);
  assert.match(formatted.output, /^\[3\] unknown \(assistant\)/m);
  assert.match(formatted.output, /^\[4\] unknown \(assistant\)/m);
});

test("P1-A: filterHistory entryId matches exact id and falls back to [index] ordinal", () => {
  const entries = [
    makeEntry({ index: 0, id: "alpha-id", text: "A" }),
    makeEntry({ index: 1, id: "beta-id", text: LONG_TEXT }),
  ];
  const byId = filterHistory(entries, { entryId: "beta-id" });
  assert.equal(byId.matchedCount, 1);
  assert.equal(byId.entries[0]?.id, "beta-id");
  assert.equal(byId.entries[0]?.text, LONG_TEXT, "entryId precision lookup keeps 60k-safe full text");

  const byIndex = filterHistory(entries, { entryId: "1" });
  assert.equal(byIndex.matchedCount, 1);
  assert.equal(byIndex.entries[0]?.id, "beta-id");
  assert.equal(byIndex.entries[0]?.text, LONG_TEXT);

  const missing = filterHistory(entries, { entryId: "99" });
  assert.equal(missing.matchedCount, 0);
});

test("P1-A: tools.ts forwards raw and limit through the local tool path", async () => {
  const { registerDelegationTools } = await import("../src/tools.ts");
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: LONG_TEXT }],
        timestamp: "2026-01-01T00:00:00.000Z",
      },
    ],
    entries: [
      {
        id: "entry-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: LONG_TEXT }] },
      },
    ],
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  const { pi, ctx, tools } = createFakePiHarness();
  registerDelegationTools(
    pi,
    manager,
    {
      isEnabled: () => true,
      enter: async () => {},
      exit: async () => {},
      remove: async () => {},
      status: async () => [],
      gc: async () => ({
        workers: [], tasks: [], files: [], skipped: [],
        groups: { removed: [], kept: [] },
      }),
    } as never,
  );
  const historyTool = tools.get("worker_history")!;
  const full = await historyTool.execute("call-raw", { worker: "leaf", raw: true, limit: 3 });
  const fullText = full.content.map((part) => part.text ?? "").join("\n");
  assert.match(fullText, /^\[0\] 1767225600000 \(assistant\)/m);
  assert.ok(fullText.includes(`L2: ${LONG_LINE}`), "local tool forwards raw+limit<=3 to full-text renderer");

  const byId = await historyTool.execute("call-id", { worker: "leaf", entryId: "entry-1", raw: true, limit: 3 });
  assert.match(byId.content.map((part) => part.text ?? "").join("\n"), /^\[0\|id=entry-1\]/m);

  const compact = await historyTool.execute("call-compact", { worker: "leaf", raw: true, limit: 4 });
  const compactText = compact.content.map((part) => part.text ?? "").join("\n");
  assert.equal(compactText.includes(LONG_LINE), false, "limit>3 keeps compact rendering");
  void ctx;
});

test("P1-A: ipc-tools.ts forwards raw and limit through the IPC tool path", async () => {
  let receivedArgs: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      receivedArgs = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            entries: [makeEntry({ index: 0, id: "ipc-e1", timestamp: 1767225600000 })],
            totalCount: 1,
            matchedCount: 1,
            hasMore: false,
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { pi, tools } = createFakePiHarness();
  registerIpcTools(pi, {
    url: `http://127.0.0.1:${address.port}`,
    token: "test-token",
    workerName: "orch",
    profile: "orchestrator",
    allowedTools: ["worker_history"],
  });
  try {
    const historyTool = tools.get("worker_history")!;
    const full = await historyTool.execute("ipc-raw", { worker: "leaf", raw: true, limit: 3 });
    const fullText = full.content.map((part) => part.text ?? "").join("\n");
    assert.equal(receivedArgs.raw, true, "IPC payload carries raw");
    assert.equal(receivedArgs.limit, 3, "IPC payload carries limit");
    assert.match(fullText, /^\[0\|id=ipc-e1\]/m);
    assert.ok(fullText.includes(`L2: ${LONG_LINE}`), "IPC tool renders full multi-line text");

    const compact = await historyTool.execute("ipc-compact", { worker: "leaf", raw: true, limit: 5 });
    const compactText = compact.content.map((part) => part.text ?? "").join("\n");
    assert.equal(compactText.includes(LONG_LINE), false, "IPC limit>3 keeps compact rendering");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// P1-B: non-misleading Tier A retain hint
// ---------------------------------------------------------------------------

test("P1-B: >600 chars explains that the [[retain]] directive must be copied into an assistant reply", () => {
  const formatted = formatWorkerHistoryText({
    worker: "leaf",
    entries: [makeEntry()],
    entryId: "e1",
  });
  assert.ok(formatted.footer?.startsWith("[[retain: worker_history |"));
  assert.match(formatted.output, /Tier A ephemeral output \(over 600 chars\) is not auto-retained/);
  assert.match(formatted.output, /copy this directive into your assistant reply/);
  assert.ok(formatted.output.includes(formatted.footer!));
  assert.equal(formatted.output.includes("<"), false, "no XML tags in hint");
  assert.equal(formatted.output.includes(">"), false, "no XML tags in hint");

  const short = formatWorkerHistoryText({
    worker: "leaf",
    entries: [makeEntry({ text: "short" })],
    entryId: "e1",
  });
  assert.equal(short.footer, undefined);
  assert.equal(short.output.includes("Tier A"), false);
});

// ---------------------------------------------------------------------------
// P1-C: BridgeHost.deliverAdvisory dynamic caller pass-through + strict ACL
// ---------------------------------------------------------------------------

function createResidentTopology(header: string): TopologyPolicySpec {
  const base = createSyntheticTopology({ allowRootLeafWorkers: true });
  return {
    ...base,
    profiles: {
      ...base.profiles,
      sentinel: {
        id: "sentinel",
        description: "Resident read-only observer",
        enabled: true,
        resident: true,
        residentDefaultName: "sentinel-1",
        readOnly: true,
        tools: ["read"],
        canSpawnChildren: false,
        controlPlane: true,
        allowIdleDirectSteer: true,
        canAdviseRoot: true,
        advisoryHeader: header,
        observationScope: "all" as const,
        allowedIpcActions: ["subtree", "status", "history", "advisory_steer"],
        allowedParents: [base.rootActor ?? "proxy", "orchestrator"],
      },
    },
  };
}

test("P1-C: deliverAdvisory forwards caller to strict advisorySteer, renders profile advisoryHeader, and defaults to rootActor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-p1-c-advisory-"));
  const envKeys = [
    "PI_DELEGATION_ROLE",
    "PI_DELEGATION_IPC_URL",
    "PI_DELEGATION_IPC_TOKEN",
    "PI_DELEGATION_WORKER_NAME",
    "PI_DELEGATION_PROFILE",
    "PI_BRIDGE_POLICY_CONFIG",
    "PI_DELEGATION_PROFILE_DIR",
    "PI_DELEGATION_SESSIONS_DIR",
    "PI_DELEGATION_LEDGER_PATH",
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PI_DELEGATION_SESSIONS_DIR = join(dir, "sessions");
  process.env.PI_DELEGATION_LEDGER_PATH = join(dir, "ledger.jsonl");

  const topology = createResidentTopology("[Observer Advisory]");
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const sentinelMock = createMockRpcClient();
  const leafMock = createMockRpcClient();
  const otherLeafMock = createMockRpcClient();
  const steerCalls: string[] = [];
  const otherSteerCalls: string[] = [];
  const rootAdvisories: Array<{ caller: string; header: string; text: string; urgent: boolean }> = [];
  const wrap = (
    mock: ReturnType<typeof createMockRpcClient>,
    calls?: string[],
  ) => {
    const base = createPiRpcAdapter(mock.client);
    return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      backend: "pi-rpc",
      capabilities: { ...base.capabilities, liveSteer: true },
      steer: async (message: string) => {
        calls?.push(message);
        return base.steer(message);
      },
    }) as ReturnType<typeof createPiRpcAdapter>;
  };
  const { createPiRpcAdapter } = await import("../src/runtime-adapter.ts");
  const testManager = createManager(store, sentinelMock.client, {
    topology,
    allowedWorkerTools: ["read", "advisory_steer"],
    defaultTools: ["read"],
    createAdapter: (_options, name) =>
      name === "sentinel-1"
        ? wrap(sentinelMock)
        : name === "other-leaf"
          ? wrap(otherLeafMock, otherSteerCalls)
          : wrap(leafMock, steerCalls),
    onRootAdvisory: async (notice) => {
      rootAdvisories.push(notice);
      return true;
    },
  });
  await testManager.bind({ name: "sentinel-1", cwd: dir, profile: "sentinel", tools: ["read"] });
  await testManager.bind({ name: "leaf-w", cwd: dir, profile: "worker", tools: ["read"] });
  await testManager.bind({ name: "other-leaf", cwd: dir, profile: "worker", tools: ["read"] });
  leafMock.setState({ isStreaming: true });
  otherLeafMock.setState({ isStreaming: true });

  // Route the real BridgeHost's manager call into this ACL-configured test manager
  // without changing any production code or bypassing canControl/advisorySteer.
  const originalAdvisorySteer = WorkerManager.prototype.advisorySteer;
  WorkerManager.prototype.advisorySteer = function (...args) {
    return originalAdvisorySteer.apply(testManager, args);
  };
  resetBridgeSpiRegistry();
  try {
    const { pi } = createFakePiHarness();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ topology, profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const host = getBridgeSpiRegistry().getActiveHost();
    assert.ok(host?.deliverAdvisory);

    // 1. Resident caller is authorized for a pi-rpc business worker and renders its custom header.
    const toLeaf = (await host.deliverAdvisory("leaf-w", "check flags", {
      caller: "  sentinel-1  ",
      urgent: true,
    })) as { ok: boolean; result?: { caller: string; delivered: boolean; urgent?: boolean } };
    assert.equal(toLeaf.ok, true);
    assert.equal(toLeaf.result?.caller, "sentinel-1", "caller is trimmed");
    assert.equal(toLeaf.result?.delivered, true);
    assert.equal(toLeaf.result?.urgent, true);
    assert.equal(steerCalls.at(-1), "[Observer Advisory] from=sentinel-1\ncheck flags");

    // 2. Same resident caller can advise the root actor via canAdviseRoot.
    const toRoot = (await host.deliverAdvisory(testManager.getRootActor(), "attention", {
      caller: "sentinel-1",
    })) as { ok: boolean; result?: { caller: string; delivered: boolean; mode: string } };
    assert.equal(toRoot.ok, true);
    assert.equal(toRoot.result?.delivered, true);
    assert.equal(toRoot.result?.mode, "root");
    assert.equal(rootAdvisories.at(-1)?.caller, "sentinel-1");
    assert.equal(rootAdvisories.at(-1)?.header, "[Observer Advisory]");
    assert.equal(
      rootAdvisories.at(-1)?.text,
      "[Observer Advisory] from=sentinel-1\nattention",
    );

    // 3. Omitting caller falls back to rootActor with the default advisory header.
    const fallback = (await host.deliverAdvisory("leaf-w", "root note")) as {
      ok: boolean;
      result?: { caller: string; delivered: boolean };
    };
    assert.equal(fallback.ok, true);
    assert.equal(fallback.result?.caller, testManager.getRootActor());
    assert.equal(fallback.result?.delivered, true);
    assert.equal(steerCalls.at(-1), `${ADVISORY_STEER_HEADER} from=${testManager.getRootActor()}\nroot note`);

    // 4. Strict ACL is not bypassed: unknown callers and non-advisor leaves are rejected.
    const steerCountBefore = steerCalls.length;
    const unknown = (await host.deliverAdvisory("leaf-w", "denied", { caller: "ghost" })) as {
      ok: boolean;
      reason?: string;
    };
    assert.equal(unknown.ok, false);
    assert.match(unknown.reason ?? "", /Unknown caller/);
    const nonAdvisor = (await host.deliverAdvisory("other-leaf", "denied", { caller: "leaf-w" })) as {
      ok: boolean;
      reason?: string;
    };
    assert.equal(nonAdvisor.ok, false);
    assert.match(nonAdvisor.reason ?? "", /no control-plane tools|cannot advise non-descendant/);
    assert.equal(steerCalls.length, steerCountBefore);
    assert.equal(otherSteerCalls.length, 0);

    host.dispose();
  } finally {
    WorkerManager.prototype.advisorySteer = originalAdvisorySteer;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
