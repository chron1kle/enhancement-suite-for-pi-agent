import assert from "node:assert/strict";
import test from "node:test";
import {createDelegationModeSkeleton, MODULE_URL} from "../src/index.ts";

test("delegation-mode skeleton loads from the compiled build target", () => {
  assert.deepEqual(createDelegationModeSkeleton(), { name: "delegation-mode" });
  const target = process.env.PI_SUITE_BUILD_TARGET;
  assert.ok(target === "dist-dev" || target === "dist", `unexpected build target: ${target}`);
  assert.match(MODULE_URL, new RegExp(`[/\\\\]${target}[/\\\\]index\\.js$`));
});

test("test runner isolates delegation session directory and home profile", () => {
  assert.ok(process.env.PI_DELEGATION_SESSIONS_DIR, "PI_DELEGATION_SESSIONS_DIR must be set");
  assert.equal(process.env.PI_DELEGATION_IGNORE_HOME_PROFILE, "1");
});
