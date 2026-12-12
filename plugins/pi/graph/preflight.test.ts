import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDag, checkGitRepo, discoverAgentNames, lintDag, preflight } from "./preflight.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-preflight-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KNOWN = new Set(["builder", "validator", "web-qa", "worker", "explorer"]);

test("valid diamond DAG passes with topological order and single terminal", () => {
  const res = checkDag(
    [
      { id: "n1", task_description: "init", definition_of_done: "ok" },
      { id: "n2", input_node_ids: ["n1"], task_description: "left", definition_of_done: "ok" },
      { id: "n3", input_node_ids: ["n1"], task_description: "right", definition_of_done: "ok" },
      { id: "n4", input_node_ids: ["n2", "n3"], task_description: "merge", definition_of_done: "ok" },
    ],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.terminalNodeId, "n4");
  assert.equal(res.topologicalOrder?.[0], "n1");
  assert.equal(res.topologicalOrder?.[3], "n4");
});

test("rejects empty node list", () => {
  const res = checkDag([], { knownAgents: KNOWN });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /at least one node/i.test(e)));
});

test("rejects duplicate ids, bad ids, reserved result id, >40 char id, empty task or DoD", () => {
  const res = checkDag(
    [
      { id: "Bad_ID", task_description: "  ", definition_of_done: "" },
      { id: "result", task_description: "a", definition_of_done: "b" },
      { id: "a".repeat(41), task_description: "a", definition_of_done: "b" },
      { id: "dup", task_description: "a", definition_of_done: "b" },
      { id: "dup", task_description: "c", definition_of_done: "d" },
    ],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /Bad_ID/.test(e)));
  assert.ok(res.errors.some((e) => /result.*reserved/i.test(e)));
  assert.ok(res.errors.some((e) => /invalid node id.*"a{41}"/.test(e)));
  assert.ok(res.errors.some((e) => /duplicate.*dup/i.test(e)));
  assert.ok(res.errors.some((e) => /task_description/i.test(e)));
  assert.ok(res.errors.some((e) => /definition_of_done/i.test(e)));
});

test("rejects unknown input_node_ids", () => {
  const res = checkDag(
    [{ id: "n1", input_node_ids: ["ghost"], task_description: "a", definition_of_done: "b" }],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /unknown input.*ghost/i.test(e)));
});

test("rejects cycles and names nodes in the cycle", () => {
  const res = checkDag(
    [
      { id: "a", input_node_ids: ["c"], task_description: "a", definition_of_done: "ok" },
      { id: "b", input_node_ids: ["a"], task_description: "b", definition_of_done: "ok" },
      { id: "c", input_node_ids: ["b"], task_description: "c", definition_of_done: "ok" },
    ],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /cycle/i.test(e)));
});

test("rejects multiple terminal nodes", () => {
  const res = checkDag(
    [
      { id: "n1", task_description: "a", definition_of_done: "ok" },
      { id: "n2", input_node_ids: ["n1"], task_description: "b", definition_of_done: "ok" },
      { id: "n3", input_node_ids: ["n1"], task_description: "c", definition_of_done: "ok" },
    ],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /single terminal/i.test(e) && /n2/.test(e) && /n3/.test(e)));
});

test("ignores superseded remediated nodes when counting terminals", () => {
  const res = checkDag(
    [
      { id: "n1", task_description: "a", definition_of_done: "ok", remediated_by: "n1-fix" },
      { id: "n1-fix", task_description: "a fixed", definition_of_done: "ok" },
      { id: "n2", input_node_ids: ["n1-fix"], task_description: "b", definition_of_done: "ok" },
    ],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, true);
  assert.equal(res.terminalNodeId, "n2");
});

test("rejects unknown work_agent or validator_agent", () => {
  const res = checkDag(
    [
      {
        id: "n1",
        task_description: "a",
        definition_of_done: "ok",
        work_agent: "nonexistent-worker",
        validator_agent: "nonexistent-val",
      },
    ],
    { knownAgents: KNOWN },
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /nonexistent-worker/.test(e)));
  assert.ok(res.errors.some((e) => /nonexistent-val/.test(e)));
});

test("discoverAgentNames finds built-ins, graph agents, and user overrides", () => {
  withTempDir((dir) => {
    const graphAgents = join(dir, "agents");
    const userSubagents = join(dir, "user-subagents");
    mkdirSync(graphAgents, { recursive: true });
    mkdirSync(userSubagents, { recursive: true });
    writeFileSync(join(graphAgents, "builder.md"), "---\n---\n", "utf8");
    writeFileSync(join(graphAgents, "web-qa.md"), "---\n---\n", "utf8");
    writeFileSync(join(userSubagents, "custom-agent.md"), "---\n---\n", "utf8");
    const names = discoverAgentNames({ graphAgentsDir: graphAgents, userSubagentsDir: userSubagents });
    assert.ok(names.has("worker"));
    assert.ok(names.has("builder"));
    assert.ok(names.has("web-qa"));
    assert.ok(names.has("custom-agent"));
  });
});

test("checkGitRepo passes on clean branch, ignores .agents/graphs, fails on dirty tree or detached HEAD", () => {
  withTempDir((dir) => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "a.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "a.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // Clean repo passes
    const clean = checkGitRepo(dir);
    assert.equal(clean.ok, true);
    assert.equal(clean.branch, "main");
    assert.ok(clean.headSha && clean.headSha.length === 40);

    // Files under .agents/graphs/ do not count as dirty
    mkdirSync(join(dir, ".agents", "graphs", "0001-demo"), { recursive: true });
    writeFileSync(join(dir, ".agents", "graphs", "0001-demo", "graph.json"), "{}\n", "utf8");
    const withGraphDir = checkGitRepo(dir);
    assert.equal(withGraphDir.ok, true);

    // Dirty tracked file fails
    writeFileSync(join(dir, "a.txt"), "changed\n", "utf8");
    const dirty = checkGitRepo(dir);
    assert.equal(dirty.ok, false);
    assert.ok(dirty.errors.some((e) => /dirty|uncommitted|working tree/i.test(e)));
    execFileSync("git", ["checkout", "--", "a.txt"], { cwd: dir });

    // Detached HEAD fails
    execFileSync("git", ["checkout", "-q", "--detach", "HEAD"], { cwd: dir });
    const detached = checkGitRepo(dir);
    assert.equal(detached.ok, false);
    assert.ok(detached.errors.some((e) => /detached/i.test(e)));

    // Combined preflight surfaces git errors too
    const combined = preflight(
      [{ id: "n1", task_description: "a", definition_of_done: "ok" }],
      { knownAgents: KNOWN, repoDir: dir },
    );
    assert.equal(combined.ok, false);
    assert.ok(combined.errors.some((e) => /detached/i.test(e)));
  });
});

test("checkDag rejects DoDs that mention handoff.md, validation_only nodes without inputs, and malformed locks", () => {
  const res = checkDag([
    { id: "a", task_description: "t", definition_of_done: "Every item evidenced in handoff.md", validation_only: true },
    { id: "b", input_node_ids: ["a"], task_description: "t", definition_of_done: "ok", locks: ["", "x"] as string[] },
  ]);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("mentions handoff.md")));
  assert.ok(res.errors.some((e) => e.includes("validation_only but has no input_node_ids")));
  assert.ok(res.errors.some((e) => e.includes("locks must be an array")));
});

test("checkDag accepts a validation_only remediation of a node without inputs", () => {
  const res = checkDag([
    { id: "a", task_description: "t", definition_of_done: "d", remediated_by: "a-recheck" },
    { id: "a-recheck", task_description: "t", definition_of_done: "d", validation_only: true, remediates: "a" },
  ]);
  assert.deepEqual(res.errors, []);
});

test("checkDag limits research nodes to one input, requires a dependent, and excludes validation_only", () => {
  const res = checkDag([
    { id: "a", task_description: "t", definition_of_done: "ok" },
    { id: "b", task_description: "t", definition_of_done: "ok" },
    { id: "r1", input_node_ids: ["a", "b"], research: true, task_description: "q", definition_of_done: "a" },
    { id: "r2", research: true, validation_only: true, task_description: "q", definition_of_done: "a" },
    { id: "sink", input_node_ids: ["r1", "r2"], task_description: "t", definition_of_done: "ok" },
    { id: "r3", input_node_ids: ["sink"], research: true, task_description: "Android emulator QA?", definition_of_done: "a" },
  ]);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("\"r1\" is a research node with more than one input")));
  assert.ok(res.errors.some((e) => e.includes("\"r2\" cannot be both research and validation_only")));
  assert.ok(res.errors.some((e) => e.includes("\"r3\" is a research node with no dependents")));
  assert.ok(!res.errors.some((e) => e.includes("\"r1\" is a research node with no dependents")));

  const ok = checkDag([
    { id: "r", research: true, task_description: "q", definition_of_done: "a" },
    { id: "b", input_node_ids: ["r"], task_description: "t", definition_of_done: "ok" },
  ], { knownAgents: new Set(["investigator", "builder", "validator"]) });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(lintDag([{ id: "r", research: true, task_description: "Which Android emulator API?", definition_of_done: "a" }]), []);
});

test("lintDag suggests QA validators and flags live QA in builder DoDs", () => {
  const notes = lintDag([
    { id: "mobile", task_description: "Change the Android account screen", definition_of_done: "Typecheck passes" },
    { id: "web", task_description: "New settings page", definition_of_done: "ok", validator_agent: "web-qa" },
    { id: "api", task_description: "Add a REST endpoint", definition_of_done: "ok" },
    { id: "live", task_description: "x", definition_of_done: "Register twice on the emulator", validator_agent: "mobile-qa" },
  ]);
  assert.ok(notes.some((n) => n.includes("\"mobile\"") && n.includes("mobile-qa")));
  assert.ok(!notes.some((n) => n.includes("\"web\"")));
  assert.ok(notes.some((n) => n.includes("\"api\"") && n.includes("api-qa")));
  assert.ok(notes.some((n) => n.includes("\"live\"") && n.includes("headless")));
});

test("lintDag flags screenshots in builder DoDs, file fan-outs and QA agents used as builders", () => {
  const notes = lintDag([
    { id: "shots", task_description: "x", definition_of_done: "Commit an after-screenshot per row", validator_agent: "web-qa" },
    { id: "fan", task_description: "Fix every RED and YELLOW row in .agents/graphs/0006/findings/triage.md", definition_of_done: "ok", validator_agent: "reviewer" },
    { id: "cart", task_description: "Show all items in the cart with totals", definition_of_done: "ok", validator_agent: "reviewer" },
    { id: "qa", task_description: "x", definition_of_done: "ok", work_agent: "web-qa", validator_agent: "web-qa" },
    { id: "gate", task_description: "x", definition_of_done: "screenshots of every route", work_agent: "web-qa", validator_agent: "web-qa", validation_only: true },
  ]);
  assert.ok(notes.some((n) => n.includes("\"shots\"") && n.includes("headless")));
  assert.ok(notes.some((n) => n.includes("\"fan\"") && n.includes("node_timeout_min")));
  assert.ok(!notes.some((n) => n.includes("\"cart\"")));
  assert.ok(notes.some((n) => n.includes("\"qa\"") && n.includes("research: true")));
  assert.ok(!notes.some((n) => n.includes("\"gate\"")));
});
