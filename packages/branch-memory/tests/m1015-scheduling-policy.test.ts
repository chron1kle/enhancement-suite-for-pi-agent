import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isFocusable, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  ACTIVE_DECISIONS_SECTION,
  BRANCH_HANDBOOK_PROTOCOL,
  buildTransientHandbookMessage,
  createHandbookEditorOverlay,
  DEFAULT_HANDBOOK_TEMPLATE,
  EMPTY_BRANCH_HANDBOOK_NOTICE,
  EXPLORATION_TRAIL_COLD_THRESHOLD,
  getBranchMemoryPaths,
  HANDBOOK_SECTIONS,
  LEGACY_ACTIVE_DECISIONS_SECTION,
  MAX_HANDBOOK_CHARS,
  parseHandbookMarkdown,
  projectHandbookForContext,
  readHandbookContent,
  resolveCanonicalHandbookSection,
  SCHEDULING_POLICY_SECTION,
  USER_AMENDED_SECTION,
} from "../src/index.ts";
import { getMessages } from "../src/i18n/index.ts";
import {
  cleanTempDir,
  createBranchMemoryHarness,
  createIdentityTheme,
  getMessageText,
  makeAssistantText,
  makeTempDir,
  makeUser,
} from "./test-harness.ts";

const LEGACY_5_SECTION_FILE = [
  "# Branch Handbook",
  "",
  "## Tacit Conventions",
  "",
  "- Legacy convention preserved",
  "",
  "## Active Decisions & Scheduling Overrides",
  "",
  "- Legacy decision preserved",
  "- Legacy scheduling override preserved",
  "",
  "## Exploration Trail",
  "",
  "- Legacy finding preserved",
  "",
  "## Open / Suspended Questions",
  "",
  "- Legacy question preserved",
  "",
  "## Amended by user",
  "",
  "- [user] Legacy user standing rule",
  "",
].join("\n");

function assertClosedBox(rows: string[], width: number): void {
  assert.ok(rows.length >= 7);
  for (const row of rows) {
    assert.equal(visibleWidth(row), width);
  }
  const plain = rows.map((r) => stripTerminalSequences(r));
  assert.ok(plain[0]!.startsWith("╭") && plain[0]!.endsWith("╮"));
  assert.ok(plain[plain.length - 1]!.startsWith("╰") && plain[plain.length - 1]!.endsWith("╯"));
  for (let i = 1; i < plain.length - 1; i++) {
    if (i === 2 || i === plain.length - 3) continue; // header / footer separators
    assert.ok(plain[i]!.startsWith("│ ") && plain[i]!.endsWith(" │"));
  }
}

describe("M10.15 U1-A: 6-section HANDBOOK with hot Scheduling Policy partition", () => {
  it("defines 6 canonical sections with stable 0..4 order, exports constants, and produces the exact 6-heading template", () => {
    assert.equal(HANDBOOK_SECTIONS.length, 6);
    assert.deepEqual([...HANDBOOK_SECTIONS], [
      "Tacit Conventions",
      ACTIVE_DECISIONS_SECTION,
      "Exploration Trail",
      "Open / Suspended Questions",
      USER_AMENDED_SECTION,
      SCHEDULING_POLICY_SECTION,
    ]);
    assert.equal(ACTIVE_DECISIONS_SECTION, "Active Decisions");
    assert.equal(LEGACY_ACTIVE_DECISIONS_SECTION, "Active Decisions & Scheduling Overrides");
    assert.equal(SCHEDULING_POLICY_SECTION, "Scheduling Policy");
    assert.equal(resolveCanonicalHandbookSection(LEGACY_ACTIVE_DECISIONS_SECTION), ACTIVE_DECISIONS_SECTION);
    assert.equal(resolveCanonicalHandbookSection(ACTIVE_DECISIONS_SECTION), ACTIVE_DECISIONS_SECTION);
    assert.equal(resolveCanonicalHandbookSection(SCHEDULING_POLICY_SECTION), SCHEDULING_POLICY_SECTION);
    assert.equal(resolveCanonicalHandbookSection("Unknown Section"), undefined);

    assert.equal(DEFAULT_HANDBOOK_TEMPLATE, [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "",
      "## Active Decisions",
      "",
      "## Exploration Trail",
      "",
      "## Open / Suspended Questions",
      "",
      "## Amended by user",
      "",
      "## Scheduling Policy",
      "",
    ].join("\n"));

    const parsed = parseHandbookMarkdown(DEFAULT_HANDBOOK_TEMPLATE);
    assert.deepEqual(parsed.presentSectionOrder, [
      "Tacit Conventions",
      "Active Decisions",
      "Exploration Trail",
      "Open / Suspended Questions",
      "Amended by user",
      "Scheduling Policy",
    ]);
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /all 6 sections/i);
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /Scheduling Policy/);
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /modify this section with caution/i);
  });

  it("hot-mounts Scheduling Policy in full even beyond 1500 chars while only Exploration Trail cold-folds", () => {
    const longPolicyLine = `- [P0] policy rule ${"p".repeat(60)}`;
    const longPolicyText = Array.from({ length: 40 }, (_, i) => `${longPolicyLine} #${i}`).join("\n");
    const longColdDetail = `cold-continuation ${"x".repeat(80)}`;
    const longTrailHeader = "- Cold exploration entry";
    const md = [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "",
      "- Convention A",
      "",
      "## Active Decisions",
      "",
      "- Decision A",
      "",
      "## Exploration Trail",
      "",
      Array.from({ length: 30 }, (_, i) => `${longTrailHeader} #${i}\n  ${longColdDetail}`).join("\n\n"),
      "",
      "## Open / Suspended Questions",
      "",
      "- Question A",
      "",
      "## Amended by user",
      "",
      "- [user] User rule A",
      "",
      "## Scheduling Policy",
      "",
      longPolicyText,
      "",
    ].join("\n");

    const projected = projectHandbookForContext(md, { todayLocal: "2026-12-29" });
    assert.equal(projected.coldFolded, true);
    assert.ok(projected.explorationTrailChars > EXPLORATION_TRAIL_COLD_THRESHOLD);
    assert.ok(projected.foldedEntryCount >= 20);
    assert.match(projected.text, /\[Cold Layer Summary\]/);
    assert.match(projected.text, /`Exploration Trail`/);
    assert.match(projected.text, /- Convention A/);
    assert.match(projected.text, /- Decision A/);
    assert.match(projected.text, /- Question A/);
    assert.match(projected.text, /- \[user\] User rule A/);
    // Every single Scheduling Policy line remains hot-mounted verbatim.
    for (let i = 0; i < 40; i++) {
      assert.ok(projected.text.includes(`${longPolicyLine} #${i}`), `policy line #${i} must stay hot`);
    }
    assert.equal(projected.text.includes("x".repeat(80)), false, "cold trail continuations folded");
    // The cold summary notice references only Exploration Trail, and Scheduling Policy stays a full section.
    const coldNoteLine = projected.text.split("\n").find((l) => l.includes("[Cold Layer Summary]"))!;
    assert.ok(coldNoteLine.includes("`Exploration Trail`"));
    assert.equal(coldNoteLine.includes(SCHEDULING_POLICY_SECTION), false);
    const policySection = projected.text.slice(projected.text.indexOf(`## ${SCHEDULING_POLICY_SECTION}`));
    for (let i = 0; i < 40; i++) {
      assert.ok(policySection.includes(`${longPolicyLine} #${i}`), `policy section line #${i} must stay hot`);
    }

    const msg = buildTransientHandbookMessage({ handbookText: md, todayLocal: "2026-12-29" })!;
    assert.ok(getMessageText(msg).includes(`${longPolicyLine} #39`));
    assert.ok(getMessageText(msg).includes("[Cold Layer Summary]"));
  });

  it("reads legacy 5-section HANDBOOK.md losslessly, accepts legacy alias writes, and smoothly upgrades to 6 sections", async () => {
    const tmp = makeTempDir("pi-m1015-legacy5-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      sm.appendMessage(makeUser("Init"));
      sm.appendMessage(makeAssistantText("Ready"));
      await harness.emitEvent("agent_settled", { aborted: false });

      writeFileSync(paths.handbookPath, LEGACY_5_SECTION_FILE, "utf8");

      const readRes = await harness.callTool("handbook_update", { action: "read" });
      assert.notEqual(readRes.isError, true);
      assert.match(readRes.content[0].text, /Legacy decision preserved/);
      assert.match(readRes.content[0].text, /Legacy scheduling override preserved/);
      assert.match(readRes.content[0].text, /Legacy user standing rule/);
      assert.doesNotMatch(readRes.content[0].text, /## Scheduling Policy/);

      const ctx = await harness.runContext([makeUser("Check legacy hot mount")]);
      const mounted = ctx.messages
        .map(getMessageText)
        .find((text) => text.startsWith("[Branch Handbook]"))!;
      assert.ok(mounted, "expected [Branch Handbook] mount for legacy 5-section file");
      assert.match(mounted, /Legacy decision preserved/);
      assert.match(mounted, /Legacy scheduling override preserved/);
      assert.doesNotMatch(mounted, /\[Cold Layer Summary\]/);

      // Legacy tool-call section name still hits section 2 without error.
      const aliasAppend = await harness.callTool("handbook_update", {
        action: "append_item",
        section: LEGACY_ACTIVE_DECISIONS_SECTION,
        content: "New decision via legacy alias",
      });
      assert.notEqual(aliasAppend.isError, true);
      assert.match(aliasAppend.content[0].text, /append_item \(Active Decisions\)/);
      const upgraded = readHandbookContent(paths);
      assert.match(upgraded, /Legacy convention preserved/);
      assert.match(upgraded, /Legacy decision preserved/);
      assert.match(upgraded, /Legacy scheduling override preserved/);
      assert.match(upgraded, /Legacy finding preserved/);
      assert.match(upgraded, /Legacy question preserved/);
      assert.match(upgraded, /- \[user\] Legacy user standing rule/);
      assert.match(upgraded, /New decision via legacy alias/);
      assert.match(upgraded, /^## Active Decisions$/m);
      assert.match(upgraded, /^## Scheduling Policy$/m);
      assert.equal(upgraded.includes(LEGACY_ACTIVE_DECISIONS_SECTION), false);

      // Canonical writes to Scheduling Policy continue to work on the upgraded file.
      const policyAppend = await harness.callTool("handbook_update", {
        action: "append_item",
        section: SCHEDULING_POLICY_SECTION,
        content: "Migrated natural-language scheduling policy",
      });
      assert.notEqual(policyAppend.isError, true);
      assert.match(readHandbookContent(paths), /Migrated natural-language scheduling policy/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("lets agents edit Scheduling Policy without allowUserAmended while enforcing Amended by user lock and 10,000-char cap", async () => {
    const tmp = makeTempDir("pi-m1015-permissions-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      // All 4 mutation actions work on Scheduling Policy without allowUserAmended.
      const append = await harness.callTool("handbook_update", {
        action: "append_item",
        section: SCHEDULING_POLICY_SECTION,
        content: "Prefer isolated working trees",
      });
      assert.notEqual(append.isError, true);
      assert.equal(append.details.userAuthorized, undefined);
      assert.match(readHandbookContent(paths), /- Prefer isolated working trees/);

      const replace = await harness.callTool("handbook_update", {
        action: "replace_section",
        section: SCHEDULING_POLICY_SECTION,
        content: "- Prefer isolated working trees\n- Verify before promoting",
      });
      assert.notEqual(replace.isError, true);
      assert.match(readHandbookContent(paths), /- Verify before promoting/);

      const remove = await harness.callTool("handbook_update", {
        action: "remove_item",
        section: SCHEDULING_POLICY_SECTION,
        match: "isolated working trees",
      });
      assert.notEqual(remove.isError, true);
      assert.equal(remove.details.removedCount, 1);
      assert.doesNotMatch(readHandbookContent(paths), /isolated working trees/);

      const setFull = await harness.callTool("handbook_update", {
        action: "set_full",
        content: `${DEFAULT_HANDBOOK_TEMPLATE.trimEnd()}\n\n- Updated policy via set_full\n`,
      });
      assert.notEqual(setFull.isError, true);
      assert.match(readHandbookContent(paths), /- Updated policy via set_full/);

      // Seed a genuine Amended by user entry (authorized), then verify the hard lock is intact.
      const authorizedAmended = await harness.callTool("handbook_update", {
        action: "append_item",
        section: USER_AMENDED_SECTION,
        content: "Standing user rule",
        allowUserAmended: true,
      });
      assert.equal(authorizedAmended.isError, undefined);
      assert.equal(authorizedAmended.details.userAuthorized, true);

      // Amended by user hard lock remains untouched.
      for (const payload of [
        { action: "replace_section", section: USER_AMENDED_SECTION, content: "- overwritten" },
        { action: "append_item", section: USER_AMENDED_SECTION, content: "injected" },
        { action: "remove_item", section: USER_AMENDED_SECTION, match: "Standing" },
      ]) {
        const res = await harness.callTool("handbook_update", payload);
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /allowUserAmended:\s*true/);
      }
      const dropAmended = readHandbookContent(paths).replace(/## Amended by user[\s\S]*$/, "");
      const dropRes = await harness.callTool("handbook_update", {
        action: "set_full",
        content: dropAmended,
      });
      assert.equal(dropRes.isError, true);
      assert.match(dropRes.content[0].text, /allowUserAmended:\s*true/);

      // Global MAX_HANDBOOK_CHARS cap still blocks oversized Scheduling Policy writes.
      const tooLong = await harness.callTool("handbook_update", {
        action: "replace_section",
        section: SCHEDULING_POLICY_SECTION,
        content: `- ${"x".repeat(MAX_HANDBOOK_CHARS + 1)}`,
      });
      assert.equal(tooLong.isError, true);
      assert.match(tooLong.content[0].text, new RegExp(`${MAX_HANDBOOK_CHARS} character limit`));
      assert.equal(readHandbookContent(paths).length <= MAX_HANDBOOK_CHARS, true);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("declares 6 sections and caution warnings in protocol, tool schema, and en/zh /handbook editor", async () => {
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Six-section capture guide/);
    for (const section of HANDBOOK_SECTIONS) {
      assert.ok(BRANCH_HANDBOOK_PROTOCOL.includes(section), `protocol missing ${section}`);
    }
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Modify this section with caution/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, new RegExp(LEGACY_ACTIVE_DECISIONS_SECTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(BRANCH_HANDBOOK_PROTOCOL, /scheduling\/priority overrides/);

    const harness = createBranchMemoryHarness({ resetBridge: true });
    const tool = harness.tools.get("handbook_update")!;
    const sectionVariants = (tool.parameters as {
      properties: { section: { anyOf: Array<{ const?: string; description?: string }>; description?: string } };
    }).properties.section;
    const sectionConsts = sectionVariants.anyOf.map((v) => v.const);
    for (const section of HANDBOOK_SECTIONS) {
      assert.ok(sectionConsts.includes(section), `schema missing ${section}`);
    }
    assert.ok(sectionConsts.includes(LEGACY_ACTIVE_DECISIONS_SECTION), "schema missing legacy alias");
    const toolText = [
      tool.description,
      tool.promptSnippet ?? "",
      ...(tool.promptGuidelines ?? []),
      sectionVariants.description ?? "",
      ...sectionVariants.anyOf.map((v) => v.description ?? ""),
    ].join("\n");
    assert.match(toolText, /Modify this section with caution/);
    assert.match(toolText, /Scheduling Policy/);
    assert.match(toolText, /6 sections/);
    assert.doesNotMatch(toolText, /scheduling\/priority overrides/);

    // /handbook editor renders all 6 headings, bilingual caution suffix, closed frame, writable focused.
    const sixSectionDoc = DEFAULT_HANDBOOK_TEMPLATE.trimEnd();
    for (const locale of ["en", "zh"] as const) {
      const msgs = getMessages(locale);
      assert.match(msgs.editorSchedulingCaution, locale === "zh" ? /谨慎修改该分区/ : /Modify this section with caution/);
      assert.match(msgs.editorFooterHint, /§6/);

      const overlay = createHandbookEditorOverlay({
        tui: { requestRender: () => {}, terminal: { rows: 40, columns: 120 } },
        theme: createIdentityTheme(),
        initialText: sixSectionDoc,
        locale,
        onSave: () => {},
        done: () => {},
      });
      assert.equal(isFocusable(overlay), true);
      overlay.focused = true;
      assert.equal(overlay.focused, true);
      assert.ok(overlay.render(120).some((r) => r.includes(CURSOR_MARKER)));
      const rows = overlay.render(120);
      assertClosedBox(rows, 120);
      const plain = rows.map((r) => stripTerminalSequences(r)).join("\n");
      for (const section of HANDBOOK_SECTIONS) {
        assert.ok(plain.includes(`## ${section}`), `editor missing ${section} (${locale})`);
      }
      assert.ok(plain.includes(msgs.editorSchedulingCaution));
      assert.ok(plain.includes(msgs.editorProtectedLock));
      assert.ok(plain.includes(msgs.editorFooterHint));
      assert.equal(overlay.getText(), sixSectionDoc, "virtual suffixes must not pollute buffer");
      overlay.focused = false;
      assert.equal(overlay.focused, false);
    }
  });
});

describe("M10.15 U3-A P1-1: Turn 1 pre-seeded HANDBOOK.md mount without .git/HEAD", () => {
  it("mounts inherited Scheduling Policy on Turn 1 and initializes companion repo preserving seeded content", async () => {
    const tmp = makeTempDir("pi-m1015-preseeded-turn1-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);
      const seeded = [
        "# Branch Handbook",
        "",
        "## Tacit Conventions",
        "",
        "- Project conventions",
        "",
        "## Active Decisions",
        "",
        "- Decision A",
        "",
        "## Exploration Trail",
        "",
        "- Finding B",
        "",
        "## Open / Suspended Questions",
        "",
        "- Question C",
        "",
        "## Amended by user",
        "",
        "- [user] Standing rule D",
        "",
        "## Scheduling Policy",
        "",
        "- Inherited scheduling policy for Turn 1",
        "",
      ].join("\n");
      mkdirSync(join(paths.companionDir), { recursive: true });
      writeFileSync(paths.handbookPath, seeded, "utf8");
      assert.equal(existsSync(join(paths.companionDir, ".git", "HEAD")), false);

      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      await harness.emitEvent("session_start", { reason: "startup" });
      const turn1 = await harness.runContext([makeUser("Turn 1 task")]);
      const mounted = turn1.messages.map(getMessageText).find((text) => text.startsWith("[Branch Handbook]"));
      assert.ok(mounted, "Turn 1 must mount [Branch Handbook] from pre-seeded HANDBOOK.md");
      assert.match(mounted, /Inherited scheduling policy for Turn 1/);
      assert.match(mounted, /## Scheduling Policy/);
      assert.match(mounted, /- \[user\] Standing rule D/);

      // Companion repo was initialized lazily without overwriting the seeded content.
      assert.equal(existsSync(join(paths.companionDir, ".git", "HEAD")), true);
      assert.equal(readHandbookContent(paths), seeded);
    } finally {
      cleanTempDir(tmp);
    }
  });
});
