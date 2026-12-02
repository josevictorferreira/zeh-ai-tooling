import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeRecord } from "./store.ts";
import {
  buildMergePrompt,
  buildPlannerPrompt,
  buildReplannerPrompt,
  buildValidationPrompt,
  buildWorkPrompt,
  parseVerdict,
} from "./prompts.ts";

function sampleNode(overrides: Partial<NodeRecord> = {}): NodeRecord {
  return {
    id: "api-auth",
    input_node_ids: ["db-schema"],
    task_description: "Implement /login endpoint with JWT tokens.",
    definition_of_done: "Unit and integration tests pass; 401 on bad password.",
    work_agent: "builder",
    validator_agent: "validator",
    work_model: null,
    validator_model: null,
    state: "WORKING",
    remediates: null,
    remediated_by: null,
    rework_depth: 0,
    max_rework_depth: 2,
    worktree_path: "/repo/.worktrees/graph-0001/api-auth",
    branch_name: "graph/0001/api-auth",
    start_sha: "1111111111111111111111111111111111111111",
    commit_sha: "2222222222222222222222222222222222222222",
    handoff_path: "/repo/.agents/graphs/0001/nodes/api-auth/handoff.md",
    verdict_path: "/repo/.agents/graphs/0001/nodes/api-auth/verdict.md",
    active_session_id: null,
    respawns: 0,
    failure_phase: null,
    failure_class: null,
    failure_reason: null,
    started_at: null,
    completed_at: null,
    input_tokens: 0,
    output_tokens: 0,
    estimated_cost: 0,
    ...overrides,
  };
}

test("parseVerdict parses plain, markdown-formatted, and trailing verdicts", () => {
  assert.equal(parseVerdict("All tests pass.\n\nVERDICT: PASS\n")?.verdict, "PASS");
  assert.equal(parseVerdict("Missing 401 test.\n**VERDICT: FAIL**\n")?.verdict, "FAIL");
  assert.equal(parseVerdict("## VERDICT: pass\nDetails here.")?.verdict, "PASS");
  assert.equal(parseVerdict("`VERDICT: FAIL`")?.verdict, "FAIL");
  // Uses last matching standalone verdict line if earlier line appeared
  assert.equal(parseVerdict("Initially thought:\nVERDICT: PASS\nWait, test failed:\nVERDICT: FAIL")?.verdict, "FAIL");
});

test("parseVerdict returns null for missing or ambiguous verdict lines", () => {
  assert.equal(parseVerdict("Everything looks good!"), null);
  assert.equal(parseVerdict("VERDICT: PASS or FAIL"), null);
  assert.equal(parseVerdict("VERDICT: MAYBE"), null);
  assert.equal(parseVerdict(""), null);
});

test("buildWorkPrompt includes task, DoD, upstream handoffs, handoff path, and remediation context", () => {
  const prior = sampleNode({
    id: "api-auth",
    state: "FAILED",
    failure_phase: "validation",
    failure_reason: "401 case not tested",
  });
  const rem = sampleNode({
    id: "api-auth-fix1",
    remediates: "api-auth",
    rework_depth: 1,
  });
  const prompt = buildWorkPrompt({
    goal: "Add session auth",
    node: rem,
    handoffPath: "/repo/.agents/graphs/0001/nodes/api-auth-fix1/handoff.md",
    upstreamHandoffs: [
      { id: "db-schema", commitSha: "aaaa111", content: "Created users table." },
    ],
    priorAttempt: {
      node: prior,
      handoff: "Implemented /login.",
      verdict: "VERDICT: FAIL\nMissing 401 test.",
      diffStat: "src/login.ts | 40 ++++",
    },
  });
  assert.match(prompt, /Add session auth/);
  assert.match(prompt, /api-auth-fix1/);
  assert.match(prompt, /Created users table/);
  assert.match(prompt, /Missing 401 test/);
  assert.match(prompt, /\/repo\/\.agents\/graphs\/0001\/nodes\/api-auth-fix1\/handoff\.md/);
});

test("buildValidationPrompt includes commit range, diffStat, DoD, and verdict contract", () => {
  const prompt = buildValidationPrompt({
    goal: "Add session auth",
    node: sampleNode(),
    startSha: "1111111111111111111111111111111111111111",
    commitSha: "2222222222222222222222222222222222222222",
    diffStat: "src/login.ts | 40 ++++",
    handoffContent: "Ran bun test, 5 passed.",
  });
  assert.match(prompt, /1111111111111111111111111111111111111111\.\.2222222222222222222222222222222222222222/);
  assert.match(prompt, /Ran bun test, 5 passed/);
  assert.match(prompt, /VERDICT: PASS/);
  assert.match(prompt, /VERDICT: FAIL/);
});

test("buildMergePrompt lists conflicted files and upstream handoffs", () => {
  const prompt = buildMergePrompt({
    node: sampleNode({ id: "join", input_node_ids: ["left", "right"] }),
    failedInputId: "right",
    conflicts: ["src/routes.ts", "package.json"],
    upstreamHandoffs: [
      { id: "left", content: "Added /a route." },
      { id: "right", content: "Added /b route." },
    ],
  });
  assert.match(prompt, /src\/routes\.ts/);
  assert.match(prompt, /Added \/a route/);
  assert.match(prompt, /Added \/b route/);
  assert.match(prompt, /git commit --no-edit/);
});

test("buildPlannerPrompt and buildReplannerPrompt include exact cli command paths", () => {
  const plan = buildPlannerPrompt({
    graphDir: "/repo/.agents/graphs/0001-auth",
    cliPath: "/ext/graph/cli.ts",
    goal: "Add auth",
    availableAgents: ["builder", "validator", "web-qa"],
  });
  assert.match(plan, /node .*\/ext\/graph\/cli\.ts.*--graph .*apply/);
  assert.match(plan, /web-qa/);

  const replan = buildReplannerPrompt({
    graphDir: "/repo/.agents/graphs/0001-auth",
    cliPath: "/ext/graph/cli.ts",
    node: sampleNode({ state: "FAILED", failure_phase: "validation", failure_reason: "401 missing" }),
    verdictContent: "VERDICT: FAIL\n401 missing",
    downstreamNodes: [sampleNode({ id: "e2e", state: "WAITING" })],
    atDepthLimit: false,
  });
  assert.match(replan, /remediate api-auth/);
  assert.match(replan, /escalate api-auth/);
  assert.match(replan, /e2e/);

  const atLimit = buildReplannerPrompt({
    graphDir: "/repo/.agents/graphs/0001-auth",
    cliPath: "/ext/graph/cli.ts",
    node: sampleNode({ state: "FAILED", rework_depth: 2, max_rework_depth: 2 }),
    downstreamNodes: [],
    atDepthLimit: true,
  });
  assert.match(atLimit, /rework depth limit/i);
  assert.match(atLimit, /escalate api-auth/);
});
