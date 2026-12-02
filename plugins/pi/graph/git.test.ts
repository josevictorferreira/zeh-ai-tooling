import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchName,
  createWorktree,
  ffMergeResult,
  isMergeInProgress,
  mergeInputs,
  removeWorktree,
  revParse,
  unmergedFiles,
  verifyWorkCommit,
} from "./git.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function withTempRepo(fn: (repo: string, baseSha: string) => void): void {
  const repo = mkdtempSync(join(tmpdir(), "pi-graph-git-"));
  try {
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    writeFileSync(join(repo, "shared.txt"), "line1\n", "utf8");
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-q", "-m", "initial"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    fn(repo, baseSha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("0-input worktree starts at baseSha, runs worktree_setup, and cleans up", () => {
  withTempRepo((repo, baseSha) => {
    const wt = createWorktree(repo, "0001-demo", "n1", baseSha, {
      setupCmd: "echo ready > .setup-ran",
    });
    assert.equal(wt.branch, branchName("0001-demo", "n1"));
    assert.equal(wt.startSha, baseSha);
    assert.equal(revParse(wt.path, "HEAD"), baseSha);
    assert.equal(readFileSync(join(wt.path, ".setup-ran"), "utf8").trim(), "ready");

    // Clean up untracked setup file then remove worktree
    rmSync(join(wt.path, ".setup-ran"));
    removeWorktree(repo, wt.path);
    assert.equal(existsSync(wt.path), false);
  });
});

test("worktree_setup failure cleans up worktree and throws", () => {
  withTempRepo((repo, baseSha) => {
    assert.throws(
      () => createWorktree(repo, "0001-demo", "bad-setup", baseSha, { setupCmd: "exit 42" }),
      /worktree_setup failed/,
    );
    assert.equal(existsSync(join(repo, ".worktrees", "graph-0001-demo", "bad-setup")), false);
  });
});

test("verifyWorkCommit requires clean tree and new commit beyond startSha", () => {
  withTempRepo((repo, baseSha) => {
    const wt = createWorktree(repo, "0001-demo", "n1", baseSha);
    // No commit yet -> fails
    const r0 = verifyWorkCommit(wt.path, baseSha);
    assert.equal(r0.ok, false);
    assert.match(r0.reason ?? "", /no new commit/i);

    // Dirty tree -> fails
    writeFileSync(join(wt.path, "a.txt"), "hello\n", "utf8");
    const r1 = verifyWorkCommit(wt.path, baseSha);
    assert.equal(r1.ok, false);
    assert.match(r1.reason ?? "", /dirty|uncommitted/i);

    // Commit -> passes
    git(wt.path, ["add", "a.txt"]);
    git(wt.path, ["commit", "-q", "-m", "add a"]);
    const r2 = verifyWorkCommit(wt.path, baseSha);
    assert.equal(r2.ok, true);
    assert.equal(r2.commitSha, revParse(wt.path, "HEAD"));
    assert.notEqual(r2.commitSha, baseSha);

    removeWorktree(repo, wt.path);
  });
});

test("2-input clean merge succeeds and 2-input conflicting merge reports conflicted files", () => {
  withTempRepo((repo, baseSha) => {
    // Branch A modifies a.txt and shared.txt
    const wtA = createWorktree(repo, "0001-demo", "a", baseSha);
    writeFileSync(join(wtA.path, "a.txt"), "from a\n", "utf8");
    writeFileSync(join(wtA.path, "shared.txt"), "from a\n", "utf8");
    git(wtA.path, ["add", "."]);
    git(wtA.path, ["commit", "-q", "-m", "a"]);
    const shaA = revParse(wtA.path, "HEAD");
    removeWorktree(repo, wtA.path);

    // Branch B modifies b.txt only (clean merge with A)
    const wtB = createWorktree(repo, "0001-demo", "b", baseSha);
    writeFileSync(join(wtB.path, "b.txt"), "from b\n", "utf8");
    git(wtB.path, ["add", "."]);
    git(wtB.path, ["commit", "-q", "-m", "b"]);
    const shaB = revParse(wtB.path, "HEAD");
    removeWorktree(repo, wtB.path);

    // Branch C modifies shared.txt differently (conflicts with A)
    const wtC = createWorktree(repo, "0001-demo", "c", baseSha);
    writeFileSync(join(wtC.path, "shared.txt"), "from c\n", "utf8");
    git(wtC.path, ["add", "."]);
    git(wtC.path, ["commit", "-q", "-m", "c"]);
    const shaC = revParse(wtC.path, "HEAD");
    removeWorktree(repo, wtC.path);

    // Clean merge of A + B
    const wtClean = createWorktree(repo, "0001-demo", "clean-join", shaA);
    const cleanRes = mergeInputs(wtClean.path, [{ id: "b", sha: shaB }]);
    assert.equal(cleanRes.ok, true);
    assert.equal(readFileSync(join(wtClean.path, "a.txt"), "utf8"), "from a\n");
    assert.equal(readFileSync(join(wtClean.path, "b.txt"), "utf8"), "from b\n");
    assert.notEqual(cleanRes.headSha, shaA);
    removeWorktree(repo, wtClean.path);

    // Conflicting merge of A + C
    const wtConf = createWorktree(repo, "0001-demo", "conf-join", shaA);
    const confRes = mergeInputs(wtConf.path, [{ id: "c", sha: shaC }]);
    assert.equal(confRes.ok, false);
    assert.deepEqual(confRes.conflicts, ["shared.txt"]);
    assert.equal(isMergeInProgress(wtConf.path), true);
    assert.deepEqual(unmergedFiles(wtConf.path), ["shared.txt"]);

    // Resolve and commit
    writeFileSync(join(wtConf.path, "shared.txt"), "merged a+c\n", "utf8");
    git(wtConf.path, ["add", "shared.txt"]);
    git(wtConf.path, ["commit", "-q", "--no-edit"]);
    assert.equal(isMergeInProgress(wtConf.path), false);
    assert.deepEqual(unmergedFiles(wtConf.path), []);
    removeWorktree(repo, wtConf.path);
  });
});

test("ffMergeResult fast-forwards base_branch when unchanged and falls back to result branch when base_branch moved", () => {
  withTempRepo((repo, baseSha) => {
    const wt = createWorktree(repo, "0001-ff", "final", baseSha);
    writeFileSync(join(wt.path, "done.txt"), "shipped\n", "utf8");
    git(wt.path, ["add", "done.txt"]);
    git(wt.path, ["commit", "-q", "-m", "shipped"]);
    const resultSha = revParse(wt.path, "HEAD");
    removeWorktree(repo, wt.path);

    const ff = ffMergeResult(repo, "0001-ff", "main", baseSha, resultSha);
    assert.equal(ff.fastForwarded, true);
    assert.equal(ff.branch, "main");
    assert.equal(revParse(repo, "main"), resultSha);
    assert.equal(readFileSync(join(repo, "done.txt"), "utf8"), "shipped\n");
  });

  withTempRepo((repo, baseSha) => {
    const wt = createWorktree(repo, "0002-div", "final", baseSha);
    writeFileSync(join(wt.path, "feature.txt"), "feat\n", "utf8");
    git(wt.path, ["add", "feature.txt"]);
    git(wt.path, ["commit", "-q", "-m", "feat"]);
    const resultSha = revParse(wt.path, "HEAD");
    removeWorktree(repo, wt.path);

    // Move main forward independently
    writeFileSync(join(repo, "other.txt"), "concurrent\n", "utf8");
    git(repo, ["add", "other.txt"]);
    git(repo, ["commit", "-q", "-m", "concurrent commit"]);
    const movedMain = revParse(repo, "main");

    const res = ffMergeResult(repo, "0002-div", "main", baseSha, resultSha);
    assert.equal(res.fastForwarded, false);
    assert.equal(res.branch, "graph/0002-div/result");
    assert.equal(revParse(repo, "graph/0002-div/result"), resultSha);
    assert.equal(revParse(repo, "main"), movedMain);
  });
});
