/**
 * Phase 2 P2 hardening regressions (independent final-review findings):
 *  1. `writePlaybook` must be refused (method throws + tool refuses with Tier-1 guidance) so
 *     DAEMON-PLAYBOOK.md stays a locked, 12k-capped auto-rendered mirror of core-axioms.json.
 *  2. `daemon_meta_memory` `promoteToAxiom` binds `sessionId` to `PI_DELEGATION_ROOT_SESSION_ID`
 *     when set, so a model cannot rotate `params.sessionId` to bypass the 15m per-session cooldown.
 *  3. `demoteAxiom` validates/writes Tier-1 (core-axioms.json + mirror) BEFORE cases.json, so a
 *     failed axiom write never leaves a phantom demoted case; sync notice title is single-bracket.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getMessages } from "../src/i18n/index.ts";
import {DaemonL0Control, DaemonMetaMemory, DaemonPlaybookReadOnlyError, PLAYBOOK_READ_ONLY_GUIDANCE, daemonToolDefinitions} from "../src/daemon-tools.ts";
import {MetaMemoryStore, computeRevision, renderPlaybookMarkdown, type CoreAxiom, type UiNotice} from "../src/meta-memory-store.ts";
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

const T = 1_700_900_000_000;

interface ToolDef {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    details: Record<string, any>;
  }>;
}

function makeHarness(root: string, notices?: UiNotice[]): {
  meta: DaemonMetaMemory;
  tool: ToolDef;
  metaDir: string;
} {
  const metaDir = join(root, "meta-memory");
  const stateDir = join(root, "state");
  const meta = new DaemonMetaMemory({
    rootDir: root,
    stateDir,
    metaMemoryDir: metaDir,
    now: () => T,
    ...(notices
      ? {
          onUiNotice: (notice: UiNotice) => {
            notices.push(notice);
            return { delivered: true };
          },
        }
      : {}),
  });
  const definitions = daemonToolDefinitions({
    daemon_l0_control: new DaemonL0Control({ rootDir: root, stateDir, now: () => T }),
    daemon_meta_memory: meta,
  }) as ToolDef[];
  const tool = definitions.find((definition) => definition.name === "daemon_meta_memory");
  assert.ok(tool, "daemon_meta_memory definition must exist");
  return { meta, tool: tool!, metaDir };
}

// ---------------------------------------------------------------------------
// 1. writePlaybook is a read-only mirror (method + tool refusal)
// ---------------------------------------------------------------------------
test("P2-HARDENING-1: writePlaybook is refused without altering DAEMON-PLAYBOOK.md", async () => {
  const root = mkdtempSync(join(tmpdir(), "p2-hardening-playbook-"));
  try {
    const { meta, tool, metaDir } = makeHarness(root);
    await meta.promoteToAxiom({
      id: "E1",
      title: "seed axiom",
      trigger: "seed trigger",
      antiTrigger: "seed anti-trigger",
      symptom: "seed symptom",
      humanAuthorized: true,
      directSteerEvidence: "direct steer seed",
    });
    const playbookBefore = meta.readPlaybook();
    assert.ok(playbookBefore.includes("## E1 — seed axiom"), "mirror must be auto-rendered");
    const axiomsFile = join(metaDir, "core-axioms.json");
    const coreBefore = readFileSync(axiomsFile, "utf8");

    // Direct method call throws a dedicated read-only error.
    assert.throws(
      () => meta.writePlaybook("# HACKED DIRECT\n"),
      (error: unknown) =>
        error instanceof DaemonPlaybookReadOnlyError &&
        error.message === PLAYBOOK_READ_ONLY_GUIDANCE,
    );
    assert.equal(meta.readPlaybook(), playbookBefore, "direct writePlaybook must not alter the mirror");
    assert.equal(readFileSync(axiomsFile, "utf8"), coreBefore);

    // Tool action refuses explicitly and guides callers to Tier-1 actions.
    const refused = await tool.execute("call-write-playbook", {
      action: "writePlaybook",
      content: "# HACKED VIA TOOL\n",
    });
    assert.equal(refused.details.ok, false);
    assert.equal(refused.details.refused, true);
    assert.equal(refused.details.reason, "playbook_read_only");
    assert.deepEqual(refused.details.guidance, [
      "promoteToAxiom",
      "updateAxiom",
      "demoteAxiom",
      "removeAxiom",
    ]);
    assert.equal(refused.content[0]!.text, PLAYBOOK_READ_ONLY_GUIDANCE);
    for (const action of ["promoteToAxiom", "updateAxiom", "demoteAxiom", "removeAxiom"]) {
      assert.ok(refused.content[0]!.text.includes(action), `refusal must mention ${action}`);
    }
    assert.equal(meta.readPlaybook(), playbookBefore, "tool writePlaybook must not alter the mirror");
    assert.equal(readFileSync(axiomsFile, "utf8"), coreBefore, "core-axioms.json must stay untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. promoteToAxiom binds sessionId to PI_DELEGATION_ROOT_SESSION_ID
// ---------------------------------------------------------------------------
test("P2-HARDENING-2: promoteToAxiom handler forces PI_DELEGATION_ROOT_SESSION_ID for the 15m cooldown", async () => {
  const savedRootSession = process.env.PI_DELEGATION_ROOT_SESSION_ID;
  const root = mkdtempSync(join(tmpdir(), "p2-hardening-promote-"));
  try {
    const { meta, tool } = makeHarness(root);
    const makeEligibleCase = (n: number) =>
      meta.upsertCase({
        domain: "gateway",
        signature: `sig-${n}`,
        symptom: `sym-${n}`,
        antiTrigger: `anti-${n}`,
        hitCount: 3,
        verifiedSessions: ["s1", "s2"],
      });
    const c1 = makeEligibleCase(1);
    const c2 = makeEligibleCase(2);
    const c3 = makeEligibleCase(3);
    const c4 = makeEligibleCase(4);
    const c5 = makeEligibleCase(5);

    process.env.PI_DELEGATION_ROOT_SESSION_ID = "root-env-1";
    const first = await tool.execute("call-promote-1", {
      action: "promoteToAxiom",
      caseId: c1.id,
      sessionId: "rotated-a",
    });
    assert.ok(first.details.axiom, `first promotion must succeed: ${first.content[0]!.text}`);
    assert.equal(
      meta.store.getLastAutonomousPromotionAt("root-env-1"),
      T,
      "cooldown timestamp must be recorded under the env root session",
    );
    assert.equal(
      meta.store.getLastAutonomousPromotionAt("rotated-a"),
      undefined,
      "model-supplied sessionId must not be recorded while the env root session is present",
    );

    // Rotating params.sessionId cannot bypass the 15m cooldown.
    const second = await tool.execute("call-promote-2", {
      action: "promoteToAxiom",
      caseId: c2.id,
      sessionId: "rotated-b",
    });
    assert.equal(second.details.ok, false);
    assert.match(String(second.details.error), /rate limited for session root-env-1/);
    assert.equal(meta.listAxioms().length, 1, "second promotion must be blocked by the cooldown");
    assert.equal(meta.store.getLastAutonomousPromotionAt("rotated-b"), undefined);

    // Fallback: env absent -> params.sessionId is used (cooldown still enforced per param session).
    delete process.env.PI_DELEGATION_ROOT_SESSION_ID;
    const third = await tool.execute("call-promote-3", {
      action: "promoteToAxiom",
      caseId: c3.id,
      sessionId: "param-s1",
    });
    assert.ok(third.details.axiom, `fallback promotion must succeed: ${third.content[0]!.text}`);
    assert.equal(meta.store.getLastAutonomousPromotionAt("param-s1"), T);
    const thirdRepeat = await tool.execute("call-promote-3b", {
      action: "promoteToAxiom",
      caseId: c5.id,
      sessionId: "param-s1",
    });
    assert.equal(thirdRepeat.details.ok, false);
    assert.match(String(thirdRepeat.details.error), /rate limited for session param-s1/);

    // Blank env falls back to params.sessionId as well.
    process.env.PI_DELEGATION_ROOT_SESSION_ID = "   ";
    const fourth = await tool.execute("call-promote-4", {
      action: "promoteToAxiom",
      caseId: c4.id,
      sessionId: "param-s2",
    });
    assert.ok(fourth.details.axiom, `blank-env fallback must succeed: ${fourth.content[0]!.text}`);
    assert.equal(meta.store.getLastAutonomousPromotionAt("param-s2"), T);
  } finally {
    if (savedRootSession === undefined) delete process.env.PI_DELEGATION_ROOT_SESSION_ID;
    else process.env.PI_DELEGATION_ROOT_SESSION_ID = savedRootSession;
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. demoteAxiom ordering + single-bracket sync notice title
// ---------------------------------------------------------------------------
test("P2-HARDENING-3: demoteAxiom writes Tier-1 before cases.json; failed axiom write leaves cases.json untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "p2-hardening-demote-"));
  try {
    const metaDir = join(root, "meta-memory");
    mkdirSync(metaDir, { recursive: true });
    const axiomsFile = join(metaDir, "core-axioms.json");
    const casesFile = join(metaDir, "cases.json");
    const targetAxiom: CoreAxiom = {
      id: "E1",
      title: "demote target",
      domain: "gateway",
      trigger: "target trigger",
      antiTrigger: "target anti-trigger",
      symptom: "target symptom",
      rootCause: "target root cause",
      remediation: ["step-1"],
      hitCount: 2,
      verifiedSessions: ["s1"],
      updatedAt: 1,
      source: "seed",
    };
    const invalidRemaining: CoreAxiom = {
      id: "E2",
      title: "invalid remaining axiom",
      domain: "general",
      trigger: "remaining trigger",
      antiTrigger: "   ",
      symptom: "remaining symptom",
      rootCause: "",
      remediation: [],
      hitCount: 0,
      verifiedSessions: [],
      updatedAt: 1,
      source: "seed",
    };
    const writeAxioms = (axioms: CoreAxiom[]) =>
      writeFileSync(
        axiomsFile,
        `${JSON.stringify(
          {
            version: 1,
            updatedAt: 1,
            revision: computeRevision(axioms),
            axioms,
            promotionTimestamps: {},
          },
          null,
          2,
        )}\n`,
      );
    writeAxioms([targetAxiom, invalidRemaining]);

    const notices: UiNotice[] = [];
    const store = new MetaMemoryStore({
      metaMemoryDir: metaDir,
      now: () => T,
      onUiNotice: (notice) => {
        notices.push(notice);
        return { delivered: true };
      },
    });

    const coreBefore = readFileSync(axiomsFile, "utf8");
    await assert.rejects(
      () => store.demoteAxiom("E1"),
      /requires a non-empty trimmed antiTrigger boundary/,
    );
    assert.equal(
      existsSync(casesFile),
      false,
      "failed demoteAxiom must not create a phantom demoted case in cases.json",
    );
    assert.equal(store.listCases().length, 0);
    assert.equal(
      readFileSync(axiomsFile, "utf8"),
      coreBefore,
      "core-axioms.json must stay untouched when Tier-1 validation fails",
    );
    assert.equal(notices.length, 0, "no UI notice is emitted on failed demote");

    // Happy path after fixing the remaining axiom: Tier-1 + mirror + Tier-2 stay consistent.
    const validRemaining: CoreAxiom = { ...invalidRemaining, antiTrigger: "valid anti-trigger" };
    writeAxioms([targetAxiom, validRemaining]);
    const demoted = await store.demoteAxiom("E1");
    assert.equal(demoted.revision, computeRevision([validRemaining]));
    assert.equal(demoted.case!.signature, "demote target");
    assert.equal(store.listAxioms().length, 1);
    assert.equal(store.listAxioms()[0]!.id, "E2");
    assert.equal(store.listCases().length, 1);
    assert.equal(store.getPlaybookMarkdown(), renderPlaybookMarkdown(store.listAxioms()));
    assert.equal(notices.length, 1);
    const syncTitle = getMessages().metaMemory.axiomSyncTitle;
    assert.equal(notices[0]!.title, syncTitle, "notice title must be single-bracket-free");
    assert.equal(notices[0]!.title.startsWith("["), false);
    assert.equal(`[${notices[0]!.title}]`, `[${syncTitle}]`);
    assert.equal(notices[0]!.dedupeKey, `axiom-sync:${demoted.revision}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
