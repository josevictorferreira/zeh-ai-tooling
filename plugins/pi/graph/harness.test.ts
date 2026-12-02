import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GraphHarness,
  readSessionUsage,
  type AgentSnapshot,
  type GraphRunner,
  type LaunchAgentRequest,
  type UsageTotals,
} from "./harness.ts";
import {
  applyGraph,
  escalate,
  init,
  load,
  patchMeta,
  remediate,
  type GraphDraft,
  type NodeRecord,
} from "./store.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

interface RepoFixture {
  repoDir: string;
  graphDir: string;
  baseSha: string;
  cleanup(): void;
}

function makeFixture(draft: GraphDraft, opts?: { maxReworkDepth?: number; maxParallel?: number }): RepoFixture {
  const repoDir = mkdtempSync(join(tmpdir(), "pi-graph-harness-"));
  git(repoDir, ["init", "-q", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "shared.txt"), "base\n", "utf8");
  git(repoDir, ["add", "shared.txt"]);
  git(repoDir, ["commit", "-q", "-m", "initial"]);
  const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

  const graphDir = join(repoDir, ".agents", "graphs", "0001-test");
  const store = init(graphDir, {
    id: "0001-test",
    goal: "Test graph harness",
    maxParallel: opts?.maxParallel ?? 4,
    maxReworkDepth: opts?.maxReworkDepth ?? 2,
  });
  applyGraph(store, draft);
  patchMeta(store, {
    status: "RUNNING",
    base_branch: "main",
    base_sha: baseSha,
    approved_at: new Date().toISOString(),
  });
  store.close();

  return {
    repoDir,
    graphDir,
    baseSha,
    cleanup() {
      rmSync(repoDir, { recursive: true, force: true });
    },
  };
}

interface FakeTask {
  id: string;
  req: LaunchAgentRequest;
  snapshot: AgentSnapshot;
  closed: boolean;
  usage: UsageTotals;
}

class FakeRunner implements GraphRunner {
  seq = 0;
  tasks = new Map<string, FakeTask>();
  launches: LaunchAgentRequest[] = [];
  onLaunch: (req: LaunchAgentRequest, task: FakeTask) => void;

  constructor(onLaunch: (req: LaunchAgentRequest, task: FakeTask) => void) {
    this.onLaunch = onLaunch;
  }

  async launch(req: LaunchAgentRequest) {
    const id = "task-" + ++this.seq;
    this.launches.push(req);
    const task: FakeTask = {
      id,
      req,
      closed: false,
      usage: { inputTokens: 100, outputTokens: 50, cost: 0.005 },
      snapshot: {
        status: "running",
        turns: 0,
        model: req.model ?? "fake/model",
        sessionFile: "/fake/" + id + ".jsonl",
        paneAlive: true,
      },
    };
    this.tasks.set(id, task);
    this.onLaunch(req, task);
    return { taskId: id, model: task.snapshot.model, sessionFile: task.snapshot.sessionFile };
  }

  async poll(taskId: string) {
    return this.tasks.get(taskId)?.snapshot;
  }

  async close(taskId: string) {
    const t = this.tasks.get(taskId);
    if (t) {
      t.closed = true;
      t.snapshot.status = "closed";
      t.snapshot.paneAlive = false;
    }
  }

  async readUsage(sessionFile: string) {
    for (const t of this.tasks.values()) {
      if (t.snapshot.sessionFile === sessionFile) return t.usage;
    }
    return undefined;
  }
}

function commitFile(cwd: string, name: string, content: string, msg: string): void {
  writeFileSync(join(cwd, name), content, "utf8");
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", msg]);
}

function extractHandoffPath(prompt: string): string | undefined {
  const m = prompt.match(/`([^`]+handoff\.md)`/);
  return m?.[1];
}

test("happy path diamond DAG runs parallel branches, merges, validates, fast-forwards main, and sums usage", async () => {
  const fx = makeFixture(
    {
      nodes: [
        { id: "a", task_description: "Build A", definition_of_done: "a.txt exists" },
        { id: "b", input_node_ids: ["a"], task_description: "Build B", definition_of_done: "b.txt exists" },
        { id: "c", input_node_ids: ["a"], task_description: "Build C", definition_of_done: "c.txt exists" },
        { id: "d", input_node_ids: ["b", "c"], task_description: "Build D", definition_of_done: "d.txt exists" },
      ],
    },
    { maxParallel: 2 },
  );

  try {
    let maxConcurrentWork = 0;
    const activeTasks = new Set<string>();

    const runner = new FakeRunner((req, task) => {
      activeTasks.add(task.id);
      if (activeTasks.size > maxConcurrentWork) maxConcurrentWork = activeTasks.size;

      if (req.type === "builder") {
        const nodeId = req.title.replace(/^work:/, "");
        commitFile(req.cwd, nodeId + ".txt", "content-" + nodeId + "\n", "add " + nodeId);
        const hp = extractHandoffPath(req.prompt);
        if (hp) writeFileSync(hp, "Handoff for " + nodeId, "utf8");
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        task.snapshot.result = "Done " + nodeId;
      } else if (req.type === "validator") {
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        task.snapshot.result = "Looks great.\n\nVERDICT: PASS\n";
      }
      activeTasks.delete(task.id);
    });

    let doneEvent: { fastForwarded: boolean; resultSha: string } | undefined;
    const harness = new GraphHarness({
      repoDir: fx.repoDir,
      graphDir: fx.graphDir,
      cliPath: "/fake/cli.ts",
      runner,
      callbacks: {
        onDone: ({ mergeResult }) => {
          doneEvent = { fastForwarded: mergeResult.fastForwarded, resultSha: mergeResult.resultSha };
        },
      },
    });

    for (let i = 0; i < 20; i++) {
      await harness.step();
      if (doneEvent) break;
    }

    assert.ok(doneEvent, "expected graph to reach DONE");
    assert.equal(doneEvent.fastForwarded, true);
    assert.equal(git(fx.repoDir, ["rev-parse", "main"]), doneEvent.resultSha);
    assert.equal(readFileSync(join(fx.repoDir, "a.txt"), "utf8"), "content-a\n");
    assert.equal(readFileSync(join(fx.repoDir, "b.txt"), "utf8"), "content-b\n");
    assert.equal(readFileSync(join(fx.repoDir, "c.txt"), "utf8"), "content-c\n");
    assert.equal(readFileSync(join(fx.repoDir, "d.txt"), "utf8"), "content-d\n");

    const snap = load(harness.store);
    assert.equal(snap.meta.status, "DONE");
    assert.equal(snap.meta.result_sha, doneEvent.resultSha);
    for (const n of snap.nodes) {
      assert.equal(n.state, "DONE");
      assert.equal(n.input_tokens, 200); // work (100) + validation (100)
      assert.equal(n.output_tokens, 100);
      assert.ok(Math.abs(n.estimated_cost - 0.01) < 1e-9);
      assert.equal(existsSync(n.worktree_path!), false);
    }
    harness.close();
  } finally {
    fx.cleanup();
  }
});

test("conflicting merge spawns merge-resolver then proceeds to builder and validator", async () => {
  const fx = makeFixture({
    nodes: [
      { id: "left", task_description: "Edit shared left", definition_of_done: "ok" },
      { id: "right", task_description: "Edit shared right", definition_of_done: "ok" },
      { id: "join", input_node_ids: ["left", "right"], task_description: "Join", definition_of_done: "ok" },
    ],
  });

  try {
    let sawMergeResolver = false;
    const runner = new FakeRunner((req, task) => {
      if (req.type === "merge-resolver") {
        sawMergeResolver = true;
        writeFileSync(join(req.cwd, "shared.txt"), "left+right\n", "utf8");
        git(req.cwd, ["add", "shared.txt"]);
        git(req.cwd, ["commit", "-q", "--no-edit"]);
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        task.snapshot.result = "Resolved conflict.";
      } else if (req.type === "builder") {
        const nodeId = req.title.replace(/^work:/, "");
        if (nodeId === "left") commitFile(req.cwd, "shared.txt", "left\n", "left edit");
        else if (nodeId === "right") commitFile(req.cwd, "shared.txt", "right\n", "right edit");
        else commitFile(req.cwd, "join.txt", "joined\n", "join edit");
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        task.snapshot.result = "ok";
      } else if (req.type === "validator") {
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        task.snapshot.result = "VERDICT: PASS";
      }
    });

    let done = false;
    const harness = new GraphHarness({
      repoDir: fx.repoDir,
      graphDir: fx.graphDir,
      cliPath: "/fake/cli.ts",
      runner,
      callbacks: { onDone: () => { done = true; } },
    });

    for (let i = 0; i < 20 && !done; i++) await harness.step();

    assert.equal(sawMergeResolver, true);
    assert.equal(done, true);
    assert.equal(readFileSync(join(fx.repoDir, "shared.txt"), "utf8"), "left+right\n");
    const joinNode = load(harness.store).nodes.find((n) => n.id === "join")!;
    assert.equal(joinNode.sessions.map((s) => s.role).join(","), "merge,work,validation");
    harness.close();
  } finally {
    fx.cleanup();
  }
});

test("validation FAIL -> re-planner remediate -> pass; depth limit -> escalate -> blocked -> human remediate -> DONE", async () => {
  const fx = makeFixture(
    {
      nodes: [
        { id: "n1", task_description: "Build n1", definition_of_done: "passes" },
        { id: "n2", input_node_ids: ["n1"], task_description: "Build n2", definition_of_done: "passes" },
      ],
    },
    { maxReworkDepth: 1 },
  );

  try {
    const failures: Array<{ node: NodeRecord; prompt: string }> = [];
    let blockedCount = 0;
    let done = false;

    const runner = new FakeRunner((req, task) => {
      const nodeId = req.title.split(":")[1];
      if (req.type === "builder") {
        commitFile(req.cwd, nodeId + ".txt", nodeId + "\n", "commit " + nodeId);
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        task.snapshot.result = "built " + nodeId;
      } else if (req.type === "validator") {
        task.snapshot.status = "idle";
        task.snapshot.turns = 1;
        // Fail n1 and n1-fix1; pass n1-fix2 and n2
        if (nodeId === "n1" || nodeId === "n1-fix1") {
          task.snapshot.result = "Test failed.\n\nVERDICT: FAIL\nMissing edge case.";
        } else {
          task.snapshot.result = "All checks green.\n\nVERDICT: PASS\n";
        }
      }
    });

    const harness = new GraphHarness({
      repoDir: fx.repoDir,
      graphDir: fx.graphDir,
      cliPath: "/fake/cli.ts",
      runner,
      callbacks: {
        onFailure: (ev) => failures.push(ev),
        onBlocked: () => { blockedCount++; },
        onDone: () => { done = true; },
      },
    });

    // Run until n1 fails
    for (let i = 0; i < 6 && failures.length === 0; i++) await harness.step();
    assert.equal(failures.length, 1);
    assert.equal(failures[0].node.id, "n1");
    assert.equal(failures[0].node.failure_phase, "validation");

    // Re-planner remediates n1 -> n1-fix1 (depth 1 == max 1)
    remediate(harness.store, "n1", {
      id: "n1-fix1",
      task_description: "Fix n1 attempt 1",
      definition_of_done: "passes",
    });

    // Run until n1-fix1 fails (at depth limit)
    for (let i = 0; i < 6 && failures.length < 2; i++) await harness.step();
    assert.equal(failures.length, 2);
    assert.equal(failures[1].node.id, "n1-fix1");
    assert.match(failures[1].prompt, /rework depth limit/i);

    // Re-planner escalates n1-fix1 -> NEEDS_HUMAN
    escalate(harness.store, "n1-fix1", { failureClass: "implementation", reason: "depth limit hit" });
    await harness.step();
    assert.equal(blockedCount, 1);
    // Repeated step while still blocked does not spam onBlocked
    await harness.step();
    assert.equal(blockedCount, 1);

    // Human remediates with --human (resets depth to 0)
    remediate(
      harness.store,
      "n1-fix1",
      { id: "n1-fix2", task_description: "Human guided fix", definition_of_done: "passes" },
      { human: true },
    );

    // Harness automatically picks up n1-fix2 -> passes -> n2 -> passes -> DONE
    for (let i = 0; i < 15 && !done; i++) await harness.step();
    assert.equal(done, true);
    assert.equal(load(harness.store).meta.status, "DONE");
    harness.close();
  } finally {
    fx.cleanup();
  }
});

test("builder without commit fails with failure_phase='work'", async () => {
  const fx = makeFixture({
    nodes: [{ id: "n1", task_description: "Do nothing", definition_of_done: "ok" }],
  });
  try {
    const runner = new FakeRunner((_req, task) => {
      // Does NOT commit anything
      task.snapshot.status = "idle";
      task.snapshot.turns = 1;
      task.snapshot.result = "forgot to commit";
    });
    const harness = new GraphHarness({
      repoDir: fx.repoDir,
      graphDir: fx.graphDir,
      cliPath: "/fake/cli.ts",
      runner,
    });
    await harness.step(); // launches work
    await harness.step(); // detects missing commit -> FAILED
    const n1 = load(harness.store).nodes[0];
    assert.equal(n1.state, "FAILED");
    assert.equal(n1.failure_phase, "work");
    assert.match(n1.failure_reason ?? "", /no new commit/i);
    harness.close();
  } finally {
    fx.cleanup();
  }
});

test("subagent crash respawns twice then fails with failure_phase='crash'", async () => {
  const fx = makeFixture({
    nodes: [{ id: "n1", task_description: "Crashy", definition_of_done: "ok" }],
  });
  try {
    const runner = new FakeRunner((_req, task) => {
      task.snapshot.status = "exited";
      task.snapshot.paneAlive = false;
    });
    const harness = new GraphHarness({
      repoDir: fx.repoDir,
      graphDir: fx.graphDir,
      cliPath: "/fake/cli.ts",
      runner,
    });

    await harness.step(); // launch #1
    await harness.step(); // crash #1 -> respawn #1 (respawns=1)
    assert.equal(load(harness.store).nodes[0].respawns, 1);
    assert.equal(load(harness.store).nodes[0].state, "WORKING");

    await harness.step(); // crash #2 -> respawn #2 (respawns=2)
    assert.equal(load(harness.store).nodes[0].respawns, 2);
    assert.equal(load(harness.store).nodes[0].state, "WORKING");

    await harness.step(); // crash #3 -> FAILED (failure_phase='crash')
    const n1 = load(harness.store).nodes[0];
    assert.equal(n1.state, "FAILED");
    assert.equal(n1.failure_phase, "crash");
    assert.equal(runner.launches.length, 3);
    harness.close();
  } finally {
    fx.cleanup();
  }
});

test("node exceeding node_timeout_min is closed and failed", async () => {
  const fx = makeFixture({
    settings: { node_timeout_min: 10 },
    nodes: [{ id: "n1", task_description: "Slow", definition_of_done: "ok" }],
  });
  try {
    let clockMs = Date.parse("2026-12-02T00:00:00Z");
    const runner = new FakeRunner(() => {
      // stays running forever
    });
    const harness = new GraphHarness({
      repoDir: fx.repoDir,
      graphDir: fx.graphDir,
      cliPath: "/fake/cli.ts",
      runner,
      now: () => clockMs,
    });
    await harness.step(); // launches n1 at T=0
    clockMs += 5 * 60_000;
    await harness.step(); // still within 10m
    assert.equal(load(harness.store).nodes[0].state, "WORKING");

    clockMs += 6 * 60_000; // now at 11m > 10m
    await harness.step();
    const n1 = load(harness.store).nodes[0];
    assert.equal(n1.state, "FAILED");
    assert.match(n1.failure_reason ?? "", /timed out/i);
    assert.equal([...runner.tasks.values()][0].closed, true);
    harness.close();
  } finally {
    fx.cleanup();
  }
});

test("readSessionUsage sums assistant message usage from Pi session JSONL", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-usage-"));
  try {
    const file = join(dir, "session.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", id: "abc" }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 1000, cacheRead: 200, cacheWrite: 50, output: 120, cost: { total: 0.012 } },
          },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 500, output: 80, cost: { total: 0.008 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const totals = readSessionUsage(file);
    assert.deepEqual(totals, { inputTokens: 1750, outputTokens: 200, cost: 0.02 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
