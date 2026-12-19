import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GraphHarness,
  type AgentSnapshot,
  type GraphRunner,
  type LaunchAgentRequest,
  type UsageTotals,
} from "./harness.ts";
import { acceptNode, applyGraph, init, load, patchMeta, remediate, retryNode } from "./store.ts";
import { readEvents } from "./events.ts";
import { revParse } from "./git.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeTempRepo(): { repoDir: string; graphDir: string; stateDir: string; baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-graph-harness-"));
  const repoDir = join(root, "repo");
  const stateDir = join(root, "agent");
  execFileSync("mkdir", ["-p", repoDir, stateDir]);
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@example.com");
  git(repoDir, "config", "user.name", "Test User");
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial");
  const baseSha = revParse(repoDir, "HEAD");
  const graphDir = join(repoDir, ".agents", "graphs", "0001-demo");
  return { repoDir, graphDir, stateDir, baseSha };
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
  /** Tool calls since the latest nudge, as `toolCallsSinceNudge` reports them. */
  toolCalls?: number;
  nudges: string[];
  steers: string[];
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

  /** Launches still to refuse as if every subagent model were at its cap. */
  poolFull = 0;

  async launch(req: LaunchAgentRequest): Promise<{ taskId: string; model?: string; sessionFile?: string }> {
    if (this.poolFull > 0) {
      this.poolFull--;
      throw Object.assign(new Error("every subagent model is at its cap"), { code: "MODEL_POOL_FULL" });
    }
    const taskId = "t-" + ++globalTaskSeq;
    this.launched.push(req);
    const task: FakeTask = {
      req,
      snap: { status: "running", turns: 0, paneAlive: true, model: req.model ?? "mock/model", sessionFile: "/fake/" + taskId },
      usage: { inputTokens: 100, cacheReadTokens: 80, outputTokens: 25, cost: 0.01 },
      nudges: [],
      steers: [],
    };
    this.tasks.set(taskId, task);
    await this.onLaunch(taskId, req, task);
    return { taskId, model: task.snap.model, sessionFile: task.snap.sessionFile };
  }

  async poll(taskId: string): Promise<AgentSnapshot | undefined> {
    const t = this.tasks.get(taskId);
    return t ? { ...t.snap } : undefined;
  }

  fallback?: string;

  async fallbackModel(): Promise<string | undefined> {
    return this.fallback;
  }

  async send(taskId: string, message: string, opts?: { steer?: boolean }): Promise<void> {
    const t = this.tasks.get(taskId);
    if (!t) return;
    if (opts?.steer) {
      t.steers.push(message);
      return;
    }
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

  toolCallsSinceNudge(sessionFile: string | null | undefined): number {
    for (const t of this.tasks.values()) {
      if (t.snap.sessionFile === sessionFile) return t.toolCalls ?? 0;
    }
    return 0;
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
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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
      // Worktrees live outside repoDir under stateDir
      assert.ok(req.cwd.startsWith(stateDir));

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
      stateDir,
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
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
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
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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
      stateDir,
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
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    // Merge conflict uses the node's work_agent ("builder")
    assert.equal(sawMergeAgentType, "builder");
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("validator modifying worktree triggers resetCleanToCommit and crash respawn up to limit", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.equal(valAttempts, 2);
    assert.equal(load(harness.store).nodes[0].respawns, 1);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("restart recovery: new GraphHarness recovers WORKING node with vanished pane & missing worktree without moving backward", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Recovery" });
    applyGraph(store, {
      nodes: [{ id: "n1", task_description: "Work", definition_of_done: "ok" }],
    });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    // First harness launches n1 and leaves it running, then crashes/exits
    const transcript = join(graphDir, "old-session.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Found the bug in parser.ts" }] } }) + "\n");
    const runner1 = new FakeRunner((_id, _req, task) => {
      // stays running
      task.snap = { ...task.snap, sessionFile: transcript };
    });
    const h1 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner: runner1 });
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
        // the dead session's transcript stands in for the note the old harness held in memory
        assert.match(req.prompt, /Found the bug in parser\.ts/);
        assert.ok(req.prompt.includes(transcript));
        commitFile(req.cwd, "recovered.txt", "ok\n", "recovered commit");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "validation:n1") {
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });

    const h2 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner: runner2 });
    await runUntil(h2, () => load(h2.store).meta.status === "DONE");
    assert.equal(sawInterruptedPrompt, true);
    assert.equal(load(h2.store).nodes[0].respawns, 0, "a session lost to a harness restart does not use the respawn budget");
    h2.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("multi-input sink succeeds without extra commit and passes CODEGRAPH_AUTO_INIT=0, role, verdict env, and baseSha", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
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
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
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

    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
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
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Launch failure" });
    applyGraph(store, { nodes: [{ id: "a", task_description: "Add a.txt", definition_of_done: "a.txt exists" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const runner = new FakeRunner(() => {
      throw new Error("tmux new-window failed: command too long");
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, callbacks: {} });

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

function setupGraph(
  graphDir: string,
  baseSha: string,
  nodes: Parameters<typeof applyGraph>[1]["nodes"],
  settings?: Parameters<typeof applyGraph>[1]["settings"],
  id = "0001-demo",
): void {
  const store = init(graphDir, { id, goal: "Test" });
  applyGraph(store, { settings, nodes });
  patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
  store.close();
}

function finishWork(req: LaunchAgentRequest, task: FakeTask, name: string): void {
  commitFile(req.cwd, name, name + "\n", "add " + name);
  writeHandoff(req);
  task.snap = { ...task.snap, status: "idle", turns: 1 };
}

test("timeout budget is per session: warn at 80%, stop at 100%, keep started_at, quote the last message, record the session file", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "n1", task_description: "Work", definition_of_done: "ok" }], { node_timeout_min: 10 });
    let now = Date.parse("2026-01-01T00:00:00Z");
    const t0 = now;
    let workLaunches = 0;
    let respawnPrompt = "";
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        workLaunches++;
        if (workLaunches === 1) {
          task.snap = { ...task.snap, status: "running", result: "Edited src/x.ts; typecheck passes" };
        } else {
          respawnPrompt = req.prompt;
          finishWork(req, task, "x.txt");
        }
      } else if (req.title === "validation:n1") {
        task.snap = { ...task.snap, status: "running" };
      }
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, now: () => now });

    await harness.step(); // launch work
    now = t0 + 8.5 * 60_000;
    await harness.step(); // warn
    const first = [...runner.tasks.values()][0];
    assert.equal(first.steers.length, 1);
    assert.match(first.steers[0], /minute.*commit what you have/s);

    now = t0 + 10 * 60_000;
    await harness.step(); // timeout -> respawn -> work done
    await harness.step(); // validation launched with a fresh budget
    let node = load(harness.store).nodes[0];
    assert.equal(node.state, "VALIDATING");
    assert.equal(node.started_at, new Date(t0).toISOString());
    assert.match(respawnPrompt, /previous session was interrupted/);
    assert.match(respawnPrompt, /Edited src\/x\.ts; typecheck passes/);
    const timedOut = node.sessions.find((s) => s.outcome === "timeout")!;
    assert.equal(timedOut.session_file, first.snap.sessionFile);
    assert.equal(timedOut.input_tokens, 100);
    assert.match(timedOut.reason ?? "", /timed out after 10 minutes/);

    now = t0 + 19 * 60_000; // 9 minutes into validation: not timed out
    await harness.step();
    node = load(harness.store).nodes[0];
    assert.equal(node.state, "VALIDATING");
    assert.equal(node.sessions.filter((s) => s.outcome === "timeout").length, 1);

    const types = readEvents(graphDir).map((e) => e.type);
    for (const t of ["launch", "time-warning", "timeout", "respawn"]) assert.ok(types.includes(t), "missing event " + t);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("provider errors back off, switch to the fallback model, and do not use the crash respawn budget; exhausted retries fail as crash and retry resumes", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "n1", task_description: "Work", definition_of_done: "ok" }]);
    let now = Date.parse("2026-01-01T00:00:00Z");
    const workModels: Array<string | undefined> = [];
    let healthy = false;
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        workModels.push(req.model);
        if (!healthy) {
          // committed partial work, then the provider died
          if (workModels.length === 1) commitFile(req.cwd, "partial.txt", "p\n", "partial");
          task.snap = { ...task.snap, status: "idle", turns: 1, lastStopReason: "error", result: "[provider error] 404 model not found" };
        } else {
          assert.ok(existsSync(join(req.cwd, "partial.txt")), "retry resumes from the committed work");
          finishWork(req, task, "x.txt");
        }
      } else if (req.title === "validation:n1") {
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    runner.fallback = "mock/fallback";
    const failures: string[] = [];
    const harness = new GraphHarness({
      repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, now: () => now,
      callbacks: { onFailure: ({ prompt }) => failures.push(prompt) },
    });

    await harness.step(); // launch + error
    await harness.step(); // provider error -> backoff
    let node = load(harness.store).nodes[0];
    assert.equal(node.active_session_id, null);
    assert.equal(node.provider_errors, 1);
    assert.equal(node.respawns, 0);
    now += 10_000;
    await harness.step();
    assert.equal(workModels.length, 1, "no relaunch before the backoff expires");
    now += 25_000;
    await harness.step(); // relaunch on fallback
    assert.equal(workModels[1], "mock/fallback");

    for (const wait of [120_000, 300_000]) {
      await harness.step(); // error -> backoff
      now += wait + 1_000;
      await harness.step(); // relaunch
    }
    await harness.step(); // 4th error -> FAILED
    await harness.step(); // notify
    node = load(harness.store).nodes[0];
    assert.equal(node.state, "FAILED");
    assert.equal(node.failure_phase, "crash");
    assert.match(node.failure_reason ?? "", /404 model not found.*provider retry limit/);
    assert.equal(failures.length, 1);
    assert.match(failures[0], / retry n1/);
    assert.match(failures[0], /work already committed/);
    assert.match(failures[0], /Session file:/);

    await harness.step();
    assert.equal(failures.length, 1, "failure notice is sent once");

    retryNode(harness.store, "n1", { work_model: "mock/other" });
    healthy = true;
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.equal(workModels[workModels.length - 1], "mock/other", "retry's explicit model wins over the fallback");
    harness.close();

    // a fresh harness (restart) does not re-send old failure notices
    const h2 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, callbacks: { onFailure: ({ prompt }) => failures.push(prompt) } });
    await h2.step();
    assert.equal(failures.length, 1);
    h2.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("an unreachable provider is retried without limit and never fails the node", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "n1", task_description: "Work", definition_of_done: "ok" }]);
    let now = Date.parse("2026-01-01T00:00:00Z");
    let launches = 0;
    let online = false;
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        launches++;
        if (online) finishWork(req, task, "x.txt");
        else task.snap = { ...task.snap, status: "idle", turns: 1, lastStopReason: "error", result: "[provider error] Connection error.: getaddrinfo EAI_AGAIN llm.example" };
      } else {
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    const notices: string[] = [];
    const harness = new GraphHarness({
      repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, now: () => now,
      callbacks: { onNotify: (text) => notices.push(text) },
    });
    await harness.step(); // launch + error
    for (let i = 0; i < 6; i++) {
      await harness.step(); // error -> wait
      now += 601_000;
      await harness.step(); // relaunch
    }
    const node = load(harness.store).nodes[0];
    assert.equal(node.state, "WORKING");
    assert.equal(node.provider_errors, 0);
    assert.equal(node.respawns, 0);
    assert.equal(launches, 7);
    assert.equal(notices.length, 2, "one notice at the first error, one when the slow retry starts");
    assert.match(notices[1], /retrying every 10 min/);

    online = true;
    await harness.step();
    now += 601_000;
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a validator that leaves criteria unverified is continued once by a second validator", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "a", task_description: "Work", definition_of_done: "ok" }]);
    const finding = (criterion: string, status: string) => ({ criterion, status, evidence: "evidence for " + criterion });
    const verdict = (req: LaunchAgentRequest, statuses: string[]) =>
      writeFileSync(join(req.env.PI_GRAPH_NODE_DIR, "verdict.json"), JSON.stringify({
        verdict: statuses.every((x) => x === "pass") ? "pass" : "fail",
        summary: "s",
        findings: statuses.map((x, i) => finding("DoD " + (i + 1), x)),
      }));
    const rounds = [["pass", "unverified"], ["pass", "pass"]];
    const prompts: string[] = [];
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:a") finishWork(req, task, "a.txt");
      else {
        prompts.push(req.prompt);
        verdict(req, rounds[prompts.length - 1]);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    const failures: string[] = [];
    const harness = new GraphHarness({
      repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner,
      callbacks: { onFailure: ({ prompt }) => failures.push(prompt) },
    });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /Earlier Validation/);
    assert.match(prompts[1], /Already verified[^]*DoD 1 — evidence for DoD 1[^]*Still to verify[^]*DoD 2/);
    const node = load(harness.store).nodes[0];
    assert.deepEqual(node.sessions.filter((s) => s.role === "validation").map((s) => s.outcome), ["incomplete", "pass"]);
    assert.equal(failures.length, 0);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("unverified criteria fail the node after the one continuation, and a real fail is never continued", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [
      { id: "a", task_description: "Work", definition_of_done: "ok" },
      { id: "b", task_description: "Work", definition_of_done: "ok" },
      { id: "z", input_node_ids: ["a", "b"], task_description: "Join", definition_of_done: "ok" },
    ]);
    const launches: Record<string, number> = { a: 0, b: 0 };
    const runner = new FakeRunner((_id, req, task) => {
      const [role, id] = req.title.split(":");
      if (role === "work") finishWork(req, task, id + ".txt");
      else {
        launches[id]++;
        const findings = id === "a"
          ? [{ criterion: "DoD 1", status: "unverified", evidence: "no time" }]
          : [{ criterion: "DoD 1", status: "fail", evidence: "wrong" }, { criterion: "DoD 2", status: "unverified", evidence: "no time" }];
        writeFileSync(join(req.env.PI_GRAPH_NODE_DIR, "verdict.json"), JSON.stringify({ verdict: "fail", summary: "s", findings }));
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).nodes.filter((n) => n.state === "FAILED").length === 2);
    assert.deepEqual(launches, { a: 2, b: 1 });
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("blocked.md fails the node without validation and hands the decision to the planner", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [
      { id: "a", task_description: "Work", definition_of_done: "ok" },
      { id: "b", input_node_ids: ["a"], task_description: "Next", definition_of_done: "ok" },
    ]);
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:a") {
        assert.match(req.prompt, /blocked\.md/);
        writeFileSync(join(req.env.PI_GRAPH_NODE_DIR, "blocked.md"), "Realm has internationalizationEnabled=false\n");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else {
        assert.fail("nothing else may launch: " + req.title);
      }
    });
    const prompts: string[] = [];
    const stalls: string[] = [];
    const harness = new GraphHarness({
      repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner,
      callbacks: { onFailure: ({ prompt }) => prompts.push(prompt), onStalled: (_s, report) => stalls.push(report) },
    });
    for (let i = 0; i < 4; i++) await harness.step();
    const a = load(harness.store).nodes.find((n) => n.id === "a")!;
    assert.equal(a.state, "FAILED");
    assert.equal(a.failure_phase, "blocked");
    assert.match(a.failure_reason ?? "", /internationalizationEnabled/);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Blocked/);
    assert.match(prompts[0], /remediate a .* --class spec --decision/);
    assert.match(prompts[0], /escalate a /);
    // the planner was just asked to settle it, so the user is not told the graph is stalled
    assert.equal(stalls.length, 0);
    harness.close();

    // a restarted harness sends no failure report again, so the stall report carries the reason
    const h2 = new GraphHarness({
      repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner,
      callbacks: { onFailure: ({ prompt }) => prompts.push(prompt), onStalled: (_s, report) => stalls.push(report) },
    });
    for (let i = 0; i < 2; i++) await h2.step();
    assert.equal(prompts.length, 1);
    assert.equal(stalls.length, 1);
    assert.match(stalls[0], /`a` — FAILED \(blocked\)/);
    assert.match(stalls[0], /internationalizationEnabled/);
    h2.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("accepting a blocked node lets its dependents build on its commit and the graph finish", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [
      { id: "a", task_description: "Work", definition_of_done: "ok" },
      { id: "b", input_node_ids: ["a"], task_description: "Next", definition_of_done: "ok" },
    ]);
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:a") {
        commitFile(req.cwd, "a.txt", "a\n", "partial a");
        writeFileSync(join(req.env.PI_GRAPH_NODE_DIR, "blocked.md"), "DoD 5 needs another node's file\n");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "work:b") {
        assert.ok(existsSync(join(req.cwd, "a.txt")), "b starts from a's accepted commit");
        finishWork(req, task, "b.txt");
      } else {
        assert.equal(req.title, "validation:b");
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).nodes[0].state === "FAILED");
    acceptNode(harness.store, "a");
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("validation_only nodes merge inputs and launch only a validator; locks serialize nodes", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [
      { id: "a", task_description: "A", definition_of_done: "ok", locks: ["android-emulator"] },
      { id: "b", task_description: "B", definition_of_done: "ok", locks: ["android-emulator"] },
      { id: "qa", input_node_ids: ["a", "b"], task_description: "QA", definition_of_done: "ok", validation_only: true },
    ], { max_parallel: 4 });
    let concurrent = 0;
    let maxConcurrent = 0;
    const live = new Set<string>();
    const runner = new FakeRunner((id, req, task) => {
      const node = req.title.split(":")[1];
      if (node === "a" || node === "b") {
        live.add(node);
        concurrent = live.size;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
      }
      if (req.title === "work:a" || req.title === "work:b") {
        finishWork(req, task, node + ".txt");
      } else if (req.title === "validation:a" || req.title === "validation:b") {
        live.delete(node);
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "validation:qa") {
        assert.ok(existsSync(join(req.cwd, "a.txt")) && existsSync(join(req.cwd, "b.txt")));
        assert.match(req.prompt, /validation-only node/);
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else {
        assert.fail("unexpected launch " + req.title + " " + id);
      }
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    assert.equal(maxConcurrent, 1);
    assert.ok(!runner.launched.some((r) => r.title === "work:qa"));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("worktree_setup runs in the background and cleanup.sh runs when a session ends", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "n1", task_description: "Work", definition_of_done: "ok" }], {
      worktree_setup: "sleep 0.3 && touch .setup-done",
    });
    const marker = join(repoDir, "..", "cleaned");
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        assert.ok(existsSync(join(req.cwd, ".setup-done")));
        assert.ok(req.env.PI_GRAPH_SCRATCH && existsSync(req.env.PI_GRAPH_SCRATCH));
        assert.equal(req.env.CODEGRAPH_DISABLE, "1");
        writeFileSync(req.env.PI_GRAPH_CLEANUP, "touch " + JSON.stringify(marker) + "\n");
        finishWork(req, task, "x.txt");
      } else {
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, scratchRoot: join(repoDir, "..", "scratch") });
    const started = Date.now();
    await harness.step();
    assert.ok(Date.now() - started < 300, "step does not wait for worktree_setup");
    assert.equal(runner.launched.length, 0);
    assert.ok(load(harness.store).nodes[0].setup_started_at);
    for (let i = 0; i < 100 && load(harness.store).meta.status !== "DONE"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      await harness.step();
    }
    assert.equal(load(harness.store).meta.status, "DONE");
    assert.ok(existsSync(marker), "cleanup hook ran");
    assert.ok(!existsSync(join(graphDir, "nodes", "n1", "cleanup.sh")));
    assert.ok(readFileSync(join(graphDir, "events.jsonl"), "utf8").includes("\"setup-done\""));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("research nodes skip worktree_setup and the validator, are nudged on a bad findings check, and feed their findings downstream", async () => {
  const { repoDir, graphDir, stateDir } = makeTempRepo();
  try {
    execFileSync("mkdir", ["-p", join(repoDir, "src")]);
    const baseSha = commitFile(repoDir, "src/app.ts", "export {};\n", "add app");
    setupGraph(graphDir, baseSha, [
      { id: "r", research: true, task_description: "How does app.ts start?", definition_of_done: "Entry point named" },
      { id: "b", input_node_ids: ["r"], task_description: "Build", definition_of_done: "ok" },
    ], { worktree_setup: "touch .setup-done" });
    const goodFindings = "Entry point is `src/app.ts:1`.\n\n## Sources\n- `src/app.ts`\n- https://example.com/docs\n";
    let researchPrompt = "";
    const runner = new FakeRunner(
      (_id, req, task) => {
        if (req.title === "work:r") {
          researchPrompt = req.prompt;
          assert.equal(req.env.PI_GRAPH_ROLE, "research");
          assert.ok(!existsSync(join(req.cwd, ".setup-done")), "research skips worktree_setup");
          writeFileSync(join(req.cwd, "stray.txt"), "x\n");
          writeFileSync(join(req.env.PI_GRAPH_NODE_DIR, "findings.md"), "See `src/app.ts` and `src/gone.ts`.\n");
          task.snap = { ...task.snap, status: "idle", turns: 1 };
        } else if (req.title === "work:b") {
          assert.match(req.prompt, /findings `[^`]*findings\.md`/);
          assert.match(req.prompt, /Entry point is `src\/app\.ts:1`/);
          assert.ok(!existsSync(join(req.cwd, "stray.txt")), "research leaves nothing in the tree");
          finishWork(req, task, "b.txt");
        } else if (req.title === "validation:b") {
          writeVerdict(req, "pass");
          task.snap = { ...task.snap, status: "idle", turns: 1 };
        } else {
          assert.fail("unexpected launch " + req.title);
        }
      },
      (_id, message, task) => {
        assert.match(message, /## Sources/);
        assert.match(message, /src\/gone\.ts/);
        assert.doesNotMatch(message, /`src\/app\.ts`/);
        writeFileSync(join(task.req.env.PI_GRAPH_NODE_DIR, "findings.md"), goodFindings);
        task.snap = { ...task.snap, status: "idle", turns: 2 };
      },
    );
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).nodes.find((n) => n.id === "r")!.state === "DONE");
    const r = load(harness.store).nodes.find((n) => n.id === "r")!;
    assert.equal(r.commit_sha, baseSha);
    assert.equal(r.work_agent, "investigator");
    assert.match(researchPrompt, /# Research Node: r/);
    assert.match(researchPrompt, /read-only/);
    // b's worktree_setup runs in the background: give it real time between steps
    for (let i = 0; i < 100 && load(harness.store).meta.status !== "DONE"; i++) {
      await new Promise((res) => setTimeout(res, 20));
      await harness.step();
    }
    assert.equal(load(harness.store).meta.status, "DONE");
    assert.ok(!runner.launched.some((q) => q.title === "validation:r"));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a research node that never writes valid findings fails after one nudge", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [
      { id: "r", research: true, task_description: "Q", definition_of_done: "A" },
      { id: "b", input_node_ids: ["r"], task_description: "Build", definition_of_done: "ok" },
    ]);
    const runner = new FakeRunner(
      (_id, req, task) => {
        assert.equal(req.title, "work:r");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      },
      (_id, _message, task) => {
        task.snap = { ...task.snap, status: "idle", turns: 2 };
      },
    );
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).nodes[0].state === "FAILED");
    const r = load(harness.store).nodes[0];
    assert.equal(r.failure_phase, "work");
    assert.match(r.failure_reason ?? "", /findings file .* missing or empty/);
    assert.equal(r.commit_sha, null);
    assert.equal([...runner.tasks.values()][0].nudges.length, 1);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a research node that keeps working after a nudge is nudged again", async () => {
  const { repoDir, graphDir, stateDir } = makeTempRepo();
  try {
    execFileSync("mkdir", ["-p", join(repoDir, "src")]);
    const baseSha = commitFile(repoDir, "src/app.ts", "export {};\n", "add app");
    setupGraph(graphDir, baseSha, [
      { id: "r", research: true, task_description: "Q", definition_of_done: "A" },
      { id: "b", input_node_ids: ["r"], task_description: "Build", definition_of_done: "ok" },
    ]);
    const runner = new FakeRunner(
      (_id, req, task) => {
        if (req.title === "work:r") task.snap = { ...task.snap, status: "idle", turns: 1 };
      },
      (_id, _message, task) => {
        if (task.nudges.length === 1) {
          // answers the first nudge with more research but stops before writing findings
          task.toolCalls = 4;
        } else {
          writeFileSync(join(task.req.env.PI_GRAPH_NODE_DIR, "findings.md"), "See `src/app.ts`.\n\n## Sources\n- `src/app.ts`\n");
        }
        task.snap = { ...task.snap, status: "idle", turns: task.snap.turns + 1 };
      },
    );
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).nodes.find((n) => n.id === "r")!.state === "DONE");
    assert.equal([...runner.tasks.values()][0].nudges.length, 2);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a work node with nothing to change is told to make an empty commit, not invent an edit", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "n1", task_description: "Review", definition_of_done: "no issues" }]);
    const runner = new FakeRunner(
      (_id, req, task) => {
        if (req.title === "work:n1") {
          writeHandoff(req, "# Handoff\nNothing to change.\n");
        } else {
          writeVerdict(req, "pass");
        }
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      },
      (_id, message, task) => {
        assert.match(message, /no new commit/);
        assert.match(message, /git commit --allow-empty/);
        git(task.req.cwd, "commit", "--allow-empty", "-m", "review: no change needed");
        task.snap = { ...task.snap, status: "idle", turns: 2 };
      },
    );
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a launch refused because every model is at its cap waits and retries instead of failing the node", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    setupGraph(graphDir, baseSha, [{ id: "n1", task_description: "Work", definition_of_done: "ok" }]);
    let now = Date.parse("2026-01-01T00:00:00Z");
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") finishWork(req, task, "x.txt");
      else {
        writeVerdict(req, "pass");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    runner.poolFull = 2;
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, now: () => now });
    await harness.step(); // first launch refused
    let node = load(harness.store).nodes[0];
    assert.equal(node.state, "WORKING");
    assert.equal(node.active_session_id, null);
    await harness.step();
    assert.equal(runner.launched.length, 0, "no relaunch before the recheck interval");
    now += 16_000;
    await harness.step(); // refused again
    now += 16_000;
    await harness.step(); // launched
    assert.equal(runner.launched.length, 1);
    await runUntil(harness, () => load(harness.store).meta.status === "DONE");
    node = load(harness.store).nodes[0];
    assert.equal(node.respawns, 0);
    assert.equal(node.provider_errors, 0);
    const waits = readFileSync(join(graphDir, "events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"pool-wait"'));
    assert.equal(waits.length, 1, "logged once per wait");
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a pane that looks gone for one poll is not respawned; one gone for several polls is", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Flaky tmux" });
    applyGraph(store, { nodes: [{ id: "n1", task_description: "Work", definition_of_done: "ok" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const runner = new FakeRunner(() => {});
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await harness.step(); // launch
    const [taskId, task] = [...runner.tasks.entries()][0];

    // one bad tmux answer, then the pane is back
    task.snap.paneAlive = false;
    await harness.step();
    task.snap.paneAlive = true;
    await harness.step();
    assert.equal(runner.launched.length, 1, "no respawn after a single missed poll");
    assert.equal(load(harness.store).nodes[0].active_session_id, taskId);

    // really gone: respawned after a few polls
    task.snap.paneAlive = false;
    await runUntil(harness, () => runner.launched.length === 2, 10);
    assert.equal(load(harness.store).nodes[0].respawns, 1);
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("no replacement session starts while the old pane cannot be confirmed closed", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Stuck close" });
    applyGraph(store, { nodes: [{ id: "n1", task_description: "Work", definition_of_done: "ok" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    let now = Date.parse("2026-12-01T00:00:00Z");
    let closeFails = 2; // the close at session end, then the retry just before relaunching
    const runner = new FakeRunner(() => {});
    const realClose = runner.close.bind(runner);
    runner.close = async (taskId: string) => {
      if (closeFails > 0) {
        closeFails--;
        throw new Error("pane %9 may still be running");
      }
      await realClose(taskId);
    };
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, now: () => now });
    await harness.step();
    const task = [...runner.tasks.values()][0];
    task.snap.paneAlive = false;
    for (let i = 0; i < 4; i++) await harness.step(); // confirmed dead -> close fails -> relaunch deferred
    assert.equal(runner.launched.length, 1, "relaunch waits for the old pane");
    const types = readEvents(graphDir).map((e) => e.type);
    assert.ok(types.includes("close-failed") && types.includes("close-wait"));

    now += 20_000; // past the retry delay: close now succeeds and the relaunch goes ahead
    await runUntil(harness, () => runner.launched.length === 2, 5);
    assert.ok(readEvents(graphDir).some((e) => e.type === "close-confirmed"));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a step that throws is logged and does not reject", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Throwing runner" });
    applyGraph(store, { nodes: [{ id: "n1", task_description: "Work", definition_of_done: "ok" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    const runner = new FakeRunner(() => {});
    const notices: string[] = [];
    const harness = new GraphHarness({
      repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner,
      callbacks: { onNotify: (text) => notices.push(text) },
    });
    await harness.step();
    runner.poll = async () => {
      throw new Error("EACCES, Permission denied");
    };
    await harness.step(); // must resolve
    assert.ok(readEvents(graphDir).some((e) => e.type === "harness-error"));
    assert.ok(notices.some((n) => /EACCES/.test(n)));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a worktree whose git metadata vanished is rebuilt from its branch without using the respawn budget", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Pruned worktree" });
    applyGraph(store, { nodes: [{ id: "n1", task_description: "Add x", definition_of_done: "ok" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    let validations = 0;
    let brokeIt = false;
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "work:n1") {
        commitFile(req.cwd, "x.txt", "1\n", "add x");
        writeHandoff(req);
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      } else if (req.title === "validation:n1") {
        validations++;
        if (!brokeIt) {
          // the worktree's admin dir is pruned while its files stay (a home sync moved them away and back)
          brokeIt = true;
          const gitdir = readFileSync(join(req.cwd, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
          rmSync(gitdir, { recursive: true, force: true });
          // stays running: the periodic worktree check must catch it
          return;
        }
        assert.equal(git(req.cwd, "rev-parse", "--is-inside-work-tree"), "true");
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    let now = Date.parse("2026-12-01T00:00:00Z");
    const harness = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner, now: () => now });
    for (let i = 0; i < 40 && load(harness.store).meta.status !== "DONE"; i++) {
      await harness.step();
      now += 30_000;
    }
    const node = load(harness.store).nodes[0];
    assert.equal(load(harness.store).meta.status, "DONE");
    assert.equal(validations, 2);
    assert.equal(node.respawns, 0);
    assert.ok(readEvents(graphDir).some((e) => e.type === "respawn" && e.environment === true));
    harness.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});

test("a node still running when a new harness starts is adopted, not respawned", async () => {
  const { repoDir, graphDir, stateDir, baseSha } = makeTempRepo();
  try {
    const store = init(graphDir, { id: "0001-demo", goal: "Pi restart" });
    applyGraph(store, { nodes: [{ id: "n1", task_description: "Add x", definition_of_done: "ok" }] });
    patchMeta(store, { base_branch: "main", base_sha: baseSha, status: "RUNNING" });
    store.close();

    // the registry outlives Pi: both harnesses see the same tasks
    const runner = new FakeRunner((_id, req, task) => {
      if (req.title === "validation:n1") {
        writeVerdict(req, "pass", "ok");
        task.snap = { ...task.snap, status: "idle", turns: 1 };
      }
    });
    const h1 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await h1.step();
    h1.close(); // Pi exits; the builder keeps working in its pane

    const [, builder] = [...runner.tasks.entries()][0];
    commitFile(builder.req.cwd, "x.txt", "1\n", "add x");
    writeHandoff(builder.req);
    builder.snap = { ...builder.snap, status: "idle", turns: 1 };

    const h2 = new GraphHarness({ repoDir, graphDir, cliPath: "/fake/cli.ts", stateDir, runner });
    await runUntil(h2, () => load(h2.store).meta.status === "DONE");
    assert.deepEqual(runner.launched.map((r) => r.title), ["work:n1", "validation:n1"]);
    assert.equal(readEvents(graphDir).some((e) => e.type === "respawn"), false);
    h2.close();
  } finally {
    rmSync(join(repoDir, ".."), { recursive: true, force: true });
  }
});
