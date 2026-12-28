import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { runDelegationGc } from "../src/index.ts";
import { createPiRpcAdapter, type RpcClientLike } from "../src/runtime-adapter.ts";
import { allocateWorkerSession } from "../src/session-storage.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticTopology,
} from "./helpers.ts";

function harness() {
  const root = mkdtempSync(join(tmpdir(), "pulse-v3-rotate-"));
  mkdirSync(root, { recursive: true });
  const { store, context } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  mock.setState({ sessionFile: join(root, "mock-worker.jsonl") });
  const switchCalls: string[] = [];
  mock.client.switchSession = async (sessionPath: string) => {
    switchCalls.push(sessionPath);
    return { cancelled: false };
  };
  const manager = createManager(store, mock.client, {
    sessionsRoot: root,
    createAdapter: (options: unknown, _name: string, _backend?: unknown) =>
      createPiRpcAdapter(mock.client as unknown as RpcClientLike),
  });
  manager.setMainSession("main", join(root, "main.jsonl"));
  return { root, store, context, mock, switchCalls, manager };
}

test("rotateWorkerSession archives idle session, allocates a replacement and prunes old shards", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    const before = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
    writeFileSync(before, `${JSON.stringify({ type: "session" })}\n`);
    const dir = join(h.root, "groups");
    // Seed two extra shards so pruning to maxArchiveShards=1 removes the oldest.
    for (const suffix of ["old1", "old2"]) {
      const shard = join(dirname(before), `${basename(before, ".jsonl")}-archive-${suffix}.jsonl`);
      writeFileSync(shard, "old\n");
      utimesSync(shard, new Date(1_000), new Date(1_000));
    }

    const result = await h.manager.rotateWorkerSession("w", {
      minBytes: 1,
      maxArchiveShards: 1,
      reason: "manual-test",
    });
    assert.equal(result.rotated, true);
    assert.equal(result.worker, "w");
    assert.equal(result.reason, "manual-test");
    assert.equal(result.previousSessionFile, before);
    assert.ok(result.archiveFile!.includes("-archive-"));
    assert.ok(existsSync(result.archiveFile!));
    assert.ok(existsSync(result.nextSessionFile!));
    assert.equal(h.switchCalls.length, 1);
    assert.equal(h.switchCalls[0], result.nextSessionFile);
    assert.equal(
      h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile,
      result.nextSessionFile,
    );
    const survivors = readdirSync(dirname(before)).filter((name) => name.includes("-archive-"));
    assert.equal(survivors.length, 1);
    assert.equal(result.prunedArchives!.length, 2, JSON.stringify({ pruned: result.prunedArchives, files: readdirSync(dirname(before)) }));
    assert.equal(readFileSync(result.nextSessionFile!, "utf8"), "");
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("rotateWorkerSession rejects busy workers without touching files", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    const before = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
    writeFileSync(before, "content\n");

    h.mock.setState({ isStreaming: true });
    assert.deepEqual(await h.manager.rotateWorkerSession("w"), {
      rotated: false,
      reason: "worker_busy",
      worker: "w",
    });
    h.mock.setState({ isStreaming: false });

    h.store.updateWorker("w", { status: "waiting_llm" });
    assert.equal((await h.manager.rotateWorkerSession("w")).reason, "worker_busy");
    h.store.updateWorker("w", { status: "idle" });

    assert.equal(h.switchCalls.length, 0);
    assert.equal(readFileSync(before, "utf8"), "content\n");
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("rotateWorkerSession honors thresholds and rejects invalid targets", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    const before = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
    writeFileSync(before, "a\n");

    const below = await h.manager.rotateWorkerSession("w", { minBytes: 10_000, minEntries: 10 });
    assert.equal(below.rotated, false);
    assert.equal(below.reason, "below_threshold");
    assert.equal(existsSync(before), true);

    await assert.rejects(() => h.manager.rotateWorkerSession("ghost"), /Unknown worker/);
    const rootActor = h.manager.getRootActor();
    const rootBinding = h.manager.listWorkerBindings().find((w) => w.name === "w")!;
    h.store.setWorker(rootActor, { ...rootBinding, name: rootActor });
    await assert.rejects(() => h.manager.rotateWorkerSession(rootActor), /root actor/);
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("listWorkers reports host summaries including resident flag", async () => {
  const h = harness();
  try {
    const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
    topology.profiles.resident = { id: "resident", tools: ["read"], resident: true };
    // Rebuild manager with resident profile topology.
    h.manager.dispose();
    const manager = createManager(h.store, h.mock.client, {
      sessionsRoot: h.root,
      topology,
      createAdapter: () => createPiRpcAdapter(h.mock.client),
    });
    manager.setMainSession("main", join(h.root, "main.jsonl"));
    await manager.bind({ name: "r", cwd: "D:/tmp", profile: "resident", tools: ["read"], sessionFile: join(h.root, "r.jsonl") });
    const summary = manager.listWorkers().find((w) => w.name === "r");
    assert.ok(summary);
    assert.equal(summary.profile, "resident");
    assert.equal(summary.resident, true);
    assert.equal(summary.status, "idle");
    manager.dispose();
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("GC retains rotation archives of surviving workers", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    const before = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
    writeFileSync(before, "history\n");
    const archive = join(dirname(before), `${basename(before, ".jsonl")}-archive-gc.jsonl`);
    writeFileSync(archive, "archived\n");

    await runDelegationGc(h.context, h.manager, h.root, {});
    assert.equal(existsSync(archive), true);
    assert.equal(existsSync(before), true);
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("three consecutive rotations prune cross-stem archives and GC protects then reclaims them", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    // Seed a real allocated stem inside the controlled group so GC can see every shard.
    const initial = await allocateWorkerSession(h.root, "main", join(h.root, "main.jsonl"), "w", 1);
    writeFileSync(initial, "history\n");
    h.store.updateWorker("w", { sessionFile: initial });
    h.mock.setState({ sessionFile: initial });

    const seenSessions = new Set<string>();
    let lastPruned: string[] = [];
    for (let turn = 1; turn <= 3; turn += 1) {
      const current = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
      seenSessions.add(current);
      const result = await h.manager.rotateWorkerSession("w", { maxArchiveShards: 2, reason: `turn-${turn}` });
      assert.equal(result.rotated, true, JSON.stringify(result));
      assert.ok(result.nextSessionFile);
      if (turn < 3) {
        assert.equal(result.prunedArchives!.length, 0, JSON.stringify(result.prunedArchives));
      } else {
        assert.equal(result.prunedArchives!.length, 1, JSON.stringify(result.prunedArchives));
        lastPruned = result.prunedArchives!;
      }
    }
    assert.equal(seenSessions.size, 3);

    const binding = h.manager.listWorkerBindings().find((w) => w.name === "w")!;
    assert.equal(binding.archiveSessionFiles!.length, 2, JSON.stringify(binding.archiveSessionFiles));
    const groupDir = dirname(binding.sessionFile!);
    const archivesOnDisk = readdirSync(groupDir)
      .filter((name) => name.includes("-archive-") && name.endsWith(".jsonl"))
      .sort();
    assert.deepEqual(
      archivesOnDisk,
      binding.archiveSessionFiles!.map((file) => basename(file)).sort(),
    );
    assert.equal(existsSync(lastPruned[0]!), false);

    // Live worker: rotation history must survive the orphan sweep.
    await runDelegationGc(h.context, h.manager, h.root, {});
    for (const archive of binding.archiveSessionFiles!) {
      assert.equal(existsSync(archive), true, `GC removed a live worker's archive: ${archive}`);
    }

    // Discarded worker: archives follow the session file into physical GC.
    await h.manager.unbind("w", { mode: "discard" });
    await runDelegationGc(h.context, h.manager, h.root, { force: true });
    for (const archive of binding.archiveSessionFiles!) {
      assert.equal(existsSync(archive), false, `GC left a discarded worker's archive: ${archive}`);
    }
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("rotateWorkerSession rejects a concurrent rotation while one is in flight", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    const sessionFile = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
    writeFileSync(sessionFile, "content\n");

    const originalGetState = h.mock.client.getState;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let probes = 0;
    h.mock.client.getState = async () => {
      probes += 1;
      if (probes === 1) await gate;
      return originalGetState();
    };

    const first = h.manager.rotateWorkerSession("w", { maxArchiveShards: 2 });
    const second = await h.manager.rotateWorkerSession("w", { maxArchiveShards: 2 });
    assert.deepEqual(second, { rotated: false, reason: "worker_busy", worker: "w" });
    assert.equal(existsSync(sessionFile), true, "second rotation must not touch disk");

    release();
    const result = await first;
    assert.equal(result.rotated, true, JSON.stringify(result));
    assert.equal(existsSync(sessionFile), false);
    assert.equal(existsSync(result.nextSessionFile!), true);
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("rotateWorkerSession re-checks busy state after reading the session, before renaming", async () => {
  const h = harness();
  try {
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: join(h.root, "w.jsonl") });
    const sessionFile = h.manager.listWorkerBindings().find((w) => w.name === "w")!.sessionFile!;
    writeFileSync(sessionFile, "content\n");

    const originalGetState = h.mock.client.getState;
    let probes = 0;
    h.mock.client.getState = async () => {
      probes += 1;
      if (probes === 2) h.mock.setState({ isStreaming: true });
      return originalGetState();
    };

    const result = await h.manager.rotateWorkerSession("w", { maxArchiveShards: 2 });
    assert.deepEqual(result, { rotated: false, reason: "worker_busy", worker: "w" });
    assert.equal(probes, 2);
    assert.equal(existsSync(sessionFile), true);
    assert.equal(readFileSync(sessionFile, "utf8"), "content\n");
    assert.equal(h.switchCalls.length, 0);
    assert.equal(readdirSync(dirname(sessionFile)).filter((name) => name.includes("-archive-")).length, 0);
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("rotateWorkerSession treats NaN maxArchiveShards as the default and cleans a leaked replacement on rollback", async () => {
  const h = harness();
  try {
    const initial = await allocateWorkerSession(h.root, "main", join(h.root, "main.jsonl"), "w", 1);
    writeFileSync(initial, "content\n");
    h.mock.setState({ sessionFile: initial });
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile: initial });

    const first = await h.manager.rotateWorkerSession("w", { maxArchiveShards: Number.NaN });
    assert.equal(first.rotated, true, JSON.stringify(first));
    const bindingAfterFirst = h.manager.listWorkerBindings().find((w) => w.name === "w")!;
    assert.equal(bindingAfterFirst.archiveSessionFiles!.length, 1, "NaN must fall back to maxArchiveShards=2");

    let attemptedPath: string | undefined;
    h.mock.client.switchSession = async (sessionPath: string) => {
      attemptedPath = sessionPath;
      throw new Error("switch failed");
    };
    await assert.rejects(
      () => h.manager.rotateWorkerSession("w", { maxArchiveShards: Number.NaN }),
      /switch failed/,
    );

    const binding = h.manager.listWorkerBindings().find((w) => w.name === "w")!;
    assert.equal(binding.sessionFile, first.nextSessionFile, "store keeps the last committed session");
    assert.equal(existsSync(binding.sessionFile!), true);
    assert.ok(attemptedPath);
    assert.notEqual(attemptedPath, binding.sessionFile);
    assert.equal(existsSync(attemptedPath!), false, "leaked replacement session must be unlinked");
    const shards = readdirSync(dirname(binding.sessionFile!)).filter((name) => name.includes("-archive-"));
    assert.deepEqual(shards, [basename(first.archiveFile!)], "rolled-back archive must be renamed back");
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("rotation restores files on disk before switching the adapter back when the worker stops mid-switch", async () => {
  const h = harness();
  try {
    const sessionFile = join(h.root, "w.jsonl");
    writeFileSync(sessionFile, "history\n");
    h.mock.setState({ sessionFile });
    await h.manager.bind({ name: "w", cwd: "D:/tmp", profile: "worker", tools: ["read"], sessionFile });

    let nextSessionFile: string | undefined;
    let rollbackObserved = false;
    h.mock.client.switchSession = async (path: string) => {
      if (!nextSessionFile) {
        nextSessionFile = path;
        // Simulate an unbind landing while the forward switch is in flight.
        h.store.updateWorker("w", { status: "offline" });
        return { cancelled: false };
      }
      if (path === sessionFile) {
        assert.ok(existsSync(sessionFile), "original session must exist before switching back");
        assert.equal(existsSync(nextSessionFile!), false, "replacement session must be removed before switching back");
        rollbackObserved = true;
      }
      return { cancelled: false };
    };

    const result = await h.manager.rotateWorkerSession("w", { maxArchiveShards: 2 });
    assert.deepEqual(result, { rotated: false, reason: "worker_busy", worker: "w" });
    assert.equal(rollbackObserved, true, "adapter must be switched back after disk restoration");
    assert.ok(nextSessionFile);
    assert.equal(existsSync(sessionFile), true);
    assert.equal(readFileSync(sessionFile, "utf8"), "history\n");
    assert.equal(existsSync(nextSessionFile!), false);
    assert.equal(readdirSync(dirname(sessionFile)).filter((name) => name.includes("-archive-")).length, 0);
  } finally {
    h.manager.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});
