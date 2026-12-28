import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTools } from "../src/worker-manager.ts";

test("normalizes Claude-style tool aliases to Pi tool names", () => {
  assert.deepEqual(
    normalizeTools(["Bash", "Read", "Write", "Glob", "Grep"]),
    ["bash", "read", "write", "find", "grep"],
  );
});

test("deduplicates normalized tools", () => {
  assert.deepEqual(normalizeTools(["read", "Read", "glob", "find"]), ["read", "find"]);
});

test("ignores unknown tools", () => {
  assert.deepEqual(normalizeTools(["UnknownTool", "read"]), ["read"]);
});

test("rejects tools outside the delegation policy allowlist", () => {
  assert.deepEqual(
    normalizeTools(["Bash", "Read", "WebFetch"], ["read", "grep"]),
    ["read"],
  );
});

test("allows valid mcp__* tools present in allowlist and preserves exact case", () => {
  assert.deepEqual(
    normalizeTools(
      ["Read", "mcp__mock__ping", "mcp__MockSrv__GetItem", "mcp__mock__ping"],
      ["read", "mcp__mock__ping", "mcp__MockSrv__GetItem"],
    ),
    ["read", "mcp__mock__ping", "mcp__MockSrv__GetItem"],
  );

  // Case mismatch against allowlist must be rejected (matches Pi's case-sensitive matcher)
  assert.deepEqual(
    normalizeTools(["mcp__mocksrv__getitem"], ["mcp__MockSrv__GetItem"]),
    [],
  );
});

test("blocks unauthorized mcp__* tools and rejects malformed or wildcard-escalation names", () => {
  // Unlisted mcp__* tools are blocked when omitted from allowlist or allowlist is empty
  assert.deepEqual(
    normalizeTools(["read", "mcp__mock__ping", "mcp__mock__secret"], ["read", "mcp__mock__ping"]),
    ["read", "mcp__mock__ping"],
  );
  assert.deepEqual(normalizeTools(["read", "mcp__mock__ping"], ["read"]), ["read"]);
  assert.deepEqual(normalizeTools(["read", "mcp__mock__ping"], []), []);

  // Malformed or overly broad mcp__* patterns are rejected even without an allowlist
  assert.deepEqual(
    normalizeTools([
      "read",
      "mcp__",
      "mcp__*",
      "mcp__onlyserver",
      "mcp__mock__",
      "mcp____ping",
      "mcp_____",
      "mcp__mock__bad-dash",
      "mcp__mock__*mid",
      "mcp__mock__**",
      "MCP__mock__ping",
      "+mcp__mock__ping",
      "-mcp__mock__ping",
      "mcp__mock__ping,bash",
    ]),
    ["read"],
  );
});

test("supports server-scoped mcp__<server>__* allowlist patterns without permitting upward wildcard escalation", () => {
  assert.deepEqual(
    normalizeTools(
      ["read", "mcp__srv__read_file", "mcp__srv__write_file", "mcp__other__read_file"],
      ["read", "mcp__srv__read_*"],
    ),
    ["read", "mcp__srv__read_file"],
  );

  // Requesting a broader wildcard than granted in allowlist must fail
  assert.deepEqual(
    normalizeTools(["read", "mcp__srv__*"], ["read", "mcp__srv__read_*"]),
    ["read"],
  );
  assert.deepEqual(
    normalizeTools(["read", "mcp__srv__*"], ["read", "mcp__srv__ping"]),
    ["read"],
  );

  // Exact match of server-scoped wildcard when explicitly configured in allowlist
  assert.deepEqual(
    normalizeTools(["read", "mcp__srv__*"], ["read", "mcp__srv__*"]),
    ["read", "mcp__srv__*"],
  );
});

test("supports Pi MCP resource tool names only when authorized by allowlist", () => {
  assert.deepEqual(
    normalizeTools(
      ["read", "list_mcp_resources", "read_mcp_resource", "list_mcp_resource_templates"],
      ["read", "read_mcp_resource"],
    ),
    ["read", "read_mcp_resource"],
  );
});
