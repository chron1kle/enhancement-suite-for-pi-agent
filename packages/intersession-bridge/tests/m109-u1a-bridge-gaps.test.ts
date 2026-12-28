import assert from "node:assert/strict";
import test from "node:test";
import { formatWorkerHistoryText } from "../src/history-format.ts";
import { createFakeStore, createManager, createMockRpcClient, createSyntheticTopology, waitForMicrotasks } from "./helpers.ts";
import type { WorkerHistoryEntry } from "../src/types.ts";

test("M10.9 U1-A Gap 1: explicit tools whitelist retains profile-authorized context governance tools and selfCompaction", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
  topology.profiles.worker!.tools = [
    "read", "bash", "grep", "find", "ls",
    "compact_prepare", "compact_commit", "phase_transition", "memory_query",
  ];
  const manager = createManager(store, mock.client, {
    topology,
    allowedWorkerTools: [
      "read", "bash", "grep", "find", "ls",
      "compact_prepare", "compact_commit", "phase_transition", "memory_query",
    ],
  });
  try {
    const leaf = await manager.bind({
      name: "w-explicit-tools",
      cwd: process.cwd(),
      profile: "worker",
      tools: ["read", "bash", "grep", "find", "ls"],
    });
    const effective = leaf.capabilityBook?.effectiveWorkerTools ?? [];
    for (const tool of ["compact_prepare", "compact_commit", "phase_transition", "memory_query"]) {
      assert.equal(effective.includes(tool), true, `effectiveWorkerTools must retain ${tool}`);
    }
    assert.equal(leaf.capabilityBook?.selfCompaction, true, "explicit whitelist must not silently disable selfCompaction");
    assert.equal(manager.listWorkers().find((w) => w.name === "w-explicit-tools")?.selfCompaction, true);
  } finally {
    manager.dispose();
  }
});

test("M10.9 U1-A Gap 3: skeleton Folds counts only real folds and Tasks only anchored user dispatch headers", () => {
  const entries: WorkerHistoryEntry[] = [
    { index: 0, role: "user", source: "online", timestamp: 1, text: "[Task #T-ALPHA-1] Implement subsystem" },
    { index: 1, role: "assistant", source: "online", timestamp: 2, text: "See [Task #T-FAKE-1] and [Task #-PROMPT] mentioned in prose" },
    { index: 2, role: "toolResult", source: "online", toolName: "read", timestamp: 3, text: "Mentions [Self-Compaction Brief] and [[retain: ...]] without folding" },
    { index: 3, role: "assistant", source: "online", timestamp: 4, text: "[Phase Status] phase=execute | Replacements: 0 interval(s) (none)" },
    { index: 4, role: "assistant", source: "online", timestamp: 5, text: "[Self-Compaction Brief] Replacements: 2 interval(s) folded" },
    { index: 5, role: "assistant", source: "online", timestamp: 6, text: "[Compacted Context Block: a1..b2 | 12 entries folded]" },
    { index: 6, role: "assistant", source: "online", timestamp: 7, text: "  [Task #T-INDENT-9] indented prose mention" },
    { index: 7, role: "user", source: "online", timestamp: 8, text: "[TASK-PROMPT]\nReal dispatched task body" },
  ];
  const skel = formatWorkerHistoryText({ worker: "w-skel", entries, skeleton: true });
  assert.match(skel.output, /Folds: 2/, "only real folds count");
  assert.match(skel.output, /Tasks \(2\)/, "only two real user task headers");
  assert.match(skel.output, /\[Task #T-ALPHA-1\]/);
  assert.match(skel.output, /\[Task #TASK-PROMPT\]/);
  assert.equal(skel.output.includes("T-FAKE-1"), false, "assistant prose mention must not create a task segment");
  assert.equal(skel.output.includes("T-INDENT-9"), false, "indented prose mention must not create a task segment");
  assert.equal(skel.output.includes("T--PROMPT"), false, "[Task #-PROMPT] pseudo header must be ignored");
});

test("M10.9 U1-A Gap 4②: flushDeferredParentNotices drain chain is tracked in inFlightWriteOps", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const delivered: string[] = [];
  let releaseNotice!: (ok: boolean) => void;
  const noticeGate = new Promise<boolean>((resolve) => { releaseNotice = resolve; });
  const manager = createManager(store, mock.client, {
    allowRootLeafWorkers: true,
    onParentNotice: async (_parent, text) => {
      delivered.push(text);
      return noticeGate;
    },
  });
  try {
    await manager.bind({ name: "parent-node", cwd: process.cwd(), profile: "orchestrator" });
    await manager.bind({ name: "child-node", cwd: process.cwd(), profile: "worker", parent: "parent-node" });
    const internals = manager as unknown as {
      physicalPruneInFlight: Map<string, Promise<unknown>>;
      inFlightWriteOps: Set<Promise<unknown>>;
      deferredParentNoticesByWorker: Map<string, unknown[]>;
      flushDeferredParentNotices(parent: string): void;
    };
    let releasePrune!: () => void;
    internals.physicalPruneInFlight.set("parent-node", new Promise<void>((r) => { releasePrune = r; }));
    await manager.notifyParent("child-node", "deferred-notice", "settled");
    assert.equal(internals.deferredParentNoticesByWorker.get("parent-node")?.length, 1);
    internals.physicalPruneInFlight.delete("parent-node");
    releasePrune();
    internals.flushDeferredParentNotices("parent-node");
    assert.equal(internals.inFlightWriteOps.size, 1, "deferred parent notice drain must be tracked in inFlightWriteOps");
    releaseNotice(true);
    await waitForMicrotasks();
    assert.deepEqual(delivered, ["deferred-notice"]);
    assert.equal(internals.inFlightWriteOps.size, 0, "tracked write op must clear after drain");
  } finally {
    releaseNotice(true);
    manager.dispose();
  }
});

test("M10.9 U1-A Track 1: leaf manual paired *-web survives studio restore without auto-normalization interception", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    availableModels: [
      { provider: "synth", id: "alpha-web", name: "Alpha Web", reasoning: true, contextWindow: 100000 },
      { provider: "synth", id: "alpha-studio", name: "Alpha Studio", reasoning: true, contextWindow: 100000 },
    ],
    model: { provider: "synth", id: "alpha-studio" },
  });
  const manager = createManager(store, mock.client);
  try {
    await manager.bind({
      name: "leaf-web",
      cwd: process.cwd(),
      profile: "worker",
      model: "synth/alpha-studio",
    });
    const manual = await manager.setWorkerModel("leaf-web", { action: "set", model: "synth/alpha-web" });
    assert.equal(manual.model, "synth/alpha-web");

    // Simulate studio_hold expiry restoring the manually chosen preferred *-web model.
    const internals = manager as unknown as {
      studioHoldModelByWorker: Map<string, string>;
      studioHoldUntilByWorker: Map<string, number>;
      maybeRestoreStudioModel(name: string): Promise<void>;
    };
    internals.studioHoldModelByWorker.set("leaf-web", "synth/alpha-web");
    internals.studioHoldUntilByWorker.set("leaf-web", Date.now() - 1);
    store.updateWorker("leaf-web", { model: "synth/alpha-studio", status: "idle" });
    await internals.maybeRestoreStudioModel("leaf-web");
    assert.equal(store.getWorker("leaf-web")?.model, "synth/alpha-web", "studio restore must not normalize leaf preferred -web");
  } finally {
    manager.dispose();
  }
});
