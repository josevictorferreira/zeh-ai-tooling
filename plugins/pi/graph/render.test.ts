import { test } from "node:test";
import assert from "node:assert/strict";
import type { GraphSnapshot, NodeWithSessions } from "./store.ts";
import { renderAscii, renderMarkdown, renderSummaryLine, renderWidgetLines } from "./render.ts";

function makeNode(overrides: Partial<NodeWithSessions> & { id: string }): NodeWithSessions {
  return {
    input_node_ids: [],
    task_description: "Implement " + overrides.id,
    definition_of_done: "Tests pass for " + overrides.id,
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
    sessions: [],
    ...overrides,
  };
}

function makeSnapshot(): GraphSnapshot {
  return {
    meta: {
      id: "0001-auth",
      goal: "Add session auth",
      status: "RUNNING",
      base_branch: "main",
      base_sha: "aaaaaaa111111111111111111111111111111111",
      result_sha: null,
      max_parallel: 4,
      max_rework_depth: 2,
      node_timeout_min: 90,
      worktree_setup: null,
      summary: null,
      allowed_side_effects: null,
      baseline_checks: [],
      harness_pid: 1234,
      harness_version: null,
      created_at: "2026-12-02T00:00:00Z",
      approved_at: "2026-12-02T00:01:00Z",
      completed_at: null,
    },
    nodes: [
      makeNode({ id: "schema", state: "DONE", commit_sha: "1111111", input_tokens: 500, output_tokens: 100, estimated_cost: 0.01 }),
      makeNode({ id: "api", input_node_ids: ["schema"], state: "FAILED", remediated_by: "api-fix1", failure_phase: "validation", failure_reason: "missing 401 test" }),
      makeNode({ id: "api-fix1", input_node_ids: ["schema"], state: "VALIDATING", remediates: "api", rework_depth: 1 }),
      makeNode({ id: "ui", input_node_ids: ["schema"], state: "WORKING" }),
      makeNode({ id: "e2e", input_node_ids: ["api-fix1", "ui"], state: "WAITING" }),
    ],
  };
}

test("renderAscii shows header, state badges, layers, and remediation links", () => {
  const out = renderAscii(makeSnapshot());
  assert.match(out, /0001-auth/);
  assert.match(out, /RUNNING/);
  assert.match(out, /\[✓\] schema/);
  assert.match(out, /\[✗\] api/);
  assert.match(out, /remediated by api-fix1/);
  assert.match(out, /\[\?\] api-fix1/);
  assert.match(out, /\[~\] ui/);
  assert.match(out, /\[ \] e2e/);
  assert.match(out, /api-fix1, ui/);
});

test("renderMarkdown includes mermaid diagram, settings, and per-node sections", () => {
  const md = renderMarkdown(makeSnapshot());
  assert.match(md, /```mermaid/);
  assert.match(md, /flowchart TD/);
  assert.match(md, /n_schema --> n_api_fix1/);
  assert.match(md, /n_api_fix1 --> n_e2e/);
  assert.match(md, /n_ui --> n_e2e/);
  assert.match(md, /n_api -\.-> n_api_fix1/);
  assert.match(md, /## Nodes/);
  assert.match(md, /### e2e/);
  assert.match(md, /Tests pass for e2e/);
});

test("renderSummaryLine and renderWidgetLines summarize active counts", () => {
  const snap = makeSnapshot();
  const line = renderSummaryLine(snap);
  assert.match(line, /0001-auth/);
  assert.match(line, /1\/4 done/);
  assert.match(line, /1 working/);
  assert.match(line, /1 validating/);

  const lines = renderWidgetLines(snap);
  assert.ok(lines.length >= 2);
  assert.ok(lines.some((l) => l.includes("api-fix1")));
});

test("renderAscii truncates long goals/setup and formats compact tokens with cache % and wall time", () => {
  const snap = makeSnapshot();
  snap.meta.status = "DONE";
  snap.meta.goal = "A ".repeat(90) + "very long goal";
  snap.meta.worktree_setup = "ln -sfn /very/long/path/to/videos videos && ln -sfn /very/long/path/to/node_modules node_modules";
  snap.meta.approved_at = "2026-12-02T01:00:00Z";
  snap.meta.completed_at = "2026-12-02T01:33:52Z";
  snap.nodes = [
    makeNode({
      id: "n1",
      state: "DONE",
      input_tokens: 2_748_210,
      cache_read_tokens: 2_445_907,
      output_tokens: 70_220,
    }),
  ];
  const out = renderAscii(snap);
  const firstLine = out.split("\n")[0];
  assert.ok(firstLine.includes("…"));
  assert.ok(firstLine.length < 130);
  assert.match(out, /setup=".*…"/);
  assert.match(out, /2\.75Min\/70\.2kout/);
  assert.match(out, /33m52s/);
  assert.match(out, /2\.75M in \(89% cached\) \/ 70\.2k out/);
});
