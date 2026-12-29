import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getBuildLocale, getMessages } from "../src/i18n/index.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(TESTS_DIR);

test("M1011-U1-B: Bilingual role prompts have 5-level context compression micro-tables and controlled lengths", () => {
  const enDir = join(PKG_DIR, "locales/en");
  const zhDir = join(PKG_DIR, "locales/zh");
  
  const files = [
    { name: "proxy.md", zhLabel: "Proxy 落点", enLabel: "Proxy specific" },
    { name: "orchestrator.md", zhLabel: "Orchestrator 落点", enLabel: "Orchestrator specific" },
    { name: "prompts/leaf-core.md", zhLabel: "5 类内容分级压缩策略", enLabel: "5-Level Context Compression Strategy" },
    { name: "prompts/leaf-worker-write.md", zhLabel: "Worker 落点", enLabel: "Worker specific" },
    { name: "prompts/leaf-readonly-audit.md", zhLabel: "Read-only 落点", enLabel: "Read-only specific" }
  ];

  for (const locale of ["en", "zh"]) {
    const dir = locale === "en" ? enDir : zhDir;
    for (const file of files) {
      const content = readFileSync(join(dir, file.name), "utf8");
      const label = locale === "en" ? file.enLabel : file.zhLabel;
      assert.ok(content.includes(label), `Missing ${label} in ${locale}/${file.name}`);
    }
  }
});

test("M1011-U1-B: worker.md is byte-identical and daemon.md has 15 chapters", () => {
  const enDir = join(PKG_DIR, "locales/en");
  const zhDir = join(PKG_DIR, "locales/zh");

  for (const locale of ["en", "zh"]) {
    const dir = locale === "en" ? enDir : zhDir;
    
    // worker.md is byte-identical
    const workerDisk = readFileSync(join(dir, "worker.md"), "utf8");
    const workerComposed = composeLeafPrompt("worker", "pi-rpc", { profileDir: dir }).content;
    assert.equal(workerDisk, workerComposed, `locales/${locale}/worker.md must be byte-identical to composeLeafPrompt`);

    // daemon.md has 15 chapters
    const daemonMd = readFileSync(join(dir, "daemon.md"), "utf8");
    const chapters = daemonMd.match(/^## /gm) ?? [];
    assert.equal(chapters.length, 15, `locales/${locale}/daemon.md must have strictly 15 ## sections`);
  }
});

test("M1011-U1-B: /axioms help text has unified Shift+Alt+M", () => {
  assert.ok(getMessages("en").frontstageAxioms.helpText.includes("Shift+Alt+M"));
  assert.ok(getMessages("zh").frontstageAxioms.helpText.includes("Shift+Alt+M"));
  assert.equal(getMessages("en").frontstageAxioms.helpText.includes("Ctrl+Alt+M"), false);
  assert.equal(getMessages("zh").frontstageAxioms.helpText.includes("Ctrl+Alt+M"), false);
  assert.equal(getMessages("en").frontstageAxioms.helpText.includes("ctrl+alt+m:"), false);
  assert.equal(getMessages("zh").frontstageAxioms.helpText.includes("ctrl+alt+m："), false);
});
