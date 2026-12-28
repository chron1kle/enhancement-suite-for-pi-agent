import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import type { UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  analyzeBranch,
  HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX,
  isT1HousekeepingPreparation,
  PHASE_REPLACEMENT_LABEL_PREFIX,
  PHASE_STATUS_HUD_PREFIX,
  STAGE2_TOOL_GATE_REASON,
  SYNTHETIC_USER_HEADER_PATTERNS,
  SYNTHETIC_USER_PREFIXES,
} from "../src/index.ts";
import { SELF_PHASE_STATE_CUSTOM_TYPE } from "../src/phase-control.ts";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";

function makeUser(text: string, ts = Date.now()): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: ts };
}

test("getBuildLocale reads ../locale.json and getMessages supports en/zh overrides", () => {
  const compiledLocalePath = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-dev", "locale.json");
  assert.ok(existsSync(compiledLocalePath), "build-dev must write dist-dev/locale.json");
  const expected = JSON.parse(readFileSync(compiledLocalePath, "utf8")).locale;
  assert.ok(expected === "en" || expected === "zh");
  assert.equal(getBuildLocale(), expected);

  const en = getMessages("en");
  const zh = getMessages("zh");
  assert.equal(getMessages().helpText, getBuildLocale() === "zh" ? zh.helpText : en.helpText);
  assert.notEqual(en.outlineHousekeepingItem, zh.outlineHousekeepingItem);
  assert.match(zh.outlineHousekeepingItem, /结单内务整备/);
  assert.match(en.outlineHousekeepingItem, /Settlement housekeeping/i);
});

test("getBuildLocale falls back to PI_SUITE_LOCALE (validated) and then en when locale.json is absent", () => {
  const distI18n = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-dev", "i18n");
  const tmp = mkdtempSync(join(tmpdir(), "pi-sc-i18n-fallback-"));
  try {
    for (const file of ["index.js", "en.js", "zh.js", "types.js"]) {
      copyFileSync(join(distI18n, file), join(tmp, file));
    }
    assert.equal(existsSync(join(tmp, "locale.json")), false);
    const script = `import { getBuildLocale } from ${JSON.stringify(pathToFileURL(join(tmp, "index.js")).href)}; console.log(getBuildLocale());`;
    for (const [envLocale, expected] of [["zh", "zh"], ["en", "en"], ["fr", "en"], [undefined, "en"]]) {
      const env = { ...process.env };
      if (envLocale === undefined) delete env.PI_SUITE_LOCALE;
      else env.PI_SUITE_LOCALE = envLocale;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: tmp,
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), expected);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("protocol invariants remain untranslated across en and zh message bundles", () => {
  for (const locale of ["en", "zh"] as const) {
    const msg = getMessages(locale);
    const blob = JSON.stringify(msg);
    for (const marker of [
      "[PROTECTED - DO NOT SELECT]",
      "[ANCHOR]",
      "[TASK-PROMPT]",
      "[FOLDED a..b]",
      "[Self-Compaction Brief]",
      "[atomicSpan: start..end]",
    ]) {
      assert.ok(blob.includes(marker), `${locale} must preserve protocol marker ${marker}`);
    }
  }
  const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const sourceBlob = ["outline.ts", "fold-engine.ts", "phase-control.ts", "tool-retention.ts", "index.ts"]
    .map((file) => readFileSync(join(srcRoot, file), "utf8"))
    .join("\n");
  for (const marker of [
    "[Working Memory]",
    "[Compacted Context Block:",
    "[Phase Status]",
    "[Self-Compaction Brief]",
    "[后台任务完成]",
  ]) {
    assert.ok(sourceBlob.includes(marker), `source must preserve protocol marker ${marker}`);
  }
  assert.ok(SYNTHETIC_USER_PREFIXES.includes("[后台任务完成]"));
  assert.ok(SYNTHETIC_USER_HEADER_PATTERNS.length > 0);
  assert.equal(HOUSEKEEPING_CONTEXT_GUIDANCE_PREFIX, "[Housekeeping Context Guidance");
  assert.equal(PHASE_STATUS_HUD_PREFIX, "[Phase Status");
  assert.equal(PHASE_REPLACEMENT_LABEL_PREFIX, "phase-replacement:");
  assert.equal(SELF_PHASE_STATE_CUSTOM_TYPE, "self-phase-state");
  assert.match(STAGE2_TOOL_GATE_REASON, /compact_commit/);
});

test("outline housekeeping semantics regex is a bilingual union (additive only)", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(makeUser("[Task #T-1] Regular work", 1000));
  const regular = analyzeBranch(sm);
  assert.equal(isT1HousekeepingPreparation(regular, null), false);
  for (const text of [
    "结单内务整备",
    "静默内务清理",
    "settlement housekeeping",
    "silent housekeeping",
    "t1 housekeeping prep",
  ]) {
    assert.equal(
      isT1HousekeepingPreparation(regular, { induction: text }),
      true,
      `expected t1 housekeeping semantics for "${text}"`,
    );
  }
  assert.equal(
    isT1HousekeepingPreparation(regular, { induction: "housekeeping of old logs" }),
    false,
    "generic English housekeeping must not trigger t1 semantics",
  );
});

test("tree-analysis key-decision regex recognizes both Chinese and English decision/red-line cues", () => {
  for (const [text, expected] of [
    ["请务必遵守最终裁决", "task-instruction"],
    ["hard constraint: do not modify", "task-instruction"],
    ["final ruling: keep this boundary", "task-instruction"],
    ["red line: never translate protocol markers", "task-instruction"],
    ["non-negotiable critical constraint", "task-instruction"],
    [" routine unrelated note about lunch ", undefined],
  ] as const) {
    const sm = SessionManager.inMemory();
    sm.appendMessage(makeUser("[Task #T-2] Main task", 1000));
    sm.appendMessage(makeUser(text, 1001));
    const analysis = analyzeBranch(sm);
    const target = analysis.slots.find((s) => s.entry.type === "message" && s.entry.message.role === "user" && String((s.entry.message.content as Array<{ text?: string }>)[0]?.text) === text);
    assert.equal(target?.anchorKind, expected, `unexpected anchorKind for "${text}"`);
  }
});
