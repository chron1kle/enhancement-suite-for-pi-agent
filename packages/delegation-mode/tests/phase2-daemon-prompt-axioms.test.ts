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
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import delegationModePolicyExtension, {BRIDGE_SPI_SYMBOL, buildDelegationModePolicy, getOrCreateBridgeSpiRegistry, type BridgeHost, type UiNotice} from "../src/index.ts";
import {MetaMemoryStore, renderPlaybookMarkdown, computeRevision} from "../src/meta-memory-store.ts";
import {DaemonPromptAssembler, STAGE2_MARKER, STAGE3_MARKER, extractCaseCitations, renderStage2Axioms, renderStage3ClueTable} from "../src/daemon-prompt.ts";
import { buildTestPolicy, createTestStrategy, normalizeTestAgyModel, testIsFreeQuotaProtectedModel, TEST_ORCHESTRATOR_CHAIN, TEST_LEAF_CHAIN, TEST_DAEMON_CHAIN, TEST_PRIMARY_MODELS, TEST_BACKUP_MODELS, TEST_LEAF_FALLBACK_MODEL, TEST_AGY_PREFERRED_MODEL, TEST_FREE_QUOTA_MODELS, TEST_EXPLICIT_LIGHT_MODEL, TEST_LEGACY_LIGHT_MODEL, TEST_MODEL_DEFAULT_THINKING_LEVELS, TEST_PROFILE_CHAINS, SIBLING_BRIDGE_ROOT, SIBLING_SELF_COMPACTION_ROOT, SIBLING_ENHANCED_TREE_ROOT, SIBLING_BRANCH_MEMORY_ROOT, SIBLING_PACKAGES_ROOT } from "./generic-fixture.ts";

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
// Static seed fixture resolver: staging excludes the runtime daemon/ directory, so read
// core-axioms.json / DAEMON-PLAYBOOK.md read-only from the promoted policy dir when present.
const SEED_META_DIR = process.env.PI_DELEGATION_SEED_META_DIR
  || (existsSync(join(POLICY_DIR, "daemon", "meta-memory", "core-axioms.json"))
    ? join(POLICY_DIR, "daemon", "meta-memory")
    : resolve(POLICY_DIR, "../../../agents/delegation-mode/pi/daemon/meta-memory"));

const ENV_KEYS = [
  "PI_DELEGATION_PROFILE",
  "PI_DELEGATION_ROLE",
  "PI_DELEGATION_META_MEMORY_DIR",
  "PI_DELEGATION_SESSION_STATE_DIR",
  "PI_DELEGATION_PERSISTENT_ROOT",
  "PI_DELEGATION_IPC_URL",
  "PI_DELEGATION_IPC_TOKEN",
] as const;

interface FakePi {
  pi: Record<string, unknown>;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  tools: Array<{ name: string; execute: (id: string, params: Record<string, unknown>) => Promise<any> }>;
  commands: Map<string, { description?: string; getArgumentCompletions?: (prefix: string) => any; handler: (args: string, ctx?: any) => any }>;
  sent: string[];
}

function createFakePi(): FakePi {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools: FakePi["tools"] = [];
  const commands = new Map<string, FakePi["commands"] extends Map<string, infer V> ? V : never>();
  const sent: string[] = [];
  const pi = {
    registerTool(definition: { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<any> }) {
      tools.push(definition);
    },
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: any) {
      commands.set(name, spec);
    },
    sendUserMessage(message: string) {
      sent.push(message);
    },
  };
  return { pi, handlers, tools, commands, sent };
}

function withEnvAndRegistry<T>(
  env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => T,
): T {
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const g = globalThis as Record<symbol, unknown>;
  const savedRegistry = g[BRIDGE_SPI_SYMBOL];
  delete g[BRIDGE_SPI_SYMBOL];
  const restore = (): void => {
    if (savedRegistry === undefined) delete g[BRIDGE_SPI_SYMBOL];
    else g[BRIDGE_SPI_SYMBOL] = savedRegistry;
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  };
  let result: T;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof (result as { then?: unknown }).then === "function") {
    return (result as unknown as Promise<unknown>).finally(restore) as unknown as T;
  }
  restore();
  return result;
}

function makeTempMetaDir(): { root: string; metaDir: string } {
  const root = mkdtempSync(join(tmpdir(), "phase2-prompt-"));
  const metaDir = join(root, "meta-memory");
  // Only static seed files: never copy production runtime artifacts
  // (observations.jsonl / cases.json / .lock) out of the live daemon/meta-memory dir.
  mkdirSync(metaDir, { recursive: true });
  for (const name of ["core-axioms.json", "DAEMON-PLAYBOOK.md"]) {
    copyFileSync(join(SEED_META_DIR, name), join(metaDir, name));
  }
  return { root, metaDir };
}

// ---------------------------------------------------------------------------
// 1. Stage 2 / Stage 3 renderers + KV-cache byte identity
// ---------------------------------------------------------------------------
test("PROMPT-STAGES: Stage 2 carries full Tier-1 axioms, Stage 3 is prescription-free clue table", () => {
  const { root, metaDir } = makeTempMetaDir();
  try {
    const store = new MetaMemoryStore({ metaMemoryDir: metaDir, now: () => 1_700_000_000_000 });
    const created = store.upsertCase({
      domain: "gateway",
      signature: "gateway:triple-backtick",
      symptom: "HTTP 500 tool block incomplete",
      antiTrigger: "非 example-provider 通道",
      rootCause: "SECRET-ROOT-CAUSE-XYZ",
      remediation: ["SECRET-REMEDIATION-ABC"],
      sessionId: "s1",
    });
    assert.equal(created.id, "C1");

    const assembler = new DaemonPromptAssembler(store);
    const text = assembler.build();
    assert.ok(text.includes(STAGE2_MARKER));
    assert.ok(text.includes(STAGE3_MARKER));
    for (const id of ["E1", "E2", "E3", "E4", "E5"]) {
      assert.ok(text.includes(`### [${id}]`), `Stage 2 must include axiom ${id}`);
    }
    assert.match(text, /Anti-Trigger:/);
    assert.match(text, /RootCause:/);
    assert.match(text, /Remediation:/);
    assert.match(text, /三反引号/);

    const stage3 = text.slice(text.indexOf(STAGE3_MARKER));
    assert.ok(stage3.includes("[C1] gateway | HTTP 500 tool block incomplete gateway:triple-backtick"));
    assert.equal(stage3.includes("SECRET-ROOT-CAUSE-XYZ"), false, "Stage 3 must hide rootCause");
    assert.equal(stage3.includes("SECRET-REMEDIATION-ABC"), false, "Stage 3 must hide remediation");
    assert.equal(text.includes("SECRET-ROOT-CAUSE-XYZ"), false);
    assert.equal(text.includes("SECRET-REMEDIATION-ABC"), false);

    // Byte-identical across repeated builds while revisions are unchanged (KV-cache friendly).
    const second = assembler.build();
    assert.equal(second, text);
    const fresh = new DaemonPromptAssembler(store).build();
    assert.equal(fresh, text, "a fresh assembler renders the same bytes for the same revisions");

    // A revision change invalidates the cache; an unrelated write does not.
    writeFileSync(join(metaDir, "unrelated.txt"), "noise", "utf8");
    assert.equal(assembler.build(), text);
    store.upsertCase({
      domain: "gateway",
      signature: "gateway:other",
      symptom: "another symptom",
      antiTrigger: "anti",
      sessionId: "s2",
    });
    const changed = assembler.build();
    assert.notEqual(changed, text);
    assert.ok(changed.includes("[C2] gateway | another symptom gateway:other"));
    assert.equal(assembler.build(), changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PROMPT-STAGES: renderers are deterministic and citation extraction normalizes [C<n>]", () => {
  const { root, metaDir } = makeTempMetaDir();
  try {
    const store = new MetaMemoryStore({ metaMemoryDir: metaDir });
    const axioms = store.listAxioms();
    assert.ok(axioms.length >= 5, "seeded E1~E5 axioms must be present");
    for (const id of ["E1", "E2", "E3", "E4", "E5"]) {
      assert.ok(axioms.some((a) => a.id === id), `seeded axiom ${id} must be present`);
    }
    assert.equal(renderStage2Axioms(axioms), renderStage2Axioms(axioms));
    assert.equal(renderStage3ClueTable([]), renderStage3ClueTable([]));
    assert.ok(renderStage3ClueTable([]).includes(getMessages().daemonPrompt.stage3Empty));
    assert.deepEqual(extractCaseCitations("参考 [C1] 与 [c2]，再看 [C1]"), ["C1", "C2"]);
    assert.deepEqual(extractCaseCitations("no citations here"), []);
    assert.deepEqual(extractCaseCitations("E1 is an axiom, not a case"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Daemon subprocess hooks (registered before the worker early-return)
// ---------------------------------------------------------------------------
test("PROMPT-DAEMON: daemon worker registers 2 tools + before_agent_start + tool_call guard", () => {
  const { root, metaDir } = makeTempMetaDir();
  try {
    const stateDir = join(root, "session", "daemon-state");
    withEnvAndRegistry(
      {
        PI_DELEGATION_PROFILE: "daemon",
        PI_DELEGATION_ROLE: "worker",
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
        PI_DELEGATION_SESSION_STATE_DIR: stateDir,
      },
      () => {
        const fake = createFakePi();
        delegationModePolicyExtension(fake.pi);

        assert.deepEqual(
          fake.tools.map((t) => t.name).sort(),
          ["daemon_l0_control", "daemon_memory_pin", "daemon_meta_memory", "daemon_triggers"],
          "daemon must register exactly the four daemon tools",
        );
        assert.ok(fake.handlers.get("before_agent_start")?.length);
        assert.ok(fake.handlers.get("tool_call")?.length);
        assert.equal(fake.commands.size, 0, "daemon worker must not register frontstage commands");

        const before = fake.handlers.get("before_agent_start")![0]!;
        const first = before({ systemPrompt: "STAGE1-CONSTITUTION" });
        assert.ok(first && typeof first.systemPrompt === "string");
        assert.ok(first.systemPrompt.startsWith("STAGE1-CONSTITUTION\n\n"));
        assert.ok(first.systemPrompt.includes(STAGE2_MARKER));
        assert.ok(first.systemPrompt.includes(STAGE3_MARKER));
        assert.ok(first.systemPrompt.includes("### [E1]"));

        // Byte-identical prompt across turns (KV-cache preservation).
        const second = before({ systemPrompt: "STAGE1-CONSTITUTION" });
        assert.equal(second.systemPrompt, first.systemPrompt);
        // Idempotent when the marker is already present in the current prompt.
        assert.equal(before({ systemPrompt: first.systemPrompt }), undefined);
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PROMPT-DAEMON: unread [C<n>] advisory_steer is soft-rejected once, unlocked after getCase", async () => {
  const { root, metaDir } = makeTempMetaDir();
  try {
    const stateDir = join(root, "session", "daemon-state");
    // Pre-seed two Tier-2 cases before the daemon process starts.
    const seedStore = new MetaMemoryStore({ metaMemoryDir: metaDir });
    const c1 = seedStore.upsertCase({
      domain: "gateway",
      signature: "gateway:triple-backtick",
      symptom: "HTTP 500 tool block incomplete",
      antiTrigger: "非 example-provider 通道",
      sessionId: "s1",
    });
    const c2 = seedStore.upsertCase({
      domain: "model-behavior",
      signature: "helium:early-eos",
      symptom: "premature EOS",
      antiTrigger: "非 light-slot 模型",
      sessionId: "s1",
    });
    assert.equal(c1.id, "C1");
    assert.equal(c2.id, "C2");

    await withEnvAndRegistry(
      {
        PI_DELEGATION_PROFILE: "daemon",
        PI_DELEGATION_ROLE: "worker",
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
        PI_DELEGATION_SESSION_STATE_DIR: stateDir,
      },
      async () => {
        const fake = createFakePi();
        delegationModePolicyExtension(fake.pi);
        const guard = fake.handlers.get("tool_call")![0]!;

        // Non-advisory tools and citation-free messages pass straight through.
        assert.equal(await guard({ toolName: "task_status", input: {} }), undefined);
        assert.equal(await guard({ toolName: "advisory_steer", input: { message: "no citation" } }), undefined);

        // Unread [C1] -> first soft-reject with actionable reason.
        const blocked = await guard({
          toolName: "advisory_steer",
          input: { message: "参考 [C1] 的症状，建议检查工具参数" },
        });
        assert.ok(blocked && blocked.block === true);
        assert.match(blocked.reason, /getCase/);
        assert.match(blocked.reason, /C1/);

        // Second attempt without getCase is allowed (soft-reject only once).
        assert.equal(
          await guard({ toolName: "advisory_steer", input: { message: "参考 [C1] 的症状" } }),
          undefined,
        );

        // Unread [C2] is independently soft-rejected once.
        const blockedC2 = await guard({
          toolName: "advisory_steer",
          input: { message: "see [C2]" },
        });
        assert.ok(blockedC2 && blockedC2.block === true);
        assert.match(blockedC2.reason, /C2/);

        // Fetch C2 through the real daemon_meta_memory tool -> unlocks citing [C2].
        const metaTool = fake.tools.find((t) => t.name === "daemon_meta_memory")!;
        const getResult = await metaTool.execute("call-1", { action: "getCase", id: "c2" });
        assert.match(getResult.content[0].text, /premature EOS/);
        assert.match(getResult.content[0].text, /非 light-slot 模型/);
        assert.ok(getResult.details.readCaseIds.includes("C2"));
        assert.equal(
          await guard({ toolName: "advisory_steer", input: { message: "see [C2] again" } }),
          undefined,
          "getCase unlocks the citation",
        );
        // C1 is still unread and still soft-rejected-once state: first block was consumed, so
        // a fresh citation of an unread case (C1) passes on retry, but a never-seen id blocks.
        const blockedC9 = await guard({ toolName: "advisory_steer", input: { message: "see [C9]" } });
        assert.ok(blockedC9 && blockedC9.block === true);

        // searchCases summaries must not leak remediation/rootCause.
        await metaTool.execute("call-2", {
          action: "upsertCase",
          domain: "gateway",
          signature: "gateway:extra",
          symptom: "extra symptom",
          antiTrigger: "anti-extra",
          rootCause: "HIDDEN-ROOT",
          remediation: ["HIDDEN-REMEDY"],
          sessionId: "s3",
        });
        const searchResult = await metaTool.execute("call-3", {
          action: "searchCases",
          query: "extra",
        });
        assert.match(searchResult.content[0].text, /extra symptom/);
        assert.equal(searchResult.content[0].text.includes("HIDDEN-ROOT"), false);
        assert.equal(searchResult.content[0].text.includes("HIDDEN-REMEDY"), false);
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Frontstage cross-window axiom sync + /axioms command
// ---------------------------------------------------------------------------
test("PROMPT-FRONTSTAGE: revision change emits one deduplicated [跨会话公理同步] UI notice", async () => {
  const { root, metaDir } = makeTempMetaDir();
  try {
    await withEnvAndRegistry(
      {
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
      },
      async () => {
        const notices: UiNotice[] = [];
        let dedupeNext = false;
        const host: BridgeHost & { emitUiNotice: (notice: UiNotice) => any } = {
          mountPolicy: () => {},
          dispose: () => {},
          emitUiNotice: (notice) => {
            notices.push(notice);
            const result = { delivered: true, ...(dedupeNext ? { deduplicated: true } : {}) };
            dedupeNext = false;
            return result;
          },
        };
        getOrCreateBridgeSpiRegistry().registerBridgeHost(host);

        const fake = createFakePi();
        delegationModePolicyExtension(fake.pi);
        assert.equal(notices.length, 0, "initial load initializes silently (no notice)");
        assert.ok(fake.commands.has("axioms"), "/axioms command must be registered");
        assert.ok(fake.handlers.get("before_agent_start")?.length);

        const before = fake.handlers.get("before_agent_start")![0]!;
        const sessionStart = fake.handlers.get("session_start")![0]!;
        assert.equal(before({ systemPrompt: "x" }), undefined, "frontstage before_agent_start returns nothing");

        // Mutate Tier-1 through a sibling store (as the daemon tool would).
        const sibling = new MetaMemoryStore({ metaMemoryDir: metaDir, now: () => 1_700_000_000_000 });
        const mutation = await sibling.updateAxiom({ id: "E1", symptom: "updated symptom for sync" });
        assert.equal(mutation.notice.reason, "ipc_env_unset", "no IPC env -> notice is non-fatal");

        before({ systemPrompt: "x" });
        const syncTitle = getMessages().frontstageAxioms.syncNoticeTitle;
        assert.equal(notices.length, 1, `one [${syncTitle}] notice on revision change`);
        assert.equal(notices[0]!.title, syncTitle);
        assert.equal(notices[0]!.level, "info");
        assert.equal(notices[0]!.dedupeKey, `axiom-sync:${mutation.revision}`);
        assert.equal((notices[0]!.details as any).revision, mutation.revision);

        // Same revision: no repeat notification.
        before({ systemPrompt: "x" });
        assert.equal(notices.length, 1);

        // session_start re-initializes silently (no notice).
        sessionStart();
        assert.equal(notices.length, 1);

        // Host dedupe result still advances the watcher baseline without re-emitting.
        dedupeNext = true;
        const secondMutation = await sibling.updateAxiom({ id: "E2", symptom: "second sync" });
        before({ systemPrompt: "x" });
        assert.equal(notices.length, 2);
        assert.equal(notices[1]!.dedupeKey, `axiom-sync:${secondMutation.revision}`);
        before({ systemPrompt: "x" });
        assert.equal(notices.length, 2);

        // onSessionChanged also runs the sync check.
        const thirdMutation = await sibling.updateAxiom({ id: "E3", symptom: "third sync" });
        const policy = getOrCreateBridgeSpiRegistry().getLatestPolicy()!;
        await policy.onSessionChanged!({
          reason: "switch",
          persistentRoot: root,
          rootSessionId: "root-1",
        });
        assert.equal(notices.length, 3);
        assert.equal(notices[2]!.dedupeKey, `axiom-sync:${thirdMutation.revision}`);
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PROMPT-AXIOMS-CMD: /axioms list|show|demote|remove with Tab completions and 0 LLM tokens", async () => {
  const { root, metaDir } = makeTempMetaDir();
  try {
    await withEnvAndRegistry(
      {
        PI_DELEGATION_META_MEMORY_DIR: metaDir,
      },
      async () => {
        const host: BridgeHost = { mountPolicy: () => {}, dispose: () => {} };
        getOrCreateBridgeSpiRegistry().registerBridgeHost(host);
        const fake = createFakePi();
        delegationModePolicyExtension(fake.pi);
        const spec = fake.commands.get("axioms")!;
        assert.ok(spec);
        const outputs: Array<{ message: string; level?: string }> = [];
        const ctx = {
          ui: {
            notify: (message: string, level?: "info" | "warning" | "error") =>
              outputs.push({ message, level }),
          },
        };

        // Tab completions: subcommands + live axiom ids.
        const rootCompletions = spec.getArgumentCompletions!("");
        assert.ok(rootCompletions);
        const rootValues = rootCompletions!.map((item: any) => item.value);
        for (const sub of ["list", "show", "demote", "remove"]) {
          assert.ok(rootValues.includes(sub), `completion must include ${sub}`);
        }
        for (const id of ["E1", "E2", "E3", "E4", "E5"]) {
          assert.ok(rootValues.includes(id), `completion must include axiom ${id}`);
        }
        const showCompletions = spec.getArgumentCompletions!("show ");
        const expectedAxiomIds = new MetaMemoryStore({ metaMemoryDir: metaDir })
          .listAxioms()
          .map((a) => a.id)
          .sort();
        assert.ok(["E1", "E2", "E3", "E4", "E5"].every((id) => expectedAxiomIds.includes(id)));
        assert.deepEqual(
          showCompletions!.map((item: any) => item.value).sort(),
          expectedAxiomIds,
        );
        const filtered = spec.getArgumentCompletions!("demote E5");
        assert.deepEqual(filtered!.map((item: any) => item.value), ["E5"]);

        // list
        await spec.handler("list", ctx);
        assert.match(outputs.at(-1)!.message, /E1/);
        assert.match(outputs.at(-1)!.message, /E5/);
        assert.match(outputs.at(-1)!.message, /revision/);
        // bare /axioms defaults to list
        await spec.handler("", ctx);
        assert.match(outputs.at(-1)!.message, /Tier-1|E1/);

        // show
        await spec.handler("show E1", ctx);
        const shown = outputs.at(-1)!.message;
        assert.match(shown, /Anti-Trigger:/);
        assert.match(shown, /三反引号/);
        assert.match(shown, /Remediation:/);

        // unknown / missing ids are reported as notices, not throws
        const fm = getMessages().frontstageAxioms;
        await spec.handler("show E99", ctx);
        assert.equal(outputs.at(-1)!.message, fm.showNotFound("E99"));
        await spec.handler("show", ctx);
        assert.equal(outputs.at(-1)!.message, fm.showUsage);

        // demote E5 -> back into Tier-2 cases.json, playbook re-rendered without E5.
        await spec.handler("demote E5", ctx);
        assert.match(outputs.at(-1)!.message, getBuildLocale() === "zh" ? /降级/ : /demoted/i);
        const store = new MetaMemoryStore({ metaMemoryDir: metaDir });
        const remaining = store.listAxioms().map((a) => a.id);
        assert.deepEqual(remaining, expectedAxiomIds.filter((id) => id !== "E5"));
        const cases = store.listCases();
        const demoted = cases.find((c) => c.signature.includes("245k"));
        assert.ok(demoted, "demoted axiom must land in Tier-2 cases.json");
        assert.match(demoted!.antiTrigger, /无隐性退化迹象的通道/);
        assert.ok(demoted!.remediation && demoted!.remediation.length > 0);
        assert.ok(demoted!.hitCount > 0);
        assert.ok(demoted!.verifiedSessions.length > 0);
        const playbook = readFileSync(join(metaDir, "DAEMON-PLAYBOOK.md"), "utf8");
        assert.equal(playbook.includes("## E5 —"), false, "playbook mirror re-rendered without E5");
        assert.equal(playbook, renderPlaybookMarkdown(store.listAxioms()));

        // remove E4 -> gone from core-axioms.json.
        await spec.handler("remove E4", ctx);
        assert.match(outputs.at(-1)!.message, getBuildLocale() === "zh" ? /删除/ : /removed/i);
        const afterRemove = store.listAxioms().map((a) => a.id);
        assert.deepEqual(afterRemove, expectedAxiomIds.filter((id) => id !== "E5" && id !== "E4"));
        assert.equal(
          readFileSync(join(metaDir, "DAEMON-PLAYBOOK.md"), "utf8").includes("## E4 —"),
          false,
        );

        // Unknown subcommand: warning notice.
        await spec.handler("bogus", ctx);
        assert.equal(outputs.at(-1)!.message, getMessages().frontstageAxioms.unknownSubcommand("bogus"));
        assert.ok(getBuildLocale() === "en" || getBuildLocale() === "zh");

        // Zero LLM tokens: the command never sends a user message / triggers a turn.
        assert.deepEqual(fake.sent, []);
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. policy.config.json: allowUiNotice on daemon + strictly 8 tools
// ---------------------------------------------------------------------------
test("PROMPT-POLICY: daemon profile enables allowUiNotice and keeps strictly 8 tools", () => {
  const raw = JSON.parse(readFileSync(join(POLICY_DIR, "policy.config.json"), "utf8"));
  const daemon = raw.topology.profiles.daemon;
  assert.equal(daemon.allowUiNotice, true);
  assert.equal(daemon.tools.length, 8);
  assert.deepEqual(daemon.tools, [
    "task_status",
    "worker_history",
    "worker_model",
    "advisory_steer",
    "daemon_l0_control",
    "daemon_meta_memory",
    "daemon_triggers",
    "daemon_memory_pin",
  ]);
  assert.equal(daemon.allowPolicyAction, true);
  const policy = buildTestPolicy({ profileDir: POLICY_DIR });
  assert.equal(policy.topology.profiles.daemon?.allowUiNotice, true);
  assert.equal(policy.topology.profiles.daemon?.tools.length, 8);
});
