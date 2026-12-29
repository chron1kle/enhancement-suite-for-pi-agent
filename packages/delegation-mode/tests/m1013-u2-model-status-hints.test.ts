import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DelegationModelStrategy, ProxyWebStudioGuard } from "../src/index.ts";

describe("M10.13 U2 P2-1: DelegationModelStrategy.getModelStatusHints and ProxyWebStudioGuard.getHoldStatus", () => {
  it("derives generic tags (primary/free/heavy/pool) strictly from runtime policy config", () => {
    const strategy = new DelegationModelStrategy({
      modelPolicy: {
        primaryModel: "acme/orch-web",
        profileChains: {
          orchestrator: ["acme/orch-web", "acme/orch-studio"],
          worker: ["acme/fast-free", "acme/heavy-free", "acme/pool-a"],
        },
        heavySlots: [{ model: "acme/heavy-free", maxConcurrent: 1, defaultThinkingLevel: "max" }],
        rotationPools: [{ id: "rot", models: ["acme/pool-a", "acme/pool-b"], maxConcurrent: 1 }],
        freeQuotaProtectedModels: ["acme/fast-free", "acme/heavy-free"],
        errorHandling: {
          freeTierModels: ["acme/fast-free", "acme/heavy-free"],
          webToStudioPairs: { "acme/orch-web": "acme/orch-studio" },
        },
      },
    });

    const hints = strategy.getModelStatusHints([
      "acme/orch-web",
      "acme/fast-free",
      "acme/heavy-free",
      "acme/pool-a",
      "acme/untagged",
    ]);

    assert.deepEqual(hints["acme/orch-web"]?.tags, ["primary"]);
    assert.deepEqual(hints["acme/fast-free"]?.tags, ["free"]);
    assert.deepEqual(hints["acme/heavy-free"]?.tags, ["free", "heavy"]);
    assert.deepEqual(hints["acme/pool-a"]?.tags, ["pool"]);
    assert.equal(hints["acme/untagged"], undefined);

    // Profile-scoped primary resolution picks worker chain head.
    const workerHints = strategy.getModelStatusHints(["acme/fast-free"], { profile: "worker" });
    assert.deepEqual(workerHints["acme/fast-free"]?.tags, ["primary", "free"]);
  });

  it("reports studioHoldRemainingMs from recordError hold, inherits across hot rebuild, and clears on expiry/reset", () => {
    let now = 1_000_000;
    const strategy = new DelegationModelStrategy({
      now: () => now,
      modelPolicy: {
        primaryModel: "acme/orch-web",
        profileChains: {
          orchestrator: ["acme/orch-web", "acme/orch-studio"],
        },
        errorHandling: {
          progressiveHoldSec: [300, 600],
          webToStudioPairs: { "acme/orch-web": "acme/orch-studio" },
        },
      },
    });

    strategy.recordError(
      "acme/orch-web",
      {
        category: "UNKNOWN",
        retryable: true,
        message: "implicit degeneration empty reply HTTP 200",
        raw: "",
      },
      { profile: "orchestrator" },
    );

    const active = strategy.getModelStatusHints(["acme/orch-studio"], { profile: "orchestrator" });
    assert.equal(active["acme/orch-studio"]?.studioHoldRemainingMs, 300_000);

    // Hot rebuild via exportRuntimeState / inheritRuntimeState preserves studio hold model & remaining ms.
    const rebuilt = new DelegationModelStrategy({
      now: () => now,
      modelPolicy: {
        primaryModel: "acme/orch-web",
        profileChains: {
          orchestrator: ["acme/orch-web", "acme/orch-studio"],
        },
        errorHandling: {
          progressiveHoldSec: [300, 600],
          webToStudioPairs: { "acme/orch-web": "acme/orch-studio" },
        },
      },
    });
    rebuilt.inheritRuntimeState(strategy);
    now += 100_000;
    assert.equal(
      rebuilt.getModelStatusHints(["acme/orch-studio"], { profile: "orchestrator" })["acme/orch-studio"]
        ?.studioHoldRemainingMs,
      200_000,
    );

    // clearCooldown() wipes active studio hold metadata.
    rebuilt.clearCooldown();
    assert.equal(
      rebuilt.getModelStatusHints(["acme/orch-studio"], { profile: "orchestrator" })["acme/orch-studio"],
      undefined,
    );

    // Expired hold yields no studioHoldRemainingMs.
    now += 250_000;
    assert.equal(
      strategy.getModelStatusHints(["acme/orch-studio"], { profile: "orchestrator" })["acme/orch-studio"],
      undefined,
    );
  });

  it("bridges frontstage ProxyWebStudioGuard.getHoldStatus() into strategy hints", async () => {
    let now = 2_000_000;
    const guard = new ProxyWebStudioGuard({
      pi: {
        setModel: async () => true,
      },
      getConfig: () => ({
        progressiveHoldSec: [180],
        webToStudioPairs: { "acme/orch-web": "acme/orch-studio" },
      }),
      getPreferredWebModel: () => "acme/orch-web",
      now: () => now,
    });

    assert.deepEqual(guard.getHoldStatus(), { active: false, remainingMs: 0 });
    const switched = await guard.onTurnComplete(
      {
        messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "" }] }],
        contextChars: 20_000,
        messageCount: 10,
      },
      { model: { provider: "acme", id: "orch-web" } },
    );
    assert.equal(switched, true);
    assert.deepEqual(guard.getHoldStatus(), {
      active: true,
      remainingMs: 180_000,
      studioModel: "acme/orch-studio",
      preferredWebModel: "acme/orch-web",
    });

    const strategy = new DelegationModelStrategy({
      now: () => now,
      modelPolicy: {
        profileChains: { orchestrator: ["acme/orch-web", "acme/orch-studio"] },
      },
    });
    strategy.setExternalStudioHoldProvider(() => guard.getHoldStatus());

    now += 30_000;
    assert.equal(
      strategy.getModelStatusHints(["acme/orch-studio"])["acme/orch-studio"]?.studioHoldRemainingMs,
      150_000,
    );

    strategy.setExternalStudioHoldProvider(undefined);
    assert.equal(strategy.getModelStatusHints(["acme/orch-studio"])["acme/orch-studio"], undefined);

    guard.dispose();
    assert.deepEqual(guard.getHoldStatus(), { active: false, remainingMs: 0 });
  });
});
