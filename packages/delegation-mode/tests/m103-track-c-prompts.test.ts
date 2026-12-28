import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_AXIOMS_RENDERED_CHARS,
  computeRevision,
  renderPlaybookMarkdown,
  type CoreAxiom,
} from "../src/meta-memory-store.ts";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";

// Isolate host PI_DELEGATION_* / PI_BRIDGE_* env so bare runs without PI_CODING_AGENT_DIR stay hermetic.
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
const readDoc = (rel: string): string => readFileSync(join(POLICY_DIR, rel), "utf8");
const readLocalizedDoc = (rel: string): string => {
  const candidate = join(POLICY_DIR, "locales", getBuildLocale(), rel);
  return readFileSync(candidate, "utf8");
};

test("M103-C-1: leaf-pi-rpc-runtime.md & worker.md align M10.3 dual-timepoint, tail light-stub & byte identity", () => {
  const leafBlock = readDoc("prompts/leaf-pi-rpc-runtime.md");
  const workerMd = readDoc("worker.md");
  const composedWorker = composeLeafPrompt("worker", "pi-rpc", { profileDir: POLICY_DIR });
  assert.equal(composedWorker.overlays.length, 0);
  assert.equal(workerMd, composedWorker.content, "worker.md must be byte-identical to composeLeafPrompt('worker','pi-rpc')");

  for (const token of [
    "t1 结单内务整备",
    "t2 接单航向裁剪",
    "[Housekeeping Context Guidance",
    "[Advisory Context Guidance",
    "compact_commit` 的 `stubToolResults`",
    "`tail`",
    "`toolCallId`",
    "`toolName`",
    "`entryId`",
    "thinkingEvaporation",
    "四类情景",
    "接新单不看 `%` 水位",
    "<~25k tok",
    "立新基线",
    "返工接续",
    "K=6",
    "context_guidance",
  ]) {
    assert.ok(leafBlock.includes(token), `leaf-pi-rpc-runtime.md missing token: ${token}`);
    assert.ok(workerMd.includes(token), `worker.md missing token: ${token}`);
  }

  for (const forbiddenTool of ["edit", "write", "bash", "ask_user", "bg_run", "bg_status", "bg_stop"]) {
    assert.equal(
      leafBlock.includes(`\`${forbiddenTool}\``),
      false,
      `leaf-pi-rpc-runtime.md must not contain write/bg tool literal \`${forbiddenTool}\``,
    );
  }
});

test("M103-C-2: orchestrator.md, proxy.md, daemon.md & README.md align M10.3 contracts and guardrails", () => {
  const orchestratorMd = readDoc("orchestrator.md");
  assert.equal(orchestratorMd.includes(">= 25%"), false, "orchestrator.md must drop legacy >= 25% threshold");
  for (const token of [
    "wakeIdle: true",
    "Queue-Ahead",
    "t1 结单内务整备",
    "t2 接单航向裁剪",
    "thinkingEvaporation",
    "K=6",
    "context_guidance",
    "skeleton=true",
  ]) {
    assert.ok(orchestratorMd.includes(token), `orchestrator.md missing ${token}`);
  }
  for (const pattern of [/\bproxy\b/i, /\bCEO\b/i, /\bwatch\b/i]) {
    assert.equal(pattern.test(orchestratorMd), false, `orchestrator.md leaked ${pattern}`);
  }

  const proxyMd = readDoc("proxy.md");
  assert.match(proxyMd, /^-\s+`context_guidance`：/m, "proxy.md Available Tools must list context_guidance");
  for (const token of ["disposable", "retain", "wakeIdle", "Queue-Ahead", "t1 结单内务整备", "t2 接单航向裁剪"]) {
    assert.ok(proxyMd.includes(token), `proxy.md missing ${token}`);
  }

  const daemonMd = readDoc("daemon.md");
  assert.equal(/compact_prepare|compact_commit/.test(daemonMd), false, "daemon.md must never contain compact_prepare/compact_commit");
  assert.equal(/160[_\s]*000|160k/i.test(daemonMd), false, "daemon.md must never contain obsolete 160k");
  assert.equal(daemonMd.includes("[SELF_COMPACT_REQUIRED]"), false);
  for (const token of ["wakeIdle: true", "t1 结单内务整备", "t2 接单航向裁剪", "thinkingEvaporation", "K=6", "context_guidance", "skeleton=true"]) {
    assert.ok(daemonMd.includes(token), `daemon.md missing ${token}`);
  }

  const readmeMd = readDoc("README.md");
  for (const token of [
    "wakeIdle: true",
    "Queue-Ahead",
    "t1",
    "t2",
    "stubToolResults",
    "thinkingEvaporation",
    "K=6",
    "context_guidance",
    "skeleton=true",
    "resolveSystemPrompt",
    "M9.7",
  ]) {
    assert.ok(readmeMd.includes(token), `README.md missing ${token}`);
  }
});

test("M103-C-3: core-axioms.json E3/E5 enforce parent-only routing & t1 quiet-idle exception and match DAEMON-PLAYBOOK.md byte-for-byte", () => {
  const locale = getBuildLocale();
  const coreRaw = readLocalizedDoc("daemon/meta-memory/core-axioms.json");
  const playbookRaw = readLocalizedDoc("daemon/meta-memory/DAEMON-PLAYBOOK.md");
  const parsed = JSON.parse(coreRaw) as { revision: string; axioms: CoreAxiom[] };

  assert.equal(parsed.revision, computeRevision(parsed.axioms), "core-axioms.json revision must match computeRevision(axioms)");
  const expectedPlaybook = renderPlaybookMarkdown(parsed.axioms);
  assert.ok(expectedPlaybook.length <= MAX_AXIOMS_RENDERED_CHARS);
  assert.equal(playbookRaw, expectedPlaybook, "DAEMON-PLAYBOOK.md must match renderPlaybookMarkdown(core-axioms.json) byte-for-byte");

  const e3 = parsed.axioms.find((a) => a.id === "E3");
  const e5 = parsed.axioms.find((a) => a.id === "E5");
  assert.ok(e3, "E3 axiom must exist");
  assert.ok(e5, "E5 axiom must exist");
  if (locale === "zh") {
    assert.match(e3!.remediation[0]!, /父节点[\s\S]*rootActor[\s\S]*绝不越级直催叶节点/);
    assert.match(e3!.remediation[0]!, /context_guidance/);
    assert.match(e3!.remediation[2]!, /t1 结单内务整备[\s\S]*安静回 idle/);
    assert.match(e5!.remediation[0]!, /父节点[\s\S]*绝不越级直催叶节点/);
  } else {
    assert.match(e3!.remediation[0]!, /parent[\s\S]*rootActor[\s\S]*never skipping directly to the leaf/i);
    assert.match(e3!.remediation[0]!, /context_guidance/);
    assert.match(e3!.remediation[2]!, /t1 closing housekeeping[\s\S]*quietly to idle/i);
    assert.match(e5!.remediation[0]!, /parent[\s\S]*never skipping directly to the leaf/i);
  }
  assert.ok(getMessages(locale).metaMemory.playbookTitle.length > 0);
});

test("M103-C-4: role-wide worker overlay without Pi-only bg_* tools keeps (worker, agy-cli) leak-free", () => {
  const dir = mkdtempSync(join(tmpdir(), "m103-overlay-clean-"));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "worker.md"),
      "## Synthetic Role Overlay\n\n- Model tiers: `example-provider/fast-free` (`high`), `example-provider/heavy-free` (`max`).\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "worker--agy-cli.md"),
      "## Synthetic CLI Overlay\n\n- CLI sandbox does not mount Pi-exclusive tools.\n",
      "utf8",
    );
    const composed = composeLeafPrompt("worker", "agy-cli", { profileDir: POLICY_DIR }, { overlaysDir: dir });
    assert.deepEqual(composed.overlays, ["worker--agy-cli.md"]);
    assert.equal(composed.content.includes("Synthetic Role Overlay"), false, "(worker, agy-cli) must isolate role-wide worker.md overlay");
    for (const piOnly of ["bg_run", "bg_stop", "bg_status", "compact_prepare", "compact_commit", "context_guidance", "stubToolResults", "K=6"]) {
      assert.equal(composed.content.includes(piOnly), false, `(worker, agy-cli) must not leak ${piOnly}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
