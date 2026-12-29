import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import {buildDelegationModePolicy, type ModePolicy} from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, POLICY_EXT_PATH, SIBLING_BRIDGE_ENTRY, SIBLING_SELF_COMPACTION_ENTRY, SIBLING_ENHANCED_TREE_ENTRY, SIBLING_BRANCH_MEMORY_ENTRY, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

// M9.5 env isolation: never inherit host PI_DELEGATION_* / PI_BRIDGE_* variables (a daemon
// worker subprocess exports live session daemon-state / meta-memory dirs). Clear them before
// any test runs and restore the original values when the test process exits.
const __HOST_ENV_PREFIXES = ["PI_DELEGATION_", "PI_BRIDGE_"] as const;
const __savedHostEnv = new Map<string, string | undefined>();
for (const __key of Object.keys(process.env)) {
  if (__key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
  if (__HOST_ENV_PREFIXES.some((__prefix) => __key.startsWith(__prefix))) {
    __savedHostEnv.set(__key, process.env[__key]);
    delete process.env[__key];
  }
}
process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
process.once("exit", () => {
  for (const [__key, __value] of __savedHostEnv) {
    if (__value === undefined) delete process.env[__key];
    else process.env[__key] = __value;
  }
});

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const BRIDGE_ROOT =
  process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;
const BRIDGE_EXT_PATH = SIBLING_BRIDGE_ENTRY;

interface BridgeModules {
  BRIDGE_SPI_SYMBOL: symbol;
  resetBridgeSpiRegistry: () => void;
  DelegationStateStore: new (pi: any, ledgerPath?: string) => any;
  canControl: (...args: any[]) => { allowed: boolean; reason?: string };
  validateBind: (...args: any[]) => { allowed: boolean; reason?: string };
  WorkerManager: new (store: any, options: any) => any;
}

let cachedBridgeModulesPromise: Promise<BridgeModules> | undefined;

async function getBridgeModules(): Promise<BridgeModules> {
  if (!cachedBridgeModulesPromise) {
    cachedBridgeModulesPromise = (async () => {
      const [indexMod, stateMod, topologyMod, managerMod] = await Promise.all([
        import(pathToFileURL(SIBLING_BRIDGE_ENTRY).href),
        import(pathToFileURL(`${BRIDGE_ROOT}/src/state.ts`).href),
        import(pathToFileURL(`${BRIDGE_ROOT}/src/topology.ts`).href),
        import(pathToFileURL(`${BRIDGE_ROOT}/src/worker-manager.ts`).href),
      ]);
      return {
        BRIDGE_SPI_SYMBOL: indexMod.BRIDGE_SPI_SYMBOL as symbol,
        resetBridgeSpiRegistry: indexMod.resetBridgeSpiRegistry as () => void,
        DelegationStateStore: stateMod.DelegationStateStore,
        canControl: topologyMod.canControl,
        validateBind: topologyMod.validateBind,
        WorkerManager: managerMod.WorkerManager,
      };
    })();
  }
  return cachedBridgeModulesPromise;
}

const EXPECTED_CONTROL_TOOLS = [
  "delegation_control",
  "worker_bind",
  "worker_unbind",
  "worker_model",
  "delegate_task",
  "task_status",
  "task_steer",
  "advisory_steer",
  "context_guidance",
  "task_abort",
  "worker_answer",
  "worker_history",
] as const;

interface LoadedExtensionLike {
  path: string;
  resolvedPath: string;
  commands: Map<string, { name: string; handler: (...args: any[]) => any }>;
  shortcuts: Map<string, { shortcut: string; handler: (...args: any[]) => any }>;
  tools: Map<string, unknown>;
  handlers: Map<string, unknown[]>;
}

interface LoadExtensionsResultLike {
  extensions: LoadedExtensionLike[];
  errors: Array<{ path: string; error: string }>;
  runtime: {
    invalidate: (message?: string) => void;
  };
}

type LoadExtensionsFn = (
  paths: string[],
  cwd: string,
) => Promise<LoadExtensionsResultLike>;

async function resolveLoadExtensions(): Promise<LoadExtensionsFn> {
  const candidates = [
    join(SIBLING_PACKAGES_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"),
    join(SIBLING_BRIDGE_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = (await import(pathToFileURL(candidate).href)) as {
        loadExtensions: LoadExtensionsFn;
      };
      return mod.loadExtensions;
    }
  }
  throw new Error(`Unable to locate pi-coding-agent extension loader in: ${candidates.join(", ")}`);
}

async function withCleanDelegationEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const { BRIDGE_SPI_SYMBOL, resetBridgeSpiRegistry } = await getBridgeModules();
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_") || key.startsWith("PI_BRANCH_MEMORY_") || key === "PI_CONTEXT_PHASE_CONTROL") {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";

  resetBridgeSpiRegistry();
  const g = globalThis as Record<symbol, unknown>;
  delete g[BRIDGE_SPI_SYMBOL];

  try {
    return await fn();
  } finally {
    resetBridgeSpiRegistry();
    delete g[BRIDGE_SPI_SYMBOL];

    for (const key of Object.keys(process.env)) {
      if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
      if (key.startsWith("PI_DELEGATION_") || key.startsWith("PI_BRIDGE_") || key.startsWith("PI_BRANCH_MEMORY_") || key === "PI_CONTEXT_PHASE_CONTROL") {
        delete process.env[key];
      }
    }
    for (const [key, value] of saved.entries()) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  }
}

function collectRegistrations(result: LoadExtensionsResultLike): {
  commandNames: string[];
  shortcutKeys: string[];
  toolNames: string[];
  commands: Map<string, { name: string; description?: string; handler: (...args: any[]) => any; getArgumentCompletions?: (prefix: string) => any[] | null }>;
  shortcuts: Map<string, { shortcut: string; handler: (...args: any[]) => any }>;
  commandCompletions: string[];
} {
  const commandNames: string[] = [];
  const shortcutKeys: string[] = [];
  const toolNames: string[] = [];
  const commandCompletions: string[] = [];
  const commands = new Map<string, { name: string; description?: string; handler: (...args: any[]) => any; getArgumentCompletions?: (prefix: string) => any[] | null }>();
  const shortcuts = new Map<string, { shortcut: string; handler: (...args: any[]) => any }>();

  for (const ext of result.extensions) {
    for (const [name, cmd] of ext.commands.entries()) {
      commandNames.push(name);
      commands.set(name, cmd);
      for (const item of (cmd as any).getArgumentCompletions?.("") ?? []) {
        if (typeof item === "string") commandCompletions.push(item);
        else if (typeof item?.value === "string") commandCompletions.push(item.value);
      }
    }
    for (const [key, shortcut] of ext.shortcuts.entries()) {
      shortcutKeys.push(key);
      shortcuts.set(key, shortcut);
    }
    for (const toolName of ext.tools.keys()) {
      toolNames.push(toolName);
    }
  }
  return { commandNames, shortcutKeys, toolNames, commands, shortcuts, commandCompletions };
}

function createMockPiRpcClient(model = { provider: "example-provider", id: "orch-primary" }) {
  const listeners = new Set<(event: unknown) => void>();
  let state = {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    messageCount: 0,
    model,
    thinkingLevel: "xhigh",
    sessionFile: "D:/tmp/mock-session.jsonl",
  };
  return {
    start: async () => {},
    stop: async () => {},
    onEvent: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt: async () => "started",
    steer: async () => "queued",
    followUp: async () => "queued",
    abort: async () => {},
    getState: async () => state,
    getLastAssistantText: async () => null,
    getMessages: async () => [],
    getEntries: async () => ({ entries: [], leafId: null }),
    getStderr: () => "",
    respondToUi: async () => {},
    getAvailableModels: async () => [
      { provider: "example-provider", id: "orch-primary", reasoning: true, contextWindow: 1_000_000 },
      { provider: "example-provider", id: "orch-secondary", reasoning: true, contextWindow: 1_000_000 },
      { provider: "example-provider", id: "fast-free", reasoning: true, contextWindow: 256_000 },
    ],
    getAvailableThinkingLevels: async () => ["off", "minimal", "low", "medium", "high", "xhigh"],
    setModel: async (provider: string, id: string) => {
      state = { ...state, model: { provider, id } };
      return { provider, id };
    },
    setThinkingLevel: async (thinkingLevel: string) => {
      state = { ...state, thinkingLevel };
    },
    promptAndWait: async () => [],
  };
}

test("real Pi loadExtensions: standalone bridge registers zero /delegation, ctrl+alt+o, or tools", async () => {
  await withCleanDelegationEnv(async () => {
    const loadExtensions = await resolveLoadExtensions();
    const result = await loadExtensions([BRIDGE_EXT_PATH], POLICY_DIR);

    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);

    const reg = collectRegistrations(result);
    assert.equal(reg.commands.has("delegation"), false);
    assert.equal(reg.shortcuts.has("ctrl+alt+o"), false);
    assert.deepEqual(reg.commandNames, []);
    assert.deepEqual(reg.shortcutKeys, []);
    assert.deepEqual(reg.toolNames, []);
    assert.equal(result.extensions[0]!.handlers.size, 0);
  });
});

test("real Pi loadExtensions: both [bridge, policy] and [policy, bridge] load orders register /delegation, ctrl+alt+o, and 12 control tools", async () => {
  await withCleanDelegationEnv(async () => {
    const { BRIDGE_SPI_SYMBOL, resetBridgeSpiRegistry } = await getBridgeModules();
    const loadExtensions = await resolveLoadExtensions();

    // 1. Forward order: [bridge, policy]
    const forward = await loadExtensions([BRIDGE_EXT_PATH, POLICY_EXT_PATH], POLICY_DIR);
    assert.deepEqual(forward.errors, []);
    assert.equal(forward.extensions.length, 2);

    const fwdReg = collectRegistrations(forward);
    assert.ok(fwdReg.commands.has("delegation"), "forward order must register /delegation");
    assert.ok(fwdReg.shortcuts.has("ctrl+alt+o"), "forward order must register ctrl+alt+o");
    assert.deepEqual([...fwdReg.toolNames].sort(), [...EXPECTED_CONTROL_TOOLS].sort());

    resetBridgeSpiRegistry();
    delete (globalThis as Record<symbol, unknown>)[BRIDGE_SPI_SYMBOL];

    // 2. Reverse order: [policy, bridge]
    const reverse = await loadExtensions([POLICY_EXT_PATH, BRIDGE_EXT_PATH], POLICY_DIR);
    assert.deepEqual(reverse.errors, []);
    assert.equal(reverse.extensions.length, 2);

    const revReg = collectRegistrations(reverse);
    assert.ok(revReg.commands.has("delegation"), "reverse order must register /delegation");
    assert.ok(revReg.shortcuts.has("ctrl+alt+o"), "reverse order must register ctrl+alt+o");
    assert.deepEqual([...revReg.toolNames].sort(), [...EXPECTED_CONTROL_TOOLS].sort());
  });
});

test("real Pi loadExtensions: repeated loads in the same process (/reload idempotency) succeed with valid handlers", async () => {
  await withCleanDelegationEnv(async () => {
    const loadExtensions = await resolveLoadExtensions();

    const first = await loadExtensions([BRIDGE_EXT_PATH, POLICY_EXT_PATH], POLICY_DIR);
    assert.deepEqual(first.errors, []);
    const firstReg = collectRegistrations(first);
    assert.ok(firstReg.commands.has("delegation"));
    assert.ok(firstReg.shortcuts.has("ctrl+alt+o"));
    assert.equal(firstReg.toolNames.length, 12);

    // Simulate /reload lifecycle: invalidate prior runtime, then reload both extensions again.
    first.runtime.invalidate("reloading extensions");
    const second = await loadExtensions([BRIDGE_EXT_PATH, POLICY_EXT_PATH], POLICY_DIR);
    assert.deepEqual(second.errors, []);
    const secondReg = collectRegistrations(second);
    // Phase 2 adds /axioms alongside /delegation, M9.8 adds top-level /freeze, M10.4b adds /stop,
    // M10.5b adds /hold, and M10.6 adds /unfreeze (alias for /freeze off).
    // Reload must never duplicate command registrations.
    const expectedCommands = ["axioms", "delegation", "freeze", "hold", "stop", "unfreeze"];
    assert.deepEqual([...secondReg.commandNames].sort(), expectedCommands);
    assert.equal(secondReg.commandNames.length, expectedCommands.length, "/reload must not duplicate command registrations");
    assert.deepEqual(secondReg.shortcutKeys, ["ctrl+alt+o", "shift+alt+m", "alt+shift+q"]);
    assert.equal(secondReg.shortcuts.has("alt+q"), false, "alt+q must stay unbound to avoid colliding with app.message.dequeue");
    assert.deepEqual([...secondReg.toolNames].sort(), [...EXPECTED_CONTROL_TOOLS].sort());
    for (const cmdName of expectedCommands) {
      assert.equal(typeof secondReg.commands.get(cmdName)?.handler, "function", `/${cmdName} handler`);
      assert.ok(
        (secondReg.commands.get(cmdName)?.description ?? "").trim().length > 0,
        `/${cmdName} must expose a non-empty description`,
      );
    }
    assert.ok(secondReg.commandCompletions?.includes("help"), "command completions must include help");
    assert.equal(typeof secondReg.shortcuts.get("ctrl+alt+o")?.handler, "function");
    assert.equal(typeof secondReg.shortcuts.get("shift+alt+m")?.handler, "function");
    assert.equal(typeof secondReg.shortcuts.get("alt+shift+q")?.handler, "function");

    // Verify /axioms help | --help | -h emit structured TUI help without throwing.
    const axiomsCmd = secondReg.commands.get("axioms")!;
    const helpSections =
      getBuildLocale() === "zh"
        ? ["【功能简介】", "【语法与子命令】", "【快捷键对照】", "【常用示例】", "【状态限制与注意事项】"]
        : ["[Overview]", "[Usage & Subcommands]", "[Shortcuts]", "[Examples]", "[Notes & Constraints]"];
    for (const helpFlag of ["help", "--help", "-h"]) {
      const notices: Array<{ message: string; level?: string }> = [];
      await axiomsCmd.handler(helpFlag, { ui: { notify: (message: string, level?: string) => notices.push({ message, level }) } });
      assert.equal(notices.length, 1, `/axioms ${helpFlag} must emit one notice`);
      for (const section of helpSections) {
        assert.ok(notices[0]!.message.includes(section), `/axioms ${helpFlag} missing ${section}`);
      }
      assert.ok(notices[0]!.message === getMessages().frontstageAxioms.helpText);
    }

    // Reload a third time in reverse order to verify cross-order reload resilience.
    second.runtime.invalidate("reloading extensions again");
    const third = await loadExtensions([POLICY_EXT_PATH, BRIDGE_EXT_PATH], POLICY_DIR);
    assert.deepEqual(third.errors, []);
    const thirdReg = collectRegistrations(third);
    assert.deepEqual([...thirdReg.commandNames].sort(), expectedCommands);
    assert.equal(thirdReg.commandNames.length, expectedCommands.length, "/reload must not duplicate command registrations");
    assert.deepEqual(thirdReg.shortcutKeys, ["ctrl+alt+o", "shift+alt+m", "alt+shift+q"]);
    assert.equal(thirdReg.shortcuts.has("alt+q"), false, "alt+q must stay unbound to avoid colliding with app.message.dequeue");
    assert.deepEqual([...thirdReg.toolNames].sort(), [...EXPECTED_CONTROL_TOOLS].sort());
  });
});

test("real Pi loadExtensions: all 5 packages register expected 10 commands and respond to help/--help/-h and /delegation <subcmd> help", async () => {
  await withCleanDelegationEnv(async () => {
    const loadExtensions = await resolveLoadExtensions();
    const allFive = [
      BRIDGE_EXT_PATH,
      POLICY_EXT_PATH,
      SIBLING_BRANCH_MEMORY_ENTRY,
      SIBLING_ENHANCED_TREE_ENTRY,
      SIBLING_SELF_COMPACTION_ENTRY,
    ];
    const result = await loadExtensions(allFive, POLICY_DIR);
    try {
      assert.deepEqual(result.errors, [], `5-package load errors: ${JSON.stringify(result.errors)}`);
      assert.equal(result.extensions.length, 5);
      const reg = collectRegistrations(result);
      const expectedCommands = [
        "axioms",
        "delegation",
        "enhanced-compact",
        "enhanced-tree",
        "freeze",
        "handbook",
        "hold",
        "self-compact",
        "stop",
        "unfreeze",
      ];
      assert.deepEqual([...reg.commandNames].sort(), expectedCommands);

      for (const cmdName of expectedCommands) {
        const cmd = reg.commands.get(cmdName);
        assert.equal(typeof cmd?.handler, "function", `/${cmdName} must register a handler`);
        assert.ok((cmd?.description ?? "").trim().length > 0, `/${cmdName} must expose a non-empty description`);
        for (const helpFlag of ["help", "--help", "-h"]) {
          const notices: Array<{ message: string; level?: string }> = [];
          await cmd!.handler(helpFlag, {
            hasUI: true,
            isIdle: () => true,
            ui: {
              notify: (message: string, level?: string) => {
                notices.push({ message, level });
              },
            },
          });
          assert.ok(notices.length >= 1, `/${cmdName} ${helpFlag} must emit at least one help notice`);
          assert.ok(
            notices.some((n) => n.message.trim().length > 20),
            `/${cmdName} ${helpFlag} must emit non-empty help text`,
          );
        }
      }

      const delegationCmd = reg.commands.get("delegation")!;
      for (const subcmd of ["freeze", "unfreeze", "stop", "bind"]) {
        for (const helpFlag of ["help", "--help", "-h"]) {
          const notices: Array<{ message: string; level?: string }> = [];
          await delegationCmd.handler(`${subcmd} ${helpFlag}`, {
            hasUI: true,
            isIdle: () => true,
            ui: {
              notify: (message: string, level?: string) => {
                notices.push({ message, level });
              },
            },
          });
          assert.ok(notices.length >= 1, `/delegation ${subcmd} ${helpFlag} must emit a help notice`);
          assert.ok(
            notices.some((n) => n.message.toLowerCase().includes(subcmd)),
            `/delegation ${subcmd} ${helpFlag} must mention ${subcmd}`,
          );
        }
      }
    } finally {
      result.runtime.invalidate("5-package help test cleanup");
    }
  });
});

test("real Pi loadExtensions: synthetic extension list loads with 0 errors and registers /delegation + ctrl+alt+o", async () => {
  await withCleanDelegationEnv(async () => {
    const configuredExtensions = [BRIDGE_EXT_PATH, POLICY_EXT_PATH];
    const loadExtensions = await resolveLoadExtensions();
    const result = await loadExtensions(configuredExtensions, POLICY_DIR);
    try {
      assert.deepEqual(result.errors, [], `synthetic extension list loaded with errors: ${JSON.stringify(result.errors)}`);
      assert.equal(result.extensions.length, configuredExtensions.length);
      const reg = collectRegistrations(result);
      assert.ok(reg.commands.has("delegation"), "synthetic extension list load must register /delegation");
      assert.ok(reg.shortcuts.has("ctrl+alt+o"), "synthetic extension list load must register ctrl+alt+o");
      for (const toolName of EXPECTED_CONTROL_TOOLS) {
        assert.ok(reg.toolNames.includes(toolName), `expected control tool ${toolName} to be registered`);
      }
    } finally {
      result.runtime.invalidate("test cleanup");
    }
  });
});

test("WorkerManager + DelegationModePolicy role topology matrix enforces root, orchestrator, leaf, and resident daemon rules", async () => {
  await withCleanDelegationEnv(async () => {
    const { DelegationStateStore, WorkerManager, canControl, validateBind } =
      await getBridgeModules();
    const tempDir = mkdtempSync(join(tmpdir(), "pi-policy-topo-"));
    let manager:
      | {
          applyPolicy: (policy: unknown) => void;
          bind: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
          dispose: () => void;
        }
      | undefined;
    try {
      const sessionsRoot = join(tempDir, "sessions");
      const policy: ModePolicy = buildTestPolicy({
        profileDir: POLICY_DIR,
        sessionsRoot,
      });

      const store = new DelegationStateStore(
        { appendEntry: () => {} } as never,
        join(tempDir, "ledger.jsonl"),
      );
      store.setMode({ enabled: true, epoch: 1 });

      const wm = new WorkerManager(store, {
        profileDir: POLICY_DIR,
        cliPath: "cli.js",
        defaultTools: [],
        allowedWorkerTools: [],
        sessionsRoot,
        createClient: () => createMockPiRpcClient() as never,
        agyRunner: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ conversation_id: "agy-conv-1", status: "SUCCESS", response: "ok" }),
          stderr: "",
        }),
      }) as {
        applyPolicy: (policy: unknown) => void;
        bind: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
        dispose: () => void;
      };
      manager = wm;
      wm.applyPolicy(policy as never);

      // Direct topology helper verification (src/topology.ts)
      const limits = { maxTotalWorkers: policy.topology.maxTotalWorkers ?? 12 };
      assert.equal(
        validateBind("proxy", "direct-worker", "proxy", [], limits, {
          profile: "worker",
          topology: policy.topology as never,
        }).allowed,
        false,
      );
      assert.equal(
        validateBind("proxy", "direct-ro", "proxy", [], limits, {
          profile: "read-only",
          topology: policy.topology as never,
        }).allowed,
        false,
      );
      assert.equal(
        validateBind("proxy", "d-1", "proxy", [], limits, {
          profile: "daemon",
          topology: policy.topology as never,
        }).allowed,
        true,
        "proxy is the only allowed parent of the resident daemon",
      );
      assert.equal(
        validateBind("proxy", "orch-check", "proxy", [], limits, {
          profile: "orchestrator",
          topology: policy.topology as never,
        }).allowed,
        true,
      );

      // 1. Proxy cannot bind leaf profiles (worker / read-only) directly, but may bind the resident daemon.
      await assert.rejects(
        () => wm.bind({ name: "root-leaf", cwd: tempDir, profile: "worker" }),
        /cannot bind leaf profile "worker"/i,
      );
      await assert.rejects(
        () => wm.bind({ name: "root-ro", cwd: tempDir, profile: "read-only" }),
        /cannot bind leaf profile "read-only"/i,
      );
      const rootDaemon = await wm.bind({ name: "root-daemon", cwd: tempDir, profile: "daemon" });
      assert.equal(rootDaemon.profile, "daemon");
      assert.equal(rootDaemon.parent, "proxy");

      // 2. Proxy binds orchestrator (both explicit and default root child profile)
      const orchMain = await wm.bind({
        name: "orch-main",
        cwd: tempDir,
      });
      assert.equal(orchMain.profile, "orchestrator");
      assert.equal(orchMain.parent, "proxy");

      // 3. Orchestrator can bind orchestrator, worker (default subtree profile), read-only, and agy-cli leaf
      const childOrch = await wm.bind({
        name: "orch-sub",
        cwd: tempDir,
        caller: "orch-main",
        parent: "orch-main",
        profile: "orchestrator",
      });
      assert.equal(childOrch.profile, "orchestrator");
      assert.equal(childOrch.depth, 2);

      const childWorker = await wm.bind({
        name: "leaf-worker",
        cwd: tempDir,
        caller: "orch-main",
        parent: "orch-main",
      });
      assert.equal(childWorker.profile, "worker");
      assert.equal(childWorker.depth, 2);

      const childReadOnly = await wm.bind({
        name: "leaf-ro",
        cwd: tempDir,
        caller: "orch-main",
        parent: "orch-main",
        profile: "read-only",
      });
      assert.equal(childReadOnly.profile, "read-only");
      assert.equal(childReadOnly.depth, 2);

      const childAgy = await wm.bind({
        name: "leaf-agy",
        cwd: tempDir,
        caller: "orch-main",
        parent: "orch-main",
        profile: "worker",
        backend: "agy-cli",
      });
      assert.equal(childAgy.backend, "agy-cli");
      assert.equal(childAgy.profile, "worker");

      // Orchestrator cannot bind agy-cli as orchestrator (lacks mountControlPlaneIpc) or daemon (only proxy may parent daemon)
      await assert.rejects(
        () =>
          wm.bind({
            name: "agy-orch-bad",
            cwd: tempDir,
            caller: "orch-main",
            parent: "orch-main",
            profile: "orchestrator",
            backend: "agy-cli",
          }),
        /mountControlPlaneIpc/i,
      );
      await assert.rejects(
        () =>
          wm.bind({
            name: "orch-daemon-bad",
            cwd: tempDir,
            caller: "orch-main",
            parent: "orch-main",
            profile: "daemon",
          }),
        /cannot spawn child profile "daemon"/i,
      );

      // 4. Leaf worker / read-only cannot spawn ANY child (worker, read-only, orchestrator, daemon)
      const currentWorkers = store.listWorkers() as unknown[];
      for (const leafCaller of ["leaf-worker", "leaf-ro"] as const) {
        for (const targetProfile of ["worker", "read-only", "orchestrator", "daemon"] as const) {
          const decision = canControl(leafCaller, `bad-${leafCaller}-${targetProfile}`, "bind", currentWorkers, limits, {
            parent: leafCaller,
            profile: targetProfile,
            topology: policy.topology as never,
          });
          assert.equal(
            decision.allowed,
            false,
            `${leafCaller} must not be allowed to bind ${targetProfile}`,
          );
          await assert.rejects(
            () =>
              wm.bind({
                name: `bad-${leafCaller}-${targetProfile}`,
                cwd: tempDir,
                caller: leafCaller,
                parent: leafCaller,
                profile: targetProfile,
              }),
          );
        }
      }
    } finally {
      manager?.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
