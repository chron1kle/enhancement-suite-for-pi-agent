import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  isFocusable,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import { ErrorRulesEditorOverlay } from "../src/error-rules-editor.ts";
import {
  createDelegationLiveWidget,
  createSessionFullscreenComponent,
  DelegationCustomEditor,
  editorThemeFromHostTheme,
  type DelegationPanelData,
  type SessionFullscreenOptions,
} from "../src/tui-panel.ts";
import { terminalFocusTracker } from "../src/terminal-input-observer.ts";
import { getBridgeSpiRegistry, resetBridgeSpiRegistry } from "../src/spi.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  inverse: (text: string) => text,
  strikethrough: (text: string) => text,
} as unknown as Theme;

function fakeTui() {
  let renders = 0;
  const tui = {
    terminal: { rows: 30, columns: 100 },
    requestRender: () => { renders += 1; },
    setCursor: () => {},
    hideCursor: () => {},
    showCursor: () => {},
  } as unknown as TUI;
  return { tui, get renders() { return renders; } };
}

function createHostFocusSim() {
  const defaultEditor = {
    focused: true,
    render: () => [""],
    invalidate: () => {},
  };
  let focusedComponent: Component | null = defaultEditor;
  const setFocus = (next: Component | null) => {
    if (isFocusable(focusedComponent)) focusedComponent.focused = false;
    focusedComponent = next;
    if (isFocusable(next)) next.focused = true;
  };
  return {
    defaultEditor,
    get focusedComponent() { return focusedComponent; },
    setFocus,
  };
}

function findFocusedDescriptor(target: object): PropertyDescriptor | undefined {
  let cur: object | null = target;
  while (cur && cur !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(cur, "focused");
    if (desc) return desc;
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

function assertWritableFocused(target: object, label: string) {
  const desc = findFocusedDescriptor(target);
  assert.ok(desc, `${label}: focused property must exist on instance or prototype chain`);
  if (desc.get) {
    assert.equal(typeof desc.set, "function", `${label}: getter-only focused is forbidden`);
  } else {
    assert.notEqual(desc.writable, false, `${label}: non-writable focused data property is forbidden`);
  }
}

function panelData(workers: DelegationPanelData["workers"] = []): DelegationPanelData {
  return {
    summary: { enabled: true } as unknown as DelegationPanelData["summary"],
    workers,
    expanded: true,
    tailLines: 5,
    maxVisibleRows: 6,
    rootActor: "root",
    rootBusy: false,
  };
}

describe("M10.2.1 Focusable lifecycle & host setFocus compatibility", () => {
  it("ErrorRulesEditorOverlay: writable get/set descriptor and full host open/blur/switch/close lifecycle", () => {
    const protoDesc = Object.getOwnPropertyDescriptor(ErrorRulesEditorOverlay.prototype, "focused");
    assert.ok(protoDesc, "ErrorRulesEditorOverlay.prototype owns focused");
    assert.equal(typeof protoDesc.get, "function");
    assert.equal(typeof protoDesc.set, "function");

    const ui = fakeTui();
    let doneCalls = 0;
    const overlay = new ErrorRulesEditorOverlay({
      tui: ui.tui,
      theme: THEME,
      initialText: "{\n  \"rules\": []\n}\n",
      onSave: () => ({ ok: true }),
      done: () => { doneCalls += 1; },
    });
    assertWritableFocused(overlay, "ErrorRulesEditorOverlay");

    const host = createHostFocusSim();
    assert.equal(isFocusable(overlay), true);
    assert.equal(overlay.focused, false, "initial unfocused before host mounts");

    assert.doesNotThrow(() => host.setFocus(overlay), "open setFocus(overlay)");
    assert.equal(overlay.focused, true, "open -> focused === true");
    assert.equal(host.defaultEditor.focused, false);

    assert.doesNotThrow(() => host.setFocus(overlay), "repeated setFocus is idempotent");
    assert.equal(overlay.focused, true);

    const sibling = { focused: false, render: () => [""], invalidate: () => {} };
    assert.doesNotThrow(() => host.setFocus(sibling), "switching focus to another dialog");
    assert.equal(overlay.focused, false, "after blur focused must return false");
    assert.equal(sibling.focused, true);

    host.setFocus(overlay);
    assert.equal(overlay.focused, true);
    assert.doesNotThrow(() => overlay.handleInput("\u001b"), "Esc close does not throw");
    assert.equal(doneCalls, 1, "clean Esc invokes done()");
    assert.doesNotThrow(() => host.setFocus(host.defaultEditor), "close restores default editor");
    assert.equal(overlay.focused, false, "closed overlay reports focused === false");
    assert.equal(host.defaultEditor.focused, true);

    // Dirty Esc path also safe under focus switches.
    overlay.handleInput("x");
    assert.doesNotThrow(() => {
      host.setFocus(overlay);
      overlay.handleInput("\u001b");
      host.setFocus(host.defaultEditor);
    });
    assert.equal(overlay.focused, false);

    assert.doesNotThrow(() => {
      overlay.dispose();
      overlay.focused = true;
      overlay.focused = false;
    });
    assert.equal(overlay.focused, false);
  });

  it("createSessionFullscreenComponent: host setFocus(true/false) leaves component, editor and tree state consistent", () => {
    const ui = fakeTui();
    terminalFocusTracker.setFocused(true);
    let activeTarget = "worker-a";
    const options: SessionFullscreenOptions = {
      initialTarget: "worker-a",
      getRootActor: () => "root",
      getRootStatus: () => ({ busy: false }),
      getEntries: () => [],
      getTreeData: () => panelData(),
      getActiveTarget: () => activeTarget,
      setActiveTarget: (next) => { activeTarget = next; },
      onSwitchToRoot: () => {},
      onReturnFocus: () => {},
      onDirectSteer: async (worker, instruction) => ({
        worker,
        instruction,
        at: Date.now(),
        recentLines: [],
        memoTargets: [],
        delivered: true,
      }),
      onAbort: async () => {},
      loadHistory: async () => [],
      subscribe: () => () => {},
    };
    const component = createSessionFullscreenComponent(ui.tui, THEME, () => {}, options);
    try {
      assertWritableFocused(component, "createSessionFullscreenComponent");
      assert.equal(isFocusable(component), true);
      assert.equal(component.focused, false, "internal initial focus owner is tree (preserved pre-setFocus)");

      const editorCursorPresent = () => {
        const lines = component.render(100);
        const range = component.renderRanges.editorRange!;
        return lines
          .slice(range.start, range.end + 1)
          .some((line) => line.includes(CURSOR_MARKER));
      };

      const host = createHostFocusSim();
      assert.doesNotThrow(() => host.setFocus(component));
      assert.equal(component.focused, true, "host setFocus(component) writes true and getter reflects true");
      assert.equal(editorCursorPresent(), true, "inner Editor really focused and emits CURSOR_MARKER");

      // Internal toggle back to tree still works and keeps getter consistent.
      component.handleInput!("\u001b\u000f");
      assert.equal(component.focused, false, "Ctrl+Alt+O toggles inner owner back to tree");

      // Re-focus via host while tree owns inner focus -> setter must actually switch to editor focus.
      assert.doesNotThrow(() => host.setFocus(component));
      assert.equal(component.focused, true);
      assert.equal(editorCursorPresent(), true);

      // Host blur -> must write false, getter must return false, inner editor must lose cursor marker.
      assert.doesNotThrow(() => {
        component.focused = false;
      });
      assert.equal(component.focused, false, "after blur component.focused === false");
      assert.equal(editorCursorPresent(), false, "inner editor no longer draws cursor when blurred");

      // Idempotent blur and repeated focus cycles.
      assert.doesNotThrow(() => {
        component.focused = false;
        component.focused = true;
        component.focused = true;
        component.focused = false;
      });
      assert.equal(component.focused, false);
      assert.equal(editorCursorPresent(), false);

      // Host close lifecycle: restore default editor.
      host.setFocus(component);
      assert.equal(component.focused, true);
      assert.doesNotThrow(() => host.setFocus(host.defaultEditor));
      assert.equal(component.focused, false);
      assert.equal(host.defaultEditor.focused, true);
    } finally {
      component.dispose!();
    }

    assert.doesNotThrow(() => {
      component.focused = true;
      component.focused = false;
    });
    assert.equal(component.focused, false);
  });

  it("createSessionFullscreenComponent: standalone Pending prune line preserves writable focused contract", () => {
    resetBridgeSpiRegistry();
    try {
      getBridgeSpiRegistry().setPendingPseudoCompactNotice({ pendingCount: 2, deferredByDraft: true });
      const ui = fakeTui();
      const options: SessionFullscreenOptions = {
        initialTarget: "worker-a",
        getRootActor: () => "root",
        getRootStatus: () => ({ busy: false }),
        getEntries: () => [],
        getTreeData: () => panelData(),
        getActiveTarget: () => "worker-a",
        setActiveTarget: () => {},
        onSwitchToRoot: () => {},
        onReturnFocus: () => {},
        onDirectSteer: async (worker, instruction) => ({
          worker,
          instruction,
          at: Date.now(),
          recentLines: [],
          memoTargets: [],
          delivered: true,
        }),
        onAbort: async () => {},
        loadHistory: async () => [],
        subscribe: () => () => {},
      };
      const component = createSessionFullscreenComponent(ui.tui, THEME, () => {}, options);
      try {
        assertWritableFocused(component, "createSessionFullscreenComponent");
        const host = createHostFocusSim();
        host.setFocus(component);
        assert.equal(component.focused, true);
        const lines = component.render(100);
        const editorRange = component.renderRanges.editorRange!;
        assert.match(lines[editorRange.start - 1]!, /Pending prune: 2/);
        assert.match(lines[editorRange.start - 2]!, /Viewing \/ Input:/);
        assert.equal(lines.at(-1)!.includes("Pending prune"), false);
        host.setFocus(host.defaultEditor);
        assert.equal(component.focused, false);
      } finally {
        component.dispose!();
      }
    } finally {
      resetBridgeSpiRegistry();
    }
  });

  it("createDelegationLiveWidget & DelegationCustomEditor: Focusable descriptors writable and host focus safe", () => {
    const ui = fakeTui();
    const widget = createDelegationLiveWidget(
      ui.tui,
      THEME,
      () => panelData(),
      () => () => {},
    );
    try {
      assertWritableFocused(widget, "DelegationLiveWidget");
      assert.equal(widget.focused, false);
      const host = createHostFocusSim();
      assert.doesNotThrow(() => {
        host.setFocus(widget);
        assert.equal(widget.focused, true);
        host.setFocus(host.defaultEditor);
        assert.equal(widget.focused, false);
      });
    } finally {
      widget.dispose();
    }

    const editor = new DelegationCustomEditor(
      ui.tui,
      editorThemeFromHostTheme(THEME),
      { matches: () => false, getKeys: () => [] } as unknown as KeybindingsManager,
      { canFocusTree: () => false, focusTree: () => {} },
    );
    try {
      assertWritableFocused(editor, "DelegationCustomEditor");
      const ownDesc = Object.getOwnPropertyDescriptor(editor, "focused");
      assert.equal(ownDesc?.writable, true, "DelegationCustomEditor inherits writable data focused field");
      const host = createHostFocusSim();
      assert.doesNotThrow(() => {
        host.setFocus(editor);
        assert.equal(editor.focused, true);
        host.setFocus(host.defaultEditor);
        assert.equal(editor.focused, false);
      });
    } finally {
      editor.dispose();
    }
  });
});
