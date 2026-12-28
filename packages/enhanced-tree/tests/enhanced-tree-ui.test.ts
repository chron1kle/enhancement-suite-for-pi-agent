import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  initTheme,
  SessionManager,
  type KeybindingsManager,
  type SessionEntry,
  type SessionTreeNode,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, CURSOR_MARKER, getKeybindings, isFocusable, stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  EnhancedTreeSelectorComponent,
  isHiddenTailMetadataEntry,
  resolveEffectiveNavigationTarget,
} from "../src/enhanced-tree-ui.ts";
import { ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE } from "../src/prune.ts";
import type { EnhancedTreeAction, FilterMode } from "../src/types.ts";

function createStubTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
}

function makeAssistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("EnhancedTreeSelectorComponent supports native navigation, Tab range marking, Escape layered clear, and compact-range dispatch", () => {
  const sm = SessionManager.inMemory("/project");
  const u1 = sm.appendMessage({ role: "user", content: "First premise", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("First reply"));
  const u2 = sm.appendMessage({ role: "user", content: "Middle step", timestamp: Date.now() });
  const a2 = sm.appendMessage(makeAssistant("Middle reply"));
  sm.appendMessage({ role: "user", content: "Recent work", timestamp: Date.now() });
  const leaf = sm.appendMessage(makeAssistant("Recent reply"));

  const actions: EnhancedTreeAction[] = [];
  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    (action) => actions.push(action),
  );

  // Starts at active leaf; Enter without range mark dispatches normal navigate
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, leaf);
  component.handleInput("\r");
  assert.deepEqual(actions.pop(), { type: "navigate", targetEntryId: leaf });

  // Move up twice to a2, mark range anchor with Tab, then move up once to u2
  component.handleInput("\x1b[A"); // recent user
  component.handleInput("\x1b[A"); // a2
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, a2);

  component.handleInput("\t"); // Tab -> set anchor at a2
  assert.equal(component.getTreeList().getRangeAnchorId(), a2);

  component.handleInput("\x1b[A"); // move up to u2
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, u2);

  const rendered = component
    .render(120)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(rendered, /Range:\s+2 entries/);
  assert.match(rendered, /\[range mode\]/);

  // Enter while range is marked dispatches compact-range instead of navigate
  component.handleInput("\r");
  assert.deepEqual(actions.pop(), {
    type: "compact-range",
    anchorEntryId: a2,
    cursorEntryId: u2,
    startEntryId: u2,
    endEntryId: a2,
  });

  // Layered Escape: first clears search query, second clears range anchor, third closes tree
  component.handleInput("m");
  assert.equal(component.getTreeList().getSearchQuery(), "m");
  component.handleInput("\x1b"); // clear search
  assert.equal(component.getTreeList().getSearchQuery(), "");
  assert.equal(component.getTreeList().getRangeAnchorId(), a2);

  component.handleInput("\x1b"); // clear range anchor
  assert.equal(component.getTreeList().getRangeAnchorId(), null);
  assert.equal(actions.length, 0);

  component.handleInput("\x1b"); // close selector
  assert.deepEqual(actions.pop(), { type: "cancel" });
  void u1;
});

test("EnhancedTreeSelectorComponent dispatches prune-session and delete-subtree hotkeys and avoids search input conflicts", () => {
  const sm = SessionManager.inMemory("/project");
  sm.appendMessage({ role: "user", content: "Alpha", timestamp: Date.now() });
  const leaf = sm.appendMessage(makeAssistant("Beta"));

  const actions: EnhancedTreeAction[] = [];
  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    (action) => actions.push(action),
  );

  const helpText = component
    .render(140)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(helpText, /Alt\+P\/Shift\+P prune/);
  assert.match(helpText, /Del\/Shift\+D delete subtree/);

  // When searchQuery is empty: Shift+P -> prune-session, Shift+D -> delete-subtree
  component.handleInput("P");
  assert.deepEqual(actions.pop(), { type: "prune-session" });

  component.handleInput("D");
  assert.deepEqual(actions.pop(), { type: "delete-subtree", targetEntryId: leaf });

  // Alt+P and Delete also work directly
  component.handleInput("\x1bp");
  assert.deepEqual(actions.pop(), { type: "prune-session" });

  component.handleInput("\x1b[3~");
  assert.deepEqual(actions.pop(), { type: "delete-subtree", targetEntryId: leaf });

  // When typing a search query, Shift+P and Shift+D append characters instead of triggering prune/delete
  component.handleInput("b");
  component.handleInput("P");
  component.handleInput("D");
  assert.equal(component.getTreeList().getSearchQuery(), "bPD");
  assert.equal(actions.length, 0);
});

test("EnhancedTreeList never triggers toJSON/Proxy traps on CustomEntry.data or toolCall.arguments and bounds multi-MB text previews", () => {
  let trapHits = 0;
  const recordTrap = (label: string): never => {
    trapHits++;
    throw new Error(`Forbidden trap triggered: ${label}`);
  };

  const strictZeroAccessProxy = new Proxy(
    {},
    {
      get(_t, prop) {
        return recordTrap(`customData.get(${String(prop)})`);
      },
      ownKeys() {
        return recordTrap("customData.ownKeys");
      },
      getOwnPropertyDescriptor(_t, prop) {
        return recordTrap(`customData.gopd(${String(prop)})`);
      },
      has(_t, prop) {
        return recordTrap(`customData.has(${String(prop)})`);
      },
    },
  );

  const nestedTrapProxy = new Proxy(
    {},
    {
      get(_t, prop) {
        return recordTrap(`nestedArgs.get(${String(prop)})`);
      },
      ownKeys() {
        return recordTrap("nestedArgs.ownKeys");
      },
    },
  );

  const toJsonTrappedArgs = new Proxy(
    {
      summary: "ok",
      hugeBlob: nestedTrapProxy,
      giantText: "X".repeat(2_000_000),
    },
    {
      get(target, prop, receiver) {
        if (prop === "toJSON") {
          return recordTrap("toolCall.arguments.toJSON");
        }
        return Reflect.get(target, prop, receiver);
      },
    },
  );

  const ownToJsonArgs: Record<string, unknown> = {
    a: "alpha",
    toJSON() {
      return recordTrap("ownToJSON()");
    },
    nested: nestedTrapProxy,
  };

  const hugeTail = "Z".repeat(1_500_000);
  const now = Date.now();
  const ts = new Date(now).toISOString();

  const u1Id = "u1";
  const a1Id = "a1";
  const tr1Id = "tr1";
  const tr2Id = "tr2";
  const bashId = "bash1";
  const bashTrId = "bashtr1";
  const customId = "c1";
  const cmId = "cm1";
  const bsId = "bs1";
  const wsOnlyAId = "a_ws";

  const tree: SessionTreeNode[] = [
    {
      entry: {
        type: "message",
        id: u1Id,
        parentId: null,
        timestamp: ts,
        message: {
          role: "user",
          content: [
            { type: "text", text: "PREFIX-MARKER hello " },
            { type: "text", text: hugeTail },
          ],
          timestamp: now,
        },
      },
      children: [
        {
          entry: {
            type: "message",
            id: a1Id,
            parentId: u1Id,
            timestamp: ts,
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "tc_1",
                  name: "custom_heavy_tool",
                  arguments: toJsonTrappedArgs as unknown as Record<string, string>,
                },
                {
                  type: "toolCall",
                  id: "tc_2",
                  name: "custom_own_tojson_tool",
                  arguments: ownToJsonArgs as unknown as Record<string, string>,
                },
                {
                  type: "toolCall",
                  id: "tc_bash",
                  name: "bash",
                  arguments: { command: `   \n\techo bash-marker ${hugeTail}` },
                },
              ],
              api: "anthropic-messages",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "toolUse",
              timestamp: now,
            },
          },
          children: [
            {
              entry: {
                type: "message",
                id: tr1Id,
                parentId: a1Id,
                timestamp: ts,
                message: {
                  role: "toolResult",
                  toolCallId: "tc_1",
                  toolName: "custom_heavy_tool",
                  content: [{ type: "text", text: hugeTail }],
                  isError: false,
                  timestamp: now,
                },
              },
              children: [
                {
                  entry: {
                    type: "message",
                    id: tr2Id,
                    parentId: tr1Id,
                    timestamp: ts,
                    message: {
                      role: "toolResult",
                      toolCallId: "tc_2",
                      toolName: "custom_own_tojson_tool",
                      content: [{ type: "text", text: "ok" }],
                      isError: false,
                      timestamp: now,
                    },
                  },
                  children: [
                    {
                      entry: {
                        type: "message",
                        id: bashTrId,
                        parentId: tr2Id,
                        timestamp: ts,
                        message: {
                          role: "toolResult",
                          toolCallId: "tc_bash",
                          toolName: "bash",
                          content: [{ type: "text", text: "done" }],
                          isError: false,
                          timestamp: now,
                        },
                      },
                      children: [
                        {
                          entry: {
                            type: "custom",
                            customType: "delegation-state",
                            id: customId,
                            parentId: bashTrId,
                            timestamp: ts,
                            data: strictZeroAccessProxy,
                          },
                          children: [
                            {
                              entry: {
                                type: "custom_message",
                                customType: "note-plugin",
                                id: cmId,
                                parentId: customId,
                                timestamp: ts,
                                content: [
                                  { type: "text", text: "CM-MARKER " },
                                  { type: "text", text: hugeTail },
                                ],
                                display: true,
                              },
                              children: [
                                {
                                  entry: {
                                    type: "branch_summary",
                                    fromId: u1Id,
                                    id: bsId,
                                    parentId: cmId,
                                    timestamp: ts,
                                    summary: `BS-MARKER ${hugeTail}`,
                                  },
                                  children: [
                                    {
                                      entry: {
                                        type: "message",
                                        id: wsOnlyAId,
                                        parentId: bsId,
                                        timestamp: ts,
                                        message: {
                                          ...makeAssistant(""),
                                          content: [
                                            { type: "text", text: "   \n\t  ".repeat(200_000) },
                                          ],
                                        },
                                      },
                                      children: [],
                                    },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  void bashId;

  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    tree,
    wsOnlyAId,
    [],
    40,
    createStubTheme(),
    keybindings,
    () => {},
    undefined,
    undefined,
    "all",
  );

  // Render across all nodes in "all" mode (includes custom:delegation-state, toolResults, custom_message, branch_summary)
  const renderedAll = component
    .render(200)
    .map((line) => stripTerminalSequences(line))
    .join("\n");

  assert.equal(trapHits, 0, "Rendering EnhancedTreeList must trigger zero toJSON/Proxy traps");
  assert.match(renderedAll, /user: PREFIX-MARKER hello/);
  assert.match(renderedAll, /\[custom_heavy_tool: \{"summary":"ok","hugeBlob":\{\.\.\.\}/);
  assert.match(renderedAll, /\[custom_own_tojson_tool: \{"a":"alpha","nested":\{\.\.\.\}\}\]/);
  assert.match(renderedAll, /\[bash: echo bash-marker/);
  assert.match(renderedAll, /\[custom: delegation-state\]/);
  assert.match(renderedAll, /\[note-plugin\]: CM-MARKER/);
  assert.match(renderedAll, /\[branch summary\]: BS-MARKER/);
  assert.match(renderedAll, /assistant: \(no content\)/);

  // Verify every rendered line is strictly bounded (no multi-MB string leak into display lines)
  for (const line of renderedAll.split("\n")) {
    assert.ok(line.length <= 220, `Rendered line unexpectedly huge (${line.length} chars)`);
  }

  // Exercise incremental search over custom_message / user / branch_summary / custom nodes
  for (const ch of "delegation") {
    component.handleInput(ch);
  }
  const searchRendered = component
    .render(200)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(searchRendered, /\[custom: delegation-state\]/);
  assert.equal(trapHits, 0, "Searching EnhancedTreeList must trigger zero toJSON/Proxy traps");

  // Clear search and verify searching prefixes inside multi-MB messages still matches cleanly
  component.handleInput("\x1b");
  for (const ch of "CM-MARKER") {
    component.handleInput(ch);
  }
  const cmRendered = component
    .render(200)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(cmRendered, /\[note-plugin\]: CM-MARKER/);
  assert.equal(trapHits, 0);
});

test("Tab anti-mistake guard preserves range on second Tab at different node, keeps bidirectional symmetry, and clears only on anchor Tab or Esc", () => {
  const sm = SessionManager.inMemory("/project");
  const u1 = sm.appendMessage({ role: "user", content: "First premise", timestamp: Date.now() });
  const a1 = sm.appendMessage(makeAssistant("First reply"));
  const u2 = sm.appendMessage({ role: "user", content: "Middle step", timestamp: Date.now() });
  const a2 = sm.appendMessage(makeAssistant("Middle reply"));
  const u3 = sm.appendMessage({ role: "user", content: "Recent work", timestamp: Date.now() });
  const leaf = sm.appendMessage(makeAssistant("Recent reply"));

  const actions: EnhancedTreeAction[] = [];
  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    (action) => actions.push(action),
  );
  const treeList = component.getTreeList();

  // Top-down selection: mark older endpoint u2 via Tab -> move down to a2 -> press Tab again at a2
  component.handleInput("\x1b[A"); // u3
  component.handleInput("\x1b[A"); // a2
  component.handleInput("\x1b[A"); // u2
  assert.equal(treeList.getSelectedNode()?.entry.id, u2);
  component.handleInput("\t");
  assert.equal(treeList.getRangeAnchorId(), u2);

  component.handleInput("\x1b[B"); // move down to a2
  assert.equal(treeList.getSelectedNode()?.entry.id, a2);
  const topDownResolution = treeList.getCurrentRangeResolution();
  assert.ok(topDownResolution && topDownResolution.valid);

  // Second Tab on different node a2 must NOT clear anchor; must keep highlight and show clear notice
  component.handleInput("\t");
  assert.equal(treeList.getRangeAnchorId(), u2);
  assert.match(treeList.getStatusNotice() ?? "", /Range already marked/i);

  const renderedWithNotice = component
    .render(140)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(renderedWithNotice, /Range:\s+2 entries/);
  assert.match(renderedWithNotice, /Range already marked/);

  // Enter still dispatches compact-range (NOT navigate!)
  component.handleInput("\r");
  const topDownAction = actions.pop();
  assert.deepEqual(topDownAction, {
    type: "compact-range",
    anchorEntryId: u2,
    cursorEntryId: a2,
    startEntryId: u2,
    endEntryId: a2,
  });

  // Shift+M (reanchor) moves anchor from u2 to a2, then pressing Shift+M on anchor a2 clears it
  component.handleInput("M");
  assert.equal(treeList.getRangeAnchorId(), a2);
  assert.equal(treeList.getStatusNotice(), null);

  // Verify bottom-up (a2 -> u2) matches top-down (u2 -> a2) symmetrically
  component.handleInput("\x1b[A"); // move up to u2
  assert.equal(treeList.getSelectedNode()?.entry.id, u2);
  const bottomUpResolution = treeList.getCurrentRangeResolution();
  assert.ok(bottomUpResolution && bottomUpResolution.valid);
  assert.equal(bottomUpResolution.startEntryId, topDownResolution.startEntryId);
  assert.equal(bottomUpResolution.endEntryId, topDownResolution.endEntryId);
  assert.equal(bottomUpResolution.rangeEntries.length, topDownResolution.rangeEntries.length);
  assert.equal(bottomUpResolution.headEntries.length, topDownResolution.headEntries.length);
  assert.equal(bottomUpResolution.tailEntries.length, topDownResolution.tailEntries.length);
  assert.equal(bottomUpResolution.estimatedTokens, topDownResolution.estimatedTokens);

  // Pressing Tab on anchor a2 itself clears anchor
  component.handleInput("\x1b[B"); // back to a2
  assert.equal(treeList.getSelectedNode()?.entry.id, a2);
  component.handleInput("\t");
  assert.equal(treeList.getRangeAnchorId(), null);
  assert.equal(treeList.getStatusNotice(), null);

  // Re-test Shift+M same-node clear and Esc clear
  component.handleInput("M");
  assert.equal(treeList.getRangeAnchorId(), a2);
  component.handleInput("M");
  assert.equal(treeList.getRangeAnchorId(), null);

  component.handleInput("\t");
  assert.equal(treeList.getRangeAnchorId(), a2);
  component.handleInput("\x1b");
  assert.equal(treeList.getRangeAnchorId(), null);

  void u1;
  void a1;
  void u3;
  void leaf;
});

test("resolveEffectiveNavigationTarget full matrix across all 5 filterModes and UI Enter integration", () => {
  const ts = "2026-03-01T00:00:00.000Z";
  const nonAllModes: readonly FilterMode[] = ["default", "no-tools", "user-only", "labeled-only"];

  // 1. Single unbranched trailing chain of all 7 hidden metadata types
  const metaChainEntries: SessionEntry[] = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: ts,
      message: { role: "user", content: "Start", timestamp: 1 },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: ts,
      message: makeAssistant("Answer"),
    },
    {
      type: "custom",
      customType: "delegation-state",
      id: "m_custom",
      parentId: "a1",
      timestamp: ts,
      data: { ok: true },
    },
    {
      type: "label",
      id: "m_label",
      parentId: "m_custom",
      timestamp: ts,
      targetId: "a1",
      label: "saved",
    },
    {
      type: "context_edit",
      id: "m_edit",
      parentId: "m_label",
      timestamp: ts,
      targetId: "u1",
      replacement: { content: "edited" },
    },
    {
      type: "model_change",
      id: "m_model",
      parentId: "m_edit",
      timestamp: ts,
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    },
    {
      type: "thinking_level_change",
      id: "m_think",
      parentId: "m_model",
      timestamp: ts,
      thinkingLevel: "high",
    },
    {
      type: "session_info",
      id: "m_info",
      parentId: "m_think",
      timestamp: ts,
      name: "Title",
    },
    {
      type: "usage",
      id: "m_usage",
      parentId: "m_info",
      timestamp: ts,
      kind: "turn",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  ];
  for (const e of metaChainEntries.slice(2)) {
    assert.equal(isHiddenTailMetadataEntry(e), true);
  }
  for (const e of metaChainEntries.slice(0, 2)) {
    assert.equal(isHiddenTailMetadataEntry(e), false);
  }

  const visibleDefault = new Set(["u1", "a1"]);
  for (const mode of nonAllModes) {
    // Non-user node a1 advances through all 7 hidden metadata nodes to leaf m_usage
    assert.equal(
      resolveEffectiveNavigationTarget("a1", metaChainEntries, visibleDefault, mode),
      "m_usage",
      `Expected advancement in mode=${mode}`,
    );
  }
  // In 'all' mode, targetId is returned strictly untouched
  assert.equal(
    resolveEffectiveNavigationTarget("a1", metaChainEntries, visibleDefault, "all"),
    "a1",
  );

  // If ANY metadata node in the chain is visible (e.g. labeled custom in labeled-only mode), abort and return targetId
  const visibleWithLabeledCustom = new Set(["u1", "a1", "m_custom"]);
  for (const mode of nonAllModes) {
    assert.equal(
      resolveEffectiveNavigationTarget("a1", metaChainEntries, visibleWithLabeledCustom, mode),
      "a1",
    );
  }

  // 2. Hidden conversation / tool messages in tail must NEVER be skipped
  const hiddenDialogEntries: SessionEntry[] = [
    {
      type: "message",
      id: "u_root",
      parentId: null,
      timestamp: ts,
      message: { role: "user", content: "Q", timestamp: 1 },
    },
    {
      type: "message",
      id: "a_vis",
      parentId: "u_root",
      timestamp: ts,
      message: makeAssistant("Calling tool"),
    },
    {
      type: "custom",
      customType: "delegation-state",
      id: "meta_mid",
      parentId: "a_vis",
      timestamp: ts,
      data: {},
    },
    {
      type: "message",
      id: "hidden_tool",
      parentId: "meta_mid",
      timestamp: ts,
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "read",
        content: [{ type: "text", text: "data" }],
        isError: false,
        timestamp: 2,
      },
    },
  ];
  for (const mode of [...nonAllModes, "all"] as const) {
    assert.equal(
      resolveEffectiveNavigationTarget("a_vis", hiddenDialogEntries, new Set(["u_root", "a_vis"]), mode),
      "a_vis",
    );
  }

  // Also test hidden user, custom_message, branch_summary, compaction
  for (const blockingEntry of [
    {
      type: "message",
      id: "blocker",
      parentId: "a_vis",
      timestamp: ts,
      message: { role: "user", content: "Hidden user", timestamp: 3 },
    },
    {
      type: "custom_message",
      id: "blocker",
      parentId: "a_vis",
      timestamp: ts,
      customType: "note",
      content: "Hidden cm",
      display: true,
    },
    {
      type: "branch_summary",
      id: "blocker",
      parentId: "a_vis",
      timestamp: ts,
      fromId: "u_root",
      summary: "Hidden bs",
    },
    {
      type: "compaction",
      id: "blocker",
      parentId: "a_vis",
      timestamp: ts,
      summary: "Hidden comp",
      firstKeptEntryId: "a_vis",
      tokensBefore: 100,
    },
  ] satisfies SessionEntry[]) {
    assert.equal(isHiddenTailMetadataEntry(blockingEntry), false);
    const list: SessionEntry[] = [hiddenDialogEntries[0]!, hiddenDialogEntries[1]!, blockingEntry];
    for (const mode of [...nonAllModes, "all"] as const) {
      assert.equal(
        resolveEffectiveNavigationTarget("a_vis", list, new Set(["u_root", "a_vis"]), mode),
        "a_vis",
      );
    }
  }

  // 3. Branching below target (even when all children are hidden metadata) aborts and returns targetId
  const branchedMetaEntries: SessionEntry[] = [
    hiddenDialogEntries[0]!,
    hiddenDialogEntries[1]!,
    {
      type: "custom",
      customType: "delegation-state",
      id: "meta_1",
      parentId: "a_vis",
      timestamp: ts,
      data: { branch: 1 },
    },
    {
      type: "custom",
      customType: "delegation-state",
      id: "meta_2",
      parentId: "a_vis",
      timestamp: ts,
      data: { branch: 2 },
    },
  ];
  for (const mode of [...nonAllModes, "all"] as const) {
    assert.equal(
      resolveEffectiveNavigationTarget("a_vis", branchedMetaEntries, new Set(["u_root", "a_vis"]), mode),
      "a_vis",
    );
  }

  // 4. Selecting user or custom_message directly must NEVER advance past trailing hidden metadata
  const userAndCustomMsgWithMeta: SessionEntry[] = [
    {
      type: "message",
      id: "u_target",
      parentId: null,
      timestamp: ts,
      message: { role: "user", content: "Edit me", timestamp: 1 },
    },
    {
      type: "custom",
      customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
      id: "u_meta_leaf",
      parentId: "u_target",
      timestamp: ts,
      data: { targetLeafId: "u_target" },
    },
  ];
  const cmWithMeta: SessionEntry[] = [
    {
      type: "custom_message",
      id: "cm_target",
      parentId: null,
      timestamp: ts,
      customType: "pinned",
      content: "Edit custom message",
      display: true,
    },
    {
      type: "custom",
      customType: ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE,
      id: "cm_meta_leaf",
      parentId: "cm_target",
      timestamp: ts,
      data: { targetLeafId: "cm_target" },
    },
  ];
  for (const mode of [...nonAllModes, "all"] as const) {
    assert.equal(
      resolveEffectiveNavigationTarget("u_target", userAndCustomMsgWithMeta, new Set(["u_target"]), mode),
      "u_target",
    );
    assert.equal(
      resolveEffectiveNavigationTarget("cm_target", cmWithMeta, new Set(["cm_target"]), mode),
      "cm_target",
    );
  }

  // 5. End-to-end EnhancedTreeSelectorComponent Enter test with hidden leaf anchor
  const sm = SessionManager.inMemory("/project");
  const uRoot = sm.appendMessage({ role: "user", content: "Branch base", timestamp: 1 });
  const aBranch = sm.appendMessage(makeAssistant("Side assistant"));
  const hiddenState = sm.appendCustomEntry("delegation-state", { seq: 1 });
  const hiddenAnchor = sm.appendCustomEntry(ENHANCED_TREE_LEAF_ANCHOR_CUSTOM_TYPE, {
    targetLeafId: aBranch,
  });

  // Also test tree-shaped input directly
  assert.equal(
    resolveEffectiveNavigationTarget(aBranch, sm.getTree(), new Set([uRoot, aBranch]), "default"),
    hiddenAnchor,
  );
  void hiddenState;

  const actions: EnhancedTreeAction[] = [];
  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    (action) => actions.push(action),
    undefined,
    undefined,
    "default",
  );
  // In default mode, cursor lands on nearest visible node (aBranch), and pressing Enter advances to hiddenAnchor
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, aBranch);
  component.handleInput("\r");
  assert.deepEqual(actions.pop(), { type: "navigate", targetEntryId: hiddenAnchor });

  // Moving up to uRoot (user message) and pressing Enter must NOT rewrite targetEntryId
  component.handleInput("\x1b[A");
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, uRoot);
  component.handleInput("\r");
  assert.deepEqual(actions.pop(), { type: "navigate", targetEntryId: uRoot });
});

test("EnhancedTreeSelectorComponent marks entries before latest compaction boundary as [out], renders divider, clamps cross-boundary range, and guides Prune for fully compacted-out ranges", () => {
  const sm = SessionManager.inMemory("/project");
  const outU = sm.appendMessage({ role: "user", content: "Compacted out question", timestamp: 1 });
  const outA = sm.appendMessage(makeAssistant("Compacted out reply"));
  const keptU = sm.appendMessage({ role: "user", content: "First kept question", timestamp: 2 });
  sm.appendMessage(makeAssistant("First kept reply"));
  sm.appendCompaction("Earlier summary", keptU, 4000);
  const postU = sm.appendMessage({ role: "user", content: "Active follow-up", timestamp: 3 });
  const leaf = sm.appendMessage(makeAssistant("Active reply"));

  const actions: EnhancedTreeAction[] = [];
  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    (action) => actions.push(action),
  );

  const initialRendered = component
    .render(140)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  const lines = initialRendered.split("\n");
  const outULine = lines.find((line) => line.includes("Compacted out question"));
  const outALine = lines.find((line) => line.includes("Compacted out reply"));
  const dividerIdx = lines.findIndex((line) => line.includes("compaction boundary"));
  const keptULineIdx = lines.findIndex((line) => line.includes("First kept question"));
  const postULine = lines.find((line) => line.includes("Active follow-up"));

  assert.ok(outULine?.includes("[out]"));
  assert.ok(outALine?.includes("[out]"));
  assert.ok(dividerIdx >= 0 && keptULineIdx === dividerIdx + 1);
  assert.equal(lines[keptULineIdx]?.includes("[out]"), false);
  assert.equal(postULine?.includes("[out]"), false);

  // Move to postU, mark anchor, then move up across compaction boundary to outU -> clamped preview (NOT invalid)
  component.handleInput("\x1b[A"); // postU
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, postU);
  component.handleInput("\t");
  while (component.getTreeList().getSelectedNode()?.entry.id !== outU) {
    component.handleInput("\x1b[A");
  }

  const clampedRendered = component
    .render(160)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(clampedRendered, /◆ Range:/);
  assert.match(clampedRendered, /clamped to compaction boundary/);
  assert.match(clampedRendered, new RegExp(`Auto-aligned range start to latest compaction boundary \\(${keptU}\\)`));
  assert.doesNotMatch(clampedRendered, /Range invalid:/);

  // Pressing Enter dispatches compact-range with clamped startEntryId === keptU
  component.handleInput("\r");
  assert.deepEqual(actions.pop(), {
    type: "compact-range",
    anchorEntryId: postU,
    cursorEntryId: outU,
    startEntryId: keptU,
    endEntryId: postU,
  });

  // Entirely before firstKeptEntryId: outU..outA -> shows Range invalid with Prune guidance
  component.handleInput("M"); // reanchor at outU
  component.handleInput("\x1b[B"); // move to outA
  assert.equal(component.getTreeList().getSelectedNode()?.entry.id, outA);
  const invalidRendered = component
    .render(180)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(invalidRendered, /Range invalid:/);
  assert.match(invalidRendered, /Prune/i);

  // Verify boundary divider still appears in user-only mode even if firstKeptEntryId were a non-user entry
  const smNonUserKept = SessionManager.inMemory("/project");
  smNonUserKept.appendMessage({ role: "user", content: "Old user", timestamp: 1 });
  const keptAssistant = smNonUserKept.appendMessage(makeAssistant("Kept assistant boundary"));
  smNonUserKept.appendCompaction("Summary", keptAssistant, 2000);
  smNonUserKept.appendMessage({ role: "user", content: "Post user", timestamp: 2 });
  const userOnlyComponent = new EnhancedTreeSelectorComponent(
    smNonUserKept.getTree(),
    smNonUserKept.getLeafId(),
    smNonUserKept.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    () => {},
    undefined,
    undefined,
    "user-only",
  );
  const userOnlyLines = userOnlyComponent
    .render(140)
    .map((line) => stripTerminalSequences(line));
  assert.ok(userOnlyLines.find((line) => line.includes("Old user"))?.includes("[out]"));
  const uoDivIdx = userOnlyLines.findIndex((line) => line.includes("compaction boundary"));
  const uoPostIdx = userOnlyLines.findIndex((line) => line.includes("Post user"));
  assert.ok(uoDivIdx >= 0 && uoPostIdx === uoDivIdx + 1);
  assert.equal(userOnlyLines[uoPostIdx]?.includes("[out]"), false);

  void leaf;
});

test("M10.2.1 EnhancedTreeSelectorComponent Focusable get/set forwards focus cleanly to SearchLine and LabelInput", () => {
  assert.equal(Object.prototype.hasOwnProperty.call(Container.prototype, "focused"), false, "Container has no conflicting focused member");
  const protoDesc = Object.getOwnPropertyDescriptor(EnhancedTreeSelectorComponent.prototype, "focused");
  assert.ok(protoDesc);
  assert.equal(typeof protoDesc!.get, "function");
  assert.equal(typeof protoDesc!.set, "function");

  const sm = SessionManager.inMemory("/project");
  const u1 = sm.appendMessage({ role: "user", content: "Root prompt", timestamp: Date.now() });
  sm.appendMessage(makeAssistant("Reply"));
  const keybindings = getKeybindings() as unknown as KeybindingsManager;
  const component = new EnhancedTreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    sm.getBranch(),
    30,
    createStubTheme(),
    keybindings,
    () => {},
  );
  assert.equal(isFocusable(component), true);
  assert.equal(component.focused, false);

  // Simulate host TUI setFocus true -> false -> true.
  assert.doesNotThrow(() => {
    component.focused = true;
    assert.equal(component.focused, true);
    assert.ok(component.render(100).some((line) => line.includes(CURSOR_MARKER)), "SearchLine shows cursor when focused");

    component.focused = false;
    assert.equal(component.focused, false);
    assert.ok(!component.render(100).some((line) => line.includes(CURSOR_MARKER)), "no residual cursor when unfocused");

    component.focused = true;
    assert.equal(component.focused, true);
  });

  // Open label editor -> LabelInput forwards focused state to its inner Input; blur must clear all markers.
  // LabelInput.render uses pi-coding-agent keyHint(), which reads the global initialized Theme.
  initTheme("dark", false);
  component.getTreeList().onLabelEdit?.(u1, "label-x");
  assert.doesNotThrow(() => {
    component.focused = true;
    assert.equal(component.focused, true);
    assert.ok(component.render(100).some((line) => line.includes(CURSOR_MARKER)), "LabelInput inner Input focused");
    component.focused = false;
    assert.equal(component.focused, false, "blurred selector reads false while LabelInput open");
    assert.ok(!component.render(100).some((line) => line.includes(CURSOR_MARKER)), "no residual focus marker in children after blur");
  });
});
