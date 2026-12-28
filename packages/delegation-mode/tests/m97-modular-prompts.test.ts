import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {LEAF_PROMPT_BLOCKS, PROMPT_BLOCK_FILES, composeLeafPrompt, isLeafPromptBackend, isLeafPromptProfile, resolveLeafSystemPrompt, type LeafPromptBackend, type LeafPromptProfile} from "../src/prompt-composer.ts";
import {buildDelegationModePolicy} from "../src/index.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

// Isolate host PI_DELEGATION_* / PI_BRIDGE_* env before any test runs.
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
const readDoc = (name: string): string => readFileSync(join(POLICY_DIR, name), "utf8");

const PROFILES: readonly LeafPromptProfile[] = ["worker", "read-only"];
const BACKENDS: readonly LeafPromptBackend[] = ["pi-rpc", "agy-cli"];
const PI_ONLY_TOOLS = [
  "compact_prepare",
  "compact_commit",
  "ask_user",
  "session_report",
  "bg_run",
  "bg_status",
  "bg_stop",
  "memory_query",
  "handbook_update",
] as const;
const OBSOLETE_M97_LITERALS = [
  "Tier B",
  "50k/12",
  "50k tok",
  "三重门控",
  "> 8000",
  ">8000",
  "跨回合保留大输出统一使用方括号指令",
  "unfoldedCount >= 16",
  "estimatedTokens >= 16_000",
  "水位摘要行按",
  "compact_prepare 的 `stubToolResults`",
  "compact_prepare 的 stubToolResults",
  "仅保护最新 `[TASK-PROMPT]`",
  "[ANCHOR] 仅作视觉标记",
  "仅作视觉标记，不构成默认保护",
  "[[retain: bash",
] as const;
const M97_HUD_TOKENS = [
  "[Working Memory] ctx=~<used>k/<window>k (<pct>%) | unfolded=<n> (tasks=<t>) | heavy_outputs=<k> (~<tok>k tok) | folds=<m>",
  ">24,000",
  "ctx >= 65%",
  ">= 500k tok",
  "warning=limited headroom for new output",
] as const;
const M97_ANCHOR_TOKENS = [
  "最新一轮活跃 `[TASK-PROMPT]`（含 `[Task #...]` 任务头）",
  "所有显式 `[ANCHOR]` 条目",
  "开放回合尾部 K=4",
  "仅对历史已结算旧任务的 `[TASK-PROMPT]` 自动松绑",
] as const;
const DELEGATION_LEAKAGE = [
  /\/delegation/i,
  /\bproxy\b/i,
  /\borchestrator\b/i,
  /\bsubworker\b/i,
  /\bharness\b/i,
  /\bpi-rpc\b/i,
  /\bagy-cli\b/i,
  /\bipc\b/i,
  /\btopology\b/i,
  /\bsubtree\b/i,
  /委派/,
  /编排/,
  /子任务/,
  /拓扑/,
  /控制面/,
  /通信桥/,
] as const;

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. Modular four-role composition & ModePolicy.resolveSystemPrompt SPI
// ---------------------------------------------------------------------------

test("M97-MOD-1: four (profile, backend) combinations compose deterministically with exact block sets", () => {
  const expectedBlocks = {
    "worker|pi-rpc": ["core", "workerWrite", "piRpcRuntime", "tailHandbook"],
    "read-only|pi-rpc": ["core", "readonlyAudit", "piRpcRuntime", "tailHandbook"],
    "worker|agy-cli": ["core", "agyCliRuntime"],
    "read-only|agy-cli": ["core", "readonlyAudit", "agyCliAudit"],
  } as const;

  for (const profile of PROFILES) {
    for (const backend of BACKENDS) {
      const key = `${profile}|${backend}` as keyof typeof expectedBlocks;
      const composed = composeLeafPrompt(profile, backend);
      assert.deepEqual([...composed.blocks], [...expectedBlocks[key]], key);
      assert.deepEqual([...LEAF_PROMPT_BLOCKS[profile][backend]], [...expectedBlocks[key]], key);
      assert.equal(composed.content, composeLeafPrompt(profile, backend).content, `${key} deterministic`);
      assert.ok(composed.content.endsWith("\n"), `${key} trailing newline`);
      const resolved = resolveLeafSystemPrompt({ profile, backend, readOnly: profile === "read-only" });
      assert.deepEqual(resolved, { content: composed.content }, `${key} SPI resolve`);
    }
  }
  assert.equal(isLeafPromptProfile("worker"), true);
  assert.equal(isLeafPromptProfile("read-only"), true);
  assert.equal(isLeafPromptProfile("daemon"), false);
  assert.equal(isLeafPromptBackend("pi-rpc"), true);
  assert.equal(isLeafPromptBackend("agy-cli"), true);
  assert.equal(isLeafPromptBackend("other"), false);
  assert.equal(resolveLeafSystemPrompt({ profile: "orchestrator", backend: "pi-rpc" }), undefined);
  assert.equal(resolveLeafSystemPrompt({ profile: "daemon", backend: "pi-rpc" }), undefined);
  assert.equal(resolveLeafSystemPrompt({ profile: "worker", backend: "unknown" }), undefined);
});

test("M97-MOD-2: snapshotDir wins over profileDir (immutable /reload snapshot & KV-Cache byte identity)", () => {
  withTempDir("m97-snapshot-", (root) => {
    const profileDir = join(root, "profile");
    const snapshotDir = join(root, "snapshot");
    mkdirSync(join(profileDir, "prompts"), { recursive: true });
    mkdirSync(join(snapshotDir, "prompts"), { recursive: true });
    for (const fileName of Object.values(PROMPT_BLOCK_FILES)) {
      copyFileSync(join(POLICY_DIR, "prompts", fileName), join(profileDir, "prompts", fileName));
      copyFileSync(join(POLICY_DIR, "prompts", fileName), join(snapshotDir, "prompts", fileName));
    }
    // Diverge live profile; frozen snapshot must remain authoritative.
    const liveCore = join(profileDir, "prompts", PROMPT_BLOCK_FILES.core);
    const originalCore = readFileSync(liveCore, "utf8");
    const mutatedCore = `${originalCore}\nLIVE_PROFILE_MUTATION\n`;
    const frozenCore = join(snapshotDir, "prompts", PROMPT_BLOCK_FILES.core);
    const originalFrozen = readFileSync(frozenCore, "utf8");
    try {
      writeFileSync(liveCore, mutatedCore);
      const fromSnapshot = composeLeafPrompt("worker", "pi-rpc", { profileDir, snapshotDir });
      assert.equal(fromSnapshot.baseDir, snapshotDir);
      assert.equal(fromSnapshot.content, composeLeafPrompt("worker", "pi-rpc", { snapshotDir }).content);
      assert.equal(fromSnapshot.content.includes("LIVE_PROFILE_MUTATION"), false);
      assert.equal(fromSnapshot.content, readFileSync(join(POLICY_DIR, "worker.md"), "utf8"));
      assert.deepEqual(
        resolveLeafSystemPrompt({ profile: "worker", backend: "pi-rpc", profileDir, snapshotDir }),
        { content: fromSnapshot.content },
      );
      // Snapshot content itself must not be mutated by resolution.
      assert.equal(readFileSync(frozenCore, "utf8"), originalFrozen);
    } finally {
      writeFileSync(liveCore, originalCore);
    }
  });
});

test("M97-MOD-3: buildDelegationModePolicy registers resolveSystemPrompt hook and keeps legacy promptFile fields", () => {
  const policy = buildTestPolicy({ profileDir: POLICY_DIR });
  assert.equal(typeof policy.resolveSystemPrompt, "function");
  const ctx = {
    profile: "read-only",
    backend: "agy-cli",
    workerName: "audit-probe",
    profileDir: POLICY_DIR,
    readOnly: true,
    tools: ["read", "grep", "find", "ls"],
  };
  const roAgyResolved = policy.resolveSystemPrompt!(ctx) as { content: string };
  assert.ok(roAgyResolved.content.startsWith(composeLeafPrompt("read-only", "agy-cli", ctx).content.trimEnd()));
  assert.ok(roAgyResolved.content.includes("## 当前运行配置卡（快照冻结）"));
  assert.equal(roAgyResolved.content.includes("免费互备池"), false);
  const orchResolved = policy.resolveSystemPrompt!({ ...ctx, profile: "orchestrator", backend: "pi-rpc" });
  assert.ok(orchResolved && typeof orchResolved === "object" && "content" in orchResolved && String(orchResolved.content).includes("上游委托方"));
  assert.equal(policy.topology.profiles.worker?.promptFile, "worker.md");
  assert.equal(policy.topology.profiles.orchestrator?.promptFile, "orchestrator.md");
  assert.equal(policy.frontstagePromptFile, "proxy.md");
  assert.equal(policy.backends?.["agy-cli"]?.firstTurnPromptFile, "worker.md");
});

test("M97-MOD-4: worker.md is byte-identical to composeLeafPrompt('worker','pi-rpc')", () => {
  assert.equal(readDoc("worker.md"), composeLeafPrompt("worker", "pi-rpc").content);
});

// ---------------------------------------------------------------------------
// 2. Four-role contracts: zero tool hallucination, zero obsolete M9.7 text
// ---------------------------------------------------------------------------

test("M97-CONTRACT-1: agy-cli leaf prompts have 100% zero Pi-only tool literals", () => {
  for (const profile of PROFILES) {
    const content = composeLeafPrompt(profile, "agy-cli").content;
    for (const tool of PI_ONLY_TOOLS) {
      assert.equal(content.includes(tool), false, `(agy-cli, ${profile}) must not mention ${tool}`);
    }
    assert.equal(content.includes("[[retain:"), false, `(agy-cli, ${profile}) no Pi retain directive`);
    assert.ok(content.includes("不挂载任何 Pi 专属工具"), `(agy-cli, ${profile}) self-contained notice`);
    assert.ok(content.includes("EXTRA"), `(agy-cli, ${profile}) EXTRA discipline`);
    assert.equal(content.includes("[Branch Handbook]"), false, `(agy-cli, ${profile}) no tail handbook`);
    assert.equal(content.includes("[Steer from Daemon]"), false, `(agy-cli, ${profile}) no daemon steer`);
    assert.equal(content.includes("`pi-rpc`"), false, `(agy-cli, ${profile}) no backend literal in shared blocks`);
    assert.equal(content.includes("`agy-cli`"), false, `(agy-cli, ${profile}) no backend literal`);
  }
});

test("M97-CONTRACT-2: read-only leaf prompts strip write/construction tool literals", () => {
  for (const backend of BACKENDS) {
    const content = composeLeafPrompt("read-only", backend).content;
    for (const tool of ["edit", "write", "bash", "ask_user", "bg_run", "bg_status", "bg_stop"]) {
      assert.equal(content.includes(`\`${tool}\``), false, `(read-only, ${backend}) must not list ${tool}`);
    }
    assert.ok(content.includes("只读审计与调研主责"), `(read-only, ${backend}) audit role`);
    assert.ok(content.includes("绝不代写施工"), `(read-only, ${backend}) no construction`);
  }
});

test("M97-CONTRACT-3: pi-rpc leaf prompts carry M9.4/M9.5/M9.7 contracts and zero obsolete text", () => {
  for (const profile of PROFILES) {
    const content = composeLeafPrompt(profile, "pi-rpc").content;
    for (const token of [
      "session_report",
      "mode=\"memo\"",
      "60s 冷却",
      "5 次/任务",
      "monitor_ack",
      "monitor_request",
      "180s",
      "2 次",
      "Global",
      "Local",
      ...M97_HUD_TOKENS,
      ...M97_ANCHOR_TOKENS,
      "stubToolResults",
      "compact_commit` 的 `stubToolResults`",
      "allowFullFold: true",
      "四类情景",
      "立新基线",
      "返工接续",
      "EXTRA",
      "[Steer from Daemon]",
    ]) {
      assert.ok(content.includes(token), `(pi-rpc, ${profile}) missing ${token}`);
    }
    assert.equal(content.includes("worker_history"), false, `(pi-rpc, ${profile}) must not claim worker_history`);
    assert.equal(content.includes("[Branch Handbook]"), false, `(pi-rpc, ${profile}) must not claim [Branch Handbook]`);
    for (const obsolete of OBSOLETE_M97_LITERALS) {
      assert.equal(content.includes(obsolete), false, `(pi-rpc, ${profile}) obsolete ${obsolete}`);
    }
    if (profile === "worker") {
      for (const token of ["ask_user", "bg_run(", "bg_status(", "bg_stop(", "`edit`", "`write`", "`bash`"]) {
        assert.ok(content.includes(token), `(worker, pi-rpc) missing tool ${token}`);
      }
    } else {
      assert.equal(content.includes("`ask_user`"), false, "(read-only, pi-rpc) no ask_user");
    }
  }
});

test("M97-CONTRACT-4: worker.md zero delegation control plane leakage & zero obsolete M9.7 text", () => {
  const worker = readDoc("worker.md");
  for (const pattern of DELEGATION_LEAKAGE) {
    assert.equal(pattern.test(worker), false, `worker.md leaked ${pattern}`);
  }
  for (const token of ["K=4", "[ANCHOR]", "[TASK-PROMPT]", "stubToolResults", "allowFullFold", "Working Memory", "Outline", ...M97_HUD_TOKENS, ...M97_ANCHOR_TOKENS]) {
    assert.ok(worker.includes(token), `worker.md missing ${token}`);
  }
  assert.ok(worker.includes("compact_commit` 的 `stubToolResults`"), "worker.md stubToolResults ownership");
  assert.equal(worker.includes("worker_history"), false, "worker.md must not claim worker_history");
  assert.equal(worker.includes("[Branch Handbook]"), false, "worker.md must not claim [Branch Handbook]");
  for (const obsolete of OBSOLETE_M97_LITERALS) {
    assert.equal(worker.includes(obsolete), false, `worker.md obsolete ${obsolete}`);
  }
});

// ---------------------------------------------------------------------------
// 3. M9.7 编制制, tail HANDBOOK, and M9.4~M9.7 doc alignment
// ---------------------------------------------------------------------------

test("M97-BOARD-1: orchestrator.md enforces Core Roster / Ephemeral Probe, HANDBOOK table and continuity disclosure", () => {
  const orchestrator = readDoc("orchestrator.md");
  for (const token of [
    "Core Roster",
    "Ephemeral Probe",
    "开局立藩",
    "《管辖疆域与团队编制表》",
    "HANDBOOK.md",
    "[Branch Handbook]",
    "delegate_task(scope)",
    "返工接续",
    "同域新单且前序已封板",
    "全新基线",
    "24",
    "discard",
    "idle",
    ...M97_HUD_TOKENS,
    ...M97_ANCHOR_TOKENS,
    "四类情景",
  ]) {
    assert.ok(orchestrator.includes(token), `orchestrator.md missing ${token}`);
  }
  for (const pattern of [/\bproxy\b/i, /\bCEO\b/i, /\bwatch\b/i]) {
    assert.equal(pattern.test(orchestrator), false, `orchestrator.md leaked ${pattern}`);
  }
  for (const obsolete of OBSOLETE_M97_LITERALS) {
    assert.equal(orchestrator.includes(obsolete), false, `orchestrator.md obsolete ${obsolete}`);
  }
});

test("M97-DOCS-1: proxy.md / README.md / daemon.md align M9.4~M9.7 and agy-cli next_turn silent switch", () => {
  for (const name of ["proxy.md", "README.md", "daemon.md"]) {
    const content = readDoc(name);
    for (const obsolete of OBSOLETE_M97_LITERALS) {
      assert.equal(content.includes(obsolete), false, `${name} obsolete ${obsolete}`);
    }
    for (const token of [...M97_HUD_TOKENS, ...M97_ANCHOR_TOKENS, "resolveSystemPrompt"]) {
      assert.ok(content.includes(token), `${name} M9.7 objective HUD / anchors / modular SPI`);
    }
  }
  const proxy = readDoc("proxy.md");
  for (const token of [
    "session_report",
    "180_000",
    "2",
    "Global",
    "Local",
    "四级自愈",
    "5m",
    "0ms",
    "restart|reset|status",
    "TUI 3.0",
    "两段式 `Ctrl+C`",
    "worker_model(action=\"set\", model=\"agy/example-cli-xhigh:xhigh\")",
    ":xhigh",
    "interrupt: false",
    "next_turn",
    "Core Roster",
    "Ephemeral Probe",
    "《管辖疆域与团队编制表》",
    "delegate_task(scope)",
  ]) {
    assert.ok(proxy.includes(token), `proxy.md missing ${token}`);
  }
  const readme = readDoc("README.md");
  for (const token of [
    "prompt-composer.ts",
    "prompts/",
    "M9.7",
    "Core Roster",
    "Ephemeral Probe",
    "next_turn",
    "两段式 `Ctrl+C`",
    "TUI 3.0",
    "180_000",
    "0ms",
  ]) {
    assert.ok(readme.includes(token), `README.md missing ${token}`);
  }
  const daemon = readDoc("daemon.md");
  for (const token of ["M9.4", "M9.5", "M9.6", "M9.7", "220k", "0ms", "2 次", "Core Roster"]) {
    assert.ok(daemon.includes(token), `daemon.md missing ${token}`);
  }
});

test("M97-CONFIG-1: policy.config.json promptComposition matches composer blocks and preserves legacy fields", () => {
  const config = JSON.parse(readDoc("policy.config.json")) as {
    frontstagePromptFile: string;
    topo?: unknown;
    topology: { maxTotalWorkers: number; profiles: Record<string, { promptFile?: string }> };
    backends: Record<string, { firstTurnPromptFile?: string }>;
    promptComposition: { dir: string; composer: string; policyHook: string; blocksByProfileAndBackend: Record<string, string[]> };
  };
  assert.equal(config.frontstagePromptFile, "proxy.md");
  assert.equal(config.topology.maxTotalWorkers, 24);
  assert.equal(config.topology.profiles.worker?.promptFile, "worker.md");
  assert.equal(config.backends["agy-cli"]?.firstTurnPromptFile, "worker.md");
  assert.equal(config.promptComposition.dir, "prompts");
  assert.equal(config.promptComposition.composer, "prompt-composer.ts");
  assert.equal(config.promptComposition.policyHook, "resolveSystemPrompt");
  for (const profile of PROFILES) {
    for (const backend of BACKENDS) {
      const key = `${profile}|${backend}`;
      const expected = LEAF_PROMPT_BLOCKS[profile][backend].map((k) => PROMPT_BLOCK_FILES[k]);
      assert.deepEqual(config.promptComposition.blocksByProfileAndBackend[key], expected, key);
      for (const fileName of expected) {
        assert.ok(existsSync(join(POLICY_DIR, "prompts", fileName)), `${key} block ${fileName} exists`);
      }
    }
  }
});
