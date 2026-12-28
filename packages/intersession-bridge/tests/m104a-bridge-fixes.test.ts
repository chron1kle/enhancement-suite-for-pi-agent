import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import delegationPolicyExtension, { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/index.ts";
import { refreshPolicySnapshot } from "../src/runtime-profile.ts";
import { createPiRpcAdapter } from "../src/runtime-adapter.ts";
import { DEFAULT_STATE_ENTRY_TYPE as STATE_ENTRY_TYPE } from "../src/state.ts";
import type { ModePolicy } from "../src/spi.ts";
import { AGY_CLI_PRIMITIVES, PI_RPC_PRIMITIVES } from "../src/backend-registry.ts";
import { filterToolsByPrimitives } from "../src/capability-book.ts";
import { buildResumeBindOptions, hasPairedStudioWebModel, normalizeLeafWebModel } from "../src/worker-manager.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
  createSyntheticModePolicy,
  createSyntheticTopology,
  waitForMicrotasks,
} from "./helpers.ts";

function makeExtensionHarness(
  branchEntries: Array<{ type: string; customType?: string; data?: any }>,
  sessionFile: string,
  dir: string,
) {
  const notifications: Array<{ msg: string; level?: string }> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    appendEntry(customType: string, data?: unknown) {
      branchEntries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => ["read", "bash"],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir,
    hasUI: true,
    ui: {
      theme: {
        fg: (_c: string, s: string) => s,
        bg: (_c: string, s: string) => s,
        dim: (s: string) => s,
        bold: (s: string) => s,
      },
      notify(msg: string, level?: string) {
        notifications.push({ msg, level });
      },
      setStatus() {},
      setWidget() {},
      setEditorComponent() {},
      addAutocompleteProvider() {},
    },
    sessionManager: {
      getBranch: () => branchEntries,
      getSessionId: () => "sess-m104a",
      getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionContext;
  return { pi, ctx, handlers, notifications };
}

test("M10.4a Req 5 (pi-rpc): rebind without sessionFile resumes existing.sessionFile and fail-closes when missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-req5-pi-"));
  try {
    const sessionsRoot = join(dir, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const seenSessionArgs: Array<string | undefined> = [];
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      sessionsRoot,
      parentSessionId: "root-pi",
      parentSessionFile: mainFile,
      createAdapter: (rpcOptions) => {
        const args = rpcOptions.args ?? [];
        const idx = args.indexOf("--session");
        const passed = idx >= 0 ? args[idx + 1] : undefined;
        seenSessionArgs.push(passed);
        mock.setState({ sessionFile: passed });
        return createPiRpcAdapter(mock.client);
      },
    });

    const first = await manager.bind({ name: "leaf-pi", cwd: dir, profile: "worker" });
    assert.ok(first.sessionFile && existsSync(first.sessionFile));
    const originalFile = first.sessionFile!;

    // Simulate suspend -> manual bind(name) omitting sessionFile reuses originalFile.
    await manager.unbind("leaf-pi", { mode: "suspend" });
    const resumed = await manager.bind({ name: "leaf-pi", cwd: dir, profile: "worker" });
    assert.equal(resumed.sessionFile, originalFile);
    assert.equal(seenSessionArgs.length, 2);
    assert.equal(seenSessionArgs[1], originalFile);

    // Simulate crash -> stopAll & markColdReentryStandby preserve offlineReason="crashed" -> manual bind resumes.
    await manager.unbind("leaf-pi", { mode: "suspend" });
    store.updateWorker("leaf-pi", { offlineReason: "crashed", suspendReason: undefined });
    await manager.stopAll({ suspendForResume: true, reason: "shutdown" });
    assert.equal(store.getWorker("leaf-pi")?.offlineReason, "crashed");
    manager.markColdReentryStandby({ unclean: true, reason: "unclean_host_exit" });
    assert.equal(store.getWorker("leaf-pi")?.offlineReason, "crashed");
    const recovered = await manager.bind({ name: "leaf-pi", cwd: dir, profile: "worker" });
    assert.equal(recovered.sessionFile, originalFile);

    // Remove the persisted file from disk -> fail-closed instead of silently allocating a blank session.
    await manager.unbind("leaf-pi", { mode: "suspend" });
    rmSync(originalFile, { force: true });
    await assert.rejects(
      () => manager.bind({ name: "leaf-pi", cwd: dir, profile: "worker" }),
      /missing on disk.*worker_unbind\(mode="discard"\)/i,
    );
    assert.equal(seenSessionArgs.length, 3, "fail-closed must abort before spawning adapter");
    assert.equal(store.getWorker("leaf-pi")?.sessionFile, originalFile);

    // After discard, a brand-new worker name allocates a fresh session normally.
    const fresh = await manager.bind({ name: "leaf-pi-new", cwd: dir, profile: "worker" });
    assert.ok(fresh.sessionFile && existsSync(fresh.sessionFile));
    assert.notEqual(fresh.sessionFile, originalFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.4a Req 5 (agy-cli): rebind without sessionFile preserves both local .jsonl mirror and remoteSessionId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-req5-agy-"));
  try {
    const sessionsRoot = join(dir, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const seenResumes: string[] = [];
    let settledCount = 0;
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      sessionsRoot,
      parentSessionId: "root-agy",
      parentSessionFile: mainFile,
      onTurnSettled: () => {
        settledCount += 1;
      },
      agyRunner: async (req) => {
        const rIdx = req.args.indexOf("-r");
        if (rIdx >= 0 && req.args[rIdx + 1]) seenResumes.push(req.args[rIdx + 1]!);
        const line = JSON.stringify({
          conversation_id: "conv-m104a-1",
          status: "SUCCESS",
          response: "ok",
          duration_seconds: 0.1,
          num_turns: 1,
        });
        req.onStdoutLine?.(line);
        return { exitCode: 0, stdout: `${line}\n`, stderr: "" };
      },
    });

    const first = await manager.bind({
      name: "agy-leaf",
      cwd: dir,
      profile: "worker",
      backend: "agy-cli",
    });
    assert.ok(first.sessionFile && existsSync(first.sessionFile));
    const originalMirror = first.sessionFile!;

    await manager.dispatch({
      taskId: "T-AGY-1",
      worker: "agy-leaf",
      goal: "Initial turn",
      acceptance: ["done"],
    });
    const deadline1 = Date.now() + 2_000;
    while (settledCount < 1 && Date.now() < deadline1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(settledCount, 1);
    assert.equal(store.getWorker("agy-leaf")?.remoteSessionId, "conv-m104a-1");

    await manager.unbind("agy-leaf", { mode: "suspend" });
    const resumed = await manager.bind({
      name: "agy-leaf",
      cwd: dir,
      profile: "worker",
      backend: "agy-cli",
    });
    assert.equal(resumed.sessionFile, originalMirror, "agy-cli rebind must reuse the same local .jsonl mirror");
    assert.equal(resumed.remoteSessionId, "conv-m104a-1");

    await manager.dispatch({
      taskId: "T-AGY-2",
      worker: "agy-leaf",
      goal: "Follow-up turn",
      acceptance: ["done"],
    });
    const deadline2 = Date.now() + 2_000;
    while (settledCount < 2 && Date.now() < deadline2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(settledCount, 2);
    assert.deepEqual(seenResumes, ["conv-m104a-1"]);

    // Missing mirror file must also fail-closed on agy-cli.
    await manager.unbind("agy-leaf", { mode: "suspend" });
    rmSync(originalMirror, { force: true });
    await assert.rejects(
      () => manager.bind({ name: "agy-leaf", cwd: dir, profile: "worker", backend: "agy-cli" }),
      /missing on disk/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.4a Req 5: same-PID /reload conservatively skips crashed workers even if listed in onlineBeforeReload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-reload-crash-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const mainFile = join(dir, "main.jsonl");
    const crashedFile = join(dir, "crashed.jsonl");
    writeFileSync(mainFile, "", "utf8");
    writeFileSync(crashedFile, "", "utf8");

    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "sessions") }),
    );
    const branchEntries: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: {
            enabled: true,
            epoch: 2,
            lastHostPid: process.pid,
            cleanShutdown: true,
            onlineBeforeReload: ["w-crashed"],
            updatedAt: Date.now(),
          },
          workers: {
            "w-crashed": {
              name: "w-crashed",
              cwd: dir,
              cliPath: "cli.js",
              profileDir: dir,
              tools: ["read"],
              backend: "pi-rpc",
              profile: "orchestrator",
              sessionFile: crashedFile,
              status: "offline",
              lifecycle: "suspended",
              offlineReason: "crashed",
              children: [],
              boundAt: 1,
              lastSeen: 1,
              stateUpdatedAt: 1,
            },
          },
          tasks: {},
        },
      },
    ];
    const h = makeExtensionHarness(branchEntries, mainFile, dir);
    delegationPolicyExtension(h.pi);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "reload" }, h.ctx);
    const after = branchEntries.at(-1)?.data;
    assert.equal(after.workers["w-crashed"].status, "offline");
    assert.equal(after.workers["w-crashed"].offlineReason, "crashed");
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.4a Req 4-A: kernel hard-strips edit/write for orchestrator and snapshots profile.local.json + extraSnapshotDirs without policy.config.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-4a-"));
  try {
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const seenToolArgs: string[] = [];
    const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
    topology.profiles.orchestrator!.tools.push("mcp__mock__read_item");
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      topology,
      allowedWorkerTools: [
        "read",
        "bash",
        "edit",
        "write",
        "grep",
        "find",
        "ls",
        "worker_bind",
        "delegate_task",
        "mcp__mock__read_item",
      ],
      createAdapter: (rpcOptions) => {
        const args = rpcOptions.args ?? [];
        const idx = args.indexOf("--tools");
        if (idx >= 0) seenToolArgs.push(args[idx + 1] ?? "");
        return createPiRpcAdapter(mock.client);
      },
    });

    const orch = await manager.bind({
      name: "orch-1a",
      cwd: dir,
      profile: "orchestrator",
      tools: ["read", "bash", "edit", "write", "grep", "find", "ls", "mcp__mock__read_item"],
    });
    assert.equal(orch.tools.includes("edit"), false);
    assert.equal(orch.tools.includes("write"), false);
    assert.equal(orch.capabilityBook?.effectiveWorkerTools.includes("edit"), false);
    assert.equal(orch.capabilityBook?.effectiveWorkerTools.includes("write"), false);
    for (const kept of ["read", "bash", "grep", "find", "ls", "mcp__mock__read_item"]) {
      assert.equal(orch.tools.includes(kept), true, `orchestrator must retain ${kept}`);
    }
    assert.ok(seenToolArgs[0] && !seenToolArgs[0].split(",").includes("edit"));
    assert.ok(seenToolArgs[0] && !seenToolArgs[0].split(",").includes("write"));

    // Requesting ONLY edit/write for orchestrator fails loudly.
    await assert.rejects(
      () => manager.bind({ name: "orch-empty", cwd: dir, profile: "orchestrator", tools: ["edit", "write"] }),
      /forbids edit and write/i,
    );

    // Leaf workers retain edit/write.
    const leaf = await manager.bind({
      name: "leaf-rw",
      cwd: dir,
      parent: "orch-1a",
      profile: "worker",
      tools: ["read", "edit", "write"],
    });
    for (const kept of ["read", "edit", "write", "compact_prepare", "compact_commit"]) {
      assert.equal(leaf.tools.includes(kept), true, `leaf explicit whitelist retains ${kept}`);
    }
    assert.equal(leaf.capabilityBook?.selfCompaction, true, "explicit tools whitelist keeps selfCompaction true");

    // runtime-profile: external profileDir containing ONLY profile.local.json (no policy.config.json)
    // plus extraSnapshotDirs for bundled base templates and dynamic cards.
    const extProfile = join(dir, "ext-profile");
    const bundledTemplates = join(dir, "bundled-templates");
    const overlays = join(dir, "overlays");
    const snapshotDir = join(dir, "snapshot");
    mkdirSync(extProfile, { recursive: true });
    mkdirSync(bundledTemplates, { recursive: true });
    mkdirSync(overlays, { recursive: true });
    writeFileSync(join(extProfile, "profile.local.json"), '{"id":"local-only"}', "utf8");
    writeFileSync(join(bundledTemplates, "base.md"), "base template", "utf8");
    writeFileSync(join(overlays, "card.json"), '{"card":1}', "utf8");

    const policy: ModePolicy = {
      id: "local-only-policy",
      commandName: "delegation",
      profileDir: extProfile,
      extraSnapshotDirs: [
        { sourceDir: bundledTemplates, targetSubdir: "templates" },
        { sourceDir: overlays, targetSubdir: "overlays" },
      ],
      topology: createSyntheticTopology({ allowRootLeafWorkers: true }),
    };
    const snap = refreshPolicySnapshot(snapshotDir, policy);
    assert.equal(snap.policyConfigPath, undefined, "must not fabricate missing policy.config.json path");
    assert.ok(snap.copied.includes("profile.local.json"));
    assert.ok(snap.copied.includes("templates/base.md"));
    assert.ok(snap.copied.includes("overlays/card.json"));
    assert.equal(readFileSync(join(snapshotDir, "profile.local.json"), "utf8"), '{"id":"local-only"}');

    // Snapshot remains frozen after source mutation.
    writeFileSync(join(extProfile, "profile.local.json"), '{"id":"mutated"}', "utf8");
    assert.equal(readFileSync(join(snapshotDir, "profile.local.json"), "utf8"), '{"id":"local-only"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.4a Req 4-C①: stubOnly self-context-fold deducts tokens without arming pendingPhysicalPrune", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-stub-only-"));
  try {
    const sessionFile = join(dir, "w1.jsonl");
    writeFileSync(sessionFile, "", "utf8");
    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    mock.setState({ sessionFile });
    const pruneCalls: string[] = [];
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      createAdapter: () => {
        mock.client.switchSession = async () => ({ cancelled: false });
        return createPiRpcAdapter(mock.client);
      },
      physicalPruneRunner: async (_file, name) => {
        pruneCalls.push(name);
        return { ok: true, prunedEntries: 1 };
      },
      pruneCliPath: join(dir, "mock-prune.ts"),
    });

    await manager.bind({ name: "w1", cwd: dir, profile: "worker", sessionFile });
    await manager.dispatch({ taskId: "T-S1", worker: "w1", goal: "g", acceptance: ["ok"], replyTo: "proxy" });
    mock.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "seed" }],
        timestamp: Date.now(),
        stopReason: "stop",
        usage: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    } as never);
    mock.emit({ type: "agent_settled", aborted: false } as never);
    await waitForMicrotasks();

    // Unarmed tail light-stub event (stubOnly: true, ranges: []) must NOT arm pendingPhysicalPrune.
    mock.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "self-context-fold",
        data: {
          version: 2,
          batchId: "fold-tail",
          createdAt: new Date().toISOString(),
          induction: "Unarmed tail tool-result light stub",
          ranges: [],
          stubToolResults: [
            { entryId: "e1", summary: "s", originalTokens: 5_000, summaryTokens: 1_000 },
          ],
          stubOnly: true,
        },
      },
    } as never);
    const pendingSet = (manager as unknown as { pendingPhysicalPrune: Set<string> }).pendingPhysicalPrune;
    assert.equal(pendingSet.has("w1"), false, "stubOnly fold must not arm pendingPhysicalPrune");
    assert.equal(store.getWorker("w1")?.contextUsage?.usedTokens, 16_000);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(pruneCalls.length, 0);

    // Regular fold with ranges DOES arm pendingPhysicalPrune.
    mock.emit({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "self-context-fold",
        data: {
          version: 1,
          batchId: "fold-range",
          createdAt: new Date().toISOString(),
          induction: "range fold",
          ranges: [{ startId: "a", endId: "b", summary: "s", originalEntryCount: 2, originalTokens: 3_000, summaryTokens: 1_000 }],
        },
      },
    } as never);
    assert.equal(pendingSet.has("w1"), true, "range fold must arm pendingPhysicalPrune");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.4a Req 4-C② + M10.9 U1-A Track 1 方案二: worker_bind auto-normalizes leaf *-web, explicit worker_model(set) allows paired *-web manually", async () => {
  const catalog = [
    { provider: "synth", id: "alpha-web", name: "Alpha Web", reasoning: true, contextWindow: 100_000 },
    { provider: "synth", id: "alpha-studio", name: "Alpha Studio", reasoning: true, contextWindow: 100_000 },
  ];
  assert.equal(normalizeLeafWebModel("synth/alpha-web", "worker"), "synth/alpha-studio");
  assert.equal(normalizeLeafWebModel("synth/alpha-web", "read-only"), "synth/alpha-studio");
  assert.equal(
    normalizeLeafWebModel("synth/alpha-web", "orchestrator", createSyntheticTopology().profiles.orchestrator),
    "synth/alpha-web",
  );
  assert.equal(normalizeLeafWebModel("agy/alpha-web", "worker"), "agy/alpha-web");

  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    availableModels: catalog,
    model: { provider: "synth", id: "alpha-studio" },
  });
  const seenBindModels: Array<string | undefined> = [];
  const manager = createManager(store, mock.client, {
    createAdapter: (rpcOptions) => {
      seenBindModels.push(rpcOptions.model);
      return createPiRpcAdapter(mock.client);
    },
  });

  // Explicit worker_bind with *-web on leaf normalizes to *-studio.
  const leaf = await manager.bind({
    name: "leaf-web",
    cwd: process.cwd(),
    profile: "worker",
    model: "synth/alpha-web:high",
  });
  assert.equal(seenBindModels[0], "synth/alpha-studio");
  assert.equal(leaf.model, "synth/alpha-studio");

  // Explicit worker_model(action="set") with paired *-web on leaf is allowed as a manual emergency option.
  assert.equal(hasPairedStudioWebModel("synth/alpha-web"), true);
  assert.equal(hasPairedStudioWebModel("synth/alpha-unpaired", { "synth/other": "synth/other-studio" }), false);
  const switched = await manager.setWorkerModel("leaf-web", {
    action: "set",
    model: "synth/alpha-web",
  });
  assert.equal(switched.model, "synth/alpha-web");
  assert.equal(mock.setModelCalls.at(-1)?.modelId, "alpha-web");

  // Non-leaf orchestrator keeps explicit *-web.
  const orch = await manager.bind({
    name: "orch-web",
    cwd: process.cwd(),
    profile: "orchestrator",
    model: "synth/alpha-web",
  });
  assert.equal(seenBindModels[1], "synth/alpha-web");
  const orchSwitched = await manager.setWorkerModel("orch-web", {
    action: "set",
    model: "synth/alpha-web",
  });
  assert.equal(orchSwitched.model, "synth/alpha-web");
  assert.equal(orch.profile, "orchestrator");

  // Offline leaf worker_model(action="set") with paired *-web is also allowed manually.
  await manager.unbind("leaf-web", { mode: "suspend" });
  const offlineSwitched = await manager.setWorkerModel("leaf-web", {
    action: "set",
    model: "synth/alpha-web",
  });
  assert.equal(offlineSwitched.model, "synth/alpha-web");
});

test("M10.4a Req 4-C③: read-only secondary window hard-blocks bind() and dispatch()", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client);

  manager.setSessionWritable(false);
  assert.equal(manager.isSessionWritable(), false);

  await assert.rejects(
    () => manager.bind({ name: "blocked-w", cwd: process.cwd(), profile: "worker" }),
    /read-only.*\/delegation takeover/i,
  );
  await assert.rejects(
    () =>
      manager.dispatch({
        taskId: "T-RO",
        worker: "blocked-w",
        goal: "blocked",
        acceptance: ["never"],
      }),
    /read-only.*\/delegation takeover/i,
  );

  manager.setSessionWritable(true);
  const bound = await manager.bind({ name: "ok-w", cwd: process.cwd(), profile: "worker" });
  assert.equal(bound.status, "idle");
});

test("M10.4a P1-1: agy-cli bind strips mcp__* from tools, capabilityBook, and resolveSystemPrompt ctx while pi-rpc keeps them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-p1-1-mcp-"));
  try {
    assert.deepEqual(
      filterToolsByPrimitives(["read", "mcp__demo__read_item", "MCP__Demo__Write"], AGY_CLI_PRIMITIVES),
      ["read"],
    );
    assert.deepEqual(
      filterToolsByPrimitives(["read", "mcp__demo__read_item"], PI_RPC_PRIMITIVES),
      ["read", "mcp__demo__read_item"],
    );

    const sessionsRoot = join(dir, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");

    const topology = createSyntheticTopology({ allowRootLeafWorkers: true });
    topology.profiles.worker!.tools = ["read", "bash", "edit", "write", "mcp__demo__read_item", "mcp__demo__write_item"];
    topology.profiles["read-only"]!.tools = ["read", "grep", "find", "ls", "mcp__demo__read_item"];

    const promptToolsSeen = new Map<string, readonly string[]>();
    const policy: ModePolicy = {
      id: "m104a-p1-1-policy",
      commandName: "delegation",
      profileDir: dir,
      sessionsRoot,
      topology,
      resolveSystemPrompt(ctx) {
        promptToolsSeen.set(`${ctx.workerName}:${ctx.backend}`, [...ctx.tools]);
        return { content: `prompt for ${ctx.workerName} (${ctx.backend})` };
      },
    };

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      sessionsRoot,
      parentSessionId: "root-mcp",
      parentSessionFile: mainFile,
      agyRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ status: "SUCCESS", response: "ok", conversation_id: "c-mcp" }),
        stderr: "",
      }),
    });
    manager.applyPolicy(policy);

    const agyWorker = await manager.bind({ name: "agy-w", cwd: dir, backend: "agy-cli", profile: "worker" });
    const agyRo = await manager.bind({ name: "agy-ro", cwd: dir, backend: "agy-cli", profile: "read-only" });
    for (const [label, binding] of [
      ["agy-w:agy-cli", agyWorker],
      ["agy-ro:agy-cli", agyRo],
    ] as const) {
      assert.equal(binding.tools.some((t) => /^mcp__/i.test(t)), false, `${label} binding.tools must drop mcp__*`);
      assert.equal(
        binding.capabilityBook?.effectiveWorkerTools.some((t) => /^mcp__/i.test(t)),
        false,
        `${label} effectiveWorkerTools must drop mcp__*`,
      );
      assert.equal(
        promptToolsSeen.get(label)?.some((t) => /^mcp__/i.test(t)),
        false,
        `${label} resolveSystemPrompt ctx.tools must drop mcp__*`,
      );
    }

    const piWorker = await manager.bind({ name: "pi-w", cwd: dir, backend: "pi-rpc", profile: "worker" });
    const piRo = await manager.bind({ name: "pi-ro", cwd: dir, backend: "pi-rpc", profile: "read-only" });
    assert.equal(piWorker.tools.includes("mcp__demo__read_item"), true);
    assert.equal(piWorker.tools.includes("mcp__demo__write_item"), true);
    assert.equal(promptToolsSeen.get("pi-w:pi-rpc")?.includes("mcp__demo__write_item"), true);
    assert.equal(piRo.tools.includes("mcp__demo__read_item"), true);
    assert.equal(piRo.capabilityBook?.effectiveWorkerTools.includes("mcp__demo__read_item"), true);
    assert.equal(promptToolsSeen.get("pi-ro:pi-rpc")?.includes("mcp__demo__read_item"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M10.4a P1-2: buildResumeBindOptions explicit same-path missing file fail-closes on bind, idle_timeout auto-wake, and same-PID /reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-m104a-p1-2-resume-"));
  const prevRole = process.env.PI_DELEGATION_ROLE;
  delete process.env.PI_DELEGATION_ROLE;
  try {
    const sessionsRoot = join(dir, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });
    const mainFile = join(dir, "main.jsonl");
    writeFileSync(mainFile, "", "utf8");

    const { store } = createFakeStore();
    store.setMode({ enabled: true, epoch: 1 });
    const mock = createMockRpcClient();
    let spawnCount = 0;
    const manager = createManager(store, mock.client, {
      profileDir: dir,
      sessionsRoot,
      parentSessionId: "root-p1-2",
      parentSessionFile: mainFile,
      createAdapter: (rpcOptions) => {
        spawnCount += 1;
        const args = rpcOptions.args ?? [];
        const idx = args.indexOf("--session");
        mock.setState({ sessionFile: idx >= 0 ? args[idx + 1] : undefined });
        return createPiRpcAdapter(mock.client);
      },
    });

    const first = await manager.bind({ name: "leaf-idle", cwd: dir, profile: "worker" });
    assert.ok(first.sessionFile && existsSync(first.sessionFile));
    const originalFile = first.sessionFile!;

    // Simulate idle_timeout suspend, then delete session file from disk.
    await manager.unbind("leaf-idle", { mode: "suspend" });
    store.updateWorker("leaf-idle", {
      status: "offline",
      lifecycle: "suspended",
      offlineReason: "suspended",
      suspendReason: "idle_timeout",
    });
    rmSync(originalFile, { force: true });

    // 1. Direct buildResumeBindOptions(existing) explicit same path must fail-closed.
    const saved = store.getWorker("leaf-idle")!;
    await assert.rejects(
      () => manager.bind(buildResumeBindOptions(saved)),
      /missing on disk.*worker_unbind\(mode="discard"\)/i,
    );
    assert.equal(existsSync(originalFile), false, "must never silently recreate deleted .jsonl");
    assert.equal(spawnCount, 1);

    // 2. Same path with normalized separator/case difference on Windows must also fail-closed.
    const equivalentPath =
      process.platform === "win32"
        ? originalFile.replace(/\\/g, "/").toUpperCase()
        : join(dir, "sessions", "..", originalFile.slice(dir.length + 1));
    await assert.rejects(
      () => manager.bind({ ...buildResumeBindOptions(saved), sessionFile: equivalentPath }),
      /missing on disk/i,
    );
    assert.equal(existsSync(originalFile), false);
    assert.equal(spawnCount, 1);

    // 3. idle_timeout transparent auto-wake via dispatch() must fail-closed and clear pendingAutoWakeByWorker.
    await assert.rejects(
      () =>
        manager.dispatch({
          taskId: "T-WAKE-MISS",
          worker: "leaf-idle",
          goal: "Should fail closed",
          acceptance: ["no blank session"],
        }),
      /missing on disk/i,
    );
    assert.equal(existsSync(originalFile), false);
    assert.equal(store.getWorker("leaf-idle")?.status, "offline");
    assert.equal(
      (manager as unknown as { pendingAutoWakeByWorker: Map<string, Promise<unknown>> }).pendingAutoWakeByWorker.size,
      0,
    );
    assert.equal(spawnCount, 1);

    // 4. Same-PID /reload via extension hook must catch fail-closed error, keep worker offline, and never recreate .jsonl.
    const reloadFile = join(dir, "reload-main.jsonl");
    const missingReloadWorkerFile = join(dir, "reload-missing.jsonl");
    writeFileSync(reloadFile, "", "utf8");
    resetBridgeSpiRegistry();
    getBridgeSpiRegistry().registerPolicy(
      createSyntheticModePolicy({ profileDir: dir, sessionsRoot: join(dir, "reload-sessions") }),
    );
    const branchEntries: Array<{ type: string; customType?: string; data?: any }> = [
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          mode: {
            enabled: true,
            epoch: 2,
            lastHostPid: process.pid,
            cleanShutdown: true,
            onlineBeforeReload: ["w-missing"],
            updatedAt: Date.now(),
          },
          workers: {
            "w-missing": {
              name: "w-missing",
              cwd: dir,
              cliPath: "cli.js",
              profileDir: dir,
              tools: ["read"],
              backend: "pi-rpc",
              profile: "orchestrator",
              sessionFile: missingReloadWorkerFile,
              status: "offline",
              lifecycle: "suspended",
              offlineReason: "suspended",
              children: [],
              boundAt: 1,
              lastSeen: 1,
              stateUpdatedAt: 1,
            },
          },
          tasks: {},
        },
      },
    ];
    const h = makeExtensionHarness(branchEntries, reloadFile, dir);
    delegationPolicyExtension(h.pi);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ reason: "reload" }, h.ctx);
    assert.equal(existsSync(missingReloadWorkerFile), false, "/reload must never recreate missing .jsonl");
    assert.equal(branchEntries.at(-1)?.data.workers["w-missing"].status, "offline");

    // 5. Explicitly passing a DIFFERENT new path is allowed.
    const replacementFile = join(dir, "replacement.jsonl");
    const replaced = await manager.bind({
      ...buildResumeBindOptions(saved),
      sessionFile: replacementFile,
    });
    assert.equal(replaced.sessionFile, replacementFile);
    assert.equal(replaced.status, "idle");
    assert.equal(spawnCount, 2);
  } finally {
    if (prevRole === undefined) delete process.env.PI_DELEGATION_ROLE;
    else process.env.PI_DELEGATION_ROLE = prevRole;
    resetBridgeSpiRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
});
