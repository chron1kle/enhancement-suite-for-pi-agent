import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  allocateWorkerSession,
  deleteSessionGroup,
  gcOrphanSessions,
  sessionGroupDir,
} from "../src/session-storage.ts";

test("worker sessions are grouped by main session and deleted as a whole", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-delegation-sessions-"));
  try {
    const mainFile = join(root, "main.jsonl");
    await writeFile(mainFile, "", "utf8");
    const first = await allocateWorkerSession(root, "main-1", mainFile, "w1", 1);
    const second = await allocateWorkerSession(root, "main-1", mainFile, "w2", 2);
    assert.match(first, /main-1[/\\]w1-e1-/);
    assert.match(second, /main-1[/\\]w2-e2-/);
    assert.ok(existsSync(first));
    assert.ok(existsSync(second));

    const meta = JSON.parse(
      await readFile(join(sessionGroupDir(root, "main-1"), "meta.json"), "utf8"),
    ) as { parentSessionId: string; parentSessionFile?: string };
    assert.equal(meta.parentSessionId, "main-1");
    assert.equal(meta.parentSessionFile, mainFile);

    assert.equal(await deleteSessionGroup(root, "main-1"), true);
    assert.equal(existsSync(sessionGroupDir(root, "main-1")), false);
    assert.equal(await deleteSessionGroup(root, "main-1"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("gc removes only orphan groups whose main session file disappeared", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-delegation-gc-"));
  try {
    const liveFile = join(root, "live-main.jsonl");
    await writeFile(liveFile, "", "utf8");
    await allocateWorkerSession(root, "active", liveFile, "a", 1);
    await allocateWorkerSession(root, "still-live", liveFile, "b", 1);
    const goneFile = join(root, "gone-main.jsonl");
    await allocateWorkerSession(root, "orphan", goneFile, "c", 1);
    await rm(goneFile, { force: true });

    const result = await gcOrphanSessions(root, "active");
    assert.deepEqual(result.removed, ["orphan"]);
    assert.deepEqual(result.kept.sort(), ["active", "still-live"]);
    assert.equal(existsSync(sessionGroupDir(root, "orphan")), false);
    assert.equal(existsSync(sessionGroupDir(root, "active")), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
