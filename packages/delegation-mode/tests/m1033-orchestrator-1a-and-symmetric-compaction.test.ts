import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildDelegationModePolicy, type IpcAction, type TopologyPolicySpec } from "../src/index.ts";
import { assertLeafControlToolsAllowed } from "../../intersession-bridge/src/capability-book.ts";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = dirname(TESTS_DIR);
const readDoc = (rel: string): string => readFileSync(join(POLICY_DIR, rel), "utf8");

function readPolicyConfig(): {
  topology: TopologyPolicySpec & {
    profiles: Record<string, { tools: string[]; canSpawnChildren?: boolean; controlPlane?: boolean }>;
  };
  examples?: unknown;
} {
  return JSON.parse(readDoc("policy.config.json")) as {
    topology: TopologyPolicySpec & {
      profiles: Record<string, { tools: string[]; canSpawnChildren?: boolean; controlPlane?: boolean }>;
    };
  };
}

test("M1033-DM-1: orchestrator 1A control plane physically has no edit/write, retains read/bash; topology quota is 24", () => {
  const config = readPolicyConfig();
  const orch = config.topology.profiles.orchestrator!;
  assert.deepEqual(
    orch.tools.filter((tool) => tool === "edit" || tool === "write"),
    [],
    "orchestrator.tools must physically omit edit and write",
  );
  assert.ok(orch.tools.includes("read"), "orchestrator keeps read");
  assert.ok(orch.tools.includes("bash"), "orchestrator keeps bash");
  assert.ok(orch.tools.includes("context_guidance"), "orchestrator keeps context_guidance");
  assert.ok(orch.tools.includes("session_report"), "orchestrator keeps session_report");
  assert.equal(orch.canSpawnChildren, true);
  assert.equal(orch.controlPlane, true);
  assert.equal(config.topology.maxTotalWorkers, 24, "active online slot quota must be 24");
  assert.equal(config.topology.leafIdleSuspendMs, 180000, "leafIdleSuspendMs defaults to 3m");

  const built = buildDelegationModePolicy({ policyConfigPath: join(POLICY_DIR, "policy.config.json") });
  assert.equal(built.topology.maxTotalWorkers, 24);
  assert.equal(built.topology.leafIdleSuspendMs, 180000);
  assert.equal(built.topology.profiles.orchestrator?.tools.includes("edit"), false);
  assert.equal(built.topology.profiles.orchestrator?.tools.includes("write"), false);
  assert.ok(built.topology.profiles.orchestrator?.tools.includes("read"));
  assert.ok(built.topology.profiles.orchestrator?.tools.includes("bash"));

  const standard = JSON.parse(readDoc("examples/profile.standard.json")) as {
    topologyOverrides?: { maxTotalWorkers?: number };
  };
  assert.equal(standard.topologyOverrides?.maxTotalWorkers, 24, "example profile must align to 24 slots");
  assert.equal(
    (standard.topologyOverrides as Record<string, unknown> | undefined)?.["profiles"],
    undefined,
    "example profile must not override orchestrator write tools",
  );
});

test("M1033-DM-2: orchestrator.md enforces 1A vs first-line boundary, three exit governance modes, 24 slots & idle_timeout", () => {
  const doc = readDoc("orchestrator.md");
  assert.equal(doc.includes("修改一行配置开关"), false, "legacy 'modify one config line' wording must be removed");
  for (const token of [
    "1A 控制面",
    "物理上不挂载 `edit` / `write`",
    "只读核验",
    "全量测试套件",
    "三类出口主动治理纪律",
    "maxTotalWorkers = 24",
    "leafIdleSuspendMs",
    "suspendReason: \"idle_timeout\"",
    "suspendReason: \"manual\"",
    "discard",
    "24 活跃配额上限",
    "对称双时点",
  ]) {
    assert.ok(doc.includes(token), `orchestrator.md missing ${token}`);
  }
  for (const pattern of [/\bproxy\b/i, /\bCEO\b/i, /\bwatch\b/i]) {
    assert.equal(pattern.test(doc), false, `orchestrator.md leaked ${pattern}`);
  }
});

test("M1033-DM-3: declared IpcAction & CONTROL_PLANE_TOOLS align context_guidance / session_report", () => {
  const delegationIndex = readDoc("src/index.ts");
  const ipcActionDecl = /export type IpcAction\s*=(["\s\S]*?);/.exec(delegationIndex)?.[1];
  assert.ok(ipcActionDecl, "IpcAction type declaration must exist in delegation-mode/src/index.ts");
  for (const action of ["context_guidance", "session_report"] as const) {
    assert.match(ipcActionDecl, new RegExp(`"${action}"`), `IpcAction must declare "${action}"`);
    const typed: IpcAction = action;
    assert.equal(typed, action);
  }
  const capabilityBook = readFileSync(
    join(POLICY_DIR, "..", "intersession-bridge", "src", "capability-book.ts"),
    "utf8",
  );
  const controlPlaneDecl = /const CONTROL_PLANE_TOOLS = new Set\(\[([\s\S]*?)\]\);/.exec(capabilityBook)?.[1];
  assert.ok(controlPlaneDecl, "CONTROL_PLANE_TOOLS must exist in intersession-bridge/src/capability-book.ts");
  assert.match(controlPlaneDecl, /"context_guidance"/, "CONTROL_PLANE_TOOLS must include context_guidance");
  const leafPolicy = readPolicyConfig().topology.profiles["worker"]!;
  assert.doesNotThrow(() => assertLeafControlToolsAllowed("worker", ["read", "bash"], leafPolicy));
  assert.throws(
    () => assertLeafControlToolsAllowed("worker", ["read", "context_guidance"], leafPolicy),
    /cannot be granted control-plane tools.*context_guidance/,
    "context_guidance must be classified as a control-plane tool",
  );
});

test("M1033-DM-4: proxy.md / orchestrator.md / README.md align symmetric proxy -> orchestrator t1/t2/tail-stub & 24 slots", () => {
  const proxyMd = readDoc("proxy.md");
  const orchestratorMd = readDoc("orchestrator.md");
  const readmeMd = readDoc("README.md");
  const workerMd = readDoc("worker.md");

  for (const token of [
    "proxy → orchestrator",
    "context_guidance({ worker, wakeIdle: true, disposable, retain, note })",
    "至少填一项",
    "t1",
    "t2",
    "stubToolResults",
    "thinkingEvaporation",
    "K=6",
    "maxTotalWorkers = 24",
    "leafIdleSuspendMs",
    "suspendReason: \"manual\" | \"lifecycle\" | \"idle_timeout\"",
  ]) {
    assert.ok(proxyMd.includes(token), `proxy.md missing ${token}`);
  }

  for (const token of [
    "t1 结单内务整备",
    "t2 接单航向裁剪",
    "stubToolResults",
    "thinkingEvaporation",
    "K=6",
    "disposable",
    "retain",
    "worker.md",
    "idle_timeout",
  ]) {
    assert.ok(orchestratorMd.includes(token), `orchestrator.md missing ${token}`);
  }

  for (const token of [
    "proxy → orchestrator",
    "wakeIdle: true",
    "stubToolResults",
    "thinkingEvaporation",
    "K=6",
    "maxTotalWorkers = 24",
    "leafIdleSuspendMs",
    "suspendReason: \"manual\" | \"lifecycle\" | \"idle_timeout\"",
    "idleSuspended",
  ]) {
    assert.ok(readmeMd.includes(token), `README.md missing ${token}`);
  }

  const daemonMd = readDoc("daemon.md");
  for (const token of [
    "proxy → orchestrator",
    "disposable",
    "retain",
    "note",
    "至少填一项",
    "maxTotalWorkers = 24",
    "leafIdleSuspendMs",
    "suspendReason: \"manual\" | \"lifecycle\" | \"idle_timeout\"",
  ]) {
    assert.ok(daemonMd.includes(token), `daemon.md missing ${token}`);
  }

  // Mirror consistency on M10.3 dual-timepoint & tail light-stub contracts with worker.md.
  for (const token of [
    "t1 结单内务整备",
    "t2 接单航向裁剪",
    "stubToolResults",
    "thinkingEvaporation",
    "K=6",
    "context_guidance",
  ]) {
    assert.ok(workerMd.includes(token), `worker.md mirror missing ${token}`);
    assert.ok(orchestratorMd.includes(token), `orchestrator.md mirror missing ${token}`);
  }
});

test("M1033-DM-5: zero private goods scan across delegation-mode & intersession-bridge changed sources, configs and docs", () => {
  const forbidden = [
    /WorkBuddy\//i,
    /Gemini-web2api\//i,
    /D:\/workspace\/my-notebook/i,
    /C:\/Users\/Lenovo/i,
    new RegExp("mcp__" + "psil__", "i"),
  ];
  const files = [
    "policy.config.json",
    "orchestrator.md",
    "proxy.md",
    "README.md",
    "daemon.md",
    "worker.md",
    "examples/profile.standard.json",
    "src/index.ts",
    "tests/m1033-orchestrator-1a-and-symmetric-compaction.test.ts",
    "../intersession-bridge/src/capability-book.ts",
    "../intersession-bridge/src/index.ts",
    "../intersession-bridge/src/spi.ts",
    "../intersession-bridge/src/state.ts",
    "../intersession-bridge/src/topology.ts",
    "../intersession-bridge/src/types.ts",
    "../intersession-bridge/src/worker-manager.ts",
    "../intersession-bridge/tests/m1033-slots-idle-suspend-and-autowake.test.ts",
  ];
  for (const rel of files) {
    const content = readDoc(rel);
    for (const pattern of forbidden) {
      assert.equal(pattern.test(content), false, `${rel} leaked private pattern ${pattern}`);
    }
  }
});
