import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDelegationArgumentCompletions } from "../src/autocomplete.ts";
import delegationPolicyExtension, {
  getBridgeSpiRegistry,
  resetBridgeSpiRegistry,
  runDelegationGc,
} from "../src/index.ts";
import {
  collectOtherBranchSessionFiles,
  gcOrphanSessionFiles,
  isWorkerSessionFileInGroup,
  normalizeSessionPathKey,
  sessionGroupDir,
} from "../src/session-storage.ts";
import { DelegationStateStore } from "../src/state.ts";
import { classifyResumeEligibility } from "../src/topology.ts";
import type { TaskRecord, WorkerBinding } from "../src/types.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
} from "./helpers.ts";

function worker(name: string, overrides: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    name,
    cwd: "D:/tmp",
    cliPath: "cli.js",
    profileDir: "D:/tmp",
    tools: ["read"],
    backend: "pi-rpc",
    profile: "worker",
    status: "idle",
    children: [],
    boundAt: 1,
    lastSeen: 2,
    stateUpdatedAt: 3,
    ...overrides,
  };
}

function task(taskId: string, workerName: string, status: TaskRecord["status"]): TaskRecord {
  return {
    taskId,
    worker: workerName,
    spec: { taskId, worker: workerName, goal: "test", acceptance: [] },
    status,
    dispatchedAt: 1,
    ...(status === "SETTLED" || status === "FAILED" || status === "ABORTED"
      ? { settledAt: 2 }
      : {}),
  };
}

test("bind marks lifecycle active; unbind discards by default and prunes parent children", async () => {
  const { store } = createFakeStore();
  const manager = createManager(store, createMockRpcClient().client);

  const parent = await manager.bind({
    name: "parent",
    cwd: "D:/tmp",
    profile: "orchestrator",
  });
  const child = await manager.bind({
    name: "child",
    cwd: "D:/tmp",
    parent: "parent",
    profile: "worker",
  });
  assert.equal(parent.lifecycle, "active");
  assert.equal(child.lifecycle, "active");
  assert.deepEqual(store.getWorker("parent")?.children, ["child"]);

  await manager.unbind("child");
  const discarded = store.getWorker("child");
  assert.equal(discarded?.status, "offline");
  assert.equal(discarded?.lifecycle, "discarded");
  assert.equal(discarded?.offlineReason, "unbound");
  assert.equal(typeof discarded?.discardedAt, "number");
  assert.deepEqual(store.getWorker("parent")?.children, []);
});

test("stopAll({ suspendForResume:true }) suspends workers and preserves parent.children", async () => {
  const { store } = createFakeStore();
  const manager = createManager(store, createMockRpcClient().client);
  await manager.bind({ name: "parent", cwd: "D:/tmp", profile: "orchestrator" });
  await manager.bind({ name: "child", cwd: "D:/tmp", parent: "parent", profile: "worker" });

  await manager.stopAll({ suspendForResume: true, reason: "suspended" });

  const parent = store.getWorker("parent");
  const child = store.getWorker("child");
  assert.equal(parent?.status, "offline");
  assert.equal(parent?.lifecycle, "suspended");
  assert.equal(parent?.offlineReason, "suspended");
  assert.equal(parent?.discardedAt, undefined);
  assert.deepEqual(parent?.children, ["child"]);
  assert.equal(child?.lifecycle, "suspended");
  assert.equal(child?.offlineReason, "suspended");
  assert.equal(child?.discardedAt, undefined);
});

test("verifyWorkers marks live drift as crashed but never overwrites discarded nodes", async () => {
  const crashed = worker("crashed", { status: "idle" });
  const discardedAt = 1_234;
  const discarded = worker("discarded", {
    status: "offline",
    lifecycle: "discarded",
    offlineReason: "unbound",
    discardedAt,
  });
  const { store } = createFakeStore();
  putWorker(store, crashed);
  putWorker(store, discarded);
  const manager = createManager(store, createMockRpcClient().client);

  await manager.verifyWorkers();

  assert.equal(store.getWorker("crashed")?.status, "offline");
  assert.equal(store.getWorker("crashed")?.lifecycle, "suspended");
  assert.equal(store.getWorker("crashed")?.offlineReason, "crashed");
  assert.equal(store.getWorker("discarded")?.lifecycle, "discarded");
  assert.equal(store.getWorker("discarded")?.offlineReason, "unbound");
  assert.equal(store.getWorker("discarded")?.discardedAt, discardedAt);
});

test("classifyResumeEligibility archives legacy-incompatible nodes and orders parents first", () => {
  const plan = classifyResumeEligibility(
    [
      worker("child", { parent: "parent", profile: "worker", status: "offline", lifecycle: "suspended" }),
      worker("legacyRoot", { profile: "worker", status: "offline" }),
      worker("parent", { profile: "orchestrator", status: "offline", lifecycle: "suspended" }),
      worker("daemonOld", { profile: "daemon", status: "offline", lifecycle: "suspended" }),
      worker("gone", { profile: "orchestrator", status: "offline", lifecycle: "discarded" }),
    ],
    {
      limits: { maxTotalWorkers: 12 },
      allowRootLeafWorkers: false,
      topology: createSyntheticTopology({ allowRootLeafWorkers: false }),
    },
  );

  assert.deepEqual(plan.eligible.map((item) => item.name), ["parent", "child"]);
  assert.deepEqual(plan.archived.map((item) => item.name), ["legacyRoot", "daemonOld"]);
});

test("archiveResumeIncompatibleWorkers persists one state entry and prunes parent references", () => {
  const legacy = worker("legacyRoot", { parent: "parent", status: "offline" });
  const parent = worker("parent", {
    profile: "orchestrator",
    children: ["legacyRoot"],
  });
  const { store, appended } = createFakeStore();
  putWorker(store, parent);
  putWorker(store, legacy);
  const before = appended.length;
  const manager = createManager(store, createMockRpcClient().client);

  manager.archiveResumeIncompatibleWorkers([legacy]);

  assert.equal(appended.length, before + 1);
  assert.equal(store.getWorker("legacyRoot")?.lifecycle, "discarded");
  assert.equal(store.getWorker("legacyRoot")?.offlineReason, "legacy_incompatible");
  assert.equal(typeof store.getWorker("legacyRoot")?.discardedAt, "number");
  assert.deepEqual(store.getWorker("parent")?.children, []);
});

test("DelegationStateStore.removeWorkers prunes surviving children and terminal tasks in one persist", () => {
  const { store, appended } = createFakeStore();
  putWorker(store, worker("parent", { children: ["gone"] }));
  putWorker(store, worker("gone", { status: "offline", lifecycle: "discarded" }));
  store.setTask(task("T-1", "gone", "SETTLED"));
  store.setTask(task("T-2", "gone", "RUNNING"));
  const before = appended.length;

  const removed = store.removeWorkers(["gone"]);

  assert.deepEqual(removed.workers, ["gone"]);
  assert.deepEqual(removed.tasks, ["T-1"]);
  assert.equal(appended.length, before + 1);
  assert.deepEqual(store.getWorker("parent")?.children, []);
  assert.equal(store.getWorker("gone"), undefined);
  assert.equal(store.getTask("T-1"), undefined);
  assert.ok(store.getTask("T-2"));
});

function putWorker(store: DelegationStateStore, binding: WorkerBinding): void {
  store.setWorker(binding.name, binding);
}

interface GcFixture {
  root: string;
  files: Record<string, string>;
  store: DelegationStateStore;
  ctx: ExtensionContext;
  manager: ReturnType<typeof createManager>;
  dispose(): Promise<void>;
}

async function setupGcFixture(): Promise<GcFixture> {
  const root = await mkdtemp(join(tmpdir(), "pi-delegation-wave1b-"));
  const group = sessionGroupDir(root, "main");
  await mkdir(group, { recursive: true });
  const files = {
    online: join(group, "online.jsonl"),
    discarded: join(group, "discarded.jsonl"),
    suspended: join(group, "suspended.jsonl"),
    referenced: join(group, "referenced.jsonl"),
    orphan: join(group, "orphan.jsonl"),
    outside: join(root, "outside.jsonl"),
  };
  for (const file of Object.values(files)) await writeFile(file, "", "utf8");

  const { store, context } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  putWorker(store, worker("online", { status: "idle", lifecycle: "active", sessionFile: files.online }));
  putWorker(store,
    worker("discarded", {
      status: "offline",
      lifecycle: "discarded",
      offlineReason: "unbound",
      discardedAt: 10,
      sessionFile: files.discarded,
    }),
  );
  putWorker(store,
    worker("suspended", {
      status: "offline",
      lifecycle: "suspended",
      offlineReason: "crashed",
      sessionFile: files.suspended,
    }),
  );
  putWorker(store,
    worker("referenced", {
      status: "offline",
      lifecycle: "discarded",
      offlineReason: "unbound",
      discardedAt: 11,
      sessionFile: files.referenced,
    }),
  );
  putWorker(store,
    worker("outside", {
      status: "offline",
      lifecycle: "discarded",
      offlineReason: "unbound",
      discardedAt: 12,
      sessionFile: files.outside,
    }),
  );
  store.setTask(task("T-discarded", "discarded", "SETTLED"));
  store.setTask(task("T-active", "discarded", "RUNNING"));
  store.setTask(task("T-suspended", "suspended", "FAILED"));

  const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: root });
  manager.setMainSession("main", join(root, "main.jsonl"));

  const ctx = {
    ...context,
    sessionManager: {
      ...context.sessionManager,
      getTree: () => [
        {
          entry: {
            id: "other-branch",
            type: "custom",
            customType: "delegation-state",
            data: { workers: { referenced: { sessionFile: files.referenced } } },
          },
          children: [],
        },
      ],
    },
  } as unknown as ExtensionContext;

  return {
    root,
    files,
    store,
    ctx,
    manager,
    dispose: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("GC defaults to discarded-only (protecting suspended), and scope='all' sweeps all offline records while protecting online, external and cross-branch files", async () => {
  const defaultFixture = await setupGcFixture();
  try {
    const defaultResult = await runDelegationGc(defaultFixture.ctx, defaultFixture.manager, defaultFixture.root, {});
    assert.deepEqual([...defaultResult.workers].sort(), ["discarded", "outside", "referenced"]);
    assert.deepEqual(defaultResult.tasks, ["T-discarded"]);
    assert.ok(defaultResult.skipped.some((line) => line.includes('suspended: suspended (pass "all" to collect)')));
    assert.equal(existsSync(defaultFixture.files.discarded), false);
    assert.equal(existsSync(defaultFixture.files.orphan), false);
    assert.equal(existsSync(defaultFixture.files.suspended), true, "default GC must protect suspended worker .jsonl");
    assert.ok(defaultFixture.store.getWorker("suspended"), "default GC must keep suspended worker in ledger");
    assert.equal(existsSync(defaultFixture.files.online), true);
    assert.equal(existsSync(defaultFixture.files.outside), true);
    assert.equal(existsSync(defaultFixture.files.referenced), true);
  } finally {
    await defaultFixture.dispose();
  }

  const fixture = await setupGcFixture();
  try {
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, { scope: "all" });

    assert.deepEqual([...result.workers].sort(), ["discarded", "outside", "referenced", "suspended"]);
    assert.deepEqual(result.tasks, ["T-discarded", "T-suspended"]);
    assert.ok(result.skipped.some((line) => line.includes("online: online")));
    assert.ok(result.skipped.some((line) => line.includes("outside: session file outside controlled directory")));
    assert.ok(result.skipped.some((line) => line.includes("referenced: session file referenced by another branch")));
    assert.equal(existsSync(fixture.files.discarded), false);
    assert.equal(existsSync(fixture.files.suspended), false);
    assert.equal(existsSync(fixture.files.orphan), false);
    assert.equal(existsSync(fixture.files.online), true);
    assert.equal(existsSync(fixture.files.outside), true);
    assert.equal(existsSync(fixture.files.referenced), true);
    assert.equal(fixture.store.getWorker("online")?.status, "idle");
    assert.equal(fixture.store.getWorker("discarded"), undefined);
    assert.equal(fixture.store.getWorker("outside"), undefined);
    assert.ok(fixture.store.getTask("T-active"));
  } finally {
    await fixture.dispose();
  }
});

test("GC discardedOnly/--retired-only, --keep-files, --keep-tasks and --dry-run honor their flags", async () => {
  const retiredOnly = await setupGcFixture();
  try {
    const result = await runDelegationGc(retiredOnly.ctx, retiredOnly.manager, retiredOnly.root, {
      retiredOnly: true,
    });
    assert.deepEqual([...result.workers].sort(), ["discarded", "outside", "referenced"]);
    assert.ok(retiredOnly.store.getWorker("suspended"));
    assert.equal(existsSync(retiredOnly.files.suspended), true);
  } finally {
    await retiredOnly.dispose();
  }

  const keepFiles = await setupGcFixture();
  try {
    const result = await runDelegationGc(keepFiles.ctx, keepFiles.manager, keepFiles.root, {
      workers: ["discarded"],
      keepFiles: true,
      keepTasks: true,
    });
    assert.deepEqual(result.workers, ["discarded"]);
    assert.deepEqual(result.tasks, []);
    assert.equal(existsSync(keepFiles.files.discarded), true);
    assert.equal(keepFiles.store.getWorker("discarded"), undefined);
    assert.ok(keepFiles.store.getTask("T-discarded"));
  } finally {
    await keepFiles.dispose();
  }

  const dryRun = await setupGcFixture();
  try {
    const result = await runDelegationGc(dryRun.ctx, dryRun.manager, dryRun.root, {
      workers: ["discarded"],
      dryRun: true,
    });
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.workers, ["discarded"]);
    assert.ok(dryRun.store.getWorker("discarded"));
    assert.equal(existsSync(dryRun.files.discarded), true);
    assert.equal(existsSync(dryRun.files.orphan), true);
  } finally {
    await dryRun.dispose();
  }
});

test("GC --keep-files forbids every physical .jsonl removal and both orphan sweeps", async () => {
  const fixture = await setupGcFixture();
  try {
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, {
      workers: ["discarded"],
      keepFiles: true,
    });

    // No target file deletion, no in-group orphan sweep, no cross-session sweep.
    assert.deepEqual(result.files, []);
    assert.deepEqual(result.groups.removed, []);
    assert.equal(existsSync(fixture.files.discarded), true);
    assert.equal(existsSync(fixture.files.orphan), true, "keep-files must not sweep unrelated orphan files");
    assert.equal(existsSync(fixture.files.suspended), true);
  } finally {
    await fixture.dispose();
  }
});

test("GC --dry-run reports each file once even when it is both a target and an orphan", async () => {
  const fixture = await setupGcFixture();
  try {
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, {
      workers: ["discarded"],
      dryRun: true,
    });

    const discardedHits = result.files.filter((file) => file === fixture.files.discarded).length;
    assert.equal(discardedHits, 1, "a dry-run target must not be counted twice by the orphan sweep");
    assert.equal(new Set(result.files).size, result.files.length, "dry-run files must be unique");
    assert.equal(existsSync(fixture.files.discarded), true, "dry run must not delete");
  } finally {
    await fixture.dispose();
  }
});

test("GC protects a session file inherited from a shared ancestor by another branch", async () => {
  const fixture = await setupGcFixture();
  try {
    // The shared ancestor's delegation-state is on the current branch (in getBranch),
    // and the off-branch leaf never wrote its own state. Its inherited file must stay.
    const ctx = {
      ...fixture.ctx,
      sessionManager: {
        ...fixture.ctx.sessionManager,
        getBranch: () => [{ id: "shared-ancestor" }],
        getTree: () => [
          {
            entry: {
              id: "shared-ancestor",
              type: "custom",
              customType: "delegation-state",
              data: { workers: { referenced: { sessionFile: fixture.files.referenced } } },
            },
            children: [{ entry: { id: "off-branch-leaf", type: "message" }, children: [] }],
          },
        ],
      },
    } as unknown as ExtensionContext;

    const result = await runDelegationGc(ctx, fixture.manager, fixture.root, {});

    assert.ok(
      result.skipped.some((line) => line.includes("referenced: session file referenced by another branch")),
      "file inherited from a shared ancestor must be protected",
    );
    assert.equal(existsSync(fixture.files.referenced), true);
  } finally {
    await fixture.dispose();
  }
});

test("classifyResumeEligibility cascades archiving to descendants of archived/discarded parents", () => {
  const plan = classifyResumeEligibility(
    [
      worker("daemonRoot", { profile: "daemon", status: "offline", lifecycle: "suspended" }),
      worker("childOfDaemon", { parent: "daemonRoot", profile: "orchestrator", status: "offline", lifecycle: "suspended" }),
      worker("grandchild", { parent: "childOfDaemon", profile: "worker", status: "offline", lifecycle: "suspended" }),
      worker("discardedParent", { profile: "orchestrator", status: "offline", lifecycle: "discarded" }),
      worker("childOfDiscarded", { parent: "discardedParent", profile: "worker", status: "offline", lifecycle: "suspended" }),
      worker("healthy", { profile: "orchestrator", status: "offline", lifecycle: "suspended" }),
    ],
    {
      limits: { maxTotalWorkers: 12 },
      allowRootLeafWorkers: false,
      topology: createSyntheticTopology({ allowRootLeafWorkers: false }),
    },
  );

  assert.deepEqual(plan.eligible.map((item) => item.name), ["healthy"]);
  assert.deepEqual(plan.archived.map((item) => item.name), [
    "daemonRoot",
    "childOfDaemon",
    "grandchild",
    "childOfDiscarded",
  ]);
});

test("/delegation gc autocomplete offers positional modifiers, legacy --* flags, and current offline worker names", () => {
  const flags = getDelegationArgumentCompletions("gc --", {
    workers: ["old", "online"],
    offlineWorkers: ["old"],
    taskIds: [],
  });
  assert.ok(flags?.some((item) => item.value === "gc --discarded-only"));
  assert.ok(flags?.some((item) => item.value === "gc --ignore-branches"));
  assert.ok(flags?.some((item) => item.value === "gc --dry-run"));

  const names = getDelegationArgumentCompletions("gc ", {
    workers: ["old", "online"],
    offlineWorkers: ["old"],
    taskIds: [],
  });
  assert.ok(names?.some((item) => item.value === "gc old"));
  assert.ok(names?.some((item) => item.value === "gc discarded"));
  assert.ok(names?.some((item) => item.value === "gc all"));
  assert.ok(names?.some((item) => item.value === "gc preview"));
});

test("GC never mis-locks files from earlier ancestor snapshots on a single-branch session", async () => {
  const fixture = await setupGcFixture();
  try {
    const sm = SessionManager.inMemory();
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 1 },
      workers: {
        online: { name: "online", status: "idle", sessionFile: fixture.files.online },
        discarded: { name: "discarded", status: "idle", sessionFile: fixture.files.discarded },
        referenced: { name: "referenced", status: "idle", sessionFile: fixture.files.referenced },
      },
      tasks: {},
    });
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: "discard old workers" }],
      timestamp: 2,
    });
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 3 },
      workers: {
        online: { name: "online", status: "idle", sessionFile: fixture.files.online },
        discarded: { name: "discarded", status: "offline", lifecycle: "discarded", sessionFile: fixture.files.discarded },
        referenced: { name: "referenced", status: "offline", lifecycle: "discarded", sessionFile: fixture.files.referenced },
      },
      tasks: {},
    });

    // Single branch: no side leaves -> cross-branch protection set MUST be empty.
    assert.equal(collectOtherBranchSessionFiles(sm).size, 0);

    const ctx = {
      ...fixture.ctx,
      sessionManager: sm,
    } as unknown as ExtensionContext;

    const result = await runDelegationGc(ctx, fixture.manager, fixture.root, { scope: "all" });
    assert.equal(
      result.skipped.some((line) => line.includes("referenced by another branch")),
      false,
      "single-branch ancestor snapshots must never mis-lock discarded .jsonl files",
    );
    assert.equal(existsSync(fixture.files.discarded), false);
    assert.equal(existsSync(fixture.files.referenced), false);
    assert.equal(existsSync(fixture.files.suspended), false);
    assert.equal(existsSync(fixture.files.online), true);
    assert.equal(existsSync(fixture.files.outside), true);
  } finally {
    await fixture.dispose();
  }
});

test("GC inspects ONLY each side leaf's latest delegation-state, ignoring stale ancestor snapshots on that side branch", async () => {
  const fixture = await setupGcFixture();
  try {
    const sm = SessionManager.inMemory();
    const rootId = sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 1 },
      workers: {
        discarded: { name: "discarded", status: "idle", sessionFile: fixture.files.discarded },
        referenced: { name: "referenced", status: "idle", sessionFile: fixture.files.referenced },
      },
      tasks: {},
    });

    // Side branch 1: had discarded.jsonl in shared ancestor, then wrote a newer state removing discarded.jsonl
    // while keeping referenced.jsonl.
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 2 },
      workers: {
        referenced: { name: "referenced", status: "idle", sessionFile: fixture.files.referenced },
      },
      tasks: {},
    });
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: "side branch tip" }],
      timestamp: 3,
    });

    // Side branch 2: ran /delegation delete (mode.deleted = true, workers = {}) -> must not lock anything.
    sm.branch(rootId);
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: false, epoch: 2, updatedAt: 4, deleted: true },
      workers: {},
      tasks: {},
    });

    // Switch to active branch off rootId.
    sm.branch(rootId);
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 5 },
      workers: {
        online: { name: "online", status: "idle", sessionFile: fixture.files.online },
        discarded: { name: "discarded", status: "offline", lifecycle: "discarded", sessionFile: fixture.files.discarded },
        referenced: { name: "referenced", status: "offline", lifecycle: "discarded", sessionFile: fixture.files.referenced },
      },
      tasks: {},
    });

    const ctx = { ...fixture.ctx, sessionManager: sm } as unknown as ExtensionContext;
    const result = await runDelegationGc(ctx, fixture.manager, fixture.root, {});

    // referenced.jsonl IS in side branch 1's latest state -> protected.
    assert.ok(result.skipped.some((line) => line.includes("referenced: session file referenced by another branch")));
    assert.equal(existsSync(fixture.files.referenced), true);

    // discarded.jsonl only existed in the shared ancestor, NOT in any side leaf's latest state -> deleted!
    assert.equal(existsSync(fixture.files.discarded), false);
    assert.equal(existsSync(fixture.files.online), true);
  } finally {
    await fixture.dispose();
  }
});

test("GC --ignore-branches skips side-branch protection while still enforcing online, controlled-dir and --keep-files redlines", async () => {
  const ignoreCase = await setupGcFixture();
  try {
    const result = await runDelegationGc(ignoreCase.ctx, ignoreCase.manager, ignoreCase.root, {
      ignoreBranches: true,
    });
    // Cross-branch referenced file is now physically swept because ignoreBranches=true.
    assert.equal(
      result.skipped.some((line) => line.includes("referenced by another branch")),
      false,
    );
    assert.equal(existsSync(ignoreCase.files.referenced), false);
    assert.equal(existsSync(ignoreCase.files.discarded), false);
    assert.equal(existsSync(ignoreCase.files.orphan), false);

    // Redlines STILL hold strictly:
    assert.ok(result.skipped.some((line) => line.includes("online: online")));
    assert.ok(result.skipped.some((line) => line.includes("outside: session file outside controlled directory")));
    assert.equal(existsSync(ignoreCase.files.online), true, "online node file must stay protected");
    assert.equal(existsSync(ignoreCase.files.outside), true, "outside controlled dir file must stay protected");
    assert.equal(ignoreCase.store.getWorker("online")?.status, "idle");
  } finally {
    await ignoreCase.dispose();
  }

  // ignoreBranches + keepFiles must STILL forbid all physical .jsonl deletion.
  const keepFilesCase = await setupGcFixture();
  try {
    const result = await runDelegationGc(keepFilesCase.ctx, keepFilesCase.manager, keepFilesCase.root, {
      ignoreBranches: true,
      keepFiles: true,
    });
    assert.deepEqual(result.files, []);
    assert.deepEqual(result.groups.removed, []);
    assert.equal(existsSync(keepFilesCase.files.referenced), true);
    assert.equal(existsSync(keepFilesCase.files.discarded), true);
    assert.equal(existsSync(keepFilesCase.files.orphan), true);
    assert.equal(existsSync(keepFilesCase.files.online), true);
    assert.equal(existsSync(keepFilesCase.files.outside), true);
  } finally {
    await keepFilesCase.dispose();
  }
});

test("delegation_control tool and /delegation gc CLI wire ignoreBranches / --ignore-branches end-to-end", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-delegation-gc-e2e-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = root;

  try {
    const sm = SessionManager.inMemory();
    const sessionId = sm.getSessionId();
    const group = sessionGroupDir(root, sessionId);
    await mkdir(group, { recursive: true });
    const refFile = join(group, "ref-worker.jsonl");
    await writeFile(refFile, "", "utf8");

    // Side branch has ref-worker active/suspended, active branch has ref-worker discarded.
    const anchor = sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 1 },
      workers: {
        "ref-worker": worker("ref-worker", {
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          sessionFile: refFile,
        }),
      },
      tasks: {},
    });
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "side branch" }], timestamp: 2 });
    sm.branch(anchor);
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 3 },
      workers: {
        "ref-worker": worker("ref-worker", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 10,
          sessionFile: refFile,
        }),
      },
      tasks: {},
    });
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "active branch" }], timestamp: 4 });

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const tools = new Map<string, { parameters: any; execute: (...args: any[]) => Promise<any> }>();
    const notifications: string[] = [];

    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerTool(tool: { name: string; parameters: any; execute: (...args: any[]) => Promise<any> }) {
        tools.set(tool.name, tool);
      },
      registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, opts);
      },
      registerShortcut() {},
      appendEntry(customType: string, data?: unknown) {
        sm.appendCustomEntry(customType, data);
      },
      getActiveTools: () => ["read", "bash"],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;

    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: root, sessionsRoot: root }),
    );

    const ctx = {
      sessionManager: sm,
      cwd: root,
      mode: "rpc",
      hasUI: false,
      isIdle: () => true,
      ui: {
        notify: (msg: string) => notifications.push(msg),
        setStatus() {},
        setWidget() {},
        addAutocompleteProvider() {},
        confirm: async () => true,
      },
    } as unknown as ExtensionContext;

    try {
      for (const h of handlers.get("session_start") ?? []) {
        await h({}, ctx);
      }

      // 1. delegation_control schema exposes ignoreBranches and dryRun respects default vs ignoreBranches=true.
      const controlTool = tools.get("delegation_control")!;
      assert.ok(controlTool.parameters.properties.ignoreBranches, "delegation_control schema exposes ignoreBranches");

      const defaultDry = await controlTool.execute("tc-1", { action: "gc", dryRun: true }, undefined, undefined, ctx);
      assert.match(defaultDry.content[0].text, /referenced by another branch/);
      assert.equal(existsSync(refFile), true);

      const ignoreDry = await controlTool.execute(
        "tc-2",
        { action: "gc", dryRun: true, ignoreBranches: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(ignoreDry.details.files.includes(refFile), true);
      assert.equal(existsSync(refFile), true, "dryRun does not delete");

      // 2. /delegation gc --ignore-branches CLI actually sweeps refFile.
      await commands.get("delegation")!.handler("gc --ignore-branches", ctx);
      assert.equal(existsSync(refFile), false, "/delegation gc --ignore-branches sweeps cross-branch file");
      assert.ok(notifications.at(-1)?.includes("files=1"), `expected files=1 in notification: ${notifications.at(-1)}`);
    } finally {
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h({}, ctx);
      }
      resetBridgeSpiRegistry();
    }
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(root, { recursive: true, force: true });
  }
});

function flipWindowsPathCase(filePath: string): string {
  // Flip drive letter case and toggle ASCII case in the filename + forward slashes
  // so path.resolve(flipped) !== path.resolve(filePath) on Windows while referring
  // to the exact same NTFS path.
  const flippedDrive = filePath.replace(/^([A-Za-z]):/, (_match, drive: string) =>
    `${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}:`,
  );
  const parts = flippedDrive.split(/[\\/]/);
  const last = parts.pop() ?? "";
  const flippedLast = last
    .split("")
    .map((ch) => (ch >= "a" && ch <= "z" ? ch.toUpperCase() : ch >= "A" && ch <= "Z" ? ch.toLowerCase() : ch))
    .join("");
  return [...parts, flippedLast].join("/");
}

test("P1 #1: normalizeSessionPathKey normalizes case on win32 and preserves case on POSIX", () => {
  assert.equal(
    normalizeSessionPathKey("d:/Foo/Bar/worker.jsonl", "win32"),
    normalizeSessionPathKey("D:/foo/bar/WORKER.JSONL", "win32"),
  );
  assert.notEqual(
    normalizeSessionPathKey("/tmp/Foo/worker.jsonl", "linux"),
    normalizeSessionPathKey("/tmp/foo/worker.jsonl", "linux"),
  );
});

test(
  "P1 #1: Windows drive/path case differences never bypass controlled-dir, cross-branch or orphan-file protection",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-delegation-win-case-"));
    try {
      const group = sessionGroupDir(root, "main");
      await mkdir(group, { recursive: true });
      const onlineFile = join(group, "online.jsonl");
      const suspendedFile = join(group, "suspended.jsonl");
      const referencedFile = join(group, "referenced.jsonl");
      const retiredFile = join(group, "discarded.jsonl");
      const orphanFile = join(group, "orphan.jsonl");
      const outsideFile = join(root, "outside.jsonl");
      for (const file of [onlineFile, suspendedFile, referencedFile, retiredFile, orphanFile, outsideFile]) {
        await writeFile(file, "", "utf8");
      }

      const flippedOnline = flipWindowsPathCase(onlineFile);
      const flippedSuspended = flipWindowsPathCase(suspendedFile);
      const flippedReferenced = flipWindowsPathCase(referencedFile);
      const flippedRetired = flipWindowsPathCase(retiredFile);
      const flippedOutside = flipWindowsPathCase(outsideFile);

      // Direct helper checks with flipped drive/directory/file casing.
      assert.equal(isWorkerSessionFileInGroup(root, "main", flippedRetired), true);
      assert.equal(isWorkerSessionFileInGroup(root, "main", flippedOutside), false);

      // Orphan sweep protects files listed with flipped casing while removing true orphans.
      const orphanDry = await gcOrphanSessionFiles(
        root,
        "main",
        new Set([flippedOnline, flippedSuspended, flippedReferenced, flippedRetired]),
        true,
      );
      assert.deepEqual(
        orphanDry.map((file) => normalizeSessionPathKey(file)),
        [normalizeSessionPathKey(orphanFile)],
      );

      // Side branch stores referencedFile with flipped casing.
      const sm = SessionManager.inMemory();
      const anchor = sm.appendCustomEntry("delegation-state", {
        mode: { enabled: true, epoch: 1, updatedAt: 1 },
        workers: {
          referenced: { name: "referenced", status: "idle", sessionFile: flippedReferenced },
        },
        tasks: {},
      });
      sm.appendMessage({ role: "user", content: [{ type: "text", text: "side leaf" }], timestamp: 2 });
      sm.branch(anchor);
      sm.appendCustomEntry("delegation-state", {
        mode: { enabled: true, epoch: 1, updatedAt: 3 },
        workers: {},
        tasks: {},
      });

      const otherBranchKeys = collectOtherBranchSessionFiles(sm);
      assert.equal(otherBranchKeys.has(normalizeSessionPathKey(referencedFile)), true);

      // Full runDelegationGc: online & suspended (retained) use flipped casing, discarded uses
      // flipped casing, discarded-dup points to retiredFile with canonical casing, referenced
      // uses canonical casing while side branch uses flipped casing.
      const { store, context } = createFakeStore();
      store.setMode({ enabled: true, epoch: 1 });
      putWorker(store, worker("online", { status: "idle", lifecycle: "active", sessionFile: flippedOnline }));
      putWorker(
        store,
        worker("suspended", {
          status: "offline",
          lifecycle: "suspended",
          offlineReason: "suspended",
          sessionFile: flippedSuspended,
        }),
      );
      putWorker(
        store,
        worker("referenced", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 10,
          sessionFile: referencedFile,
        }),
      );
      putWorker(
        store,
        worker("discarded", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 11,
          sessionFile: flippedRetired,
        }),
      );
      putWorker(
        store,
        worker("discarded-dup", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 12,
          sessionFile: retiredFile,
        }),
      );
      putWorker(
        store,
        worker("outside", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 13,
          sessionFile: flippedOutside,
        }),
      );

      const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: root });
      manager.setMainSession("main", join(root, "main.jsonl"));
      const ctx = { ...context, sessionManager: sm } as unknown as ExtensionContext;

      // Dry run must deduplicate discarded + discarded-dup (different case) and orphan sweep.
      const dryResult = await runDelegationGc(ctx, manager, root, { discardedOnly: true, dryRun: true });
      const dryKeys = dryResult.files.map((file) => normalizeSessionPathKey(file));
      assert.equal(new Set(dryKeys).size, dryKeys.length, "dry-run files must be unique across case differences");
      assert.equal(dryKeys.includes(normalizeSessionPathKey(retiredFile)), true);
      assert.equal(dryKeys.includes(normalizeSessionPathKey(orphanFile)), true);
      assert.equal(dryKeys.includes(normalizeSessionPathKey(onlineFile)), false);
      assert.equal(dryKeys.includes(normalizeSessionPathKey(suspendedFile)), false);
      assert.equal(dryKeys.includes(normalizeSessionPathKey(referencedFile)), false);

      // Actual GC protects online, retained suspended, cross-branch referenced, and outside,
      // while cleanly deleting the controlled discarded file and orphan file.
      const result = await runDelegationGc(ctx, manager, root, { scope: "discarded" });
      assert.ok(result.skipped.some((line) => line.includes("online: online")));
      assert.ok(result.skipped.some((line) => line.includes('suspended: suspended (pass "all" to collect)')));
      assert.ok(result.skipped.some((line) => line.includes("referenced: session file referenced by another branch")));
      assert.ok(result.skipped.some((line) => line.includes("outside: session file outside controlled directory")));
      assert.equal(existsSync(onlineFile), true, "online file with flipped casing must survive");
      assert.equal(existsSync(suspendedFile), true, "retained suspended file with flipped casing must survive");
      assert.equal(existsSync(referencedFile), true, "cross-branch file with flipped casing must survive");
      assert.equal(existsSync(outsideFile), true, "outside file with flipped casing must survive");
      assert.equal(existsSync(retiredFile), false, "controlled discarded file with flipped casing must be removed");
      assert.equal(existsSync(orphanFile), false, "unreferenced orphan file must be removed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("P1 #2: GC never deletes a controlled sessionFile shared with an active or retained worker (even with --ignore-branches)", async () => {
  for (const ignoreBranches of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "pi-delegation-shared-jsonl-"));
    try {
      const group = sessionGroupDir(root, "main");
      await mkdir(group, { recursive: true });
      const sharedOnlineFile = join(group, "shared-online.jsonl");
      const sharedRetainedFile = join(group, "shared-retained.jsonl");
      const unsharedDiscardedFile = join(group, "unshared-discarded.jsonl");
      for (const file of [sharedOnlineFile, sharedRetainedFile, unsharedDiscardedFile]) {
        await writeFile(file, "", "utf8");
      }

      const { store, context } = createFakeStore();
      store.setMode({ enabled: true, epoch: 1 });

      // Discarded w-old shares sharedOnlineFile with online w-new (with flipped casing on Windows).
      const oldOnlinePath =
        process.platform === "win32" ? flipWindowsPathCase(sharedOnlineFile) : sharedOnlineFile;
      putWorker(
        store,
        worker("w-new", {
          status: "idle",
          lifecycle: "active",
          sessionFile: sharedOnlineFile,
        }),
      );
      putWorker(
        store,
        worker("w-old", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 10,
          sessionFile: oldOnlinePath,
        }),
      );

      // Discarded w-old-2 shares sharedRetainedFile with offline w-other (not targeted by workers filter).
      putWorker(
        store,
        worker("w-other", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 11,
          sessionFile: sharedRetainedFile,
        }),
      );
      putWorker(
        store,
        worker("w-old-2", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 12,
          sessionFile: sharedRetainedFile,
        }),
      );

      // Unshared discarded worker should still have its file cleaned up normally.
      putWorker(
        store,
        worker("w-unshared", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 13,
          sessionFile: unsharedDiscardedFile,
        }),
      );

      const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: root });
      manager.setMainSession("main", join(root, "main.jsonl"));

      // Dry-run must not report either shared file for deletion.
      const dry = await runDelegationGc(context, manager, root, {
        workers: ["w-old", "w-old-2", "w-unshared"],
        ignoreBranches,
        dryRun: true,
      });
      assert.equal(
        dry.files.some((f) => normalizeSessionPathKey(f) === normalizeSessionPathKey(sharedOnlineFile)),
        false,
        `dry-run (ignoreBranches=${ignoreBranches}) must not schedule sharedOnlineFile for removal`,
      );
      assert.equal(
        dry.files.some((f) => normalizeSessionPathKey(f) === normalizeSessionPathKey(sharedRetainedFile)),
        false,
        `dry-run (ignoreBranches=${ignoreBranches}) must not schedule sharedRetainedFile for removal`,
      );

      // Real GC removes w-old, w-old-2, w-unshared from state, keeps w-new & w-other,
      // physically deletes ONLY unsharedDiscardedFile, and NEVER deletes shared files.
      const result = await runDelegationGc(context, manager, root, {
        workers: ["w-old", "w-old-2", "w-unshared"],
        ignoreBranches,
      });
      assert.deepEqual([...result.workers].sort(), ["w-old", "w-old-2", "w-unshared"]);
      assert.equal(store.getWorker("w-old"), undefined);
      assert.equal(store.getWorker("w-old-2"), undefined);
      assert.equal(store.getWorker("w-unshared"), undefined);
      assert.equal(store.getWorker("w-new")?.status, "idle");
      assert.equal(store.getWorker("w-other")?.name, "w-other");

      assert.ok(
        result.skipped.some((line) =>
          line.includes("w-old: session file is still used by an active or retained worker"),
        ),
        `expected skip reason for w-old (ignoreBranches=${ignoreBranches}), got: ${result.skipped.join("; ")}`,
      );
      assert.ok(
        result.skipped.some((line) =>
          line.includes("w-old-2: session file is still used by an active or retained worker"),
        ),
        `expected skip reason for w-old-2 (ignoreBranches=${ignoreBranches}), got: ${result.skipped.join("; ")}`,
      );

      assert.equal(
        existsSync(sharedOnlineFile),
        true,
        `sharedOnlineFile must NOT be deleted (ignoreBranches=${ignoreBranches})`,
      );
      assert.equal(
        existsSync(sharedRetainedFile),
        true,
        `sharedRetainedFile must NOT be deleted (ignoreBranches=${ignoreBranches})`,
      );
      assert.equal(existsSync(unsharedDiscardedFile), false, "unshared discarded file should be removed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("P2 #5: delegation_control(action:'gc') forwards tool ctx for cross-branch protection without relying on latestUiCtx", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-delegation-gc-ctx-pass-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  const prevSessionsDir = process.env.PI_DELEGATION_SESSIONS_DIR;
  delete process.env.PI_DELEGATION_ROLE;
  process.env.PI_DELEGATION_SESSIONS_DIR = root;

  try {
    const sm = SessionManager.inMemory();
    const sessionId = sm.getSessionId();
    const group = sessionGroupDir(root, sessionId);
    await mkdir(group, { recursive: true });
    const refFile = join(group, "ref-from-tool-ctx.jsonl");
    const freeFile = join(group, "free-worker.jsonl");
    await writeFile(refFile, "", "utf8");
    await writeFile(freeFile, "", "utf8");

    const anchor = sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 1 },
      workers: {
        "ref-worker": worker("ref-worker", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 10,
          sessionFile: refFile,
        }),
        "free-worker": worker("free-worker", {
          status: "offline",
          lifecycle: "discarded",
          offlineReason: "unbound",
          discardedAt: 11,
          sessionFile: freeFile,
        }),
      },
      tasks: {},
    });
    // Side branch references ONLY ref-worker (not free-worker).
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, epoch: 1, updatedAt: 2 },
      workers: {
        "ref-worker": worker("ref-worker", {
          status: "idle",
          lifecycle: "active",
          sessionFile: refFile,
        }),
      },
      tasks: {},
    });
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "side branch" }], timestamp: 3 });

    // Active branch has both workers discarded.
    sm.branch(anchor);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "active branch" }], timestamp: 4 });

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();

    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      registerShortcut() {},
      appendEntry(customType: string, data?: unknown) {
        sm.appendCustomEntry(customType, data);
      },
      getActiveTools: () => ["read", "bash"],
      setActiveTools() {},
      sendMessage() {},
      sendUserMessage() {},
    } as unknown as ExtensionAPI;

    resetBridgeSpiRegistry();
    delegationPolicyExtension(pi);
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: root, sessionsRoot: root }),
    );

    const toolCtx = {
      sessionManager: sm,
      cwd: root,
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

    try {
      // Deliberately DO NOT invoke session_start, so latestUiCtx remains undefined!
      // Fire session_tree to hydrate store from sm without touching latestUiCtx.
      for (const h of handlers.get("session_tree") ?? []) {
        await h({}, toolCtx);
      }

      const controlTool = tools.get("delegation_control")!;
      const gcRes = await controlTool.execute("tc-ctx-1", { action: "gc" }, undefined, undefined, toolCtx);

      assert.match(gcRes.content[0].text, /ref-worker: session file referenced by another branch/);
      assert.equal(existsSync(refFile), true, "tool ctx must protect cross-branch file even when latestUiCtx is unset");
      assert.equal(existsSync(freeFile), false, "unreferenced discarded file must still be swept");

      // Also verify that when latestUiCtx IS set to a stale context for the same session
      // whose tree has no side branches, the explicitly passed toolCtx still takes precedence.
      const staleCtx = {
        ...toolCtx,
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => undefined,
          getBranch: () => [],
          getTree: () => [],
          getLeafId: () => undefined,
        },
      } as unknown as ExtensionContext;
      for (const h of handlers.get("session_start") ?? []) {
        await h({}, staleCtx);
      }
      // Re-create ref-worker state on active branch and re-hydrate store via session_tree
      // (latestUiCtx still points to staleCtx!).
      sm.appendCustomEntry("delegation-state", {
        mode: { enabled: true, epoch: 1, updatedAt: 5 },
        workers: {
          "ref-worker": worker("ref-worker", {
            status: "offline",
            lifecycle: "discarded",
            offlineReason: "unbound",
            discardedAt: 10,
            sessionFile: refFile,
          }),
        },
        tasks: {},
      });
      for (const h of handlers.get("session_tree") ?? []) {
        await h({}, toolCtx);
      }
      const gcRes2 = await controlTool.execute(
        "tc-ctx-2",
        { action: "gc", dryRun: true },
        undefined,
        undefined,
        toolCtx,
      );
      assert.match(gcRes2.content[0].text, /ref-worker: session file referenced by another branch/);
      assert.equal(existsSync(refFile), true);
    } finally {
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h({}, toolCtx);
      }
      resetBridgeSpiRegistry();
    }
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    if (prevSessionsDir === undefined) delete process.env.PI_DELEGATION_SESSIONS_DIR;
    else process.env.PI_DELEGATION_SESSIONS_DIR = prevSessionsDir;
    await rm(root, { recursive: true, force: true });
  }
});
