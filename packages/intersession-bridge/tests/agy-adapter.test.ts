import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AGY_PROMPT_OVERFLOW_BYTES,
  AGY_READ_ONLY_FIRST_TURN_CONSTRAINT,
  AGY_READ_ONLY_RESUME_REMINDER,
  AgyCliAdapter,
  buildAgyArgs,
  classifyAgyErrorRetryability,
  DEFAULT_AGY_MAX_RETRIES,
  DEFAULT_AGY_MAX_ZERO_ACTIVITY_MS,
  DEFAULT_AGY_PROBE_INTERVAL_MS,
  DEFAULT_AGY_RETRY_DELAYS_MS,
  DEFAULT_AGY_TIMEOUT,
  defaultAgyProcessRunner,
  defaultAgyProcessTreeProber,
  extractAgyJsonPayload,
  isFatalAgyError,
  mapThinkingToAgyEffort,
  normalizeBackendName,
  resolveAgyMode,
  stripAgyProviderPrefix,
  type AgyProcessRequest,
  type AgyProcessTreeSample,
} from "../src/agy-adapter.ts";

const SYNTH_AGY_MODELS = [
  {
    provider: "agy",
    id: "synth-cli-xhigh",
    name: "Synth CLI (xhigh)",
    contextWindow: 1_000_000,
    reasoning: true,
  },
  {
    provider: "agy",
    id: "synth-cli-low",
    name: "Synth CLI (low)",
    contextWindow: 1_000_000,
    reasoning: true,
  },
] as const;
import { DelegationIpcServer } from "../src/ipc-server.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { DelegationStateStore } from "../src/state.ts";
import type { TurnSettledNotice } from "../src/types.ts";
import type { WorkerErrorNotice } from "../src/worker-manager.ts";
import { createFakeStore, createManager, createMockRpcClient, waitForMicrotasks } from "./helpers.ts";

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

test("agy CLI argument builder enforces redlines, mode/permission mapping, effort, and >24KB prompt spill", async () => {
  assert.equal(normalizeBackendName("agy"), "agy-cli");
  assert.equal(normalizeBackendName("AGY-CLI"), "agy-cli");
  assert.equal(normalizeBackendName(undefined), "pi-rpc");

  // Effort mapping
  assert.equal(mapThinkingToAgyEffort("off"), "none");
  assert.equal(mapThinkingToAgyEffort("minimal"), "none");
  assert.equal(mapThinkingToAgyEffort("low"), "low");
  assert.equal(mapThinkingToAgyEffort("medium"), "medium");
  assert.equal(mapThinkingToAgyEffort("high"), "high");
  assert.equal(mapThinkingToAgyEffort("xhigh"), "xhigh");
  assert.equal(mapThinkingToAgyEffort("max"), "max");
  assert.equal(mapThinkingToAgyEffort(undefined), undefined);

  // Mode & permission mapping (no --mode plan anywhere)
  assert.deepEqual(resolveAgyMode(["read", "grep", "find", "ls"], { readOnly: false }), {
    mode: "auto",
    skipPermissions: false,
    sandbox: true,
  });
  assert.deepEqual(resolveAgyMode(["read", "bash", "edit"], { readOnly: true }), {
    mode: "auto",
    skipPermissions: false,
    sandbox: true,
  });
  assert.deepEqual(resolveAgyMode(["read", "task_status"]), {
    mode: "auto",
    skipPermissions: false,
    sandbox: true,
  });
  assert.deepEqual(resolveAgyMode(["read", "edit"], { readOnly: false }), {
    mode: "accept-edits",
    skipPermissions: true,
    sandbox: false,
  });
  assert.deepEqual(resolveAgyMode([], { readOnly: false }), {
    mode: "accept-edits",
    skipPermissions: true,
    sandbox: false,
  });

  // Unconfigured agy model omits --model cleanly instead of falling back to private defaults
  assert.equal(stripAgyProviderPrefix(undefined), undefined);
  const noModelArgs = buildAgyArgs({
    mode: "auto",
    skipPermissions: false,
    sandbox: true,
    promptArg: "Audit repo",
  });
  assert.equal(noModelArgs.includes("--model"), false);

  // Default timeout is 24h and output format is stream-json; explicit timeout overrides it
  assert.equal(DEFAULT_AGY_TIMEOUT, "24h");
  const defaultAutoArgs = buildAgyArgs({
    mode: "auto",
    model: "agy/synth-cli-xhigh",
    skipPermissions: false,
    sandbox: true,
    promptArg: "Audit repo",
  });
  assert.equal(defaultAutoArgs[defaultAutoArgs.indexOf("--output-format") + 1], "stream-json");
  assert.equal(defaultAutoArgs[defaultAutoArgs.indexOf("--print-timeout") + 1], "24h");
  assert.equal(defaultAutoArgs[defaultAutoArgs.indexOf("--mode") + 1], "auto");
  assert.equal(defaultAutoArgs.includes("--sandbox"), true);
  assert.equal(defaultAutoArgs.includes("--dangerously-skip-permissions"), false);
  assert.equal(defaultAutoArgs.includes("plan"), false);

  const autoArgs = buildAgyArgs({
    mode: "auto",
    model: "agy/synth-cli-xhigh",
    timeout: "5m",
    effort: "none",
    skipPermissions: false,
    sandbox: true,
    resumeId: "conv-123",
    promptArg: "Review architecture",
  });
  assert.equal(
    autoArgs.includes("--disable-slash-commands"),
    false,
    "must never pass --disable-slash-commands",
  );
  assert.equal(autoArgs.includes("--dangerously-skip-permissions"), false);
  assert.equal(autoArgs[autoArgs.indexOf("--output-format") + 1], "stream-json");
  assert.equal(autoArgs[autoArgs.indexOf("--print-timeout") + 1], "5m");
  const modelIdx = autoArgs.indexOf("--model");
  assert.equal(autoArgs[modelIdx + 1], "synth-cli-xhigh");
  const effortIdx = autoArgs.indexOf("--effort");
  assert.equal(autoArgs[effortIdx + 1], "none");
  const resumeIdx = autoArgs.indexOf("-r");
  assert.equal(autoArgs[resumeIdx + 1], "conv-123");
  assert.equal(autoArgs.at(-2), "-p", "-p must always sit at the very end");
  assert.equal(autoArgs.at(-1), "Review architecture");

  // >24KB prompt overflow spill + --add-dir + pointer prompt via AgyCliAdapter
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-spill-test-"));
  try {
    const cwdDir = join(tempRoot, "repo");
    const spillDir = join(tempRoot, "spilled-prompts");
    const capturedCalls: AgyProcessRequest[] = [];
    let capturedSpillContent: string | undefined;

    const adapter = new AgyCliAdapter({
      cwd: cwdDir,
      // Isolate from any ambient PI_DELEGATION_PROFILE_DIR (e.g. a delegation harness):
      // this test asserts the spilled file equals the prompt byte-for-byte, with no worker.md injection.
      profileDir: cwdDir,
      spillDir,
      model: "agy/synth-cli-high",
      thinkingLevel: "off",
      tools: ["read", "bash", "edit", "write"],
      profile: "worker",
      sandbox: true,
      runner: async (req) => {
        capturedCalls.push(req);
        // Cleanup hook #1 unlinks the spilled file in finally once the runner
        // settles, so capture its bytes while the runner is still active.
        const pointer = req.args.at(-1) ?? "";
        const spillMatch = pointer.match(/"([^"]+\.md)"/);
        if (spillMatch?.[1]) {
          try {
            capturedSpillContent = await readFile(spillMatch[1], "utf8");
          } catch {
            capturedSpillContent = undefined;
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-large-1",
            status: "SUCCESS",
            response: "Processed large prompt.",
          }),
          stderr: "",
        };
      },
    });

    assert.deepEqual(adapter.capabilities, {
      persistentProcess: false,
      liveSteer: false,
      hotModelSwitch: false,
      nativeToolTelemetry: false,
      interactiveAsk: false,
    });

    await adapter.start();
    const hugePrompt = `HEADER\n${"细节说明与代码上下文 ".repeat(1200)}\nFOOTER`;
    assert.ok(Buffer.byteLength(hugePrompt, "utf8") > AGY_PROMPT_OVERFLOW_BYTES);

    await adapter.promptAndWait(hugePrompt);
    await adapter.stop();

    assert.equal(capturedCalls.length, 1);
    const args = capturedCalls[0]!.args;
    assert.equal(args.includes("--disable-slash-commands"), false);
    assert.ok(args.includes("--dangerously-skip-permissions"));
    assert.equal(args.includes("--sandbox"), false, "writable worker must not pass --sandbox");
    assert.equal(args[args.indexOf("--mode") + 1], "accept-edits");
    assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
    assert.equal(args[args.indexOf("--print-timeout") + 1], "24h");
    assert.equal(args[args.indexOf("--model") + 1], "synth-cli-high");
    assert.equal(args[args.indexOf("--effort") + 1], "none");
    assert.equal(args.includes("-r"), false, "first turn must not pass -r");
    assert.equal(args.at(-2), "-p");

    const addDirIdx = args.indexOf("--add-dir");
    assert.ok(addDirIdx >= 0, "spilled prompt outside cwd must append --add-dir");
    assert.equal(args[addDirIdx + 1], spillDir);

    const pointerPrompt = args.at(-1)!;
    assert.ok(Buffer.byteLength(pointerPrompt, "utf8") < 512);
    const match = pointerPrompt.match(/"([^"]+\.md)"/);
    assert.ok(match?.[1], "pointer prompt must reference spilled markdown file");
    assert.equal(capturedSpillContent, hugePrompt);
    // Cleanup hook #1: the spilled file is removed once the single execution settles.
    assert.equal(existsSync(match![1]!), false, "spilled prompt must be unlinked after the turn");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("tolerates leading warning lines, persists conversation_id across multi-turn resume, and writes JSONL history", async () => {
  // Direct unit check on noisy multi-line stdout
  const noisyStdout = [
    "WARNING: experimental flag active {hint: ignore}",
    "[agy] checking local cache...",
    "{",
    '  "conversation_id": "conv-noisy-99",',
    '  "status": "SUCCESS",',
    '  "response": "Line 1 with {braces}\\nLine 2 ok",',
    '  "duration_seconds": 1.42,',
    '  "num_turns": 2',
    "}",
  ].join("\n");
  const parsed = extractAgyJsonPayload(noisyStdout);
  assert.equal(parsed?.conversation_id, "conv-noisy-99");
  assert.equal(parsed?.status, "SUCCESS");
  assert.equal(parsed?.response, "Line 1 with {braces}\nLine 2 ok");

  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-turns-"));
  try {
    const { store, appended, context } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const calls: AgyProcessRequest[] = [];
    const settledNotices: TurnSettledNotice[] = [];

    const runner = async (req: AgyProcessRequest) => {
      calls.push(req);
      const turnNum = calls.length;
      return {
        exitCode: 0,
        stdout: [
          `[warn] agy turn #${turnNum} diagnostic banner`,
          JSON.stringify({
            conversation_id: "conv-session-777",
            status: "SUCCESS",
            response: `Turn ${turnNum} completed cleanly.`,
            duration_seconds: 0.5,
            num_turns: 1,
          }),
        ].join("\n"),
        stderr: "",
      };
    };

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-agy-1",
      allowedWorkerTools: ["read", "grep", "find", "ls"],
      defaultTools: ["read", "grep", "find", "ls"],
      agyRunner: runner,
      onTurnSettled: (notice) => {
        settledNotices.push(notice);
      },
    });

    // Bind using alias "agy" -> normalized to "agy-cli"
    const binding = await manager.bind({
      name: "agy-reviewer",
      cwd: tempRoot,
      backend: "agy",
      profile: "read-only",
      tools: ["read", "grep"],
    });
    assert.equal(binding.backend, "agy-cli");
    assert.ok(binding.sessionFile);

    // Between turns, verifyWorkers must report idle (never offline) for persistentProcess=false
    const preVerify = await manager.verifyWorkers("agy-reviewer");
    assert.equal(preVerify[0]?.status, "idle");
    assert.ok(preVerify[0]?.rpcStatus.includes("on-demand"));

    // Turn 1: no -r, extracts conversation_id
    await manager.dispatch({
      taskId: "T-AGY-1",
      worker: "agy-reviewer",
      goal: "Audit module A",
      acceptance: ["audit finished"],
    });
    await waitUntil(() => settledNotices.length === 1);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.args.includes("-r"), false);
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--mode") + 1], "auto");
    assert.equal(calls[0]!.args.includes("--sandbox"), true);
    assert.equal(calls[0]!.args.includes("--dangerously-skip-permissions"), false);
    assert.equal(settledNotices[0]!.text, "Turn 1 completed cleanly.");
    assert.equal(store.getWorker("agy-reviewer")?.remoteSessionId, "conv-session-777");
    assert.equal(store.getWorker("agy-reviewer")?.status, "idle");
    assert.ok((store.getWorker("agy-reviewer")?.lastProcessedOutputAt ?? 0) > 0);

    // Turn 2: dispatch automatically passes -r conv-session-777
    await manager.dispatch({
      taskId: "T-AGY-2",
      worker: "agy-reviewer",
      goal: "Follow up on finding #2",
      acceptance: ["follow-up answered"],
    });
    await waitUntil(() => settledNotices.length === 2);

    assert.equal(calls.length, 2);
    const rIdx2 = calls[1]!.args.indexOf("-r");
    assert.ok(rIdx2 >= 0, "second turn must include -r");
    assert.equal(calls[1]!.args[rIdx2 + 1], "conv-session-777");
    assert.equal(settledNotices[1]!.text, "Turn 2 completed cleanly.");

    // Online worker_history
    const onlineHistory = await manager.history("agy-reviewer", { limit: 20 });
    assert.equal(onlineHistory.length, 4);
    assert.ok(onlineHistory.every((e) => e.source === "online"));
    assert.equal(onlineHistory[1]?.text, "Turn 1 completed cleanly.");
    assert.equal(onlineHistory[3]?.text, "Turn 2 completed cleanly.");

    // Suspend -> offline JSONL worker_history + branch state reload preserves remoteSessionId
    await manager.stopAll({ suspendForResume: true, reason: "suspended" });
    assert.equal(store.getWorker("agy-reviewer")?.status, "offline");
    assert.equal(store.getWorker("agy-reviewer")?.lifecycle, "suspended");
    const offlineHistory = await manager.history("agy-reviewer", { limit: 20 });
    assert.equal(offlineHistory.length, 4);
    assert.ok(offlineHistory.every((e) => e.source === "file"));
    assert.equal(offlineHistory[3]?.text, "Turn 2 completed cleanly.");

    // Simulate branch reload + resume bind -> Turn 3 keeps -r conv-session-777
    const branchEntries = appended.map((item, idx) => ({
      id: `state-${idx}`,
      type: "custom",
      customType: item.customType,
      data: item.data,
    }));
    const reloadedPi = {
      appendEntry: () => {},
    } as never;
    const reloadedStore = new DelegationStateStore(reloadedPi);
    (context.sessionManager as unknown as { getBranch: () => unknown[] }).getBranch = () =>
      branchEntries;
    reloadedStore.load(context);
    const persisted = reloadedStore.getWorker("agy-reviewer");
    assert.equal(persisted?.remoteSessionId, "conv-session-777");

    const resumedManager = createManager(reloadedStore, createMockRpcClient().client, {
      allowedWorkerTools: ["read", "grep"],
      defaultTools: ["read", "grep"],
      agyRunner: runner,
      onTurnSettled: (notice) => {
        settledNotices.push(notice);
      },
    });
    await resumedManager.bind({
      name: "agy-reviewer",
      cwd: tempRoot,
      backend: persisted!.backend,
      profile: persisted!.profile,
      sessionFile: persisted!.sessionFile,
      remoteSessionId: persisted!.remoteSessionId,
      tools: persisted!.tools,
    });
    await resumedManager.dispatch({
      taskId: "T-AGY-3",
      worker: "agy-reviewer",
      goal: "Third resumed turn",
      acceptance: ["resumed"],
    });
    await waitUntil(() => settledNotices.length === 3);
    const rIdx3 = calls[2]!.args.indexOf("-r");
    assert.ok(rIdx3 >= 0);
    assert.equal(calls[2]!.args[rIdx3 + 1], "conv-session-777");

    await resumedManager.unbind("agy-reviewer");
    assert.equal(reloadedStore.getWorker("agy-reviewer")?.status, "offline");
    assert.equal(reloadedStore.getWorker("agy-reviewer")?.lifecycle, "discarded");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("agy failure modes surface objective error status, onWorkerError, and error history entries", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-err-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const errors: WorkerErrorNotice[] = [];
    let runnerCalls = 0;
    let scenario: "nonzero" | "bad_status" = "nonzero";

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-err",
      allowedWorkerTools: ["read"],
      defaultTools: ["read"],
      onWorkerError: (notice) => {
        errors.push(notice);
      },
      agyRunner: async () => {
        runnerCalls += 1;
        if (scenario === "nonzero") {
          return {
            exitCode: 2,
            stdout: "",
            stderr: "FATAL: authentication token expired",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-err-2",
            status: "ERROR",
            error: "Quota exhausted on synth pool",
          }),
          stderr: "HTTP 429 from upstream",
        };
      },
    });

    await manager.bind({
      name: "agy-err",
      cwd: tempRoot,
      backend: "agy-cli",
      tools: ["read"],
    });

    await manager.dispatch({
      taskId: "T-ERR-1",
      worker: "agy-err",
      goal: "Trigger non-zero exit",
      acceptance: ["error captured"],
    });
    await waitUntil(() => errors.length === 1 && store.getTask("T-ERR-1")?.status === "FAILED");
    assert.equal(runnerCalls, 1, "fatal auth error must fail without retrying");
    assert.equal(store.getWorker("agy-err")?.status, "error");
    assert.match(errors[0]!.errorMessage, /authentication token expired/);

    // Idle steer retries and hits status !== SUCCESS failure
    scenario = "bad_status";
    await manager.steer("T-ERR-1", "Retry after refresh");
    await waitUntil(() => errors.length === 2 && store.getWorker("agy-err")?.status === "error");
    assert.equal(runnerCalls, 2, "fatal quota exhaustion must fail without retrying");
    assert.match(errors[1]!.errorMessage, /Quota exhausted on synth pool/);

    const errHistory = await manager.history("agy-err", { onlyErrors: true, limit: 10 });
    assert.equal(errHistory.length, 2);
    assert.ok(errHistory.every((e) => e.isError === true));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("capability negotiation: rejects live steer while running, allows idle steer, switches models, and aborts real child processes", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-cap-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const calls: AgyProcessRequest[] = [];
    const settled: TurnSettledNotice[] = [];
    let releaseFirstTurn: (() => void) | undefined;

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-cap",
      allowedWorkerTools: ["read", "bash", "edit", "worker_bind", "delegate_task", "task_status"],
      defaultTools: ["read", "bash", "edit"],
      backendPolicies: {
        "agy-cli": {
          defaultModel: "synth-cli-xhigh",
          defaultThinkingLevel: "xhigh",
          builtinModels: [...SYNTH_AGY_MODELS],
        },
      },
      onTurnSettled: (notice) => {
        settled.push(notice);
      },
      agyRunner: async (req) => {
        calls.push(req);
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
          });
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-cap-1",
            status: "SUCCESS",
            response: `Done with model ${req.args[req.args.indexOf("--model") + 1]}`,
          }),
          stderr: "",
        };
      },
    });

    await manager.bind({
      name: "agy-dev",
      cwd: tempRoot,
      backend: "agy-cli",
      tools: ["read", "bash", "edit"],
    });

    // Policy-injected synthetic catalog works and excludes unlisted models
    const listedUnknown = await manager.listWorkerModels("agy-dev", "nonexistent");
    assert.equal(listedUnknown.models.length, 0);
    const listed = await manager.listWorkerModels("agy-dev", "synth-cli-low");
    assert.equal(listed.models.length, 1);
    assert.equal(listed.models[0]?.fullId, "agy/synth-cli-low");

    // Start Turn 1 (blocks until releaseFirstTurn)
    await manager.dispatch({
      taskId: "T-CAP-1",
      worker: "agy-dev",
      goal: "Implement feature",
      acceptance: ["feature done"],
    });
    await waitUntil(() => calls.length === 1);

    // Live steer while streaming must fail with actionable guidance
    await assert.rejects(
      manager.steer("T-CAP-1", "interrupt mid-flight"),
      /does not support live steering/,
    );

    // Switching model while streaming succeeds and returns next-turn note
    const switchedMidRun = await manager.setWorkerModel("agy-dev", {
      model: "agy/synth-cli-low:low",
    });
    assert.equal(switchedMidRun.model, "agy/synth-cli-low");
    assert.equal(switchedMidRun.thinkingLevel, "low");
    assert.equal(switchedMidRun.isStreaming, true);
    assert.ok(switchedMidRun.note);

    // Release Turn 1
    releaseFirstTurn?.();
    await waitUntil(() => settled.length === 1);
    assert.equal(store.getWorker("agy-dev")?.status, "idle");

    // Idle steer now runs Turn 2 with new model, effort=low, and -r conv-cap-1
    await manager.steer("T-CAP-1", "Now refine edge cases");
    await waitUntil(() => settled.length === 2);
    assert.equal(calls.length, 2);
    const secondArgs = calls[1]!.args;
    assert.equal(secondArgs[secondArgs.indexOf("--model") + 1], "synth-cli-low");
    assert.equal(secondArgs[secondArgs.indexOf("--effort") + 1], "low");
    assert.equal(secondArgs[secondArgs.indexOf("-r") + 1], "conv-cap-1");

    // Real child process abort verification via defaultAgyProcessRunner (zero network, local node sleep)
    const errorsOnAbort: WorkerErrorNotice[] = [];
    const abortManager = createManager(store, createMockRpcClient().client, {
      allowedWorkerTools: ["read"],
      defaultTools: ["read"],
      agyBin: process.execPath,
      onWorkerError: (err) => errorsOnAbort.push(err),
      agyRunner: (req) =>
        defaultAgyProcessRunner({
          ...req,
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 30000)"],
        }),
    });
    await abortManager.bind({
      name: "agy-abortable",
      cwd: tempRoot,
      backend: "agy-cli",
      tools: ["read"],
    });
    await abortManager.dispatch({
      taskId: "T-ABORT-1",
      worker: "agy-abortable",
      goal: "Long running agy call",
      acceptance: ["aborted cleanly"],
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await abortManager.abort("T-ABORT-1");
    assert.equal(store.getTask("T-ABORT-1")?.status, "ABORTED");
    assert.equal(store.getWorker("agy-abortable")?.status, "idle");
    assert.equal(errorsOnAbort.length, 0, "abort must not emit a spurious worker error");

    // Orchestrator parent worker binding an agy-cli subworker through IPC
    await manager.bind({
      name: "orch-parent",
      cwd: tempRoot,
      profile: "orchestrator",
      tools: ["read", "worker_bind", "delegate_task", "task_status"],
    });
    const ipcServer = new DelegationIpcServer(
      (token) => manager.resolveIpcCaller(token),
      (caller, action, args) => manager.dispatchIpc(caller, action, args),
    );
    const ipcUrl = await ipcServer.start();
    try {
      const token = manager.issueIpcToken("orch-parent");
      const resp = await fetch(`${ipcUrl}/bind`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "agy-subworker",
          cwd: tempRoot,
          backend: "agy-cli",
          profile: "read-only",
          tools: ["read"],
        }),
      });
      assert.equal(resp.status, 200);
      const subBinding = store.getWorker("agy-subworker");
      assert.equal(subBinding?.backend, "agy-cli");
      assert.equal(subBinding?.parent, "orch-parent");
    } finally {
      await ipcServer.stop();
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("stream-json relays NDJSON lines incrementally, drives running_tool/waiting_llm transitions, updates live tracker & usage, and persists init conversation_id on abort", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-stream-"));
  try {
    // 1. Live streaming child process via defaultAgyProcessRunner through WorkerManager
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const settledNotices: TurnSettledNotice[] = [];
    const observedStatuses: string[] = [];

    const streamScript = `
      const lines = [
        JSON.stringify({ event: "init", conversation_id: "conv-stream-live-1", init: { model: "synth-cli-xhigh", cwd: ".", tools: ["read_file"], permission_mode: "auto" } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-stream-live-1", step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { AbsolutePath: "src/agy-adapter.ts", StartLine: 1 } } } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-stream-live-1", step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", duration_seconds: 0.45, tool_info: { name: "read_file", parameters: { AbsolutePath: "src/agy-adapter.ts", StartLine: 1 }, output: "export const DEFAULT_AGY_TIMEOUT = '24h';" } } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-stream-live-1", step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } } } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-stream-live-1", step_index: 3, state: "ERROR", step_type: "tool", tool_name: "run_command", duration_seconds: 0.12, tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, error: { message: "Command failed" } } } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-stream-live-1", step_index: 4, state: "ACTIVE", step_type: "agent_response", text_delta: "First line\\n" } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-stream-live-1", step_index: 4, state: "DONE", step_type: "agent_response", text_delta: "Second line", duration_seconds: 1.25, usage: { input_tokens: 2333, output_tokens: 53, thinking_tokens: 36, cache_read_tokens: 12158, total_tokens: 2386 } } }),
        JSON.stringify({ event: "result", result: { conversation_id: "conv-stream-live-1", status: "SUCCESS", response: "First line\\nSecond line", duration_seconds: 2.5, num_turns: 1, usage: { input_tokens: 16705, output_tokens: 141, thinking_tokens: 97, cache_read_tokens: 12158, total_tokens: 16846 } } }),
      ];
      let idx = 0;
      const sendNext = () => {
        if (idx >= lines.length) return;
        const line = lines[idx++] + "\\n";
        // Split line 1 across two stdout chunks to verify chunk line-buffering
        if (idx === 1) {
          process.stdout.write(line.slice(0, 25));
          setTimeout(() => { process.stdout.write(line.slice(25)); setTimeout(sendNext, 25); }, 10);
          return;
        }
        process.stdout.write(line);
        setTimeout(sendNext, 25);
      };
      sendNext();
    `;

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-stream",
      allowedWorkerTools: ["read", "grep"],
      defaultTools: ["read", "grep"],
      onTurnSettled: (notice) => {
        settledNotices.push(notice);
      },
      agyRunner: (req) =>
        defaultAgyProcessRunner({
          ...req,
          command: process.execPath,
          args: ["-e", streamScript],
        }),
    });

    const unsubUi = manager.onUiChange(() => {
      const s = store.getWorker("agy-streamer")?.status;
      if (s && observedStatuses.at(-1) !== s) observedStatuses.push(s);
    });

    await manager.bind({
      name: "agy-streamer",
      cwd: tempRoot,
      backend: "agy-cli",
      profile: "read-only",
      tools: ["read", "grep"],
    });

    await manager.dispatch({
      taskId: "T-STREAM-1",
      worker: "agy-streamer",
      goal: "Stream NDJSON check",
      acceptance: ["stream relayed"],
    });

    // Wait until init sets remoteSessionId while the run is still active or settled
    await waitUntil(() => store.getWorker("agy-streamer")?.remoteSessionId === "conv-stream-live-1");
    await waitUntil(() => settledNotices.length === 1);
    unsubUi();

    assert.ok(observedStatuses.includes("running_tool"), "must enter running_tool on step_update tool ACTIVE");
    assert.ok(observedStatuses.includes("waiting_llm"), "must return to waiting_llm after tool DONE/ERROR");
    assert.equal(store.getWorker("agy-streamer")?.status, "idle");
    assert.equal(settledNotices[0]!.text, "First line\nSecond line");
    assert.deepEqual(
      settledNotices[0]!.telemetry.tools.map((t) => ({ toolName: t.toolName, isError: t.isError })),
      [
        { toolName: "read_file", isError: false },
        { toolName: "run_command", isError: true },
      ],
    );

    const liveSnap = manager.getLiveSnapshot("agy-streamer", 10);
    assert.ok(liveSnap.lines.some((l) => l.includes("→ read_file src/agy-adapter.ts:1")));
    assert.ok(liveSnap.lines.some((l) => l.includes("✗ run_command failed: Command failed")));
    assert.ok(liveSnap.lines.some((l) => l === "First line"));
    assert.ok(liveSnap.lines.some((l) => l === "Second line"));

    const usage = store.getWorker("agy-streamer")?.contextUsage;
    assert.ok(usage, "contextUsage must be populated from NDJSON usage");
    assert.equal(usage!.usedTokens, 2333 + 12158 + 53);
    assert.equal(usage!.contextWindow, 1_000_000);
    assert.equal(usage!.estimated, undefined);

    // 2. Real child process emits init line then hangs; abort preserves conversation_id via onRemoteSessionId & sessionFile
    const sessionFileAbort = join(tempRoot, "abort-worker.jsonl");
    const remoteCallbacks: string[] = [];
    const abortAdapter = new AgyCliAdapter({
      cwd: tempRoot,
      sessionFile: sessionFileAbort,
      onRemoteSessionId: (id) => {
        remoteCallbacks.push(id);
      },
      runner: (req) =>
        defaultAgyProcessRunner({
          ...req,
          command: process.execPath,
          args: [
            "-e",
            `process.stdout.write(JSON.stringify({event:"init",conversation_id:"conv-abort-keep"})+"\\n"); setTimeout(() => {}, 30000);`,
          ],
        }),
    });
    await abortAdapter.start();
    const abortedEvents: string[] = [];
    abortAdapter.onEvent((e) => abortedEvents.push((e as { type: string }).type));
    await abortAdapter.prompt("Long run that gets aborted after init");
    await waitUntil(() => remoteCallbacks.length === 1);
    assert.equal(remoteCallbacks[0], "conv-abort-keep");
    assert.equal(abortAdapter.getRemoteSessionId(), "conv-abort-keep");
    await abortAdapter.abort();
    await abortAdapter.stop();
    assert.ok(abortedEvents.includes("agent_settled"));

    // Hydrate a fresh adapter from the same sessionFile: remoteSessionId survives abort
    const resumedAfterAbort = new AgyCliAdapter({
      cwd: tempRoot,
      sessionFile: sessionFileAbort,
      runner: async (req) => {
        assert.equal(req.args[req.args.indexOf("-r") + 1], "conv-abort-keep");
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: { conversation_id: "conv-abort-keep", status: "SUCCESS", response: "resumed ok" },
          }),
          stderr: "",
        };
      },
    });
    await resumedAfterAbort.start();
    assert.equal(resumedAfterAbort.getRemoteSessionId(), "conv-abort-keep");
    await resumedAfterAbort.promptAndWait("Continue after abort");
    await resumedAfterAbort.stop();

    // 3. Mock runner fallback replay (no onStdoutLine calls) + monotonic timestamps & agent_end sequence + extractAgyJsonPayload
    const mockNdjson = [
      JSON.stringify({ event: "init", conversation_id: "conv-mock-ndjson" }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-mock-ndjson",
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: "README.md" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-mock-ndjson",
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          duration_seconds: 0.2,
          tool_info: { name: "read_file", parameters: { path: "README.md" }, output: "readme body" },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-mock-ndjson",
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Streamed delta",
          usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, total_tokens: 120 },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-mock-ndjson",
          status: "SUCCESS",
          response: "Final replay result",
          usage: { input_tokens: 200, output_tokens: 40, cache_read_tokens: 100, total_tokens: 240 },
        },
      }),
    ].join("\n");

    assert.equal(extractAgyJsonPayload(mockNdjson)?.response, "Final replay result");
    assert.equal(
      extractAgyJsonPayload(mockNdjson.split("\n").slice(0, 2).join("\n")),
      undefined,
      "partial NDJSON without result must not match step_update/init as final payload",
    );

    const replayAdapter = new AgyCliAdapter({
      cwd: tempRoot,
      sessionFile: join(tempRoot, "replay.jsonl"),
      runner: async () => ({
        exitCode: 0,
        stdout: mockNdjson,
        stderr: "",
      }),
    });
    await replayAdapter.start();
    const replayedEvents = await replayAdapter.promptAndWait("Test mock NDJSON replay");
    const eventTypes = replayedEvents.map((e) => (e as { type: string }).type);
    assert.ok(eventTypes.includes("tool_execution_start"));
    assert.ok(eventTypes.includes("tool_execution_end"));
    assert.ok(eventTypes.includes("message_update"));
    const msgEndIdx = eventTypes.indexOf("message_end");
    const agentEndIdx = eventTypes.indexOf("agent_end");
    const settledIdx = eventTypes.indexOf("agent_settled");
    assert.ok(msgEndIdx >= 0 && agentEndIdx > msgEndIdx && settledIdx > agentEndIdx);
    const msgEndEvent = replayedEvents[msgEndIdx] as unknown as {
      timestamp: number;
      message: { usage: { input: number; output: number; cacheRead: number; totalTokens: number } };
    };
    const agentEndEvent = replayedEvents[agentEndIdx] as unknown as { timestamp: number };
    assert.ok(agentEndEvent.timestamp > msgEndEvent.timestamp, "timestamps must be strictly monotonic");
    assert.deepEqual(msgEndEvent.message.usage, {
      input: 100,
      output: 20,
      cacheRead: 50,
      cacheWrite: 0,
      totalTokens: 120,
    });
    assert.equal(replayAdapter.getContextUsage()?.usedTokens, 170);
    await replayAdapter.stop();
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("first-turn worker.md indirect injection, read-only constraint, >24KB overflow spill, clean local JSONL, and -r deduplication", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-worker-md-"));
  try {
    const profileDir = join(tempRoot, "profile");
    const cwdDir = join(tempRoot, "repo");
    const spillDir = join(tempRoot, "spill");
    await mkdir(profileDir, { recursive: true });
    await mkdir(cwdDir, { recursive: true });

    const workerMdText = "# 资深软件工程师工作规范\n\n保持事实核查与最小必要改动。";
    await writeFile(join(profileDir, "worker.md"), workerMdText, "utf8");

    // 1. Writable worker: inferred profileDir via <profileDir>/sessions/<parentId>/<file>.jsonl
    const inferredSessionFile = join(profileDir, "sessions", "main-1", "w-write.jsonl");
    const writeCalls: AgyProcessRequest[] = [];
    const writeAdapter = new AgyCliAdapter({
      cwd: cwdDir,
      tools: ["read", "bash", "edit", "write"],
      profile: "worker",
      sessionFile: inferredSessionFile,
      runner: async (req) => {
        writeCalls.push(req);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-wmd-write",
              status: "SUCCESS",
              response: `done #${writeCalls.length}`,
            },
          }),
          stderr: "",
        };
      },
    });
    await writeAdapter.start();
    await writeAdapter.promptAndWait("Implement feature X");
    await writeAdapter.promptAndWait("Follow up on feature X");
    await writeAdapter.stop();

    assert.equal(writeCalls.length, 2);
    const writeTurn1Prompt = writeCalls[0]!.args.at(-1)!;
    assert.ok(writeTurn1Prompt.startsWith(workerMdText), "turn 1 must prepend worker.md");
    assert.ok(writeTurn1Prompt.endsWith("Implement feature X"));
    assert.equal(writeTurn1Prompt.includes(AGY_READ_ONLY_FIRST_TURN_CONSTRAINT), false);
    assert.equal(writeCalls[0]!.args.includes("--sandbox"), false);
    assert.ok(writeCalls[0]!.args.includes("--dangerously-skip-permissions"));

    const writeTurn2Prompt = writeCalls[1]!.args.at(-1)!;
    assert.equal(writeTurn2Prompt, "Follow up on feature X", "-r resume turn must not repeat worker.md");
    assert.equal(writeCalls[1]!.args[writeCalls[1]!.args.indexOf("-r") + 1], "conv-wmd-write");

    // Local JSONL sessionFile must store ONLY clean task prompt (never worker.md)
    const rawJsonl = await readFile(inferredSessionFile, "utf8");
    assert.equal(rawJsonl.includes("资深软件工程师工作规范"), false);
    assert.ok(rawJsonl.includes("Implement feature X"));
    assert.ok(rawJsonl.includes("Follow up on feature X"));

    // 2. Read-only worker with explicit profileDir: worker.md + read-only constraint on turn 1, brief reminder only on -r
    const roSessionFile = join(tempRoot, "ro.jsonl");
    const roCalls: AgyProcessRequest[] = [];
    const roAdapter = new AgyCliAdapter({
      cwd: cwdDir,
      tools: ["read", "grep"],
      profile: "read-only",
      profileDir,
      sessionFile: roSessionFile,
      runner: async (req) => {
        roCalls.push(req);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-wmd-ro",
              status: "SUCCESS",
              response: `audit #${roCalls.length}`,
            },
          }),
          stderr: "",
        };
      },
    });
    await roAdapter.start();
    await roAdapter.promptAndWait("Audit security boundaries");
    await roAdapter.promptAndWait("Check module B too");
    await roAdapter.stop();

    assert.equal(roCalls.length, 2);
    assert.equal(roCalls[0]!.args[roCalls[0]!.args.indexOf("--mode") + 1], "auto");
    assert.ok(roCalls[0]!.args.includes("--sandbox"));
    assert.equal(roCalls[0]!.args.includes("--dangerously-skip-permissions"), false);

    const roTurn1Prompt = roCalls[0]!.args.at(-1)!;
    assert.ok(roTurn1Prompt.includes(workerMdText));
    assert.ok(roTurn1Prompt.includes(AGY_READ_ONLY_FIRST_TURN_CONSTRAINT));
    assert.ok(
      roTurn1Prompt.indexOf(workerMdText) < roTurn1Prompt.indexOf(AGY_READ_ONLY_FIRST_TURN_CONSTRAINT),
    );
    assert.ok(roTurn1Prompt.endsWith("Audit security boundaries"));

    const roTurn2Prompt = roCalls[1]!.args.at(-1)!;
    assert.equal(roTurn2Prompt.includes("资深软件工程师工作规范"), false);
    assert.ok(roTurn2Prompt.startsWith(AGY_READ_ONLY_RESUME_REMINDER));
    assert.ok(roTurn2Prompt.endsWith("Check module B too"));

    const roJsonl = await readFile(roSessionFile, "utf8");
    assert.equal(roJsonl.includes("资深软件工程师工作规范"), false);
    assert.equal(roJsonl.includes(AGY_READ_ONLY_FIRST_TURN_CONSTRAINT), false);
    assert.equal(roJsonl.includes(AGY_READ_ONLY_RESUME_REMINDER), false);
    assert.ok(roJsonl.includes("Audit security boundaries"));

    // 3. Combined worker.md + clean prompt >24KB triggers spill even when clean prompt alone is <24KB
    const bigProfileDir = join(tempRoot, "big-profile");
    await mkdir(bigProfileDir, { recursive: true });
    const bigWorkerMd = `# Big System Prompt\n${"系统工作规范上下文细节 ".repeat(900)}`;
    await writeFile(join(bigProfileDir, "worker.md"), bigWorkerMd, "utf8");
    const smallCleanTask = "Small task < 24KB ".repeat(200);
    assert.ok(Buffer.byteLength(smallCleanTask, "utf8") < AGY_PROMPT_OVERFLOW_BYTES);
    assert.ok(
      Buffer.byteLength(`${bigWorkerMd}\n\n${smallCleanTask}`, "utf8") > AGY_PROMPT_OVERFLOW_BYTES,
    );

    const spillSessionFile = join(tempRoot, "spill-combined.jsonl");
    const spillCalls: AgyProcessRequest[] = [];
    let capturedSpillBytes: string | undefined;
    const spillAdapter = new AgyCliAdapter({
      cwd: cwdDir,
      spillDir,
      profileDir: bigProfileDir,
      profile: "worker",
      tools: ["read", "edit"],
      sessionFile: spillSessionFile,
      runner: async (req) => {
        spillCalls.push(req);
        // Capture spilled bytes before cleanup hook #1 unlinks the file in finally.
        const pointer = req.args.at(-1) ?? "";
        const spillMatch = pointer.match(/"([^"]+\.md)"/);
        if (spillMatch?.[1]) {
          try {
            capturedSpillBytes = await readFile(spillMatch[1], "utf8");
          } catch {
            capturedSpillBytes = undefined;
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: { conversation_id: "conv-spill-wmd", status: "SUCCESS", response: "spilled ok" },
          }),
          stderr: "",
        };
      },
    });
    await spillAdapter.start();
    await spillAdapter.promptAndWait(smallCleanTask);
    await spillAdapter.stop();

    assert.equal(spillCalls.length, 1);
    const spillArgs = spillCalls[0]!.args;
    assert.equal(spillArgs[spillArgs.indexOf("--add-dir") + 1], spillDir);
    const spilledPtr = spillArgs.at(-1)!;
    const spilledPath = spilledPtr.match(/"([^"]+\.md)"/)?.[1];
    assert.ok(spilledPath, "combined >24KB prompt must spill to temp file");
    assert.ok(capturedSpillBytes, "spilled bytes must be captured during the run");
    assert.ok(capturedSpillBytes!.startsWith(bigWorkerMd.trim()));
    assert.ok(capturedSpillBytes!.endsWith(smallCleanTask));
    assert.equal(existsSync(spilledPath!), false, "spilled prompt must be unlinked after the turn");

    const spillJsonl = await readFile(spillSessionFile, "utf8");
    assert.equal(spillJsonl.includes("Big System Prompt"), false);
    assert.ok(spillJsonl.includes(smallCleanTask));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M6.2 retry classifier: only explicit quota exhaustion and account/auth failures are fatal; network, gRPC, timeout, 5xx, and geo-proxy errors retry", () => {
  assert.equal(DEFAULT_AGY_MAX_RETRIES, 3);
  assert.deepEqual([...DEFAULT_AGY_RETRY_DELAYS_MS], [3_000, 6_000, 12_000]);

  const fatalQuotaCases = [
    "Quota exceeded for model synth-cli-xhigh",
    "gRPC RESOURCE_EXHAUSTED: no remaining tokens",
    "You have exceeded your daily limit",
    "error code: rate_limit_exceeded",
    "insufficient_quota",
    "insufficient quota for organization",
    "Quota exhausted on synth pool",
  ];
  for (const sample of fatalQuotaCases) {
    assert.equal(isFatalAgyError(sample), true, `Expected fatal quota error: ${sample}`);
    assert.deepEqual(classifyAgyErrorRetryability(sample), {
      retryable: false,
      fatalReason: "quota_exhausted",
    });
  }

  const fatalAuthBanCases = [
    "Account suspended due to policy violation",
    "Your account disabled by admin",
    "User has been banned",
    "UNAUTHENTICATED: missing credentials",
    "invalid api key",
    "API key not valid. Please pass a valid API key.",
    "FATAL: authentication token expired",
  ];
  for (const sample of fatalAuthBanCases) {
    assert.equal(isFatalAgyError(sample), true, `Expected fatal account/auth error: ${sample}`);
    assert.deepEqual(classifyAgyErrorRetryability(sample), {
      retryable: false,
      fatalReason: "account_or_auth",
    });
  }

  const retryableCases = [
    "There was a network issue connecting to the server",
    "network issue",
    "read ECONNRESET",
    "connect ETIMEDOUT 10.0.0.1:443",
    "connect ECONNREFUSED 127.0.0.1:7890",
    "getaddrinfo EAI_AGAIN agy.internal",
    "socket hang up",
    "TypeError: fetch failed",
    "unexpected EOF",
    "stream reading error: unexpected EOF",
    "UNKNOWN: stream closed unexpectedly",
    "UNAVAILABLE: upstream overloaded",
    "INTERNAL: transient server fault",
    "DEADLINE_EXCEEDED: context deadline exceeded",
    "agy stream-json ended without a result event",
    "agy timed out (timeout=24h)",
    "HTTP 500 Internal Server Error",
    "502 Bad Gateway",
    "503 Service Unavailable",
    "504 Gateway Timeout",
    "agy exited with code 1",
    "FAILED_PRECONDITION: User location is not supported for the API use",
    "User location is not supported for the API",
    "HTTP 429 Too Many Requests",
  ];
  for (const sample of retryableCases) {
    assert.equal(isFatalAgyError(sample), false, `Expected retryable error: ${sample}`);
    assert.deepEqual(classifyAgyErrorRetryability(sample), { retryable: true });
  }
});

test("M6.2 retry schedule: defaults to 3 retries [3000, 6000, 12000], recovers on unexpected EOF and FAILED_PRECONDITION, closes dangling tools, and logs single JSONL turn", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-retry-recover-"));
  const realSetTimeout = globalThis.setTimeout;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const sessionFile = join(tempRoot, "retry-recover.jsonl");
    const calls: AgyProcessRequest[] = [];
    const events: Array<Record<string, unknown>> = [];

    const adapter = new AgyCliAdapter({
      cwd: tempRoot,
      sessionFile,
      runner: async (req) => {
        calls.push(req);
        if (calls.length === 1) {
          req.onStdoutLine?.(
            JSON.stringify({
              event: "step_update",
              step_update: {
                step_index: 1,
                state: "ACTIVE",
                step_type: "tool",
                tool_name: "read_file",
                tool_info: { name: "read_file", parameters: { path: "src/index.ts" } },
              },
            }),
          );
          return {
            exitCode: 1,
            stdout: "",
            stderr: "stream reading error: unexpected EOF",
          };
        }
        if (calls.length === 2) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "FAILED_PRECONDITION: User location is not supported for the API use",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-retry-ok",
              status: "SUCCESS",
              response: "Recovered on attempt 3",
            },
          }),
          stderr: "",
        };
      },
    });

    await adapter.start();
    adapter.onEvent((event) => events.push(event as unknown as Record<string, unknown>));
    await adapter.prompt("Recover across transient errors");

    const waitRealUntil = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      assert.ok(predicate(), "Timed out waiting for mocked timer event progression");
    };

    // Wait for attempt 1 failure -> auto_retry_start(1/3, delayMs=3000)
    await waitRealUntil(() =>
      events.some((e) => e.type === "auto_retry_start" && e.attempt === 1),
    );
    t.mock.timers.tick(3_000);

    // Wait for attempt 2 failure -> auto_retry_start(2/3, delayMs=6000)
    await waitRealUntil(() =>
      events.some((e) => e.type === "auto_retry_start" && e.attempt === 2),
    );
    t.mock.timers.tick(6_000);

    // Wait for attempt 3 settlement
    await waitRealUntil(() => events.some((e) => e.type === "agent_settled"));
    await adapter.stop();

    assert.equal(calls.length, 3);
    const retryStarts = events.filter((e) => e.type === "auto_retry_start");
    assert.equal(retryStarts.length, 2);
    assert.deepEqual(
      retryStarts.map((e) => ({
        attempt: e.attempt,
        maxAttempts: e.maxAttempts,
        delayMs: e.delayMs,
      })),
      [
        { attempt: 1, maxAttempts: 3, delayMs: 3_000 },
        { attempt: 2, maxAttempts: 3, delayMs: 6_000 },
      ],
    );
    assert.match(String(retryStarts[0]!.errorMessage), /unexpected EOF/);
    assert.match(String(retryStarts[1]!.errorMessage), /FAILED_PRECONDITION/);

    // Dangling tool_execution_start from attempt 1 must be closed with isError=true before auto_retry_start
    const danglingEndIdx = events.findIndex(
      (e) => e.type === "tool_execution_end" && e.isError === true,
    );
    const firstRetryIdx = events.findIndex((e) => e.type === "auto_retry_start");
    assert.ok(danglingEndIdx >= 0 && danglingEndIdx < firstRetryIdx);

    const retryEnds = events.filter((e) => e.type === "auto_retry_end");
    assert.deepEqual(retryEnds, [{ type: "auto_retry_end", attempt: 2, success: true }]);

    const retryEndIdx = events.findIndex((e) => e.type === "auto_retry_end");
    const msgEndIdx = events.findIndex((e) => e.type === "message_end");
    const agentEndIdx = events.findIndex((e) => e.type === "agent_end");
    const settledIdx = events.findIndex((e) => e.type === "agent_settled");
    assert.ok(retryEndIdx >= 0 && msgEndIdx > retryEndIdx && agentEndIdx > msgEndIdx && settledIdx > agentEndIdx);
    assert.equal(events[settledIdx]!.aborted, false);
    assert.equal(events.filter((e) => e.type === "agent_start").length, 1);

    const rawLines = (await readFile(sessionFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } });
    const msgLines = rawLines.filter((l) => l.type === "message");
    assert.equal(msgLines.length, 2);
    assert.equal(msgLines[0]!.message?.role, "user");
    assert.equal(msgLines[1]!.message?.role, "assistant");
  } finally {
    t.mock.timers.reset();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M6.2 mid-stream -r <conversation_id> continuity vs pre-init retry without duplicate worker.md or duplicate user JSONL", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-retry-resume-"));
  try {
    const profileDir = join(tempRoot, "profile");
    await mkdir(profileDir, { recursive: true });
    const workerMdText = "# Worker Spec\nKeep changes minimal.";
    await writeFile(join(profileDir, "worker.md"), workerMdText, "utf8");

    // 1. Mid-stream init captures conversation_id before unexpected EOF -> retry passes -r <id> & skips worker.md
    const midStreamSession = join(tempRoot, "mid-stream.jsonl");
    const midCalls: AgyProcessRequest[] = [];
    const midAdapter = new AgyCliAdapter({
      cwd: tempRoot,
      profileDir,
      profile: "worker",
      tools: ["read", "edit"],
      sessionFile: midStreamSession,
      retryDelaysMs: [1, 2, 4],
      runner: async (req) => {
        midCalls.push(req);
        if (midCalls.length === 1) {
          req.onStdoutLine?.(
            JSON.stringify({ event: "init", conversation_id: "conv-mid-init-42" }),
          );
          return {
            exitCode: 1,
            stdout: JSON.stringify({ event: "init", conversation_id: "conv-mid-init-42" }),
            stderr: "unexpected EOF",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-mid-init-42",
              status: "SUCCESS",
              response: "Resumed mid-stream conversation",
            },
          }),
          stderr: "",
        };
      },
    });

    await midAdapter.start();
    const midEvents = await midAdapter.promptAndWait("Complete mid-stream task");
    await midAdapter.stop();

    assert.equal(midCalls.length, 2);
    assert.equal(midCalls[0]!.args.includes("-r"), false);
    assert.ok(midCalls[0]!.args.at(-1)!.startsWith(workerMdText));

    const rIdx = midCalls[1]!.args.indexOf("-r");
    assert.ok(rIdx >= 0, "attempt 2 must carry -r after mid-stream init");
    assert.equal(midCalls[1]!.args[rIdx + 1], "conv-mid-init-42");
    assert.equal(
      midCalls[1]!.args.at(-1),
      "Complete mid-stream task",
      "attempt 2 resuming mid-stream conversation must not re-inject worker.md",
    );
    assert.ok(
      midEvents.some((e) => (e as { type: string; success?: boolean }).type === "auto_retry_end" && (e as { success?: boolean }).success === true),
    );

    const midJsonlMsgs = (await readFile(midStreamSession, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { type?: string; message?: { role?: string } })
      .filter((l) => l.type === "message");
    assert.equal(midJsonlMsgs.length, 2);
    assert.equal(midJsonlMsgs[0]!.message?.role, "user");
    assert.equal(midJsonlMsgs[1]!.message?.role, "assistant");

    // 2. Pre-init failure retries without -r, preserves worker.md on attempt 2, and still writes only 1 user JSONL entry
    const preInitSession = join(tempRoot, "pre-init.jsonl");
    const preCalls: AgyProcessRequest[] = [];
    const preAdapter = new AgyCliAdapter({
      cwd: tempRoot,
      profileDir,
      profile: "worker",
      tools: ["read", "edit"],
      sessionFile: preInitSession,
      retryDelaysMs: [1, 2, 4],
      runner: async (req) => {
        preCalls.push(req);
        if (preCalls.length === 1) {
          return { exitCode: -1, stdout: "", stderr: "ECONNRESET before handshake" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-fresh-99",
              status: "SUCCESS",
              response: "Succeeded after pre-init retry",
            },
          }),
          stderr: "",
        };
      },
    });

    await preAdapter.start();
    await preAdapter.promptAndWait("Run pre-init task");
    await preAdapter.stop();

    assert.equal(preCalls.length, 2);
    assert.equal(preCalls[0]!.args.includes("-r"), false);
    assert.equal(preCalls[1]!.args.includes("-r"), false);
    assert.ok(preCalls[1]!.args.at(-1)!.startsWith(workerMdText));

    const preJsonlMsgs = (await readFile(preInitSession, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { type?: string; message?: { role?: string } })
      .filter((l) => l.type === "message");
    assert.equal(preJsonlMsgs.length, 2);
    assert.equal(preJsonlMsgs[0]!.message?.role, "user");
    assert.equal(preJsonlMsgs[1]!.message?.role, "assistant");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M6.2 fatal errors fail immediately on attempt 1 with 0 retries, and transient-then-fatal stops cleanly", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-retry-fatal-"));
  try {
    const fatalPayloads = [
      { stdout: JSON.stringify({ status: "ERROR", error: "RESOURCE_EXHAUSTED: Quota exceeded" }), stderr: "" },
      { stdout: "", stderr: "Account suspended: policy violation" },
      { stdout: "", stderr: "User was banned from API" },
      { stdout: "", stderr: "gRPC status UNAUTHENTICATED: invalid api key" },
      { stdout: "", stderr: "You exceeded your daily limit" },
    ];

    for (const [idx, fatal] of fatalPayloads.entries()) {
      let calls = 0;
      const adapter = new AgyCliAdapter({
        cwd: tempRoot,
        sessionFile: join(tempRoot, `fatal-${idx}.jsonl`),
        runner: async () => {
          calls += 1;
          return { exitCode: 1, stdout: fatal.stdout, stderr: fatal.stderr };
        },
      });
      await adapter.start();
      const events = await adapter.promptAndWait("Fatal check");
      await adapter.stop();

      assert.equal(calls, 1, `fatal case #${idx} must not retry`);
      assert.equal(events.some((e) => (e as { type: string }).type === "auto_retry_start"), false);
      assert.equal(events.some((e) => (e as { type: string }).type === "auto_retry_end"), false);
      const msgs = await adapter.getMessages();
      assert.equal(msgs.length, 2);
      assert.equal((msgs[1] as { stopReason?: string }).stopReason, "error");
    }

    // Transient error on attempt 1 followed by fatal error on attempt 2 halts further retries
    let mixCalls = 0;
    const mixAdapter = new AgyCliAdapter({
      cwd: tempRoot,
      retryDelaysMs: [1, 2, 4],
      runner: async () => {
        mixCalls += 1;
        if (mixCalls === 1) {
          return { exitCode: 1, stdout: "", stderr: "UNAVAILABLE: transient backend drop" };
        }
        return { exitCode: 1, stdout: "", stderr: "Quota exceeded (RESOURCE_EXHAUSTED)" };
      },
    });
    await mixAdapter.start();
    const mixEvents = await mixAdapter.promptAndWait("Transient then fatal");
    await mixAdapter.stop();

    assert.equal(mixCalls, 2);
    assert.equal(mixEvents.filter((e) => (e as { type: string }).type === "auto_retry_start").length, 1);
    const mixEnd = mixEvents.find((e) => (e as { type: string }).type === "auto_retry_end") as
      | { attempt?: number; success?: boolean; finalError?: string }
      | undefined;
    assert.equal(mixEnd?.attempt, 1);
    assert.equal(mixEnd?.success, false);
    assert.match(String(mixEnd?.finalError), /RESOURCE_EXHAUSTED/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M6.2 retry exhaustion invokes runner 4 times (1 + 3 retries), emits 3 auto_retry_start + failed auto_retry_end, and doubles overflow delays", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-retry-exhaust-"));
  try {
    const sessionFile = join(tempRoot, "exhaust.jsonl");
    let calls = 0;
    const errors = [
      { exitCode: 1, stdout: "", stderr: "There was a network issue connecting to the server" },
      { exitCode: 1, stdout: "", stderr: "DEADLINE_EXCEEDED" },
      { exitCode: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" },
      { exitCode: 1, stdout: "", stderr: "agy timed out", timedOut: true },
    ];
    const adapter = new AgyCliAdapter({
      cwd: tempRoot,
      sessionFile,
      retryDelaysMs: [1, 2, 4],
      runner: async () => {
        const next = errors[calls] ?? errors.at(-1)!;
        calls += 1;
        return next;
      },
    });

    await adapter.start();
    const events = await adapter.promptAndWait("Exhaust retries");
    await adapter.stop();

    assert.equal(calls, 4);
    const starts = events.filter((e) => (e as { type: string }).type === "auto_retry_start") as Array<{
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }>;
    assert.deepEqual(
      starts.map((s) => ({ attempt: s.attempt, maxAttempts: s.maxAttempts, delayMs: s.delayMs })),
      [
        { attempt: 1, maxAttempts: 3, delayMs: 1 },
        { attempt: 2, maxAttempts: 3, delayMs: 2 },
        { attempt: 3, maxAttempts: 3, delayMs: 4 },
      ],
    );

    const ends = events.filter((e) => (e as { type: string }).type === "auto_retry_end") as Array<{
      attempt: number;
      success: boolean;
      finalError?: string;
    }>;
    assert.equal(ends.length, 1);
    assert.equal(ends[0]!.attempt, 3);
    assert.equal(ends[0]!.success, false);
    assert.match(String(ends[0]!.finalError), /agy timed out/);

    const retryEndIdx = events.findIndex((e) => (e as { type: string }).type === "auto_retry_end");
    const msgEndIdx = events.findIndex((e) => (e as { type: string }).type === "message_end");
    const agentEndIdx = events.findIndex((e) => (e as { type: string }).type === "agent_end");
    const settledIdx = events.findIndex((e) => (e as { type: string }).type === "agent_settled");
    assert.ok(retryEndIdx >= 0 && msgEndIdx > retryEndIdx && agentEndIdx > msgEndIdx && settledIdx > agentEndIdx);

    const jsonlMsgs = (await readFile(sessionFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { type?: string; message?: { role?: string; stopReason?: string } })
      .filter((l) => l.type === "message");
    assert.equal(jsonlMsgs.length, 2);
    assert.equal(jsonlMsgs[0]!.message?.role, "user");
    assert.equal(jsonlMsgs[1]!.message?.role, "assistant");
    assert.equal(jsonlMsgs[1]!.message?.stopReason, "error");

    // Overflow delay doubling when maxRetries > retryDelaysMs.length
    let overflowCalls = 0;
    const overflowAdapter = new AgyCliAdapter({
      cwd: tempRoot,
      maxRetries: 4,
      retryDelaysMs: [2, 4],
      runner: async () => {
        overflowCalls += 1;
        return { exitCode: 1, stdout: "", stderr: "socket hang up" };
      },
    });
    await overflowAdapter.start();
    const overflowEvents = await overflowAdapter.promptAndWait("Overflow delays");
    await overflowAdapter.stop();
    assert.equal(overflowCalls, 5);
    const overflowStarts = overflowEvents.filter(
      (e) => (e as { type: string }).type === "auto_retry_start",
    ) as Array<{ delayMs: number }>;
    assert.deepEqual(
      overflowStarts.map((s) => s.delayMs),
      [2, 4, 8, 16],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M6.2 abort() during backoff sleep immediately cancels timer and settles with aborted: true", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-retry-abort-"));
  try {
    let calls = 0;
    const events: Array<Record<string, unknown>> = [];
    // Uses default [3000, 6000, 12000] schedule to prove abort cancels the real 3000ms timer immediately.
    const adapter = new AgyCliAdapter({
      cwd: tempRoot,
      runner: async () => {
        calls += 1;
        return { exitCode: 1, stdout: "", stderr: "unexpected EOF" };
      },
    });

    await adapter.start();
    adapter.onEvent((event) => events.push(event as unknown as Record<string, unknown>));

    const startedAt = Date.now();
    await adapter.prompt("Abort during retry sleep");
    await waitUntil(() => events.some((e) => e.type === "auto_retry_start"));

    await adapter.abort();
    const elapsedMs = Date.now() - startedAt;
    await adapter.stop();

    assert.equal(calls, 1, "abort during backoff sleep must not invoke runner again");
    assert.ok(elapsedMs < 1_000, `abort took too long (${elapsedMs}ms); timer was not cancelled`);
    assert.equal(events.some((e) => e.type === "auto_retry_end"), false);
    const settled = events.find((e) => e.type === "agent_settled");
    assert.equal(settled?.aborted, true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M6.2 WorkerManager integration: built-in agy-cli retry recovers mid-dispatch without spurious worker error", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-wm-retry-"));
  const realSetTimeout = globalThis.setTimeout;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const settled: TurnSettledNotice[] = [];
    const errors: WorkerErrorNotice[] = [];
    let calls = 0;

    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-wm-retry",
      allowedWorkerTools: ["read"],
      defaultTools: ["read"],
      onTurnSettled: (notice) => settled.push(notice),
      onWorkerError: (err) => errors.push(err),
      agyRunner: async () => {
        calls += 1;
        if (calls === 1) {
          return { exitCode: 1, stdout: "", stderr: "There was a network issue connecting to the server" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-wm-retry-1",
              status: "SUCCESS",
              response: "WorkerManager settled after retry",
            },
          }),
          stderr: "",
        };
      },
    });

    await manager.bind({
      name: "agy-wm-retry",
      cwd: tempRoot,
      backend: "agy-cli",
      tools: ["read"],
    });
    await manager.dispatch({
      taskId: "T-WM-RETRY-1",
      worker: "agy-wm-retry",
      goal: "Recover cleanly inside WorkerManager",
      acceptance: ["recovered"],
    });

    const waitRealUntil = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      assert.ok(predicate(), "Timed out waiting for WorkerManager retry progression");
    };

    await waitRealUntil(() =>
      manager.getLiveSnapshot("agy-wm-retry", 10).lines.some((l) => l.includes("Retrying (1/3)")),
    );
    t.mock.timers.tick(3_000);
    await waitRealUntil(() => settled.length === 1);

    assert.equal(calls, 2);
    assert.equal(errors.length, 0);
    assert.equal(store.getTask("T-WM-RETRY-1")?.status, "SETTLED");
    assert.equal(store.getWorker("agy-wm-retry")?.status, "idle");
    assert.equal(settled[0]!.text, "WorkerManager settled after retry");
  } finally {
    t.mock.timers.reset();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("P2 #3: aborting AgyCliAdapter turn while synthetic tool is ACTIVE emits tool_execution_end(isError:true) before agent_settled(aborted:true)", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-abort-tool-"));
  try {
    const events: Array<Record<string, unknown>> = [];
    const adapter = new AgyCliAdapter({
      cwd: tempRoot,
      runner: async (req) => {
        req.onStdoutLine?.(
          JSON.stringify({ event: "init", conversation_id: "conv-abort-tool-1" }),
        );
        req.onStdoutLine?.(
          JSON.stringify({
            event: "step_update",
            step_update: {
              step_type: "tool",
              step_index: 1,
              state: "ACTIVE",
              tool_info: {
                call_id: "call-abort-1",
                name: "bash",
                parameters: { command: "sleep 10" },
              },
            },
          }),
        );
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) {
            resolve();
            return;
          }
          req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          exitCode: -1,
          stdout: "",
          stderr: "",
          aborted: true,
        };
      },
    });

    await adapter.start();
    adapter.onEvent((event) => events.push(event as unknown as Record<string, unknown>));

    await adapter.prompt("Run tool then abort");
    await waitUntil(() => events.some((e) => e.type === "tool_execution_start"));

    await adapter.abort();
    await adapter.stop();

    const startIdx = events.findIndex(
      (e) => e.type === "tool_execution_start" && e.toolCallId === "call-abort-1",
    );
    const endIdx = events.findIndex(
      (e) => e.type === "tool_execution_end" && e.toolCallId === "call-abort-1",
    );
    const settledIdx = events.findIndex((e) => e.type === "agent_settled");

    assert.ok(startIdx >= 0, "expected tool_execution_start");
    assert.ok(endIdx > startIdx, "expected tool_execution_end after tool_execution_start");
    assert.ok(settledIdx > endIdx, "expected tool_execution_end before agent_settled");
    assert.equal(events[endIdx]!.toolName, "bash");
    assert.equal(events[endIdx]!.isError, true);
    assert.deepEqual(events[endIdx]!.result, { content: [] });
    assert.equal(events[settledIdx]!.aborted, true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M7 stream-json ctx anti-inflation uses latest step_update(agent_response) usage and falls back to result.usage only when absent", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-ctx-anti-inflation-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const settled: TurnSettledNotice[] = [];

    let turnMode: "multistep" | "single_result_only" | "step_only" = "multistep";
    const manager = createManager(store, createMockRpcClient().client, {
      sessionsRoot: join(tempRoot, "sessions"),
      parentSessionId: "main-ctx",
      allowedWorkerTools: ["read"],
      defaultTools: ["read"],
      onTurnSettled: (n) => settled.push(n),
      agyRunner: async (req) => {
        if (turnMode === "multistep") {
          const lines = [
            JSON.stringify({ event: "init", conversation_id: "conv-ctx-1" }),
            JSON.stringify({
              event: "step_update",
              step_update: {
                step_index: 1,
                state: "DONE",
                step_type: "agent_response",
                text_delta: "Step 1...",
                usage: { input_tokens: 1_200, output_tokens: 80, cache_read_tokens: 8_000, total_tokens: 9_280 },
              },
            }),
            JSON.stringify({
              event: "step_update",
              step_update: {
                step_index: 2,
                state: "DONE",
                step_type: "agent_response",
                text_delta: "Step 2 final.",
                usage: { input_tokens: 2_500, output_tokens: 150, cache_read_tokens: 15_000, total_tokens: 17_650 },
              },
            }),
            JSON.stringify({
              event: "result",
              result: {
                conversation_id: "conv-ctx-1",
                status: "SUCCESS",
                response: "Step 1...Step 2 final.",
                // Inflated cross-step billing total (~46.65M tokens = 4665% of 1M window if misused!)
                usage: { input_tokens: 1_900_000, output_tokens: 50_000, cache_read_tokens: 44_700_000, total_tokens: 46_650_000 },
              },
            }),
          ];
          for (const line of lines) req.onStdoutLine?.(line);
          return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
        }
        if (turnMode === "step_only") {
          const lines = [
            JSON.stringify({ event: "init", conversation_id: "conv-ctx-1" }),
            JSON.stringify({
              event: "step_update",
              step_update: {
                step_index: 1,
                state: "DONE",
                step_type: "agent_response",
                text_delta: "Step only final.",
                usage: { input_tokens: 2_500, output_tokens: 150, cache_read_tokens: 15_000, total_tokens: 17_650 },
              },
            }),
            JSON.stringify({
              event: "result",
              result: {
                conversation_id: "conv-ctx-1",
                status: "SUCCESS",
                response: "Step only final.",
              },
            }),
          ];
          for (const line of lines) req.onStdoutLine?.(line);
          return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
        }
        const single = JSON.stringify({
          event: "result",
          result: {
            conversation_id: "conv-ctx-1",
            status: "SUCCESS",
            response: "Single result only",
            usage: { input_tokens: 3_000, output_tokens: 200, cache_read_tokens: 12_000, total_tokens: 15_200 },
          },
        });
        req.onStdoutLine?.(single);
        return { exitCode: 0, stdout: single, stderr: "" };
      },
    });

    await manager.bind({ name: "agy-ctx", cwd: tempRoot, backend: "agy-cli", tools: ["read"] });
    await manager.dispatch({ taskId: "T-CTX-1", worker: "agy-ctx", goal: "Multi-step ctx check", acceptance: ["ok"] });
    await waitUntil(() => settled.length === 1);

    const ctx1 = store.getWorker("agy-ctx")?.contextUsage;
    assert.ok(ctx1);
    assert.equal(ctx1!.usedTokens, 2_500 + 15_000 + 150, "must use latest step_update usage, never accumulated result.usage");
    assert.equal(ctx1!.percent, 2);

    turnMode = "single_result_only";
    await manager.dispatch({ taskId: "T-CTX-2", worker: "agy-ctx", goal: "Fallback result.usage check", acceptance: ["ok"] });
    await waitUntil(() => settled.length === 2);

    const ctx2 = store.getWorker("agy-ctx")?.contextUsage;
    assert.ok(ctx2);
    assert.equal(ctx2!.usedTokens, 3_000 + 12_000 + 200, "single result usage populates ctx");
    assert.equal(ctx2!.percent, 2);

    turnMode = "step_only";
    await manager.dispatch({ taskId: "T-CTX-3", worker: "agy-ctx", goal: "Step usage fallback check", acceptance: ["ok"] });
    await waitUntil(() => settled.length === 3);

    const ctx3 = store.getWorker("agy-ctx")?.contextUsage;
    assert.ok(ctx3);
    assert.equal(ctx3!.usedTokens, 2_500 + 15_000 + 150, "must fall back to latest step usage when result usage is absent");
    assert.equal(ctx3!.percent, 2);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("M7 two-level silence probe: stream resets watermark, active child/CPU/IO extends life, dead root or maxZeroActivityMs tree-kills and retries with -r, and exhaustion carries diagnostics", async () => {
  assert.equal(DEFAULT_AGY_PROBE_INTERVAL_MS, 180_000);
  assert.equal(DEFAULT_AGY_MAX_ZERO_ACTIVITY_MS, 720_000);

  const tempRoot = await mkdtemp(join(tmpdir(), "pi-agy-probe-"));
  try {
    // 1. Continuous stream activity keeps probeProcessTree at 0 invocations.
    {
      let probeCalls = 0;
      const adapter = new AgyCliAdapter({
        cwd: tempRoot,
        // Keep the probe cadence well above the 15ms chunk cadence so a busy
        // CI/Windows event loop cannot fire a probe tick between two chunks.
        probeIntervalMs: 150,
        maxZeroActivityMs: 450,
        probeProcessTree: () => {
          probeCalls += 1;
          return { alive: true, childPids: [], cpuTimeMs: 10, ioBytes: 10 };
        },
        runner: async (req) => {
          req.onSpawnPid?.(9001);
          for (let i = 0; i < 5; i += 1) {
            await new Promise((r) => setTimeout(r, 15));
            const line = JSON.stringify({
              event: "step_update",
              step_update: { step_index: i + 1, state: "ACTIVE", step_type: "agent_response", text_delta: `chunk-${i}` },
            });
            req.onStdoutChunk?.(`${line}\n`);
            req.onStdoutLine?.(line);
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ event: "result", result: { conversation_id: "c-stream", status: "SUCCESS", response: "streamed" } }),
            stderr: "",
          };
        },
      });
      await adapter.start();
      await adapter.promptAndWait("Stream keeps probe idle");
      await adapter.stop();
      assert.equal(probeCalls, 0, "continuous stream output must result in zero probeProcessTree calls");
    }

    // 2. Active child PIDs and CPU/IO positive delta reset zeroActivityAccumulatedMs indefinitely without stalling or retrying.
    {
      const samples: AgyProcessTreeSample[] = [
        { alive: true, childPids: [9002], cpuTimeMs: 50, ioBytes: 100 },
        { alive: true, childPids: [], cpuTimeMs: 120, ioBytes: 100 },
        { alive: true, childPids: [], cpuTimeMs: 120, ioBytes: 512 },
        { alive: true, childPids: [], cpuTimeMs: 120, ioBytes: 512 }, // only 1 zero-delta tick (< 90ms)
      ];
      let sampleIdx = 0;
      const events: Array<Record<string, unknown>> = [];
      let releaseRun!: () => void;
      const adapter = new AgyCliAdapter({
        cwd: tempRoot,
        probeIntervalMs: 25,
        maxZeroActivityMs: 75,
        probeProcessTree: () => samples[Math.min(sampleIdx++, samples.length - 1)]!,
        runner: async (req) => {
          req.onSpawnPid?.(9001);
          await new Promise<void>((resolve) => {
            releaseRun = resolve;
          });
          return {
            exitCode: 0,
            stdout: JSON.stringify({ event: "result", result: { conversation_id: "c-active-tree", status: "SUCCESS", response: "local work done" } }),
            stderr: "",
          };
        },
      });
      await adapter.start();
      adapter.onEvent((e) => events.push(e as unknown as Record<string, unknown>));
      const waitPromise = adapter.promptAndWait("Active local process");
      await waitUntil(() => sampleIdx >= 4, 2_000);
      releaseRun();
      await waitPromise;
      await adapter.stop();
      assert.equal(events.some((e) => e.type === "auto_retry_start"), false);
      assert.ok(events.some((e) => e.type === "probe_activity"), "must emit lightweight probe_activity event");
    }

    // 3. Dead root process (!sample.alive) triggers immediate stall kill + retry with -r <conversation_id>.
    {
      const profileDir = join(tempRoot, "profile-dead");
      await mkdir(profileDir, { recursive: true });
      await writeFile(join(profileDir, "worker.md"), "# Worker Spec", "utf8");
      const calls: AgyProcessRequest[] = [];
      const events: Array<Record<string, unknown>> = [];
      const adapter = new AgyCliAdapter({
        cwd: tempRoot,
        profileDir,
        profile: "worker",
        tools: ["read", "edit"],
        probeIntervalMs: 25,
        maxZeroActivityMs: 200,
        retryDelaysMs: [5, 5, 5],
        probeProcessTree: () => ({ alive: false, childPids: [], cpuTimeMs: 0, ioBytes: 0 }),
        runner: async (req) => {
          calls.push(req);
          req.onSpawnPid?.(9100 + calls.length);
          if (calls.length === 1) {
            const initLine = JSON.stringify({ event: "init", conversation_id: "conv-dead-1" });
            req.onStdoutChunk?.(`${initLine}\n`);
            req.onStdoutLine?.(initLine);
            await new Promise<void>((resolve) => {
              req.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return { exitCode: -1, stdout: initLine, stderr: "", aborted: true };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ event: "result", result: { conversation_id: "conv-dead-1", status: "SUCCESS", response: "healed dead root" } }),
            stderr: "",
          };
        },
      });
      await adapter.start();
      adapter.onEvent((e) => events.push(e as unknown as Record<string, unknown>));
      await adapter.promptAndWait("Heal dead root");
      await adapter.stop();
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.args[calls[1]!.args.indexOf("-r") + 1], "conv-dead-1");
      assert.equal(calls[1]!.args.at(-1), "Heal dead root", "must not re-inject worker.md on -r retry");
      assert.ok(events.some((e) => e.type === "auto_retry_start" && String(e.errorMessage).includes("died/disconnected")));
      assert.ok(events.some((e) => e.type === "auto_retry_end" && e.success === true));
    }

    // 4. Real process tree probe + tree kill (parent + grandchild) + -r <conversation_id> recovery via defaultAgyProcessRunner
    {
      const childHoldScript = [
        'const { spawn } = require("node:child_process");',
        'const grand = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "ignore", windowsHide: true });',
        'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-hang-real" }) + "\\n");',
        'process.stdout.write(JSON.stringify({ grandPid: grand.pid }) + "\\n");',
        'setTimeout(() => {}, 30000);',
      ].join(" ");

      // 4a. Direct defaultAgyProcessTreeProber + tree kill on real parent+grandchild tree
      {
        const directAbort = new AbortController();
        let rootPid = 0;
        let grandPid = 0;
        const runP = defaultAgyProcessRunner({
          command: process.execPath,
          args: ["-e", childHoldScript],
          cwd: tempRoot,
          signal: directAbort.signal,
          onSpawnPid: (pid) => {
            rootPid = pid;
          },
          onStdoutLine: (line) => {
            try {
              const p = JSON.parse(line) as { grandPid?: number };
              if (typeof p.grandPid === "number") grandPid = p.grandPid;
            } catch {
              // Ignore non-JSON lines.
            }
          },
        });
        await waitUntil(() => rootPid > 0 && grandPid > 0, 5_000);
        const realSample = await defaultAgyProcessTreeProber(rootPid);
        assert.equal(realSample.alive, true);
        assert.ok(
          realSample.childPids.includes(grandPid),
          `expected grandchild pid ${grandPid} in [${realSample.childPids.join(",")}]`,
        );
        directAbort.abort();
        await runP;
        const deadSample = await defaultAgyProcessTreeProber(rootPid);
        assert.equal(deadSample.alive, false);
        assert.throws(() => process.kill(grandPid, 0), "tree kill must also terminate grandchild process");
      }

      // 4b. AgyCliAdapter + defaultAgyProcessRunner hangs after init -> tree kills parent+grandchild -> retries with -r conv-hang-real
      {
        const profileDir = join(tempRoot, "profile-real-hang");
        await mkdir(profileDir, { recursive: true });
        await writeFile(join(profileDir, "worker.md"), "# Real Hang Worker", "utf8");
        let runnerAttempt = 0;
        let attempt1GrandPid = 0;
        let attempt1RootPid = 0;
        const seenCalls: AgyProcessRequest[] = [];
        const adapter = new AgyCliAdapter({
          cwd: tempRoot,
          profileDir,
          profile: "worker",
          tools: ["read", "edit"],
          probeIntervalMs: 25,
          maxZeroActivityMs: 75,
          retryDelaysMs: [5, 10, 15],
          probeProcessTree: () => ({ alive: true, childPids: [], cpuTimeMs: 42, ioBytes: 128 }),
          runner: async (req) => {
            seenCalls.push(req);
            runnerAttempt += 1;
            if (runnerAttempt === 1) {
              return defaultAgyProcessRunner({
                ...req,
                command: process.execPath,
                args: ["-e", childHoldScript],
                onSpawnPid: (pid) => {
                  attempt1RootPid = pid;
                  req.onSpawnPid?.(pid);
                },
                onStdoutLine: (line) => {
                  req.onStdoutLine?.(line);
                  try {
                    const p = JSON.parse(line) as { grandPid?: number };
                    if (typeof p.grandPid === "number") attempt1GrandPid = p.grandPid;
                  } catch {
                    // Ignore.
                  }
                },
              });
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                event: "result",
                result: { conversation_id: "conv-hang-real", status: "SUCCESS", response: "recovered real tree hang" },
              }),
              stderr: "",
            };
          },
        });
        await adapter.start();
        const events = await adapter.promptAndWait("Recover real hanging tree");
        await adapter.stop();

        assert.equal(seenCalls.length, 2);
        assert.ok(attempt1RootPid > 0 && attempt1GrandPid > 0);
        assert.throws(() => process.kill(attempt1RootPid, 0), "stalled root must be dead");
        assert.throws(() => process.kill(attempt1GrandPid, 0), "stalled grandchild must be tree-killed");
        assert.equal(seenCalls[1]!.args[seenCalls[1]!.args.indexOf("-r") + 1], "conv-hang-real");
        assert.equal(seenCalls[1]!.args.at(-1), "Recover real hanging tree");
        assert.ok(events.some((e) => (e as { type: string; success?: boolean }).type === "auto_retry_end" && (e as { success?: boolean }).success === true));
      }
    }

    // 5. Fast retry exhaustion + parent orchestrator wakeup verification
    {
      const { store } = createFakeStore();
      store.setMode({ enabled: true, epoch: 1 });
      const orchMock = createMockRpcClient();
      const errors: WorkerErrorNotice[] = [];
      const parentNotices: Array<{ parent: string; text: string; kind: string }> = [];
      let agyCalls = 0;

      // Custom plugin or adapter wrapper with fast retryDelaysMs inside WorkerManager
      const manager = createManager(store, orchMock.client, {
        sessionsRoot: join(tempRoot, "sessions-exhaust"),
        parentSessionId: "main-exhaust",
        allowedWorkerTools: ["read", "worker_bind", "delegate_task"],
        defaultTools: ["read"],
        onWorkerError: async (e) => {
          errors.push(e);
          await manager.notifyParent(
            e.worker,
            `[Subworker Error] ${e.worker}${e.task ? ` #${e.task.taskId}` : ""}: ${e.errorMessage}`,
            "error",
          );
        },
        onParentNotice: async (parent, text, kind) => {
          parentNotices.push({ parent, text, kind });
          await manager.injectToWorker(parent, text);
        },
        createAdapter: (_opts, name) => {
          if (name === "orch") return createPiRpcAdapter(orchMock.client);
          return new AgyCliAdapter({
            cwd: tempRoot,
            probeIntervalMs: 20,
            maxZeroActivityMs: 60,
            retryDelaysMs: [5, 10, 15],
            probeProcessTree: () => ({ alive: true, childPids: [], cpuTimeMs: 11, ioBytes: 22 }),
            runner: async (req) => {
              agyCalls += 1;
              req.onSpawnPid?.(9500 + agyCalls);
              if (agyCalls === 1) {
                const initLine = JSON.stringify({ event: "init", conversation_id: "conv-exhaust-1" });
                req.onStdoutLine?.(initLine);
              }
              await new Promise<void>((resolve) => {
                req.signal.addEventListener("abort", () => resolve(), { once: true });
              });
              return { exitCode: -1, stdout: "", stderr: "", aborted: true };
            },
          });
        },
      });

      await manager.bind({ name: "orch", cwd: tempRoot, profile: "orchestrator", tools: ["read"] });
      await manager.bind({
        name: "agy-hang",
        cwd: tempRoot,
        parent: "orch",
        profile: "worker",
        backend: "agy-cli",
        tools: ["read"],
      });

      await manager.dispatch({ taskId: "T-ORCH-WAIT", worker: "orch", goal: "Wait for agy", acceptance: ["ok"], replyTo: "proxy" });
      orchMock.emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", timestamp: 500, content: [{ type: "text", text: "waiting" }] },
      } as never);
      orchMock.emit({ type: "agent_settled", aborted: false } as never);
      await waitForMicrotasks();

      await manager.dispatch({ taskId: "T-AGY-HANG", worker: "agy-hang", goal: "Hang and exhaust", acceptance: ["ok"], replyTo: "orch" });
      await waitUntil(
        () => errors.length === 1 && parentNotices.length === 1 && store.getTask("T-AGY-HANG")?.status === "FAILED",
        5_000,
      );

      assert.equal(agyCalls, 4, "1 initial + 3 retries before exhaustion");
      assert.match(errors[0]!.errorMessage, /stalled/i);
      assert.match(errors[0]!.errorMessage, /silentMs=/);
      assert.match(errors[0]!.errorMessage, /cpuTimeMs=11/);
      assert.match(errors[0]!.errorMessage, /ioBytes=22/);
      assert.match(errors[0]!.errorMessage, /retries=3\/3/);
      assert.equal(parentNotices.length, 1);
      assert.equal(parentNotices[0]!.kind, "error");
      assert.match(parentNotices[0]!.text, /retries=3\/3/);
      assert.equal(store.getWorker("orch")?.status, "waiting_llm", "exhausted stall error must wake pending_idle parent");

      await manager.stopAll();
      manager.dispose();
    }

    // 6. abort() during probe waiting period clears probe timer immediately with zero leaks.
    {
      let proberCallsAfterAbort = 0;
      let abortedFlag = false;
      const adapter = new AgyCliAdapter({
        cwd: tempRoot,
        probeIntervalMs: 30,
        maxZeroActivityMs: 300,
        probeProcessTree: () => {
          if (abortedFlag) proberCallsAfterAbort += 1;
          return { alive: true, childPids: [], cpuTimeMs: 0, ioBytes: 0 };
        },
        runner: async (req) => {
          req.onSpawnPid?.(9999);
          await new Promise<void>((resolve) => {
            req.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { exitCode: -1, stdout: "", stderr: "", aborted: true };
        },
      });
      await adapter.start();
      const events: Array<Record<string, unknown>> = [];
      adapter.onEvent((e) => events.push(e as unknown as Record<string, unknown>));
      await adapter.prompt("Abort probe cleanup check");
      await new Promise((r) => setTimeout(r, 15));
      const t0 = Date.now();
      abortedFlag = true;
      await adapter.abort();
      assert.ok(Date.now() - t0 < 500);
      await adapter.stop();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(proberCallsAfterAbort, 0, "probe timer must not fire after abort()");
      assert.equal(events.find((e) => e.type === "agent_settled")?.aborted, true);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
