import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildDelegationModePolicy } from "../src/index.ts";
import { composeLeafPrompt } from "../src/prompt-composer.ts";

const POLICY_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const readDoc = (name: string): string => readFileSync(join(POLICY_DIR, name), "utf8");
const readPolicy = (): Record<string, any> => JSON.parse(readDoc("policy.config.json"));

test("M107-POLICY: capability flags & tool whitelists for light-mode leaves, zero frontstage phase state machine", () => {
  const raw = readPolicy();
  assert.equal(raw.frontstageTools.includes("phase_transition"), false, "frontstage must never enable phase_transition");
  assert.ok(raw.frontstageTools.includes("compact_prepare"));
  assert.ok(raw.frontstageTools.includes("compact_commit"));
  assert.ok(raw.frontstageTools.includes("handbook_update"));

  for (const profile of ["worker", "read-only"] as const) {
    const spec = raw.topology.profiles[profile];
    assert.equal(spec.branchMemoryLight, true, `${profile}.branchMemoryLight`);
    assert.equal(spec.contextPhaseControl, true, `${profile}.contextPhaseControl`);
    assert.ok(spec.tools.includes("memory_query"), `${profile} must allow memory_query`);
    assert.ok(spec.tools.includes("phase_transition"), `${profile} must allow phase_transition`);
    assert.equal(spec.tools.includes("handbook_update"), false, `${profile} must never allow handbook_update`);
  }

  assert.equal(raw.topology.profiles.orchestrator.branchMemoryLight, undefined);
  assert.equal(raw.topology.profiles.orchestrator.branchMemoryEnabled, true, "orchestrator must declare full branch-memory");
  assert.equal(raw.topology.profiles.orchestrator.contextPhaseControl, undefined);
  assert.equal(raw.topology.profiles.orchestrator.tools.includes("phase_transition"), false);
  assert.ok(raw.topology.profiles.orchestrator.tools.includes("handbook_update"));

  assert.equal(raw.topology.profiles.daemon.branchMemoryLight, undefined);
  assert.equal(raw.topology.profiles.daemon.branchMemoryEnabled, false, "daemon must explicitly disable branch-memory");
  assert.equal(raw.topology.profiles.daemon.contextPhaseControl, undefined);
  assert.equal(raw.topology.profiles.daemon.tools.includes("phase_transition"), false);
  assert.equal(raw.topology.profiles.daemon.tools.includes("memory_query"), false);

  // ProfilePolicySpec declares the capability fields and buildDelegationModePolicy clones
  // them verbatim instead of dropping or hardcoding role literals in TS runtime code.
  const built = buildDelegationModePolicy({ policyConfigPath: join(POLICY_DIR, "policy.config.json") });
  for (const profile of ["worker", "read-only"] as const) {
    assert.equal(built.topology.profiles[profile]?.branchMemoryLight, true);
    assert.equal(built.topology.profiles[profile]?.branchMemoryEnabled, undefined);
    assert.equal(built.topology.profiles[profile]?.contextPhaseControl, true);
  }
  assert.equal(built.topology.profiles.orchestrator?.branchMemoryEnabled, true);
  assert.equal(built.topology.profiles.orchestrator?.branchMemoryLight, undefined);
  assert.equal(built.topology.profiles.orchestrator?.contextPhaseControl, undefined);
  assert.equal(built.topology.profiles.daemon?.branchMemoryEnabled, false);
  assert.equal(built.topology.profiles.daemon?.branchMemoryLight, undefined);
  assert.equal(built.topology.profiles.daemon?.contextPhaseControl, undefined);
});

test("M107-MIRROR: worker.md byte-identical to composeLeafPrompt('worker','pi-rpc') and daemon.md stays 15 chapters", () => {
  const composed = composeLeafPrompt("worker", "pi-rpc", { profileDir: POLICY_DIR });
  assert.deepEqual(composed.blocks, ["core", "workerWrite", "piRpcRuntime", "tailHandbook"]);
  assert.equal(readDoc("worker.md"), composed.content, "worker.md must be byte-identical");
  assert.equal((readDoc("daemon.md").match(/^## /gm) ?? []).length, 15, "daemon.md must keep exactly 15 chapters");
  assert.equal(
    /delegation|proxy|orchestrator|subworker|harness|pi-rpc|agy-cli|ipc|topology|subtree|委派|编排|子任务|拓扑|控制面|通信桥/i.test(
      readDoc("worker.md"),
    ),
    false,
    "worker.md must keep zero delegation-protocol leakage",
  );
});

test("M107-TRACK1: unit-task checklist lifecycle, inseparability rationale and 1-round [SPLIT_CHALLENGE] final ruling", () => {
  const orch = readDoc("orchestrator.md");
  const proxy = readDoc("proxy.md");
  const core = readDoc("prompts/leaf-core.md");
  for (const token of [
    "活体单元任务清单",
    "HANDBOOK.md",
    "保留不删",
    "全新宏任务",
    "紧耦合返工",
    "compact_commit({ archiveTasks })",
    "unitRationale",
    "信息闭包 + 验收闭包",
    "[SPLIT_CHALLENGE]",
    "taskKind",
    "file:line",
    "终裁权",
    "单任务限 1 轮",
    "单文件/单点只读微单从简",
  ]) {
    assert.ok(orch.includes(token), `orchestrator.md missing ${token}`);
  }
  for (const token of [
    "taskKind: \"macro\"",
    "taskKind: \"rework\"",
    "[SPLIT_CHALLENGE]",
    "终裁",
    "/enhanced-compact",
    "pseudo-compact",
    "compact_prepare",
    "compact_commit",
    "不启用叶节点三态状态机",
  ]) {
    assert.ok(proxy.includes(token), `proxy.md missing ${token}`);
  }
  for (const token of [
    "[SPLIT_CHALLENGE]",
    "file:line",
    "单任务限 1 轮",
    "第 2 轮",
    "终裁权",
    "信息闭包 + 验收闭包",
    "单文件/单点只读微单从简",
  ]) {
    assert.ok(core.includes(token), `leaf-core.md missing ${token}`);
  }
});

test("M107-TRACK2-4: light memory, three-phase #1..#N substitution main path and fallback-only two-step compaction", () => {
  const writeBlock = readDoc("prompts/leaf-worker-write.md");
  const runtime = readDoc("prompts/leaf-pi-rpc-runtime.md");
  const workerMd = readDoc("worker.md");
  for (const doc of [writeBlock, runtime, workerMd]) {
    for (const token of [
      "branch-memory",
      "分支级背景手册",
      "handbook_update",
      "memory_query",
      "reflect_plan",
      "execute",
      "verify",
      "phase_transition",
      "#1..#N",
      "应急兜底",
    ]) {
      assert.ok(doc.includes(token), `leaf prompt missing ${token}`);
    }
  }
  for (const token of [
    "index",
    "range",
    "search",
    "get",
    "≤5 条",
    "int-*",
    "entryId",
    "execute -> reflect_plan",
    "verify -> execute",
    "verify -> reflect_plan",
    "ephemeral 状态 HUD",
    "最后更新时间戳",
    "流逝时长",
    "经过轮次",
    "phase_transition({ phase, reason?, replacements?: [{ startNode, endNode, summary? }] })",
    "互不重叠",
    "客观操作简录",
    "单向连续递增编号",
    "compact_prepare",
    "compact_commit",
    "不再作为叶节点日常上下文治理首选",
  ]) {
    assert.ok(runtime.includes(token), `leaf-pi-rpc-runtime.md missing ${token}`);
  }
  assert.equal(workerMd.includes("[Branch Handbook]"), false, "worker.md must not mount a handbook");
  assert.equal(workerMd.includes("pi-rpc"), false, "worker.md must not leak backend literal");
});
