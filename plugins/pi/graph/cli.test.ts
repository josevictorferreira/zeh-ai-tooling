import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { init, load, open, patchMeta, transition } from "./store.ts";

const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

function runCli(graphDir: string, args: string[]) {
  const res = spawnSync(process.execPath, [CLI_PATH, "--graph", graphDir, ...args], {
    encoding: "utf8",
  });
  return {
    code: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function withGraphDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-cli-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cli apply validates, writes DB + plan.md, is idempotent, and rejects bad drafts", () => {
  withGraphDir((dir) => {
    const store = init(dir, { id: "0001-cli", goal: "Test CLI", maxReworkDepth: 1 });
    store.close();

    const draftPath = join(dir, "draft.json");
    writeFileSync(
      draftPath,
      JSON.stringify({
        settings: { max_parallel: 2 },
        nodes: [
          {
            id: "a",
            task_description: "Build A",
            definition_of_done: "A works",
            work_agent: "worker",
            validator_agent: "explorer",
          },
          {
            id: "b",
            input_node_ids: ["a"],
            task_description: "Build B",
            definition_of_done: "B works",
            work_agent: "worker",
            validator_agent: "explorer",
          },
        ],
      }),
      "utf8",
    );

    const r1 = runCli(dir, ["apply", draftPath]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.match(r1.stdout, /0001-cli/);
    assert.ok(existsSync(join(dir, "plan.md")));
    assert.match(readFileSync(join(dir, "plan.md"), "utf8"), /```mermaid/);

    // Idempotent repeat
    const r2 = runCli(dir, ["apply", draftPath]);
    assert.equal(r2.code, 0, r2.stderr);

    // Invalid draft (unknown agent + cycle)
    const badPath = join(dir, "bad.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        nodes: [
          { id: "x", input_node_ids: ["y"], task_description: "t", definition_of_done: "d", work_agent: "no-such-agent" },
          { id: "y", input_node_ids: ["x"], task_description: "t", definition_of_done: "d", work_agent: "worker", validator_agent: "explorer" },
        ],
      }),
      "utf8",
    );
    const bad = runCli(dir, ["apply", badPath]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /cycle/i);
    assert.match(bad.stderr, /no-such-agent/);
  });
});

test("cli status, inspect, update-node, remediate, and escalate work end-to-end", () => {
  withGraphDir((dir) => {
    const s = init(dir, { id: "0001-e2e", goal: "End to end CLI", maxReworkDepth: 1 });
    s.close();

    const draftPath = join(dir, "draft.json");
    writeFileSync(
      draftPath,
      JSON.stringify({
        nodes: [
          { id: "n1", task_description: "First", definition_of_done: "Done 1", work_agent: "worker", validator_agent: "explorer" },
          { id: "n2", input_node_ids: ["n1"], task_description: "Second", definition_of_done: "Done 2", work_agent: "worker", validator_agent: "explorer" },
        ],
      }),
      "utf8",
    );
    assert.equal(runCli(dir, ["apply", draftPath]).code, 0);

    // status ASCII and --json
    const stAscii = runCli(dir, ["status"]);
    assert.equal(stAscii.code, 0, stAscii.stderr);
    assert.match(stAscii.stdout, /n1/);
    assert.match(stAscii.stdout, /n2/);

    const stJson = runCli(dir, ["status", "--json"]);
    assert.equal(stJson.code, 0, stJson.stderr);
    const parsed = JSON.parse(stJson.stdout);
    assert.equal(parsed.meta.id, "0001-e2e");
    assert.equal(parsed.nodes.length, 2);

    // update-node on WAITING node
    const taskFile = join(dir, "new-task.md");
    const dodFile = join(dir, "new-dod.md");
    writeFileSync(taskFile, "Updated second task", "utf8");
    writeFileSync(dodFile, "Updated DoD 2", "utf8");
    const upd = runCli(dir, ["update-node", "n2", "--task-file", taskFile, "--dod-file", dodFile]);
    assert.equal(upd.code, 0, upd.stderr);

    // Move to RUNNING, fail n1, write handoff + verdict
    const store = open(dir);
    patchMeta(store, { status: "RUNNING" });
    const nodeDir = join(dir, "nodes", "n1");
    mkdirSync(nodeDir, { recursive: true });
    const handoffPath = join(nodeDir, "handoff.md");
    const verdictPath = join(nodeDir, "verdict.md");
    writeFileSync(handoffPath, "Built n1 with caveat X.", "utf8");
    writeFileSync(verdictPath, "VERDICT: FAIL\nMissing edge case test.", "utf8");
    transition(store, "n1", "WAITING", "WORKING", { handoff_path: handoffPath });
    transition(store, "n1", "WORKING", "VALIDATING", { verdict_path: verdictPath });
    transition(store, "n1", "VALIDATING", "FAILED", { failure_phase: "validation", failure_reason: "Missing edge case test." });
    store.close();

    // update-node rejected on non-WAITING node
    const badUpd = runCli(dir, ["update-node", "n1", "--task-file", taskFile]);
    assert.notEqual(badUpd.code, 0);
    assert.match(badUpd.stderr, /WAITING/);

    // inspect shows node + handoff + verdict
    const insp = runCli(dir, ["inspect", "n1"]);
    assert.equal(insp.code, 0, insp.stderr);
    assert.match(insp.stdout, /Built n1 with caveat X/);
    assert.match(insp.stdout, /Missing edge case test/);

    // remediate n1 -> n1-fix1
    const remTask = join(dir, "rem-task.md");
    const remDod = join(dir, "rem-dod.md");
    writeFileSync(remTask, "Fix n1 edge case", "utf8");
    writeFileSync(remDod, "Edge case test passes", "utf8");
    const rem1 = runCli(dir, [
      "remediate",
      "n1",
      "--id",
      "n1-fix1",
      "--task-file",
      remTask,
      "--dod-file",
      remDod,
      "--class",
      "implementation",
    ]);
    assert.equal(rem1.code, 0, rem1.stderr);

    // Idempotent repeat of remediate
    const rem1Again = runCli(dir, [
      "remediate",
      "n1",
      "--id",
      "n1-fix1",
      "--task-file",
      remTask,
      "--dod-file",
      remDod,
      "--class",
      "implementation",
    ]);
    assert.equal(rem1Again.code, 0, rem1Again.stderr);

    // Fail n1-fix1 (at depth 1 == max 1): remediate refused without --human
    const store2 = open(dir);
    transition(store2, "n1-fix1", "WAITING", "WORKING");
    transition(store2, "n1-fix1", "WORKING", "FAILED", { failure_phase: "work", failure_reason: "stuck" });
    store2.close();

    const remOverLimit = runCli(dir, [
      "remediate",
      "n1-fix1",
      "--id",
      "n1-fix2",
      "--task-file",
      remTask,
      "--dod-file",
      remDod,
    ]);
    assert.notEqual(remOverLimit.code, 0);
    assert.match(remOverLimit.stderr, /escalate/i);

    // escalate n1-fix1 -> NEEDS_HUMAN
    const esc = runCli(dir, ["escalate", "n1-fix1", "--class", "spec", "--reason", "Requirements conflict"]);
    assert.equal(esc.code, 0, esc.stderr);

    // Idempotent escalate
    const escAgain = runCli(dir, ["escalate", "n1-fix1", "--class", "spec", "--reason", "Requirements conflict"]);
    assert.equal(escAgain.code, 0, escAgain.stderr);

    // remediate --human resets depth to 0
    const remHuman = runCli(dir, [
      "remediate",
      "n1-fix1",
      "--id",
      "n1-fix2",
      "--task-file",
      remTask,
      "--dod-file",
      remDod,
      "--human",
    ]);
    assert.equal(remHuman.code, 0, remHuman.stderr);

    const store3 = open(dir);
    try {
      const snap = load(store3);
      const fix2 = snap.nodes.find((n) => n.id === "n1-fix2")!;
      assert.equal(fix2.rework_depth, 0);
      assert.deepEqual(snap.nodes.find((n) => n.id === "n2")?.input_node_ids, ["n1-fix2"]);
    } finally {
      store3.close();
    }
  });
});
