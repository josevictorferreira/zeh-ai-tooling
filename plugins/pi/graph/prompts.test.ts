import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildKickoffPrompt,
  buildMergePrompt,
  buildReplannerPrompt,
  buildValidationPrompt,
  buildWorkPrompt,
  parseVerdictJson,
} from "./prompts.ts";
import type { NodeRecord } from "./store.ts";

function makeNode(overrides: Partial<NodeRecord> = {}): NodeRecord {
  return {
    id: "api-auth",
    input_node_ids: ["db-schema"],
    task_description: "Implement JWT authentication middleware",
    definition_of_done: "Unit tests pass and invalid tokens return 401",
    work_agent: "builder",
    validator_agent: "validator",
    work_model: null,
    validator_model: null,
    state: "WORKING",
    remediates: null,
    remediated_by: null,
    rework_depth: 0,
    max_rework_depth: 2,
    worktree_path: "/tmp/wt/api-auth",
    branch_name: "graph/0001/api-auth",
    start_sha: "1111111111111111111111111111111111111111",
    commit_sha: "2222222222222222222222222222222222222222",
    handoff_path: "/repo/.agents/graphs/0001/nodes/api-auth/handoff.md",
    verdict_path: "/repo/.agents/graphs/0001/nodes/api-auth/verdict.json",
    active_session_id: null,
    respawns: 0,
    failure_phase: null,
    failure_class: null,
    failure_reason: null,
    started_at: null,
    completed_at: null,
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    estimated_cost: 0,
    ...overrides,
  };
}

test("parseVerdictJson accepts valid pass/fail JSON and rejects malformed input", () => {
  const pass = parseVerdictJson(
    JSON.stringify({
      verdict: "pass",
      summary: "All tests pass",
      findings: [{ criterion: "unit tests", status: "pass", evidence: "bun test: 10 passed" }],
    }),
  );
  assert.equal(pass?.verdict, "pass");
  assert.equal(pass?.findings.length, 1);

  const fail = parseVerdictJson(
    JSON.stringify({
      verdict: "fail",
      summary: "Missing 401 check",
      findings: [{ criterion: "invalid tokens return 401", status: "fail", evidence: "got 500" }],
    }),
  );
  assert.equal(fail?.verdict, "fail");

  assert.equal(parseVerdictJson("not json"), null);
  assert.equal(parseVerdictJson(JSON.stringify({ verdict: "maybe", summary: "x", findings: [] })), null);
  assert.equal(parseVerdictJson(JSON.stringify({ verdict: "pass", summary: "", findings: [] })), null);
  assert.equal(
    parseVerdictJson(
      JSON.stringify({ verdict: "pass", summary: "ok", findings: [{ criterion: "c", status: "unknown", evidence: "e" }] }),
    ),
    null,
  );
});

test("buildValidationPrompt is unbiased: includes DoD, both SHAs, verdict path, and NO handoff path or builder message", () => {
  const node = makeNode();
  const prompt = buildValidationPrompt({
    goal: "Add user auth",
    node,
    startSha: node.start_sha!,
    commitSha: node.commit_sha!,
    verdictPath: node.verdict_path!,
  });
  assert.match(prompt, /Unit tests pass and invalid tokens return 401/);
  assert.match(prompt, /1111111111111111111111111111111111111111/);
  assert.match(prompt, /2222222222222222222222222222222222222222/);
  assert.match(prompt, /verdict\.json/);
  assert.match(prompt, /unverified until you check it/i);
  assert.equal(prompt.includes("handoff.md"), false);
});

test("buildWorkPrompt includes upstream handoff paths, SHAs, interrupted note, and remediation context", () => {
  const prior = makeNode({
    id: "api-auth",
    state: "FAILED",
    failure_phase: "validation",
    failure_reason: "Expired token returned 500",
  });
  const node = makeNode({ id: "api-auth-fix1", remediates: "api-auth", rework_depth: 1 });
  const prompt = buildWorkPrompt({
    goal: "Add user auth",
    node,
    handoffPath: "/repo/.agents/graphs/0001/nodes/api-auth-fix1/handoff.md",
    upstreamHandoffs: [
      { id: "db-schema", commitSha: "aaaa111", handoffPath: "/repo/.agents/graphs/0001/nodes/db-schema/handoff.md", content: "Created users table" },
    ],
    priorAttempt: {
      node: prior,
      verdict: {
        verdict: "fail",
        summary: "Expired token crashed",
        findings: [{ criterion: "401 on expired", status: "fail", evidence: "returned 500" }],
      },
    },
    interrupted: true,
  });
  assert.match(prompt, /previous session was interrupted/i);
  assert.match(prompt, /db-schema/);
  assert.match(prompt, /handoff\.md/);
  assert.match(prompt, /Prior Failed Attempt \(api-auth\)/);
  assert.match(prompt, /returned 500/);
});

test("buildKickoffPrompt states brainstorming overrides at top and bottom and references SKILL.md", () => {
  const prompt = buildKickoffPrompt({
    graphDir: "/repo/.agents/graphs/0001-auth",
    cliPath: "/ext/graph/cli.ts",
    skillPath: "/ext/graph/skill/SKILL.md",
    nodeBin: "/usr/bin/node",
    goal: "Add auth",
    availableAgents: ["builder", "validator", "web-qa"],
  });
  assert.match(prompt, /IMPORTANT OVERRIDES/);
  assert.match(prompt, /Reminder of overrides/);
  assert.match(prompt, /plan\.md/);
  assert.match(prompt, /SKILL\.md/);
  assert.match(prompt, /\/graph-start/);
});

test("buildReplannerPrompt offers remediate+escalate below limit, ONLY escalate at limit, and labels child message untrusted", () => {
  const failedWork = makeNode({
    state: "FAILED",
    failure_phase: "work",
    failure_reason: "no commit",
    rework_depth: 0,
    max_rework_depth: 2,
  });
  const p1 = buildReplannerPrompt({
    graphDir: "/repo/.agents/graphs/0001-auth",
    cliPath: "/ext/graph/cli.ts",
    nodeBin: "/usr/bin/node",
    node: failedWork,
    lastMessage: "I totally finished everything!",
    downstreamNodes: [],
    atDepthLimit: false,
  });
  assert.match(p1, /UNTRUSTED CLAIM/);
  assert.match(p1, /remediate api-auth/);
  assert.match(p1, /escalate api-auth/);

  const atLimit = makeNode({ state: "FAILED", failure_phase: "validation", rework_depth: 2, max_rework_depth: 2 });
  const p2 = buildReplannerPrompt({
    graphDir: "/repo/.agents/graphs/0001-auth",
    cliPath: "/ext/graph/cli.ts",
    nodeBin: "/usr/bin/node",
    node: atLimit,
    verdict: {
      verdict: "fail",
      summary: "Still failing",
      findings: [{ criterion: "tests", status: "fail", evidence: "1 failed" }],
    },
    downstreamNodes: [],
    atDepthLimit: true,
  });
  assert.match(p2, /Only escalation is permitted/i);
  assert.match(p2, /escalate api-auth/);
  assert.equal(p2.includes("remediate api-auth"), false);
});

test("buildMergePrompt lists conflicts and resolve-only instructions", () => {
  const prompt = buildMergePrompt({
    node: makeNode({ id: "join" }),
    failedInputId: "b",
    conflicts: ["src/index.ts"],
    upstreamHandoffs: [{ id: "a", content: "Added route A" }],
  });
  assert.match(prompt, /src\/index\.ts/);
  assert.match(prompt, /Resolve-Only/i);
  assert.match(prompt, /git commit --no-edit/);
});

test("multi-input buildWorkPrompt allows no-commit and buildValidationPrompt includes baseSha", () => {
  const sink = makeNode({
    id: "integrate",
    input_node_ids: ["a", "b"],
    start_sha: "3333333333333333333333333333333333333333",
    commit_sha: "3333333333333333333333333333333333333333",
  });
  const wp = buildWorkPrompt({
    goal: "Ship feature",
    node: sink,
    handoffPath: sink.handoff_path!,
    upstreamHandoffs: [],
  });
  assert.match(wp, /leaving `HEAD` at that merge commit with a clean working tree is valid/i);

  const vp = buildValidationPrompt({
    goal: "Ship feature",
    node: sink,
    baseSha: "0000000000000000000000000000000000000000",
    startSha: sink.start_sha!,
    commitSha: sink.commit_sha!,
    verdictPath: sink.verdict_path!,
  });
  assert.match(vp, /Graph Base SHA.*0000000000000000000000000000000000000000/);
  assert.match(vp, /git diff 0000000000000000000000000000000000000000\.\.3333333333333333333333333333333333333333/);
  assert.match(vp, /use the `write` tool/i);
  assert.equal(vp.includes("handoff.md"), false);
});
