import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { ROOT } from "../lib.mjs";

const BUNDLE_DIR = join(ROOT, "bundle");
const EXPECTED_PACKAGES = [
  "intersession-bridge",
  "delegation-mode",
  "enhanced-tree",
  "branch-memory",
  "self-compaction",
] as const;

function collectEntries(dir: string, base = dir): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = full.slice(base.length + 1).split(sep).join("/");
    if (entry.isDirectory()) {
      dirs.push(rel);
      const sub = collectEntries(full, base);
      files.push(...sub.files);
      dirs.push(...sub.dirs);
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return { files, dirs };
}

function normPath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

test("bundle/ single-directory static assets and hygiene", () => {
  assert.ok(existsSync(BUNDLE_DIR), "bundle/ directory must exist (run npm run build:bundle)");

  const requiredAssets = [
    "package.json",
    "LICENSE",
    "delegation-mode/dist/policy.config.json",
    "delegation-mode/dist/prompts",
    "delegation-mode/dist/daemon/meta-memory/core-axioms.json",
    "delegation-mode/dist/daemon/meta-memory/cases.json",
    "delegation-mode/dist/daemon/meta-memory/DAEMON-PLAYBOOK.md",
    "enhanced-tree/dist/prune-cli.js",
    ...EXPECTED_PACKAGES.map((pkg) => `${pkg}/dist/index.js`),
    ...EXPECTED_PACKAGES.map((pkg) => `${pkg}/dist/locale.json`),
  ];
  for (const rel of requiredAssets) {
    assert.ok(existsSync(join(BUNDLE_DIR, rel)), `missing required bundle asset: bundle/${rel}`);
  }

  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const bundlePkg = JSON.parse(readFileSync(join(BUNDLE_DIR, "package.json"), "utf8"));
  assert.equal(bundlePkg.version, "0.10.2", "bundle/package.json version must be 0.10.2");
  assert.equal(bundlePkg.version, rootPkg.version, "bundle version must match root package.json");
  assert.ok(
    bundlePkg.piSuiteLocale === "en" || bundlePkg.piSuiteLocale === "zh",
    `bundle/package.json piSuiteLocale must be en|zh (got ${String(bundlePkg.piSuiteLocale)})`,
  );
  for (const pkg of EXPECTED_PACKAGES) {
    const localeMeta = JSON.parse(readFileSync(join(BUNDLE_DIR, pkg, "dist", "locale.json"), "utf8"));
    assert.equal(
      localeMeta.locale,
      bundlePkg.piSuiteLocale,
      `bundle/${pkg}/dist/locale.json must match bundle piSuiteLocale`,
    );
  }

  const { files, dirs } = collectEntries(BUNDLE_DIR);
  const buildMetaFiles = files.filter((f) => f === ".build-meta.json" || f.endsWith("/.build-meta.json"));
  assert.deepEqual(buildMetaFiles, [], `bundle/ must not contain .build-meta.json: ${buildMetaFiles.join(", ")}`);

  const stateDirs = dirs.filter(
    (d) => d === "state" || d.endsWith("/state") || d === "sessions" || d.endsWith("/sessions"),
  );
  assert.deepEqual(stateDirs, [], `bundle/ must not contain runtime state/sessions dirs: ${stateDirs.join(", ")}`);

  const runtimeFiles = files.filter(
    (f) => f === "runtime-state.json" || f.endsWith("/runtime-state.json") || f.endsWith(".jsonl"),
  );
  assert.deepEqual(runtimeFiles, [], `bundle/ must not contain runtime state files: ${runtimeFiles.join(", ")}`);

  const localesDirs = dirs.filter((d) => d === "locales" || d.endsWith("/locales"));
  assert.deepEqual(localesDirs, [], `bundle/ must not contain redundant locales/ dirs: ${localesDirs.join(", ")}`);
});

test("discoverAndLoadExtensions loads all 5 extensions cleanly from bundle/", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-bundle-load-test-"));
  const cwd = join(tempRoot, "cwd");
  const agentDir = join(tempRoot, "agent");
  const sessionsDir = join(tempRoot, "sessions");
  const savedEnv = new Map<string, string | undefined>();

  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith("PI_DELEGATION_") ||
      key.startsWith("PI_BRIDGE_") ||
      key === "PI_BRANCH_MEMORY_ENABLED" ||
      key === "PI_BRANCH_MEMORY_LIGHT_MODE" ||
      key === "PI_BRANCH_MEMORY_DISABLED" ||
      key === "PI_CONTEXT_PHASE_CONTROL"
    ) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.env.PI_DELEGATION_SESSIONS_DIR = sessionsDir;
  process.env.PI_DELEGATION_IGNORE_HOME_PROFILE = "1";
  process.env.PI_BRANCH_MEMORY_ENABLED = "1";

  try {
    const result = await discoverAndLoadExtensions([BUNDLE_DIR], cwd, agentDir);

    assert.equal(
      result.errors.length,
      0,
      `expected zero extension load errors, got: ${JSON.stringify(result.errors)}`,
    );
    assert.equal(
      result.extensions.length,
      5,
      `expected 5 loaded extensions, got ${result.extensions.length}: ${result.extensions.map((e) => e.path).join(", ")}`,
    );

    const actualPaths = result.extensions.map((ext) => normPath(ext.path));
    for (const pkg of EXPECTED_PACKAGES) {
      const expected = normPath(join(BUNDLE_DIR, pkg, "dist", "index.js"));
      assert.ok(actualPaths.includes(expected), `missing loaded extension path: ${expected}`);
    }

    const byPkg = new Map<string, (typeof result.extensions)[number]>();
    for (const ext of result.extensions) {
      for (const pkg of EXPECTED_PACKAGES) {
        if (normPath(ext.path) === normPath(join(BUNDLE_DIR, pkg, "dist", "index.js"))) {
          byPkg.set(pkg, ext);
        }
      }
    }

    // Verify tool, command, and event registration surfaces across all 5 extensions.
    const seenTools = new Set<string>();
    const seenCommands = new Set<string>();
    for (const pkg of EXPECTED_PACKAGES) {
      const ext = byPkg.get(pkg);
      assert.ok(ext, `missing extension record for ${pkg}`);
      const toolNames = [...ext.tools.keys()];
      const commandNames = [...ext.commands.keys()];
      const handlerCount = ext.handlers.size;
      assert.ok(
        toolNames.length + commandNames.length + handlerCount > 0,
        `${pkg} registered no tools, commands, or event handlers`,
      );
      for (const t of toolNames) {
        assert.ok(!seenTools.has(t), `duplicate tool registration across bundle: ${t}`);
        seenTools.add(t);
      }
      for (const c of commandNames) {
        assert.ok(!seenCommands.has(c), `duplicate command registration across bundle: ${c}`);
        seenCommands.add(c);
      }
    }

    // Spot-check key public commands & tools.
    assert.ok(seenCommands.has("delegation"), "missing /delegation command");
    assert.ok(seenCommands.has("axioms"), "missing /axioms command");
    assert.ok(seenCommands.has("enhanced-tree"), "missing /enhanced-tree command");
    assert.ok(seenCommands.has("handbook"), "missing /handbook command");
    assert.ok(seenTools.has("delegate_task"), "missing delegate_task tool");
    assert.ok(seenTools.has("memory_query"), "missing memory_query tool");
    assert.ok(seenTools.has("compact_prepare"), "missing compact_prepare tool");
    assert.ok(seenTools.has("compact_commit"), "missing compact_commit tool");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (
        key.startsWith("PI_DELEGATION_") ||
        key.startsWith("PI_BRIDGE_") ||
        key === "PI_BRANCH_MEMORY_ENABLED" ||
        key === "PI_BRANCH_MEMORY_LIGHT_MODE" ||
        key === "PI_BRANCH_MEMORY_DISABLED" ||
        key === "PI_CONTEXT_PHASE_CONTROL"
      ) {
        delete process.env[key];
      }
    }
    for (const [key, value] of savedEnv) {
      if (value !== undefined) process.env[key] = value;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
