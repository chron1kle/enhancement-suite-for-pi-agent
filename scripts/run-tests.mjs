import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PACKAGES, PACKAGES_DIR, ROOT, readJson } from "./lib.mjs";

function parseArgs(argv) {
  let target;
  const packageFilters = [];
  for (const arg of argv) {
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (arg.startsWith("--package=")) {
      packageFilters.push(arg.slice("--package=".length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (target !== "dist-dev" && target !== "dist") {
    throw new Error(`expected --target=dist-dev|dist (got ${String(target)})`);
  }
  return { target, packageFilters };
}

const { target, packageFilters } = parseArgs(process.argv.slice(2));
const require = createRequire(import.meta.url);
const tsxUrl = pathToFileURL(require.resolve("tsx")).href;
const registerUrl = new URL("./register-target-redirect.mjs", import.meta.url).href;
const verifyTest = join(ROOT, "scripts", "tests", "target-redirect.test.ts");
const bundleLoadTest = join(ROOT, "scripts", "tests", "bundle-single-dir-load.test.ts");
const localePipelineTest = join(ROOT, "scripts", "tests", "locale-pipeline.test.ts");

const selected = PACKAGES.filter((pkg) => {
  if (packageFilters.length === 0) return true;
  const name = readJson(join(PACKAGES_DIR, pkg, "package.json")).name;
  return packageFilters.includes(pkg) || packageFilters.includes(name);
});
if (selected.length === 0) {
  throw new Error(`no packages matched --package=${packageFilters.join(",")}`);
}

const isolationDir = mkdtempSync(join(tmpdir(), "pi-agent-suite-test-"));
const env = {
  ...process.env,
  PI_DELEGATION_SESSIONS_DIR: isolationDir,
  PI_DELEGATION_IGNORE_HOME_PROFILE: "1",
  PI_SUITE_BUILD_TARGET: target,
};

function runWithRedirect(workDir, testFiles, label) {
  console.log(`[test] ${label} (target=${target})`);
  const concurrencyArgs = label === "intersession-bridge" ? ["--test-concurrency=1"] : [];
  const args = ["--import", tsxUrl, "--import", registerUrl, "--test", ...concurrencyArgs, ...testFiles];
  const result = spawnSync(process.execPath, args, {
    cwd: workDir,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

try {
  for (const pkg of selected) {
    const pkgDir = join(PACKAGES_DIR, pkg);
    const targetEntry = join(pkgDir, target, "index.js");
    if (!existsSync(targetEntry)) {
      throw new Error(`missing ${targetEntry}; run npm run build:dev && npm run promote first`);
    }
    const testsDir = join(pkgDir, "tests");
    const testFiles = existsSync(testsDir)
      ? readdirSync(testsDir)
          .filter((f) => f.endsWith(".test.ts"))
          .sort()
          .map((f) => join(testsDir, f))
      : [];
    if (testFiles.length === 0) {
      console.log(`[test] ${pkg}: no tests found`);
      continue;
    }
    runWithRedirect(pkgDir, testFiles, pkg);
  }
  if (packageFilters.length === 0) {
    runWithRedirect(ROOT, [verifyTest, localePipelineTest], "target-redirect & locale pipeline verification");
    if (existsSync(join(ROOT, "bundle", "package.json"))) {
      runWithRedirect(ROOT, [bundleLoadTest], "bundle single-dir load verification");
    } else {
      console.log("[test] bundle single-dir load verification skipped (run npm run build:bundle first)");
    }
  }
} finally {
  rmSync(isolationDir, { recursive: true, force: true });
}
console.log(`[test] all selected packages OK (target=${target})`);
