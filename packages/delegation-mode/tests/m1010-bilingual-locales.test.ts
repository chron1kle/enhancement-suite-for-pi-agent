/**
 * M10.10 U1-C bilingual locales & i18n verification tests.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { STAGE2_MARKER, STAGE3_MARKER, renderStage2Axioms, renderStage3ClueTable } from "../src/daemon-prompt.ts";
import { DEFAULT_ERROR_RULES, isDegenerationGreeting } from "../src/error-rules.ts";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import {
  MAX_AXIOMS_RENDERED_CHARS,
  computeRevision,
  renderPlaybookMarkdown,
  type CoreAxiom,
  type MetaCase,
} from "../src/meta-memory-store.ts";
import { extractGatewayHttpStatusCodes, isQuotaOrBillingExhaustedError } from "../src/model-strategy.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(TESTS_DIR);
const REPO_ROOT = dirname(dirname(PKG_DIR));

const REQUIRED_STATIC_FILES = [
  "proxy.md",
  "orchestrator.md",
  "asking.md",
  "worker.md",
  "daemon.md",
  "prompts/leaf-core.md",
  "prompts/leaf-worker-write.md",
  "prompts/leaf-readonly-audit.md",
  "prompts/leaf-pi-rpc-runtime.md",
  "prompts/leaf-agy-cli-runtime.md",
  "prompts/leaf-agy-cli-audit.md",
  "prompts/leaf-tail-handbook.md",
  "daemon/meta-memory/core-axioms.json",
  "daemon/meta-memory/cases.json",
  "daemon/meta-memory/DAEMON-PLAYBOOK.md",
] as const;

test("M1010-LOCALES: en & zh directories are complete, root mirrors zh, daemon.md has 15 chapters, worker.md & playbook match generators", () => {
  for (const locale of ["en", "zh"] as const) {
    const dir = join(PKG_DIR, "locales", locale);
    for (const rel of REQUIRED_STATIC_FILES) {
      const full = join(dir, rel);
      assert.ok(existsSync(full), `missing locales/${locale}/${rel}`);
      assert.ok(readFileSync(full, "utf8").trim().length > 0, `empty locales/${locale}/${rel}`);
    }

    // daemon.md strictly has 15 `## ` sections in both locales.
    const daemonMd = readFileSync(join(dir, "daemon.md"), "utf8");
    const chapters = daemonMd.match(/^## /gm) ?? [];
    assert.equal(chapters.length, 15, `locales/${locale}/daemon.md must have strictly 15 ## sections`);

    // worker.md is byte-identical to composeLeafPrompt('worker','pi-rpc') for this locale.
    const workerDisk = readFileSync(join(dir, "worker.md"), "utf8");
    const workerComposed = composeLeafPrompt("worker", "pi-rpc", { profileDir: dir }).content;
    assert.equal(workerDisk, workerComposed, `locales/${locale}/worker.md must be byte-identical to composeLeafPrompt`);

    // core-axioms.json & cases.json SHA-256 revisions match and DAEMON-PLAYBOOK.md matches renderPlaybookMarkdown.
    const axiomsParsed = JSON.parse(readFileSync(join(dir, "daemon/meta-memory/core-axioms.json"), "utf8")) as {
      revision: string;
      axioms: CoreAxiom[];
    };
    const casesParsed = JSON.parse(readFileSync(join(dir, "daemon/meta-memory/cases.json"), "utf8")) as {
      revision: string;
      cases: MetaCase[];
    };
    assert.equal(axiomsParsed.revision, computeRevision(axiomsParsed.axioms), `${locale} core-axioms revision mismatch`);
    assert.equal(casesParsed.revision, computeRevision(casesParsed.cases), `${locale} cases revision mismatch`);
    const renderedPlaybook = renderPlaybookMarkdown(axiomsParsed.axioms, locale);
    assert.ok(renderedPlaybook.length <= MAX_AXIOMS_RENDERED_CHARS, `${locale} playbook ${renderedPlaybook.length} > ${MAX_AXIOMS_RENDERED_CHARS}`);
    assert.equal(
      readFileSync(join(dir, "daemon/meta-memory/DAEMON-PLAYBOOK.md"), "utf8"),
      renderedPlaybook,
      `locales/${locale}/daemon/meta-memory/DAEMON-PLAYBOOK.md must match renderPlaybookMarkdown`,
    );
  }

  // Package root retains byte-identical mirror of locales/zh/.
  for (const rel of REQUIRED_STATIC_FILES) {
    assert.equal(
      readFileSync(join(PKG_DIR, rel), "utf8"),
      readFileSync(join(PKG_DIR, "locales/zh", rel), "utf8"),
      `package root ${rel} must stay synced with locales/zh/${rel}`,
    );
  }
});

test("M1010-CONTRACTS: en templates preserve key M10.2-M10.9 contract identifiers and zero private leaks", () => {
  const enDir = join(PKG_DIR, "locales/en");
  const combinedEn = REQUIRED_STATIC_FILES.map((rel) => readFileSync(join(enDir, rel), "utf8")).join("\n");
  for (const token of [
    "K=6",
    "context_guidance",
    "skeleton=true",
    "pending_idle",
    "reconcilePendingIdleTree",
    "suspendReason",
    "/delegation model",
    "/delegation errors",
    "/freeze",
    "detach: true",
    "worker_bind",
    "Alt+T",
    "Alt+P",
    "Alt+R",
  ]) {
    assert.ok(combinedEn.includes(token), `locales/en missing contract token: ${token}`);
  }

  // Protocol markers remain invariant regardless of build locale.
  assert.equal(STAGE2_MARKER, "## Stage 2 — Tier-1 核心公理");
  assert.equal(STAGE3_MARKER, "## Stage 3 — Tier-2 线索表");
  assert.ok(renderStage2Axioms([]).startsWith(STAGE2_MARKER));
  assert.ok(renderStage3ClueTable([]).startsWith(STAGE3_MARKER));

  // i18n resolver returns valid distinct dictionaries.
  const active = getBuildLocale();
  assert.ok(active === "en" || active === "zh");
  assert.notEqual(getMessages("en").promptComposer.cardTitle, getMessages("zh").promptComposer.cardTitle);
  assert.notEqual(getMessages("en").metaMemory.axiomSyncTitle, getMessages("zh").metaMemory.axiomSyncTitle);
  assert.ok(getMessages("en").frontstageAxioms.helpText.includes("Alt+T"));
  assert.ok(getMessages("zh").frontstageAxioms.helpText.includes("Alt+T"));

  // Check zero private model names / personal paths in locales/en, locales/zh, and src/i18n.
  const checkFiles = [
    ...REQUIRED_STATIC_FILES.map((rel) => join(PKG_DIR, "locales/en", rel)),
    ...REQUIRED_STATIC_FILES.map((rel) => join(PKG_DIR, "locales/zh", rel)),
    join(PKG_DIR, "src/i18n/index.ts"),
    join(PKG_DIR, "src/i18n/en.ts"),
    join(PKG_DIR, "src/i18n/zh.ts"),
  ];
  const forbidden = [/C:\\Users\\/i, /\/Users\//, /\/home\/(?!runner)/, /deepseek-v4/i, /hy4-flash/i, /gemini-helium/i];
  for (const file of checkFiles) {
    const text = readFileSync(file, "utf8");
    for (const pat of forbidden) {
      assert.equal(pat.test(text), false, `${file} matched forbidden pattern ${pat}`);
    }
  }
});

test("M1010-REGEX-AND-DOCS: bilingual regex unions match both EN/ZH and docs document Alt+T/P/R & --locale", () => {
  // Degeneration phrases/greetings (EN + ZH).
  assert.equal(isDegenerationGreeting("I am here and ready to help"), true);
  assert.equal(isDegenerationGreeting("Let me know how I can help"), true);
  assert.equal(isDegenerationGreeting("你好！请问有什么可以帮"), true);
  assert.equal(isDegenerationGreeting("greetings"), true);
  assert.equal(isDegenerationGreeting("哈喽"), true);

  // Rule 429 includes both EN and ZH terms.
  const rule429 = DEFAULT_ERROR_RULES.find((r) => r.id === "rate-limit-or-quota-429")!;
  for (const term of ["额度", "余额不足", "insufficient balance", "usage limit", "out of credits"]) {
    assert.ok(rule429.messageAny?.includes(term), `429 rule missing ${term}`);
  }

  // Gateway HTTP code extraction (EN + ZH).
  assert.deepEqual(extractGatewayHttpStatusCodes("状态码：502"), [502]);
  assert.deepEqual(extractGatewayHttpStatusCodes("returned: 503"), [503]);
  assert.deepEqual(extractGatewayHttpStatusCodes("error code: 429"), [429]);

  // Quota exhaustion patterns (EN + ZH).
  assert.equal(isQuotaOrBillingExhaustedError("返回 402"), true);
  assert.equal(isQuotaOrBillingExhaustedError("returned 402"), true);
  assert.equal(isQuotaOrBillingExhaustedError("免费额度已用尽"), true);
  assert.equal(isQuotaOrBillingExhaustedError("free allowance exhausted"), true);
  assert.equal(isQuotaOrBillingExhaustedError("insufficient free credits"), true);

  // Root README & package README updates.
  const rootReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  for (const token of [
    "v0.10.3",
    "enhancement-suite-for-pi-agent-v0.10.3-bundle-en.zip",
    "enhancement-suite-for-pi-agent-v0.10.3-bundle-en.tar.gz",
    "enhancement-suite-for-pi-agent-v0.10.3-bundle-zh.zip",
    "enhancement-suite-for-pi-agent-v0.10.3-bundle-zh.tar.gz",
    "--locale=en",
    "--locale=zh",
    "PI_SUITE_LOCALE=zh",
    "Alt+T",
    "Alt+P",
    "Alt+R",
    "Shift+Alt+M",
    "Alt+Shift+Q",
    '"terminal.integrated.macOptionIsMeta": true',
    "1.10.0",
    "1.11.0",
  ]) {
    assert.ok(rootReadme.includes(token), `root README.md missing ${token}`);
  }
  const pkgReadme = readFileSync(join(PKG_DIR, "README.md"), "utf8");
  for (const token of ["Alt+T", "Alt+P", "Alt+R"]) {
    assert.ok(pkgReadme.includes(token), `packages/delegation-mode/README.md missing ${token}`);
  }
  assert.equal(/Ctrl\+T|Ctrl\+P|Ctrl\+R/.test(pkgReadme), false, "package README must drop Ctrl+T/P/R");
});
