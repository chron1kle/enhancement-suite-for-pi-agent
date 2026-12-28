import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DAEMON_TOOL_DWELL_COOLDOWN_MS,
  DAEMON_TOOL_DWELL_ESCALATE_MS,
  DAEMON_TOOL_DWELL_WARN_MS,
  DaemonPulseEngine,
  evaluateSilentDeadlockState,
} from "../src/daemon-pulse.ts";
import { wireDaemonRuntime } from "../src/daemon-runtime.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";
import { buildTestPolicy } from "./generic-fixture.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const readDoc = (rel: string): string => readFileSync(join(POLICY_DIR, rel), "utf8");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("M106-WD-1: evaluateSilentDeadlockState detects stalled running_tool >= 900s while exempting short/detached/stoppedWaiting", () => {
  assert.equal(DAEMON_TOOL_DWELL_WARN_MS, 300_000);
  assert.equal(DAEMON_TOOL_DWELL_ESCALATE_MS, 900_000);
  assert.equal(DAEMON_TOOL_DWELL_COOLDOWN_MS, 300_000);

  // Short running_tool (< 900s) remains healthy executing.
  const healthy = evaluateSilentDeadlockState([
    {
      name: "w-short",
      status: "running_tool",
      hasActiveTask: true,
      oldestActiveTool: { toolCallId: "t1", toolName: "bash", startedAt: 0, dwellMs: 120_000 },
    },
  ]);
  assert.equal(healthy.deadlocked, false);
  assert.equal(healthy.reason, "has_executing_workers");

  // Ultra-long stalled running_tool (e.g. `find /` stuck 6 hours) closes the blindspot.
  const stalled = evaluateSilentDeadlockState([
    {
      name: "w-stuck",
      status: "running_tool",
      hasActiveTask: true,
      oldestActiveTool: { toolCallId: "t2", toolName: "bash", startedAt: 0, dwellMs: 6 * 3_600_000 },
    },
  ]);
  assert.equal(stalled.deadlocked, true);
  assert.equal(stalled.reason, "stalled_running_tool_deadlock");
  assert.deepEqual(stalled.stalledToolWorkers, ["w-stuck"]);

  // Detached bg_run only & stoppedWaiting stay exempted.
  const exempted = evaluateSilentDeadlockState([
    {
      name: "w-detached",
      status: "running_tool",
      activeToolCount: 0,
      bgJobs: [{ id: "j1", detach: true, status: "detached" }],
      statusDwellMs: 6 * 3_600_000,
    },
    {
      name: "w-stopped",
      status: "running_tool",
      stoppedWaiting: true,
      oldestActiveTool: { toolCallId: "t3", toolName: "bash", startedAt: 0, dwellMs: 6 * 3_600_000 },
    },
    {
      name: "daemon",
      resident: true,
      status: "running_tool",
      statusDwellMs: 6 * 3_600_000,
    },
  ]);
  assert.equal(exempted.deadlocked, false);
  assert.deepEqual(exempted.stalledToolWorkers, []);
});

test("M106-WD-2: 300s warns parent only, 900s escalates to parent + dynamic rootActor (deduped when equal), with cooldown & progress reset", async () => {
  const dir = makeTempDir("m106-wd-tiers-");
  try {
    let wall = 1_000_000;
    const deliveries: Array<{ target: string; message: string; urgent?: boolean }> = [];
    const metrics: Array<Record<string, unknown>> = [];
    let snapshot: Array<Record<string, unknown>> = [
      { name: "orch-a", profile: "orchestrator", status: "pending_idle", parent: "custom-root" },
      {
        name: "leaf-1",
        profile: "worker",
        backend: "pi-rpc",
        parent: "orch-a",
        status: "running_tool",
        activeToolCount: 1,
        lastDeltaAt: wall,
        oldestActiveTool: { toolCallId: "call-find", toolName: "bash", startedAt: wall, dwellMs: 0 },
      },
    ];
    const engine = new DaemonPulseEngine({
      stateDir: dir,
      now: () => wall,
      rootActor: "custom-root",
      enableSilentDeadlockWatch: false,
      enableToolDwellWatch: true,
      scheduleTimer: () => 1,
      cancelTimer: () => {},
      host: () => ({
        listWorkers: () => snapshot as never,
        deliverAdvisory: (target, message, opts) => {
          deliveries.push({ target, message, urgent: opts?.urgent });
          return { ok: true };
        },
      }),
      metrics: (ev) => metrics.push(ev),
    });

    // t=0: baseline recorded, no alert.
    assert.equal((await engine.checkToolDwellWatchdog()).warned.length, 0);
    assert.equal(deliveries.length, 0);

    // t=299s: still below warn threshold.
    wall += 299_000;
    assert.equal((await engine.checkToolDwellWatchdog()).warned.length, 0);

    // t=300s: warns parent `orch-a` only (NOT custom-root).
    wall += 1_000;
    const rWarn = await engine.checkToolDwellWatchdog();
    assert.equal(rWarn.warned.length, 1);
    assert.deepEqual(rWarn.warned[0]!.targets, ["orch-a"]);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]!.target, "orch-a");
    assert.equal(deliveries[0]!.urgent, false);
    assert.match(deliveries[0]!.message, /300s/);

    // t=305s & t=500s: suppressed by per-(worker, toolKey/stage) cooldown.
    wall += 200_000;
    assert.equal((await engine.checkToolDwellWatchdog()).warned.length, 0);
    assert.equal(deliveries.length, 1);

    // t=900s: escalates to BOTH parent `orch-a` and dynamic rootActor `custom-root`.
    wall = 1_000_000 + 900_000;
    const rEsc = await engine.checkToolDwellWatchdog();
    assert.equal(rEsc.escalated.length, 1);
    assert.deepEqual(rEsc.escalated[0]!.targets.sort(), ["custom-root", "orch-a"]);
    const escDeliveries = deliveries.slice(1);
    assert.equal(escDeliveries.length, 2);
    assert.ok(escDeliveries.every((d) => d.urgent === true));
    assert.ok(escDeliveries.some((d) => d.target === "orch-a"));
    assert.ok(escDeliveries.some((d) => d.target === "custom-root"));
    assert.ok(metrics.some((m) => m.type === "pulse_tool_dwell_alert" && m.level === "escalate"));

    // t=910s: suppressed by escalate cooldown.
    wall += 10_000;
    assert.equal((await engine.checkToolDwellWatchdog()).escalated.length, 0);

    // New tool progress (`lastDeltaAt` advances) resets timer & stage.
    snapshot = [
      { name: "orch-a", profile: "orchestrator", status: "pending_idle", parent: "custom-root" },
      {
        name: "leaf-1",
        profile: "worker",
        backend: "pi-rpc",
        parent: "orch-a",
        status: "running_tool",
        activeToolCount: 1,
        lastDeltaAt: wall,
        oldestActiveTool: { toolCallId: "call-find", toolName: "bash", startedAt: 1_000_000, dwellMs: 910_000 },
      },
    ];
    await engine.checkToolDwellWatchdog();
    wall += 299_000;
    assert.equal((await engine.checkToolDwellWatchdog()).warned.length, 0);
    wall += 1_000;
    assert.equal((await engine.checkToolDwellWatchdog()).warned.length, 1);

    // Leaving running_tool clears tracking; re-entering starts fresh.
    snapshot = [{ name: "leaf-1", status: "idle", parent: "orch-a" }];
    await engine.checkToolDwellWatchdog();
    // Dedupe check when parent === rootActor (direct child of custom-root).
    deliveries.length = 0;
    snapshot = [
      {
        name: "agy-leaf",
        profile: "worker",
        backend: "agy-cli",
        parent: "custom-root",
        status: "running_tool",
        activeToolCount: 1,
        oldestActiveTool: { toolCallId: "call-agy", toolName: "bash", startedAt: wall - 950_000, dwellMs: 950_000 },
      },
    ];
    const rSingle = await engine.checkToolDwellWatchdog();
    assert.equal(rSingle.escalated.length, 1);
    assert.deepEqual(rSingle.escalated[0]!.targets, ["custom-root"]);
    assert.equal(deliveries.length, 1, "parent === rootActor must emit only one alert (and never steer agy-cli directly)");
    assert.equal(deliveries[0]!.target, "custom-root");
    engine.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M106-WD-3: /freeze pause freezes logical dwell clock (no false positive) and exempts detached bg_run / stoppedWaiting / offline / idle", async () => {
  const dir = makeTempDir("m106-wd-freeze-");
  try {
    let wall = 1_000_000;
    let paused = false;
    let pausedOffset = 0;
    const deliveries: Array<{ target: string; message: string }> = [];
    const engine = new DaemonPulseEngine({
      stateDir: dir,
      now: () => wall,
      isPaused: () => paused,
      getPausedOffsetMs: () => pausedOffset,
      rootActor: "root-ui",
      enableSilentDeadlockWatch: false,
      enableToolDwellWatch: true,
      scheduleTimer: () => 1,
      cancelTimer: () => {},
      host: () => ({
        listWorkers: () =>
          [
            {
              name: "w-active",
              status: "running_tool",
              parent: "root-ui",
              activeToolCount: 1,
              oldestActiveTool: { toolCallId: "c1", toolName: "bash", startedAt: 1_000_000, dwellMs: 0 },
            },
            {
              name: "w-detach",
              status: "running_tool",
              parent: "root-ui",
              activeToolCount: 0,
              bgJobs: [{ id: "bg1", detach: true, status: "detached" }],
              statusDwellMs: 1_200_000,
            },
            {
              name: "w-stopped",
              status: "running_tool",
              parent: "root-ui",
              stoppedWaiting: true,
              oldestActiveTool: { toolCallId: "c2", toolName: "bash", startedAt: 0, dwellMs: 1_200_000 },
            },
            { name: "w-idle", status: "idle", parent: "root-ui", statusDwellMs: 1_200_000 },
            { name: "w-off", status: "offline", parent: "root-ui", statusDwellMs: 1_200_000 },
          ] as never,
        deliverAdvisory: (target, message) => {
          deliveries.push({ target, message });
          return { ok: true };
        },
      }),
    });

    await engine.checkToolDwellWatchdog();
    // Advance 200s active -> enter /freeze for 1000s wall time.
    wall += 200_000;
    paused = true;
    wall += 1_000_000;
    assert.equal((await engine.checkToolDwellWatchdog()).warned.length, 0);
    assert.equal(deliveries.length, 0, "must not alert during /freeze");

    // Unfreeze: logical dwell is still 200s (1200s wall - 1000s paused offset).
    pausedOffset = 1_000_000;
    paused = false;
    const afterResume = await engine.checkToolDwellWatchdog();
    assert.equal(afterResume.warned.length, 0);
    assert.equal(afterResume.escalated.length, 0);

    // Advance 100s more logical time -> hits exact 300s warn for w-active ONLY.
    wall += 100_000;
    const warned = await engine.checkToolDwellWatchdog();
    assert.deepEqual(
      warned.warned.map((w) => w.worker),
      ["w-active"],
    );
    assert.equal(deliveries.length, 1);
    engine.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M106-WD-4: enableToolDwellWatch:false disables watchdog and wireDaemonRuntime preserves test isolation", async () => {
  const dir = makeTempDir("m106-wd-disable-");
  try {
    const deliveries: string[] = [];
    const engine = new DaemonPulseEngine({
      stateDir: dir,
      enableToolDwellWatch: false,
      host: () => ({
        listWorkers: () =>
          [
            {
              name: "w-stuck",
              status: "running_tool",
              parent: "proxy",
              activeToolCount: 1,
              oldestActiveTool: { toolCallId: "c1", toolName: "bash", startedAt: 0, dwellMs: 2_000_000 },
            },
          ] as never,
        deliverAdvisory: (_t, msg) => {
          deliveries.push(msg);
          return { ok: true };
        },
      }),
    });
    const res = await engine.checkToolDwellWatchdog();
    assert.equal(res.checked, 0);
    assert.equal(deliveries.length, 0);
    engine.dispose();

    const policy = buildTestPolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") });
    const handle = wireDaemonRuntime(policy, {
      stateDir: join(dir, "state"),
      persistentRoot: dir,
      enableSilentDeadlockWatch: false,
      scheduleTimer: () => 1,
      cancelTimer: () => {},
    });
    assert.ok(handle.getPulseEngine());
    handle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M106-PROMPT: leaf-*.md & worker.md include find / & timeout redline with byte-exact mirror and intact daemon.md", () => {
  for (const profile of ["worker", "read-only"] as const) {
    for (const backend of ["pi-rpc", "agy-cli"] as const) {
      const composed = composeLeafPrompt(profile, backend, { profileDir: POLICY_DIR });
      assert.ok(composed.content.includes("Windows Git Bash / MSYS2"), `${profile}/${backend}`);
      assert.ok(composed.content.includes("`find /`"), `${profile}/${backend}`);
      assert.ok(composed.content.includes("`timeout`（秒）"), `${profile}/${backend}`);
      if (profile === "read-only") {
        assert.equal(composed.content.includes("`bash`"), false, `read-only/${backend} must not contain backticked bash`);
      }
    }
  }
  const workerComposed = composeLeafPrompt("worker", "pi-rpc", { profileDir: POLICY_DIR }).content;
  const workerMd = readDoc("worker.md");
  assert.equal(workerMd, workerComposed, "worker.md must be byte-identical to composeLeafPrompt('worker','pi-rpc')");
  assert.ok(workerMd.includes("`bash`"));
  assert.ok(workerMd.includes("`find /`"));
  assert.equal((readDoc("daemon.md").match(/^## /gm) ?? []).length, 15, "daemon.md must stay 15 chapters");
});
