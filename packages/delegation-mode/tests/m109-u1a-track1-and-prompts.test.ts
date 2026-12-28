import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildDelegationModePolicy } from "../src/index.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";

const POLICY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const readDoc = (name: string): string => readFileSync(join(POLICY_DIR, name), "utf8");

test("M10.9 U1-A Track 1 方案二: ModePolicy.isModelSelectable exposes paired *-web to leaf mixer for any role", () => {
  const policy = buildDelegationModePolicy({ profileDir: POLICY_DIR });
  try {
    const selectable = policy.isModelSelectable;
    assert.equal(typeof selectable, "function");
    // Generic synthetic paired *-web model: no private literals.
    const web = "example-provider/u1a-web";
    const studio = "example-provider/u1a-studio";
    const strategy = policy.modelStrategy as unknown as {
      updateErrorHandlingConfig?(cfg: any): void;
      getErrorHandlingConfig(): any;
    };
    strategy.updateErrorHandlingConfig?.({
      ...strategy.getErrorHandlingConfig(),
      webToStudioPairs: { [web]: studio },
    });
    for (const profile of ["proxy", "orchestrator", "daemon", "worker", "read-only"]) {
      assert.equal(
        selectable!({ profile, backend: "pi-rpc", modelId: web }),
        true,
        `${profile} must allow paired *-web in manual mixer`,
      );
    }
    assert.equal(selectable!({ profile: "worker", backend: "agy-cli", modelId: web }), false, "backend isolation intact");
  } finally {
    policy.dispose?.();
  }
});

test("M10.9 U1-A Gap 2: leaf-*.md governance division, read-only verify trimming, byte-exact worker.md and 15-chapter daemon.md", () => {
  const core = readDoc("prompts/leaf-core.md");
  const readonlyAudit = readDoc("prompts/leaf-readonly-audit.md");
  const workerWrite = readDoc("prompts/leaf-worker-write.md");
  const workerMd = readDoc("worker.md");

  for (const [label, doc] of [
    ["leaf-core.md", core],
    ["leaf-readonly-audit.md", readonlyAudit],
    ["leaf-worker-write.md", workerWrite],
  ] as const) {
    assert.ok(doc.includes("archiveTasks"), `${label} missing archiveTasks`);
    assert.ok(doc.includes("轻摘除"), `${label} missing tail light-stub guidance`);
    assert.ok(doc.includes("[Phase Status]"), `${label} missing [Phase Status]`);
    assert.ok(doc.includes("heavy=[...]"), `${label} missing heavy=[...]`);
    assert.ok(doc.includes("replacements"), `${label} missing replacements`);
  }
  assert.ok(workerWrite.includes("compact_commit({ archiveTasks })"));
  assert.ok(workerWrite.includes("compact_commit({ archiveTasks })"));
  assert.ok(workerWrite.includes("compact_commit({ stubToolResults: [{ tail: 1, ... }] })"));
  assert.ok(workerWrite.includes("stubToolResults"));
  assert.ok(readonlyAudit.includes("verify"), "read-only audit must guide trimming before verify");

  const composed = composeLeafPrompt("worker", "pi-rpc", { profileDir: POLICY_DIR });
  assert.equal(workerMd, composed.content, "worker.md must be byte-identical to composeLeafPrompt('worker','pi-rpc')");
  assert.equal((readDoc("daemon.md").match(/^## /gm) ?? []).length, 15, "daemon.md must stay 15 chapters");
});
