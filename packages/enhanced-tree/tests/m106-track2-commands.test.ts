import assert from "node:assert/strict";
import test from "node:test";
import enhancedTreeExtension, { parseCommandArgs } from "../src/index.ts";
import {
  getEnhancedCompactArgumentCompletions,
  getEnhancedTreeArgumentCompletions,
} from "../src/autocomplete.ts";

function createCommandHarness() {
  const commands = new Map<string, any>();
  const notices: Array<{ message: string; level?: string }> = [];
  const pi = {
    on: () => {},
    registerCommand: (name: string, spec: any) => commands.set(name, spec),
    registerShortcut: () => {},
    getSettings: () => ({}),
    setLabel: () => {},
    appendEntry: () => {},
  } as any;
  enhancedTreeExtension(pi);
  const ctx = {
    sessionManager: {
      getSessionFile: () => undefined,
      getBranch: () => [],
      getLeafId: () => null,
    },
    ui: {
      notify: (message: string, level?: string) => notices.push({ message, level }),
    },
    mode: "print",
    hasUI: false,
    isIdle: () => true,
    waitForIdle: async () => {},
  } as any;
  return { commands, notices, ctx };
}

test("M10.6 Track 2: /enhanced-tree help/--help/-h print structured usage", async () => {
  const { commands, notices, ctx } = createCommandHarness();
  const handler = commands.get("enhanced-tree")!.handler;
  for (const arg of ["help", "--help", "-h"]) {
    notices.length = 0;
    await handler(arg, ctx);
    const message = notices.at(-1)!.message;
    assert.match(message, /Enhanced Session Tree \(\/enhanced-tree \| shortcut Ctrl\+Alt\+T\)/);
    assert.match(message, /Syntax: \/enhanced-tree/);
    assert.match(message, /Hotkeys in the interactive tree:/);
    assert.match(message, /\/enhanced-tree prune \[all\|branch\] \[flatten\] \[preview\]/);
    assert.match(message, /Examples:/);
    assert.match(message, /Notes:/);
  }
});

test("M10.6 Track 2: /enhanced-compact help/--help/-h print structured usage", async () => {
  const { commands, notices, ctx } = createCommandHarness();
  const handler = commands.get("enhanced-compact")!.handler;
  for (const arg of ["help", "--help", "-h"]) {
    notices.length = 0;
    await handler(arg, ctx);
    const message = notices.at(-1)!.message;
    assert.match(message, /Enhanced Compact \(\/enhanced-compact\)/);
    assert.match(message, /Syntax: \/enhanced-compact <startId> <endId> \[--no-prune\] \[custom instructions\]/);
    assert.match(message, /Examples:/);
    assert.match(message, /Notes:/);
    assert.match(message, /Ctrl\+Alt\+T/);
  }
  // Missing positional args still reports usage including the help hint.
  notices.length = 0;
  await handler("only-one-id", ctx);
  assert.match(notices.at(-1)!.message, /Usage: \/enhanced-compact <startId> <endId>/);
  assert.match(notices.at(-1)!.message, /\/enhanced-compact help/);
});

test("M10.6 Track 2: command descriptions and argument completions cover help/--help/-h", async () => {
  const { commands } = createCommandHarness();
  const treeDesc: string = commands.get("enhanced-tree")!.description;
  const compactDesc: string = commands.get("enhanced-compact")!.description;
  assert.match(treeDesc, /compact \| prune \| delete-subtree/);
  assert.match(compactDesc, /help \| --help \| -h/);

  const treeAll = await getEnhancedTreeArgumentCompletions("");
  const treeValues = (treeAll ?? []).map((c) => c.value);
  assert.ok(treeValues.includes("help"));
  assert.ok(treeValues.includes("--help"));
  assert.ok(treeValues.includes("-h"));

  const compactAll = await getEnhancedCompactArgumentCompletions("");
  const compactValues = (compactAll ?? []).map((c) => c.value);
  assert.ok(compactValues.includes("help"));
  assert.ok(compactValues.includes("--help"));
  assert.ok(compactValues.includes("-h"));
  assert.ok(compactValues.includes("--no-prune"));
  assert.ok(compactValues.includes("--prune"));

  const compactHelpPrefix = await getEnhancedCompactArgumentCompletions("he");
  assert.deepEqual(
    (compactHelpPrefix ?? []).map((c) => c.value),
    ["help"],
  );

  assert.equal(commands.get("enhanced-tree")!.getArgumentCompletions("he")[0]?.value, "help");
  assert.equal(commands.get("enhanced-compact")!.getArgumentCompletions("he")[0]?.value, "help");
  assert.deepEqual(parseCommandArgs("-h"), { mode: "help" });
  assert.deepEqual(parseCommandArgs("--help"), { mode: "help" });
});
