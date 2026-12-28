import assert from "node:assert/strict";
import test from "node:test";
import { AGY_CLI_PRIMITIVES, PI_RPC_PRIMITIVES } from "../src/backend-registry.ts";
import { deriveEffectiveCapabilityBook } from "../src/capability-book.ts";
import { formatWorkerHistoryText } from "../src/history-format.ts";
import { DEFAULT_HISTORY_ENTRY_MAX_CHARS, filterHistory } from "../src/runtime-adapter.ts";
import type { WorkerHistoryEntry } from "../src/types.ts";
import {
  createFakeStore,
  createManager,
  createMockRpcClient,
} from "./helpers.ts";

const LONG_LINE = "x".repeat(700);
const LONG_TEXT = `first line\n${LONG_LINE}\nlast line`;
const VERY_LONG_TEXT = "y".repeat(DEFAULT_HISTORY_ENTRY_MAX_CHARS + 500);

function makeEntry(overrides: Partial<WorkerHistoryEntry> = {}): WorkerHistoryEntry {
  return {
    index: 0,
    id: "e1",
    role: "assistant",
    text: LONG_TEXT,
    source: "online",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// P1-1: selfCompaction capability reaches host SPI summaries and health snapshots
// ---------------------------------------------------------------------------

test("P1-1: deriveEffectiveCapabilityBook requires both compact tools when an effective tool list is configured", () => {
  const withBoth = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "worker",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: ["read", "compact_prepare", "compact_commit"],
  });
  assert.equal(withBoth.selfCompaction, true);

  const withoutCompact = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "read-only",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: ["read", "grep"],
  });
  assert.equal(withoutCompact.selfCompaction, false);

  const onlyPrepare = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "worker",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: ["read", "compact_prepare"],
  });
  assert.equal(onlyPrepare.selfCompaction, false);

  const onlyCommit = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "worker",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: ["read", "compact_commit"],
  });
  assert.equal(onlyCommit.selfCompaction, false);

  // Primitive-only compatibility when no explicit tool set is configured.
  const legacyEmpty = deriveEffectiveCapabilityBook({
    backend: "pi-rpc",
    profile: "worker",
    primitives: PI_RPC_PRIMITIVES,
    requestedTools: [],
  });
  assert.equal(legacyEmpty.selfCompaction, true);

  const agyBook = deriveEffectiveCapabilityBook({
    backend: "agy-cli",
    profile: "worker",
    primitives: AGY_CLI_PRIMITIVES,
    requestedTools: ["read", "compact_prepare", "compact_commit"],
  });
  assert.equal(agyBook.selfCompaction, false);
});

test("P1-1: listWorkers() and getWorkersHealthSnapshot() expose real selfCompaction", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient();
  const manager = createManager(store, mock.client, {
    allowedWorkerTools: ["read", "compact_prepare", "compact_commit"],
  });

  await manager.bind({
    name: "pi-full",
    cwd: "D:/tmp",
    backend: "pi-rpc",
    profile: "worker",
    tools: ["read", "compact_prepare", "compact_commit"],
  });
  await manager.bind({
    name: "pi-restricted",
    cwd: "D:/tmp",
    backend: "pi-rpc",
    profile: "read-only",
    tools: ["read"],
  });
  await manager.bind({
    name: "agy-leaf",
    cwd: "D:/tmp",
    backend: "agy-cli",
    profile: "read-only",
    tools: ["read"],
  });

  const summaries = manager.listWorkers();
  const health = manager.getWorkersHealthSnapshot();
  for (const [name, expected] of [
    ["pi-full", true],
    ["pi-restricted", true],
    // Extrapolated: explicit tools whitelist keeps governance tools, so selfCompaction stays true.
    ["agy-leaf", false],
  ] as const) {
    assert.equal(
      summaries.find((w) => w.name === name)?.selfCompaction,
      expected,
      `listWorkers().selfCompaction for ${name}`,
    );
    assert.equal(
      health.find((w) => w.name === name)?.selfCompaction,
      expected,
      `getWorkersHealthSnapshot().selfCompaction for ${name}`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2 boundaries: limit<=0, blank entryId, id/index priority, IPC history args
// ---------------------------------------------------------------------------

test("P2: raw=true with limit=0 never unlocks full-text rendering", () => {
  const entries = [makeEntry()];
  const compact = formatWorkerHistoryText({
    worker: "leaf",
    entries,
    raw: true,
    limit: 0,
  });
  assert.equal(compact.output.includes("L2: "), false);
  assert.equal(compact.output.includes(LONG_LINE), false, "limit=0 must not be treated as <=3");

  const negative = formatWorkerHistoryText({
    worker: "leaf",
    entries,
    raw: true,
    limit: -1,
  });
  assert.equal(negative.output.includes(LONG_LINE), false);

  const long = [makeEntry({ text: VERY_LONG_TEXT })];
  const dataCompact = filterHistory(long, { raw: true, limit: 0 });
  assert.ok(
    (dataCompact.entries[0]?.text.length ?? 0) < VERY_LONG_TEXT.length,
    "data layer must also reject limit=0 for raw",
  );
  assert.equal(dataCompact.truncated, true);
  const dataRaw = filterHistory(long, { raw: true, limit: 3 });
  assert.equal(dataRaw.entries[0]?.text.length, VERY_LONG_TEXT.length);
});

test("P2: whitespace-only entryId and entry.id are treated as absent", () => {
  const entries = [
    makeEntry({ index: 0, id: "   ", text: "blank-id" }),
    makeEntry({ index: 1, id: "e1", text: "normal" }),
  ];
  const formatted = formatWorkerHistoryText({
    worker: "leaf",
    entries,
    entryId: "   ",
  });
  assert.equal(formatted.output.includes("L1: "), false, "blank entryId must not trigger full text");
  assert.match(formatted.output, /^\[0\] unknown \(assistant\)/m, "blank entry.id must not render |id=");
  assert.match(formatted.output, /^\[1\|id=e1\] unknown \(assistant\)/m);

  const filtered = filterHistory(entries, { entryId: "   " });
  assert.equal(filtered.matchedCount, 2, "blank query.entryId behaves as no entryId");
  assert.deepEqual(filtered.entries.map((e) => e.index), [0, 1]);
});

test("P2: exact e.id takes priority over another entry's String(index)", () => {
  const entries = [
    makeEntry({ index: 0, id: "1", text: "id-one" }),
    makeEntry({ index: 1, id: "second", text: "index-one" }),
  ];
  const byId = filterHistory(entries, { entryId: " 1 " });
  assert.equal(byId.matchedCount, 1);
  assert.equal(byId.entries[0]?.text, "id-one", "exact id match wins over index fallback");
});

test("P2: dispatchIpc('history') forwards raw, limit and entryId to the adapter", async () => {
  const { store } = createFakeStore();
  store.setMode({ enabled: true, epoch: 1 });
  const mock = createMockRpcClient({
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: VERY_LONG_TEXT }],
        timestamp: "2026-01-01T00:00:00.000Z",
      },
    ],
    entries: [
      {
        id: "long-id",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: VERY_LONG_TEXT }] },
      },
    ],
  });
  const manager = createManager(store, mock.client);
  await manager.bind({ name: "leaf", cwd: "D:/tmp", tools: ["read"] });
  const root = manager.getRootActor();

  const byId = (await manager.dispatchIpc(root, "history", {
    worker: "leaf",
    raw: true,
    limit: 3,
    entryId: "long-id",
  })) as { entries: WorkerHistoryEntry[]; matchedCount: number };
  assert.equal(byId.matchedCount, 1);
  assert.equal(byId.entries[0]?.id, "long-id");
  assert.equal(byId.entries[0]?.text.length, VERY_LONG_TEXT.length, "entryId reaches server-side filterHistory");

  const rawSmall = (await manager.dispatchIpc(root, "history", {
    worker: "leaf",
    raw: true,
    limit: 3,
  })) as { entries: WorkerHistoryEntry[] };
  assert.equal(rawSmall.entries[0]?.text.length, VERY_LONG_TEXT.length, "raw+limit<=3 reaches server-side filterHistory");

  const rawLarge = (await manager.dispatchIpc(root, "history", {
    worker: "leaf",
    raw: true,
    limit: 4,
  })) as { entries: WorkerHistoryEntry[] };
  assert.ok(
    (rawLarge.entries[0]?.text.length ?? 0) < VERY_LONG_TEXT.length,
    "limit>3 keeps standard cap",
  );
});
