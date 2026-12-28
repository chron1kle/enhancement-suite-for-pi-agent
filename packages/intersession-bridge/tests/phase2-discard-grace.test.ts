import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_DISCARD_GC_GRACE_MS, runDelegationGc } from "../src/index.ts";
import { upsertDiscardLedgerEntry } from "../src/runtime-profile.ts";
import { sessionGroupDir } from "../src/session-storage.ts";
import type { TaskRecord, WorkerBinding } from "../src/types.ts";
import { createFakeStore, createManager, createMockRpcClient } from "./helpers.ts";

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

interface Fixture {
  root: string;
  file: string;
  liveFile: string;
  store: ReturnType<typeof createFakeStore>["store"];
  ctx: ExtensionContext;
  manager: ReturnType<typeof createManager>;
  dispose(): Promise<void>;
}

async function setup(discardedAt: number): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "pi-p2-grace-"));
  const group = sessionGroupDir(root, "main");
  await mkdir(group, { recursive: true });
  const file = join(group, "discarded.jsonl");
  const liveFile = join(group, "discarded.delegation-live.json");
  await writeFile(file, "", "utf8");
  await writeFile(liveFile, "{}", "utf8");

  const { store, context } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  store.setWorker(
    "discarded",
    worker("discarded", {
      status: "offline",
      lifecycle: "discarded",
      offlineReason: "unbound",
      discardedAt,
      sessionFile: file,
    }),
  );
  store.setTask(task("T-1", "discarded", "SETTLED"));
  const manager = createManager(store, createMockRpcClient().client, { sessionsRoot: root });
  manager.setMainSession("main", join(root, "main.jsonl"));
  // Record the discard into the ledger at the same timestamp as the binding.
  manager.forgetDiscardLedger([]);
  const { upsertDiscardLedgerEntry } = await import("../src/runtime-profile.ts");
  upsertDiscardLedgerEntry(root, "main", {
    name: "discarded",
    profile: "worker",
    backend: "pi-rpc",
    discardedAt,
    sessionFile: file,
  });
  return {
    root,
    file,
    liveFile,
    store,
    ctx: context as ExtensionContext,
    manager,
    dispose: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function task(taskId: string, workerName: string, status: TaskRecord["status"]): TaskRecord {
  return {
    taskId,
    worker: workerName,
    spec: { taskId, worker: workerName, goal: "g", acceptance: ["a"] },
    status,
    dispatchedAt: 1,
  };
}

test("30m grace protects freshly discarded workers by default and force:true collects immediately", async () => {
  const now = 1_700_000_000_000;
  const fresh = await setup(now - 60_000);
  try {
    const result = await runDelegationGc(fresh.ctx, fresh.manager, fresh.root, { now });
    assert.equal(result.workers.length, 0, "freshly discarded worker must be skipped");
    assert.ok(result.graceProtected?.some((entry) => entry.name === "discarded"));
    assert.ok(result.skipped.some((line) => line.includes("grace-protected")));
    assert.ok(existsSync(fresh.file), "session file must be protected by grace window");
    assert.ok(existsSync(fresh.liveFile), "live telemetry sidecar must be protected");
    assert.equal(fresh.store.getWorker("discarded")?.lifecycle, "discarded");

    const forced = await runDelegationGc(fresh.ctx, fresh.manager, fresh.root, { now, force: true });
    assert.ok(forced.workers.includes("discarded"));
    assert.equal(existsSync(fresh.file), false);
    assert.equal(existsSync(fresh.liveFile), false);
  } finally {
    await fresh.dispose();
  }
});

test("grace window expires at exactly graceMs; explicit graceMs override is honored", async () => {
  const now = 1_700_000_000_000;
  const expired = await setup(now - DEFAULT_DISCARD_GC_GRACE_MS);
  try {
    const result = await runDelegationGc(expired.ctx, expired.manager, expired.root, { now });
    assert.ok(result.workers.includes("discarded"), "age >= graceMs must be collected");
  } finally {
    await expired.dispose();
  }

  const custom = await setup(now - 5 * 60_000);
  try {
    const result = await runDelegationGc(custom.ctx, custom.manager, custom.root, {
      now,
      graceMs: 60_000,
    });
    assert.ok(result.workers.includes("discarded"), "explicit graceMs override must apply");
  } finally {
    await custom.dispose();
  }
});

test("grace-protected entries from the ledger are reported even if stripped from store.workers", async () => {
  const now = 1_700_000_000_000;
  const fixture = await setup(now - 30_000);
  try {
    fixture.store.removeWorker("discarded");
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, { now });
    assert.ok(result.graceProtected?.some((entry) => entry.name === "discarded"));
    assert.ok(existsSync(fixture.file), "ledger-only grace entry must keep its session file");
  } finally {
    await fixture.dispose();
  }
});

test("recentlyDiscarded observability reports remaining grace minutes and offline history reads from ledger", async () => {
  // status() uses real Date.now(), so anchor this fixture to the real clock.
  const now = Date.now();
  const fixture = await setup(now - 120_000);
  try {
    const recent = fixture.manager.getRecentlyDiscarded({ now, graceMs: DEFAULT_DISCARD_GC_GRACE_MS, caller: "proxy" });
    assert.equal(recent.length, 1);
    assert.equal(recent[0]!.name, "discarded");
    assert.equal(recent[0]!.remainingGraceMin, 28);

    const statusLines = await fixture.manager.status(undefined, { caller: "proxy" });
    assert.ok(statusLines.some((line) => line.includes("recentlyDiscarded")));

    // Stripped from store but ledger still present -> offline history resolves via ledger.
    fixture.store.removeWorker("discarded");
    await writeFile(fixture.file, `${JSON.stringify({ role: "assistant", content: [{ type: "text", text: "offline line" }] })}\n`, "utf8");
    const entries = await fixture.manager.history("discarded", { limit: 10 });
    assert.ok(entries.some((entry) => entry.text.includes("offline line")));
  } finally {
    await fixture.dispose();
  }
});

test("ledger-only expired entry is collected, forgotten, and its in-group file deleted", async () => {
  const now = 1_700_000_000_000;
  const fixture = await setup(now - DEFAULT_DISCARD_GC_GRACE_MS);
  try {
    fixture.store.removeWorker("discarded");
    assert.ok(fixture.manager.getDiscardLedger()["discarded"], "ledger entry must exist before GC");
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, { now });
    assert.ok(result.workers.includes("discarded"));
    assert.equal(fixture.manager.getDiscardLedger()["discarded"], undefined, "ledger entry must be forgotten");
    assert.equal(existsSync(fixture.file), false);
    assert.equal(existsSync(fixture.liveFile), false);
  } finally {
    await fixture.dispose();
  }
});

test("force:true collects a fresh ledger-only entry", async () => {
  const now = 1_700_000_000_000;
  const fixture = await setup(now - 30_000);
  try {
    fixture.store.removeWorker("discarded");
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, { now, force: true });
    assert.ok(result.workers.includes("discarded"));
    assert.equal(fixture.manager.getDiscardLedger()["discarded"], undefined);
    assert.equal(existsSync(fixture.file), false);
  } finally {
    await fixture.dispose();
  }
});

test("ledger-only collection respects the requested worker filter", async () => {
  const now = 1_700_000_000_000;
  const fixture = await setup(now - DEFAULT_DISCARD_GC_GRACE_MS);
  try {
    fixture.store.removeWorker("discarded");
    upsertDiscardLedgerEntry(fixture.root, "main", {
      name: "other",
      profile: "worker",
      backend: "pi-rpc",
      discardedAt: now - DEFAULT_DISCARD_GC_GRACE_MS,
    });

    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, {
      now,
      workers: ["discarded"],
    });
    assert.ok(result.workers.includes("discarded"));
    assert.equal(result.workers.includes("other"), false, "unrequested ledger entry must be kept");
    assert.ok(fixture.manager.getDiscardLedger()["other"], "unrequested ledger entry must remain in the ledger");
  } finally {
    await fixture.dispose();
  }
});

test("keepFiles protects a ledger-only session file from physical deletion", async () => {
  const now = 1_700_000_000_000;
  const fixture = await setup(now - DEFAULT_DISCARD_GC_GRACE_MS);
  try {
    fixture.store.removeWorker("discarded");
    const result = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, {
      now,
      keepFiles: true,
    });
    assert.ok(result.workers.includes("discarded"), "ledger record is still collected");
    assert.equal(fixture.manager.getDiscardLedger()["discarded"], undefined);
    assert.equal(existsSync(fixture.file), true, "keepFiles must preserve the physical file");
  } finally {
    await fixture.dispose();
  }
});

test("negative clock skew keeps ledger entries grace-protected in GC and observability", async () => {
  const now = 1_700_000_000_000;
  const fixture = await setup(now + 60_000);
  try {
    const recent = fixture.manager.getRecentlyDiscarded({
      now,
      graceMs: DEFAULT_DISCARD_GC_GRACE_MS,
      caller: "proxy",
    });
    assert.equal(recent.length, 1, "future discardedAt (negative age) must stay visible");
    assert.equal(recent[0]!.remainingGraceMin, 30, "negative age must cap at the full grace window");

    const withBinding = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, { now });
    assert.equal(withBinding.workers.includes("discarded"), false);
    assert.equal(
      withBinding.graceProtected?.find((entry) => entry.name === "discarded")?.remainingMinutes,
      30,
    );

    fixture.store.removeWorker("discarded");
    const ledgerOnly = await runDelegationGc(fixture.ctx, fixture.manager, fixture.root, { now });
    assert.equal(ledgerOnly.workers.includes("discarded"), false, "skewed ledger entry must not be collected");
    assert.ok(ledgerOnly.graceProtected?.some((entry) => entry.name === "discarded"));
    assert.ok(existsSync(fixture.file), "skewed entry's file must be protected");
    assert.ok(fixture.manager.getDiscardLedger()["discarded"], "skewed ledger entry must remain");
  } finally {
    await fixture.dispose();
  }
});
