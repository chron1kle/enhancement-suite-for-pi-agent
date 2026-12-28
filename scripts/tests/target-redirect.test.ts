import assert from "node:assert/strict";
import test from "node:test";
import { PACKAGES } from "../lib.mjs";

const target = process.env.PI_SUITE_BUILD_TARGET;

test("ESM loader redirects package src imports to the compiled target module", async () => {
  assert.ok(target === "dist-dev" || target === "dist", `unexpected target: ${target}`);
  for (const pkg of PACKAGES) {
    const resolved = import.meta.resolve(`../../packages/${pkg}/src/index.ts`);
    assert.match(
      resolved,
      new RegExp(`[/\\\\]packages[/\\\\]${pkg}[/\\\\]${target}[/\\\\]index\\.js$`),
      `expected ${pkg} to resolve into ${target}`,
    );
    const mod = await import(`../../packages/${pkg}/src/index.ts`);
    assert.equal(typeof mod.default, "function", `expected ${pkg} default export to be an extension function`);
  }
});

test("isolated test environment is enforced", () => {
  assert.ok(process.env.PI_DELEGATION_SESSIONS_DIR, "PI_DELEGATION_SESSIONS_DIR must be set");
  assert.equal(process.env.PI_DELEGATION_IGNORE_HOME_PROFILE, "1");
  assert.equal(process.env.PI_SUITE_BUILD_TARGET, target);
});
