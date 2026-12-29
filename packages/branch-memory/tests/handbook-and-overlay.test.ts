import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isFocusable, Key, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  BRANCH_HANDBOOK_PROTOCOL_MARKER,
  createHandbookEditorOverlay,
  DEFAULT_HANDBOOK_TEMPLATE,
  getBranchMemoryPaths,
  hasSubstantiveHandbookContent,
  isCompanionInitialized,
  MAX_HANDBOOK_CHARS,
  readHandbookContent,
  runCompanionGit,
} from "../src/index.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  createIdentityTheme,
  getMessageText,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

function assertClosedBoxDimensions(rows: string[], expectedWidth: number): void {
  assert.ok(rows.length >= 7, `Expected >= 7 rows, got ${rows.length}`);
  const plainRows = rows.map((r) => stripTerminalSequences(r));

  for (let i = 0; i < rows.length; i++) {
    assert.equal(
      visibleWidth(rows[i]!),
      expectedWidth,
      `Row ${i} visibleWidth mismatch: got ${visibleWidth(rows[i]!)}, expected ${expectedWidth}. Row=${JSON.stringify(plainRows[i])}`,
    );
  }

  assert.ok(plainRows[0]!.startsWith("╭") && plainRows[0]!.endsWith("╮"), "Top border must close");
  assert.ok(plainRows[2]!.startsWith("├") && plainRows[2]!.endsWith("┤"), "Header separator must close");
  assert.ok(
    plainRows[plainRows.length - 3]!.startsWith("├") &&
      plainRows[plainRows.length - 3]!.endsWith("┤"),
    "Footer separator must close",
  );
  assert.ok(
    plainRows[plainRows.length - 1]!.startsWith("╰") &&
      plainRows[plainRows.length - 1]!.endsWith("╯"),
    "Bottom border must close",
  );

  for (let i = 1; i < plainRows.length - 1; i++) {
    if (i === 2 || i === plainRows.length - 3) continue;
    assert.ok(
      plainRows[i]!.startsWith("│ ") && plainRows[i]!.endsWith(" │"),
      `Row ${i} must have closed vertical borders: ${JSON.stringify(plainRows[i])}`,
    );
  }
}

describe("Online HANDBOOK.md, handbook_update, and /handbook central TUI editor", () => {
  it("handles 4-section updates, 10k char cap, external human-edit auto-commit, and context cache-friendly mounting", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      assert.equal(hasSubstantiveHandbookContent(DEFAULT_HANDBOOK_TEMPLATE), false);
      assert.equal(existsSync(paths.companionDir), false);

      // Uninitialized / empty handbook -> mounts single-line empty [Branch Handbook] without creating companionDir
      const emptyCtx = await harness.runContext([makeUser("Hello")]);
      assert.ok(emptyCtx.returned);
      assert.equal(emptyCtx.messages.length, 2);
      const emptyTailText = getMessageText(emptyCtx.messages[1]!);
      assert.equal(emptyTailText.includes("\n"), false);
      assert.match(emptyTailText, /\[Branch Handbook\]/);
      assert.match(emptyTailText, /Tacit Conventions/);
      assert.match(emptyTailText, /never shift focus/i);
      assert.match(emptyTailText, /without calling.*read/i);
      assert.equal(existsSync(paths.companionDir), false);
      assert.equal(isCompanionInitialized(paths.companionDir), false);

      // append_item + replace_section + remove_item
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "Always run npm run typecheck",
      });
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "Drop obsolete convention",
      });
      const removedRes = await harness.callTool("handbook_update", {
        action: "remove_item",
        section: "Tacit Conventions",
        match: "obsolete",
      });
      assert.equal(removedRes.details.removedCount, 1);

      await harness.callTool("handbook_update", {
        action: "replace_section",
        section: "Active Decisions & Scheduling Overrides",
        content: "- Use isolated companion Git repo",
      });

      // Context now mounts single [Branch Handbook] tail message with direct-write/no-pre-read header
      const activeCtx = await harness.runContext([makeUser("Next step")]);
      assert.ok(activeCtx.returned);
      const tailText = getMessageText(activeCtx.messages[activeCtx.messages.length - 1]!);
      assert.match(tailText, /\[Branch Handbook\]/);
      assert.match(tailText, /Full live branch-scoped HANDBOOK\.md is mounted below/);
      assert.match(tailText, /\d+\/10000 chars/);
      assert.match(tailText, /never shift focus/i);
      assert.match(tailText, /without calling.*read/i);
      assert.match(tailText, /Always run npm run typecheck/);
      assert.doesNotMatch(tailText, /obsolete convention/);

      // Reject > 10,000 chars without touching disk
      const tooLongRes = await harness.callTool("handbook_update", {
        action: "set_full",
        content: "a".repeat(MAX_HANDBOOK_CHARS + 1),
      });
      assert.equal(tooLongRes.isError, true);

      // External human edit on disk -> detected and committed on next context()
      const currentLogBefore = runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]);
      writeFileSync(
        paths.handbookPath,
        `${DEFAULT_HANDBOOK_TEMPLATE}\n## Human Notes\nEdited externally by developer\n`,
        "utf8",
      );
      const afterHumanCtx = await harness.runContext([makeUser("After human edit")]);
      const currentLogAfter = runCompanionGit(paths.companionDir, ["rev-list", "--count", "HEAD"]);
      assert.equal(Number(currentLogAfter), Number(currentLogBefore) + 1);
      assert.match(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /human-edit/,
      );
      assert.match(
        getMessageText(afterHumanCtx.messages[afterHumanCtx.messages.length - 1]!),
        /Edited externally by developer/,
      );
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("renders closed Unicode box borders with exact visibleWidth across CJK, ANSI cursor, and long horizontal lines", () => {
    let savedResult: string | undefined;
    const overlay = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 24, columns: 100 } },
      theme: createIdentityTheme(),
      initialText: [
        "# Branch Handbook",
        "中文约定：所有路径使用正斜杠 / 测试宽字符对齐",
        "VeryLongHorizontalLine_" + "abcdefghij0123456789".repeat(5),
      ].join("\n"),
      onSave: (text) => {
        savedResult = text;
      },
      done: () => {},
    });

    overlay.focused = true;

    for (const width of [56, 80, 100]) {
      const rows = overlay.render(width);
      assertClosedBoxDimensions(rows, width);
      const joinedPlain = rows.map((r) => stripTerminalSequences(r)).join("\n");
      assert.match(joinedPlain, /Branch Handbook Editor/);
      assert.match(joinedPlain, /chars: \d+\/10000/);
      assert.match(joinedPlain, /Ln 1, Col 1/);
      // Reverse video cursor is rendered directly
      assert.ok(rows.some((r) => r.includes("\x1b[7m")));
    }

    // Move cursor to end of long line 3 to trigger horizontal scrolling with CJK/long lines
    overlay.handleInput("\x1b[B"); // Down -> line 2 (CJK)
    overlay.handleInput("\x1b[C"); // Right -> inside CJK
    assertClosedBoxDimensions(overlay.render(56), 56);

    overlay.handleInput("\x1b[B"); // Down -> line 3 (long line)
    overlay.handleInput("\x1b[F"); // End -> col 123
    const scrolledRows = overlay.render(56);
    assertClosedBoxDimensions(scrolledRows, 56);
    assert.ok(scrolledRows.some((r) => r.includes("\x1b[7m \x1b[27m")));
    assert.equal(savedResult, undefined);
  });

  it("handles full editor key state machine: movement, UTF-8/CJK, bracketed paste, Enter/Backspace/Delete/Tab, Ctrl+S, and two-step Esc", () => {
    const saved: string[] = [];
    const doneValues: Array<string | undefined> = [];
    let renderCalls = 0;

    const overlay = createHandbookEditorOverlay({
      tui: {
        requestRender: () => {
          renderCalls++;
        },
        terminal: { rows: 20, columns: 80 },
      },
      theme: createIdentityTheme(),
      initialText: "ab\ncd",
      maxChars: 100,
      onSave: (text) => {
        saved.push(text);
      },
      done: (res) => {
        doneValues.push(res);
      },
    });

    // Clean Esc closes immediately
    overlay.handleInput("\x1b");
    assert.deepEqual(doneValues, [undefined]);
    doneValues.length = 0;

    // Type ASCII + Chinese UTF-8 + Tab + Enter + Backspace + Delete
    overlay.handleInput("\x1b[C"); // col 1 ('b')
    overlay.handleInput("中文"); // "a中文b"
    assert.equal(overlay.isDirty(), true);
    assert.match(stripTerminalSequences(overlay.render(64).join("\n")), /\[modified\]/);

    // First Esc shows confirmation banner without closing
    overlay.handleInput("\x1b");
    assert.equal(doneValues.length, 0);
    assert.match(
      stripTerminalSequences(overlay.render(80).join("\n")),
      /Unsaved changes — press Esc again to discard, or Ctrl\+S to save/,
    );

    // Any other key clears Esc confirmation banner
    overlay.handleInput("\t"); // inserts 2 spaces
    assert.doesNotMatch(
      stripTerminalSequences(overlay.render(80).join("\n")),
      /Unsaved changes — press Esc again/,
    );

    // Enter splits line; Backspace at col 0 merges back
    overlay.handleInput("\r");
    assert.equal(overlay.getText(), "a中文  \nb\ncd");
    overlay.handleInput("\x7f");
    assert.equal(overlay.getText(), "a中文  b\ncd");

    // End + Delete merges next line
    overlay.handleInput("\x1b[F"); // End
    overlay.handleInput("\x1b[3~"); // Delete
    assert.equal(overlay.getText(), "a中文  bcd");

    // Bracketed paste with CRLF -> LF normalization (cursor remained between 'b' and 'cd')
    overlay.handleInput("\x1b[200~第一行\r\n第二行\x1b[201~");
    assert.equal(overlay.getText(), "a中文  b第一行\n第二行cd");

    // Ctrl+S refuses when over maxChars (100)
    overlay.handleInput("x".repeat(120));
    overlay.handleInput("\x13");
    assert.equal(saved.length, 0);
    assert.equal(doneValues.length, 0);
    assert.match(
      stripTerminalSequences(overlay.render(80).join("\n")),
      /Cannot save: exceeds limit/,
    );

    // Test second consecutive Esc discards changes
    overlay.handleInput("\x1b");
    assert.equal(doneValues.length, 0);
    overlay.handleInput("\x1b");
    assert.deepEqual(doneValues, [undefined]);

    // Test valid Ctrl+S save
    const saved2: string[] = [];
    const done2: Array<string | undefined> = [];
    const overlay2 = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 20, columns: 80 } },
      theme: createIdentityTheme(),
      initialText: "hello",
      onSave: (text) => {
        saved2.push(text);
      },
      done: (res) => {
        done2.push(res);
      },
    });
    overlay2.handleInput("\x1b[F"); // End
    overlay2.handleInput(" 世界");
    overlay2.handleInput("\x13"); // Ctrl+S
    assert.deepEqual(saved2, ["hello 世界"]);
    assert.deepEqual(done2, ["hello 世界"]);
    assert.ok(renderCalls > 0);
    assert.ok(Key.ctrl("s"));
  });

  it("integrates /handbook command (edit in TUI/non-TUI, path, and argument completions)", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);

      let overlayEdited = false;
      const harness = createBranchMemoryHarness({
        sessionManager: sm,
        resetBridge: true,
        customUiHandler: async (factory, overlayOpts) => {
          assert.equal(overlayOpts.overlay, true);
          assert.equal(overlayOpts.overlayOptions.width, "85%");
          assert.equal(overlayOpts.overlayOptions.maxHeight, "82%");
          assert.equal(overlayOpts.overlayOptions.minWidth, 56);
          return await new Promise((resolve) => {
            const comp = factory(
              { requestRender: () => {}, terminal: { rows: 24, columns: 100 } },
              createIdentityTheme(),
              {},
              resolve,
            );
            comp.handleInput("\x1b[B\x1b[B\x1b[B");
            comp.handleInput("\r- Saved from TUI overlay");
            comp.handleInput("\x13"); // Ctrl+S
            overlayEdited = true;
          });
        },
      });

      const cmd = harness.commands.get("handbook")!;
      assert.ok(cmd.getArgumentCompletions);
      const allCompletions = await cmd.getArgumentCompletions!("");
      assert.deepEqual(
        allCompletions?.map((c) => c.value),
        ["edit", "path", "gc", "gc preview", "help"],
      );
      const gcPreview = await cmd.getArgumentCompletions!("gc p");
      assert.deepEqual(gcPreview?.map((c) => c.value), ["gc preview"]);

      // Non-TUI /handbook edit notifies absolute path
      await harness.runCommand("handbook", "edit", "print");
      assert.match(harness.notifications[0]!.message, /HANDBOOK\.md/);

      // TUI /handbook opens overlay, saves, and commits snapshot
      await harness.runCommand("handbook", "", "tui");
      assert.equal(overlayEdited, true);
      assert.equal(harness.customOverlayCalls, 1);

      const readRes = await harness.callTool("handbook_update", { action: "read" });
      assert.match(readRes.content[0].text, /Saved from TUI overlay/);

      // /handbook path prints companion dir, HANDBOOK.md path, short SHA, and count
      await harness.runCommand("handbook", "path");
      const pathMsg = harness.notifications[harness.notifications.length - 1]!.message;
      assert.match(pathMsg, /Companion dir:/);
      assert.match(pathMsg, /HANDBOOK\.md:/);
      assert.match(pathMsg, /Git HEAD:/);
      assert.match(pathMsg, /Interactions: 0/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("injects [Branch Handbook Protocol] idempotently on before_agent_start for active sessions and skips leaf workers", async () => {
    const mainHarness = createBranchMemoryHarness({ resetBridge: true });
    assert.equal(mainHarness.handlers.has("before_agent_start"), true);

    const first = await mainHarness.emitEvent("before_agent_start", {
      messageType: "user",
      prompt: "Inspect repo",
      systemPrompt: "You are a coding assistant.",
    });
    assert.ok(first?.systemPrompt);
    assert.ok(first.systemPrompt.startsWith("You are a coding assistant."));
    assert.ok(first.systemPrompt.includes(BRANCH_HANDBOOK_PROTOCOL_MARKER));
    assert.match(first.systemPrompt, /never let its tail position hijack/i);
    assert.match(first.systemPrompt, /Tacit Conventions/);
    assert.match(first.systemPrompt, /directories and key file paths/i);
    assert.match(first.systemPrompt, /high-frequency.*terms/i);
    assert.match(first.systemPrompt, /tacit reasoning or collaboration habits/i);
    assert.match(first.systemPrompt, /Active Decisions/);
    assert.match(first.systemPrompt, /Scheduling Policy/);
    assert.match(first.systemPrompt, /Six-section capture guide/);
    assert.match(first.systemPrompt, /Exploration Trail/);
    assert.match(first.systemPrompt, /Open \/ Suspended Questions/);
    assert.match(first.systemPrompt, /never call `handbook_update\(\{ action: "read" \}\)` before updating/i);

    // Second invocation with already-injected prompt is idempotent (returns undefined)
    const second = await mainHarness.emitEvent("before_agent_start", {
      messageType: "user",
      prompt: "Next turn",
      systemPrompt: first.systemPrompt,
    });
    assert.equal(second, undefined);

    // Empty systemPrompt still injects cleanly and stays idempotent
    const emptyBase = await mainHarness.emitEvent("before_agent_start", {
      messageType: "user",
      prompt: "Empty base",
      systemPrompt: "",
    });
    assert.ok(emptyBase?.systemPrompt.startsWith(BRANCH_HANDBOOK_PROTOCOL_MARKER));
    const emptySecond = await mainHarness.emitEvent("before_agent_start", {
      messageType: "user",
      prompt: "Empty base 2",
      systemPrompt: emptyBase.systemPrompt,
    });
    assert.equal(emptySecond, undefined);

    // Full-mode managed child switch enables before_agent_start injection
    const fullHarness = createBranchMemoryHarness({
      env: { PI_BRANCH_MEMORY_ENABLED: "1" },
      resetBridge: true,
    });
    assert.equal(fullHarness.handlers.has("before_agent_start"), true);
    const fullRes = await fullHarness.emitEvent("before_agent_start", {
      messageType: "user",
      prompt: "Orchestrate",
      systemPrompt: "Full base.",
    });
    assert.ok(fullRes?.systemPrompt.includes(BRANCH_HANDBOOK_PROTOCOL_MARKER));

    // Disabled managed child switch: zero registration and zero injection
    const disabledHarness = createBranchMemoryHarness({
      env: { PI_BRANCH_MEMORY_ENABLED: "0" },
      resetBridge: true,
    });
    assert.equal(disabledHarness.handlers.has("before_agent_start"), false);
    assert.equal(disabledHarness.handlers.size, 0);
    const disabledRes = await disabledHarness.emitEvent("before_agent_start", {
      messageType: "user",
      prompt: "Leaf task",
      systemPrompt: "Disabled base.",
    });
    assert.equal(disabledRes, undefined);
  });

  it("mounts empty and substantive handbook before Stage 2 [Session Tree Outline], keeps lazy init, and enforces no-pre-read tool guidance with read schema compatibility", async () => {
    const tmp = makeTempDir();
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      // Verify handbook_update tool metadata & backward-compatible "read" schema
      const tool = harness.tools.get("handbook_update")!;
      assert.doesNotMatch(tool.description, /Read or update/i);
      assert.doesNotMatch(tool.promptSnippet ?? "", /Read or update/i);
      const combinedGuidelines = [
        tool.description,
        tool.promptSnippet ?? "",
        ...(tool.promptGuidelines ?? []),
      ].join("\n");
      assert.match(combinedGuidelines, /\[Branch Handbook\]/);
      assert.match(combinedGuidelines, /never call.*action.*read/i);
      assert.match(combinedGuidelines, /directories\/key file paths/i);
      assert.match(combinedGuidelines, /high-frequency term definitions/i);
      assert.match(combinedGuidelines, /tacit/i);
      assert.match(combinedGuidelines, /10,000|10000/);
      assert.match(combinedGuidelines, /never let tail recency shift focus/i);

      const actionVariants = (tool.parameters as { properties: { action: { anyOf: Array<{ const?: string }> } } })
        .properties.action.anyOf.map((v) => v.const);
      assert.equal(actionVariants.includes("read"), true);

      // Backward-compatible read action still works without crashing
      const compatRead = await harness.callTool("handbook_update", { action: "read" });
      assert.equal(compatRead.isError, undefined);
      assert.match(compatRead.content[0].text, /# Branch Handbook/);

      // 1. Uninitialized + Stage 2 [Session Tree Outline]: splices empty single-line notice before Outline without initializing companionDir
      const uninitOutlineCtx = await harness.runContext([
        makeUser("Compact branch"),
        makeUser("[Session Tree Outline]\nNode A -> Node B"),
      ]);
      assert.equal(existsSync(paths.companionDir), false);
      assert.equal(uninitOutlineCtx.messages.length, 3);
      const uninitMounted = getMessageText(uninitOutlineCtx.messages[1]!);
      assert.equal(uninitMounted.includes("\n"), false);
      assert.match(uninitMounted, /\[Branch Handbook\]/);
      assert.match(getMessageText(uninitOutlineCtx.messages[2]!), /\[Session Tree Outline\]/);
      assert.doesNotMatch(uninitMounted, /<interaction_summary/);

      // 2. Initialized empty template (via agent_settled) + Stage 2 [Session Tree Outline]:
      //    still mounts single-line empty notice before Outline AND suppresses <interaction_summary>
      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Turn 1 complete"));
      await harness.emitEvent("agent_settled", { aborted: false });
      assert.equal(isCompanionInitialized(paths.companionDir), true);
      assert.equal(hasSubstantiveHandbookContent(readHandbookContent(paths)), false);

      const initEmptyOutlineCtx = await harness.runContext([
        makeUser("Compact branch"),
        makeUser("[Session Tree Outline]\nNode A -> Node B"),
      ]);
      assert.equal(initEmptyOutlineCtx.messages.length, 3);
      const initEmptyMounted = getMessageText(initEmptyOutlineCtx.messages[1]!);
      assert.equal(initEmptyMounted.includes("\n"), false);
      assert.match(initEmptyMounted, /\[Branch Handbook\]/);
      assert.match(getMessageText(initEmptyOutlineCtx.messages[2]!), /\[Session Tree Outline\]/);
      assert.doesNotMatch(initEmptyMounted, /<interaction_summary/);

      // Normal turn afterwards mounts empty-state [Branch Handbook] and standalone [Offline Memory Summary Request] separately
      const normalEmptyTurn = await harness.runContext([makeUser("Turn 2")]);
      assert.equal(normalEmptyTurn.messages.length, 3);
      const emptyHbMsg = getMessageText(normalEmptyTurn.messages[1]!);
      const summaryReqMsg = getMessageText(normalEmptyTurn.messages[2]!);
      assert.match(emptyHbMsg, /\[Branch Handbook\]/);
      assert.doesNotMatch(emptyHbMsg, /\[Offline Memory Summary Request\]/);
      assert.match(summaryReqMsg, /\[Offline Memory Summary Request\]/);
      assert.match(summaryReqMsg, /id="int-0001"/);
      assert.doesNotMatch(summaryReqMsg, /\[Branch Handbook\]/);

      // 3. Substantive handbook + Stage 2 [Session Tree Outline]:
      //    mounts full handbook with no-pre-read header before Outline and suppresses <interaction_summary>
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "Key entry file: src/index.ts",
      });
      const substantiveOutlineCtx = await harness.runContext([
        makeUser("Compact branch"),
        makeUser("[Session Tree Outline]\nNode A -> Node B"),
      ]);
      assert.equal(substantiveOutlineCtx.messages.length, 3);
      const substantiveMounted = getMessageText(substantiveOutlineCtx.messages[1]!);
      assert.match(substantiveMounted, /\[Branch Handbook\]/);
      assert.match(substantiveMounted, /Full live branch-scoped HANDBOOK\.md is mounted below/);
      assert.match(substantiveMounted, /Key entry file: src\/index\.ts/);
      assert.match(getMessageText(substantiveOutlineCtx.messages[2]!), /\[Session Tree Outline\]/);
      assert.doesNotMatch(substantiveMounted, /<interaction_summary/);
    } finally {
      cleanTempDir(tmp);
    }
  });
});

describe("M10.2.1 HandbookEditorOverlay Focusable contract", () => {
  it("writable focused field follows host setFocus overlay open/blur/close and gates CURSOR_MARKER", () => {
    const overlay = createHandbookEditorOverlay({
      tui: { requestRender: () => {}, terminal: { rows: 24, columns: 80 } },
      theme: createIdentityTheme(),
      initialText: "# Branch Handbook\nLine two\n",
      onSave: () => {},
      done: () => {},
    });
    assert.equal(isFocusable(overlay), true);
    assert.equal(overlay.focused, false);

    let cur: object | null = overlay;
    let desc: PropertyDescriptor | undefined;
    while (cur && cur !== Object.prototype) {
      desc = Object.getOwnPropertyDescriptor(cur, "focused");
      if (desc) break;
      cur = Object.getPrototypeOf(cur);
    }
    assert.ok(desc);
    if (desc!.get) assert.equal(typeof desc!.set, "function");
    else assert.notEqual(desc!.writable, false);

    assert.doesNotThrow(() => {
      overlay.focused = true;
      assert.equal(overlay.focused, true);
      assert.ok(overlay.render(80).some((line) => line.includes(CURSOR_MARKER)), "focused overlay emits CURSOR_MARKER");
      overlay.focused = false;
      assert.equal(overlay.focused, false, "blurred overlay reports focused === false");
      assert.ok(!overlay.render(80).some((line) => line.includes(CURSOR_MARKER)), "blurred overlay omits CURSOR_MARKER");
    });
  });
});
