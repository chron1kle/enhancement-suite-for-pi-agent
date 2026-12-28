import assert from "node:assert/strict";
import test from "node:test";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import {
  createDelegationAutocompleteWrapper,
  type DelegationCompletionContext,
  getDelegationArgumentCompletions,
  KNOWN_DELEGATION_SUBCOMMANDS,
} from "../src/autocomplete.ts";

function buildProvider(context: DelegationCompletionContext) {
  const base = new CombinedAutocompleteProvider(
    [
      { name: "model", description: "Select model" },
      { name: "delete-branch", description: "Other command" },
      {
        name: "delegation",
        description: "Control Delegation Mode",
        getArgumentCompletions: (prefix) => getDelegationArgumentCompletions(prefix, context),
      },
    ],
    process.cwd(),
    null,
  );
  return createDelegationAutocompleteWrapper(base, () => context);
}

test("completes /d and /del to '/delegation ' without double slash", async () => {
  const provider = buildProvider({ workers: [], taskIds: [] });
  const signal = new AbortController().signal;

  for (const typed of ["/d", "/de", "/del", "/deleg", "/delegation"]) {
    const suggestions = await provider.getSuggestions([typed], 0, typed.length, {
      signal,
      force: false,
    });
    assert.ok(suggestions, `expected suggestions for ${typed}`);
    const delegationItem = suggestions.items.find((item) => item.value === "delegation");
    assert.ok(delegationItem, `expected 'delegation' item for ${typed}`);

    const applied = provider.applyCompletion(
      [typed],
      0,
      typed.length,
      delegationItem,
      suggestions.prefix,
    );
    assert.equal(applied.lines[0], "/delegation ");
    assert.equal(applied.cursorCol, "/delegation ".length);
  }
});

test("completes '/delegation ' and '/delegation sta' cleanly without '/del/delegation' corruption", async () => {
  const provider = buildProvider({ workers: ["ota-inspect"], taskIds: ["ipa-signing-inspect"] });
  const signal = new AbortController().signal;

  // Immediate space after /delegation (normal typing, force=false)
  const afterSpace = await provider.getSuggestions(["/delegation "], 0, "/delegation ".length, {
    signal,
    force: false,
  });
  assert.ok(afterSpace);
  const onItem = afterSpace.items.find((item) => item.value === "on");
  assert.ok(onItem);
  const appliedOn = provider.applyCompletion(
    ["/delegation "],
    0,
    "/delegation ".length,
    onItem,
    afterSpace.prefix,
  );
  assert.equal(appliedOn.lines[0], "/delegation on");

  // Explicit Tab after '/delegation ' (force=true in Pi Editor)
  const forcedAfterSpace = await provider.getSuggestions(
    ["/delegation "],
    0,
    "/delegation ".length,
    { signal, force: true },
  );
  assert.ok(forcedAfterSpace);
  const statusFromForced = forcedAfterSpace.items.find((item) => item.value === "status");
  assert.ok(statusFromForced);
  const appliedForced = provider.applyCompletion(
    ["/delegation "],
    0,
    "/delegation ".length,
    statusFromForced,
    forcedAfterSpace.prefix,
  );
  assert.equal(appliedForced.lines[0], "/delegation status");

  // Partial subcommand '/delegation sta' (previously corrupted to '/del/delegation status')
  const partialSub = "/delegation sta";
  const subSuggestions = await provider.getSuggestions([partialSub], 0, partialSub.length, {
    signal,
    force: false,
  });
  assert.ok(subSuggestions);
  assert.equal(subSuggestions.items[0]?.value, "status");
  const appliedPartial = provider.applyCompletion(
    [partialSub],
    0,
    partialSub.length,
    subSuggestions.items[0],
    subSuggestions.prefix,
  );
  assert.equal(appliedPartial.lines[0], "/delegation status");
  assert.equal(appliedPartial.cursorCol, "/delegation status".length);
});

test("completes second- and third-level arguments (on resume/renew, worker names, taskIds, bind keys)", async () => {
  const provider = buildProvider({
    workers: ["ota-inspect", "code-worker"],
    taskIds: ["ipa-signing-inspect", "T-001"],
  });
  const signal = new AbortController().signal;

  // '/delegation on r' -> '/delegation on resume'
  const onLine = "/delegation on r";
  const onSuggestions = await provider.getSuggestions([onLine], 0, onLine.length, {
    signal,
    force: false,
  });
  assert.ok(onSuggestions);
  const resumeItem = onSuggestions.items.find((item) => item.value === "on resume");
  assert.ok(resumeItem);
  const appliedResume = provider.applyCompletion(
    [onLine],
    0,
    onLine.length,
    resumeItem,
    onSuggestions.prefix,
  );
  assert.equal(appliedResume.lines[0], "/delegation on resume");

  // 3B: '/delegation model ' has no CLI argument completions (interactive overlay only).
  const modelLine = "/delegation model ";
  const modelSuggestions = await provider.getSuggestions([modelLine], 0, modelLine.length, {
    signal,
    force: false,
  });
  assert.equal(modelSuggestions, null, "model subcommand must not offer worker/list/get completions");
  const modelPartial = "/delegation mod";
  const modelPartialSuggestions = await provider.getSuggestions([modelPartial], 0, modelPartial.length, {
    signal,
    force: false,
  });
  assert.ok(modelPartialSuggestions);
  const modelItem = modelPartialSuggestions.items.find((item) => item.value === "model");
  assert.ok(modelItem, "model completes to bare 'model' with no trailing space");
  const appliedModel = provider.applyCompletion(
    [modelPartial],
    0,
    modelPartial.length,
    modelItem,
    modelPartialSuggestions.prefix,
  );
  assert.equal(appliedModel.lines[0], "/delegation model");
  assert.equal(getDelegationArgumentCompletions("model ", { workers: ["ota-inspect"], taskIds: [] }), null);
  assert.equal(
    getDelegationArgumentCompletions("", { workers: ["ota-inspect"], taskIds: [] })
      ?.find((item) => item.value === "model")?.description
      ?.includes("interactive"),
    true,
  );

  // '/delegation history ota' -> '/delegation history ota-inspect'
  const historyLine = "/delegation history ota";
  const historySuggestions = await provider.getSuggestions([historyLine], 0, historyLine.length, {
    signal,
    force: false,
  });
  assert.ok(historySuggestions);
  assert.equal(historySuggestions.items[0]?.value, "history ota-inspect");
  const appliedHistory = provider.applyCompletion(
    [historyLine],
    0,
    historyLine.length,
    historySuggestions.items[0],
    historySuggestions.prefix,
  );
  assert.equal(appliedHistory.lines[0], "/delegation history ota-inspect");

  // '/delegation bind name=w1 thinking=xh' -> '/delegation bind name=w1 thinking=xhigh'
  const bindLine = "/delegation bind name=w1 thinking=xh";
  const bindSuggestions = await provider.getSuggestions([bindLine], 0, bindLine.length, {
    signal,
    force: false,
  });
  assert.ok(bindSuggestions);
  assert.equal(bindSuggestions.items[0]?.value, "bind name=w1 thinking=xhigh");
  const appliedBind = provider.applyCompletion(
    [bindLine],
    0,
    bindLine.length,
    bindSuggestions.items[0],
    bindSuggestions.prefix,
  );
  assert.equal(appliedBind.lines[0], "/delegation bind name=w1 thinking=xhigh");
});

test("Wave 2: /delegation watch is fully removed from known subcommands and completions", () => {
  assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("watch"), false);
  const topLevel = getDelegationArgumentCompletions("", { workers: ["w1"], taskIds: [] });
  assert.ok(topLevel, "expected top-level subcommand completions");
  assert.equal(topLevel.some((item) => item.value === "watch"), false);
  assert.equal(topLevel.some((item) => item.value.trim() === "watch"), false);
  assert.ok(topLevel.some((item) => item.value.trim() === "expand"), "expand is retained");
  assert.equal(getDelegationArgumentCompletions("watch ", { workers: ["w1"], taskIds: [] }), null);
});

test("completes the /delegation answer subcommand and worker names", () => {
  const context: DelegationCompletionContext = {
    workers: ["build-worker"],
    taskIds: ["T-1"],
    askRequestIds: ["req-9"],
  };

  const topLevel = getDelegationArgumentCompletions("ans", context);
  assert.ok(topLevel?.some((item) => item.value.trim() === "answer"));

  const workerItems = getDelegationArgumentCompletions("answer ", context);
  assert.ok(workerItems?.some((item) => item.value === "answer build-worker"));
});

test("completes the /delegation gc subcommand and bind backend=/profile= values", () => {
  const items = getDelegationArgumentCompletions("gc", { workers: [], taskIds: [] });
  assert.ok(items?.some((item) => item.value === "gc"));

  const backendItems = getDelegationArgumentCompletions("bind name=w1 backend=ag", {
    workers: [],
    taskIds: [],
  });
  assert.ok(backendItems?.some((item) => item.value === "bind name=w1 backend=agy-cli"));

  const allBackends = getDelegationArgumentCompletions("bind name=w1 backend=", {
    workers: [],
    taskIds: [],
  });
  assert.deepEqual(
    allBackends?.map((item) => item.label),
    ["backend=pi-rpc", "backend=agy-cli"],
  );

  const dynamicBackends = getDelegationArgumentCompletions("bind name=w1 backend=", {
    workers: [],
    taskIds: [],
    backends: [
      { id: "pi-rpc", description: "Pi RPC" },
      { id: "agy-cli", description: "Antigravity CLI" },
      { id: "custom-cli", description: "Custom third-party CLI" },
    ],
  });
  assert.deepEqual(
    dynamicBackends?.map((item) => item.label),
    ["backend=pi-rpc", "backend=agy-cli", "backend=custom-cli"],
  );

  // Kernel autocomplete exposes zero hardcoded profiles unless caller provides context.profiles
  assert.equal(
    getDelegationArgumentCompletions("bind name=w1 profile=", { workers: [], taskIds: [] }),
    null,
  );

  const profileItems = getDelegationArgumentCompletions("bind name=w1 profile=orch", {
    workers: [],
    taskIds: [],
    profiles: [
      { id: "orchestrator", description: "Parent coordinator" },
      { id: "worker", description: "Leaf worker" },
      { id: "read-only", description: "Read-only worker" },
    ],
  });
  assert.ok(profileItems?.some((item) => item.value === "bind name=w1 profile=orchestrator"));
});

test("Module 5: autocomplete covers discard, unbind modes, and progressive gc positional modifiers with mutual exclusion", () => {
  const ctx: DelegationCompletionContext = {
    workers: ["active-w", "suspended-w", "discarded-w"],
    offlineWorkers: ["suspended-w", "discarded-w"],
    nonDiscardedWorkers: ["active-w", "suspended-w"],
    taskIds: [],
  };

  assert.equal(KNOWN_DELEGATION_SUBCOMMANDS.has("discard"), true);
  const topLevel = getDelegationArgumentCompletions("", ctx);
  assert.ok(topLevel?.some((item) => item.label === "discard"));

  // /delegation unbind <worker> <Tab> -> discard, suspend
  const unbindModes = getDelegationArgumentCompletions("unbind active-w ", ctx);
  assert.deepEqual(
    unbindModes?.map((item) => item.value),
    ["unbind active-w discard", "unbind active-w suspend"],
  );
  const unbindSuspend = getDelegationArgumentCompletions("unbind active-w su", ctx);
  assert.deepEqual(unbindSuspend?.map((item) => item.value), ["unbind active-w suspend"]);
  assert.equal(getDelegationArgumentCompletions("unbind active-w suspend extra", ctx), null);

  // /delegation discard <Tab> -> all + non-discarded workers progressively without duplicates (stops after all)
  const discardFirst = getDelegationArgumentCompletions("discard ", ctx);
  assert.deepEqual(
    discardFirst?.map((item) => item.value),
    ["discard all", "discard active-w", "discard suspended-w"],
  );
  const discardSecond = getDelegationArgumentCompletions("discard active-w ", ctx);
  assert.deepEqual(
    discardSecond?.map((item) => item.value),
    ["discard active-w suspended-w"],
  );
  assert.equal(getDelegationArgumentCompletions("discard all ", ctx), null);

  // /delegation gc <Tab> -> offline workers + positional modifiers with deduplication & discarded<->all mutual exclusion
  const gcInitial = getDelegationArgumentCompletions("gc ", ctx);
  assert.deepEqual(
    gcInitial?.map((item) => item.value),
    [
      "gc suspended-w",
      "gc discarded-w",
      "gc discarded",
      "gc all",
      "gc ignore-branches",
      "gc keep-files",
      "gc keep-tasks",
      "gc preview",
      "gc force",
    ],
  );
  const gcAfterDiscarded = getDelegationArgumentCompletions("gc discarded ", ctx);
  const afterDiscardedValues = gcAfterDiscarded?.map((item) => item.value) ?? [];
  assert.equal(afterDiscardedValues.includes("gc discarded all"), false, "discarded excludes all");
  assert.equal(afterDiscardedValues.includes("gc discarded discarded"), false, "no duplicate discarded");
  assert.ok(afterDiscardedValues.includes("gc discarded preview"));
  assert.ok(afterDiscardedValues.includes("gc discarded keep-files"));
  assert.ok(afterDiscardedValues.includes("gc discarded force"));

  const gcAfterAll = getDelegationArgumentCompletions("gc all keep-files ", ctx);
  const afterAllValues = gcAfterAll?.map((item) => item.value) ?? [];
  assert.equal(afterAllValues.includes("gc all keep-files discarded"), false, "all excludes discarded");
  assert.equal(afterAllValues.includes("gc all keep-files all"), false, "no duplicate all");
  assert.equal(afterAllValues.includes("gc all keep-files keep-files"), false, "no duplicate keep-files");
  assert.ok(afterAllValues.includes("gc all keep-files preview"));

  // Legacy --* flags still surface when prefix starts with -- and respect mutual exclusion
  const gcFlags = getDelegationArgumentCompletions("gc discarded --", ctx);
  const flagValues = gcFlags?.map((item) => item.value) ?? [];
  assert.equal(flagValues.includes("gc discarded --all"), false);
  assert.equal(flagValues.includes("gc discarded --discarded-only"), false);
  assert.ok(flagValues.includes("gc discarded --preview"));
  assert.ok(flagValues.includes("gc discarded --ignore-branches"));
});
