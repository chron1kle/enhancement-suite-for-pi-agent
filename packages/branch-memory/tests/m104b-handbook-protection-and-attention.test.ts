import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  BRANCH_HANDBOOK_PROTOCOL,
  buildTransientContextMessages,
  buildTransientContextTailMessage,
  buildTransientHandbookMessage,
  DEFAULT_HANDBOOK_TEMPLATE,
  EMPTY_BRANCH_HANDBOOK_NOTICE,
  EXPLORATION_TRAIL_COLD_THRESHOLD,
  extractHandbookMetadata,
  getBranchMemoryPaths,
  HANDBOOK_SECTIONS,
  HandbookCache,
  hasSubstantiveHandbookContent,
  parseHandbookMarkdown,
  projectHandbookForContext,
  readHandbookContent,
  runCompanionGit,
  USER_AMENDED_SECTION,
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

const LEGACY_4_SECTION_EMPTY = [
  "# Branch Handbook",
  "",
  "## Tacit Conventions",
  "",
  "## Active Decisions & Scheduling Overrides",
  "",
  "## Exploration Trail",
  "",
  "## Open / Suspended Questions",
  "",
].join("\n");

describe("M10.4b Req 2: Amended by user 5th protected section, legacy compat & fenced heading parser", () => {
  it("keeps the 5 original canonical sections in stable 0..4 order ahead of the M10.15 6th section", () => {
    assert.deepEqual([...HANDBOOK_SECTIONS].slice(0, 5), [
      "Tacit Conventions",
      "Active Decisions",
      "Exploration Trail",
      "Open / Suspended Questions",
      "Amended by user",
    ]);
    assert.equal(HANDBOOK_SECTIONS.length, 6);
    assert.equal(HANDBOOK_SECTIONS[5], "Scheduling Policy");
    assert.equal(USER_AMENDED_SECTION, "Amended by user");
    assert.match(DEFAULT_HANDBOOK_TEMPLATE, /^## Amended by user$/m);
    assert.match(DEFAULT_HANDBOOK_TEMPLATE, /^## Scheduling Policy$/m);
    assert.equal(hasSubstantiveHandbookContent(DEFAULT_HANDBOOK_TEMPLATE), false);
    assert.equal(hasSubstantiveHandbookContent(LEGACY_4_SECTION_EMPTY), false);
    assert.equal(
      hasSubstantiveHandbookContent(`${DEFAULT_HANDBOOK_TEMPLATE}<!-- empty note -->\n(none)\n`),
      false,
    );
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /all 6 sections/i);
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /Amended by user/);
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /Scheduling Policy/);
    assert.match(EMPTY_BRANCH_HANDBOOK_NOTICE, /modify this section with caution/i);
  });

  it("ignores ## headings inside backtick and tilde fenced code blocks in parseHandbookMarkdown", () => {
    const md = [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "",
      "- Real convention",
      "```markdown",
      "## Amended by user",
      "- Fake user entry inside backtick fence",
      "```",
      "",
      "## Exploration Trail",
      "",
      "~~~~md",
      "## Open / Suspended Questions",
      "```",
      "still inside 4-tilde fence",
      "~~~",
      "still inside 4-tilde fence too",
      "~~~~",
      "- After tilde fence",
      "",
      "```foo`bar",
      "## Active Decisions & Scheduling Overrides",
      "- Not inside a backtick fence because info string contains a backtick",
      "",
      "## Amended by user",
      "",
      "- Real user rule",
      "",
    ].join("\n");

    const parsed = parseHandbookMarkdown(md);
    assert.ok(parsed.sections.get("Tacit Conventions")!.includes("## Amended by user"));
    assert.ok(
      parsed.sections.get("Tacit Conventions")!.includes("- Fake user entry inside backtick fence"),
    );
    assert.ok(parsed.sections.get("Exploration Trail")!.includes("## Open / Suspended Questions"));
    assert.ok(parsed.sections.get("Exploration Trail")!.includes("- After tilde fence"));
    // Info string with backtick did NOT open a fence, so the next ## heading still split properly.
    assert.deepEqual(
      parsed.sections.get("Active Decisions")!.filter(Boolean),
      ["- Not inside a backtick fence because info string contains a backtick"],
    );
    assert.deepEqual(
      parsed.sections.get("Amended by user")!.filter(Boolean),
      ["- Real user rule"],
    );

    // Code-fence fake heading must not emit false patrol or count toward Amended by user.
    const fenceOnly = [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "```md",
      "## Amended by user",
      "- [until: 2020-01-01] fake expired inside fence",
      "- [P0] fake P0 inside fence",
      "```",
      "",
    ].join("\n");
    const meta = extractHandbookMetadata(fenceOnly, "2026-12-26");
    assert.equal(meta.hasUserAmended, false);
    assert.equal(meta.userAmendedItemCount, 0);
    assert.equal(meta.p0Count, 0);
    assert.deepEqual(meta.expiredUntilDates, []);
  });

  it("reads, projects, and losslessly upgrades legacy 4-/5-section HANDBOOK.md files", async () => {
    const tmp = makeTempDir("pi-m104b-legacy4-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      sm.appendMessage(makeUser("Init"));
      sm.appendMessage(makeAssistantText("Ready"));
      await harness.emitEvent("agent_settled", { aborted: false });

      const legacyWithContent = [
        "# Branch Handbook",
        "",
        "## Tacit Conventions",
        "",
        "- Legacy convention preserved",
        "",
        "## Active Decisions & Scheduling Overrides",
        "",
        "- Legacy decision preserved",
        "",
        "## Exploration Trail",
        "",
        "- Legacy finding preserved",
        "",
        "## Open / Suspended Questions",
        "",
        "- Legacy question preserved",
        "",
      ].join("\n");
      writeFileSync(paths.handbookPath, legacyWithContent, "utf8");

      // Reading and projecting legacy 4-section files must succeed without fabricating a phantom header.
      const readRes = await harness.callTool("handbook_update", { action: "read" });
      assert.notEqual(readRes.isError, true);
      assert.match(readRes.content[0].text, /Legacy convention preserved/);
      assert.doesNotMatch(readRes.content[0].text, /## Amended by user/);
      assert.doesNotMatch(readRes.content[0].text, /## Scheduling Policy/);

      const projected = projectHandbookForContext(legacyWithContent, { todayLocal: "2026-12-26" });
      assert.doesNotMatch(projected.text, /## Amended by user/);
      assert.doesNotMatch(projected.text, /## Scheduling Policy/);
      assert.equal(projected.metadata.hasUserAmended, false);

      // Normal append to non-protected section succeeds losslessly and appends canonical empty 5th/6th sections.
      const appendRes = await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "New convention after upgrade",
      });
      assert.notEqual(appendRes.isError, true);
      const upgraded = readHandbookContent(paths);
      assert.match(upgraded, /Legacy convention preserved/);
      assert.match(upgraded, /Legacy decision preserved/);
      assert.match(upgraded, /Legacy finding preserved/);
      assert.match(upgraded, /Legacy question preserved/);
      assert.match(upgraded, /New convention after upgrade/);
      assert.match(upgraded, /## Amended by user/);
      assert.match(upgraded, /## Scheduling Policy/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("blocks both write bypasses fail-closed, logs user-authorized commits on approval, and keeps /handbook unrestricted", async () => {
    const tmp = makeTempDir("pi-m104b-protect-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      const harness = createBranchMemoryHarness({
        sessionManager: sm,
        resetBridge: true,
        customUiHandler: async (factory) =>
          await new Promise((resolve) => {
            const comp = factory(
              { requestRender: () => {}, terminal: { rows: 30, columns: 100 } },
              createIdentityTheme(),
              {},
              resolve,
            );
            // Jump to the end of the 6-section template (under ## Amended by user) and type a user rule.
            for (let i = 0; i < 11; i++) comp.handleInput("\x1b[B");
            comp.handleInput("- User shared rule via /handbook");
            comp.handleInput("\x13"); // Ctrl+S
          }),
      });

      // Verify schema includes 6th section, legacy alias, and allowUserAmended boolean.
      const tool = harness.tools.get("handbook_update")!;
      const props = (tool.parameters as {
        properties: {
          section: { anyOf: Array<{ const?: string }> };
          allowUserAmended?: { type?: string; description?: string };
        };
      }).properties;
      assert.ok(props.section.anyOf.some((v) => v.const === "Amended by user"));
      assert.ok(props.section.anyOf.some((v) => v.const === "Scheduling Policy"));
      assert.ok(props.section.anyOf.some((v) => v.const === "Active Decisions & Scheduling Overrides"));
      assert.equal(props.allowUserAmended?.type, "boolean");
      assert.match(props.allowUserAmended?.description ?? "", /explicit user approval/i);

      // 1. /handbook human editor directly edits Amended by user with zero restriction.
      await harness.runCommand("handbook", "edit", "tui");
      assert.match(readHandbookContent(paths), /User shared rule via \/handbook/);

      // Add a matching line in Tacit Conventions so we can verify cross-section remove_item isolation.
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "Agent shared rule note",
      });

      const headBeforeRefusals = runCompanionGit(paths.companionDir, ["rev-parse", "HEAD"]);
      const diskBeforeRefusals = readHandbookContent(paths);

      // 2. Direct replace_section / append_item / remove_item on Amended by user -> fail-closed.
      for (const payload of [
        { action: "replace_section", section: "Amended by user", content: "- overwritten" },
        { action: "append_item", section: "Amended by user", content: "injected" },
        { action: "remove_item", section: "Amended by user", match: "shared rule" },
        { action: "replace_section", section: "Amended by user", content: "- x", allowUserAmended: false },
      ]) {
        const res = await harness.callTool("handbook_update", payload);
        assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(payload)}`);
        assert.match(res.content[0].text, /Amended by user/);
        assert.match(res.content[0].text, /allowUserAmended:\s*true/);
      }

      // 3. set_full dropping, altering, or clearing Amended by user -> fail-closed.
      const dropAmended = diskBeforeRefusals.replace(/## Amended by user[\s\S]*$/, "");
      const alterAmended = diskBeforeRefusals.replace("User shared rule", "Tampered user rule");
      for (const badFull of [dropAmended, alterAmended]) {
        const res = await harness.callTool("handbook_update", { action: "set_full", content: badFull });
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /allowUserAmended:\s*true/);
      }

      assert.equal(runCompanionGit(paths.companionDir, ["rev-parse", "HEAD"]), headBeforeRefusals);
      assert.equal(readHandbookContent(paths), diskBeforeRefusals);

      // 4. Bypass #1: remove_item omitting section deletes ONLY from the 4 standard sections.
      const crossRemove = await harness.callTool("handbook_update", {
        action: "remove_item",
        match: "shared rule",
      });
      assert.notEqual(crossRemove.isError, true);
      assert.equal(crossRemove.details.removedCount, 1);
      assert.match(crossRemove.content[0].text, /skipped protected "Amended by user"/);
      const afterCrossRemove = readHandbookContent(paths);
      assert.doesNotMatch(afterCrossRemove, /Agent shared rule note/);
      assert.match(afterCrossRemove, /User shared rule via \/handbook/);
      assert.doesNotMatch(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /user-authorized/,
      );

      // 5. set_full preserving Amended by user verbatim while editing another section -> allowed (no user-authorized tag).
      const safeFull = afterCrossRemove.replace(
        "## Tacit Conventions",
        "## Tacit Conventions\n\n- Preserved user section edit",
      );
      const safeFullRes = await harness.callTool("handbook_update", {
        action: "set_full",
        content: safeFull,
      });
      assert.notEqual(safeFullRes.isError, true);
      assert.equal(safeFullRes.details.userAuthorized, undefined);
      assert.doesNotMatch(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /user-authorized/,
      );

      // 6. Authorized mutations with allowUserAmended: true succeed and record user-authorized in git commit message.
      const authAppend = await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Amended by user",
        content: "Approved addition",
        allowUserAmended: true,
      });
      assert.notEqual(authAppend.isError, true);
      assert.equal(authAppend.details.userAuthorized, true);
      assert.match(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /user-authorized/,
      );

      const authCrossRemove = await harness.callTool("handbook_update", {
        action: "remove_item",
        match: "Approved addition",
        allowUserAmended: true,
      });
      assert.notEqual(authCrossRemove.isError, true);
      assert.equal(authCrossRemove.details.removedCount, 1);
      assert.equal(authCrossRemove.details.userAuthorized, true);
      assert.match(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /user-authorized/,
      );

      const authReplace = await harness.callTool("handbook_update", {
        action: "replace_section",
        section: "Amended by user",
        content: "- Updated with approval",
        allowUserAmended: true,
      });
      assert.notEqual(authReplace.isError, true);
      assert.equal(authReplace.details.userAuthorized, true);
      assert.match(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /user-authorized/,
      );

      const authFull = await harness.callTool("handbook_update", {
        action: "set_full",
        content: readHandbookContent(paths).replace("Updated with approval", "Full-set with approval"),
        allowUserAmended: true,
      });
      assert.notEqual(authFull.isError, true);
      assert.equal(authFull.details.userAuthorized, true);
      assert.match(
        runCompanionGit(paths.companionDir, ["log", "-1", "--pretty=%s"]),
        /user-authorized/,
      );

      // 7. Reject sneaky set_full injecting Amended by user content on a fresh empty template.
      const sm2 = SessionManager.create(tmp, sessionDir);
      const harness2 = createBranchMemoryHarness({ sessionManager: sm2, resetBridge: false });
      const sneaky = DEFAULT_HANDBOOK_TEMPLATE.replace(
        "## Scheduling Policy",
        "- Sneaky agent rule\n\n## Scheduling Policy",
      );
      const sneakyRes = await harness2.callTool("handbook_update", {
        action: "set_full",
        content: sneaky,
      });
      assert.equal(sneakyRes.isError, true);
      assert.match(sneakyRes.content[0].text, /allowUserAmended:\s*true/);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("updates BRANCH_HANDBOOK_PROTOCOL with 6-section protection, hot/cold tiers, tags and patrol rules", () => {
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Six-section capture guide/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Scheduling Policy/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Modify this section with caution/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Active Decisions/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /Amended by user/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /allowUserAmended: true/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /user-authorized/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /1500/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /\[P0\]/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /\[user\]/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /\[until: YYYY-MM-DD\]/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /\[Patrol Hint\]/);
    assert.match(BRANCH_HANDBOOK_PROTOCOL, /cold-folded `Exploration Trail` details/);
  });
});

describe("M10.4b Req 3: Hot/cold projection, inline tag patrol & 3 projection defect fixes", () => {
  it("cold-folds Exploration Trail over threshold while keeping hot sections and [P0] entries verbatim and preserving disk text", async () => {
    assert.equal(EXPLORATION_TRAIL_COLD_THRESHOLD, 1500);

    const longColdDetail = "detail-line ".repeat(40).trim();
    const longSingleLine = `- Huge cold bullet ${"x".repeat(260)}`;
    const md = [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "",
      "- Keep imports sorted",
      "",
      "## Active Decisions & Scheduling Overrides",
      "",
      "- Freeze release branch on Friday",
      "",
      "## Exploration Trail",
      "",
      "### Finding A: Cold multi-line",
      "",
      `- [until: 2026-12-20] Cold summary header A`,
      `  ${longColdDetail}`,
      "```md",
      "## Fake section inside cold block",
      "```",
      "",
      "- [P0] Critical invariant: never drop lease check",
      "  line 2 of P0 invariant must remain verbatim in hot projection",
      `  ${"p0-detail ".repeat(20).trim()}`,
      "",
      `- Cold entry B ${"b".repeat(50)}`,
      `  ${longColdDetail}`,
      `  ${longColdDetail}`,
      "",
      longSingleLine,
      "",
      "## Open / Suspended Questions",
      "",
      "- Confirm cache TTL default",
      "",
      "## Amended by user",
      "",
      "- [user] Prefer concise natural-language summaries",
      "",
    ].join("\n");

    const projected = projectHandbookForContext(md, { todayLocal: "2026-12-26" });
    assert.equal(projected.coldFolded, true);
    assert.ok(projected.explorationTrailChars > EXPLORATION_TRAIL_COLD_THRESHOLD);
    assert.ok(projected.foldedEntryCount >= 3);
    // Hot sections intact verbatim.
    assert.match(projected.text, /- Keep imports sorted/);
    assert.match(projected.text, /- Freeze release branch on Friday/);
    assert.match(projected.text, /- Confirm cache TTL default/);
    assert.match(projected.text, /- \[user\] Prefer concise natural-language summaries/);
    // [P0] item inside Exploration Trail stays hot in full.
    assert.match(projected.text, /- \[P0\] Critical invariant: never drop lease check/);
    assert.match(projected.text, /line 2 of P0 invariant must remain verbatim in hot projection/);
    // Cold entries keep first line / heading only; bulky continuations are folded away.
    assert.match(projected.text, /### Finding A: Cold multi-line/);
    assert.match(projected.text, /- \[until: 2026-12-20\] Cold summary header A/);
    assert.equal(projected.text.includes(longColdDetail), false);
    assert.equal(projected.text.includes("x".repeat(260)), false);
    assert.match(projected.text, /…/);
    assert.match(projected.text, /\[Cold Layer Summary\]/);
    assert.match(projected.text, /handbook_update\(\{ action: "read" \}\)/);

    // At or below threshold: NO cold folding.
    const shortMd = [
      "# Branch Handbook",
      "",
      "## Exploration Trail",
      "",
      `- Short entry\n  ${"s".repeat(200)}`,
      "",
    ].join("\n");
    const shortProj = projectHandbookForContext(shortMd, { todayLocal: "2026-12-26" });
    assert.equal(shortProj.coldFolded, false);
    assert.doesNotMatch(shortProj.text, /\[Cold Layer Summary\]/);

    // All-[P0] Exploration Trail over threshold: stays fully hot with zero misleading cold notice.
    const allP0 = [
      "# Branch Handbook",
      "",
      "## Exploration Trail",
      "",
      `- [P0] Entry 1\n  ${"k".repeat(900)}`,
      "",
      `- [P0] Entry 2\n  ${"m".repeat(900)}`,
      "",
    ].join("\n");
    const allP0Proj = projectHandbookForContext(allP0, { todayLocal: "2026-12-26" });
    assert.equal(allP0Proj.coldFolded, false);
    assert.equal(allP0Proj.foldedEntryCount, 0);
    assert.doesNotMatch(allP0Proj.text, /\[Cold Layer Summary\]/);

    // Disk file stays 100% intact and handbook_update({ action: "read" }) returns full text.
    const tmp = makeTempDir("pi-m104b-cold-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      const res = await harness.callTool("handbook_update", {
        action: "set_full",
        content: md,
        allowUserAmended: true,
      });
      assert.notEqual(res.isError, true);

      const ctxRes = await harness.runContext([makeUser("Check cold mount")]);
      const mounted = getMessageText(ctxRes.messages[ctxRes.messages.length - 1]!);
      assert.match(mounted, /\[Cold Layer Summary\]/);
      assert.equal(mounted.includes(longColdDetail), false);

      const fullRead = await harness.callTool("handbook_update", { action: "read" });
      assert.ok(fullRead.content[0].text.includes(longColdDetail));
      assert.ok(readFileSync(paths.handbookPath, "utf8").includes(longColdDetail));
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("emits a single concise [Patrol Hint] only when expired [until: YYYY-MM-DD] or non-empty Amended by user is present", () => {
    const cleanMd = [
      "# Branch Handbook",
      "",
      "## Tacit Conventions",
      "",
      "- Today tag [until: 2026-12-26]",
      "- Future tag [until: 2027-01-15]",
      "",
      "## Amended by user",
      "",
      "<!-- empty user section -->",
      "(none)",
      "",
    ].join("\n");
    const cleanMsg = buildTransientHandbookMessage({
      handbookText: cleanMd,
      todayLocal: "2026-12-26",
      timestamp: 12345,
    })!;
    assert.equal(cleanMsg.timestamp, 12345);
    assert.doesNotMatch(getMessageText(cleanMsg), /\[Patrol Hint\]/);

    const expiredOnlyMd = cleanMd.replace("2026-12-26", "2026-12-25");
    const expiredMsg = buildTransientHandbookMessage({
      handbookText: expiredOnlyMd,
      todayLocal: "2026-12-26",
    })!;
    const expiredLines = getMessageText(expiredMsg).split("\n").filter((l) => l.startsWith("[Patrol Hint]"));
    assert.equal(expiredLines.length, 1);
    assert.match(expiredLines[0]!, /2026-12-25/);
    assert.match(expiredLines[0]!, /ask_user/);
    assert.match(expiredLines[0]!, /never silently alter/i);

    const amendedOnlyMd = [
      "# Branch Handbook",
      "",
      "## Amended by user",
      "",
      "- Always run typecheck",
      "",
    ].join("\n");
    const amendedMsg = buildTransientHandbookMessage({
      handbookText: amendedOnlyMd,
      todayLocal: "2026-12-26",
    })!;
    const amendedLines = getMessageText(amendedMsg).split("\n").filter((l) => l.startsWith("[Patrol Hint]"));
    assert.equal(amendedLines.length, 1);
    assert.match(amendedLines[0]!, /Amended by user/);
    assert.match(amendedLines[0]!, /allowUserAmended: true/);

    const bothMd = `${expiredOnlyMd.trimEnd()}\n- User standing rule\n`;
    const bothMsg = buildTransientHandbookMessage({
      handbookText: bothMd,
      todayLocal: "2026-12-26",
    })!;
    const bothLines = getMessageText(bothMsg).split("\n").filter((l) => l.startsWith("[Patrol Hint]"));
    assert.equal(bothLines.length, 1);
    assert.match(bothLines[0]!, /2026-12-25/);
    assert.match(bothLines[0]!, /Amended by user/);
  });

  it("Fix #1 & #2: mounts [Branch Handbook] and standalone [Offline Memory Summary Request] before [Working Memory] / [Session Tree Outline] without falsely suppressing summaries", async () => {
    const tmp = makeTempDir("pi-m104b-hud-split-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });

      sm.appendMessage(makeUser("Turn 1"));
      sm.appendMessage(makeAssistantText("Done turn 1"));
      await harness.emitEvent("agent_settled", { aborted: false });

      // Simulate self-compaction loading BEFORE branch-memory on a normal turn with [Working Memory].
      const wmMsg = makeUser("[Working Memory] ctx=~20k/200k (10%) | unfolded=2 (tasks=1) | heavy_outputs=0 (~0k tok) | folds=0");
      const resWm = await harness.runContext([makeUser("Turn 2"), wmMsg]);
      const textsWm = resWm.messages.map(getMessageText);
      const idxHb = textsWm.findIndex((t) => t.startsWith("[Branch Handbook]"));
      const idxSummary = textsWm.findIndex((t) => t.startsWith("[Offline Memory Summary Request]"));
      const idxWm = textsWm.findIndex((t) => t.startsWith("[Working Memory]"));

      assert.ok(idxHb >= 0, "expected [Branch Handbook]");
      assert.ok(idxSummary >= 0, "expected standalone [Offline Memory Summary Request] even with [Working Memory]");
      assert.ok(idxWm >= 0, "expected [Working Memory]");
      assert.equal(idxHb + 1, idxSummary, "[Offline Memory Summary Request] must immediately follow [Branch Handbook]");
      assert.ok(idxSummary < idxWm, "both transient messages must sit before [Working Memory]");
      // Verify strict message separation.
      assert.equal(textsWm[idxHb]!.includes("[Offline Memory Summary Request]"), false);
      assert.equal(textsWm[idxHb]!.includes("<interaction_summary"), false);
      assert.equal(textsWm[idxSummary]!.includes("[Branch Handbook]"), false);

      // Backward-compatible helper also never merges the two messages.
      const singleCompat = buildTransientContextTailMessage({
        handbookText: `${DEFAULT_HANDBOOK_TEMPLATE}\n## Tacit Conventions\n\n- x\n`,
        pendingInteraction: {
          interactionId: "int-0099",
          startEntryId: "s",
          endEntryId: "e",
          entryIds: ["s", "e"],
          createdAt: "2026-12-26T00:00:00.000Z",
          userIntent: "test",
          toolsUsed: [],
          filesTouched: [],
          summaryStatus: "pending",
        },
      })!;
      assert.equal(getMessageText(singleCompat).includes("[Offline Memory Summary Request]"), false);
      assert.equal(
        buildTransientContextMessages({
          handbookText: `${DEFAULT_HANDBOOK_TEMPLATE}\n## Tacit Conventions\n\n- x\n`,
          pendingInteraction: {
            interactionId: "int-0099",
            startEntryId: "s",
            endEntryId: "e",
            entryIds: ["s", "e"],
            createdAt: "2026-12-26T00:00:00.000Z",
            userIntent: "test",
            toolsUsed: [],
            filesTouched: [],
            summaryStatus: "pending",
          },
        }).length,
        2,
      );

      // When BOTH [Working Memory] and [Session Tree Outline] are trailing, mount before both AND suppress summary.
      const outlineMsg = makeUser("[Session Tree Outline]\nNode 1 -> Node 2");
      const resBoth = await harness.runContext([makeUser("Compact"), wmMsg, outlineMsg]);
      const textsBoth = resBoth.messages.map(getMessageText);
      const idxHbBoth = textsBoth.findIndex((t) => t.startsWith("[Branch Handbook]"));
      const idxWmBoth = textsBoth.findIndex((t) => t.startsWith("[Working Memory]"));
      const idxOutBoth = textsBoth.findIndex((t) => t.startsWith("[Session Tree Outline]"));
      assert.ok(idxHbBoth >= 0 && idxHbBoth < idxWmBoth && idxWmBoth < idxOutBoth);
      assert.equal(textsBoth.some((t) => t.includes("[Offline Memory Summary Request]")), false);
    } finally {
      cleanTempDir(tmp);
    }
  });

  it("Fix #3: HandbookCache.readCached reuses cached text on stat hit and emits stable mtimeMs / 0 timestamps", async () => {
    const tmp = makeTempDir("pi-m104b-cache-");
    try {
      const sessionDir = join(tmp, "sessions");
      mkdirSync(sessionDir, { recursive: true });
      const sm = SessionManager.create(tmp, sessionDir);
      const harness = createBranchMemoryHarness({ sessionManager: sm, resetBridge: true });
      const paths = getBranchMemoryPaths(sm.getSessionFile()!);

      // Empty uninitialized handbook uses stable timestamp 0 (no Date.now() churn).
      const empty1 = await harness.runContext([makeUser("Q1")]);
      await new Promise((r) => setTimeout(r, 15));
      const empty2 = await harness.runContext([makeUser("Q2")]);
      assert.equal(empty1.messages[1]!.timestamp, 0);
      assert.equal(empty2.messages[1]!.timestamp, 0);

      // Substantive handbook uses stable file mtimeMs across turns.
      await harness.callTool("handbook_update", {
        action: "append_item",
        section: "Tacit Conventions",
        content: "Cache stability item alpha",
      });
      const sub1 = await harness.runContext([makeUser("Q3")]);
      await new Promise((r) => setTimeout(r, 15));
      const sub2 = await harness.runContext([makeUser("Q4")]);
      const ts1 = sub1.messages[sub1.messages.length - 1]!.timestamp;
      const ts2 = sub2.messages[sub2.messages.length - 1]!.timestamp;
      assert.ok(ts1 > 0);
      assert.equal(ts1, ts2);

      // Direct HandbookCache readCached + syncExternalEdit diskReadCount verification.
      const cache = new HandbookCache();
      cache.recordFromDisk(paths);
      const afterPrime = cache.diskReadCount;

      assert.equal(cache.syncExternalEdit(paths), false);
      const cached1 = cache.readCached(paths);
      const cached2 = cache.readCached(paths);
      assert.equal(cache.diskReadCount - afterPrime, 0, "stat fast-path must perform 0 disk reads");
      assert.equal(cached1.text, cached2.text);
      assert.equal(cached1.mtimeMs, cached2.mtimeMs);
      assert.match(cached1.text, /Cache stability item alpha/);

      // Same-length external edit: syncExternalEdit reads once and populates cache, so readCached adds 0 extra reads.
      const current = readFileSync(paths.handbookPath, "utf8");
      const sameLen = current.replace("alpha", "bravo");
      assert.equal(sameLen.length, current.length);
      writeFileSync(paths.handbookPath, sameLen, "utf8");

      const beforeEdit = cache.diskReadCount;
      assert.equal(cache.syncExternalEdit(paths), true);
      const afterEdit = cache.readCached(paths);
      assert.equal(cache.diskReadCount - beforeEdit, 1, "external edit + readCached must read disk only once");
      assert.match(afterEdit.text, /bravo/);
    } finally {
      cleanTempDir(tmp);
    }
  });
});
