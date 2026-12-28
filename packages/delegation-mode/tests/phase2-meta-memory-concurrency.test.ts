import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import {AUTONOMOUS_PROMOTION_COOLDOWN_MS, MAX_AXIOMS_RENDERED_CHARS, MAX_OBSERVATIONS, MetaMemoryConflictError, MetaMemoryLockError, MetaMemoryStore, MetaMemoryValidationError, computeRevision, normalizeCaseId, renderPlaybookMarkdown, type CoreAxiom, type UiNotice} from "../src/meta-memory-store.ts";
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
const LOCALIZED_SEED_META_DIR = join(POLICY_DIR, "locales", getBuildLocale(), "daemon", "meta-memory");
const SEED_META_DIR = process.env.PI_DELEGATION_SEED_META_DIR
  || (existsSync(join(LOCALIZED_SEED_META_DIR, "core-axioms.json"))
    ? LOCALIZED_SEED_META_DIR
    : existsSync(join(POLICY_DIR, "daemon", "meta-memory", "core-axioms.json"))
      ? join(POLICY_DIR, "daemon", "meta-memory")
      : resolve(POLICY_DIR, "../../../agents/delegation-mode/pi/daemon/meta-memory"));
const STORE_MODULE_URL = pathToFileURL(join(POLICY_DIR, process.env.PI_SUITE_BUILD_TARGET ?? "dist-dev", "meta-memory-store.js")).href;
const T = 1_700_800_000_000;

function tempDir(prefix = "phase2-meta-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seededMetaDir(): { root: string; metaDir: string } {
  const root = tempDir();
  const metaDir = join(root, "meta-memory");
  // Only static seed files: never copy production runtime artifacts
  // (observations.jsonl / cases.json / .lock) out of the live daemon/meta-memory dir.
  mkdirSync(metaDir, { recursive: true });
  for (const name of ["core-axioms.json", "DAEMON-PLAYBOOK.md"]) {
    copyFileSync(join(SEED_META_DIR, name), join(metaDir, name));
  }
  return { root, metaDir };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 1. E1~E5 seed validation + DAEMON-PLAYBOOK.md mirror sync
// ---------------------------------------------------------------------------
test("META-SEED: E1~E5 core-axioms.json seeded with non-empty antiTrigger and synced playbook mirror", () => {
  const seedFile = join(SEED_META_DIR, "core-axioms.json");
  const playbookFile = join(SEED_META_DIR, "DAEMON-PLAYBOOK.md");
  const seed = JSON.parse(readFileSync(seedFile, "utf8")) as {
    version: number;
    revision: string;
    axioms: Array<{
      id: string;
      title: string;
      domain: string;
      trigger: string;
      antiTrigger: string;
      symptom: string;
      rootCause: string;
      remediation: string[];
      hitCount: number;
      verifiedSessions: string[];
      updatedAt: number;
      source: string;
    }>;
  };
  assert.equal(seed.version, 1);
  assert.ok(seed.axioms.length >= 5);
  for (const axiom of seed.axioms) assert.match(axiom.id, /^E\d+$/);
  for (const id of ["E1", "E2", "E3", "E4", "E5"]) {
    assert.ok(seed.axioms.some((a) => a.id === id), `seed must include ${id}`);
  }
  for (const axiom of seed.axioms) {
    assert.ok(axiom.antiTrigger && axiom.antiTrigger.trim().length > 0, `${axiom.id} antiTrigger`);
    assert.ok(axiom.title.trim().length > 0);
    assert.ok(axiom.trigger.trim().length > 0);
    assert.ok(axiom.symptom.trim().length > 0);
    assert.ok(axiom.rootCause.trim().length > 0);
    assert.ok(Array.isArray(axiom.remediation) && axiom.remediation.length > 0);
    assert.ok(Array.isArray(axiom.verifiedSessions));
  }
  const byId = new Map(seed.axioms.map((a) => [a.id, a]));
  if (getBuildLocale() === "zh") {
    assert.match(byId.get("E1")!.antiTrigger, /非受影响协议通道/);
    assert.match(byId.get("E1")!.antiTrigger, /不含连续三个反引号围栏/);
    assert.match(byId.get("E2")!.antiTrigger, /非 light-slot/);
    assert.match(byId.get("E2")!.antiTrigger, /最终答复轮/);
    assert.match(byId.get("E3")!.antiTrigger, /agy-cli 单发 CLI 节点/);
    assert.match(byId.get("E3")!.antiTrigger, /daemon 自身上下文/);
    assert.match(byId.get("E3")!.antiTrigger, /低于 300k/);
    assert.match(byId.get("E4")!.antiTrigger, /orchestrator \/ daemon/);
    assert.match(byId.get("E4")!.antiTrigger, /存量 pi-rpc 会话/);
    assert.match(byId.get("E5")!.antiTrigger, /无隐性退化迹象的通道/);
    assert.match(byId.get("E5")!.antiTrigger, /agy-cli 节点/);
    assert.match(byId.get("E5")!.antiTrigger, /HTTP 500 \[Arg\]/);
    assert.match(byId.get("E5")!.antiTrigger, /低于 180k/);
  } else {
    assert.match(byId.get("E1")!.antiTrigger, /triple backticks/i);
    assert.match(byId.get("E2")!.antiTrigger, /light-slot/i);
    assert.match(byId.get("E2")!.antiTrigger, /final answer/i);
    assert.match(byId.get("E3")!.antiTrigger, /agy-cli/i);
    assert.match(byId.get("E3")!.antiTrigger, /daemon/i);
    assert.match(byId.get("E3")!.antiTrigger, /300k/i);
    assert.match(byId.get("E4")!.antiTrigger, /orchestrator\/daemon/i);
    assert.match(byId.get("E4")!.antiTrigger, /pi-rpc/i);
    assert.match(byId.get("E5")!.antiTrigger, /implicit degeneration/i);
    assert.match(byId.get("E5")!.antiTrigger, /agy-cli/i);
    assert.match(byId.get("E5")!.antiTrigger, /HTTP 500 \[Arg\]/i);
    assert.match(byId.get("E5")!.antiTrigger, /180k/i);
  }

  // Stored revision matches the canonical SHA-256 over the items array.
  assert.equal(seed.revision, computeRevision(seed.axioms));

  // DAEMON-PLAYBOOK.md is 100% rendered from core-axioms.json.
  const rendered = renderPlaybookMarkdown(seed.axioms);
  const playbook = readFileSync(playbookFile, "utf8");
  assert.equal(playbook, rendered, "DAEMON-PLAYBOOK.md must be byte-identical to the rendered mirror");
  assert.ok(rendered.length <= MAX_AXIOMS_RENDERED_CHARS, `rendered ${rendered.length} <= 12_000`);
  assert.equal(MAX_AXIOMS_RENDERED_CHARS, 12_000);

  // Store reads the same seed.
  const store = new MetaMemoryStore({ metaMemoryDir: SEED_META_DIR });
  assert.deepEqual(store.listAxioms().map((a) => a.id), seed.axioms.map((a) => a.id));
  assert.equal(store.getAxiomsRevision(), seed.revision);
  assert.equal(store.getPlaybookMarkdown(), rendered);
});

// ---------------------------------------------------------------------------
// 2. Tier-1 governance gates + auto UI notice + CAS + 12k cap
// ---------------------------------------------------------------------------
test("META-GATES: autonomous promotion needs 2 sessions/3 hits + 15m rate limit; human path needs directSteerEvidence", async () => {
  const { root, metaDir } = seededMetaDir();
  try {
    let clock = T;
    const notices: UiNotice[] = [];
    const store = new MetaMemoryStore({
      metaMemoryDir: metaDir,
      now: () => clock,
      onUiNotice: (notice) => {
        notices.push(notice);
        return { delivered: true };
      },
    });

    // Tier-2 requires non-empty antiTrigger.
    assert.throws(
      () =>
        store.upsertCase({
          domain: "gateway",
          signature: "sig-1",
          symptom: "sym-1",
          antiTrigger: "   ",
          sessionId: "s1",
        }),
      MetaMemoryValidationError,
    );

    const c1 = store.upsertCase({
      domain: "gateway",
      signature: "sig-1",
      symptom: "sym-1",
      antiTrigger: "anti-1",
      rootCause: "rc-1",
      remediation: ["step-a", "step-b"],
      sessionId: "s1",
    });
    assert.equal(c1.id, "C1");
    assert.equal(c1.hitCount, 1);
    assert.deepEqual(c1.verifiedSessions, ["s1"]);

    // 1 session / 1 hit -> rejected.
    await assert.rejects(
      () => store.promoteToAxiom({ caseId: "C1", sessionId: "s1" }),
      /verifiedSessions=1/,
    );
    // Second hit with the SAME session dedupes verifiedSessions (still 1 session).
    const c1b = store.upsertCase({
      domain: "gateway",
      signature: "sig-1",
      symptom: "sym-1",
      antiTrigger: "anti-1",
      sessionId: "s1",
    });
    assert.equal(c1b.hitCount, 2);
    assert.deepEqual(c1b.verifiedSessions, ["s1"]);
    await assert.rejects(
      () => store.promoteToAxiom({ caseId: "C1", sessionId: "s1" }),
      /verifiedSessions=1/,
    );
    // Second session, third hit -> gate satisfied.
    const c1c = store.upsertCase({
      domain: "gateway",
      signature: "sig-1",
      symptom: "sym-1",
      antiTrigger: "anti-1",
      sessionId: "s2",
    });
    assert.equal(c1c.hitCount, 3);
    assert.deepEqual(c1c.verifiedSessions, ["s1", "s2"]);

    // Autonomous promotion requires sessionId and an existing case.
    await assert.rejects(
      () => store.promoteToAxiom({ caseId: "C1" }),
      /requires sessionId/,
    );
    await assert.rejects(
      () => store.promoteToAxiom({ caseId: "C99", sessionId: "s1" }),
      /Tier-2 case not found/,
    );
    await assert.rejects(
      () => store.promoteToAxiom({ sessionId: "s1" }),
      /requires caseId/,
    );

    const baseMaxNum = Math.max(...store.listAxioms().map((a) => Number(a.id.slice(1))));
    const beforeRev = store.getAxiomsRevision();
    const promoted = await store.promoteToAxiom({ caseId: "c1", sessionId: "s1" });
    assert.equal(promoted.axiom!.id, `E${baseMaxNum + 1}`);
    assert.equal(promoted.axiom!.antiTrigger, "anti-1");
    assert.equal(promoted.axiom!.source, "tier2_case");
    assert.deepEqual(promoted.axiom!.remediation, ["step-a", "step-b"]);
    assert.equal(promoted.axiom!.hitCount, 3);
    assert.deepEqual(promoted.axiom!.verifiedSessions, ["s1", "s2"]);
    assert.notEqual(promoted.revision, beforeRev);
    assert.equal(promoted.revision, computeRevision(store.listAxioms()));
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.title, getMessages().metaMemory.axiomSyncTitle);
    assert.equal(notices[0]!.level, "info");
    assert.equal(notices[0]!.dedupeKey, `axiom-sync:${promoted.revision}`);
    assert.deepEqual(notices[0]!.details, {
      action: "promoteToAxiom",
      axiomId: `E${baseMaxNum + 1}`,
      revision: promoted.revision,
    });
    assert.equal(promoted.notice.delivered, true);
    assert.equal(store.getLastAutonomousPromotionAt("s1"), T);
    assert.ok(store.getPlaybookMarkdown().includes(`## E${baseMaxNum + 1} —`));
    assert.equal(
      store.getPlaybookMarkdown(),
      renderPlaybookMarkdown(store.listAxioms()),
    );

    // 15m per-session autonomous rate limit.
    const c2 = store.upsertCase({
      domain: "gateway",
      signature: "sig-2",
      symptom: "sym-2",
      antiTrigger: "anti-2",
      sessionId: "s1",
    });
    store.upsertCase({
      domain: "gateway",
      signature: "sig-2",
      symptom: "sym-2",
      antiTrigger: "anti-2",
      sessionId: "s2",
    });
    store.upsertCase({
      domain: "gateway",
      signature: "sig-2",
      symptom: "sym-2",
      antiTrigger: "anti-2",
      sessionId: "s2",
    });
    assert.equal(store.getCase(c2.id)!.hitCount, 3);
    clock += 60_000; // 1 minute later, still inside the 15m cooldown
    await assert.rejects(
      () => store.promoteToAxiom({ caseId: "C2", sessionId: "s1" }),
      /rate limited/,
    );
    // A different session is NOT rate limited.
    const promotedByOtherSession = await store.promoteToAxiom({ caseId: "C2", sessionId: "s3" });
    assert.equal(promotedByOtherSession.axiom!.id, `E${baseMaxNum + 2}`);
    // After the full cooldown the original session may promote again.
    clock += AUTONOMOUS_PROMOTION_COOLDOWN_MS;
    const c3 = store.upsertCase({
      domain: "gateway",
      signature: "sig-3",
      symptom: "sym-3",
      antiTrigger: "anti-3",
      sessionId: "s1",
    });
    store.upsertCase({
      domain: "gateway",
      signature: "sig-3",
      symptom: "sym-3",
      antiTrigger: "anti-3",
      sessionId: "s2",
    });
    store.upsertCase({
      domain: "gateway",
      signature: "sig-3",
      symptom: "sym-3",
      antiTrigger: "anti-3",
      sessionId: "s2",
    });
    assert.equal(store.getCase(c3.id)!.hitCount, 3);
    const afterCooldown = await store.promoteToAxiom({ caseId: c3.id, sessionId: "s1" });
    assert.equal(afterCooldown.axiom!.id, `E${baseMaxNum + 3}`);

    // Human-authorized path: directSteerEvidence required, bypasses thresholds + rate limit.
    const c4 = store.upsertCase({
      domain: "human",
      signature: "sig-4",
      symptom: "sym-4",
      antiTrigger: "anti-4",
      sessionId: "solo",
    });
    assert.equal(c4.hitCount, 1);
    await assert.rejects(
      () => store.promoteToAxiom({ caseId: c4.id, humanAuthorized: true }),
      /directSteerEvidence/,
    );
    const human = await store.promoteToAxiom({
      caseId: c4.id,
      humanAuthorized: true,
      directSteerEvidence: "人类 Direct-Steer 原话：把这条经验晋升为公理",
      sessionId: "s1",
    });
    assert.equal(human.axiom!.source, "human_authorized");
    assert.equal(human.axiom!.id, `E${baseMaxNum + 4}`);
    assert.equal(store.getLastAutonomousPromotionAt("s1"), clock, "human path must not consume the autonomous rate limit");
    // Human path can promote directly with explicit fields even without a Tier-2 case.
    const humanDirect = await store.promoteToAxiom({
      humanAuthorized: true,
      directSteerEvidence: "human evidence",
      title: "Direct human axiom",
      domain: "ops",
      trigger: "manual trigger",
      antiTrigger: "manual anti-trigger",
      symptom: "manual symptom",
      rootCause: "manual root cause",
      remediation: ["manual step"],
    });
    assert.equal(humanDirect.axiom!.source, "human_authorized");
    assert.match(humanDirect.axiom!.id, /^E\d+$/);

    // Update axiom: antiTrigger must stay non-empty; 12k rendered cap enforced; CAS enforced.
    await assert.rejects(
      () => store.updateAxiom({ id: "E1", antiTrigger: "   " }),
      MetaMemoryValidationError,
    );
    const beforeUpdateRev = store.getAxiomsRevision();
    const updated = await store.updateAxiom({ id: "E1", title: "E1 updated title" });
    assert.equal(updated.axiom!.title, "E1 updated title");
    assert.notEqual(updated.revision, beforeUpdateRev);
    assert.equal(updated.notice.delivered, true);
    assert.equal(notices.at(-1)!.details!.action, "updateAxiom");
    assert.ok(store.getPlaybookMarkdown().includes("## E1 — E1 updated title"));

    await assert.rejects(
      () => store.updateAxiom({ id: "E1", title: "x", expectedRevision: "deadbeef" }),
      (error: unknown) => error instanceof MetaMemoryConflictError,
    );
    await assert.rejects(
      () => store.updateAxiom({ id: "E1", symptom: "y".repeat(MAX_AXIOMS_RENDERED_CHARS + 500) }),
      /MAX_AXIOMS_RENDERED_CHARS=12000/,
    );
    // Nothing was written by the rejected updates.
    assert.equal(store.getAxiom("E1")!.symptom.includes("yyyy"), false);

    // Demote E5 -> removed from Tier-1, lands back in Tier-2 with fields preserved.
    const e5 = store.getAxiom("E5")!;
    const demoted = await store.demoteAxiom("E5");
    assert.equal(demoted.case!.antiTrigger, e5.antiTrigger);
    assert.equal(demoted.case!.symptom, e5.symptom);
    assert.equal(demoted.case!.rootCause, e5.rootCause);
    assert.deepEqual(demoted.case!.remediation, e5.remediation);
    assert.equal(demoted.case!.hitCount, e5.hitCount);
    assert.deepEqual(demoted.case!.verifiedSessions, e5.verifiedSessions);
    assert.equal(store.getAxiom("E5"), undefined);
    assert.equal(store.getPlaybookMarkdown().includes("## E5 —"), false);
    assert.equal(notices.at(-1)!.details!.action, "demoteAxiom");
    assert.equal(notices.at(-1)!.details!.axiomId, "E5");

    // Remove E4 -> deleted, playbook re-rendered.
    const removed = await store.removeAxiom("E4");
    assert.equal(removed.removedId, "E4");
    assert.equal(store.getAxiom("E4"), undefined);
    assert.equal(store.getPlaybookMarkdown().includes("## E4 —"), false);
    assert.equal(notices.at(-1)!.details!.action, "removeAxiom");
    await assert.rejects(() => store.removeAxiom("E404"), /axiom not found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Tier-2 / Tier-3 behaviors
// ---------------------------------------------------------------------------
test("META-TIER2/3: case summaries hide prescriptions, getCase marks read, observations cap + budget", () => {
  const { root, metaDir } = seededMetaDir();
  try {
    const store = new MetaMemoryStore({ metaMemoryDir: metaDir, now: () => T });
    const created = store.upsertCase({
      domain: "gateway",
      signature: "gateway:triple-backtick",
      symptom: "HTTP 500 tool block incomplete",
      antiTrigger: "非 example-provider 通道",
      rootCause: "SECRET-ROOT",
      remediation: ["SECRET-REMEDY"],
      sessionId: "s1",
    });
    assert.equal(created.id, "C1");
    assert.equal(normalizeCaseId("[c1]"), "C1");
    assert.equal(normalizeCaseId("#2"), "C2");

    const summaries = store.searchCases({ query: "backtick" });
    assert.equal(summaries.length, 1);
    assert.deepEqual(Object.keys(summaries[0]!).sort(), [
      "domain",
      "hitCount",
      "id",
      "signature",
      "symptom",
      "verifiedSessionsCount",
    ]);
    assert.equal(JSON.stringify(summaries).includes("SECRET-REMEDY"), false);
    assert.equal(JSON.stringify(summaries).includes("SECRET-ROOT"), false);
    assert.equal(store.searchCases({ domain: "nope" }).length, 0);

    // getCase returns full record AND marks the normalized id as read in-process.
    assert.equal(store.getReadCaseIds().has("C1"), false);
    const full = store.getCase("[c1]");
    assert.equal(full!.rootCause, "SECRET-ROOT");
    assert.deepEqual(full!.remediation, ["SECRET-REMEDY"]);
    assert.equal(store.getReadCaseIds().has("C1"), true);
    assert.equal(store.getCase("C99"), undefined);
    assert.equal(store.getReadCaseIds().has("C99"), false);
    store.clearReadCaseIds();
    assert.equal(store.getReadCaseIds().size, 0);

    // CAS on Tier-2 upsert.
    assert.throws(
      () =>
        store.upsertCase({
          domain: "gateway",
          signature: "gateway:triple-backtick",
          symptom: "x",
          antiTrigger: "anti",
          expectedRevision: "bad-rev",
        }),
      MetaMemoryConflictError,
    );

    // Tier-3 legacy appendObservation stays compatible.
    const legacy = store.appendObservation({ type: "pattern", summary: "legacy observation" });
    assert.equal(legacy.type, "pattern");
    assert.equal(legacy.summary, "legacy observation");
    assert.equal(legacy.at, T);
    assert.equal(store.readObservations().length, 1);

    // recordObservation + searchObservations (grep / tail / budget truncation).
    store.recordObservation({
      sessionId: "s1",
      signature: "obs-needle",
      symptom: "needle symptom " + "N".repeat(400),
      actionTaken: "steer",
      verifiedOutcome: "ok",
      evidence: ["ev-1"],
      worker: "w1",
      model: "m1",
    });
    store.recordObservation({ sessionId: "s2", signature: "other", symptom: "noise" });
    assert.equal(store.searchObservations({ grep: "NEEDLE" }).matched, 1);
    assert.match(store.searchObservations({ grep: "needle" }).text, /obs-needle/);
    const all = store.searchObservations({});
    assert.equal(all.total, 3);
    assert.equal(all.matched, 3);
    assert.equal(all.returned, 3);
    assert.equal(all.truncated, false);
    assert.equal(store.searchObservations({ tail: false, limit: 1 }).text.includes("legacy observation"), true);
    assert.equal(store.searchObservations({ tail: true, limit: 1 }).text.includes("noise"), true);

    const budgeted = store.searchObservations({ maxChars: 120 });
    assert.ok(budgeted.text.length <= 120, `budgeted ${budgeted.text.length} <= 120`);
    assert.equal(budgeted.truncated, true);
    assert.match(budgeted.text, /\[truncated \d+ chars\]/);
    assert.ok(budgeted.text.startsWith('{"type":"pattern"'), "head preserved");
    assert.ok(budgeted.text.endsWith("}"), "tail preserved");

    // Rolling cap: pre-fill 500 lines, then append one -> oldest dropped, file stays at 500.
    const obsFile = join(metaDir, "observations.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < MAX_OBSERVATIONS; i += 1) {
      lines.push(JSON.stringify({ at: T + i, seq: i, signature: "filler" }));
    }
    writeFileSync(obsFile, `${lines.join("\n")}\n`, "utf8");
    const newest = store.recordObservation({ signature: "overflow", symptom: "cap-test" });
    const afterCap = readFileSync(obsFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim());
    assert.equal(MAX_OBSERVATIONS, 500);
    assert.equal(afterCap.length, 500);
    const first = JSON.parse(afterCap[0]!) as { seq?: number };
    assert.equal(first.seq, 1, "oldest line dropped");
    const last = JSON.parse(afterCap[afterCap.length - 1]!) as { signature?: string; at?: number };
    assert.equal(last.signature, "overflow");
    assert.equal(last.at, newest.at);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Real multi-process concurrency: .lock + atomic rename + CAS
// ---------------------------------------------------------------------------
const WORKER_SCRIPT = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [storeUrl, metaDir, workerId, workerCount] = process.argv.slice(2);
const { MetaMemoryStore, MetaMemoryConflictError } = await import(storeUrl);
const w = Number(workerId);
const n = Number(workerCount);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepCell, 0, 0, ms);
const store = new MetaMemoryStore({ metaMemoryDir: metaDir, lockTimeoutMs: 60000 });

const summary = { worker: w, observations: 0, sharedUpserts: 0, uniqueCases: 0, updates: 0, casSuccess: 0, casConflicts: 0 };

for (let i = 0; i < 15; i += 1) {
  store.recordObservation({ sessionId: "w" + w, signature: "shared", symptom: "obs-" + w + "-" + i, worker: "w" + w });
  summary.observations += 1;
}
for (let i = 0; i < 8; i += 1) {
  store.upsertCase({ domain: "gateway", signature: "shared-sig", symptom: "shared symptom", antiTrigger: "shared anti", sessionId: "w" + w });
  summary.sharedUpserts += 1;
}
for (let i = 0; i < 6; i += 1) {
  store.upsertCase({ domain: "gateway", signature: "unique-" + w + "-" + i, symptom: "unique " + w + "-" + i, antiTrigger: "unique anti", sessionId: "w" + w });
  summary.uniqueCases += 1;
}
for (let i = 0; i < 2; i += 1) {
  await store.updateAxiom({ id: "E1", symptom: "updated by w" + w + "-" + i });
  summary.updates += 1;
}

// Barrier: every worker reads the same revision, then all race a CAS update.
writeFileSync(join(metaDir, "ready-" + w), "1");
while (!existsSync(join(metaDir, "go"))) sleepSync(5);
const rev = store.getAxiomsRevision();
sleepSync(50);
for (let i = 0; i < 3; i += 1) {
  try {
    await store.updateAxiom({ id: "E2", title: "cas title w" + w + "-" + i, expectedRevision: rev });
    summary.casSuccess += 1;
  } catch (error) {
    if (error && error.name === "MetaMemoryConflictError") {
      summary.casConflicts += 1;
      await store.updateAxiom({ id: "E2", title: "cas retry w" + w + "-" + i });
      summary.casSuccess += 1;
    } else {
      throw error;
    }
  }
}
console.log("SUMMARY:" + JSON.stringify(summary));
`;

function runWorker(
  scriptPath: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test(
  "META-CONCURRENCY: 5 real child processes hammer core-axioms/cases/observations with zero lost writes and zero corrupt JSON",
  { timeout: 120_000 },
  async () => {
    const { root, metaDir } = seededMetaDir();
    try {
      const scriptPath = join(root, "worker.mjs");
      writeFileSync(scriptPath, WORKER_SCRIPT, "utf8");
      const workerCount = 5;
      const expectedAxiomCount = new MetaMemoryStore({ metaMemoryDir: metaDir }).listAxioms().length;
      const runs = Array.from({ length: workerCount }, (_, w) =>
        runWorker(scriptPath, [STORE_MODULE_URL, metaDir, String(w), String(workerCount)]),
      );

      // Release the CAS barrier once every worker reached it.
      const deadline = Date.now() + 60_000;
      for (;;) {
        const ready = Array.from({ length: workerCount }, (_, w) =>
          existsSync(join(metaDir, `ready-${w}`)),
        );
        if (ready.every(Boolean)) break;
        if (Date.now() > deadline) throw new Error("workers never reached the CAS barrier");
        await sleep(20);
      }
      writeFileSync(join(metaDir, "go"), "1");
      const results = await Promise.all(runs);

      for (const result of results) {
        assert.equal(result.code, 0, `worker failed: ${result.stderr}`);
        assert.equal(result.stderr.trim(), "", `worker stderr: ${result.stderr}`);
      }
      const summaries = results.map((r) => {
        const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith("SUMMARY:"));
        assert.ok(line, `missing summary in ${r.stdout}`);
        return JSON.parse(line!.slice("SUMMARY:".length)) as {
          worker: number;
          observations: number;
          sharedUpserts: number;
          uniqueCases: number;
          updates: number;
          casSuccess: number;
          casConflicts: number;
        };
      });

      // No temp files or stale lock left behind.
      const files = readdirSync(metaDir);
      assert.equal(files.some((f) => f.includes(".tmp.")), false, `tmp leftovers: ${files.join(",")}`);
      assert.equal(files.includes(".lock"), false, "lock must be released");

      // observations.jsonl: 5 * 15 = 75 records, all parseable, zero lost.
      const obsLines = readFileSync(join(metaDir, "observations.jsonl"), "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim());
      assert.equal(obsLines.length, workerCount * 15);
      const obsRecords = obsLines.map((line) => JSON.parse(line) as { sessionId?: string });
      for (let w = 0; w < workerCount; w += 1) {
        assert.equal(
          obsRecords.filter((r) => r.sessionId === `w${w}`).length,
          15,
          `worker ${w} observations all persisted`,
        );
      }

      // cases.json: shared case hitCount == 40, 5 unique sessions, 30 unique cases.
      const casesFile = JSON.parse(readFileSync(join(metaDir, "cases.json"), "utf8")) as {
        revision: string;
        cases: Array<{
          id: string;
          signature: string;
          hitCount: number;
          verifiedSessions: string[];
        }>;
      };
      assert.equal(casesFile.revision, computeRevision(casesFile.cases));
      const shared = casesFile.cases.find((c) => c.signature === "shared-sig");
      assert.ok(shared);
      assert.equal(shared!.hitCount, workerCount * 8);
      assert.equal(shared!.verifiedSessions.length, workerCount);
      assert.equal(new Set(shared!.verifiedSessions).size, workerCount);
      const unique = casesFile.cases.filter((c) => c.signature.startsWith("unique-"));
      assert.equal(unique.length, workerCount * 6);
      assert.equal(casesFile.cases.length, workerCount * 6 + 1);

      // core-axioms.json: valid JSON, revision matches, playbook mirror re-rendered from it.
      const axiomsFile = JSON.parse(readFileSync(join(metaDir, "core-axioms.json"), "utf8")) as {
        revision: string;
        axioms: CoreAxiom[];
      };
      assert.equal(axiomsFile.revision, computeRevision(axiomsFile.axioms));
      assert.equal(axiomsFile.axioms.length, expectedAxiomCount);
      const playbook = readFileSync(join(metaDir, "DAEMON-PLAYBOOK.md"), "utf8");
      assert.equal(playbook, renderPlaybookMarkdown(axiomsFile.axioms));

      // CAS: every worker eventually succeeded; the synchronized race produced conflicts.
      const casSuccess = summaries.reduce((sum, s) => sum + s.casSuccess, 0);
      const casConflicts = summaries.reduce((sum, s) => sum + s.casConflicts, 0);
      assert.equal(casSuccess, workerCount * 3);
      assert.ok(casConflicts >= 1, `expected CAS conflicts, got ${casConflicts}`);
      for (const summary of summaries) {
        assert.equal(summary.observations, 15);
        assert.equal(summary.sharedUpserts, 8);
        assert.equal(summary.uniqueCases, 6);
        assert.equal(summary.updates, 2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------------------
// 5. Stale lock recovery: dead PID / age-based break + live lock timeout
// ---------------------------------------------------------------------------
test("META-LOCK: dead-PID and age-based stale locks are broken; a live lock times out cleanly", async () => {
  const { root, metaDir } = seededMetaDir();
  try {
    // Dead PID lock: spawn a child, wait for exit, reuse its pid.
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      child.on("exit", () => resolve(child.pid!));
      child.on("error", reject);
    });
    const lockPath = join(metaDir, ".lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, createdAt: Date.now(), token: "dead-owner" }),
      "utf8",
    );
    const store = new MetaMemoryStore({
      metaMemoryDir: metaDir,
      staleLockMs: 60_000,
      lockTimeoutMs: 5_000,
    });
    const recovered = store.recordObservation({ signature: "after-dead-pid", symptom: "recovered" });
    assert.equal(recovered.signature, "after-dead-pid");
    assert.equal(existsSync(lockPath), false, "dead-PID stale lock removed and released");

    // Age-based stale lock (owner PID alive but lock older than staleLockMs).
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000, token: "old-owner" }),
      "utf8",
    );
    const ageStore = new MetaMemoryStore({
      metaMemoryDir: metaDir,
      staleLockMs: 1_000,
      lockTimeoutMs: 5_000,
    });
    ageStore.recordObservation({ signature: "after-stale-age", symptom: "recovered" });
    assert.equal(existsSync(lockPath), false, "age-based stale lock removed and released");

    // Live lock (current pid, fresh timestamp): timeout, and the foreign lock must stay intact.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "live-owner" }),
      "utf8",
    );
    const blocked = new MetaMemoryStore({
      metaMemoryDir: metaDir,
      staleLockMs: 60_000,
      lockTimeoutMs: 120,
      lockRetryMs: 2,
    });
    assert.throws(
      () => blocked.recordObservation({ signature: "blocked", symptom: "nope" }),
      MetaMemoryLockError,
    );
    assert.equal(existsSync(lockPath), true, "a foreign live lock must never be unlinked");
    const lockContent = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
    assert.equal(lockContent.token, "live-owner");
    rmSync(lockPath, { force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Auto /ipc/ui-notice push (real HTTP server) + non-fatal when IPC absent
// ---------------------------------------------------------------------------
test("META-UI-NOTICE: Tier-1 mutation POSTs /ipc/ui-notice with Bearer token; missing IPC env is non-fatal", async () => {
  const { root, metaDir } = seededMetaDir();
  const savedUrl = process.env.PI_DELEGATION_IPC_URL;
  const savedToken = process.env.PI_DELEGATION_IPC_TOKEN;
  const received: Array<{
    method?: string;
    url?: string;
    authorization?: string;
    body: Record<string, unknown>;
  }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
      received.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ delivered: true }));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    process.env.PI_DELEGATION_IPC_URL = `http://127.0.0.1:${address.port}`;
    process.env.PI_DELEGATION_IPC_TOKEN = "test-token-123";

    const store = new MetaMemoryStore({ metaMemoryDir: metaDir, now: () => T });
    const result = await store.updateAxiom({ id: "E1", symptom: "updated via ipc" });
    assert.equal(result.notice.delivered, true);
    assert.equal(received.length, 1);
    const call = received[0]!;
    assert.equal(call.method, "POST");
    assert.equal(call.url, "/ipc/ui-notice");
    assert.equal(call.authorization, "Bearer test-token-123");
    assert.equal(call.body.title, getMessages().metaMemory.axiomSyncTitle);
    assert.equal(call.body.level, "info");
    assert.equal(call.body.dedupeKey, `axiom-sync:${result.revision}`);
    assert.deepEqual(call.body.details, {
      action: "updateAxiom",
      axiomId: "E1",
      revision: result.revision,
    });

    // Missing IPC env: the mutation still succeeds and the notice result is a soft failure.
    delete process.env.PI_DELEGATION_IPC_URL;
    delete process.env.PI_DELEGATION_IPC_TOKEN;
    const offline = await store.updateAxiom({ id: "E1", symptom: "updated offline" });
    assert.equal(offline.notice.delivered, false);
    assert.equal(offline.notice.reason, "ipc_env_unset");
    assert.equal(received.length, 1, "no HTTP call without IPC env");
  } finally {
    if (savedUrl === undefined) delete process.env.PI_DELEGATION_IPC_URL;
    else process.env.PI_DELEGATION_IPC_URL = savedUrl;
    if (savedToken === undefined) delete process.env.PI_DELEGATION_IPC_TOKEN;
    else process.env.PI_DELEGATION_IPC_TOKEN = savedToken;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
