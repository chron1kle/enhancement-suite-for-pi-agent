import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonAgentSessionEvent, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { AGY_CLI_PRIMITIVES, PI_RPC_PRIMITIVES } from "../src/backend-registry.ts";
import {
  deriveEffectiveCapabilityBook,
  filterToolsByPrimitives,
  formatCapabilitySummary,
} from "../src/capability-book.ts";
import { formatTopologySnapshot } from "../src/ipc-tools.ts";
import { ModelPriorityManager } from "../src/model-priority.ts";
import { formatContextUsage } from "../src/topology.ts";
import { createDelegationLiveWidget } from "../src/tui-panel.ts";
import { normalizeTools } from "../src/worker-manager.ts";
import { createFakeStore, createManager, createMockRpcClient, waitForMicrotasks } from "./helpers.ts";

function createFakeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

test("formatContextUsage formats exact, estimated, and windowless token counts", () => {
  assert.equal(
    formatContextUsage({ usedTokens: 142_000, contextWindow: 1_000_000, updatedAt: 1 }),
    "ctx=142k/1000k(14%)",
  );
  assert.equal(
    formatContextUsage({
      usedTokens: 18_000,
      contextWindow: 1_000_000,
      estimated: true,
      updatedAt: 1,
    }),
    "ctx=~18k/1000k(2%)",
  );
  assert.equal(
    formatContextUsage({ usedTokens: 142_000, updatedAt: 1 }),
    "ctx=142k",
  );
  assert.equal(
    formatContextUsage({ usedTokens: 850, estimated: true, updatedAt: 1 }),
    "ctx=~850",
  );
  assert.equal(formatContextUsage(undefined), undefined);
});

test("tracks provider usage, adjusts on self-context-fold, and surfaces ctx in status, TUI, and topology", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });

  const mock = createMockRpcClient({
    model: { provider: "google", id: "gemini-2.5-pro", contextWindow: 1_000_000 } as unknown as {
      provider: string;
      id: string;
    },
  });
  const manager = createManager(store, mock.client, {
    defaultTools: ["read", "bash", "compact_prepare", "compact_commit"],
    allowedWorkerTools: ["read", "bash", "compact_prepare", "compact_commit"],
  });

  await manager.bind({ name: "orch", cwd: "D:/tmp", profile: "orchestrator" });
  await manager.bind({ name: "w-ctx", cwd: "D:/tmp", parent: "orch" });
  await manager.dispatch({
    taskId: "T-CTX-1",
    worker: "w-ctx",
    goal: "Track context usage",
    acceptance: ["usage visible"],
    replyTo: "orch",
  });

  // 1. Provider usage arrives on message_end -> exact ctx=142k/1000k(14%)
  mock.setMessages([
    { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1_000 },
    {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      timestamp: 2_000,
      usage: { input: 100_000, cacheRead: 40_000, cacheWrite: 1_000, output: 1_000 },
    },
  ]);
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      timestamp: 2_000,
      stopReason: "stop",
      usage: { input: 100_000, cacheRead: 40_000, cacheWrite: 1_000, output: 1_000 },
    },
  } as unknown as JsonAgentSessionEvent);
  mock.emit({ type: "agent_settled", aborted: false } as unknown as JsonAgentSessionEvent);
  await waitForMicrotasks();

  const statusAfterUsage = await manager.status("w-ctx");
  assert.ok(
    statusAfterUsage.some((line) => line.includes("ctx=142k/1000k(14%)")),
    `expected ctx=142k/1000k(14%) in status, got:\n${statusAfterUsage.join("\n")}`,
  );
  assert.ok(
    statusAfterUsage.some((line) => line.includes("msgs=2")),
    `expected msgs=2 in status, got:\n${statusAfterUsage.join("\n")}`,
  );

  // TUI expanded panel includes ctx=...
  const fakeTui = { requestRender: () => {} } as unknown as TUI;
  const widget = createDelegationLiveWidget(
    fakeTui,
    createFakeTheme(),
    () => ({
      summary: manager.getStatusSummary(),
      workers: manager.getPanelEntries(5),
      expanded: true,
      tailLines: 5,
      rootActor: manager.getRootActor(),
      rootBusy: false,
      activeSessionTarget: manager.getRootActor(),
      suppressed: false,
    }),
    () => () => {},
  );
  const renderedPanel = widget.render(160);
  assert.ok(
    renderedPanel.some((line) => line.includes("ctx=142k/1000k(14%)")),
    `expected ctx=142k/1000k(14%) in TUI panel, got:\n${renderedPanel.join("\n")}`,
  );
  widget.dispose();

  // [Subtree Topology Status] includes ctx=... and msgs=...
  const topoRendered = formatTopologySnapshot(manager.getTopologySnapshot("orch"));
  assert.ok(topoRendered.includes("ctx=142k/1000k(14%)"));
  assert.ok(topoRendered.includes("msgs=2"));

  // 2. self-context-fold entry reduces estimated usage immediately (142k - 60k = 82k, estimated=true)
  mock.emit({
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "self-context-fold",
      data: {
        version: 1,
        batchId: "batch-1",
        createdAt: new Date().toISOString(),
        induction: "fold old logs",
        ranges: [
          {
            startId: "e1",
            endId: "e8",
            summary: "folded",
            originalEntryCount: 8,
            originalTokens: 65_000,
            summaryTokens: 5_000,
          },
        ],
      },
    },
  } as unknown as JsonAgentSessionEvent);

  const usageAfterFold = store.getWorker("w-ctx")?.contextUsage;
  assert.equal(usageAfterFold?.usedTokens, 82_000);
  assert.equal(usageAfterFold?.estimated, true);
  assert.equal(formatContextUsage(usageAfterFold), "ctx=~82k/1000k(8%)");

  // 3. Subsequent real provider usage overwrites the estimate
  mock.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "next turn" }],
      timestamp: Date.now() + 5_000,
      stopReason: "stop",
      usage: { input: 70_000, cacheRead: 10_000, cacheWrite: 0, output: 500 },
    },
  } as unknown as JsonAgentSessionEvent);

  const usageOverwritten = store.getWorker("w-ctx")?.contextUsage;
  assert.equal(usageOverwritten?.usedTokens, 80_500);
  assert.equal(usageOverwritten?.estimated, undefined);
  assert.equal(formatContextUsage(usageOverwritten), "ctx=81k/1000k(8%)");
});

test("falls back to conservative message token estimate when provider usage is absent", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    messages: [
      { role: "user", content: [{ type: "text", text: "a".repeat(4000) }], timestamp: 1_000 },
      { role: "assistant", content: [{ type: "text", text: "b".repeat(4000) }], timestamp: 2_000 },
    ],
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "w-est", cwd: "D:/tmp" });

  const verified = await manager.verifyWorkers("w-est");
  assert.equal(verified[0]?.contextUsage?.estimated, true);
  assert.ok((verified[0]?.contextUsage?.usedTokens ?? 0) >= 2_000);
  const formatted = formatContextUsage(verified[0]?.contextUsage);
  assert.ok(formatted?.startsWith("ctx=~"));
});

test("selfCompaction primitive gates compact_prepare/compact_commit and surfaces in capability summary", () => {
  assert.equal(PI_RPC_PRIMITIVES.bridge.selfCompaction, true);
  assert.equal(AGY_CLI_PRIMITIVES.bridge.selfCompaction, false);

  assert.deepEqual(
    normalizeTools(["read", "compact_prepare", "compact_commit"]),
    ["read", "compact_prepare", "compact_commit"],
  );

  const piTools = filterToolsByPrimitives(
    ["read", "compact_prepare", "compact_commit"],
    PI_RPC_PRIMITIVES,
  );
  assert.deepEqual(piTools, ["read", "compact_prepare", "compact_commit"]);

  const agyTools = filterToolsByPrimitives(
    ["read", "compact_prepare", "compact_commit"],
    AGY_CLI_PRIMITIVES,
  );
  assert.deepEqual(agyTools, ["read"]);

  const piBook = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "worker",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: ["read", "compact_prepare", "compact_commit"],
  });
  assert.equal(piBook.selfCompaction, true);
  assert.ok(formatCapabilitySummary(piBook).includes("self-compact=yes"));

  const agyBook = deriveEffectiveCapabilityBook({
    backend: "agy-cli",
    profile: "worker",
    primitives: AGY_CLI_PRIMITIVES,
    requestedTools: ["read", "compact_prepare", "compact_commit"],
  });
  assert.equal(agyBook.selfCompaction, false);
  assert.ok(formatCapabilitySummary(agyBook).includes("self-compact=no"));
});

test("resume preserves fallbackFrom and pinnedModel=false so cooldown expiry still auto-recovers to preferred model", async () => {
  const SYNTH_PREFERRED = "synth/alpha-pro";
  const SYNTH_FALLBACK = "synth/beta-standard";
  let clock = 1_700_000_000_000;
  const modelPriority = new ModelPriorityManager({
    profileChains: {
      orchestrator: [SYNTH_PREFERRED, SYNTH_FALLBACK],
    },
    cooldownMs: 8 * 60_000,
    now: () => clock,
  });
  const catalog = [
    { provider: "synth", id: "alpha-pro", contextWindow: 1_000_000, reasoning: true },
    { provider: "synth", id: "beta-standard", contextWindow: 1_000_000, reasoning: true },
  ];

  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-gov-res-"));
  try {
    const sessionFile = join(dir, "w-res.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const { store, appended } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const manager = createManager(store, createMockRpcClient().client, {
      modelPriority,
      createClient: () => {
        const m = createMockRpcClient({
          availableModels: catalog,
          model: { provider: "synth", id: "beta-standard" },
        });
        m.setState({ sessionFile });
        return m.client;
      },
    });

    await manager.bind({ name: "w-res", cwd: "D:/tmp", profile: "orchestrator" });
    assert.equal(store.getWorker("w-res")?.model, SYNTH_PREFERRED);

    // Trigger manual fallback preferred -> fallback (unpinned temporary fallback)
    await manager.setWorkerModel("w-res", {
      model: "beta-standard",
      reason: "temporary cooldown test",
      cooldownMinutes: 5,
    });
    assert.equal(store.getWorker("w-res")?.model, SYNTH_FALLBACK);
    assert.equal(store.getWorker("w-res")?.fallbackFrom, SYNTH_PREFERRED);
    assert.equal(store.getWorker("w-res")?.pinnedModel, false);

    // Simulate /delegation off -> stopAll -> state persisted -> /delegation on resume
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    const persistedEntries = appended.map((e) => ({
      type: "custom",
      customType: e.customType,
      data: e.data,
    }));
    const reloaded = createFakeStore(persistedEntries);
    reloaded.store.load(reloaded.context);

    const resumedManager = createManager(reloaded.store, createMockRpcClient().client, {
      modelPriority,
      createClient: () => {
        const m = createMockRpcClient({
          availableModels: catalog,
          model: { provider: "synth", id: "beta-standard" },
        });
        m.setState({ sessionFile });
        return m.client;
      },
    });

    const saved = reloaded.store.getWorker("w-res")!;
    assert.equal(saved.fallbackFrom, SYNTH_PREFERRED);
    assert.equal(saved.pinnedModel, false);

    // Mirror resumeWorkers() call in src/index.ts
    await resumedManager.bind({
      name: saved.name,
      cwd: saved.cwd,
      cliPath: saved.cliPath,
      profileDir: saved.profileDir,
      sessionFile: saved.sessionFile,
      remoteSessionId: saved.remoteSessionId,
      tools: saved.tools,
      model: saved.model,
      thinkingLevel: saved.thinkingLevel,
      preferredModel: saved.preferredModel,
      fallbackFrom: saved.fallbackFrom,
      pinnedModel: saved.pinnedModel ?? false,
      parent: saved.parent,
      backend: saved.backend,
      profile: saved.profile,
    });

    // Immediately after resume (still in cooldown): stays fallback, NOT pinned
    assert.equal(reloaded.store.getWorker("w-res")?.model, SYNTH_FALLBACK);
    assert.equal(reloaded.store.getWorker("w-res")?.fallbackFrom, SYNTH_PREFERRED);
    assert.equal(reloaded.store.getWorker("w-res")?.pinnedModel, false);

    // Advance clock past 5-minute cooldown -> next dispatch auto-recovers to preferred
    clock += 6 * 60_000;
    await resumedManager.dispatch({
      taskId: "T-RES-RECOVER",
      worker: "w-res",
      goal: "Verify auto recovery after resume",
      acceptance: ["recovered to preferred"],
      replyTo: "proxy",
    });
    assert.equal(reloaded.store.getWorker("w-res")?.model, SYNTH_PREFERRED);
    assert.equal(reloaded.store.getWorker("w-res")?.fallbackFrom, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline re-bind omitting backend/profile inherits existing binding without immutability error", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const manager = createManager(store, createMockRpcClient().client, {
    backend: "pi-rpc",
    profile: "worker",
  });

  const first = await manager.bind({
    name: "agy-ro",
    cwd: "D:/tmp",
    backend: "agy-cli",
    profile: "read-only",
  });
  assert.equal(first.backend, "agy-cli");
  assert.equal(first.profile, "read-only");

  await manager.unbind("agy-ro", { mode: "suspend" });
  assert.equal(store.getWorker("agy-ro")?.status, "offline");
  assert.equal(store.getWorker("agy-ro")?.lifecycle, "suspended");

  // Re-bind omitting backend & profile (as fixed in /delegation bind name=agy-ro)
  const rebound = await manager.bind({
    name: "agy-ro",
    cwd: "D:/tmp",
  });
  assert.equal(rebound.backend, "agy-cli");
  assert.equal(rebound.profile, "read-only");
  assert.equal(rebound.status, "idle");
});
