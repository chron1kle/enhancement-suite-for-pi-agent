import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBranchMemoryExtension, isBranchMemoryLightMode, shouldEnableBranchMemory } from "../src/index.ts";
import { createBranchMemoryHarness } from "./test-harness.ts";

describe("M10.7.1 pure capability enabling gate (zero role literals)", () => {
  it("quadrant 1: foreground independent root session defaults to full mode", () => {
    assert.equal(shouldEnableBranchMemory({}), true);
    assert.equal(isBranchMemoryLightMode({}, {}), false);
    const harness = createBranchMemoryHarness({ env: {} });
    assert.equal(harness.tools.has("memory_query"), true);
    assert.equal(harness.tools.has("handbook_update"), true);
    assert.equal(harness.commands.has("handbook"), true);
    assert.equal(harness.handlers.has("before_agent_start"), true);
  });

  it("quadrant 2: PI_BRANCH_MEMORY_ENABLED=1 enables full mode", () => {
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "1" }), true);
    const harness = createBranchMemoryHarness({ env: { PI_BRANCH_MEMORY_ENABLED: "1" } });
    assert.equal(harness.tools.has("memory_query"), true);
    assert.equal(harness.tools.has("handbook_update"), true);
    assert.equal(harness.commands.has("handbook"), true);
  });

  it("quadrant 3: ENABLED=0 + LIGHT_MODE=1 enables lightweight memory-only mode", async () => {
    const env = { PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "1" };
    assert.equal(isBranchMemoryLightMode({}, env), true);
    assert.equal(shouldEnableBranchMemory(env, isBranchMemoryLightMode({}, env)), true);
    const harness = createBranchMemoryHarness({ env });
    assert.equal(harness.tools.size, 1);
    assert.equal(harness.tools.has("memory_query"), true);
    assert.equal(harness.tools.has("handbook_update"), false);
    assert.equal(harness.commands.size, 0);
    assert.equal(await harness.emitEvent("before_agent_start", { systemPrompt: "BASE" }), undefined);
  });

  it("quadrant 4: ENABLED=0 + LIGHT_MODE=0 silently disables with zero registrations", () => {
    const env = { PI_BRANCH_MEMORY_ENABLED: "0", PI_BRANCH_MEMORY_LIGHT_MODE: "0" };
    assert.equal(isBranchMemoryLightMode({}, env), false);
    assert.equal(shouldEnableBranchMemory(env), false);
    const harness = createBranchMemoryHarness({ env });
    assert.equal(harness.tools.size, 0);
    assert.equal(harness.commands.size, 0);
    assert.equal(harness.handlers.size, 0);
    assert.equal(harness.markdownTransformers.length, 0);
  });

  it("DISABLED=1 overrides enabled/light switches and options", () => {
    const env = {
      PI_BRANCH_MEMORY_DISABLED: "1",
      PI_BRANCH_MEMORY_ENABLED: "1",
      PI_BRANCH_MEMORY_LIGHT_MODE: "1",
    };
    assert.equal(shouldEnableBranchMemory(env, true, { enabled: true }), false);
    const harness = createBranchMemoryHarness({ env });
    assert.equal(harness.tools.size, 0);
    assert.equal(harness.handlers.size, 0);
  });

  it("options.enabled / options.lightMode act as programmatic overrides with env precedence", () => {
    // Default lightMode parameter must consume the third `options` argument so direct
    // callers omitting the second parameter land on the intended capability branch.
    assert.equal(shouldEnableBranchMemory({}, undefined, { lightMode: true }), true);
    assert.equal(shouldEnableBranchMemory({}, undefined, { enabled: false }), false);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0" }, undefined, { lightMode: true }), true);
    assert.equal(shouldEnableBranchMemory({}, false, { enabled: false }), false);
    assert.equal(shouldEnableBranchMemory({}, false, { enabled: true }), true);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_ENABLED: "0" }, false, { enabled: true }), false);
    assert.equal(shouldEnableBranchMemory({ PI_BRANCH_MEMORY_LIGHT_MODE: "1" }, true, { enabled: false }), true);
    const tools: string[] = [];
    const piStub = {
      on: () => {},
      registerTool: (tool: { name: string }) => tools.push(tool.name),
      registerCommand: () => {},
      registerMarkdownTransformer: () => {},
    } as unknown as ExtensionAPI;
    createBranchMemoryExtension({ enabled: false, env: {} })(piStub);
    assert.deepEqual(tools, []);
  });
});
