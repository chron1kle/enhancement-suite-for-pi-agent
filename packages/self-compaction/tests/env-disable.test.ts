import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import selfCompactionExtension, {
  createSelfCompactionExtension,
  isSelfCompactionDisabledByEnv,
  isToolRetentionDisabledByEnv,
} from "../src/index.ts";

const SELF_COMPACTION_ENV_KEY = "PI_SELF_COMPACTION_DISABLED";
const TOOL_RETENTION_ENV_KEY = "PI_TOOL_RETENTION_DISABLED";

// M10.7.1 managed leaf sessions inject PI_CONTEXT_PHASE_CONTROL=1; legacy gating
// tests assume the default-off phase-control baseline. Isolate per file.
let savedPhaseControlEnv: string | undefined;
before(() => {
  savedPhaseControlEnv = process.env.PI_CONTEXT_PHASE_CONTROL;
  delete process.env.PI_CONTEXT_PHASE_CONTROL;
});
after(() => {
  if (savedPhaseControlEnv === undefined) delete process.env.PI_CONTEXT_PHASE_CONTROL;
  else process.env.PI_CONTEXT_PHASE_CONTROL = savedPhaseControlEnv;
});

interface CountingPi {
  pi: ExtensionAPI;
  tools: string[];
  commands: string[];
  events: string[];
  registerToolCalls: number;
  registerCommandCalls: number;
  onCalls: number;
  appendEntryCalls: number;
}

function createCountingPi(): CountingPi {
  const tools: string[] = [];
  const commands: string[] = [];
  const events: string[] = [];
  const counts = {
    registerToolCalls: 0,
    registerCommandCalls: 0,
    onCalls: 0,
    appendEntryCalls: 0,
  };

  const pi = {
    registerTool(tool: { name: string }) {
      counts.registerToolCalls += 1;
      tools.push(tool.name);
    },
    registerCommand(name: string) {
      counts.registerCommandCalls += 1;
      commands.push(name);
    },
    on(event: string) {
      counts.onCalls += 1;
      events.push(event);
      return () => {};
    },
    appendEntry() {
      counts.appendEntryCalls += 1;
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;

  return {
    pi,
    tools,
    commands,
    events,
    get registerToolCalls() { return counts.registerToolCalls; },
    get registerCommandCalls() { return counts.registerCommandCalls; },
    get onCalls() { return counts.onCalls; },
    get appendEntryCalls() { return counts.appendEntryCalls; },
  };
}

function setEnv(selfDisabled: string | undefined, retentionDisabled?: string | undefined): void {
  if (selfDisabled === undefined) delete process.env[SELF_COMPACTION_ENV_KEY];
  else process.env[SELF_COMPACTION_ENV_KEY] = selfDisabled;

  if (retentionDisabled === undefined) delete process.env[TOOL_RETENTION_ENV_KEY];
  else process.env[TOOL_RETENTION_ENV_KEY] = retentionDisabled;
}

function restoreEnv(origSelf: string | undefined, origRetention: string | undefined): void {
  if (origSelf === undefined) delete process.env[SELF_COMPACTION_ENV_KEY];
  else process.env[SELF_COMPACTION_ENV_KEY] = origSelf;

  if (origRetention === undefined) delete process.env[TOOL_RETENTION_ENV_KEY];
  else process.env[TOOL_RETENTION_ENV_KEY] = origRetention;
}

describe("Environment Gating", () => {
  describe("isSelfCompactionDisabledByEnv", () => {
    it("pure predicate accepts only trimmed, case-insensitive 1/true", () => {
      assert.equal(isSelfCompactionDisabledByEnv({}), false);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: undefined }), false);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "1" }), true);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "true" }), true);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "TRUE" }), true);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: " 1 " }), true);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "  TrUe  " }), true);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "" }), false);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "0" }), false);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "false" }), false);
      assert.equal(isSelfCompactionDisabledByEnv({ [SELF_COMPACTION_ENV_KEY]: "yes" }), false);
    });
  });

  describe("isToolRetentionDisabledByEnv", () => {
    it("pure predicate accepts only trimmed, case-insensitive 1/true", () => {
      assert.equal(isToolRetentionDisabledByEnv({}), false);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: undefined }), false);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "1" }), true);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "true" }), true);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "TRUE" }), true);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: " 1 " }), true);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "  TrUe  " }), true);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "" }), false);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "0" }), false);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "false" }), false);
      assert.equal(isToolRetentionDisabledByEnv({ [TOOL_RETENTION_ENV_KEY]: "yes" }), false);
    });
  });

  describe("PI_SELF_COMPACTION_DISABLED=1 with tool retention active", () => {
    for (const value of ["1", "true", "TRUE", " 1 "]) {
      it(`registers ONLY 1 retention context hook (0 tools, 0 commands, 0 lifecycle hooks) for ${JSON.stringify(value)}`, () => {
        const origSelf = process.env[SELF_COMPACTION_ENV_KEY];
        const origRetention = process.env[TOOL_RETENTION_ENV_KEY];
        try {
          setEnv(value, undefined);
          const mock = createCountingPi();

          selfCompactionExtension(mock.pi);

          assert.equal(mock.registerToolCalls, 0);
          assert.equal(mock.registerCommandCalls, 0);
          assert.equal(mock.onCalls, 1);
          assert.equal(mock.appendEntryCalls, 0);
          assert.deepEqual(mock.tools, []);
          assert.deepEqual(mock.commands, []);
          assert.deepEqual(mock.events, ["context"]);
        } finally {
          restoreEnv(origSelf, origRetention);
        }
      });
    }

    it("registers ONLY 1 retention context hook through factory entry point too", () => {
      const origSelf = process.env[SELF_COMPACTION_ENV_KEY];
      const origRetention = process.env[TOOL_RETENTION_ENV_KEY];
      try {
        setEnv("true", undefined);
        const mock = createCountingPi();

        createSelfCompactionExtension({ workingMemory: { enabled: true } })(mock.pi);

        assert.equal(mock.registerToolCalls, 0);
        assert.equal(mock.registerCommandCalls, 0);
        assert.equal(mock.onCalls, 1);
        assert.deepEqual(mock.events, ["context"]);
      } finally {
        restoreEnv(origSelf, origRetention);
      }
    });
  });

  describe("BOTH PI_SELF_COMPACTION_DISABLED=1 and PI_TOOL_RETENTION_DISABLED=1", () => {
    for (const [selfVal, retVal] of [
      ["1", "1"],
      ["true", "true"],
      ["1", "true"],
      ["true", "1"],
      [" 1 ", " TrUe "],
    ]) {
      it(`bypasses ALL registration (0 tools, 0 commands, 0 hooks) for self=${JSON.stringify(selfVal)}, retention=${JSON.stringify(retVal)}`, () => {
        const origSelf = process.env[SELF_COMPACTION_ENV_KEY];
        const origRetention = process.env[TOOL_RETENTION_ENV_KEY];
        try {
          setEnv(selfVal, retVal);
          const mock = createCountingPi();

          selfCompactionExtension(mock.pi);

          assert.equal(mock.registerToolCalls, 0);
          assert.equal(mock.registerCommandCalls, 0);
          assert.equal(mock.onCalls, 0);
          assert.equal(mock.appendEntryCalls, 0);
          assert.deepEqual(mock.tools, []);
          assert.deepEqual(mock.commands, []);
          assert.deepEqual(mock.events, []);
        } finally {
          restoreEnv(origSelf, origRetention);
        }
      });
    }

    it("bypasses ALL registration through factory entry point when both disabled", () => {
      const origSelf = process.env[SELF_COMPACTION_ENV_KEY];
      const origRetention = process.env[TOOL_RETENTION_ENV_KEY];
      try {
        setEnv("1", "1");
        const mock = createCountingPi();

        createSelfCompactionExtension({ workingMemory: { enabled: true } })(mock.pi);

        assert.equal(mock.registerToolCalls, 0);
        assert.equal(mock.registerCommandCalls, 0);
        assert.equal(mock.onCalls, 0);
        assert.deepEqual(mock.events, []);
      } finally {
        restoreEnv(origSelf, origRetention);
      }
    });
  });

  describe("Full extension registration when self-compaction is not disabled", () => {
    for (const value of [undefined, "", "0", "false"]) {
      it(`registers the full extension surface for ${JSON.stringify(value)}`, () => {
        const origSelf = process.env[SELF_COMPACTION_ENV_KEY];
        const origRetention = process.env[TOOL_RETENTION_ENV_KEY];
        try {
          setEnv(value, undefined);
          const mock = createCountingPi();

          selfCompactionExtension(mock.pi);

          assert.equal(mock.registerToolCalls, 2);
          assert.deepEqual(mock.tools, ["compact_prepare", "compact_commit"]);
          assert.equal(mock.registerCommandCalls, 1);
          assert.deepEqual(mock.commands, ["self-compact"]);
          assert.equal(mock.onCalls, 7);
          assert.deepEqual(mock.events, [
            "tool_call",
            "context",
            "agent_settled",
            "session_start",
            "session_tree",
            "session_before_switch",
            "session_shutdown",
          ]);
        } finally {
          restoreEnv(origSelf, origRetention);
        }
      });
    }
  });
});
