/**
 * Cross-repo Phase 2 end-to-end test.
 *
 * Loads ALL 4 main extension repos together with this Delegation Mode policy
 * (`index.ts`) through the real Pi extension loader, and exercises the Phase 2
 * contracts end-to-end with isolated temp profile dirs:
 *
 *  (a) 5-extension load, `/delegation` + `/axioms` registration, frozen policy snapshot,
 *      persistent sessionsRoot / meta-memory anchored outside os.tmpdir()/pi-delegation-runtime.
 *  (b) Real bridge `extraWorkerEnv` + `onSessionChanged`: session_start -> session-scoped
 *      daemon-state, session_before_fork no-op, fork wipes inherited state cleanly.
 *  (c) Real loopback DelegationIpcServer + WorkerManager + host.emitUiNotice: /ipc/ui-notice
 *      auth (401/403/200), MetaMemoryStore.promoteToAxiom auto-POST, delegation-ui-notice
 *      delivery, bridge context stripping (enabled=true/false), branch-memory 100% immunity.
 *  (d) Cross-window `[跨会话公理同步]` dedupe: originating window uiNoticeDedupe suppresses
 *      duplicates, sibling watcher emits exactly once per revision bump.
 *  (e) 30m discard GC grace window + reverse orphan whitelist + recentlyDiscarded +
 *      offline worker_history + `force` override + `/delegation delete` root sidecar cleanup.
 *  (f) session_shutdown reload refresh vs quit release / proc dir removal / empty group cleanup.
 *
 * Read-only imports of the 4 extension repos; never mutates live agents/delegation-mode/pi.
 */
import assert from "node:assert/strict";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getMessages } from "../src/i18n/index.ts";
import {createAxiomSyncWatcher} from "../src/frontstage-axioms.ts";
import {MetaMemoryStore} from "../src/meta-memory-store.ts";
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
const STAGING_DIR = dirname(TESTS_DIR);
// Static seed fixture resolver: staging excludes the runtime daemon/ directory, so read
// core-axioms.json / DAEMON-PLAYBOOK.md read-only from the promoted policy dir when present.
const SEED_META_DIR = process.env.PI_DELEGATION_SEED_META_DIR
  || join(STAGING_DIR, "daemon", "meta-memory");

const BRIDGE_WORKTREE =
  process.env.PI_BRIDGE_ROOT ?? SIBLING_BRIDGE_ROOT;
const ENHANCED_WORKTREE =
  SIBLING_ENHANCED_TREE_ROOT;
const BRANCH_WORKTREE =
  SIBLING_BRANCH_MEMORY_ROOT;
const SELF_COMPACT_WORKTREE =
  SIBLING_SELF_COMPACTION_ROOT;

const EXTENSION_PATHS = [
  SIBLING_BRIDGE_ENTRY,
  POLICY_EXT_PATH,
  SIBLING_ENHANCED_TREE_ENTRY,
  SIBLING_BRANCH_MEMORY_ENTRY,
  SIBLING_SELF_COMPACTION_ENTRY,
] as const;

const LOADER_CANDIDATES = [
  join(SIBLING_PACKAGES_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"),
  `${BRIDGE_WORKTREE}/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js`,
  `${BRANCH_WORKTREE}/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js`,
];

const LIVE_META_CORE = join(SEED_META_DIR, "core-axioms.json");

const PROFILE_FILES = [
  "policy.config.json",
  "daemon.md",
  "proxy.md",
  "worker.md",
  "orchestrator.md",
] as const;

function normalizePath(p: string): string {
  const abs = resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

// ---------------------------------------------------------------------------
// Environment isolation
// ---------------------------------------------------------------------------

function isIsolatedEnvKey(key: string): boolean {
  if (key === "PI_DELEGATION_IGNORE_HOME_PROFILE") return false;
  return (
    key.startsWith("PI_DELEGATION_") ||
    key.startsWith("PI_BRANCH_MEMORY_") ||
    key.startsWith("PI_BRIDGE_")
  );
}

async function withIsolatedEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (!isIsolatedEnvKey(key)) continue;
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (isIsolatedEnvKey(key)) delete process.env[key];
    }
    for (const [key, value] of saved) {
      if (value !== undefined) process.env[key] = value;
    }
    process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  }
}

// ---------------------------------------------------------------------------
// Worktree modules (dynamic, read-only)
// ---------------------------------------------------------------------------

interface WorktreeModules {
  loaderMod: any;
  bridgeIndex: any;
  bridgeRuntimeProfile: any;
  bridgeSessionStorage: any;
  bridgeWorkerManager: any;
  bridgeIpcServer: any;
  bridgeState: any;
  bridgeHelpers: any;
  branchIndex: any;
  branchMemoryStore: any;
  branchSummaryExtractor: any;
}

let modulesPromise: Promise<WorktreeModules> | undefined;

function loadWorktreeModules(): Promise<WorktreeModules> {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const loaderPath = LOADER_CANDIDATES.find((candidate) => existsSync(candidate));
      if (!loaderPath) {
        throw new Error(`Unable to locate pi-coding-agent extension loader in: ${LOADER_CANDIDATES.join(", ")}`);
      }
      const [
        loaderMod,
        bridgeIndex,
        bridgeRuntimeProfile,
        bridgeSessionStorage,
        bridgeWorkerManager,
        bridgeIpcServer,
        bridgeState,
        bridgeHelpers,
        branchIndex,
        branchMemoryStore,
        branchSummaryExtractor,
      ] = await Promise.all([
        import(pathToFileURL(loaderPath).href),
        import(pathToFileURL(SIBLING_BRIDGE_ENTRY).href),
        import(pathToFileURL(`${BRIDGE_WORKTREE}/src/runtime-profile.ts`).href),
        import(pathToFileURL(`${BRIDGE_WORKTREE}/src/session-storage.ts`).href),
        import(pathToFileURL(`${BRIDGE_WORKTREE}/src/worker-manager.ts`).href),
        import(pathToFileURL(`${BRIDGE_WORKTREE}/src/ipc-server.ts`).href),
        import(pathToFileURL(`${BRIDGE_WORKTREE}/src/state.ts`).href),
        import(pathToFileURL(`${BRIDGE_WORKTREE}/tests/helpers.ts`).href),
        import(pathToFileURL(SIBLING_BRANCH_MEMORY_ENTRY).href),
        import(pathToFileURL(`${BRANCH_WORKTREE}/src/memory-store.ts`).href),
        import(pathToFileURL(`${BRANCH_WORKTREE}/src/summary-extractor.ts`).href),
      ]);
      return {
        loaderMod,
        bridgeIndex,
        bridgeRuntimeProfile,
        bridgeSessionStorage,
        bridgeWorkerManager,
        bridgeIpcServer,
        bridgeState,
        bridgeHelpers,
        branchIndex,
        branchMemoryStore,
        branchSummaryExtractor,
      };
    })();
  }
  return modulesPromise;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface LoadedExtLike {
  path: string;
  resolvedPath: string;
  commands: Map<
    string,
    {
      name: string;
      handler: (...args: any[]) => any;
      getArgumentCompletions?: (prefix: string) => any;
    }
  >;
  shortcuts: Map<string, unknown>;
  tools: Map<string, any>;
  handlers: Map<string, Array<(...args: any[]) => any>>;
}

interface LoadedResultLike {
  extensions: LoadedExtLike[];
  errors: Array<{ path: string; error: string }>;
  runtime: any;
}

interface Harness {
  root: string;
  profileDir: string;
  sessionsRoot: string;
  metaMemoryDir: string;
  rootSessionFile: string;
  result: LoadedResultLike;
  runtime: any;
  sentMessages: Array<{ message: any; options: any }>;
  notifications: Array<{ message: string; level?: string }>;
  appendedEntries: Array<{ customType: string; data: unknown }>;
  activeTools: string[];
  mods: WorktreeModules;
  bridge: LoadedExtLike;
  staging: LoadedExtLike;
  enhanced: LoadedExtLike;
  branch: LoadedExtLike;
  selfCompaction: LoadedExtLike;
  getPolicy(): any;
  getHost(): any;
  makeCtx(options?: {
    sessionId?: string;
    sessionFile?: string;
    branch?: any[];
    hasUI?: boolean;
  }): any;
  dispose(): Promise<void>;
}

const SESSION_LEASE_GLOBAL_KEY = Symbol.for("pi.agentSuite.sessionLease.v1");
function resetSessionLeaseRegistrySlot(): void {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[SESSION_LEASE_GLOBAL_KEY] as { dispose?: () => void } | undefined;
  try {
    existing?.dispose?.();
  } catch {
    // Best-effort teardown of stale lease timers/listeners.
  }
  delete g[SESSION_LEASE_GLOBAL_KEY];
}

async function createHarness(): Promise<Harness> {
  const mods = await loadWorktreeModules();
  resetSessionLeaseRegistrySlot();
  try {
    mods.bridgeIndex.resetBridgeSpiRegistry();
  } catch {
    // ignore
  }
  try {
    mods.branchIndex.resetProcessSessionBridge();
  } catch {
    // ignore
  }
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi.intersession.bridge.v1")];

  const root = mkdtempSync(join(tmpdir(), "phase2-e2e-"));
  const profileDir = join(root, "profile");
  const sessionsRoot = join(root, "sessions");
  const rootSessionDir = join(root, "root-session");
  const metaMemoryDir = join(profileDir, "daemon", "meta-memory");
  const rootSessionFile = join(rootSessionDir, "root-session.jsonl");
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(rootSessionDir, { recursive: true });
  for (const name of PROFILE_FILES) {
    cpSync(join(STAGING_DIR, name), join(profileDir, name));
  }
  // Only static seed files: never inherit production runtime artifacts
  // (observations.jsonl / cases.json / .lock) from the live daemon/meta-memory dir.
  mkdirSync(metaMemoryDir, { recursive: true });
  for (const name of ["core-axioms.json", "DAEMON-PLAYBOOK.md"]) {
    copyFileSync(join(SEED_META_DIR, name), join(metaMemoryDir, name));
  }
  writeFileSync(rootSessionFile, "", "utf8");

  process.env.PI_DELEGATION_PROFILE_DIR = profileDir;
  process.env.PI_DELEGATION_SESSIONS_DIR = sessionsRoot;
  // Keep the pre-session_start state dir inside the temp tree (never staging/daemon/state).
  process.env.PI_DELEGATION_SESSION_STATE_DIR = join(root, "initial-daemon-state");
  process.env.PI_DELEGATION_LEDGER_PATH = join(root, "delegation-ledger.jsonl");
  // Deliberately unset: PI_DELEGATION_META_MEMORY_DIR (frontstage watcher must fall back to
  // profileDir/daemon/meta-memory) and PI_DELEGATION_PERSISTENT_ROOT.

  const runtime = mods.loaderMod.createExtensionRuntime();
  const sentMessages: Array<{ message: any; options: any }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const activeTools: string[] = [];
  runtime.sendMessage = (message: any, options: any) => {
    sentMessages.push({ message, options });
  };
  runtime.sendUserMessage = () => {};
  runtime.appendEntry = (customType: string, data: unknown) => {
    appendedEntries.push({ customType, data });
  };
  runtime.getActiveTools = () => activeTools.slice();
  runtime.setActiveTools = (names: string[]) => {
    activeTools.length = 0;
    activeTools.push(...names);
  };
  runtime.getAllTools = () => [];
  runtime.getSettings = () => ({});
  runtime.getCommands = () => [];
  runtime.setSessionName = () => {};
  runtime.getSessionName = () => "";
  runtime.setLabel = () => {};
  runtime.appendUsage = () => {};
  runtime.reportError = () => {};
  runtime.refreshTools = () => {};

  const result = (await mods.loaderMod.loadExtensions(
    [...EXTENSION_PATHS],
    root,
    undefined,
    runtime,
  )) as LoadedResultLike;

  const findExt = (suffix: string): LoadedExtLike => {
    const target = normalizePath(suffix);
    const ext = result.extensions.find((item) => normalizePath(item.resolvedPath) === target);
    if (!ext) {
      throw new Error(
        `Extension not loaded from expected path ${suffix}; got: ${result.extensions
          .map((item) => item.resolvedPath)
          .join(", ")}`,
      );
    }
    return ext;
  };

  let lastCtx: any;
  const harness: Harness = {
    root,
    profileDir,
    sessionsRoot,
    metaMemoryDir,
    rootSessionFile,
    result,
    runtime,
    sentMessages,
    notifications,
    appendedEntries,
    activeTools,
    mods,
    bridge: findExt(SIBLING_BRIDGE_ENTRY),
    staging: findExt(POLICY_EXT_PATH),
    enhanced: findExt(SIBLING_ENHANCED_TREE_ENTRY),
    branch: findExt(SIBLING_BRANCH_MEMORY_ENTRY),
    selfCompaction: findExt(SIBLING_SELF_COMPACTION_ENTRY),
    getPolicy(): any {
      return mods.bridgeIndex.getBridgeSpiRegistry().getLatestPolicy();
    },
    getHost(): any {
      return mods.bridgeIndex.getBridgeSpiRegistry().getActiveHost();
    },
    makeCtx(options: {
      sessionId?: string;
      sessionFile?: string;
      branch?: any[];
      hasUI?: boolean;
    } = {}): any {
      const sessionId = options.sessionId ?? "root-session";
      const sessionFile = options.sessionFile ?? rootSessionFile;
      const branch = options.branch ?? [];
      const sessionManager = {
        getSessionId: () => sessionId,
        getSessionFile: () => sessionFile,
        getBranch: () => branch,
        getHeader: () => undefined,
        getLeafId: () => undefined,
        getEntry: () => undefined,
      };
      const ctx: any = {
        cwd: root,
        mode: "rpc",
        hasUI: options.hasUI === true,
        sessionManager,
        isIdle: () => true,
        hasPendingMessages: () => false,
        model: { provider: "example-provider", id: "orch-primary", contextWindow: 1_000_000 },
        ui: {
          notify: (message: string, level?: string) => {
            notifications.push({ message, level });
          },
          setStatus: () => {},
          setWidget: () => {},
          setHeader: () => {},
          setFooter: () => {},
          setEditorComponent: () => {},
          addAutocompleteProvider: () => {},
          getEditorText: () => "",
          confirm: async () => true,
        },
      };
      lastCtx = ctx;
      return ctx;
    },
    async dispose(): Promise<void> {
      // Flush and stop bridge/worker timers & ledger writes BEFORE deleting harness temp dirs so
      // late asynchronous writes never hit ENOENT on removed paths (unhandledRejection flake).
      try {
        const ctx = lastCtx ?? harness.makeCtx({});
        await runAllEvents(harness, "session_shutdown", { reason: "quit" }, ctx);
      } catch {
        // Best-effort shutdown cleanup.
      }
      resetSessionLeaseRegistrySlot();
      try {
        runtime.invalidate("phase2-e2e cleanup");
      } catch {
        // ignore
      }
      try {
        mods.bridgeIndex.resetBridgeSpiRegistry();
      } catch {
        // ignore
      }
      try {
        mods.branchIndex.resetProcessSessionBridge();
      } catch {
        // ignore
      }
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi.intersession.bridge.v1")];
      try {
        rmSync(mods.bridgeRuntimeProfile.procDirForPid(process.pid), {
          recursive: true,
          force: true,
        });
      } catch {
        // ignore
      }
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
  return harness;
}

async function runEvents(
  ext: LoadedExtLike,
  eventName: string,
  payload: Record<string, unknown>,
  ctx: any,
): Promise<any[]> {
  const outcomes: any[] = [];
  for (const handler of ext.handlers.get(eventName) ?? []) {
    outcomes.push(await handler({ type: eventName, ...payload }, ctx));
  }
  return outcomes;
}

async function runAllEvents(
  h: Harness,
  eventName: string,
  payload: Record<string, unknown>,
  ctx: any,
): Promise<void> {
  for (const ext of h.result.extensions) {
    await runEvents(ext, eventName, payload, ctx);
  }
}

function getToolExecute(ext: LoadedExtLike, toolName: string): (...args: any[]) => Promise<any> {
  const entry = ext.tools.get(toolName);
  assert.ok(entry, `tool ${toolName} must be registered`);
  if (entry.definition && typeof entry.definition.execute === "function") {
    return entry.definition.execute.bind(entry.definition);
  }
  if (typeof entry.execute === "function") return entry.execute.bind(entry);
  throw new Error(`tool ${toolName} has no execute()`);
}

function extractText(message: any): string {
  if (!message || typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

// ---------------------------------------------------------------------------
// (a) 5-extension load + registrations + frozen snapshot + persistent dirs
// ---------------------------------------------------------------------------
test("E2E-A: all 4 worktree extensions + staging policy load cleanly; /delegation + /axioms registered; frozen snapshot; persistent dirs outside runtime tmp", async () => {
  await withIsolatedEnv(async () => {
    const liveBefore = existsSync(LIVE_META_CORE)
      ? { mtimeMs: statSync(LIVE_META_CORE).mtimeMs, content: readFileSync(LIVE_META_CORE, "utf8") }
      : undefined;
    const h = await createHarness();
    try {
      assert.deepEqual(h.result.errors, []);
      assert.equal(h.result.extensions.length, 5);

      const loadedPaths = h.result.extensions.map((ext) => normalizePath(ext.resolvedPath)).sort();
      const expectedPaths = EXTENSION_PATHS.map((p) => normalizePath(p)).sort();
      assert.deepEqual(loadedPaths, expectedPaths, "all 5 resolvedPath entries must point to the 4 extension repos + policy package");

      const commandNames = h.result.extensions.flatMap((ext) => [...ext.commands.keys()]);
      assert.ok(commandNames.includes("delegation"), "/delegation must be registered");
      assert.ok(commandNames.includes("axioms"), "/axioms must be registered");
      assert.equal(h.bridge.commands.has("delegation"), true);
      assert.equal(h.staging.commands.has("axioms"), true);

      // proc-<pid>/policy-snapshot/ populated and frozen.
      const procDir = h.mods.bridgeRuntimeProfile.procDirForPid(process.pid);
      const snapshotDir = join(procDir, "policy-snapshot");
      assert.equal(existsSync(join(procDir, "proc-meta.json")), true);
      assert.equal(existsSync(join(snapshotDir, "policy.config.json")), true);
      assert.equal(existsSync(join(snapshotDir, "proxy.md")), true);
      assert.equal(existsSync(join(snapshotDir, "daemon.md")), true);
      const snapshotDaemon = readFileSync(join(snapshotDir, "daemon.md"), "utf8");
      writeFileSync(join(h.profileDir, "daemon.md"), "MUTATED-LIVE-PROFILE", "utf8");
      assert.equal(
        readFileSync(join(snapshotDir, "daemon.md"), "utf8"),
        snapshotDaemon,
        "policy snapshot must be frozen against later profile edits",
      );

      // Persistent dirs are anchored outside os.tmpdir()/pi-delegation-runtime.
      const runtimeRoot = normalizePath(join(tmpdir(), "pi-delegation-runtime"));
      const policy = h.getPolicy();
      assert.ok(policy, "staging policy must be registered on the bridge SPI registry");
      assert.equal(normalizePath(policy.profileDir), normalizePath(h.profileDir));
      assert.equal(normalizePath(policy.sessionsRoot), normalizePath(h.sessionsRoot));
      assert.equal(normalizePath(policy.sessionsRoot).startsWith(runtimeRoot), false);
      const env = policy.extraWorkerEnv({
        workerName: "daemon",
        profile: "daemon",
        persistentRoot: policy.profileDir,
        sessionGroupDir: join(h.sessionsRoot, "group-a"),
      });
      assert.equal(normalizePath(env.PI_DELEGATION_META_MEMORY_DIR), normalizePath(h.metaMemoryDir));
      assert.equal(normalizePath(env.PI_DELEGATION_META_MEMORY_DIR).startsWith(runtimeRoot), false);
      assert.equal(
        normalizePath(env.PI_DELEGATION_SESSION_STATE_DIR),
        normalizePath(join(h.sessionsRoot, "group-a", "daemon-state")),
      );
      assert.equal(normalizePath(h.metaMemoryDir).startsWith(normalizePath(h.profileDir)), true);
      assert.equal(existsSync(join(h.metaMemoryDir, "core-axioms.json")), true);

      if (liveBefore) {
        assert.equal(statSync(LIVE_META_CORE).mtimeMs, liveBefore.mtimeMs, "live meta-memory must not be touched");
        assert.equal(readFileSync(LIVE_META_CORE, "utf8"), liveBefore.content);
      }
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// (b) extraWorkerEnv + onSessionChanged via real bridge hooks
// ---------------------------------------------------------------------------
test("E2E-B: real bridge extraWorkerEnv + onSessionChanged — session_start sets session stateDir, session_before_fork preserves source state, fork starts clean", async () => {
  await withIsolatedEnv(async () => {
    const h = await createHarness();
    try {
      const policy = h.getPolicy();
      const { sessionGroupDir } = h.mods.bridgeRuntimeProfile;
      const groupA = sessionGroupDir(h.sessionsRoot, "root-A");
      const env = policy.extraWorkerEnv({
        workerName: "daemon",
        profile: "daemon",
        persistentRoot: policy.profileDir,
        sessionGroupDir: groupA,
      });
      assert.deepEqual(env, {
        PI_DELEGATION_META_MEMORY_DIR: join(policy.profileDir, "daemon", "meta-memory"),
        PI_DELEGATION_SESSION_STATE_DIR: join(groupA, "daemon-state"),
        PI_SELF_COMPACTION_DISABLED: "1",
      });

      const ctxA = h.makeCtx({ sessionId: "root-A", sessionFile: join(h.root, "root-A.jsonl"), branch: [] });
      await runAllEvents(h, "session_start", { reason: "startup" }, ctxA);

      const stateDirA = join(groupA, "daemon-state");
      policy.onBridgeEvent({
        type: "settled",
        backend: "pi-rpc",
        profile: "daemon",
        worker: "daemon",
        toolCallCount: 0,
        contextTokens: 1_000,
        at: Date.now(),
      });
      assert.equal(
        existsSync(join(stateDirA, "metrics.jsonl")),
        true,
        "session_start must switch daemon stateDir to <sessionGroupDir>/daemon-state",
      );
      assert.equal(
        existsSync(join(h.root, "initial-daemon-state", "metrics.jsonl")),
        false,
        "pre-session stateDir must no longer receive daemon events",
      );

      // Simulate live borrow state in the source session state dir.
      writeFileSync(
        join(stateDirA, "runtime-state.json"),
        JSON.stringify({
          activeBorrow: {
            fromModel: "inherited-from",
            toModel: "inherited-to",
            reason: "soft_reject_empty_turn",
            startedAt: Date.now() - 5_000,
            probeBackAt: Date.now() + 300_000,
          },
          lastTemporaryModel: "example-provider/inherited-model",
        }),
        "utf8",
      );
      const sourceMetricsBefore = readFileSync(join(stateDirA, "metrics.jsonl"), "utf8");

      // session_before_fork: source session still live -> no wipe, no rebuild.
      await runEvents(h.bridge, "session_before_fork", {}, ctxA);
      assert.equal(existsSync(join(stateDirA, "runtime-state.json")), true, "before_fork must not wipe source daemon-state");
      assert.equal(
        readFileSync(join(stateDirA, "metrics.jsonl"), "utf8"),
        sourceMetricsBefore,
        "before_fork must not reset source metrics",
      );
      policy.onBridgeEvent({
        type: "settled",
        backend: "pi-rpc",
        profile: "daemon",
        worker: "daemon",
        toolCallCount: 1,
        contextTokens: 1_200,
        at: Date.now(),
      });
      assert.equal(
        readFileSync(join(stateDirA, "metrics.jsonl"), "utf8").startsWith(sourceMetricsBefore),
        true,
        "daemon events after before_fork still append to the source session state",
      );

      // Defensive guard: even a host firing reason="fork" with the SAME live session id + dir
      // must never wipe the source session's live state.
      await policy.onSessionChanged({
        rootSessionId: "root-A",
        sessionGroupDir: groupA,
        reason: "fork",
        persistentRoot: h.profileDir,
        sessionsRoot: h.sessionsRoot,
      });
      assert.equal(
        existsSync(join(stateDirA, "runtime-state.json")),
        true,
        "same-session fork guard must preserve the live source state",
      );

      // Real fork: host copies the group dir (including daemon-state) and starts a new session id.
      const groupB = sessionGroupDir(h.sessionsRoot, "root-B");
      cpSync(groupA, groupB, { recursive: true });
      const stateDirB = join(groupB, "daemon-state");
      assert.equal(existsSync(join(stateDirB, "runtime-state.json")), true, "precondition: fork copy inherited daemon-state");
      const ctxB = h.makeCtx({ sessionId: "root-B", sessionFile: join(h.root, "root-B.jsonl"), branch: [] });
      await runAllEvents(h, "session_start", { reason: "fork" }, ctxB);

      assert.equal(existsSync(join(stateDirB, "runtime-state.json")), false, "fork wipes inherited borrow state");
      assert.equal(existsSync(join(stateDirB, "metrics.jsonl")), false, "fork wipes inherited metrics/counters");
      assert.equal(existsSync(join(stateDirA, "runtime-state.json")), true, "fork must not touch the source session state");

      // Fresh fork state: one settlement creates a brand-new borrow with zero inherited fields.
      // P0-2: the kernel supplies the real toolCallCount; an explicit 0 marks the empty turn.
      const decision = policy.modelStrategy.evaluateTurnSettlement({
        backend: "pi-rpc",
        profile: "daemon",
        toolCallCount: 0,
        turnOutputTokens: 0,
        attempt: 1,
        excludedModels: [],
      });
      assert.equal(decision.action, "hold_and_retry");
      const freshState = JSON.parse(readFileSync(join(stateDirB, "runtime-state.json"), "utf8"));
      assert.notEqual(
        freshState.lastTemporaryModel,
        "example-provider/inherited-model",
        "fork has zero inherited lastTemporaryModel",
      );
      assert.equal(freshState.activeBorrow?.fromModel, "", "fork has zero inherited borrow source");
      assert.notEqual(freshState.activeBorrow?.toModel, "inherited-to", "fork has zero inherited borrow target");
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// (c) Loopback IPC auth + promoteToAxiom auto-POST + ui notice + context strip
// ---------------------------------------------------------------------------
test("E2E-C: real loopback DelegationIpcServer auth (401/403/200), promoteToAxiom auto-POST -> delegation-ui-notice -> context strip + branch-memory immunity", async () => {
  await withIsolatedEnv(async () => {
    const h = await createHarness();
    try {
      const policy = h.getPolicy();
      const host = h.getHost();
      assert.equal(typeof host?.emitUiNotice, "function", "bridge host must expose emitUiNotice");

      const ctx = h.makeCtx({
        sessionId: "root-c",
        sessionFile: h.rootSessionFile,
        branch: [
          {
            id: "e-mode",
            type: "custom",
            customType: "delegation-state",
            data: { mode: { enabled: true, epoch: 1, updatedAt: Date.now() }, workers: {}, tasks: {} },
          },
        ],
      });

      // --- Context hook strips delegation-ui-notice even when mode is OFF ---
      const contextHandlers = h.bridge.handlers.get("context") ?? [];
      assert.ok(contextHandlers.length > 0, "bridge must register a context hook");
      const runContext = async (messages: any[]): Promise<any[]> => {
        let current = messages;
        for (const handler of contextHandlers) {
          const outcome = await handler({ type: "context", messages: current }, ctx);
          if (outcome && Array.isArray(outcome.messages)) current = outcome.messages;
        }
        return current;
      };
      const uiNoticeMessage = {
        role: "custom",
        customType: "delegation-ui-notice",
        content: "[跨会话公理同步] leak canary",
        display: true,
        timestamp: 1,
      };
      const keepUser = { role: "user", content: "keep me", timestamp: 2 };
      const disabledMessages = await runContext([keepUser, uiNoticeMessage]);
      assert.equal(disabledMessages.length, 1, "mode OFF must still strip delegation-ui-notice");
      assert.equal(disabledMessages[0]!.content, "keep me");

      // Boot the session so latestUiCtx is bound and mode is enabled.
      await runAllEvents(h, "session_start", { reason: "startup" }, ctx);

      const enabledMessages = await runContext([keepUser, uiNoticeMessage]);
      assert.equal(
        enabledMessages.some((m: any) => m.role === "custom" && m.customType === "delegation-ui-notice"),
        false,
        "mode ON must strip delegation-ui-notice",
      );
      assert.ok(
        enabledMessages
          .map((m: any) => extractText(m))
          .some((text) => text.includes("[Delegation Control Snapshot]") || text.includes("[Subtree Topology Status]")),
        "mode ON context must still append the control snapshot",
      );

      // --- Real WorkerManager + loopback DelegationIpcServer ---
      const { store } = h.mods.bridgeHelpers.createFakeStore();
      store.setMode({ enabled: true, epoch: 1 });
      const bindingBase = {
        cwd: h.root,
        cliPath: "cli.js",
        profileDir: h.profileDir,
        tools: ["read"],
        backend: "pi-rpc",
        status: "offline",
        children: [],
        boundAt: 1,
        lastSeen: 2,
        stateUpdatedAt: 3,
      };
      store.setWorker("daemon", { ...bindingBase, name: "daemon", profile: "daemon" });
      store.setWorker("worker", { ...bindingBase, name: "worker", profile: "worker" });
      const mock = h.mods.bridgeHelpers.createMockRpcClient();
      const manager = h.mods.bridgeHelpers.createManager(store, mock.client, {
        topology: policy.topology,
        profileDir: h.profileDir,
        sessionsRoot: h.sessionsRoot,
        onUiNotice: (notice: any) => host.emitUiNotice(notice),
      });
      manager.setMainSession("root-c", h.rootSessionFile);
      const daemonToken = manager.issueIpcToken("daemon");
      const workerToken = manager.issueIpcToken("worker");
      const server = new h.mods.bridgeIpcServer.DelegationIpcServer(
        (token: string) => manager.resolveIpcCaller(token),
        (caller: string, action: any, args: any) => manager.dispatchIpc(caller, action, args),
      );
      const url = await server.start();
      try {
        const post = (headers: Record<string, string>, body: Record<string, unknown>) =>
          fetch(`${url}/ipc/ui-notice`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          });
        const payload = { title: "Auth probe", message: "auth probe body" };
        assert.equal((await post({}, payload)).status, 401, "missing bearer token -> 401");
        assert.equal((await post({ authorization: "Bearer bogus-token" }, payload)).status, 401, "bad bearer token -> 401");
        assert.equal(
          (await post({ authorization: `Bearer ${workerToken}` }, payload)).status,
          403,
          "worker profile without allowUiNotice -> 403",
        );
        const okRes = await post(
          { authorization: `Bearer ${daemonToken}` },
          { title: "Direct", message: "direct daemon notice", dedupeKey: "e2e-direct-ok" },
        );
        assert.equal(okRes.status, 200, "daemon profile with allowUiNotice -> 200");
        const okBody = (await okRes.json()) as { ok: boolean; result?: { delivered?: boolean } };
        assert.equal(okBody.ok, true);
        assert.equal(okBody.result?.delivered, true);

        // --- MetaMemoryStore.promoteToAxiom auto-POSTs /ipc/ui-notice ---
        process.env.PI_DELEGATION_IPC_URL = url;
        process.env.PI_DELEGATION_IPC_TOKEN = daemonToken;
        const metaStore = new MetaMemoryStore({ metaMemoryDir: h.metaMemoryDir });
        const revBefore = metaStore.getAxiomsRevision();
        const playbookBefore = readFileSync(join(h.metaMemoryDir, "DAEMON-PLAYBOOK.md"), "utf8");
        const sentBefore = h.sentMessages.length;
        const notifyBefore = h.notifications.length;

        const promoted = await metaStore.promoteToAxiom({
          humanAuthorized: true,
          directSteerEvidence: "Direct-Steer：人类授权把这条经验晋升为 Tier-1 公理",
          title: "E2E promoted axiom",
          domain: "e2e",
          trigger: "e2e trigger",
          antiTrigger: "e2e anti-trigger",
          symptom: "e2e symptom",
          rootCause: "e2e root cause",
          remediation: ["step one", "step two"],
        });
        assert.ok(promoted.axiom, "promoted axiom returned");
        assert.match(promoted.axiom!.id, /^E\d+$/);
        assert.equal(promoted.axiom!.source, "human_authorized");
        assert.notEqual(promoted.revision, revBefore);
        assert.equal(promoted.notice.delivered, true, "auto-POST /ipc/ui-notice must be delivered");

        const axiomsFile = JSON.parse(
          readFileSync(join(h.metaMemoryDir, "core-axioms.json"), "utf8"),
        ) as { revision: string; axioms: Array<{ id: string; title: string; source: string }> };
        assert.equal(axiomsFile.revision, promoted.revision);
        assert.equal(
          axiomsFile.axioms.some((a) => a.id === promoted.axiom!.id && a.source === "human_authorized"),
          true,
          "core-axioms.json updated in temp metaMemoryDir",
        );
        const playbookAfter = readFileSync(join(h.metaMemoryDir, "DAEMON-PLAYBOOK.md"), "utf8");
        assert.notEqual(playbookAfter, playbookBefore);
        assert.ok(
          playbookAfter.includes(`## ${promoted.axiom!.id} — E2E promoted axiom`),
          "DAEMON-PLAYBOOK.md re-rendered with the promoted axiom",
        );

        const uiNoticeMessages = h.sentMessages
          .slice(sentBefore)
          .filter((entry) => entry.message?.customType === "delegation-ui-notice");
        assert.equal(uiNoticeMessages.length, 1, "promoteToAxiom must trigger exactly one delegation-ui-notice");
        const delivered = uiNoticeMessages[0]!;
        assert.equal(delivered.options?.triggerTurn, false, "ui notice must never trigger a turn");
        assert.equal(delivered.message.display, true);
        const syncTitle = getMessages().metaMemory.axiomSyncTitle;
        assert.ok(String(delivered.message.content).includes(`[${syncTitle}]`));
        assert.equal(delivered.message.details?.dedupeKey, `axiom-sync:${promoted.revision}`);
        assert.ok(
          h.notifications.slice(notifyBefore).some((n) => n.message.includes(`[${syncTitle}]`)),
          "host.emitUiNotice must call ctx.ui.notify",
        );

        // --- pi-branch-memory worktree ignores delegation-ui-notice 100% ---
        const bmRoot = join(h.root, "branch-memory");
        mkdirSync(bmRoot, { recursive: true });
        const bmSessionFile = join(bmRoot, "sess.jsonl");
        writeFileSync(bmSessionFile, "", "utf8");
        const bmPaths = h.mods.branchIndex.getBranchMemoryPaths(bmSessionFile);
        h.mods.branchIndex.ensureCompanionInitialized(
          bmPaths,
          h.mods.branchIndex.DEFAULT_HANDBOOK_TEMPLATE,
        );
        const noticeEntry = {
          id: "e-notice",
          type: "custom_message",
          customType: "delegation-ui-notice",
          content: "[跨会话公理同步] LEAK-CANARY",
          display: true,
        };
        const leafMap = { version: 1, leafToCommit: {}, entryAliases: {} };
        const onlyNotice = h.mods.branchMemoryStore.settleNewInteraction(
          bmPaths,
          [noticeEntry],
          leafMap,
        );
        assert.equal(onlyNotice.recorded, false, "UI notice-only entries must settle nothing");
        const userEntry = {
          id: "e-user",
          type: "message",
          message: { role: "user", content: "real request" },
        };
        const assistantEntry = {
          id: "e-assistant",
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "real answer" }] },
        };
        const settled = h.mods.branchMemoryStore.settleNewInteraction(
          bmPaths,
          [userEntry, assistantEntry, noticeEntry],
          leafMap,
        );
        assert.equal(settled.recorded, true);
        assert.equal(settled.detail?.userIntent, "real request");
        const bmIndex = h.mods.branchIndex.readMemoryIndex(bmPaths);
        assert.equal(bmIndex.interactions.length, 1);
        assert.equal(bmIndex.interactions[0]!.entryIds.includes("e-notice"), false, "UI notice entry id must be dropped");
        assert.equal(readFileSync(bmPaths.indexPath, "utf8").includes("LEAK-CANARY"), false);
        for (const name of readdirSync(bmPaths.interactionsDir)) {
          assert.equal(
            readFileSync(join(bmPaths.interactionsDir, name), "utf8").includes("LEAK-CANARY"),
            false,
            `UI notice text leaked into interactions/${name}`,
          );
        }
        const noticeWithSummary = {
          role: "custom",
          customType: "delegation-ui-notice",
          content: '<interaction_summary id="int-0001">LEAK-CANARY</interaction_summary>',
          display: true,
          timestamp: Date.now(),
        };
        assert.deepEqual(
          h.mods.branchSummaryExtractor.extractAndStripInteractionSummary(noticeWithSummary),
          { stripped: false },
          "extractAndStripInteractionSummary must ignore delegation-ui-notice 100%",
        );
      } finally {
        await server.stop();
      }
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// (d) Cross-window [跨会话公理同步] dedupe
// ---------------------------------------------------------------------------
test("E2E-D: cross-window [跨会话公理同步] dedupe — originating window suppresses duplicate revision, sibling watcher emits once", async () => {
  await withIsolatedEnv(async () => {
    const h = await createHarness();
    try {
      const ctx = h.makeCtx({ sessionId: "root-d", sessionFile: h.rootSessionFile, branch: [] });
      await runAllEvents(h, "session_start", { reason: "startup" }, ctx);

      // Sibling window watcher baseline: initialized at the current revision BEFORE the bump.
      const siblingNotices: Array<{ title: string; dedupeKey?: string; message: string }> = [];
      const siblingWatcher = createAxiomSyncWatcher({
        metaMemoryDir: h.metaMemoryDir,
        emit: (notice) => {
          siblingNotices.push(notice as any);
        },
      });

      const metaStore = new MetaMemoryStore({ metaMemoryDir: h.metaMemoryDir });
      const revBefore = metaStore.getAxiomsRevision();
      const updated = await metaStore.updateAxiom({ id: "E1", title: "E1 updated for E2E sync" });
      assert.notEqual(updated.revision, revBefore);

      // Originating window: staging before_agent_start -> watcher.check -> host.emitUiNotice.
      const sentBefore = h.sentMessages.length;
      const notifyBefore = h.notifications.length;
      await runEvents(
        h.staging,
        "before_agent_start",
        { messageType: "user", prompt: "hi", systemPrompt: "base system prompt" },
        ctx,
      );
      const firstWindowNotices = h.sentMessages
        .slice(sentBefore)
        .filter((entry) => entry.message?.customType === "delegation-ui-notice");
      assert.equal(firstWindowNotices.length, 1, "originating window emits one sync notice on revision bump");
      assert.equal(firstWindowNotices[0]!.message.details?.dedupeKey, `axiom-sync:${updated.revision}`);
      assert.equal(firstWindowNotices[0]!.options?.triggerTurn, false);
      const syncTitle = getMessages().frontstageAxioms.syncNoticeTitle;
      assert.ok(
        h.notifications.slice(notifyBefore).some((n) => n.message.includes(`[${syncTitle}]`)),
        "originating window renders the sync notice via ui.notify",
      );

      // Second check: fingerprint short-circuit, no duplicate emission.
      await runEvents(
        h.staging,
        "before_agent_start",
        { messageType: "user", prompt: "again", systemPrompt: "base system prompt" },
        ctx,
      );
      assert.equal(h.sentMessages.length, sentBefore + 1, "watcher must not re-emit for the same revision");

      // Originating window's uiNoticeDedupe suppresses a duplicate notice for the same revision.
      const host = h.getHost();
      const dup = host.emitUiNotice({
        title: `[${syncTitle}]`,
        message: "duplicate delivery for same revision",
        level: "info",
        dedupeKey: `axiom-sync:${updated.revision}`,
      });
      assert.equal(dup.delivered, false);
      assert.equal(dup.deduplicated, true);
      assert.equal(
        h.sentMessages.length,
        sentBefore + 1,
        "duplicate dedupeKey must not send another delegation-ui-notice",
      );

      // Sibling watcher: exactly 1 notice on the revision bump.
      const siblingCheck1 = siblingWatcher.check("sibling");
      assert.equal(siblingCheck1.changed, true);
      assert.equal(siblingCheck1.notified, true);
      assert.equal(siblingCheck1.revision, updated.revision);
      assert.equal(siblingNotices.length, 1);
      assert.equal(siblingNotices[0]!.title, getMessages().frontstageAxioms.syncNoticeTitle);
      assert.equal(siblingNotices[0]!.dedupeKey, `axiom-sync:${updated.revision}`);
      const siblingCheck2 = siblingWatcher.check("sibling");
      assert.equal(siblingCheck2.changed, false);
      assert.equal(siblingCheck2.notified, false);
      assert.equal(siblingNotices.length, 1, "sibling watcher must emit exactly once per revision bump");

      // `/axioms` command operates on the isolated temp profile meta-memory (profileDir fallback).
      const axiomsCmd = h.staging.commands.get("axioms");
      assert.ok(axiomsCmd, "/axioms command must be registered by staging");
      await axiomsCmd!.handler("show E1", ctx);
      assert.ok(
        h.notifications.slice(notifyBefore).some((n) => n.message.includes("E1 updated for E2E sync")),
        "/axioms show must read the temp profileDir meta-memory",
      );
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// (e) 30m discard GC grace window end-to-end
// ---------------------------------------------------------------------------
test("E2E-E: 30m discard GC grace protects .jsonl/.branch-memory/.delegation-live.json, reverse orphan whitelist, recentlyDiscarded, offline worker_history, force override, /delegation delete cleanup", async () => {
  await withIsolatedEnv(async () => {
    const h = await createHarness();
    try {
      const { sessionGroupDir, upsertDiscardLedgerEntry, readDiscardLedger, readSessionProfile } =
        h.mods.bridgeRuntimeProfile;
      const rootSessionId = "root-e";
      const groupDir = sessionGroupDir(h.sessionsRoot, rootSessionId);
      mkdirSync(groupDir, { recursive: true });

      const workerFile = join(groupDir, "w-discarded.jsonl");
      writeFileSync(
        workerFile,
        `${JSON.stringify({
          role: "assistant",
          content: [{ type: "text", text: "OFFLINE-HISTORY-LINE" }],
          timestamp: Date.now(),
        })}\n`,
        "utf8",
      );
      const bmPaths = h.mods.branchIndex.getBranchMemoryPaths(workerFile);
      mkdirSync(bmPaths.companionDir, { recursive: true });
      writeFileSync(join(bmPaths.companionDir, "HANDBOOK.md"), "# Worker Handbook\n", "utf8");
      const workerSidecar = join(groupDir, "w-discarded.delegation-live.json");
      writeFileSync(workerSidecar, "{}", "utf8");
      const orphanFile = join(groupDir, "orphan.jsonl");
      writeFileSync(orphanFile, "{}\n", "utf8");

      // Root live-telemetry sidecars next to the root session file.
      const rootStem = basename(h.rootSessionFile, ".jsonl");
      const rootSidecar = join(dirname(h.rootSessionFile), `${rootStem}.delegation-live.json`);
      const rootSidecarTmp = join(dirname(h.rootSessionFile), `${rootStem}.delegation-live.json.tmp.4242`);
      writeFileSync(rootSidecar, "{}", "utf8");
      writeFileSync(rootSidecarTmp, "{}", "utf8");

      const discardedAt = Date.now() - 60_000; // 1 minute ago: inside the 30m grace window
      const stateEntry = {
        id: "e-state",
        type: "custom",
        customType: "delegation-state",
        data: {
          mode: { enabled: true, epoch: 1, updatedAt: Date.now() },
          workers: {
            "w-discarded": {
              name: "w-discarded",
              cwd: h.root,
              cliPath: "cli.js",
              profileDir: h.profileDir,
              tools: ["read"],
              backend: "pi-rpc",
              profile: "worker",
              status: "offline",
              lifecycle: "discarded",
              offlineReason: "unbound",
              discardedAt,
              sessionFile: workerFile,
              children: [],
              boundAt: 1,
              lastSeen: 2,
              stateUpdatedAt: 3,
            },
          },
          tasks: {
            "T-1": {
              taskId: "T-1",
              worker: "w-discarded",
              spec: { taskId: "T-1", worker: "w-discarded", goal: "g", acceptance: ["a"] },
              status: "SETTLED",
              dispatchedAt: 1,
            },
          },
        },
      };
      upsertDiscardLedgerEntry(h.sessionsRoot, rootSessionId, {
        name: "w-discarded",
        profile: "worker",
        backend: "pi-rpc",
        discardedAt,
        sessionFile: workerFile,
      });

      const ctx = h.makeCtx({
        sessionId: rootSessionId,
        sessionFile: h.rootSessionFile,
        branch: [stateEntry],
      });
      await runAllEvents(h, "session_start", { reason: "startup" }, ctx);
      assert.equal(existsSync(join(groupDir, "profile.json")), true, "session_start writes the group profile");
      assert.equal(readSessionProfile(h.sessionsRoot, rootSessionId)?.activeHostPid, process.pid);

      const delegationCmd = h.bridge.commands.get("delegation");
      assert.ok(delegationCmd, "/delegation command must be registered");

      // --- Default gc: grace-protected worker skipped, files protected, orphan swept ---
      await delegationCmd!.handler("gc", ctx);
      const gcNotice = h.notifications.at(-1)!;
      assert.match(gcNotice.message, /GC:/);
      assert.equal(existsSync(workerFile), true, "grace protects the worker .jsonl");
      assert.equal(existsSync(bmPaths.companionDir), true, "grace protects the .branch-memory/ companion dir");
      assert.equal(existsSync(workerSidecar), true, "grace protects the .delegation-live.json sidecar");
      assert.equal(
        existsSync(orphanFile),
        false,
        "reverse orphan whitelist keeps grace-protected file while sweeping unreferenced orphans",
      );
      assert.ok(readDiscardLedger(h.sessionsRoot, rootSessionId).entries["w-discarded"], "ledger entry kept during grace");

      // --- task_status: recentlyDiscarded observability ---
      const taskStatusExecute = getToolExecute(h.bridge, "task_status");
      const statusResult = await taskStatusExecute("tc-status", {}, undefined, undefined, ctx);
      const recently = statusResult.details?.recentlyDiscarded as Array<{
        name: string;
        remainingGraceMin: number;
      }>;
      assert.ok(Array.isArray(recently));
      const recentEntry = recently.find((entry) => entry.name === "w-discarded");
      assert.ok(recentEntry, "task_status must include recentlyDiscarded entry");
      assert.ok(
        recentEntry!.remainingGraceMin >= 28 && recentEntry!.remainingGraceMin <= 30,
        `unexpected remainingGraceMin=${recentEntry!.remainingGraceMin}`,
      );
      assert.match(String(statusResult.content?.[0]?.text ?? ""), /recentlyDiscarded/);

      // --- worker_history: offline JSONL read ---
      const historyExecute = getToolExecute(h.bridge, "worker_history");
      const historyResult = await historyExecute(
        "tc-history",
        { worker: "w-discarded", limit: 10 },
        undefined,
        undefined,
        ctx,
      );
      assert.match(
        String(historyResult.content?.[0]?.text ?? ""),
        /OFFLINE-HISTORY-LINE/,
        "worker_history must read the offline discarded worker JSONL",
      );

      // --- force: true collects immediately ---
      await delegationCmd!.handler("gc force", ctx);
      const forceNotice = h.notifications.at(-1)!;
      assert.match(forceNotice.message, /GC: workers=1 \| tasks=1 \| files=1/, "force gc collects the fresh discarded worker immediately");
      assert.equal(forceNotice.message.includes("Grace-protected"), false, "force gc bypasses the grace window");
      assert.equal(existsSync(workerFile), false, "force gc removes the worker .jsonl");
      assert.equal(existsSync(bmPaths.companionDir), false, "force gc removes the .branch-memory/ companion dir");
      assert.equal(existsSync(workerSidecar), false, "force gc removes the .delegation-live.json sidecar");
      assert.equal(
        readDiscardLedger(h.sessionsRoot, rootSessionId).entries["w-discarded"],
        undefined,
        "force gc removes the ledger entry",
      );

      // --- /delegation delete --confirm removes group + root sidecars (+ tmp) ---
      await delegationCmd!.handler("delete --confirm", ctx);
      assert.match(h.notifications.at(-1)!.message, /Delegation state deleted/);
      assert.equal(existsSync(groupDir), false, "/delegation delete removes the session group dir");
      assert.equal(existsSync(rootSidecar), false, "/delegation delete removes root <stem>.delegation-live.json");
      assert.equal(existsSync(rootSidecarTmp), false, "/delegation delete removes root .delegation-live.json.tmp.* siblings");
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// (f) session_shutdown reload vs quit
// ---------------------------------------------------------------------------
test("E2E-F: session_shutdown reload keeps proc-<pid>/ + refreshes snapshot; non-reload releases activeHostPid, removes proc-<pid>/ and cleans empty group dir", async () => {
  await withIsolatedEnv(async () => {
    const h = await createHarness();
    try {
      const { procDirForPid, readSessionProfile, sessionGroupDir } = h.mods.bridgeRuntimeProfile;
      const procDir = procDirForPid(process.pid);
      const snapshotDir = join(procDir, "policy-snapshot");
      const ctx = h.makeCtx({ sessionId: "root-f", sessionFile: h.rootSessionFile, branch: [] });

      await runAllEvents(h, "session_start", { reason: "startup" }, ctx);
      assert.equal(existsSync(join(procDir, "proc-meta.json")), true);
      assert.equal(existsSync(join(snapshotDir, "policy.config.json")), true);
      assert.equal(readSessionProfile(h.sessionsRoot, "root-f")?.activeHostPid, process.pid);
      const groupDir = sessionGroupDir(h.sessionsRoot, "root-f");
      assert.equal(existsSync(groupDir), true);

      // reload: snapshot refreshed, proc dir + activeHostPid kept.
      writeFileSync(join(h.profileDir, "proxy.md"), "# RELOADED PROXY PROMPT\n", "utf8");
      await runEvents(h.bridge, "session_shutdown", { reason: "reload" }, ctx);
      assert.equal(existsSync(procDir), true, "reload keeps proc-<pid>/");
      assert.equal(
        readFileSync(join(snapshotDir, "proxy.md"), "utf8"),
        "# RELOADED PROXY PROMPT\n",
        "reload refreshes the frozen policy snapshot",
      );
      assert.equal(
        readSessionProfile(h.sessionsRoot, "root-f")?.activeHostPid,
        process.pid,
        "reload keeps activeHostPid",
      );

      // quit with a non-empty group: releases activeHostPid + removes proc dir, keeps the group.
      writeFileSync(join(groupDir, "keep.txt"), "keep", "utf8");
      await runEvents(h.bridge, "session_shutdown", { reason: "quit" }, ctx);
      assert.equal(existsSync(procDir), false, "quit removes proc-<pid>/");
      const afterQuit = readSessionProfile(h.sessionsRoot, "root-f");
      assert.ok(afterQuit, "non-empty group profile remains");
      assert.equal(afterQuit!.activeHostPid, undefined, "quit releases activeHostPid");
      assert.equal(existsSync(groupDir), true, "non-empty session group dir is kept");

      // restart, then quit with an empty group: empty group dir is cleaned.
      rmSync(join(groupDir, "keep.txt"), { force: true });
      await runEvents(h.bridge, "session_start", { reason: "startup" }, ctx);
      assert.equal(existsSync(join(procDir, "proc-meta.json")), true);
      assert.equal(readSessionProfile(h.sessionsRoot, "root-f")?.activeHostPid, process.pid);
      await runEvents(h.bridge, "session_shutdown", { reason: "quit" }, ctx);
      assert.equal(existsSync(procDir), false, "second quit removes proc-<pid>/");
      assert.equal(existsSync(groupDir), false, "empty session group dir is cleaned on quit");
    } finally {
      await h.dispose();
    }
  });
});
