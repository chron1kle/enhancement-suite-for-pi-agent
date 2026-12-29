import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PACKAGES, ROOT, assertUniformMetaLocales, readJson, readMetaLocale, resolveLocale } from "../lib.mjs";

test("resolveLocale: CLI overrides env, defaults to en, fail-closed on invalid values", () => {
  assert.equal(resolveLocale([], {}), "en");
  assert.equal(resolveLocale([], { PI_SUITE_LOCALE: "zh" }), "zh");
  assert.equal(resolveLocale(["--locale=zh"], { PI_SUITE_LOCALE: "en" }), "zh");
  assert.equal(resolveLocale(["--locale=en"], { PI_SUITE_LOCALE: "zh" }), "en");
  assert.equal(resolveLocale(["--package=branch-memory"], { PI_SUITE_LOCALE: "zh" }), "zh");

  assert.throws(() => resolveLocale(["--locale=fr"], {}), /invalid locale/);
  assert.throws(() => resolveLocale(["--locale="], {}), /invalid locale/);
  assert.throws(() => resolveLocale([], { PI_SUITE_LOCALE: "fr" }), /invalid locale/);
});

test("build-dev.mjs rejects an invalid --locale without writing build artifacts", () => {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts", "build-dev.mjs"), "--locale=fr"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0, "invalid --locale must fail-closed");
  assert.match(result.stderr + result.stdout, /invalid locale/);
});

test("readMetaLocale / assertUniformMetaLocales: fail-closed on missing, invalid or mixed locales", () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-locale-meta-"));
  try {
    const enMeta = join(tmp, "a.json");
    const zhMeta = join(tmp, "b.json");
    const badMeta = join(tmp, "bad.json");
    writeFileSync(enMeta, JSON.stringify({ locale: "en" }));
    writeFileSync(zhMeta, JSON.stringify({ locale: "zh" }));
    writeFileSync(badMeta, JSON.stringify({ stage: "dist-dev" }));

    assert.equal(readMetaLocale(enMeta), "en");
    assert.equal(assertUniformMetaLocales([["a", enMeta], ["b", enMeta]], "test"), "en");
    assert.throws(() => readMetaLocale(badMeta), /invalid or missing locale/);
    assert.throws(() => readMetaLocale(join(tmp, "missing.json")), /missing build metadata/);
    assert.throws(
      () => assertUniformMetaLocales([["a", enMeta], ["b", zhMeta]], "test"),
      /locale mismatch/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("promote.mjs refuses mixed-locale dist-dev metadata before promoting either package", () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-locale-promote-"));
  try {
    mkdirSync(join(tmp, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "promote.mjs"), join(tmp, "scripts", "promote.mjs"));
    copyFileSync(join(ROOT, "scripts", "lib.mjs"), join(tmp, "scripts", "lib.mjs"));
    for (let i = 0; i < PACKAGES.length; i++) {
      const pkg = PACKAGES[i];
      const locale = i === PACKAGES.length - 1 ? "zh" : "en";
      const distDev = join(tmp, "packages", pkg, "dist-dev");
      mkdirSync(distDev, { recursive: true });
      writeFileSync(join(distDev, "index.js"), "// placeholder\n");
      writeFileSync(join(distDev, "locale.json"), JSON.stringify({ locale }) + "\n");
      writeFileSync(
        join(distDev, ".build-meta.json"),
        JSON.stringify({ stage: "dist-dev", locale, files: ["index.js", "locale.json"] }, null, 2) + "\n",
      );
    }
    const result = spawnSync(process.execPath, [join(tmp, "scripts", "promote.mjs")], {
      cwd: tmp,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0, "mixed-locale promotion must fail-closed");
    assert.match(result.stderr + result.stdout, /locale mismatch/);
    for (const pkg of PACKAGES) {
      assert.equal(existsSync(join(tmp, "packages", pkg, "dist")), false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("build-bundle.mjs: mixed dist locales fail-closed, uniform locale emits 0.10.3 manifest + localized daemon assets", () => {
  const BUNDLE_ORDER = [
    "intersession-bridge",
    "delegation-mode",
    "enhanced-tree",
    "branch-memory",
    "self-compaction",
  ];
  const tmp = mkdtempSync(join(tmpdir(), "pi-locale-bundle-"));
  try {
    mkdirSync(join(tmp, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "build-bundle.mjs"), join(tmp, "scripts", "build-bundle.mjs"));
    copyFileSync(join(ROOT, "scripts", "lib.mjs"), join(tmp, "scripts", "lib.mjs"));
    writeFileSync(
      join(tmp, "package.json"),
      JSON.stringify({ ...readJson(join(ROOT, "package.json")), version: "0.10.3" }, null, 2) + "\n",
    );
    writeFileSync(join(tmp, "LICENSE"), "MIT\n");
    for (const locale of ["en", "zh"]) {
      const daemonDir = join(tmp, "packages", "delegation-mode", "locales", locale, "daemon", "meta-memory");
      mkdirSync(daemonDir, { recursive: true });
      for (const asset of ["core-axioms.json", "cases.json", "DAEMON-PLAYBOOK.md"]) {
        writeFileSync(join(daemonDir, asset), `${locale}:${asset}\n`);
      }
    }
    const daemonDefault = join(tmp, "packages", "delegation-mode", "daemon", "meta-memory");
    mkdirSync(daemonDefault, { recursive: true });
    for (const asset of ["core-axioms.json", "cases.json", "DAEMON-PLAYBOOK.md"]) {
      writeFileSync(join(daemonDefault, asset), "default\n");
    }

    const setupDist = (locales) => {
      for (let i = 0; i < BUNDLE_ORDER.length; i++) {
        const pkg = BUNDLE_ORDER[i];
        const locale = locales[i];
        const dist = join(tmp, "packages", pkg, "dist");
        mkdirSync(dist, { recursive: true });
        writeFileSync(join(dist, "index.js"), "// placeholder\n");
        writeFileSync(join(dist, "locale.json"), JSON.stringify({ locale }) + "\n");
        writeFileSync(join(dist, "runtime-state.json"), "{}");
        writeFileSync(join(dist, "events.jsonl"), "{}\n");
        mkdirSync(join(dist, "state"), { recursive: true });
        writeFileSync(join(dist, "state", "x.json"), "{}");
        writeFileSync(
          join(dist, ".build-meta.json"),
          JSON.stringify({ stage: "dist", locale }, null, 2) + "\n",
        );
      }
    };

    setupDist(["en", "en", "en", "en", "zh"]);
    const mixed = spawnSync(process.execPath, [join(tmp, "scripts", "build-bundle.mjs")], {
      cwd: tmp,
      encoding: "utf8",
    });
    assert.notEqual(mixed.status, 0, "mixed-locale bundle must fail-closed");
    assert.match(mixed.stderr + mixed.stdout, /locale mismatch/);
    assert.equal(existsSync(join(tmp, "bundle")), false);

    for (const locale of ["en", "zh"]) {
      setupDist(BUNDLE_ORDER.map(() => locale));
      const ok = spawnSync(process.execPath, [join(tmp, "scripts", "build-bundle.mjs")], {
        cwd: tmp,
        encoding: "utf8",
      });
      assert.equal(ok.status, 0, ok.stderr);
      const manifest = readJson(join(tmp, "bundle", "package.json"));
      assert.equal(manifest.version, "0.10.3");
      assert.equal(manifest.piSuiteLocale, locale);
      assert.match(manifest.description, /^An extensions package for Pi Agent/);
      for (const pkg of BUNDLE_ORDER) {
        assert.deepEqual(readJson(join(tmp, "bundle", pkg, "dist", "locale.json")), { locale });
        assert.equal(existsSync(join(tmp, "bundle", pkg, "dist", ".build-meta.json")), false);
        assert.equal(existsSync(join(tmp, "bundle", pkg, "dist", "runtime-state.json")), false);
        assert.equal(existsSync(join(tmp, "bundle", pkg, "dist", "events.jsonl")), false);
        assert.equal(existsSync(join(tmp, "bundle", pkg, "dist", "state")), false);
      }
      assert.equal(
        readFileSync(join(tmp, "bundle", "delegation-mode", "dist", "daemon", "meta-memory", "cases.json"), "utf8"),
        `${locale}:cases.json\n`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
