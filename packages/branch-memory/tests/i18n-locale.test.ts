import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { buildOfflineSummaryRequestMessage } from "../src/handbook-store.ts";
import { HANDBOOK_SECTIONS } from "../src/types.ts";
import { getBuildLocale, getMessages } from "../src/i18n/index.ts";

const PENDING = {
  interactionId: "int-0001",
  startEntryId: "e-1",
  endEntryId: "e-2",
  entryIds: ["e-1", "e-2"],
  createdAt: "2026-12-28T00:00:00.000Z",
  userIntent: "upgrade locale pipeline",
  toolsUsed: ["read"],
  filesTouched: ["scripts/build-dev.mjs"],
  summaryStatus: "pending" as const,
};

function textOf(msg: ReturnType<typeof buildOfflineSummaryRequestMessage>): string {
  const block = msg.content[0];
  return typeof block === "string" ? block : block && block.type === "text" ? block.text : "";
}

test("getBuildLocale reads ../locale.json and getMessages supports en/zh overrides", () => {
  const compiledLocalePath = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-dev", "locale.json");
  assert.ok(existsSync(compiledLocalePath), "build-dev must write dist-dev/locale.json");
  const expected = JSON.parse(readFileSync(compiledLocalePath, "utf8")).locale;
  assert.ok(expected === "en" || expected === "zh");
  assert.equal(getBuildLocale(), expected);
  assert.notEqual(getMessages("en").offlineSummaryTagBody, getMessages("zh").offlineSummaryTagBody);
  assert.equal(getMessages().offlineSummaryTagBody, getBuildLocale() === "zh" ? getMessages("zh").offlineSummaryTagBody : getMessages("en").offlineSummaryTagBody);
});

test("getBuildLocale falls back to PI_SUITE_LOCALE (validated) and then en when locale.json is absent", () => {
  const distI18n = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-dev", "i18n");
  const tmp = mkdtempSync(join(tmpdir(), "pi-bm-i18n-fallback-"));
  try {
    for (const file of ["index.js", "en.js", "zh.js", "types.js"]) {
      copyFileSync(join(distI18n, file), join(tmp, file));
    }
    const script = `import { getBuildLocale } from ${JSON.stringify(pathToFileURL(join(tmp, "index.js")).href)}; console.log(getBuildLocale());`;
    for (const [envLocale, expected] of [["zh", "zh"], ["en", "en"], ["invalid", "en"], [undefined, "en"]]) {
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

test("<interaction_summary> guidance is localized while protocol markers stay invariant", () => {
  for (const locale of ["en", "zh"] as const) {
    const msg = buildOfflineSummaryRequestMessage(PENDING, 1000);
    const text = textOf(msg);
    assert.equal(msg.timestamp, 1000);
    assert.match(text, /^\[Offline Memory Summary Request\]\n/);
    assert.match(text, /<interaction_summary id="int-0001">.+<\/interaction_summary>$/);
    assert.equal(text.includes(getMessages(locale).offlineSummaryTagBody), locale === getBuildLocale());
  }
  assert.match(textOf(buildOfflineSummaryRequestMessage(PENDING)), /120-300 char|120~300字/);
  assert.equal(getMessages("en").offlineSummaryHeader, "[Offline Memory Summary Request]");
  assert.equal(getMessages("zh").offlineSummaryHeader, "[Offline Memory Summary Request]");
});

test("HANDBOOK_SECTIONS six English titles remain 100% invariant", () => {
  assert.deepEqual([...HANDBOOK_SECTIONS], [
    "Tacit Conventions",
    "Active Decisions",
    "Exploration Trail",
    "Open / Suspended Questions",
    "Amended by user",
    "Scheduling Policy",
  ]);
});
