import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plan } from "./scheduler.ts";
import { isLastAssistantEmptyStop, readSessionUsage, toolCallsSinceLastUser } from "./telemetry.ts";
import type { MetaRecord, NodeRecord } from "./store.ts";

function makeMeta(overrides: Partial<MetaRecord> = {}): MetaRecord {
  return {
    id: "0001-demo",
    goal: "Demo",
    status: "RUNNING",
    base_branch: "main",
    base_sha: "aaaa",
    result_sha: null,
    max_parallel: 2,
    max_rework_depth: 2,
    node_timeout_min: 90,
    worktree_setup: null,
    summary: null,
    allowed_side_effects: null,
    baseline_checks: [],
    harness_pid: 1,
    harness_version: null,
    created_at: "2026-12-02T00:00:00Z",
    approved_at: "2026-12-02T00:00:00Z",
    completed_at: null,
    ...overrides,
  };
}

function makeNode(id: string, overrides: Partial<NodeRecord> = {}): NodeRecord {
  return {
    id,
    input_node_ids: [],
    task_description: "t",
    definition_of_done: "d",
    work_agent: "builder",
    validator_agent: "validator",
    work_model: null,
    validator_model: null,
    validation_only: false,
    research: false,
    locks: [],
    state: "WAITING",
    remediates: null,
    remediated_by: null,
    rework_depth: 0,
    max_rework_depth: 2,
    worktree_path: null,
    branch_name: null,
    start_sha: null,
    commit_sha: null,
    handoff_path: null,
    verdict_path: null,
    active_session_id: null,
    respawns: 0,
    failure_phase: null,
    failure_class: null,
    failure_reason: null,
    failed_from: null,
    failure_notified_at: null,
    started_at: null,
    deadline_from: null,
    retry_after: null,
    provider_errors: 0,
    setup_started_at: null,
    completed_at: null,
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    estimated_cost: 0,
    ...overrides,
  };
}

test("plan enforces readiness, max_parallel cap, and id ordering", () => {
  const meta = makeMeta({ max_parallel: 2 });
  const nodes = [
    makeNode("c"),
    makeNode("a"),
    makeNode("b"),
    makeNode("d", { input_node_ids: ["a", "b", "c"] }),
  ];

  const p0 = plan(meta, nodes, 0);
  assert.deepEqual(p0.launch.map((n) => n.id), ["a", "b"]);
  assert.equal(p0.done, false);
  assert.equal(p0.stalled, false);

  const p1 = plan(meta, nodes, 1);
  assert.deepEqual(p1.launch.map((n) => n.id), ["a"]);
});

test("plan ignores remediated FAILED nodes and detects done and stalled", () => {
  const meta = makeMeta();
  const nodes = [
    makeNode("n1", { state: "FAILED", remediated_by: "n1-fix1" }),
    makeNode("n1-fix1", { state: "DONE", remediates: "n1" }),
    makeNode("n2", { state: "WAITING", input_node_ids: ["n1-fix1"] }),
  ];
  const p = plan(meta, nodes, 0);
  assert.deepEqual(p.launch.map((n) => n.id), ["n2"]);
  assert.equal(p.done, false);
  assert.equal(p.stalled, false);

  // All active DONE
  const doneNodes = [
    makeNode("n1", { state: "FAILED", remediated_by: "n1-fix1" }),
    makeNode("n1-fix1", { state: "DONE", remediates: "n1" }),
    makeNode("n2", { state: "DONE", input_node_ids: ["n1-fix1"] }),
  ];
  const pd = plan(meta, doneNodes, 0);
  assert.equal(pd.done, true);
  assert.equal(pd.terminalNodeId, "n2");

  // Stalled when blocked on NEEDS_HUMAN
  const stalledNodes = [
    makeNode("n1", { state: "NEEDS_HUMAN" }),
    makeNode("n2", { state: "WAITING", input_node_ids: ["n1"] }),
  ];
  const ps = plan(meta, stalledNodes, 0);
  assert.equal(ps.done, false);
  assert.equal(ps.stalled, true);
});

test("readSessionUsage sums assistant usage from Pi session JSONL fixture", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-telemetry-"));
  try {
    const file = join(dir, "s.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", id: "1" }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 8714, cacheRead: 1000, cacheWrite: 200, output: 161, cost: { total: 0.015 } },
          },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 500, output: 40, cost: { total: 0.005 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.deepEqual(readSessionUsage(file), {
      inputTokens: 10414,
      cacheReadTokens: 1000,
      outputTokens: 201,
      cost: 0.02,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isLastAssistantEmptyStop detects thinking-only empty stops", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-empty-stop-"));
  try {
    const emptyFile = join(dir, "empty.jsonl");
    writeFileSync(
      emptyFile,
      [
        JSON.stringify({
          type: "message",
          message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hmm..." }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(isLastAssistantEmptyStop(emptyFile), true);

    const normalFile = join(dir, "normal.jsonl");
    writeFileSync(
      normalFile,
      JSON.stringify({
        type: "message",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] },
      }) + "\n",
      "utf8",
    );
    assert.equal(isLastAssistantEmptyStop(normalFile), false);

    const errFile = join(dir, "err.jsonl");
    writeFileSync(
      errFile,
      JSON.stringify({
        type: "message",
        message: { role: "assistant", stopReason: "error", content: [] },
      }) + "\n",
      "utf8",
    );
    assert.equal(isLastAssistantEmptyStop(errFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toolCallsSinceLastUser counts only tool calls after the latest user message", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-tool-calls-"));
  try {
    const file = join(dir, "s.jsonl");
    const call = { type: "toolCall", name: "bash" };
    writeFileSync(
      file,
      [
        { type: "message", message: { role: "assistant", content: [call, call] } },
        { type: "message", message: { role: "user", content: "nudge" } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }, call] } },
        { type: "message", message: { role: "toolResult", content: [] } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Let me check…" }] } },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      "utf8",
    );
    assert.equal(toolCallsSinceLastUser(file), 1);
    assert.equal(toolCallsSinceLastUser(join(dir, "missing.jsonl")), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
