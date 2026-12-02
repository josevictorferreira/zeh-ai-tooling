import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkTreeAtCommit,
  createWorktree,
  isCleanWorktree,
  isMergeInProgress,
  isMergeResolved,
  mergeInputs,
  removeWorktree,
  resetCleanToCommit,
  revParse,
  setResultBranch,
  unmergedFiles,
  verifyWorkCommit,
  wipCommitIfDirty,
  worktreePath,
} from "./git.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function withRepo(fn: (repoDir: string, baseSha: string, agentDir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pi-graph-git-"));
  const repoDir = join(root, "repo");
  const agentDir = join(root, "agent");
  try {
    execFileSync("mkdir", ["-p", repoDir, agentDir]);
    git(repoDir, ["init", "-q", "-b", "main"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    git(repoDir, ["config", "user.name", "Test"]);
    writeFileSync(join(repoDir, "base.txt"), "hello\n", "utf8");
    git(repoDir, ["add", "base.txt"]);
    git(repoDir, ["commit", "-q", "-m", "initial"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    fn(repoDir, baseSha, agentDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("worktree lives outside repo under agentDir, runs setupCmd, and removal preserves branch", () => {
  withRepo((repoDir, baseSha, agentDir) => {
    const wt = createWorktree(repoDir, "0001-demo", "n1", baseSha, {
      setupCmd: "echo ready > .setup-ok",
      agentDir,
    });
    assert.equal(wt.path, worktreePath(repoDir, "0001-demo", "n1", agentDir));
    assert.equal(wt.path.startsWith(agentDir), true);
    assert.equal(wt.path.startsWith(repoDir), false);
    assert.equal(wt.startSha, baseSha);
    assert.equal(wt.branch, "graph/0001-demo/n1");
    assert.equal(readFileSync(join(wt.path, ".setup-ok"), "utf8").trim(), "ready");

    removeWorktree(repoDir, wt.path);
    assert.equal(existsSync(wt.path), false);
    // Branch still exists
    assert.equal(revParse(repoDir, "refs/heads/graph/0001-demo/n1"), baseSha);
  });
});

test("worktree_setup failure cleans up worktree and throws", () => {
  withRepo((repoDir, baseSha, agentDir) => {
    assert.throws(
      () => createWorktree(repoDir, "0001-demo", "n1", baseSha, { setupCmd: "exit 42", agentDir }),
      /worktree_setup failed.*42/,
    );
    assert.equal(existsSync(worktreePath(repoDir, "0001-demo", "n1", agentDir)), false);
  });
});

test("verifyWorkCommit, checkTreeAtCommit, resetCleanToCommit, and wipCommitIfDirty", () => {
  withRepo((repoDir, baseSha, agentDir) => {
    const wt = createWorktree(repoDir, "0001-demo", "n1", baseSha, { agentDir });

    const r0 = verifyWorkCommit(wt.path, wt.startSha);
    assert.equal(r0.ok, false);
    assert.match(r0.reason ?? "", /no new commit/i);

    writeFileSync(join(wt.path, "a.txt"), "work\n", "utf8");
    const r1 = verifyWorkCommit(wt.path, wt.startSha);
    assert.equal(r1.ok, false);
    assert.match(r1.reason ?? "", /dirty/i);

    git(wt.path, ["add", "a.txt"]);
    git(wt.path, ["commit", "-q", "-m", "add a"]);
    const r2 = verifyWorkCommit(wt.path, wt.startSha);
    assert.equal(r2.ok, true);
    assert.ok(r2.commitSha && r2.commitSha !== baseSha);
    assert.equal(checkTreeAtCommit(wt.path, r2.commitSha).ok, true);

    // Dirty tree fails checkTreeAtCommit; resetCleanToCommit restores clean state
    writeFileSync(join(wt.path, "stray.txt"), "oops\n", "utf8");
    assert.equal(checkTreeAtCommit(wt.path, r2.commitSha).ok, false);
    resetCleanToCommit(wt.path, r2.commitSha);
    assert.equal(checkTreeAtCommit(wt.path, r2.commitSha).ok, true);

    // wipCommitIfDirty commits uncommitted work and returns new SHA
    assert.equal(wipCommitIfDirty(wt.path, "n1"), null);
    writeFileSync(join(wt.path, "partial.txt"), "wip\n", "utf8");
    const wipSha = wipCommitIfDirty(wt.path, "n1");
    assert.ok(wipSha && wipSha !== r2.commitSha);
    assert.equal(isCleanWorktree(wt.path), true);
    assert.match(git(wt.path, ["log", "-1", "--pretty=%s"]), /graph: wip n1 \(failed\)/);

    removeWorktree(repoDir, wt.path);
  });
});

test("2-input clean merge and 2-input conflicting merge with isMergeResolved", () => {
  withRepo((repoDir, baseSha, agentDir) => {
    const wtA = createWorktree(repoDir, "0001-demo", "a", baseSha, { agentDir });
    writeFileSync(join(wtA.path, "a.txt"), "A\n", "utf8");
    writeFileSync(join(wtA.path, "base.txt"), "from-A\n", "utf8");
    git(wtA.path, ["add", "."]);
    git(wtA.path, ["commit", "-q", "-m", "node a"]);
    const shaA = revParse(wtA.path, "HEAD");

    const wtB = createWorktree(repoDir, "0001-demo", "b", baseSha, { agentDir });
    writeFileSync(join(wtB.path, "b.txt"), "B\n", "utf8");
    git(wtB.path, ["add", "."]);
    git(wtB.path, ["commit", "-q", "-m", "node b"]);
    const shaB = revParse(wtB.path, "HEAD");

    const wtClean = createWorktree(repoDir, "0001-demo", "clean-join", shaA, { agentDir });
    const mClean = mergeInputs(wtClean.path, [{ id: "b", sha: shaB }]);
    assert.equal(mClean.ok, true);
    assert.equal(isMergeResolved(wtClean.path), true);
    assert.equal(readFileSync(join(wtClean.path, "a.txt"), "utf8"), "A\n");
    assert.equal(readFileSync(join(wtClean.path, "b.txt"), "utf8"), "B\n");

    const wtC = createWorktree(repoDir, "0001-demo", "c", baseSha, { agentDir });
    writeFileSync(join(wtC.path, "base.txt"), "from-C\n", "utf8");
    git(wtC.path, ["add", "."]);
    git(wtC.path, ["commit", "-q", "-m", "node c"]);
    const shaC = revParse(wtC.path, "HEAD");

    const wtConf = createWorktree(repoDir, "0001-demo", "conflict-join", shaA, { agentDir });
    const mConf = mergeInputs(wtConf.path, [{ id: "c", sha: shaC }]);
    assert.equal(mConf.ok, false);
    assert.equal(mConf.failedInputId, "c");
    assert.deepEqual(mConf.conflicts, ["base.txt"]);
    assert.equal(isMergeInProgress(wtConf.path), true);
    assert.equal(isMergeResolved(wtConf.path), false);
    assert.deepEqual(unmergedFiles(wtConf.path), ["base.txt"]);

    // Resolve and commit
    writeFileSync(join(wtConf.path, "base.txt"), "from-A+C\n", "utf8");
    git(wtConf.path, ["add", "base.txt"]);
    git(wtConf.path, ["commit", "-q", "--no-edit"]);
    assert.equal(isMergeResolved(wtConf.path), true);

    removeWorktree(repoDir, wtA.path);
    removeWorktree(repoDir, wtB.path);
    removeWorktree(repoDir, wtC.path);
    removeWorktree(repoDir, wtClean.path);
    removeWorktree(repoDir, wtConf.path);
  });
});

test("setResultBranch sets graph/<id>/result without touching checked-out branch", () => {
  withRepo((repoDir, baseSha, agentDir) => {
    const wt = createWorktree(repoDir, "0001-demo", "final", baseSha, { agentDir });
    writeFileSync(join(wt.path, "done.txt"), "done\n", "utf8");
    git(wt.path, ["add", "."]);
    git(wt.path, ["commit", "-q", "-m", "done"]);
    const sha = revParse(wt.path, "HEAD");
    removeWorktree(repoDir, wt.path);

    const res = setResultBranch(repoDir, "0001-demo", sha);
    assert.equal(res.branch, "graph/0001-demo/result");
    assert.equal(res.resultSha, sha);
    assert.equal(revParse(repoDir, "refs/heads/graph/0001-demo/result"), sha);
    // Checked-out main branch is untouched!
    assert.equal(revParse(repoDir, "HEAD"), baseSha);
    assert.equal(git(repoDir, ["status", "--porcelain"]), "");
  });
});
