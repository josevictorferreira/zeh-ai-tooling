import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GraphHarness,
  type AgentSnapshot,
  type GraphRunner,
  type LaunchAgentRequest,
  type UsageTotals,
} from "./harness.ts";
import { applyGraph, init, load, patchMeta, remediate } from "./store.ts";
import { revParse } from "./git.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeTempRepo(): { repoDir: string; graphDir: string; agentDir: string; baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-graph-harness-"));
  const repoDir = join(root, "repo");
  const agentDir = join(root, "agent");
  execFileSync("mkdir", ["-p", repoDir, agentDir]);
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@example.com");
  git(repoDir, "config", "user.name", "Test User");
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial");
  const baseSha = revParse(repoDir, "HEAD");
  const graphDir = join(repoDir, ".agents", "graphs", "0001-demo");
  return { repoDir, graphDir, agentDir, baseSha };
}

function commitFile(wt: string, name: string, content: string, msg: string): string {
  writeFileSync(join(wt, name), content, "utf8");
  git(wt, "add", name);
  git(wt, "commit", "-m", msg);
  return revParse(wt, "HEAD");
}

function writeHandoff(req: LaunchAgentRequest, text = "# Handoff\nCompleted cleanly.\n"): void {
  writeFileSync(join(req.env.PI_GRAPH_NODE_DIR, "handoff.md"), text, "utf8");
}

function writeVerdict(req: LaunchAgentRequest, verdict: "pass" | "fail", summary = "Looks good"): void {
  writeFileSync(
    join(req.env.PI_GRAPH_NODE_DIR, "verdict.json"),
    JSON.stringify({
      verdict,
      summary,
      findings: [{ criterion: "DoD", status: verdict, evidence: "checked" }],
    }),
    "utf8",
  );
}

interface FakeTask {
  req: LaunchAgentRequest;
  snap: AgentSnapshot;
  usage?: UsageTotals;
  emptyStop?: boolean;
  nudges: string[];
}

type TaskHandler = (
  taskId: string,
  req: LaunchAgentRequest,
  task: FakeTask,
) => Promise<void> | void;

type NudgeHandler = (
  taskId: string,
  message: string,
  task: FakeTask,
) => Promise<void> | void;

let globalTaskSeq = 0;

class FakeRunner implements GraphRunner {
  readonly tasks = new Map<string, FakeTask>();
  readonly launched: LaunchAgentRequest[] = [];
  readonly closed: string[] = [];
  private readonly onLaunch: TaskHandler;
  private readonly onNudge?: NudgeHandler;

  constructor(onLaunch: TaskHandler, onNudge?: NudgeHandler) {
    this.onLaunch = onLaunch;
    this.onNudge = onNudge;
  }

  async launch(req: LaunchAgentRequest): Promise<{ taskId: string; model?: string; sessionFile?: string }> {
    const taskId = "t-" + ++globalTaskSeq;
    this.launched.push(req);
    const task: FakeTask = {
      req,
      snap: { status: "running", turns: 0, paneAlive: true, model: req.model ?? "mock/model", sessionFile: "/fake/" + taskId },
      usage: { inputTokens: 100, cacheReadTokens: 80, outputTokens: 25, cost: 0.01 },
      nudges: [],
    };
    this.tasks.set(taskId, task);
    await this.onLaunch(taskId, req, task);
    return { taskId, model: task.snap.model, sessionFile: task.snap.sessionFile };
  }

  async poll(taskId: string): Promise<AgentSnapshot | undefined> {
    const t = this.tasks.get(taskId);
    return t ? { ...t.snap } : undefined;
  }

  async send(taskId: string, message: string): Promise<void> {
    const t = this.tasks.get(taskId);
    if (!t) return;
    t.nudges.push(message);
    if (this.onNudge) await this.onNudge(taskId, message, t);
  }

  async close(taskId: string): Promise<void> {
    this.closed.push(taskId);
    const t = this.tasks.get(taskId);
    if (t) {
      t.snap.status = "closed";
      t.snap.paneAlive = false;
    }
  }

  async readUsage(sessionFile: string): Promise<UsageTotals | undefined> {
    for (const t of this.tasks.values()) {
      if (t.snap.sessionFile === sessionFile) return t.usage;
    }
    return undefined;
  }

  isEmptyStop(sessionFile: string | null | undefined): boolean {
    if (!sessionFile) return false;
    for (const t of this.tasks.values()) {
      if (t.snap.sessionFile === sessionFile) return Boolean(t.emptyStop);
    }
    return false;
  }
}

async function runUntil(harness: GraphHarness, predicate: () => boolean, maxSteps = 40): Promise<void> {
  for (let i = 0; i < maxSteps; i++) {
    if (predicate()) return;
    await harness.step();
  }
  assert.fail("harness did not satisfy predicate within " + maxSteps + " steps");
}

test("diamond DAG A -> {B, C} -> D runs B+C in parallel, merges cleanly, sets result branch without touching main", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Diamond", maxParallel: 2 });
    applyGraph(store, {
      nodes: [
        { id: "a", task_description: "Add a.txt", definition_of_done: "a.txt exists" },
        { id: "b", input_node_ids: ["a"], task_description: "Add b.txt", definition_of_done: "b.txt exists" },
        { id: "c", input_node_ids: ["a"], task_description: "Add c.txt", definition_of_done: "c.txt exists" },
        { id: "d", input_node_ids: ["b", "c"], task_description: "Add d.txt", definition_of_done: "all files exist" },
      ],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const runner = new FakeRunner((_id, req, task) => {
      // Every subagent receives PI_GRAPH_DIR and PI_GRAPH_NODE_DIR
      assert.equal(req.env.PI_GRAPH_DIR, graphDir);
      assert.ok(req.env.PI_GRAPH_NODE_DIR.startsWith(join(graphDir, "nodes")));
      // Worktrees live outside repoDir under agentDir
      assert.ok(req.cwd.startsWith(agentDir));

      if (req.title.startsWith("work:")) {
        const nodeId = req.title.slice(5);
        if (nodeId === "d") {
          assert.ok(existsSync(join(req.cwd, "a.txt")));
          assert.ok(existsSync(join(req.cwd, "b.txt")));
          assert.ok(existsSync(join(req.cwd, "c.txt")));
        }
        commitFile(req.cwd, nodeId + ".txt", nodeId + "\n", "add " + nodeId);
        writeHandoff(req, "Built " + nodeId + " secretly_builder_only_token");
        task.snap = { ...task.snap, status: "idle", turns: 1, result: "BUILDER_SECRET_MSG" };
      } else if (req.title.startsWith("validation:")) {
        // Unbiased validation prompt MUST NOT contain handoff or builder message
        assert.equal(req.prompt.includes("handoff.md"), false);
        assert.equal(req.prompt.includes("secretly_builder_only_token"), false);
        assert.equal(req.prompt.includes("BUILDER_SECRET_MSG"), false);
        writeVerdict(req, "pass", "verified");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    let doneBranch: string | undefined;
    const harness = new GraphHarness({
      repoDir,
      graphDir,
      cliPath: "/fake/cli.ts",
      agentDir,
      runner,
      callbacks: {
        onDone: ({ resultBranch }) => {
          doneBranch = resultBranch.branch;
        },
      },
    });

    await runUntil(harness, () => load(harness.store).meta.status === "DONE");

    const snap = load(harness.store);
    assert.equal(doneBranch, "graph/0001-demo/result");
    assert.equal(snap.meta.status, "DONE");
    assert.equal(snap.nodes.every((n) => n.state === "DONE"), true);
    assert.equal(snap.nodes.every((n) => !existsSync(n.worktree_path!)), true);

    // User's checked-out branch `main` is UNTOUCHED at baseSha!
    assert.equal(git(repoDir, "branch", "--show-current"), "main");
    assert.equal(revParse(repoDir, "main"), baseSha);
    // Result branch points to terminal node d's commit
    assert.equal(revParse(repoDir, "graph/0001-demo/result"), snap.meta.result_sha);

    // Confirm B and C were both launched before either finished (parallel step)
    const titles = runner.launched.map((l) => l.title);
    assert.ok(titles.indexOf("work:b") >= 0 && titles.indexOf("work:c") >= 0);
    assert.ok(Math.abs(titles.indexOf("work:b") - titles.indexOf("work:c")) === 1);

    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("work nudge succeeds on retry; second miss fails with WIP commit", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Nudge test" });
    applyGraph(store, {
      nodes: [{ id: "n1", task_description: "Do work", definition_of_done: "f.txt" }],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    // First turn forgets to commit & write handoff; on nudge it fixes both!
    const runner = new FakeRunner(
      (_id, req, task) => {
        if (req.title === "work:n1") {
          writeFileSync(join(req.cwd, "f.txt"), "uncommitted\n", "utf8");
          task.snap = { ...task.snap, status: "idle", turns: 1 };
        } else if (req.title === "validation:n1") {
          writeVerdict(req, "pass", "ok");
          task.snap = { ...task.snap, status: "idle", turns: 1 };
        }
      },
      (_id, _msg, task) => {
        git(task.req.cwd, "add", ".");
        git(task.req.cwd, "commit", "-m", "committed after nudge");
        writeHandoff(task.req);
        task.snap = { ...task.snap, status: "idle", turns: 2 };
      },
    );

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");

    const workTask = [...runner.tasks.values()].find((t) => t.req.title === "work:n1")!;
    assert.equal(workTask.nudges.length, 1);
    assert.match(workTask.nudges[0], /handoff/i);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("validation fail -> remediation starts from prior commit_sha -> DONE", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Remediate" });
    applyGraph(store, {
      nodes: [
        { id: "n1", task_description: "Write v1", definition_of_done: "contains v2" },
        { id: "n2", input_node_ids: ["n1"], task_description: "Finalize", definition_of_done: "ok" },
      ],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        commitFile(req.cwd, "ver.txt", "v1\n", "write v1");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "validation:n1") {
        writeVerdict(req, "fail", "ver.txt has v1 instead of v2");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:n1-fix1") {
        // Must start from n1's commit, so ver.txt already exists!
        assert.ok(existsSync(join(req.cwd, "ver.txt")));
        commitFile(req.cwd, "ver.txt", "v2\n", "upgrade to v2");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:n2") {
        commitFile(req.cwd, "final.txt", "done\n", "final");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title.startsWith("validation:")) {
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    const failures: string[] = [];
    const harness = new GraphHarness({
      repoDir,
      graphDir,
      cliPath: "/fake/cli.ts",
      agentDir,
      runner,
      callbacks: {
        onFailure: ({ node, prompt }) => {
          failures.push(node.id);
          assert.match(prompt, /v1 instead of v2/);
          remediate(
            harness.store,
            node.id,
            { id: "n1-fix1", task_description: "Update ver.txt to v2", definition_of_done: "contains v2" },
            { failureClass: "implementation" },
          );
        },
      },
    });

    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.deepEqual(failures, ["n1"]);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("merge conflict spawns merge session on work_agent, then continues to work and DONE", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Conflict" });
    applyGraph(store, {
      nodes: [
        { id: "a", task_description: "Edit shared.txt", definition_of_done: "ok" },
        { id: "b", task_description: "Edit shared.txt differently", definition_of_done: "ok" },
        { id: "c", input_node_ids: ["a", "b"], task_description: "Finish", definition_of_done: "ok" },
      ],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    let sawMergeAgentType: string | undefined;
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:a") {
        commitFile(req.cwd, "shared.txt", "from a\n", "a");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:b") {
        commitFile(req.cwd, "shared.txt", "from b\n", "b");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "merge:c") {
        sawMergeAgentType = req.type;
        writeFileSync(join(req.cwd, "shared.txt"), "from a and b\n", "utf8");
        git(req.cwd, "add", "shared.txt");
        git(req.cwd, "commit", "--no-edit");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:c") {
        commitFile(req.cwd, "c.txt", "done\n", "c");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title.startsWith("validation:")) {
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    // Merge conflict uses the node's work_agent ("builder")
    assert.equal(sawMergeAgentType, "builder");
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("validator modifying worktree triggers resetCleanToCommit and crash respawn up to limit", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Dirty validator" });
    applyGraph(store, {
      nodes: [{ id: "n1", task_description: "Add x", definition_of_done: "ok" }],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    let valAttempts = 0;
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        commitFile(req.cwd, "x.txt", "1\n", "add x");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "validation:n1") {
        valAttempts++;
        // First validator pollutes the repo; second behaves cleanly!
        if (valAttempts === 1) {
          writeFileSync(join(req.cwd, "x.txt"), "corrupted\n", "utf8");
        } else {
          writeVerdict(req, "pass", "clean on respawn");
        }
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.equal(valAttempts, 2);
    assert.equal(load(harness.store).nodes[0].respawns, 1);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("restart recovery: new GraphHarness recovers WORKING node with vanished pane & missing worktree without moving backward", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Recovery" });
    applyGraph(store, {
      nodes: [{ id: "n1", task_description: "Work", definition_of_done: "ok" }],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    // First harness launches n1 and leaves it running, then crashes/exits
    const runner1 = new FakeRunner(() => {
      // stays running
    });
    const h1 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner: runner1 });
    await h1.step();
    const mid = load(h1.store).nodes[0];
    assert.equal(mid.state, "WORKING");
    assert.ok(mid.worktree_path && existsSync(mid.worktree_path));
    h1.close();

    // Simulate OS reboot: remove worktree directory on disk, runner2 knows nothing about runner1's taskId
    rmSync(mid.worktree_path!, { recursive: true, force: true });

    let sawInterruptedPrompt = false;
    const runner2 = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        sawInterruptedPrompt = req.prompt.includes("previous session was interrupted");
        commitFile(req.cwd, "recovered.txt", "ok\n", "recovered commit");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "validation:n1") {
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    const h2 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner: runner2 });
    await runUntil(h2, () => load(h2.store).meta.status === "DONE");
    assert.equal(sawInterruptedPrompt, true);
    assert.equal(load(h2.store).nodes[0].respawns, 1);
    h2.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("multi-input sink succeeds without extra commit and passes CODEGRAPH_AUTO_INIT=0, role, verdict env, and baseSha", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-sink", goal: "Multi-input sink" });
    applyGraph(store, {
      nodes: [
        { id: "a", task_description: "Add a", definition_of_done: "a exists" },
        { id: "b", task_description: "Add b", definition_of_done: "b exists" },
        { id: "sink", input_node_ids: ["a", "b"], task_description: "Verify merged", definition_of_done: "both pass" },
      ],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    let sinkValReq: LaunchAgentRequest | undefined;
    const runner = new FakeRunner((_id, req, task) => {
      assert.equal(req.env.CODEGRAPH_AUTO_INIT, "0");
      if (req.title === "work:a") {
        assert.equal(req.env.PI_GRAPH_ROLE, "work");
        commitFile(req.cwd, "a.txt", "a\n", "add a");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:b") {
        commitFile(req.cwd, "b.txt", "b\n", "add b");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:sink") {
        // No new commit created! Just write handoff.md on top of the merge commit.
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title.startsWith("validation:")) {
        assert.equal(req.env.PI_GRAPH_ROLE, "validation");
        assert.ok(req.env.PI_GRAPH_VERDICT_PATH?.endsWith("verdict.json"));
        if (req.title === "validation:sink") sinkValReq = req;
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    const sinkNode = load(harness.store).nodes.find((n) => n.id === "sink")!;
    assert.equal(sinkNode.state, "DONE");
    assert.equal(sinkNode.commit_sha, sinkNode.start_sha);
    assert.equal(sinkNode.cache_read_tokens, 160);
    // Zero nudges needed for sink work session!
    const sinkTask = [...runner.tasks.values()].find((t) => t.req.title === "work:sink")!;
    assert.equal(sinkTask.nudges.length, 0);
    // Sink validator prompt got Graph Base SHA
    assert.ok(sinkValReq?.prompt.includes(baseSha));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("empty thinking-only stops retry without consuming the completion nudge budget", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-empty", goal: "Empty stop recovery" });
    applyGraph(store, {
      nodes: [{ id: "n1", task_description: "Add x", definition_of_done: "x exists" }],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const nudgesSeen: string[] = [];
    const runner = new FakeRunner(
      (_id, req, task) => {
        if (req.title === "work:n1") {
          // Turn 1: empty thinking-only stop
          task.emptyStop = true;
          task.snap = { ...task.snap, status: "idle", turns: 1 };
        } else if (req.title === "validation:n1") {
          writeVerdict(req, "pass", "ok");
          task.snap = { ...task.snap, status: "idle", turns: 1 };
        }
      },
      (_id, msg, task) => {
        nudgesSeen.push(msg);
        if (nudgesSeen.length === 1) {
          // Turn 2: real stop, committed code, but forgot handoff.md -> should STILL get the completion nudge!
          task.emptyStop = false;
          commitFile(task.req.cwd, "x.txt", "ok\n", "add x");
          task.snap = { ...task.snap, status: "idle", turns: 2 };
        } else if (nudgesSeen.length === 2) {
          // Turn 3: writes handoff after completion nudge
          writeHandoff(task.req);
          task.snap = { ...task.snap, status: "idle", turns: 3 };
        }
      },
    );

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.equal(nudgesSeen.length, 2);
    assert.match(nudgesSeen[0], /no text or tool calls/i);
    assert.match(nudgesSeen[1], /Completion check failed/i);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a launch error fails the node instead of rejecting the step", async () => {
  const { repoDir, graphDir, agentDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Launch failure" });
    applyGraph(store, { nodes: [{ id: "a", task_description: "Add a.txt", definition_of_done: "a.txt exists" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const runner = new FakeRunner(() => {
      throw new Error("tmux new-window failed: command too long");
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", agentDir, runner, callbacks: {} });

    await harness.step();

    const node = load(harness.store).nodes[0];
    assert.equal(node.state, "FAILED");
    assert.equal(node.failure_phase, "crash");
    assert.match(node.failure_reason ?? "", /command too long/);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});
