import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import {
  createEnhancedTreeAutocompleteWrapper,
  getEnhancedTreeArgumentCompletions,
} from "../src/autocomplete.ts";
import enhancedTreeExtension from "../src/index.ts";

function buildProvider(
  getArgCompletions: (prefix: string) => AutocompleteItem[] | null = getEnhancedTreeArgumentCompletions,
): AutocompleteProvider {
  const base = new CombinedAutocompleteProvider(
    [
      { name: "model", description: "Select model" },
      {
        name: "delegation",
        description: "Control Delegation Mode",
        getArgumentCompletions: (prefix) =>
          prefix.trimStart() === ""
            ? [{ value: "status", label: "status", description: "Inspect delegation status" }]
            : null,
      },
      {
        name: "enhanced-tree",
        description: "Enhanced session tree navigator",
        getArgumentCompletions: (prefix) => getArgCompletions(prefix),
      },
    ],
    process.cwd(),
    null,
  );
  return createEnhancedTreeAutocompleteWrapper(base);
}

/**
 * Mirrors pi-intersession-communication-extension's createDelegationAutocompleteWrapper contract
 * to verify zero-conflict composition in both wrapping orders without cross-repo imports.
 */
function createMockDelegationWrapper(current: AutocompleteProvider): AutocompleteProvider {
  return {
    ...(current.triggerCharacters ? { triggerCharacters: current.triggerCharacters } : {}),
    async getSuggestions(
      lines,
      cursorLine,
      cursorCol,
      options,
    ): Promise<AutocompleteSuggestions | null> {
      if (options.force && cursorLine === 0) {
        const line = lines[cursorLine] ?? "";
        const commandText = line.slice(0, cursorCol).trimStart();
        if (/^\/delegation\s/i.test(commandText)) {
          const spaceIndex = commandText.indexOf(" ");
          const argumentText = commandText.slice(spaceIndex + 1);
          const items: AutocompleteItem[] = [
            { value: "status", label: "status", description: "Inspect delegation status" },
          ];
          if (!argumentText.trim()) {
            return { items, prefix: argumentText };
          }
        }
      }
      return await current.getSuggestions(lines, cursorLine, cursorCol, options);
    },
    applyCompletion: current.applyCompletion.bind(current),
    ...(current.shouldTriggerFileCompletion
      ? { shouldTriggerFileCompletion: current.shouldTriggerFileCompletion.bind(current) }
      : {}),
  };
}

test("completes /enh prefixes to '/enhanced-tree ' cleanly without double slash", async () => {
  const provider = buildProvider();
  const signal = new AbortController().signal;

  for (const typed of ["/enh", "/enha", "/enhanced", "/enhanced-tree"]) {
    const suggestions = await provider.getSuggestions([typed], 0, typed.length, {
      signal,
      force: false,
    });
    assert.ok(suggestions, `expected suggestions for ${typed}`);
    const item = suggestions.items.find((entry) => entry.value === "enhanced-tree");
    assert.ok(item, `expected 'enhanced-tree' item for ${typed}`);

    const applied = provider.applyCompletion([typed], 0, typed.length, item, suggestions.prefix);
    assert.equal(applied.lines[0], "/enhanced-tree ");
    assert.equal(applied.cursorCol, "/enhanced-tree ".length);
  }
});

test("intercepts forced Tab (options.force) after '/enhanced-tree ' and exposes level-1 subcommands + fuzzy shortcuts", async () => {
  const provider = buildProvider();
  const signal = new AbortController().signal;

  // shouldTriggerFileCompletion must allow Tab right after '/enhanced-tree ' while leaving '/enh' disabled
  assert.equal(provider.shouldTriggerFileCompletion?.(["/enh"], 0, 4), false);
  assert.equal(provider.shouldTriggerFileCompletion?.(["/enhanced-tree"], 0, 14), false);
  assert.equal(
    provider.shouldTriggerFileCompletion?.(["/enhanced-tree "], 0, "/enhanced-tree ".length),
    true,
  );

  for (const force of [false, true]) {
    const suggestions = await provider.getSuggestions(
      ["/enhanced-tree "],
      0,
      "/enhanced-tree ".length,
      { signal, force },
    );
    assert.ok(suggestions, `expected level-1 suggestions with force=${String(force)}`);
    const values = suggestions.items.map((item) => item.value);
    assert.ok(values.includes("prune"));
    assert.ok(values.includes("prune preview"));
    assert.ok(values.includes("prune all"));
    assert.ok(values.includes("prune all preview"));
    assert.ok(values.includes("prune flatten"));
    assert.ok(values.includes("prune all flatten preview"));
    assert.ok(values.includes("compact "));
    assert.ok(values.includes("delete-subtree "));
    assert.ok(values.includes("default"));
    assert.ok(values.includes("no-tools"));
    assert.ok(values.includes("help"));

    const prunePreview = suggestions.items.find((item) => item.value === "prune preview");
    assert.ok(prunePreview);
    const applied = provider.applyCompletion(
      ["/enhanced-tree "],
      0,
      "/enhanced-tree ".length,
      prunePreview,
      suggestions.prefix,
    );
    assert.equal(applied.lines[0], "/enhanced-tree prune preview");
    assert.equal(applied.cursorCol, "/enhanced-tree prune preview".length);
  }

  // Fuzzy filter and prefix ranking on level-1 subcommands
  const pfSuggestions = await provider.getSuggestions(
    ["/enhanced-tree pf"],
    0,
    "/enhanced-tree pf".length,
    { signal, force: true },
  );
  assert.ok(pfSuggestions);
  assert.ok(pfSuggestions.items.some((item) => item.value === "prune flatten"));

  const ntSuggestions = await provider.getSuggestions(
    ["/enhanced-tree nt"],
    0,
    "/enhanced-tree nt".length,
    { signal, force: false },
  );
  assert.ok(ntSuggestions);
  assert.equal(ntSuggestions.items[0]?.value, "no-tools");

  const cmpSuggestions = await provider.getSuggestions(
    ["/enhanced-tree cmp"],
    0,
    "/enhanced-tree cmp".length,
    { signal, force: true },
  );
  assert.ok(cmpSuggestions);
  assert.equal(cmpSuggestions.items[0]?.value, "compact ");

  // Exact prefix 'all' ranks filter mode 'all' before fuzzy 'prune all' shortcuts
  const allSuggestions = await provider.getSuggestions(
    ["/enhanced-tree all"],
    0,
    "/enhanced-tree all".length,
    { signal, force: false },
  );
  assert.ok(allSuggestions);
  assert.equal(allSuggestions.items[0]?.value, "all");
});

test("completes 'prune all flatten preview' step by step with CombinedAutocompleteProvider, hiding all/branch after scope selection and deduping modifiers", async () => {
  const provider = buildProvider();
  const signal = new AbortController().signal;

  // Step 1: '/enhanced-tree prune ' -> all 4 positional modifiers
  const step1Line = "/enhanced-tree prune ";
  const step1 = await provider.getSuggestions([step1Line], 0, step1Line.length, {
    signal,
    force: true,
  });
  assert.ok(step1);
  assert.deepEqual(
    step1.items.map((item) => item.value),
    ["prune all", "prune branch", "prune flatten", "prune preview"],
  );

  // Step 2: '/enhanced-tree prune a' -> exact prefix match 'prune all'
  const step2Line = "/enhanced-tree prune a";
  const step2 = await provider.getSuggestions([step2Line], 0, step2Line.length, {
    signal,
    force: true,
  });
  assert.ok(step2);
  assert.deepEqual(
    step2.items.map((item) => item.value),
    ["prune all"],
  );
  const appliedAll = provider.applyCompletion(
    [step2Line],
    0,
    step2Line.length,
    step2.items[0]!,
    step2.prefix,
  );
  assert.equal(appliedAll.lines[0], "/enhanced-tree prune all");

  // Step 3: '/enhanced-tree prune all ' -> hides BOTH 'all' and 'branch', keeps 'flatten' and 'preview'
  const step3Line = `${appliedAll.lines[0]} `;
  const step3 = await provider.getSuggestions([step3Line], 0, step3Line.length, {
    signal,
    force: true,
  });
  assert.ok(step3);
  assert.deepEqual(
    step3.items.map((item) => item.value),
    ["prune all flatten", "prune all preview"],
  );

  // Step 4: '/enhanced-tree prune all fl' -> exact match 'prune all flatten'
  const step4Line = `${step3Line}fl`;
  const step4 = await provider.getSuggestions([step4Line], 0, step4Line.length, {
    signal,
    force: false,
  });
  assert.ok(step4);
  assert.deepEqual(
    step4.items.map((item) => item.value),
    ["prune all flatten"],
  );
  const appliedFlatten = provider.applyCompletion(
    [step4Line],
    0,
    step4Line.length,
    step4.items[0]!,
    step4.prefix,
  );
  assert.equal(appliedFlatten.lines[0], "/enhanced-tree prune all flatten");

  // Step 5: '/enhanced-tree prune all flatten ' -> only 'preview' remains
  const step5Line = `${appliedFlatten.lines[0]} `;
  const step5 = await provider.getSuggestions([step5Line], 0, step5Line.length, {
    signal,
    force: true,
  });
  assert.ok(step5);
  assert.deepEqual(
    step5.items.map((item) => item.value),
    ["prune all flatten preview"],
  );
  const appliedPreview = provider.applyCompletion(
    [step5Line],
    0,
    step5Line.length,
    step5.items[0]!,
    step5.prefix,
  );
  assert.equal(appliedPreview.lines[0], "/enhanced-tree prune all flatten preview");

  // Step 6: after all modifiers entered, getEnhancedTreeArgumentCompletions returns null
  assert.equal(getEnhancedTreeArgumentCompletions("prune all flatten preview "), null);
});

test("hides all/branch after branch or --all-branches, dedups --bake-folds/--dry-run, and supports legacy -- flags", () => {
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune branch ")?.map((i) => i.label),
    ["flatten", "preview"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune --all-branches ")?.map((i) => i.label),
    ["flatten", "preview"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune --bake-folds ")?.map((i) => i.label),
    ["all", "branch", "preview"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune --dry-run ")?.map((i) => i.label),
    ["all", "branch", "flatten"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune preview flatten ")?.map((i) => i.label),
    ["all", "branch"],
  );
  assert.equal(getEnhancedTreeArgumentCompletions("prune all b"), null);
  assert.equal(getEnhancedTreeArgumentCompletions("prune branch a"), null);
  assert.equal(getEnhancedTreeArgumentCompletions("prune --all-branches b"), null);
  assert.equal(getEnhancedTreeArgumentCompletions("prune r"), null);

  // Legacy '-' prefix completions also respect mutual exclusion and dedup
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune all --")?.map((i) => i.label),
    ["--bake-folds", "--dry-run"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune --d")?.map((i) => i.value),
    ["prune --dry-run"],
  );
  assert.equal(getEnhancedTreeArgumentCompletions("prune --subtree "), null);
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("prune --subtree abc123 ")?.map((i) => i.label),
    ["preview"],
  );
});

test("provides level-2+ hints for compact and delete-subtree", () => {
  const compact0 = getEnhancedTreeArgumentCompletions("compact ");
  assert.ok(compact0);
  assert.deepEqual(
    compact0.map((i) => i.label),
    ["<startId> <endId> [--prune] [instructions]", "--prune"],
  );

  const compact1 = getEnhancedTreeArgumentCompletions("compact id1 ");
  assert.ok(compact1);
  assert.deepEqual(
    compact1.map((i) => i.label),
    ["<endId> [--prune] [instructions]", "--prune"],
  );

  const compact2 = getEnhancedTreeArgumentCompletions("compact id1 id2 ");
  assert.ok(compact2);
  assert.deepEqual(
    compact2.map((i) => i.value),
    ["compact id1 id2 --prune"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("compact id1 id2 --p")?.map((i) => i.value),
    ["compact id1 id2 --prune"],
  );
  assert.equal(getEnhancedTreeArgumentCompletions("compact id1 id2 --prune "), null);
  assert.equal(getEnhancedTreeArgumentCompletions("compact id1"), null);

  const del0 = getEnhancedTreeArgumentCompletions("delete-subtree ");
  assert.ok(del0);
  assert.deepEqual(
    del0.map((i) => i.label),
    ["<entryId> [--dry-run]", "--dry-run"],
  );

  const del1 = getEnhancedTreeArgumentCompletions("delete-subtree abc12345 ");
  assert.ok(del1);
  assert.deepEqual(
    del1.map((i) => i.value),
    ["delete-subtree abc12345 --dry-run"],
  );
  assert.deepEqual(
    getEnhancedTreeArgumentCompletions("delete-subtree abc12345 --d")?.map((i) => i.value),
    ["delete-subtree abc12345 --dry-run"],
  );
  assert.equal(getEnhancedTreeArgumentCompletions("delete-subtree abc12345 --dry-run "), null);
});

test("wrapper passes through non-matching contexts, is idempotent, and coexists cleanly with delegation wrapper in both orders", async () => {
  const signal = new AbortController().signal;
  let underlyingCalls = 0;

  const mockUnderlying: AutocompleteProvider = {
    triggerCharacters: ["@"],
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      underlyingCalls++;
      const line = lines[cursorLine] ?? "";
      return {
        items: [{ value: `underlying:${line.slice(0, cursorCol)}:${String(Boolean(options.force))}`, label: "underlying" }],
        prefix: "",
      };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const line = lines[cursorLine] ?? "";
      const next = `${line.slice(0, cursorCol - prefix.length)}${item.value}${line.slice(cursorCol)}`;
      const nextLines = [...lines];
      nextLines[cursorLine] = next;
      return { lines: nextLines, cursorLine, cursorCol: cursorCol - prefix.length + item.value.length };
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      const before = (lines[cursorLine] ?? "").slice(0, cursorCol).trim();
      if (before.startsWith("/") && !before.includes(" ")) return false;
      return true;
    },
  };

  // Direct wrapper idempotency
  const wrappedOnce = createEnhancedTreeAutocompleteWrapper(mockUnderlying);
  const wrappedTwice = createEnhancedTreeAutocompleteWrapper(wrappedOnce);
  assert.equal(wrappedTwice, wrappedOnce);
  assert.deepEqual(wrappedOnce.triggerCharacters, ["@"]);

  // Non-intercepted cases must pass through 100% to underlying provider:
  // 1) options.force = false
  const nonForced = await wrappedOnce.getSuggestions(["/enhanced-tree "], 0, 15, {
    signal,
    force: false,
  });
  assert.equal(nonForced?.items[0]?.value, "underlying:/enhanced-tree :false");

  // 2) cursorLine !== 0
  const secondLine = await wrappedOnce.getSuggestions(["first", "/enhanced-tree "], 1, 15, {
    signal,
    force: true,
  });
  assert.equal(secondLine?.items[0]?.value, "underlying:/enhanced-tree :true");

  // 3) non-/enhanced-tree command
  const otherCmd = await wrappedOnce.getSuggestions(["/model "], 0, 7, {
    signal,
    force: true,
  });
  assert.equal(otherCmd?.items[0]?.value, "underlying:/model :true");

  // 4) mid-line occurrence
  const midLine = await wrappedOnce.getSuggestions(["see /enhanced-tree "], 0, 19, {
    signal,
    force: true,
  });
  assert.equal(midLine?.items[0]?.value, "underlying:see /enhanced-tree :true");

  // 5) @file token inside /enhanced-tree compact instructions
  const atFileLine = "/enhanced-tree compact a b @src/";
  const atFile = await wrappedOnce.getSuggestions([atFileLine], 0, atFileLine.length, {
    signal,
    force: true,
  });
  assert.equal(atFile?.items[0]?.value, "underlying:/enhanced-tree compact a b @src/:true");
  assert.equal(underlyingCalls, 5);

  // Intercepted case: options.force === true, cursorLine === 0, case-insensitive '/ENHANCED-TREE '
  const intercepted = await wrappedOnce.getSuggestions(["  /ENHANCED-TREE prune "], 0, 23, {
    signal,
    force: true,
  });
  assert.equal(underlyingCalls, 5, "intercepted call must not hit underlying provider");
  assert.equal(intercepted?.prefix, "prune ");
  assert.deepEqual(
    intercepted?.items.map((i) => i.value),
    ["prune all", "prune branch", "prune flatten", "prune preview"],
  );

  // Coexistence with delegation wrapper in BOTH orders
  const base = new CombinedAutocompleteProvider(
    [
      {
        name: "delegation",
        description: "Control Delegation Mode",
        getArgumentCompletions: () => [{ value: "status", label: "status" }],
      },
      {
        name: "enhanced-tree",
        description: "Enhanced tree",
        getArgumentCompletions: getEnhancedTreeArgumentCompletions,
      },
    ],
    process.cwd(),
    null,
  );

  const orderA = createEnhancedTreeAutocompleteWrapper(createMockDelegationWrapper(base));
  const orderB = createMockDelegationWrapper(createEnhancedTreeAutocompleteWrapper(base));

  for (const composed of [orderA, orderB]) {
    const enh = await composed.getSuggestions(["/enhanced-tree "], 0, 15, { signal, force: true });
    assert.ok(enh?.items.some((i) => i.value === "prune"));
    assert.ok(!enh?.items.some((i) => i.value === "status"));

    const del = await composed.getSuggestions(["/delegation "], 0, 12, { signal, force: true });
    assert.ok(del?.items.some((i) => i.value === "status"));
    assert.ok(!del?.items.some((i) => i.value === "prune"));
  }
});

test("session_start mounts addAutocompleteProvider idempotently and wires getArgumentCompletions on /enhanced-tree", async () => {
  let registeredCmd:
    | {
        getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null;
      }
    | undefined;
  let sessionStartHandler:
    | ((event: unknown, ctx: ExtensionContext) => Promise<void> | void)
    | undefined;

  const mockPi = {
    registerCommand(
      name: string,
      spec: { getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null },
    ) {
      if (name === "enhanced-tree") registeredCmd = spec;
    },
    registerShortcut() {},
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
      if (event === "session_start") sessionStartHandler = handler;
    },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;

  enhancedTreeExtension(mockPi);
  assert.ok(registeredCmd?.getArgumentCompletions);
  assert.ok(sessionStartHandler);

  const factories: Array<(current: AutocompleteProvider) => AutocompleteProvider> = [];
  const noUiCtx = { hasUI: false, ui: {} } as unknown as ExtensionContext;
  const uiCtx = {
    hasUI: true,
    ui: {
      addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider) {
        factories.push(factory);
      },
    },
    sessionManager: SessionManager.inMemory(process.cwd()),
  } as unknown as ExtensionContext;

  // Firing session_start without UI does nothing, then firing twice with UI registers only once
  await sessionStartHandler({}, noUiCtx);
  assert.equal(factories.length, 0);
  await sessionStartHandler({}, uiCtx);
  await sessionStartHandler({}, uiCtx);
  assert.equal(factories.length, 1);

  const base = new CombinedAutocompleteProvider(
    [
      {
        name: "enhanced-tree",
        description: "Enhanced tree",
        getArgumentCompletions: registeredCmd.getArgumentCompletions,
      },
    ],
    process.cwd(),
    null,
  );
  const wrapped = factories[0]!(base);
  const signal = new AbortController().signal;

  const forced = await wrapped.getSuggestions(["/enhanced-tree prune all "], 0, 25, {
    signal,
    force: true,
  });
  assert.deepEqual(
    forced?.items.map((i) => i.value),
    ["prune all flatten", "prune all preview"],
  );
});
