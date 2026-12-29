import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REF_PI_ROOT = process.env.PI_REF_ROOT?.trim() || "";
const HOST_PACKAGES = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];
const PACKAGES = [
  "intersession-bridge",
  "delegation-mode",
  "enhanced-tree",
  "branch-memory",
  "self-compaction",
];

// Wave 3 final contract, enforced once PI_SUITE_VERIFY_FINAL=1. The M7-decoupled SPI split
// makes the communication bridge own the delegation control plane (tools + commands), while
// the delegation-mode policy package contributes the `/axioms` command and policy hooks and
// must never duplicate the bridge control-plane tools (daemon-only tools register solely
// under PI_DELEGATION_PROFILE=daemon).
const FINAL_BRIDGE_CONTROL_TOOLS = [
  "delegate_task",
  "task_status",
  "task_steer",
  "task_abort",
  "advisory_steer",
  "context_guidance",
  "worker_answer",
  "worker_history",
  "delegation_control",
  "worker_bind",
  "worker_unbind",
  "worker_model",
];
const FINAL_BRIDGE_COMMANDS = ["delegation", "freeze", "unfreeze", "stop", "hold"];
const FINAL_BRIDGE_HOOKS = ["before_agent_start", "context", "tool_call", "input"];
const RESERVED_DEFAULT_SHORTCUTS = new Set([
  "alt+q",
  "ctrl+c",
  "ctrl+d",
  "escape",
  "enter",
  "tab",
]);
const FINAL_DELEGATION_MODE_COMMANDS = ["axioms"];
const FINAL_DELEGATION_MODE_HOOKS = [
  "before_agent_start",
  "session_start",
  "session_shutdown",
  "agent_end",
  "turn_end",
];
const FINAL_DELEGATION_MODE_DAEMON_TOOLS = [
  "daemon_l0_control",
  "daemon_meta_memory",
  "daemon_triggers",
  "daemon_memory_pin",
];

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function assertValidManifest(manifest, label, expectedExtensions) {
  assert.equal(manifest.type, "module", `${label}: type must be module`);
  assert.ok(
    Array.isArray(manifest.keywords) && manifest.keywords.includes("pi-package"),
    `${label}: keywords must include pi-package`,
  );
  assert.ok(manifest.pi && typeof manifest.pi === "object", `${label}: missing pi manifest`);
  assert.deepEqual(manifest.pi.extensions, expectedExtensions, `${label}: pi.extensions mismatch`);
  const deps = manifest.dependencies ?? {};
  const peers = manifest.peerDependencies ?? {};
  for (const host of HOST_PACKAGES) {
    assert.equal(deps[host], undefined, `${label}: host package ${host} must NOT be in dependencies`);
    assert.equal(peers[host], "*", `${label}: host package ${host} must be peerDependencies "*"`);
  }
}

function verifyManifests() {
  console.log("[verify:pi-compat] manifests & peerDependencies");
  const root = readJson(join(ROOT, "package.json"));
  assertValidManifest(
    root,
    "root package.json",
    PACKAGES.map((pkg) => `./packages/${pkg}/dist/index.js`),
  );
  for (const pkg of PACKAGES) {
    const dir = join(ROOT, "packages", pkg);
    const manifest = readJson(join(dir, "package.json"));
    assertValidManifest(manifest, `packages/${pkg}/package.json`, ["./dist/index.js"]);
    assert.equal(manifest.main, "./dist/index.js", `${pkg}: main mismatch`);
    assert.equal(manifest.types, "./dist/index.d.ts", `${pkg}: types mismatch`);
    assert.ok(existsSync(join(dir, "dist", "index.js")), `${pkg}: missing dist/index.js`);
  }
}

function verifyReferenceAndInstalledContracts() {
  console.log("[verify:pi-compat] reference source & installed host contracts");
  if (!REF_PI_ROOT) {
    console.log("[verify:pi-compat] PI_REF_ROOT not set; skipping upstream reference source checks");
    return importContracts();
  }
  const refDocs = join(REF_PI_ROOT, "packages", "coding-agent", "docs", "packages.md");
  const refEditor = join(REF_PI_ROOT, "packages", "tui", "src", "components", "editor.ts");
  const refAltScreen = join(REF_PI_ROOT, "packages", "tui", "src", "tui-alt-screen.ts");
  const refSessionManager = join(
    REF_PI_ROOT,
    "packages",
    "coding-agent",
    "src",
    "core",
    "session-manager.ts",
  );
  const refExtensionTypes = join(
    REF_PI_ROOT,
    "packages",
    "coding-agent",
    "src",
    "core",
    "extensions",
    "types.ts",
  );
  const refExtensionLoader = join(
    REF_PI_ROOT,
    "packages",
    "coding-agent",
    "src",
    "core",
    "extensions",
    "loader.ts",
  );
  for (const path of [
    refDocs,
    refEditor,
    refAltScreen,
    refSessionManager,
    refExtensionTypes,
    refExtensionLoader,
  ]) {
    assert.ok(existsSync(path), `missing reference contract file: ${path}`);
  }
  assert.match(readFileSync(refDocs, "utf8"), /pi-package/);
  assert.match(readFileSync(refDocs, "utf8"), /peerDependencies/);
  assert.match(readFileSync(refEditor, "utf8"), /render\(width: number\): string\[\]/);
  assert.match(readFileSync(refAltScreen, "utf8"), /private shouldDeferViewportInput\(\): boolean/);
  const typesSource = readFileSync(refExtensionTypes, "utf8");
  assert.match(typesSource, /setModel\(/, "reference ExtensionAPI.setModel contract missing");
  assert.match(typesSource, /modelRegistry/, "reference ExtensionAPI.modelRegistry contract missing");
  const loaderSource = readFileSync(refExtensionLoader, "utf8");
  assert.match(
    loaderSource,
    /export function createExtensionRuntime\(/,
    "reference createExtensionRuntime contract missing",
  );
  assert.match(loaderSource, /setModel\(model\)/, "reference loader setModel delegation missing");

  return importContracts();
}

async function importContracts() {
  const tui = await import("@earendil-works/pi-tui");
  const codingAgent = await import("@earendil-works/pi-coding-agent");
  assert.equal(typeof tui.Editor?.prototype?.render, "function", "Editor.render missing");
  assert.equal(tui.Editor.prototype.render.length, 1, "Editor.render must accept width");
  assert.equal(
    typeof tui.TuiAltScreen?.prototype?.shouldDeferViewportInput,
    "function",
    "TuiAltScreen.prototype.shouldDeferViewportInput missing",
  );
  assert.equal(
    tui.TuiAltScreen.prototype.shouldDeferViewportInput.length,
    0,
    "shouldDeferViewportInput must be a 0-arg predicate",
  );
  assert.equal(typeof codingAgent.createExtensionRuntime, "function", "createExtensionRuntime missing");
  assert.equal(typeof codingAgent.SessionManager, "function", "SessionManager missing");
  assert.equal(typeof codingAgent.buildSessionProjection, "function", "buildSessionProjection missing");
  assert.equal(typeof codingAgent.parseSessionEntries, "function", "parseSessionEntries missing");
  assert.equal(typeof codingAgent.RpcClient, "function", "RpcClient missing");
  assert.equal(
    typeof codingAgent.RpcClient?.prototype?.setAutoRetry,
    "function",
    "RpcClient.prototype.setAutoRetry must be a function",
  );
  assert.equal(typeof tui.VStack, "function", "VStack missing");
  assert.equal(typeof tui.matchesKey, "function", "matchesKey missing");
  assert.equal(tui.matchesKey("\x1b[111;7u", "ctrl+alt+o"), true, "Kitty ctrl+alt+o mismatch");
  assert.equal(tui.matchesKey("\x1b[109;4u", "shift+alt+m"), true, "Kitty shift+alt+m mismatch");
  assert.equal(tui.matchesKey("\x1b[109;7u", "shift+alt+m"), false, "legacy ctrl+alt+m must not match shift+alt+m");
  assert.equal(tui.matchesKey("\x1b[113;4u", "alt+shift+q"), true, "Kitty alt+shift+q mismatch");
  assert.equal(tui.matchesKey("\x1b[81;4u", "alt+shift+q"), true, "Kitty alt+shift+Q mismatch");
  return { tui, codingAgent };
}

function makeTheme() {
  return {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
    italic: (text) => text,
    underline: (text) => text,
    inverse: (text) => `\x1b[7m${text}\x1b[27m`,
    strikethrough: (text) => text,
  };
}

function verifyThemeAndEditor(contracts) {
  const theme = makeTheme();
  const tuiStub = {
    terminal: { rows: 24, columns: 80 },
    requestRender: () => {},
    setCursor: () => {},
    hideCursor: () => {},
    showCursor: () => {},
  };
  const editor = new contracts.tui.Editor(tuiStub, {
    borderColor: (_color, text) => text,
    selectList: {
      selectedPrefix: (text) => text,
      selectedText: (text) => text,
      description: (text) => text,
      scrollInfo: (text) => text,
      noMatch: (text) => text,
    },
  });
  editor.focused = false;
  const blurred = editor.render(80);
  assert.ok(Array.isArray(blurred) && blurred.length > 0, "Editor.render(blurred) must return lines");
  editor.focused = true;
  const focused = editor.render(80);
  assert.ok(Array.isArray(focused) && focused.length > 0, "Editor.render(focused) must return lines");
  assert.notDeepEqual(focused, blurred, "focused and blurred Editor.render output should differ");
  const vstack = new contracts.tui.VStack([editor]);
  const vlines = vstack.render(80);
  assert.ok(Array.isArray(vlines) && vlines.length > 0, "VStack.render must return lines");
  for (const key of ["fg", "bg", "bold", "italic", "underline", "inverse", "strikethrough"]) {
    assert.equal(typeof theme[key], "function", `Theme.${key} must be a function`);
  }
  console.log("[verify:pi-compat] Theme -> Editor + VStack + Kitty matchesKey OK");
}

function verifySessionManagerProjection(contracts) {
  const sm = contracts.codingAgent.SessionManager.inMemory();
  sm.appendMessage({ role: "user", content: [{ type: "text", text: "compat probe" }], timestamp: Date.now() });
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "compat response" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "compat-model",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  assert.equal(typeof sm.getBranch, "function");
  assert.equal(typeof sm.getSessionFile, "function");
  assert.equal(typeof sm.getLeafId, "function");
  const projection = contracts.codingAgent.buildSessionProjection(sm.getEntries(), sm.getLeafId());
  assert.ok(projection && typeof projection === "object", "buildSessionProjection must return an object");
  assert.ok(
    Array.isArray(projection.entries) || Array.isArray(projection.messages),
    "projection must expose entries/messages",
  );
  console.log("[verify:pi-compat] SessionManager projection contract OK");
}

function createFaithfulStub(codingAgent) {
  const runtime = codingAgent.createExtensionRuntime();
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const shortcuts = new Map();
  const markdownTransformers = [];
  const otherRegistrations = [];
  const noop = () => {};
  const sm = makeTempSessionManagerRef();

  const theme = makeTheme();
  const ui = {
    notify: noop,
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    custom: async () => undefined,
    editor: async () => undefined,
    setStatus: noop,
    setWorkingMessage: noop,
    setWidget: noop,
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    onTerminalInput: () => noop,
    theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };

  const baseCtx = {
    ui,
    mode: "print",
    hasUI: false,
    cwd: process.cwd(),
    get sessionManager() {
      return sm.current;
    },
    modelRegistry: {},
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: noop,
    hasPendingMessages: () => false,
    shutdown: noop,
    getContextUsage: () => undefined,
    compact: noop,
    getSystemPrompt: () => "",
  };
  const toolCtx = { ...baseCtx, tools: [], executeTool: async () => ({ isError: true, result: { content: [] } }) };
  const cmdCtx = {
    ...baseCtx,
    getSystemPromptOptions: () => ({ cwd: process.cwd() }),
    waitForIdle: async () => {},
    newSession: async () => ({ cancelled: true }),
    fork: async () => ({ cancelled: true }),
    navigateTree: async () => ({ cancelled: true }),
    switchSession: async () => ({ cancelled: true }),
    reload: async () => {},
  };

  const api = {
    agent_end: undefined,
    turn_end: undefined,
    before_agent_start: undefined,
    modelRegistry: {},
    setModel: runtime.setModel,
    sendMessage: runtime.sendMessage,
    sendUserMessage: runtime.sendUserMessage,
    appendEntry: runtime.appendEntry,
    getActiveTools: runtime.getActiveTools,
    getAllTools: runtime.getAllTools,
    setActiveTools: runtime.setActiveTools,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return noop;
    },
    registerTool(tool) {
      assert.ok(tool && typeof tool.name === "string" && typeof tool.execute === "function", "invalid tool registration");
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      assert.ok(typeof name === "string" && command && typeof command.handler === "function", `invalid command ${name}`);
      commands.set(name, command);
    },
    registerMarkdownTransformer(transformer, options) {
      markdownTransformers.push({ transformer, options });
    },
    registerShortcut(key, def) {
      shortcuts.set(String(key).toLowerCase(), def);
    },
    registerTheme: noop,
    registerProvider: runtime.registerProvider,
    registerFlag: noop,
    registerMessageRenderer: noop,
    registerToolRenderer: noop,
    registerTerminalInputHandler: noop,
    getSystemPrompt: () => "",
    events: {},
  };
  return { api, runtime, handlers, tools, commands, shortcuts, markdownTransformers, otherRegistrations, baseCtx, toolCtx, cmdCtx, sm };
}

let _makeTempSessionManagerRef;
function makeTempSessionManagerRef() {
  return _makeTempSessionManagerRef();
}

async function loadExtensions(contracts, isolationDir) {
  const results = {};
  // Never inherit delegation/bridge runtime env or M10.7.1 managed-leaf capability
  // switches from the caller shell: they must not leak into the package compatibility checks.
  const savedDelegationEnv = new Map();
  const capabilityEnvKeys = [
    "PI_BRANCH_MEMORY_ENABLED",
    "PI_BRANCH_MEMORY_LIGHT_MODE",
    "PI_BRANCH_MEMORY_DISABLED",
    "PI_CONTEXT_PHASE_CONTROL",
  ];
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith("PI_DELEGATION_") ||
      key.startsWith("PI_BRIDGE_") ||
      capabilityEnvKeys.includes(key)
    ) {
      savedDelegationEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.env.PI_DELEGATION_SESSIONS_DIR = isolationDir;
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  process.env.PI_BRANCH_MEMORY_ENABLED = "1";

  try {
    _makeTempSessionManagerRef = () => {
      const sessionFile = join(isolationDir, "compat-session.jsonl");
      return {
        current: contracts.codingAgent.SessionManager.open(sessionFile, isolationDir),
      };
    };

    for (const pkg of PACKAGES) {
      const entry = join(ROOT, "packages", pkg, "dist", "index.js");
      const mod = await import(pathToFileURL(entry).href);
      const stub = createFaithfulStub(contracts.codingAgent);
      const factory =
        typeof mod.default === "function"
          ? mod.default
          : Object.values(mod).find(
              (value) => typeof value === "function" && /Extension$/.test(value.name),
            );
      if (typeof factory === "function") {
        await factory(stub.api);
      } else if (pkg === "delegation-mode" && typeof mod.MODULE_URL === "string") {
        console.log(`[verify:pi-compat] ${pkg}: skeleton module loaded (no factory yet)`);
      } else {
        throw new Error(`packages/${pkg}/dist/index.js has no callable extension factory`);
      }
      results[pkg] = { stub, mod, factory: typeof factory === "function" };
    }
  } finally {
    for (const key of Object.keys(process.env)) {
      if (
        key.startsWith("PI_DELEGATION_") ||
        key.startsWith("PI_BRIDGE_") ||
        capabilityEnvKeys.includes(key)
      ) {
        delete process.env[key];
      }
    }
    for (const [key, value] of savedDelegationEnv) {
      if (value !== undefined) process.env[key] = value;
    }
  }
  return results;
}

function verifyExtensionApiContract(stub) {
  const api = stub.api;
  assert.equal(typeof api.setModel, "function", "ExtensionAPI.setModel must be a function");
  assert.ok(api.modelRegistry && typeof api.modelRegistry === "object", "ExtensionAPI.modelRegistry missing");
  assert.ok("agent_end" in api, "ExtensionAPI agent_end contract missing");
  assert.ok("turn_end" in api, "ExtensionAPI turn_end contract missing");
  assert.ok("before_agent_start" in api, "ExtensionAPI before_agent_start contract missing");
}

async function verifyRegistrations(results) {
  console.log("[verify:pi-compat] extension factories & registrations");
  verifyExtensionApiContract(results["branch-memory"].stub);
  for (const pkg of PACKAGES) {
    const { stub, factory } = results[pkg];
    const total =
      stub.tools.size + stub.commands.size + stub.handlers.size + stub.markdownTransformers.length;
    console.log(
      `  ${pkg}: factory=${factory} tools=${stub.tools.size} commands=${stub.commands.size} events=${stub.handlers.size} transformers=${stub.markdownTransformers.length}`,
    );
    if (!factory) continue;
    // Bridge and delegation-mode register their contract surface through the shared SPI
    // registry (bridge kernel owns the control plane; policy contributes /axioms + hooks).
    const strictRegistrations = !["intersession-bridge", "delegation-mode"].includes(pkg);
    if (strictRegistrations) {
      assert.ok(total > 0, `${pkg}: extension factory registered no tools/commands/events`);
    }
    for (const [name, tool] of stub.tools) {
      assert.ok(tool.parameters, `${pkg}: tool ${name} missing parameters schema`);
    }
    for (const [name, cmd] of stub.commands) {
      assert.ok(typeof cmd.handler === "function", `${pkg}: command ${name} missing handler`);
    }
    for (const [event, list] of stub.handlers) {
      assert.ok(list.every((h) => typeof h === "function"), `${pkg}: invalid handler for ${event}`);
    }
    for (const handler of stub.handlers.get("before_agent_start") ?? []) {
      const res = await handler({ systemPrompt: "base prompt" }, stub.baseCtx);
      assert.ok(
        res === undefined || typeof res?.systemPrompt === "string",
        `${pkg}: before_agent_start returned unexpected result`,
      );
    }
  }

  // Base package contract checks that must remain true in Wave 2/3.
  const bm = results["branch-memory"].stub;
  assert.ok(bm.tools.has("memory_query") && bm.tools.has("handbook_update"), "branch-memory tools missing");
  assert.ok(bm.commands.has("handbook"), "branch-memory /handbook command missing");
  assert.ok(bm.handlers.has("context") && bm.handlers.has("agent_settled"), "branch-memory hooks missing");

  const et = results["enhanced-tree"].stub;
  assert.ok(et.commands.has("enhanced-tree"), "enhanced-tree /enhanced-tree command missing");

  const sc = results["self-compaction"].stub;
  assert.ok(sc.tools.has("compact_prepare") && sc.tools.has("compact_commit"), "self-compaction tools missing");

  const registeredShortcuts = new Map();
  for (const pkg of PACKAGES) {
    for (const key of results[pkg].stub.shortcuts.keys()) {
      assert.equal(
        RESERVED_DEFAULT_SHORTCUTS.has(key),
        false,
        `${pkg}: shortcut "${key}" collides with a reserved Pi default keybinding`,
      );
      const prevOwner = registeredShortcuts.get(key);
      assert.equal(
        prevOwner,
        undefined,
        `shortcut "${key}" conflicts between ${prevOwner} and ${pkg}`,
      );
      registeredShortcuts.set(key, pkg);
    }
  }

  const enforceFinal = process.env.PI_SUITE_VERIFY_FINAL === "1";
  const bridge = results["intersession-bridge"].stub;
  const dm = results["delegation-mode"].stub;
  if (enforceFinal) {
    // M7-decoupled SPI: the bridge kernel owns the delegation control plane.
    for (const tool of FINAL_BRIDGE_CONTROL_TOOLS) {
      assert.ok(bridge.tools.has(tool), `intersession-bridge missing final control-plane tool ${tool}`);
    }
    for (const cmd of FINAL_BRIDGE_COMMANDS) {
      assert.ok(bridge.commands.has(cmd), `intersession-bridge missing final command ${cmd}`);
    }
    for (const hook of FINAL_BRIDGE_HOOKS) {
      assert.ok(bridge.handlers.has(hook), `intersession-bridge missing final hook ${hook}`);
    }
    // The policy package contributes /axioms + hooks and never duplicates bridge tools.
    for (const cmd of FINAL_DELEGATION_MODE_COMMANDS) {
      assert.ok(dm.commands.has(cmd), `delegation-mode missing final command ${cmd}`);
    }
    for (const hook of FINAL_DELEGATION_MODE_HOOKS) {
      assert.ok(dm.handlers.has(hook), `delegation-mode missing final hook ${hook}`);
    }
    for (const tool of FINAL_BRIDGE_CONTROL_TOOLS) {
      assert.ok(
        !dm.tools.has(tool),
        `delegation-mode must not duplicate bridge control-plane tool ${tool}`,
      );
    }
    // Daemon-only tools stay gated behind PI_DELEGATION_PROFILE=daemon (frontstage load has none).
    for (const tool of FINAL_DELEGATION_MODE_DAEMON_TOOLS) {
      assert.ok(
        !dm.tools.has(tool),
        `delegation-mode must not register daemon-only tool ${tool} outside the daemon profile`,
      );
    }
    // Real SPI pairing: the loaded policy is registered into the bridge registry.
    const spi = globalThis[Symbol.for("pi.intersession.bridge.v1")];
    assert.ok(
      spi && typeof spi.getLatestPolicy === "function" && typeof spi.getActiveHost === "function",
      "bridge SPI registry missing after loading the suite",
    );
    assert.ok(spi.getActiveHost(), "bridge SPI host was not registered by intersession-bridge");
    assert.ok(spi.getLatestPolicy(), "delegation-mode policy was not registered into the bridge SPI");
    console.log("[verify:pi-compat] Wave 3 final contract enforced (PI_SUITE_VERIFY_FINAL=1) OK");
  } else {
    console.log(
      `[verify:pi-compat] Wave 3 final contract reserved for PI_SUITE_VERIFY_FINAL=1 (${FINAL_BRIDGE_CONTROL_TOOLS.length} bridge tools, ${FINAL_BRIDGE_COMMANDS.length} bridge commands, ${FINAL_DELEGATION_MODE_COMMANDS.length} policy command)`,
    );
  }
}

function assertDescriptorWritable(desc, label, origin) {
  assert.ok(desc, `${label}: focused property descriptor missing on ${origin}`);
  if (desc.get !== undefined || desc.set !== undefined) {
    if (desc.get !== undefined) {
      assert.equal(
        typeof desc.set,
        "function",
        `${label}: getter-only focused (missing setter) on ${origin} breaks TUI setFocusInternal`,
      );
    } else {
      assert.equal(
        typeof desc.get,
        "function",
        `${label}: setter-only focused (missing getter) on ${origin}`,
      );
    }
  } else {
    assert.notEqual(desc.writable, false, `${label}: non-writable focused data property on ${origin}`);
  }
}

/**
 * Enforce Pi TUI `Focusable` contract (`focused: boolean`, read/write):
 * - `"focused" in instance` must hold;
 * - nearest prototype-chain `focused` descriptor (Object.prototype excluded) must not be
 *   a getter-only accessor or a non-writable data descriptor;
 * - instance own `focused` property (e.g. class field) must also be writable;
 * - live `inst.focused = false` / `true` writes must not throw and must be reflected by the getter;
 * - original state is restored in `finally` so later assertions see pristine state.
 */
function assertWritableFocusableInstance(instance, label) {
  assert.ok(instance && (typeof instance === "object" || typeof instance === "function"), `${label}: instance required`);
  assert.ok("focused" in instance, `${label}: 'focused' in instance must be true (isFocusable)`);

  let proto = Object.getPrototypeOf(instance);
  let protoDesc;
  let protoOwner;
  while (proto && proto !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(proto, "focused");
    if (desc) {
      protoDesc = desc;
      protoOwner = proto;
      break;
    }
    proto = Object.getPrototypeOf(proto);
  }
  if (protoDesc) {
    assertDescriptorWritable(protoDesc, label, protoOwner?.name || "prototype");
  }

  const ownDesc = Object.getOwnPropertyDescriptor(instance, "focused");
  if (ownDesc) {
    assertDescriptorWritable(ownDesc, label, "instance own property");
  }

  const saved = instance.focused;
  try {
    assert.doesNotThrow(() => {
      instance.focused = false;
    }, `${label}: assigning focused = false threw`);
    assert.equal(instance.focused, false, `${label}: focused getter must return false after blur write`);
    assert.doesNotThrow(() => {
      instance.focused = true;
    }, `${label}: assigning focused = true threw`);
    assert.equal(instance.focused, true, `${label}: focused getter must return true after focus write`);
    assert.doesNotThrow(() => {
      instance.focused = false;
      instance.focused = true;
    }, `${label}: TUI setFocusInternal sequence (prev=false, next=true) must not throw`);
  } finally {
    assert.doesNotThrow(() => {
      instance.focused = saved;
    }, `${label}: restoring initial focused state must not throw`);
  }
  assert.equal(instance.focused, saved, `${label}: initial focused state restored`);
}

function verifyFocusableNegativeSelfTest() {
  class GetterOnlySynthetic {
    get focused() {
      return true;
    }
  }
  assert.throws(
    () => assertWritableFocusableInstance(new GetterOnlySynthetic(), "synthetic getter-only"),
    assert.AssertionError,
    "gate must reject getter-only focused components",
  );

  const nonWritableData = { focused: true };
  Object.defineProperty(nonWritableData, "focused", { value: true, writable: false, configurable: true });
  assert.throws(
    () => assertWritableFocusableInstance(nonWritableData, "synthetic non-writable data"),
    assert.AssertionError,
    "gate must reject non-writable focused data properties",
  );

  class BaseGetterOnly {
    get focused() {
      return true;
    }
  }
  class SubOfGetterOnly extends BaseGetterOnly {}
  assert.throws(
    () => assertWritableFocusableInstance(new SubOfGetterOnly(), "inherited getter-only"),
    assert.AssertionError,
    "gate must reject prototype-chain inherited getter-only focused",
  );
  console.log("[verify:pi-compat] Focusable gate negative self-tests (getter-only / non-writable / inherited) OK");
}

async function importDistModule(pkg, relModule) {
  const file = join(ROOT, "packages", pkg, "dist", relModule);
  assert.ok(existsSync(file), `missing dist module: ${file}`);
  return import(pathToFileURL(file).href);
}

async function verifyFocusableContracts(results) {
  console.log("[verify:pi-compat] Focusable prototype-chain descriptor & writable contract checks");
  verifyFocusableNegativeSelfTest();

  const bridgeIndex = results["intersession-bridge"].mod;
  const branchIndex = results["branch-memory"].mod;
  const errorRulesMod = await importDistModule("intersession-bridge", "error-rules-editor.js");
  const tuiPanelMod = await importDistModule("intersession-bridge", "tui-panel.js");
  const schedulePolicyMod = await importDistModule("intersession-bridge", "schedule-policy-overlay.js");
  const enhancedUiMod = await importDistModule("enhanced-tree", "enhanced-tree-ui.js");

  const theme = makeTheme();
  const tuiStub = {
    terminal: { rows: 24, columns: 80 },
    requestRender: () => {},
    setCursor: () => {},
    hideCursor: () => {},
    showCursor: () => {},
  };
  const keybindingsStub = { matches: () => false, getKeys: () => [] };
  const panelData = {
    summary: { enabled: false },
    workers: [],
    expanded: true,
    tailLines: 5,
    rootActor: "root",
    rootBusy: false,
  };

  const probes = [
    {
      label: "ModelMixerOverlay",
      create: () =>
        new bridgeIndex.ModelMixerOverlay({
          tui: tuiStub,
          theme,
          getData: () => ({ sessions: [], models: [], priorityChains: {}, cooldownByModel: {} }),
          apply: async () => ({ ok: true, message: "ok" }),
          done: () => {},
        }),
    },
    {
      label: "SchedulePolicyOverlay",
      create: () =>
        new schedulePolicyMod.SchedulePolicyOverlay({
          tui: tuiStub,
          theme,
          getData: () => ({ defaultTemplate: "", targets: [], canWrite: true }),
          onSaveDefault: () => ({ ok: true, message: "ok" }),
          onSaveWorker: () => ({ ok: true, message: "ok" }),
          onOverwriteWorkers: () => ({ ok: true, message: "ok" }),
          done: () => {},
        }),
    },
    {
      label: "ErrorRulesEditorOverlay",
      create: () =>
        new errorRulesMod.ErrorRulesEditorOverlay({
          tui: tuiStub,
          theme,
          initialText: "{}",
          onSave: () => ({ ok: true }),
          done: () => {},
        }),
    },
    {
      label: "HandbookEditorOverlay",
      create: () =>
        new branchIndex.HandbookEditorOverlay({
          tui: tuiStub,
          theme,
          initialText: "# HANDBOOK\n",
          onSave: () => {},
          done: () => {},
        }),
    },
    {
      label: "EnhancedTreeSelectorComponent",
      create: () =>
        new enhancedUiMod.EnhancedTreeSelectorComponent(
          [],
          null,
          [],
          24,
          theme,
          keybindingsStub,
          () => {},
        ),
      extra: (inst) => {
        // Also exercise label-input forwarding branch (LabelInput -> inner Input).
        inst.getTreeList?.().onLabelEdit?.("probe-entry", "label");
        assertWritableFocusableInstance(inst, "EnhancedTreeSelectorComponent(with LabelInput)");
      },
    },
    {
      label: "DelegationLiveWidget (createDelegationLiveWidget)",
      create: () =>
        tuiPanelMod.createDelegationLiveWidget(tuiStub, theme, () => panelData, () => () => {}),
    },
    {
      label: "SessionFullscreenComponent (createSessionFullscreenComponent)",
      create: () =>
        tuiPanelMod.createSessionFullscreenComponent(tuiStub, theme, () => {}, {
          initialTarget: "worker-probe",
          getRootActor: () => "root",
          getRootStatus: () => ({ busy: false }),
          getEntries: () => [],
          getTreeData: () => panelData,
          getActiveTarget: () => "worker-probe",
          setActiveTarget: () => {},
          onSwitchToRoot: () => {},
          onReturnFocus: () => {},
          onDirectSteer: async () => ({}),
          onAbort: async () => {},
          loadHistory: async () => [],
          subscribe: () => () => {},
        }),
    },
    {
      label: "DelegationCustomEditor",
      create: () =>
        new tuiPanelMod.DelegationCustomEditor(
          tuiStub,
          tuiPanelMod.editorThemeFromHostTheme(theme),
          keybindingsStub,
          { canFocusTree: () => false, focusTree: () => {} },
        ),
    },
  ];

  for (const probe of probes) {
    const inst = probe.create();
    try {
      assertWritableFocusableInstance(inst, probe.label);
      if (probe.extra) probe.extra(inst);
    } finally {
      if (typeof inst.dispose === "function") inst.dispose();
    }
  }
  console.log(`[verify:pi-compat] Focusable contract OK for ${probes.length} concrete components`);
}

async function main() {
  const isolationDir = mkdtempSync(join(tmpdir(), "pi-suite-compat-"));
  try {
    verifyManifests();
    const contracts = await verifyReferenceAndInstalledContracts();
    verifyThemeAndEditor(contracts);
    verifySessionManagerProjection(contracts);
    const results = await loadExtensions(contracts, isolationDir);
    await verifyRegistrations(results);
    await verifyFocusableContracts(results);
    console.log("[verify:pi-compat] ALL COMPATIBILITY CHECKS PASSED");
  } finally {
    rmSync(isolationDir, { recursive: true, force: true });
  }
}

await main();
