import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {buildDelegationModePolicy} from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT, POLICY_EXT_PATH, SIBLING_BRIDGE_ENTRY, SIBLING_SELF_COMPACTION_ENTRY, SIBLING_ENHANCED_TREE_ENTRY, SIBLING_BRANCH_MEMORY_ENTRY } from "./generic-fixture.ts";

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
const BRANCH_MEMORY_ROOT = SIBLING_BRANCH_MEMORY_ROOT;

const EXPECTED_FIVE_EXTENSIONS = [
  SIBLING_BRIDGE_ENTRY,
  POLICY_EXT_PATH,
  SIBLING_ENHANCED_TREE_ENTRY,
  SIBLING_BRANCH_MEMORY_ENTRY,
  SIBLING_SELF_COMPACTION_ENTRY,
] as const;

interface LoadedToolLike {
  name: string;
  execute: (...args: any[]) => Promise<any>;
}

interface LoadedExtensionLike {
  path: string;
  resolvedPath: string;
  commands: Map<string, { name: string; handler: (...args: any[]) => any }>;
  shortcuts: Map<string, { shortcut: string; handler: (...args: any[]) => any }>;
  tools: Map<string, { definition: LoadedToolLike } | LoadedToolLike>;
  handlers: Map<string, Array<(...args: any[]) => any>>;
}

interface LoadExtensionsResultLike {
  extensions: LoadedExtensionLike[];
  errors: Array<{ path: string; error: string }>;
  runtime: {
    invalidate: (message?: string) => void;
    setActiveTools?: (toolNames: string[]) => void;
    getActiveTools?: () => string[];
    appendEntry?: (customType: string, data?: unknown) => void;
    setLabel?: (targetId: string, label: string | undefined) => void;
  };
}

type LoadExtensionsFn = (
  paths: string[],
  cwd: string,
) => Promise<LoadExtensionsResultLike>;

interface SdkModules {
  loadExtensions: LoadExtensionsFn;
  SessionManager: {
    create: (cwd: string, sessionDir?: string) => any;
  };
}

interface BranchMemoryHelpers {
  getBranchMemoryPaths: (sessionFile: string) => {
    companionDir: string;
    handbookPath: string;
  };
  ensureCompanionInitialized: (paths: any, template?: string) => any;
  writeHandbookAndCommit: (
    paths: any,
    content: string,
    message: string,
    leafId?: string | null,
  ) => any;
  isCompanionInitialized: (companionDir: string) => boolean;
  DEFAULT_HANDBOOK_TEMPLATE: string;
  resetProcessSessionBridge: () => void;
}

interface BridgeHelpers {
  BRIDGE_SPI_SYMBOL: symbol;
  resetBridgeSpiRegistry: () => void;
}

async function loadSdkModules(): Promise<SdkModules> {
  const pkgCandidates = [
    join(SIBLING_PACKAGES_ROOT, "node_modules/@earendil-works/pi-coding-agent"),
    `${BRIDGE_ROOT}/node_modules/@earendil-works/pi-coding-agent`,
    `${BRANCH_MEMORY_ROOT}/node_modules/@earendil-works/pi-coding-agent`,
  ];
  for (const pkgRoot of pkgCandidates) {
    const loaderPath = `${pkgRoot}/dist/core/extensions/loader.js`;
    const smPath = `${pkgRoot}/dist/core/session-manager.js`;
    if (existsSync(loaderPath) && existsSync(smPath)) {
      const [loaderMod, smMod] = await Promise.all([
        import(pathToFileURL(loaderPath).href),
        import(pathToFileURL(smPath).href),
      ]);
      return {
        loadExtensions: loaderMod.loadExtensions as LoadExtensionsFn,
        SessionManager: smMod.SessionManager,
      };
    }
  }
  throw new Error(`Unable to locate pi-coding-agent modules in: ${pkgCandidates.join(", ")}`);
}

async function loadBridgeHelpers(): Promise<BridgeHelpers> {
  const mod = await import(pathToFileURL(SIBLING_BRIDGE_ENTRY).href);
  return {
    BRIDGE_SPI_SYMBOL: mod.BRIDGE_SPI_SYMBOL as symbol,
    resetBridgeSpiRegistry: mod.resetBridgeSpiRegistry as () => void,
  };
}

async function loadBranchMemoryHelpers(): Promise<BranchMemoryHelpers> {
  const mod = await import(pathToFileURL(`${BRANCH_MEMORY_ROOT}/src/index.ts`).href);
  return {
    getBranchMemoryPaths: mod.getBranchMemoryPaths,
    ensureCompanionInitialized: mod.ensureCompanionInitialized,
    writeHandbookAndCommit: mod.writeHandbookAndCommit,
    isCompanionInitialized: mod.isCompanionInitialized,
    DEFAULT_HANDBOOK_TEMPLATE: mod.DEFAULT_HANDBOOK_TEMPLATE,
    resetProcessSessionBridge: mod.resetProcessSessionBridge,
  };
}

async function withCleanEnv<T>(fn: () => Promise<T>): Promise<T> {
  const [{ BRIDGE_SPI_SYMBOL, resetBridgeSpiRegistry }, { resetProcessSessionBridge }] =
    await Promise.all([loadBridgeHelpers(), loadBranchMemoryHelpers()]);

  // M9.6 sessionsDir isolation: every policy/config load inside this test must write
  // sessions and state files under an OS temp directory, never the formal sessions/ tree.
  const isolatedRoot = mkdtempSync(join(tmpdir(), "pi-m8-clean-env-"));
  const isolatedSessionsDir = join(isolatedRoot, "sessions");
  mkdirSync(isolatedSessionsDir, { recursive: true });

  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
    if (
      key.startsWith("PI_DELEGATION_") ||
      key.startsWith("PI_BRANCH_MEMORY_") ||
      key.startsWith("PI_BRIDGE_")
    ) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";

  resetBridgeSpiRegistry();
  resetProcessSessionBridge();
  delete (globalThis as Record<symbol, unknown>)[BRIDGE_SPI_SYMBOL];
  process.env.PI_DELEGATION_SESSIONS_DIR = isolatedSessionsDir;

  try {
    return await fn();
  } finally {
    resetBridgeSpiRegistry();
    resetProcessSessionBridge();
    delete (globalThis as Record<symbol, unknown>)[BRIDGE_SPI_SYMBOL];
    rmSync(isolatedRoot, { recursive: true, force: true });

    for (const key of Object.keys(process.env)) {
      if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") continue;
      if (
        key.startsWith("PI_DELEGATION_") ||
        key.startsWith("PI_BRANCH_MEMORY_") ||
        key.startsWith("PI_BRIDGE_")
      ) {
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

function readConfiguredExtensions(): string[] {
  return [...EXPECTED_FIVE_EXTENSIONS];
}

function collectRegistrations(result: LoadExtensionsResultLike) {
  const commandNames: string[] = [];
  const toolNames: string[] = [];
  for (const ext of result.extensions) {
    for (const name of ext.commands.keys()) commandNames.push(name);
    for (const name of ext.tools.keys()) toolNames.push(name);
  }
  return { commandNames, toolNames };
}

function findExtensionBySuffix(
  result: LoadExtensionsResultLike,
  suffix: string,
): LoadedExtensionLike {
  const ext = result.extensions.find((item) =>
    item.path.replace(/\\/g, "/").endsWith(suffix.replace(/\\/g, "/")),
  );
  assert.ok(ext, `Expected loaded extension ending with ${suffix}`);
  return ext;
}

function getToolExecute(
  result: LoadExtensionsResultLike,
  toolName: string,
): (...args: any[]) => Promise<any> {
  for (const ext of result.extensions) {
    const entry = ext.tools.get(toolName);
    if (!entry) continue;
    if ("definition" in entry && entry.definition && typeof entry.definition.execute === "function") {
      return entry.definition.execute;
    }
    if ("execute" in entry && typeof entry.execute === "function") {
      return entry.execute;
    }
  }
  throw new Error(`Tool "${toolName}" not found among loaded extensions`);
}

function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"),
    )
    .map((part) => part.text)
    .join("\n");
}

function createMockContext(sessionManager: any, cwd: string) {
  return {
    cwd,
    mode: "print" as const,
    hasUI: false,
    sessionManager,
    model: { provider: "example-provider", id: "orch-primary", contextWindow: 100_000 },
    hasPendingMessages: () => false,
    isIdle: () => true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      setHeader: () => {},
      setFooter: () => {},
      setEditorComponent: () => {},
      addAutocompleteProvider: () => {},
      getEditorText: () => "",
    },
  };
}

async function runContextPipeline(
  extensions: LoadedExtensionLike[],
  initialMessages: any[],
  ctx: any,
): Promise<any[]> {
  let messages = initialMessages.slice();
  for (const ext of extensions) {
    const handlers = ext.handlers.get("context") ?? [];
    for (const handler of handlers) {
      const outcome = await handler({ type: "context", messages }, ctx);
      if (outcome && Array.isArray(outcome.messages)) {
        messages = outcome.messages;
      }
    }
  }
  return messages;
}

async function runBeforeAgentStartAcrossExtensions(
  extensions: LoadedExtensionLike[],
  ctx: any,
  baseSystemPrompt: string,
): Promise<string> {
  let currentPrompt = baseSystemPrompt;
  for (const ext of extensions) {
    const handlers = ext.handlers.get("before_agent_start") ?? [];
    for (const handler of handlers) {
      const outcome = await handler(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: "Inspect repository",
          systemPrompt: currentPrompt,
        },
        ctx,
      );
      if (outcome && typeof outcome.systemPrompt === "string") {
        currentPrompt = outcome.systemPrompt;
      }
    }
  }
  return currentPrompt;
}

async function runEventAcrossExtensions(
  extensions: LoadedExtensionLike[],
  eventName: string,
  payload: Record<string, unknown>,
  ctx: any,
): Promise<void> {
  for (const ext of extensions) {
    for (const handler of ext.handlers.get(eventName) ?? []) {
      await handler({ type: eventName, ...payload }, ctx);
    }
  }
}

async function runToolCallGate(
  extensions: LoadedExtensionLike[],
  toolName: string,
  ctx: any,
): Promise<{ block: boolean; reason?: string }> {
  for (const ext of extensions) {
    const handlers = ext.handlers.get("tool_call") ?? [];
    for (const handler of handlers) {
      const outcome = await handler(
        { type: "tool_call", toolCallId: `tc-${toolName}`, toolName, input: {} },
        ctx,
      );
      if (outcome?.block) {
        return { block: true, reason: outcome.reason };
      }
    }
  }
  return { block: false };
}

test("M8-D1: synthetic suite contains exact 5 extensions in order and loads cleanly with core tools & commands", async () => {
  await withCleanEnv(async () => {
    const configured = readConfiguredExtensions();
    assert.deepEqual(configured, [...EXPECTED_FIVE_EXTENSIONS]);

    const { loadExtensions } = await loadSdkModules();
    const result = await loadExtensions(configured, POLICY_DIR);
    try {
      assert.deepEqual(result.errors, []);
      assert.equal(result.extensions.length, 5);

      const { commandNames, toolNames } = collectRegistrations(result);
      for (const expectedTool of [
        "memory_query",
        "handbook_update",
        "compact_prepare",
        "compact_commit",
        "delegation_control",
        "worker_bind",
        "delegate_task",
      ]) {
        assert.ok(toolNames.includes(expectedTool), `missing tool: ${expectedTool}`);
      }
      for (const expectedCmd of ["handbook", "delegation", "self-compact", "enhanced-tree"]) {
        assert.ok(commandNames.includes(expectedCmd), `missing command: ${expectedCmd}`);
      }
    } finally {
      result.runtime.invalidate("test cleanup");
    }
  });
});

test("M8-D2: five-extension context tail order is [Delegation Control Snapshot] -> [Branch Handbook] -> [Working Memory] / [Session Tree Outline]", async () => {
  await withCleanEnv(async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pi-m8-five-ext-"));
    const ledgerPath = join(tempDir, "delegation-ledger.jsonl");
    process.env.PI_DELEGATION_LEDGER_PATH = ledgerPath;

    const { loadExtensions, SessionManager } = await loadSdkModules();
    const {
      getBranchMemoryPaths,
      ensureCompanionInitialized,
      writeHandbookAndCommit,
      DEFAULT_HANDBOOK_TEMPLATE,
    } = await loadBranchMemoryHelpers();

    const configured = readConfiguredExtensions();
    const result = await loadExtensions(configured, tempDir);
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 5);

    const sm = SessionManager.create(tempDir, tempDir);
    sm.appendMessage({
      role: "system",
      content: "Base system prompt",
      timestamp: Date.now(),
    });
    // Populate >16 unfolded entries so [Working Memory] mounts automatically.
    for (let i = 1; i <= 10; i++) {
      sm.appendMessage({
        role: "user",
        content: `Turn ${i} user request`,
        timestamp: Date.now() + i * 2,
      });
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: `Turn ${i} assistant reply` }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "example-model",
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now() + i * 2 + 1,
      });
    }
    // Enable delegation mode in persisted session state so bridge emits [Delegation Control Snapshot].
    sm.appendCustomEntry("delegation-state", {
      mode: {
        enabled: true,
        deleted: false,
        epoch: 1,
        updatedAt: Date.now(),
      },
      workers: {},
      tasks: {},
    });

    const sessionFile = sm.getSessionFile();
    assert.ok(sessionFile);
    const paths = getBranchMemoryPaths(sessionFile);
    ensureCompanionInitialized(paths, DEFAULT_HANDBOOK_TEMPLATE);
    writeHandbookAndCommit(
      paths,
      [
        "# Branch Handbook",
        "",
        "## Tacit Conventions",
        "- Always keep transient tails ordered consistently.",
        "",
        "## Active Decisions & Scheduling Overrides",
        "",
        "## Exploration Trail",
        "",
        "## Open / Suspended Questions",
        "",
      ].join("\n"),
      "test: seed substantive handbook",
      sm.getLeafId(),
    );

    const activeTools: string[] = [];
    Object.assign(result.runtime, {
      setActiveTools: (toolNames: string[]) => {
        activeTools.length = 0;
        activeTools.push(...toolNames);
      },
      getActiveTools: () => activeTools.slice(),
      appendEntry: (customType: string, data?: unknown) => {
        sm.appendCustomEntry(customType, data);
      },
      setLabel: (targetId: string, label: string | undefined) => {
        sm.appendLabelChange(targetId, label);
      },
    });

    const ctx = createMockContext(sm, tempDir);
    try {
      // Boot session_start on all loaded extensions.
      for (const ext of result.extensions) {
        for (const handler of ext.handlers.get("session_start") ?? []) {
          await handler({ type: "session_start", reason: "startup" }, ctx);
        }
      }

      assert.ok(activeTools.includes("memory_query"), "delegation frontstageTools must keep memory_query active");
      assert.ok(activeTools.includes("handbook_update"), "delegation frontstageTools must keep handbook_update active");

      const baseMessages = sm.buildSessionContext().messages;

      // Phase A: Normal turn -> [Delegation Control Snapshot] -> [Branch Handbook] -> [Working Memory]
      const normalMessages = await runContextPipeline(result.extensions, baseMessages, ctx);
      const normalTexts = normalMessages.map(extractMessageText);
      const idxDelegation = normalTexts.findIndex(
        (t) => t.includes("[Delegation Control Snapshot]") || t.includes("[Subtree Topology Status]"),
      );
      const idxHandbook = normalTexts.findIndex((t) => t.includes("[Branch Handbook]"));
      const idxWorkingMem = normalTexts.findIndex((t) => t.includes("[Working Memory]"));

      assert.ok(idxDelegation >= 0, "expected [Delegation Control Snapshot] in context");
      assert.ok(idxHandbook >= 0, "expected [Branch Handbook] in context");
      assert.ok(idxWorkingMem >= 0, "expected [Working Memory] in context");
      assert.ok(
        idxDelegation < idxHandbook && idxHandbook < idxWorkingMem,
        `unexpected tail order: delegation=${idxDelegation}, handbook=${idxHandbook}, workingMemory=${idxWorkingMem}`,
      );

      // Phase B: Stage 2 self-compaction armed -> [Delegation Control Snapshot] -> [Branch Handbook] -> [Session Tree Outline]
      const compactPrepare = getToolExecute(result, "compact_prepare");
      await compactPrepare(
        "tc-prepare",
        {
          induction: "Fold early turns 1-5 while keeping conventions.",
          currentGoal: "Verify Stage 2 tail ordering.",
        },
        undefined,
        undefined,
        ctx,
      );

      const armedMessages = await runContextPipeline(result.extensions, baseMessages, ctx);
      const armedTexts = armedMessages.map(extractMessageText);
      const idxDelegationArmed = armedTexts.findIndex(
        (t) => t.includes("[Delegation Control Snapshot]") || t.includes("[Subtree Topology Status]"),
      );
      const idxHandbookArmed = armedTexts.findIndex((t) => t.includes("[Branch Handbook]"));
      const idxOutlineArmed = armedTexts.findIndex((t) => t.includes("[Session Tree Outline]"));

      assert.ok(idxDelegationArmed >= 0, "expected [Delegation Control Snapshot] while armed");
      assert.ok(idxHandbookArmed >= 0, "expected [Branch Handbook] while armed");
      assert.ok(idxOutlineArmed >= 0, "expected [Session Tree Outline] while armed");
      assert.ok(
        idxDelegationArmed < idxHandbookArmed && idxHandbookArmed < idxOutlineArmed,
        `unexpected Stage 2 tail order: delegation=${idxDelegationArmed}, handbook=${idxHandbookArmed}, outline=${idxOutlineArmed}`,
      );

      // Verify Stage 2 hard gate locks memory_query & handbook_update cleanly while allowing compact_commit.
      assert.equal((await runToolCallGate(result.extensions, "memory_query", ctx)).block, true);
      assert.equal((await runToolCallGate(result.extensions, "handbook_update", ctx)).block, true);
      assert.equal((await runToolCallGate(result.extensions, "compact_commit", ctx)).block, false);

      // Cancel Stage 2 and verify delegation mode retains memory_query / handbook_update while blocking bash.
      const compactCommit = getToolExecute(result, "compact_commit");
      await compactCommit("tc-cancel", { cancel: true }, undefined, undefined, ctx);

      assert.equal((await runToolCallGate(result.extensions, "memory_query", ctx)).block, false);
      assert.equal((await runToolCallGate(result.extensions, "handbook_update", ctx)).block, false);
      assert.equal((await runToolCallGate(result.extensions, "bash", ctx)).block, true);
    } finally {
      for (const ext of result.extensions) {
        for (const handler of ext.handlers.get("session_shutdown") ?? []) {
          await handler({ type: "session_shutdown" }, ctx);
        }
      }
      result.runtime.invalidate("test cleanup");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

test("M8-D3 / M10.7.1: capability env contract governs full / disabled / light branch-memory modes", async () => {
  const policy = buildTestPolicy({ profileDir: POLICY_DIR });
  assert.ok(policy.frontstageTools?.includes("memory_query"));
  assert.ok(policy.frontstageTools?.includes("handbook_update"));

  const { loadExtensions, SessionManager } = await loadSdkModules();
  const { getBranchMemoryPaths, isCompanionInitialized } = await loadBranchMemoryHelpers();
  const configured = readConfiguredExtensions();

  // Full-mode managed child switch: branch memory MUST activate and expose tools.
  await withCleanEnv(async () => {
    process.env.PI_BRANCH_MEMORY_ENABLED = "1";
    process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "0";
    const tempDir = mkdtempSync(join(tmpdir(), "pi-m8-full-"));
    const result = await loadExtensions(configured, tempDir);
    try {
      assert.deepEqual(result.errors, []);
      const bmExt = findExtensionBySuffix(result, SIBLING_BRANCH_MEMORY_ENTRY);
      assert.equal(bmExt.tools.has("memory_query"), true);
      assert.equal(bmExt.tools.has("handbook_update"), true);
      assert.equal(bmExt.commands.has("handbook"), true);
    } finally {
      result.runtime.invalidate("test cleanup");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // Disabled managed child switch (ENABLED=0, LIGHT_MODE=0): silent bypass with zero side effects.
  const leafPolicy = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8")) as Record<string, any>;
  for (const leafProfile of ["worker", "read-only"] as const) {
    await withCleanEnv(async () => {
      process.env.PI_BRANCH_MEMORY_ENABLED = "0";
      process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "0";
      assert.equal(leafPolicy.topology.profiles[leafProfile].branchMemoryLight, true);
      assert.ok(leafPolicy.topology.profiles[leafProfile].tools.includes("memory_query"));
      assert.equal(leafPolicy.topology.profiles[leafProfile].tools.includes("handbook_update"), false);
      const tempDir = mkdtempSync(join(tmpdir(), `pi-m8-${leafProfile}-`));
      const result = await loadExtensions(configured, tempDir);
      try {
        assert.deepEqual(result.errors, []);
        const bmExt = findExtensionBySuffix(result, SIBLING_BRANCH_MEMORY_ENTRY);
        assert.equal(bmExt.tools.size, 0, `${leafProfile} must register 0 branch-memory tools`);
        assert.equal(bmExt.commands.size, 0, `${leafProfile} must register 0 branch-memory commands`);
        assert.equal(bmExt.handlers.size, 0, `${leafProfile} must register 0 branch-memory handlers`);

        const sm = SessionManager.create(tempDir, tempDir);
        sm.appendMessage({
          role: "user",
          content: "Leaf work item",
          timestamp: Date.now(),
        });
        const sessionFile = sm.getSessionFile();
        assert.ok(sessionFile);
        const paths = getBranchMemoryPaths(sessionFile);
        assert.equal(isCompanionInitialized(paths.companionDir), false);
      } finally {
        result.runtime.invalidate("test cleanup");
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  }

  // Light-mode capability (ENABLED=0, LIGHT_MODE=1): only memory_query, no Handbook.
  await withCleanEnv(async () => {
    process.env.PI_BRANCH_MEMORY_ENABLED = "0";
    process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "1";
    const tempDir = mkdtempSync(join(tmpdir(), "pi-m8-light-"));
    const result = await loadExtensions(configured, tempDir);
    try {
      assert.deepEqual(result.errors, []);
      const bmExt = findExtensionBySuffix(result, SIBLING_BRANCH_MEMORY_ENTRY);
      assert.equal(bmExt.tools.size, 1, "light mode registers exactly one tool");
      assert.equal(bmExt.tools.has("memory_query"), true);
      assert.equal(bmExt.tools.has("handbook_update"), false);
      assert.equal(bmExt.commands.size, 0);
    } finally {
      result.runtime.invalidate("test cleanup");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

test("M8-D4: reloading all 5 extensions consecutively (/reload idempotency) produces zero errors and identical registrations", async () => {
  await withCleanEnv(async () => {
    const { loadExtensions } = await loadSdkModules();
    const configured = readConfiguredExtensions();

    const first = await loadExtensions(configured, POLICY_DIR);
    assert.deepEqual(first.errors, []);
    assert.equal(first.extensions.length, 5);
    const firstReg = collectRegistrations(first);

    first.runtime.invalidate("simulating /reload");

    const second = await loadExtensions(configured, POLICY_DIR);
    try {
      assert.deepEqual(second.errors, []);
      assert.equal(second.extensions.length, 5);
      const secondReg = collectRegistrations(second);

      assert.deepEqual([...secondReg.toolNames].sort(), [...firstReg.toolNames].sort());
      assert.deepEqual([...secondReg.commandNames].sort(), [...firstReg.commandNames].sort());
      assert.equal(
        new Set(secondReg.toolNames).size,
        secondReg.toolNames.length,
        "reloaded tool names must have no duplicates",
      );
      assert.equal(
        new Set(secondReg.commandNames).size,
        secondReg.commandNames.length,
        "reloaded command names must have no duplicates",
      );
    } finally {
      second.runtime.invalidate("test cleanup");
    }
  });
});

test("M8-D5: empty handbook lazy init + before_agent_start protocol injection + Stage 2/pending suppression under real 5-extension order", async () => {
  await withCleanEnv(async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pi-m8-five-d5-"));
    const ledgerPath = join(tempDir, "delegation-ledger.jsonl");
    process.env.PI_DELEGATION_LEDGER_PATH = ledgerPath;

    const { loadExtensions, SessionManager } = await loadSdkModules();
    const { getBranchMemoryPaths, isCompanionInitialized } = await loadBranchMemoryHelpers();
    const bmMod = await import(pathToFileURL(`${BRANCH_MEMORY_ROOT}/src/index.ts`).href);

    const configured = readConfiguredExtensions();
    // Real order: branch-memory (index 3) loads BEFORE self-compaction (index 4).
    assert.ok(
      configured.findIndex((p) => p.includes("branch-memory")) <
        configured.findIndex((p) => p.includes("self-compaction")),
    );
    const result = await loadExtensions(configured, tempDir);
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 5);

    const sm = SessionManager.create(tempDir, tempDir);
    sm.appendMessage({ role: "system", content: "Base system prompt", timestamp: Date.now() });
    // >16 unfolded entries so [Working Memory] mounts automatically.
    for (let i = 1; i <= 10; i++) {
      sm.appendMessage({
        role: "user",
        content: `Turn ${i} user request`,
        timestamp: Date.now() + i * 2,
      });
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: `Turn ${i} assistant reply` }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "example-model",
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now() + i * 2 + 1,
      });
    }
    sm.appendCustomEntry("delegation-state", {
      mode: { enabled: true, deleted: false, epoch: 1, updatedAt: Date.now() },
      workers: {},
      tasks: {},
    });

    const sessionFile = sm.getSessionFile();
    assert.ok(sessionFile);
    const paths = getBranchMemoryPaths(sessionFile);
    // Precondition: companion dir is NOT initialized (no lazy-init side effects).
    assert.equal(existsSync(paths.companionDir), false);
    assert.equal(isCompanionInitialized(paths.companionDir), false);

    const activeTools: string[] = [];
    Object.assign(result.runtime, {
      setActiveTools: (toolNames: string[]) => {
        activeTools.length = 0;
        activeTools.push(...toolNames);
      },
      getActiveTools: () => activeTools.slice(),
      appendEntry: (customType: string, data?: unknown) => {
        sm.appendCustomEntry(customType, data);
      },
      setLabel: (targetId: string, label: string | undefined) => {
        sm.appendLabelChange(targetId, label);
      },
    });

    const ctx = createMockContext(sm, tempDir);

    try {
      // Boot session_start on all 5 extensions.
      await runEventAcrossExtensions(result.extensions, "session_start", { reason: "startup" }, ctx);
      assert.ok(activeTools.includes("memory_query"));
      assert.ok(activeTools.includes("handbook_update"));

      // --- 1. before_agent_start: idempotent [Branch Handbook Protocol] injection ---
      const firstPrompt = await runBeforeAgentStartAcrossExtensions(
        result.extensions,
        ctx,
        "You are a coding assistant.",
      );
      assert.ok(firstPrompt.startsWith("You are a coding assistant."));
      assert.ok(firstPrompt.includes("[Branch Handbook Protocol]"));
      assert.match(firstPrompt, /never let its tail position hijack/i);
      assert.match(firstPrompt, /high-frequency[^\n]*terms/i);
      assert.match(firstPrompt, /tacit reasoning or collaboration habits/i);
      assert.match(firstPrompt, /never call `handbook_update\(\{ action: "read" \}\)` before updating/i);
      assert.match(firstPrompt, /Tacit Conventions/);
      assert.match(firstPrompt, /Active Decisions & Scheduling Overrides/);
      assert.match(firstPrompt, /Exploration Trail/);
      assert.match(firstPrompt, /Open \/ Suspended Questions/);
      assert.equal((firstPrompt.match(/\[Branch Handbook Protocol\]/g) ?? []).length, 1);

      // Second invocation with already-injected prompt stays byte-identical (no duplicate).
      const secondPrompt = await runBeforeAgentStartAcrossExtensions(result.extensions, ctx, firstPrompt);
      assert.equal(secondPrompt, firstPrompt);
      assert.equal((secondPrompt.match(/\[Branch Handbook Protocol\]/g) ?? []).length, 1);

      // --- 2. Empty handbook state: tail order + lazy init preserved ---
      const baseMessages = sm.buildSessionContext().messages;
      const normalMessages = await runContextPipeline(result.extensions, baseMessages, ctx);
      const normalTexts = normalMessages.map(extractMessageText);
      const idxDelegation = normalTexts.findIndex(
        (t) => t.includes("[Delegation Control Snapshot]") || t.includes("[Subtree Topology Status]"),
      );
      const idxHandbook = normalTexts.findIndex((t) => t.includes("[Branch Handbook]"));
      const idxWorkingMem = normalTexts.findIndex((t) => t.includes("[Working Memory]"));
      assert.ok(idxDelegation >= 0, "expected [Delegation Control Snapshot]");
      assert.ok(idxHandbook >= 0, "expected [Branch Handbook]");
      assert.ok(idxWorkingMem >= 0, "expected [Working Memory]");
      assert.ok(
        idxDelegation < idxHandbook && idxHandbook < idxWorkingMem,
        `unexpected empty-state tail order: delegation=${idxDelegation}, handbook=${idxHandbook}, wm=${idxWorkingMem}`,
      );
      const emptyHandbookText = normalTexts[idxHandbook]!;
      assert.equal(emptyHandbookText.includes("\n"), false, "empty handbook notice must be a single line");
      assert.match(emptyHandbookText, /Empty across all 6 sections/i);
      assert.match(emptyHandbookText, /action="read"/i);
      // Lazy init still intact after protocol injection + context projection.
      assert.equal(isCompanionInitialized(paths.companionDir), false);
      assert.equal(existsSync(paths.companionDir), false);

      // --- 3. agent_settled -> int-0001 (summaryStatus: pending) ---
      await runEventAcrossExtensions(result.extensions, "agent_settled", { aborted: false }, ctx);
      assert.equal(isCompanionInitialized(paths.companionDir), true);
      const settledIndex = bmMod.readMemoryIndex(paths);
      assert.equal(settledIndex.interactions[0]!.interactionId, "int-0001");
      assert.equal(settledIndex.interactions[0]!.summaryStatus, "pending");

      // --- 4. compact_prepare arms Stage 2; branch-memory suppresses pending via toolResult ---
      const compactPrepare = getToolExecute(result, "compact_prepare");
      const prepareParams = {
        induction: "Fold early setup turns, keep conventions.",
        currentGoal: "Verify Stage 2 + pending interaction suppression.",
      };
      const prepareRes = await compactPrepare("tc-prepare-d5", prepareParams, undefined, undefined, ctx);
      assert.equal(prepareRes.details?.armed, true);

      const prepareAssistant = {
        role: "assistant",
        content: [
          { type: "text", text: "Preparing selective compaction." },
          { type: "toolCall", id: "tc-prepare-d5", name: "compact_prepare", arguments: prepareParams },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "example-model",
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      const prepareToolResult = {
        role: "toolResult",
        toolCallId: "tc-prepare-d5",
        toolName: "compact_prepare",
        content: [{ type: "text", text: "Stage 2 armed" }],
        isError: false,
        details: prepareRes.details,
        timestamp: Date.now(),
      };
      const armedInput = [...baseMessages, prepareAssistant, prepareToolResult];
      const armedMessages = await runContextPipeline(result.extensions, armedInput, ctx);
      const armedTexts = armedMessages.map(extractMessageText);
      const idxDelArmed = armedTexts.findIndex(
        (t) => t.includes("[Delegation Control Snapshot]") || t.includes("[Subtree Topology Status]"),
      );
      const idxHbArmed = armedTexts.findIndex((t) => t.includes("[Branch Handbook]"));
      const idxOutlineArmed = armedTexts.findIndex((t) => t.includes("[Session Tree Outline]"));
      assert.ok(idxDelArmed >= 0, "expected [Delegation Control Snapshot] while armed");
      assert.ok(idxHbArmed >= 0, "expected [Branch Handbook] while armed");
      assert.ok(idxOutlineArmed >= 0, "expected [Session Tree Outline] while armed");
      assert.ok(
        idxDelArmed < idxHbArmed && idxHbArmed < idxOutlineArmed,
        `unexpected Stage 2 tail order: delegation=${idxDelArmed}, handbook=${idxHbArmed}, outline=${idxOutlineArmed}`,
      );
      const armedAllText = armedTexts.join("\n");
      assert.equal(armedAllText.includes("<interaction_summary"), false, "Stage 2 must suppress <interaction_summary>");
      assert.equal(
        armedAllText.includes("[Offline Memory Summary Request]"),
        false,
        "Stage 2 must suppress [Offline Memory Summary Request]",
      );
      // Stage 2 suppression must not consume the interaction's prompt attempts.
      assert.equal(bmMod.readMemoryIndex(paths).interactions[0]!.summaryStatus, "pending");

      // --- 5. Cancel Stage 2; prompt request resumes with int-0001 (attempt budget intact) ---
      const compactCommit = getToolExecute(result, "compact_commit");
      await compactCommit("tc-cancel-d5", { cancel: true }, undefined, undefined, ctx);
      const restoredMessages = await runContextPipeline(result.extensions, baseMessages, ctx);
      const restoredText = restoredMessages.map(extractMessageText).join("\n");
      assert.match(restoredText, /\[Offline Memory Summary Request\]/);
      assert.match(restoredText, /id="int-0001"/);
    } finally {
      await runEventAcrossExtensions(result.extensions, "session_shutdown", {}, ctx);
      result.runtime.invalidate("test cleanup");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
