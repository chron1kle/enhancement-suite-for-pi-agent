import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { cleanTempDir, makeTempDir } from "./test-harness.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ENTRY = path.resolve(__dirname, "../src/index.ts");

describe("Pi SDK real extension discovery & loading", () => {
  it("loads cleanly via discoverAndLoadExtensions for independent root and disabled managed child", async () => {
    const tmp = makeTempDir("pi-branch-mem-sdk-");
    const prevEnabled = process.env.PI_BRANCH_MEMORY_ENABLED;
    const prevDisabled = process.env.PI_BRANCH_MEMORY_DISABLED;
    const prevLightMode = process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
    try {
      // 1. Independent foreground root session (no managed switches): full mode by default
      delete process.env.PI_BRANCH_MEMORY_ENABLED;
      delete process.env.PI_BRANCH_MEMORY_DISABLED;
      delete process.env.PI_BRANCH_MEMORY_LIGHT_MODE;

      const loadedMain = await discoverAndLoadExtensions([EXTENSION_ENTRY], tmp);
      assert.deepEqual(loadedMain.errors, []);
      assert.equal(loadedMain.extensions.length, 1);
      const extMain = loadedMain.extensions[0]!;
      assert.ok(extMain.tools.has("memory_query"));
      assert.ok(extMain.tools.has("handbook_update"));
      assert.ok(extMain.commands.has("handbook"));
      assert.equal(extMain.handlers.has("before_agent_start"), true);
      assert.equal(extMain.handlers.has("context"), true);
      assert.ok(extMain.markdownTransformer);
      assert.equal(extMain.markdownTransformer.messageTypes.has("assistant"), true);

      // 2. Managed child disabled via explicit capability switch -> completely silent bypass
      process.env.PI_BRANCH_MEMORY_ENABLED = "0";
      process.env.PI_BRANCH_MEMORY_LIGHT_MODE = "0";

      const loadedWorker = await discoverAndLoadExtensions([EXTENSION_ENTRY], tmp);
      assert.deepEqual(loadedWorker.errors, []);
      assert.equal(loadedWorker.extensions.length, 1);
      const extWorker = loadedWorker.extensions[0]!;
      assert.equal(extWorker.tools.size, 0);
      assert.equal(extWorker.commands.size, 0);
      assert.equal(extWorker.handlers.size, 0);
      assert.equal(extWorker.markdownTransformer, undefined);
    } finally {
      if (prevEnabled !== undefined) process.env.PI_BRANCH_MEMORY_ENABLED = prevEnabled;
      else delete process.env.PI_BRANCH_MEMORY_ENABLED;
      if (prevDisabled !== undefined) process.env.PI_BRANCH_MEMORY_DISABLED = prevDisabled;
      else delete process.env.PI_BRANCH_MEMORY_DISABLED;
      if (prevLightMode !== undefined) process.env.PI_BRANCH_MEMORY_LIGHT_MODE = prevLightMode;
      else delete process.env.PI_BRANCH_MEMORY_LIGHT_MODE;
      cleanTempDir(tmp);
    }
  });
});
