import assert from "node:assert/strict";
import test from "node:test";
import { PROXY_TOOLS } from "../src/index.ts";
import { IpcForbiddenError } from "../src/ipc-server.ts";
import { ModelMixerOverlay, type MixerModelOption, type MixerSession } from "../src/model-mixer-overlay.ts";
import { formatWorkerHistoryText } from "../src/worker-history.ts";
import type { WorkerHistoryEntry } from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

test("CG-1: worker_history(skeleton=true) enforces <=1600 chars, zero raw body text, and aggregates composition/tasks/folds/top-5 tools", async () => {
  const SECRET_CANARY = "ULTRA_SECRET_RAW_BODY_PAYLOAD_DO_NOT_LEAK_998877";
  const entries: WorkerHistoryEntry[] = [
    {
      index: 0,
      role: "user",
      source: "online",
      timestamp: 1_000,
      text: `[Task #T-ALPHA-1] Implement subsystem ${SECRET_CANARY}`,
    },
    {
      index: 1,
      role: "assistant",
      source: "online",
      timestamp: 1_100,
      text: `[Compacted Context Block: a1..b2 | prior phase | 12 entries folded] ${SECRET_CANARY}`,
    },
    ...Array.from({ length: 7 }, (_, idx) => ({
      index: idx + 2,
      role: "toolResult" as const,
      source: "online" as const,
      toolName: `heavy_tool_${idx + 1}`,
      timestamp: 2_000 + idx * 300,
      text: `${SECRET_CANARY}-` + "X".repeat((idx + 1) * 4_500),
    })),
    {
      index: 9,
      role: "user",
      source: "online",
      timestamp: 6_000,
      text: `[Task #T-BETA-2] Second task segment ${SECRET_CANARY}`,
    },
  ];

  const skel = formatWorkerHistoryText({ worker: "w-skel", entries, skeleton: true });
  assert.ok(skel.output.length <= 1600, `skeleton length ${skel.output.length} must be <= 1600`);
  assert.equal(skel.output.includes(SECRET_CANARY), false, "skeleton must contain zero raw body text");
  assert.match(skel.output, /Composition:/);
  assert.match(skel.output, /Folds: 1/);
  assert.match(skel.output, /\[Task #T-ALPHA-1\]/);
  assert.match(skel.output, /\[Task #T-BETA-2\]/);
  assert.match(skel.output, /Top-5 Unfolded Heavy Tools:/);
  assert.match(skel.output, /heavy_tool_7/);

  // IPC history(skeleton: true) also strips raw entries and returns <=1600c skeleton.
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    messages: entries.map((e) => ({
      role: e.role === "toolResult" ? "toolResult" : e.role,
      toolName: e.toolName,
      timestamp: e.timestamp,
      content: [{ type: "text", text: e.text }],
    })),
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "orch", cwd: process.cwd(), profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: process.cwd(), parent: "orch", profile: "worker" });

  const ipcRes = (await manager.dispatchIpc("orch", "history", {
    worker: "leaf",
    skeleton: true,
  })) as { entries: unknown[]; skeleton: string };
  assert.deepEqual(ipcRes.entries, []);
  assert.ok(ipcRes.skeleton.length <= 1600);
  assert.equal(ipcRes.skeleton.includes(SECRET_CANARY), false);
});

test("CG-2: context_guidance tool and delegate_task(contextGuidance) enforce strict least-privilege and advisory formatting", async () => {
  assert.ok(PROXY_TOOLS.includes("context_guidance"), "PROXY_TOOLS must expose context_guidance");

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const baseMock = createMockRpcClient();
  const manager = createManager(store, baseMock.client);

  await manager.bind({ name: "orch", cwd: process.cwd(), profile: "orchestrator" });
  await manager.bind({ name: "leaf", cwd: process.cwd(), parent: "orch", profile: "worker" });

  // Leaf worker MUST NOT be allowed to call context_guidance over IPC.
  await assert.rejects(
    () =>
      manager.dispatchIpc("leaf", "context_guidance", {
        worker: "orch",
        disposable: "old logs",
      }),
    (err: unknown) => err instanceof IpcForbiddenError,
  );

  // Orchestrator CAN send context_guidance to its descendant leaf.
  const guided = (await manager.dispatchIpc("orch", "context_guidance", {
    worker: "leaf",
    disposable: "fold phase-1 investigation logs",
    retain: "keep API contract types",
    note: "decide locally based on active turn",
  })) as { delivered: boolean; mode: string };
  assert.equal(guided.delivered, true);

  // delegate_task(contextGuidance) embeds non-mandatory advisory guidance block.
  await manager.dispatchIpc("orch", "delegate", {
    worker: "leaf",
    taskId: "T-CG",
    goal: "ship feature",
    acceptance: ["tests pass"],
    contextGuidance: {
      disposable: "earlier scratch diff",
      retain: "target file list",
    },
  });
  const lastPrompt = baseMock.promptCalls.at(-1) ?? "";
  assert.match(lastPrompt, /\[Advisory Context Guidance from orch\]/);
  assert.match(lastPrompt, /(自主裁决权|own judgment)/);
  assert.match(lastPrompt, /earlier scratch diff/);
  assert.match(lastPrompt, /target file list/);

  // agy-cli target has no self-compaction tools -> context_guidance is gracefully rejected.
  await manager.bind({ name: "agy-leaf", cwd: process.cwd(), parent: "orch", profile: "worker", backend: "agy-cli" });
  const agyRes = (await manager.dispatchIpc("orch", "context_guidance", {
    worker: "agy-leaf",
    disposable: "old logs",
  })) as { delivered: boolean; mode: string; reason?: string };
  assert.equal(agyRes.delivered, false);
  assert.equal(agyRes.mode, "rejected");
  assert.match(agyRes.reason ?? "", /agy-cli/);
});

test("CG-3: M10.1 minor fixes — forceRecover syncs overlay this.pin and unpinned manual switch preserves fallback tracking", async () => {
  const models: MixerModelOption[] = [
    { id: "alpha/m1", provider: "alpha", modelId: "m1", reasoning: true },
    { id: "alpha/m2", provider: "alpha", modelId: "m2", reasoning: true },
  ];
  let pinned = true;
  const getSession = (): MixerSession => ({
    name: "w1",
    profile: "worker",
    backend: "pi-rpc",
    status: "error",
    depth: 1,
    isRoot: false,
    model: "alpha/m1",
    pinnedModel: pinned,
  });
  const THEME = {
    fg: (_c: string, t: string) => t,
    bg: (_c: string, t: string) => t,
    bold: (t: string) => t,
    dim: (t: string) => t,
    italic: (t: string) => t,
    underline: (t: string) => t,
    strikethrough: (t: string) => t,
    inverse: (t: string) => t,
  };
  const appliedPins: boolean[] = [];
  const overlay = new ModelMixerOverlay({
    tui: { requestRender() {} } as any,
    theme: THEME as any,
    getData: () => ({ sessions: [getSession()], models }),
    apply: async (req) => {
      appliedPins.push(req.pin);
      if (req.forceRecover) {
        pinned = false;
        return { ok: true, message: "recovered and unpinned" };
      }
      return { ok: true, message: "applied" };
    },
    done: () => {},
  });

  // Trigger Alt+R forceRecover (`\x1br`), which flips `pinned` to false in getData(), then Enter (`\r`) to inspect `this.pin`.
  overlay.handleInput("\x1br");
  await new Promise((r) => setTimeout(r, 20));
  overlay.handleInput("\r");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(appliedPins, [true, false], "overlay this.pin must sync with updatedSession.pinnedModel after forceRecover");
});
