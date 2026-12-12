import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { init, load, open, patchMeta, patchNode, transition } from "./store.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

function runCli(args: string[], opts?: { cwd?: string; input?: string; env?: Record<string, string | undefined> }) {
  const env = { ...process.env, ...(opts?.env ?? {}) };
  // Ensure PI_SUBAGENT_TASK isn't accidentally inherited from a test runner
  if (!opts?.env || !("PI_SUBAGENT_TASK" in opts.env)) delete env.PI_SUBAGENT_TASK;
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts?.cwd,
    input: opts?.input,
    encoding: "utf8",
    env,
  });
  return {
    code: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function withGraph(fn: (graphDir: string, rootDir: string) => void): void {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-graph-cli-"));
  const graphDir = join(rootDir, ".agents", "graphs", "0001-demo");
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "CLI test", maxReworkDepth: 1 });
    store.close();
    fn(graphDir, rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

test("cli apply, validate, show, render (--mermaid), and plan.md preservation", () => {
  withGraph((graphDir, rootDir) => {
    const planPath = join(graphDir, "plan.md");
    writeFileSync(planPath, "# Custom Brainstormed Plan\n", "utf8");

    const draft = {
      settings: { max_parallel: 2, max_rework_depth: 1 },
      nodes: [
        { id: "n1", task_description: "First", definition_of_done: "passes" },
        { id: "n2", input_node_ids: ["n1"], task_description: "Second", definition_of_done: "passes" },
      ],
    };
    const draftPath = join(rootDir, "draft.json");
    writeFileSync(draftPath, JSON.stringify(draft), "utf8");

    // Positional `<graphDir> apply <file>`
    const r1 = runCli([graphDir, "apply", draftPath]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.match(r1.stdout, /Layer 0:/);
    assert.match(r1.stdout, /n1/);
    assert.match(r1.stdout, /n2/);

    // plan.md was NOT overwritten by cli apply
    assert.equal(readFileSync(planPath, "utf8"), "# Custom Brainstormed Plan\n");

    // validate passes
    const rv = runCli([graphDir, "validate"]);
    assert.equal(rv.code, 0, rv.stderr);
    assert.match(rv.stdout, /OK.*terminal: n2/);

    // show returns JSON for whole graph or single node
    const rs = runCli([graphDir, "show"]);
    assert.equal(rs.code, 0, rs.stderr);
    assert.equal(JSON.parse(rs.stdout).nodes.length, 2);

    const rsn = runCli([graphDir, "show", "n1"]);
    assert.equal(rsn.code, 0, rsn.stderr);
    assert.equal(JSON.parse(rsn.stdout).id, "n1");

    // render --mermaid emits flowchart edges
    const rm = runCli([graphDir, "render", "--mermaid"]);
    assert.equal(rm.code, 0, rm.stderr);
    assert.match(rm.stdout, /flowchart TD/);
    assert.match(rm.stdout, /n_n1 --> n_n2/);

    // Bad draft (multiple sinks) exits 1
    const badPath = join(rootDir, "bad.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        nodes: [
          { id: "a", task_description: "a", definition_of_done: "a" },
          { id: "b", task_description: "b", definition_of_done: "b" },
        ],
      }),
      "utf8",
    );
    const rb = runCli([graphDir, "apply", badPath]);
    assert.equal(rb.code, 1);
    assert.match(rb.stderr, /single terminal/i);
  });
});

test("cli exits 2 when PI_SUBAGENT_TASK is set and leaves DB untouched", () => {
  withGraph((graphDir, rootDir) => {
    const draftPath = join(rootDir, "draft.json");
    writeFileSync(
      draftPath,
      JSON.stringify({ nodes: [{ id: "n1", task_description: "a", definition_of_done: "b" }] }),
      "utf8",
    );
    const blocked = runCli([graphDir, "apply", draftPath], { env: { PI_SUBAGENT_TASK: "child-123" } });
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /forbidden inside a subagent/i);

    const s = open(graphDir);
    assert.equal(load(s).nodes.length, 0);
    s.close();
  });
});

test("cli apply outside PLANNING fails; remediate, depth limit, escalate, update-node, and graph.json sync", () => {
  withGraph((graphDir, rootDir) => {
    const draftPath = join(rootDir, "draft.json");
    writeFileSync(
      draftPath,
      JSON.stringify({
        settings: { max_rework_depth: 1 },
        nodes: [
          { id: "n1", task_description: "one", definition_of_done: "done" },
          { id: "n2", input_node_ids: ["n1"], task_description: "two", definition_of_done: "done" },
        ],
      }),
      "utf8",
    );
    assert.equal(runCli([graphDir, "apply", draftPath]).code, 0);

    // Move to RUNNING and mark n1 FAILED
    const s = open(graphDir);
    patchMeta(s, { status: "RUNNING" });
    transition(s, "n1", "WAITING", "WORKING");
    transition(s, "n1", "WORKING", "FAILED", { failure_phase: "validation", failure_reason: "boom" });
    s.close();

    // apply outside PLANNING exits 1
    const ra = runCli([graphDir, "apply", draftPath]);
    assert.equal(ra.code, 1);
    assert.match(ra.stderr, /PLANNING/);

    // update-node with JSON file on WAITING n2 succeeds
    const patchFile = join(rootDir, "patch.json");
    writeFileSync(patchFile, JSON.stringify({ task_description: "updated two" }), "utf8");
    const ru = runCli([graphDir, "update-node", "n2", patchFile]);
    assert.equal(ru.code, 0, ru.stderr);
    assert.equal(JSON.parse(ru.stdout).task_description, "updated two");

    // remediate n1 with JSON file -> n1-fix1 (depth 1 == max 1)
    const rem1File = join(rootDir, "rem1.json");
    writeFileSync(
      rem1File,
      JSON.stringify({ id: "n1-fix1", task_description: "fix 1", definition_of_done: "done" }),
      "utf8",
    );
    const rr1 = runCli([graphDir, "remediate", "n1", rem1File, "--class", "implementation"]);
    assert.equal(rr1.code, 0, rr1.stderr);

    // Verify graph.json matches DB
    const snapJson = JSON.parse(readFileSync(join(graphDir, "graph.json"), "utf8"));
    assert.equal(snapJson.nodes.find((n: { id: string }) => n.id === "n2").input_node_ids[0], "n1-fix1");

    // Fail n1-fix1 and verify depth limit refuses remediate and mentions escalate
    const s2 = open(graphDir);
    transition(s2, "n1-fix1", "WAITING", "WORKING");
    transition(s2, "n1-fix1", "WORKING", "FAILED", { failure_phase: "validation", failure_reason: "still failing" });
    s2.close();

    const rem2File = join(rootDir, "rem2.json");
    writeFileSync(
      rem2File,
      JSON.stringify({ id: "n1-fix2", task_description: "fix 2", definition_of_done: "done" }),
      "utf8",
    );
    const rr2 = runCli([graphDir, "remediate", "n1-fix1", rem2File, "--class", "implementation"]);
    assert.equal(rr2.code, 1);
    assert.match(rr2.stderr, /rework depth|escalate/i);

    // escalate moves n1-fix1 -> NEEDS_HUMAN
    const re = runCli([graphDir, "escalate", "n1-fix1", "--class", "spec", "--reason", "DoD impossible"]);
    assert.equal(re.code, 0, re.stderr);

    const afterEsc = JSON.parse(readFileSync(join(graphDir, "graph.json"), "utf8"));
    assert.equal(afterEsc.nodes.find((n: { id: string }) => n.id === "n1-fix1").state, "NEEDS_HUMAN");
  });
});

test("retry puts a crash-failed node back and log prints harness events", () => {
  withGraph((graphDir) => {
    const draft = join(graphDir, "draft.json");
    writeFileSync(draft, JSON.stringify({ nodes: [{ id: "a", task_description: "Change the Android screen", definition_of_done: "Typecheck" }] }));
    const applied = runCli([graphDir, "apply", draft]);
    assert.equal(applied.code, 0, applied.stderr);
    assert.match(applied.stderr, /note: .*mobile-qa/);

    const store = open(graphDir);
    patchMeta(store, { status: "RUNNING" });
    transition(store, "a", "WAITING", "WORKING");
    transition(store, "a", "WORKING", "FAILED", { failure_phase: "crash", failed_from: "WORKING" });
    store.close();

    // a live harness that predates this CLI's code must be restarted first
    const s1 = open(graphDir);
    patchMeta(s1, { harness_pid: process.pid, harness_version: null });
    s1.close();
    const refused = runCli([graphDir, "retry", "a"]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /different graph extension code.*Restart/s);
    const s1b = open(graphDir);
    assert.equal(load(s1b).nodes[0].state, "FAILED");
    patchMeta(s1b, { harness_pid: null });
    s1b.close();

    assert.equal(runCli([graphDir, "retry", "a", "--work-model", "nope"]).code, 1);
    const retried = runCli([graphDir, "retry", "a", "--work-model", "velox/radagast"]);
    assert.equal(retried.code, 0, retried.stderr);
    assert.match(retried.stdout, /WAITING again/);
    const s2 = open(graphDir);
    assert.equal(load(s2).nodes[0].work_model, "velox/radagast");
    s2.close();

    assert.match(runCli([graphDir, "log"]).stdout, /no harness events/);
    writeFileSync(join(graphDir, "events.jsonl"), JSON.stringify({ ts: "2026-01-01T10:00:00.000Z", type: "launch", node: "a", role: "work" }) + "\n");
    assert.match(runCli([graphDir, "log", "--tail", "5"]).stdout, /10:00:00 launch\s+a\s+role="work"/);
  });
});

test("accept takes a NEEDS_HUMAN node's commit as DONE, logs the reason, and refuses a node with no commit", () => {
  withGraph((graphDir) => {
    const draft = join(graphDir, "draft.json");
    writeFileSync(draft, JSON.stringify({
      settings: { baseline_checks: ["npm run lint"] },
      nodes: [
        { id: "a", task_description: "t", definition_of_done: "d" },
        { id: "b", input_node_ids: ["a"], task_description: "t", definition_of_done: "d" },
      ],
    }));
    assert.equal(runCli([graphDir, "apply", draft]).code, 0);
    writeFileSync(draft, JSON.stringify({ settings: { baseline_checks: [""] }, nodes: [{ id: "a", task_description: "t", definition_of_done: "d" }] }));
    assert.match(runCli([graphDir, "apply", draft]).stderr, /baseline_checks must be an array of non-empty shell commands/);

    const store = open(graphDir);
    assert.deepEqual(load(store).meta.baseline_checks, ["npm run lint"]);
    patchMeta(store, { status: "RUNNING" });
    transition(store, "a", "WAITING", "WORKING");
    transition(store, "a", "WORKING", "NEEDS_HUMAN", { failure_phase: "blocked", failure_reason: "DoD 5 cannot be met here" });
    store.close();

    assert.match(runCli([graphDir, "accept", "a"]).stderr, /requires --reason/);
    assert.match(runCli([graphDir, "accept", "a", "--reason", "ok"]).stderr, /no commit to accept/);
    assert.match(runCli([graphDir, "accept", "b", "--reason", "ok"]).stderr, /FAILED or NEEDS_HUMAN/);

    const s2 = open(graphDir);
    patchNode(s2, "a", { commit_sha: "abc123" });
    s2.close();
    const accepted = runCli([graphDir, "accept", "a", "--reason", "user: item 5 moves to a follow-up"]);
    assert.equal(accepted.code, 0, accepted.stderr);
    const s3 = open(graphDir);
    const a = load(s3).nodes[0];
    s3.close();
    assert.equal(a.state, "DONE");
    assert.equal(a.failure_reason, "DoD 5 cannot be met here");
    assert.match(runCli([graphDir, "log"]).stdout, /accepted\s+a\s+reason="user: item 5 moves to a follow-up"/);
  });
});

test("a blocker settled without the user needs a recorded decision, as does a DoD change on a started graph", () => {
  withGraph((graphDir) => {
    const draft = join(graphDir, "draft.json");
    writeFileSync(draft, JSON.stringify({
      nodes: [
        { id: "a", task_description: "t", definition_of_done: "d" },
        { id: "b", input_node_ids: ["a"], task_description: "t", definition_of_done: "d" },
      ],
    }));
    assert.equal(runCli([graphDir, "apply", draft]).code, 0);
    // while planning, a DoD change is just planning
    assert.equal(runCli([graphDir, "update-node", "b", "--dod", "d0"]).code, 0);

    const store = open(graphDir);
    patchMeta(store, { status: "RUNNING" });
    transition(store, "a", "WAITING", "WORKING");
    transition(store, "a", "WORKING", "FAILED", { failure_phase: "blocked", failure_reason: "example contradicts formula" });
    store.close();

    const fix = ["remediate", "a", "--id", "a-fix1", "--task", "use the formula", "--dod", "d"];
    assert.match(runCli([graphDir, ...fix, "--class", "spec"]).stderr, /requires --decision/);
    assert.match(runCli([graphDir, ...fix]).stderr, /requires --decision/);
    assert.equal(runCli([graphDir, ...fix, "--class", "spec", "--decision", "the formula wins over the example"]).code, 0);

    assert.match(runCli([graphDir, "update-node", "b", "--dod", "d2"]).stderr, /requires --decision/);
    assert.equal(runCli([graphDir, "update-node", "b", "--task", "t2"]).code, 0);
    assert.equal(runCli([graphDir, "update-node", "b", "--dod", "d2", "--decision", "item 2 moves to the sink"]).code, 0);

    const log = runCli([graphDir, "log", "--json"]).stdout;
    assert.match(log, /"type":"decision","node":"a","decision":"the formula wins over the example","remediation":"a-fix1"/);
    assert.match(log, /"type":"decision","node":"b","decision":"item 2 moves to the sink","dod_changed":true/);
  });
});
