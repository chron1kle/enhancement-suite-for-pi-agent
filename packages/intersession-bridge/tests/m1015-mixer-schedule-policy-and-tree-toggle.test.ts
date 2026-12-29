import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import {
  ModelMixerOverlay,
  compactFallbackOrder,
  createFallbackOrderState,
  isFallbackOrderDirty,
  matchesMixerAltShiftLetter,
  matchesMixerCtrlS,
  matchesMixerCtrlShiftS,
  matchesMixerShiftAltM,
  toggleFallbackOrderModel,
  type ModelMixerData,
} from "../src/model-mixer-overlay.ts";
import {
  SchedulePolicyOverlay,
  deriveHandbookPath,
  extractHandbookSectionBody,
  isSchedulingPolicyEligibleProfile,
  matchesAltOnlyLetter,
  matchesAltShiftLetter,
  matchesScheduleOverwriteAllKey,
  matchesScheduleOverwriteSiblingsKey,
  matchesScheduleSaveKey,
  readSchedulingPolicyFromDisk,
  replaceHandbookSectionBody,
  selectSchedulePolicyWorkers,
  writeSchedulingPolicyToDisk,
  type SchedulePolicyData,
} from "../src/schedule-policy-overlay.ts";
import {
  createDelegationLiveWidget,
  matchesHideOfflineToggleKey,
  matchesModelMixerKey,
  type DelegationPanelData,
  type WorkerPanelEntry,
} from "../src/tui-panel.ts";
import { getMessages } from "../src/i18n/index.ts";

const THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
const waitTick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeTui(rows = 40): TUI {
  return {
    requestRender: () => {},
    terminal: { rows, columns: 120 },
  } as unknown as TUI;
}

function makeMixerData(overrides: Partial<ModelMixerData> = {}): ModelMixerData {
  return {
    sessions: [
      {
        name: "root",
        profile: "root",
        backend: "pi-rpc",
        status: "host_idle",
        depth: 0,
        isRoot: true,
      },
      {
        name: "worker-a",
        profile: "orch",
        backend: "pi-rpc",
        model: "acme/a",
        status: "idle",
        depth: 1,
        isRoot: false,
        pinnedModel: false,
      },
      {
        name: "worker-b",
        profile: "orch",
        backend: "pi-rpc",
        model: "acme/a",
        status: "idle",
        depth: 1,
        isRoot: false,
        pinnedModel: false,
      },
    ],
    models: [
      { id: "acme/a", provider: "acme", modelId: "a" },
      { id: "acme/b", provider: "acme", modelId: "b" },
      { id: "acme/c", provider: "acme", modelId: "c" },
      { id: "acme/d", provider: "acme", modelId: "d" },
    ],
    priorityChains: { orch: ["acme/a", "acme/b"] },
    fallbackChains: { orch: ["acme/a", "acme/b"] },
    ...overrides,
  };
}

function makeMixerOverlay(
  data: ModelMixerData,
  overrides: Partial<ConstructorParameters<typeof ModelMixerOverlay>[0]> = {},
) {
  let doneCount = 0;
  const overlay = new ModelMixerOverlay({
    tui: fakeTui(),
    theme: THEME,
    getData: () => data,
    apply: async () => ({ ok: true, message: "applied" }),
    done: () => {
      doneCount += 1;
    },
    ...overrides,
  });
  return { overlay, getDoneCount: () => doneCount };
}

function makeTreeEntry(
  name: string,
  overrides: Partial<WorkerPanelEntry["binding"]> = {},
): WorkerPanelEntry {
  const now = 1_700_000_000_000;
  return {
    binding: {
      name,
      cwd: "/tmp/work",
      cliPath: "cli.js",
      profileDir: "/tmp/work",
      status: "idle",
      profile: "orch",
      backend: "pi-rpc",
      parent: "root-node",
      depth: 1,
      children: [],
      tools: ["read"],
      model: "acme/a",
      thinkingLevel: "high",
      boundAt: now - 10_000,
      lastSeen: now,
      stateUpdatedAt: now,
      ...overrides,
    },
    live: {
      worker: name,
      activity: "idle",
      lines: [],
      updatedAt: now,
    },
  };
}

describe("M10.15 U1-C: Shift+Alt+M key rename", () => {
  it("matches shift+alt+m legacy/CSI-u/modifyOtherKeys and rejects plain/ctrl/alt/ctrl+alt", () => {
    for (const seq of [
      "\u001bM",
      "\u001b[109;4u",
      "\u001b[77;4u",
      "\u001b[109:77;4u",
      "\u001b[27;4;109~",
      "\u001b[27;4;77~",
    ]) {
      assert.equal(matchesModelMixerKey(seq), true, `should match ${JSON.stringify(seq)}`);
    }
    for (const seq of [
      "m",
      "M",
      "\u001b\r",
      "\u001b[109;3u",
      "\u001b[109;5u",
      "\u001b[109;7u",
      "\u001b[27;3;109~",
      "\u001b[27;5;109~",
      "\u001b[27;7;109~",
      "\u001bm",
    ]) {
      assert.equal(matchesModelMixerKey(seq), false, `should reject ${JSON.stringify(seq)}`);
    }
  });

  it("source registers shift+alt+m and docs/i18n drop legacy Ctrl+Alt+M", () => {
    const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    assert.ok(src.includes('registerShortcut("shift+alt+m"'));
    assert.equal(src.includes('registerShortcut("ctrl+alt+m"'), false);
    const en = getMessages("en");
    const zh = getMessages("zh");
    for (const dict of [en, zh]) {
      assert.ok(dict.help.delegationShortcuts.includes("Shift+Alt+M"));
      assert.equal(dict.help.delegationShortcuts.includes("Ctrl+Alt+M"), false);
      assert.ok(dict.mixer.shortcutHint.includes("Shift+Alt+M"));
      assert.equal(dict.mixer.shortcutHint.includes("Ctrl+Alt+M"), false);
    }
  });
});

describe("M10.15 U1-C: Alt+P PIN persistence across close/reopen", () => {
  it("persists immediately through onTogglePin and survives close/reopen; read-only blocks", async () => {
    const data = makeMixerData();
    const calls: Array<{ sessionName: string; pin: boolean }> = [];
    const { overlay, getDoneCount } = makeMixerOverlay(data, {
      onTogglePin: async (request) => {
        calls.push(request);
        const session = data.sessions.find((item) => item.name === request.sessionName);
        if (session) session.pinnedModel = request.pin;
        return { ok: true, message: "ok" };
      },
      canWrite: () => true,
    });
    assert.equal(overlay.render(120).map(stripAnsi).join("\n").includes("Pin: OFF"), true);
    overlay.handleInput("\u001bp");
    await waitTick();
    assert.deepEqual(calls, [{ sessionName: "worker-a", pin: true }]);
    assert.equal(overlay.render(120).map(stripAnsi).join("\n").includes("Pin: ON"), true);
    overlay.dispose();
    assert.equal(getDoneCount(), 1);

    // Reopen reads pinnedModel from persisted snapshot.
    const reopened = makeMixerOverlay(data, {
      onTogglePin: async () => ({ ok: true, message: "ok" }),
    });
    assert.equal(reopened.overlay.render(120).map(stripAnsi).join("\n").includes("Pin: ON"), true);
    reopened.overlay.dispose();

    // Read-only secondary window rejects and never calls onTogglePin.
    let blockedCalls = 0;
    const readOnly = makeMixerOverlay(makeMixerData(), {
      onTogglePin: async () => {
        blockedCalls += 1;
        return { ok: true, message: "ok" };
      },
      canWrite: () => false,
    });
    readOnly.overlay.handleInput("\u001bp");
    await waitTick();
    assert.equal(blockedCalls, 0);
    assert.ok(readOnly.overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().mixer.readOnly));
    readOnly.overlay.dispose();
  });
});

describe("M10.15 U1-C: Alt+O dual-tier fallback ordering", () => {
  it("hole-filling sequence algorithm: #1..#6 remove #1,#3,#4 then add yields #1->#3->#4->#7", () => {
    let state = createFallbackOrderState(["m1", "m2", "m3", "m4", "m5", "m6"]);
    assert.deepEqual(state.assignments, { m1: 1, m2: 2, m3: 3, m4: 4, m5: 5, m6: 6 });
    state = toggleFallbackOrderModel(state, "m1");
    state = toggleFallbackOrderModel(state, "m3");
    state = toggleFallbackOrderModel(state, "m4");
    assert.deepEqual(compactFallbackOrder(state), ["m2", "m5", "m6"]);
    state = toggleFallbackOrderModel(state, "n1");
    assert.equal(state.assignments.n1, 1);
    state = toggleFallbackOrderModel(state, "n2");
    assert.equal(state.assignments.n2, 3);
    state = toggleFallbackOrderModel(state, "n3");
    assert.equal(state.assignments.n3, 4);
    state = toggleFallbackOrderModel(state, "n4");
    assert.equal(state.assignments.n4, 7);
    assert.deepEqual(compactFallbackOrder(state), ["n1", "m2", "n2", "n3", "m5", "m6", "n4"]);
    const baseline = createFallbackOrderState(["m1", "m2", "m3", "m4", "m5", "m6"]);
    assert.equal(isFallbackOrderDirty(state, baseline), true);
  });

  it("Alt+O toggles Enter/Space, Ctrl+S/Alt+S save worker only, Ctrl+Shift+S confirms profile overwrite, modal hides main panel", async () => {
    const data = makeMixerData();
    const saves: Array<{ sessionName: string; profile: string; models: string[]; scope: string }> = [];
    const { overlay, getDoneCount } = makeMixerOverlay(data, {
      onSaveFallback: async (request) => {
        saves.push({ ...request });
        return { ok: true, message: "saved" };
      },
      canWrite: () => true,
    });
    const msgs = getMessages().mixer;
    overlay.handleInput("\u001bo");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes(msgs.fallbackTitle));
    // Cursor at acme/a -> toggle with Enter (unselect #1), then move to c and Space select.
    overlay.handleInput("\r");
    overlay.handleInput("\u001b[B");
    overlay.handleInput("\u001b[B");
    overlay.handleInput(" ");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes(msgs.fallbackUnsaved));
    // Ctrl+S saves single instance only.
    overlay.handleInput("\u0013");
    await waitTick();
    assert.equal(saves.length, 1);
    assert.equal(saves[0]!.scope, "worker");
    assert.equal(saves[0]!.sessionName, "worker-a");
    assert.deepEqual(saves[0]!.models, ["acme/c", "acme/b"]);
    // Alt+S (lowercase legacy) must NOT trigger Alt+Shift+S profile confirm.
    overlay.handleInput("\u001bs");
    await waitTick();
    assert.equal(saves.length, 2);
    assert.equal(saves[1]!.scope, "worker");
    assert.equal(overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm), false);
    // Ctrl+Shift+S opens confirm modal and hides main panel.
    overlay.handleInput("\u001b[83;6u");
    const modalRender = overlay.render(120).map(stripAnsi).join("\n");
    assert.ok(modalRender.includes(getMessages().confirmModal.confirm));
    assert.ok(modalRender.includes(getMessages().confirmModal.cancel));
    assert.equal(modalRender.includes("Model Mixer"), false, "main panel hidden while confirm modal active");
    // Esc cancels, restores main panel and preserves edit state.
    overlay.handleInput("\u001b");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes("Model Mixer"));
    // Reopen confirm and confirm -> profile scope.
    overlay.handleInput("\u001b[83;6u");
    overlay.handleInput("\r");
    await waitTick();
    assert.equal(saves.at(-1)!.scope, "profile");
    assert.equal(saves.at(-1)!.profile, "orch");
    // Unsaved exit confirmation: make dirty then Esc -> modal -> cancel -> Esc -> confirm closes.
    overlay.handleInput("\u001b[B");
    overlay.handleInput(" ");
    overlay.handleInput("\u001b");
    assert.ok(overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm));
    overlay.handleInput("\u001b");
    assert.equal(getDoneCount(), 0);
    overlay.handleInput("\u001b");
    overlay.handleInput("\r");
    assert.equal(getDoneCount(), 1);
    // Shift+Alt+M also routes through unsaved close confirmation.
    const second = makeMixerOverlay(makeMixerData(), { canWrite: () => true });
    second.overlay.handleInput("\u001bo");
    second.overlay.handleInput(" ");
    second.overlay.handleInput("\u001bM");
    assert.ok(second.overlay.render(120).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm));
    second.overlay.dispose();
    // Pure matcher exports
    assert.equal(matchesMixerCtrlS("\u0013"), true);
    assert.equal(matchesMixerCtrlShiftS("\u001b[83;6u"), true);
    assert.equal(matchesMixerAltShiftLetter("\u001bS", "s"), true);
    assert.equal(matchesMixerAltShiftLetter("\u001bs", "s"), false);
    assert.equal(matchesMixerShiftAltM("\u001bM"), true);
  });
});

describe("M10.15 U1-C: /delegation schedule-policy overlay and handbook helpers", () => {
  it("capability predicate and worker selection exclude discarded/leaf/light profiles with zero role literals", () => {
    const eligible = {
      id: "orch-a",
      tools: ["read"],
      enabled: true,
      canSpawnChildren: true,
      branchMemoryEnabled: true,
      branchMemoryLight: false,
    };
    assert.equal(isSchedulingPolicyEligibleProfile(eligible), true);
    assert.equal(isSchedulingPolicyEligibleProfile({ ...eligible, enabled: false }), false);
    assert.equal(isSchedulingPolicyEligibleProfile({ ...eligible, canSpawnChildren: false }), false);
    assert.equal(isSchedulingPolicyEligibleProfile({ ...eligible, branchMemoryEnabled: false }), false);
    assert.equal(isSchedulingPolicyEligibleProfile({ ...eligible, branchMemoryLight: true }), false);
    const profiles = {
      "orch-a": eligible,
      leaf: { id: "leaf", tools: [], canSpawnChildren: false, branchMemoryEnabled: true },
    };
    const selected = selectSchedulePolicyWorkers(
      [
        { name: "w-online", profile: "orch-a", status: "idle" },
        { name: "w-suspended", profile: "orch-a", status: "offline", lifecycle: "suspended" },
        { name: "w-discarded", profile: "orch-a", status: "offline", lifecycle: "discarded" },
        { name: "w-leaf", profile: "leaf", status: "idle" },
      ],
      profiles,
    );
    assert.deepEqual(selected.map((w) => w.name), ["w-online", "w-suspended"]);
    const src = readFileSync(new URL("../src/schedule-policy-overlay.ts", import.meta.url), "utf8");
    assert.equal(/['"`](orchestrator|proxy)['"`]/.test(src), false);
  });

  it("HANDBOOK.md path, 6-section init, legacy 5-section append, Amended by user preservation, 10k limit", () => {
    const base = mkdtempSync(join(tmpdir(), "pi-m1015-handbook-"));
    try {
      const sessionFile = join(base, "sess.jsonl");
      const handbookPath = deriveHandbookPath(sessionFile)!;
      assert.equal(handbookPath, join(base, "sess.branch-memory", "HANDBOOK.md"));
      const legacy = [
        "# Branch Handbook",
        "",
        "## Tacit Conventions",
        "tacit-content",
        "",
        "## Active Decisions",
        "active-content",
        "",
        "## Exploration Trail",
        "trail-content",
        "",
        "## Open / Suspended Questions",
        "open-content",
        "",
        "## Amended by user",
        "user-locked-content",
        "",
      ].join("\n");
      const next = replaceHandbookSectionBody(legacy, "slot6-content");
      assert.ok(next.includes("tacit-content"));
      assert.ok(next.includes("active-content"));
      assert.ok(next.includes("trail-content"));
      assert.ok(next.includes("open-content"));
      assert.ok(next.includes("user-locked-content"));
      assert.ok(next.includes("## Scheduling Policy"));
      assert.equal(extractHandbookSectionBody(next), "slot6-content");
      // Missing file -> skeleton with 6 sections.
      const missing = replaceHandbookSectionBody(undefined, "init-policy");
      for (const section of [
        "Tacit Conventions",
        "Active Decisions",
        "Exploration Trail",
        "Open / Suspended Questions",
        "Amended by user",
        "Scheduling Policy",
      ]) {
        assert.ok(missing.includes(`## ${section}`), `missing section ${section}`);
      }
      // Write/read disk roundtrip preserves Amended by user verbatim.
      const first = writeSchedulingPolicyToDisk(handbookPath, "first-policy");
      assert.equal(first.ok, true);
      assert.equal(readSchedulingPolicyFromDisk(handbookPath), "first-policy");
      const disk = readFileSync(handbookPath, "utf8");
      assert.ok(disk.includes("## Amended by user"));
      const second = writeSchedulingPolicyToDisk(handbookPath, "second-policy");
      assert.equal(second.ok, true);
      assert.equal(readSchedulingPolicyFromDisk(handbookPath), "second-policy");
      // 10,000 char cap.
      const tooLong = writeSchedulingPolicyToDisk(handbookPath, "x".repeat(10_001));
      assert.equal(tooLong.ok, false);
      assert.ok(existsSync(handbookPath));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("overlay tabs, unsaved modal hiding main panel, Ctrl+S/Alt+S, Ctrl+Shift+S siblings, Ctrl+Shift+A all, Alt variants, read-only", async () => {
    const data: SchedulePolicyData = {
      defaultTemplate: "default-policy",
      canWrite: true,
      targets: [
        { id: "w-a", profile: "orch", parent: "root", status: "idle", content: "a-policy" },
        { id: "w-b", profile: "orch", parent: "root", status: "offline", content: "" },
        { id: "w-c", profile: "orch", parent: "other", status: "idle", content: "" },
        { id: "w-d", profile: "orch", parent: "root", status: "offline", content: "" },
      ],
    };
    const calls: Array<{ kind: string; name?: string; names?: readonly string[]; text: string }> = [];
    let doneCount = 0;
    const overlay = new SchedulePolicyOverlay({
      tui: fakeTui(),
      theme: THEME,
      getData: () => data,
      onSaveDefault: (text) => {
        calls.push({ kind: "default", text });
        data.defaultTemplate = text;
        return { ok: true, message: "saved-default" };
      },
      onSaveWorker: (name, text) => {
        calls.push({ kind: "worker", name, text });
        const target = data.targets.find((item) => item.id === name);
        if (target) target.content = text;
        return { ok: true, message: "saved-worker" };
      },
      onOverwriteWorkers: (names, text) => {
        calls.push({ kind: "overwrite", names, text });
        for (const target of data.targets) {
          if (names.includes(target.id)) target.content = text;
        }
        return { ok: true, message: "overwritten" };
      },
      done: () => {
        doneCount += 1;
      },
    });
    // Writable focused contract + border alignment.
    overlay.focused = false;
    assert.equal(overlay.focused, false);
    overlay.focused = true;
    assert.equal(overlay.focused, true);
    const initial = overlay.render(100);
    for (const line of initial) assert.equal(visibleWidth(line), 100);
    const initialPlain = initial.map(stripAnsi).join("\n");
    assert.ok(initialPlain.includes(getMessages().schedulePolicy.defaultTemplateTab));
    assert.ok(initialPlain.includes("w-a") && initialPlain.includes("w-d"));
    // Type -> unsaved; Tab -> confirm modal hides main panel; Esc restores edits.
    overlay.handleInput("X");
    assert.ok(overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().schedulePolicy.unsavedBadge));
    overlay.handleInput("\t");
    const modal = overlay.render(100).map(stripAnsi).join("\n");
    assert.ok(modal.includes(getMessages().confirmModal.confirm));
    assert.equal(modal.includes(getMessages().schedulePolicy.defaultTemplateTitle), false);
    overlay.handleInput("\u001b");
    assert.ok(
      overlay
        .render(100)
        .map(stripAnsi)
        .join("\n")
        .replace(/▏/g, "")
        .includes("Xdefault-policy"),
    );
    // Ctrl+S saves default template.
    overlay.handleInput("\u0013");
    await waitTick();
    assert.deepEqual(calls.at(-1), { kind: "default", text: "Xdefault-policy" });
    // Switch to w-a and save current with Alt+S.
    overlay.handleInput("\t");
    overlay.handleInput("!");
    overlay.handleInput("\u001bs");
    await waitTick();
    assert.equal(calls.at(-1)!.kind, "worker");
    assert.equal(calls.at(-1)!.name, "w-a");
    assert.equal(calls.at(-1)!.text, "!a-policy");
    // Ctrl+Shift+S overwrites same-parent siblings (including self).
    overlay.handleInput("\u001b[83;6u");
    assert.ok(overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm));
    overlay.handleInput("\r");
    await waitTick();
    assert.deepEqual(calls.at(-1)!.names, ["w-a", "w-b", "w-d"]);
    // Alt+Shift+S also opens confirm; Esc cancels.
    overlay.handleInput("\u001bS");
    assert.ok(overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm));
    overlay.handleInput("\u001b");
    // Ctrl+Shift+A overwrites all targets.
    overlay.handleInput("\u001b[65;6u");
    overlay.handleInput("\r");
    await waitTick();
    assert.deepEqual(calls.at(-1)!.names, ["w-a", "w-b", "w-c", "w-d"]);
    // Alt+Shift+A opens confirm too.
    overlay.handleInput("\u001bA");
    assert.ok(overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm));
    overlay.handleInput("\u001b");
    // Default template Ctrl+Shift+S confirms overwrite all.
    overlay.handleInput("\u001b[Z");
    overlay.handleInput("\u001b[Z");
    overlay.handleInput("\u001b[Z");
    overlay.handleInput("\u001b[Z");
    overlay.handleInput("\u001b[83;6u");
    overlay.handleInput("\r");
    await waitTick();
    assert.equal(calls.at(-1)!.kind, "overwrite");
    assert.deepEqual(calls.at(-1)!.names, ["w-a", "w-b", "w-c", "w-d"]);
    // Unsaved exit confirm.
    overlay.handleInput("Z");
    overlay.handleInput("\u001b");
    assert.ok(overlay.render(100).map(stripAnsi).join("\n").includes(getMessages().confirmModal.confirm));
    overlay.handleInput("\r");
    assert.equal(doneCount, 1);

    // Matcher helpers strictness.
    assert.equal(matchesScheduleSaveKey("\u0013"), true);
    assert.equal(matchesScheduleSaveKey("\u001bs"), true);
    assert.equal(matchesScheduleSaveKey("\u001bS"), false);
    assert.equal(matchesAltOnlyLetter("\u001bs", "s"), true);
    assert.equal(matchesAltOnlyLetter("\u001bS", "s"), false);
    assert.equal(matchesAltShiftLetter("\u001bS", "s"), true);
    assert.equal(matchesScheduleOverwriteSiblingsKey("\u001b[83;6u"), true);
    assert.equal(matchesScheduleOverwriteAllKey("\u001b[65;6u"), true);

    // Read-only secondary window blocks all writes.
    let roCalls = 0;
    const ro = new SchedulePolicyOverlay({
      tui: fakeTui(),
      theme: THEME,
      getData: () => ({ defaultTemplate: "d", canWrite: false, targets: [] }),
      onSaveDefault: () => {
        roCalls += 1;
        return { ok: true, message: "no" };
      },
      onSaveWorker: () => {
        roCalls += 1;
        return { ok: true, message: "no" };
      },
      onOverwriteWorkers: () => {
        roCalls += 1;
        return { ok: true, message: "no" };
      },
      done: () => {},
    });
    ro.handleInput("\u0013");
    await waitTick();
    assert.equal(roCalls, 0);
    assert.ok(ro.render(100).map(stripAnsi).join("\n").includes(getMessages().schedulePolicy.readOnly));
    ro.dispose();
  });
});

describe("M10.15 U1-C: Agent Tree Alt+H offline toggle", () => {
  it("matches Alt+H variants and rejects plain/ctrl/ctrl+alt", () => {
    for (const seq of ["\u001bh", "\u001bH", "\u001b[104;3u", "\u001b[72;3u", "\u001b[27;3;104~"]) {
      assert.equal(matchesHideOfflineToggleKey(seq), true, `should match ${JSON.stringify(seq)}`);
    }
    for (const seq of ["h", "H", "\u001b[104;5u", "\u001b[104;7u", "\u001b[27;7;104~"]) {
      assert.equal(matchesHideOfflineToggleKey(seq), false, `should reject ${JSON.stringify(seq)}`);
    }
  });

  it("Alt+H hides offline sessions, preserves online descendants, clamps cursor, shows hidden count and toggles back", () => {
    const entries = [
      makeTreeEntry("w-online", { status: "idle", parent: "root-node" }),
      makeTreeEntry("w-susp", { status: "offline", lifecycle: "suspended", parent: "root-node" }),
      makeTreeEntry("w-child", { status: "idle", parent: "w-susp" }),
      makeTreeEntry("w-disc", { status: "offline", lifecycle: "discarded", parent: "root-node" }),
    ];
    const data: DelegationPanelData = {
      summary: {
        enabled: true,
        epoch: 1,
        deleted: false,
        active: 1,
        pendingIdle: 0,
        completeIdle: 1,
        ready: 0,
        offline: 2,
        error: 0,
        totalWorkers: 4,
      },
      workers: entries,
      expanded: true,
      tailLines: 5,
      maxVisibleRows: 10,
      rootActor: "root-node",
      activeSessionTarget: "root-node",
    };
    const widget = createDelegationLiveWidget(
      fakeTui(),
      THEME,
      () => data,
      () => () => {},
      { disableSpinner: true },
    );
    try {
      const before = widget.render(120).map(stripAnsi).join("\n");
      assert.ok(before.includes("w-susp"), "offline(suspended) visible before toggle");
      assert.ok(before.includes("w-child"), "online descendant visible before toggle");
      // Place cursor on the offline node that will be hidden.
      assert.equal(widget.focusFirst("w-susp"), true);
      assert.equal(widget.getSelectedSession(), "w-susp");
      widget.handleInput("\u001bh");
      const afterLines = widget.render(120).map(stripAnsi);
      const after = afterLines.join("\n");
      assert.equal(after.includes("w-susp"), false, "offline(suspended) hidden after Alt+H");
      assert.equal(after.includes("w-disc"), false, "offline(discarded) hidden after Alt+H");
      assert.ok(after.includes("w-child"), "online descendant of hidden offline node remains visible");
      assert.ok(after.includes("w-online"), "online sibling remains visible");
      assert.ok(after.includes(getMessages().tree.offlineHidden(2)), "hidden offline count shown");
      const selected = widget.getSelectedSession();
      assert.ok(selected && selected !== "w-susp", "cursor clamped to a visible row");
      // Toggle back with CSI-u Alt+H.
      widget.handleInput("\u001b[104;3u");
      assert.ok(widget.render(120).map(stripAnsi).join("\n").includes("w-susp"));
    } finally {
      widget.dispose();
    }
  });
});
