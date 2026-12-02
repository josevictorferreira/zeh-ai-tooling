import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

// Git worktree, deterministic multi-input merge, commit verification, and
// final fast-forward helpers for a graph run.

export interface WorktreeInfo {
  path: string;
  branch: string;
  startSha: string;
}

export interface MergeInputRef {
  id: string;
  sha: string;
}

export interface MergeResult {
  ok: boolean;
  headSha?: string;
  conflicts?: string[];
  failedInputId?: string;
  remainingInputs?: MergeInputRef[];
  error?: string;
}

export interface VerifyCommitResult {
  ok: boolean;
  commitSha?: string;
  reason?: string;
}

export interface FinalMergeResult {
  fastForwarded: boolean;
  branch: string;
  resultSha: string;
  reason?: string;
}

export function worktreePath(repoDir: string, graphId: string, nodeId: string): string {
  return join(repoDir, ".worktrees", "graph-" + graphId, nodeId);
}

export function branchName(graphId: string, nodeId: string): string {
  return "graph/" + graphId + "/" + nodeId;
}

function runGit(
  cwd: string,
  args: string[],
): { ok: boolean; stdout: string; stderr: string; code: number } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
    code: res.status ?? -1,
  };
}

export function revParse(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", ref], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function diffStat(cwd: string, fromSha: string, toSha: string): string {
  const r = runGit(cwd, ["diff", "--stat", fromSha + ".." + toSha]);
  return r.ok ? r.stdout : "";
}

export function isAncestor(cwd: string, ancestorSha: string, descendantRef = "HEAD"): boolean {
  return runGit(cwd, ["merge-base", "--is-ancestor", ancestorSha, descendantRef]).ok;
}

export function isCleanWorktree(worktreeDir: string): boolean {
  const status = runGit(worktreeDir, ["status", "--porcelain"]);
  return status.ok && status.stdout.length === 0;
}

export function isMergeInProgress(worktreeDir: string): boolean {
  return runGit(worktreeDir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok;
}

export function unmergedFiles(worktreeDir: string): string[] {
  const r = runGit(worktreeDir, ["diff", "--name-only", "--diff-filter=U"]);
  if (!r.ok || !r.stdout) return [];
  return r.stdout.split("\n").filter(Boolean);
}

export function createWorktree(
  repoDir: string,
  graphId: string,
  nodeId: string,
  baseSha: string,
  opts?: { setupCmd?: string | null },
): WorktreeInfo {
  const wtPath = worktreePath(repoDir, graphId, nodeId);
  const branch = branchName(graphId, nodeId);
  mkdirSync(dirname(wtPath), { recursive: true });

  if (existsSync(wtPath)) {
    removeWorktree(repoDir, wtPath);
  }

  const add = runGit(repoDir, ["worktree", "add", "-B", branch, wtPath, baseSha]);
  if (!add.ok) {
    throw new Error("git worktree add failed for " + nodeId + ": " + (add.stderr || add.stdout));
  }

  if (opts?.setupCmd && opts.setupCmd.trim()) {
    const setup = spawnSync("sh", ["-c", opts.setupCmd], {
      cwd: wtPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (setup.status !== 0) {
      removeWorktree(repoDir, wtPath);
      const detail = ((setup.stderr ?? "") + "\n" + (setup.stdout ?? "")).trim();
      throw new Error(
        "worktree_setup failed (exit " + setup.status + ") for " + nodeId +
          (detail ? ": " + detail.slice(0, 600) : ""),
      );
    }
  }

  const startSha = revParse(wtPath, "HEAD");
  return { path: wtPath, branch, startSha };
}

/**
 * Merge additional input commits into `worktreeDir` in the given order.
 * On conflict, leaves conflict markers in place (without aborting) so a
 * merge-resolver subagent can resolve and commit, and returns the remaining
 * inputs still to merge afterwards.
 */
export function mergeInputs(worktreeDir: string, inputs: MergeInputRef[]): MergeResult {
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i];
    const msg = "graph: merge input " + inp.id;
    const res = runGit(worktreeDir, ["merge", "--no-edit", "-m", msg, inp.sha]);
    if (!res.ok) {
      const conflicts = unmergedFiles(worktreeDir);
      return {
        ok: false,
        conflicts,
        failedInputId: inp.id,
        remainingInputs: inputs.slice(i + 1),
        error: res.stderr || res.stdout || "git merge failed for input " + inp.id,
      };
    }
  }
  return { ok: true, headSha: revParse(worktreeDir, "HEAD") };
}

export function verifyWorkCommit(worktreeDir: string, startSha: string): VerifyCommitResult {
  if (isMergeInProgress(worktreeDir)) {
    return { ok: false, reason: "unresolved git merge still in progress" };
  }
  const status = runGit(worktreeDir, ["status", "--porcelain"]);
  if (!status.ok) {
    return { ok: false, reason: "git status failed: " + status.stderr };
  }
  if (status.stdout.length > 0) {
    const preview = status.stdout.split("\n").slice(0, 6).join(", ");
    return { ok: false, reason: "working tree is dirty (uncommitted changes: " + preview + ")" };
  }

  const headRes = runGit(worktreeDir, ["rev-parse", "HEAD"]);
  if (!headRes.ok || !headRes.stdout) {
    return { ok: false, reason: "failed to resolve HEAD" };
  }
  const headSha = headRes.stdout;
  if (headSha === startSha) {
    return { ok: false, reason: "no new commit was created (HEAD is still at start_sha " + startSha.slice(0, 7) + ")" };
  }

  const anc = runGit(worktreeDir, ["merge-base", "--is-ancestor", startSha, headSha]);
  if (!anc.ok) {
    return { ok: false, reason: "HEAD " + headSha.slice(0, 7) + " is not a descendant of start_sha " + startSha.slice(0, 7) };
  }

  return { ok: true, commitSha: headSha };
}

export function checkTreeAtCommit(worktreeDir: string, expectedSha: string): { ok: boolean; reason?: string } {
  const headRes = runGit(worktreeDir, ["rev-parse", "HEAD"]);
  if (!headRes.ok) return { ok: false, reason: "cannot read HEAD" };
  if (headRes.stdout !== expectedSha) {
    return { ok: false, reason: "HEAD moved from " + expectedSha.slice(0, 7) + " to " + headRes.stdout.slice(0, 7) };
  }
  return { ok: true };
}

export function removeWorktree(
  repoDir: string,
  wtPath: string,
  opts?: { deleteBranch?: string },
): void {
  runGit(repoDir, ["worktree", "remove", "--force", wtPath]);
  if (existsSync(wtPath)) {
    rmSync(wtPath, { recursive: true, force: true });
  }
  runGit(repoDir, ["worktree", "prune"]);
  if (opts?.deleteBranch) {
    runGit(repoDir, ["branch", "-D", opts.deleteBranch]);
  }
  // Remove empty graph worktree container dir if nothing left inside
  const parent = dirname(wtPath);
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmSync(parent, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup race
  }
}

export function ffMergeResult(
  repoDir: string,
  graphId: string,
  baseBranch: string,
  baseSha: string,
  resultSha: string,
): FinalMergeResult {
  const fallbackBranch = "graph/" + graphId + "/result";

  const branchShaRes = runGit(repoDir, ["rev-parse", "refs/heads/" + baseBranch]);
  const currentBranchSha = branchShaRes.ok ? branchShaRes.stdout : "";

  if (currentBranchSha !== baseSha) {
    runGit(repoDir, ["branch", "-f", fallbackBranch, resultSha]);
    return {
      fastForwarded: false,
      branch: fallbackBranch,
      resultSha,
      reason:
        "base branch " + baseBranch + " moved from " + baseSha.slice(0, 7) +
        " to " + (currentBranchSha ? currentBranchSha.slice(0, 7) : "unknown"),
    };
  }

  const headBranchRes = runGit(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const checkedOut = headBranchRes.ok && headBranchRes.stdout === baseBranch;

  if (checkedOut) {
    const status = runGit(repoDir, ["status", "--porcelain", "--", ".", ":(exclude).agents/graphs"]);
    if (status.ok && status.stdout.length === 0) {
      const ff = runGit(repoDir, ["merge", "--ff-only", resultSha]);
      if (ff.ok) {
        return { fastForwarded: true, branch: baseBranch, resultSha };
      }
    }
    // Working tree became dirty or ff failed while checked out: leave result branch safely
    runGit(repoDir, ["branch", "-f", fallbackBranch, resultSha]);
    return {
      fastForwarded: false,
      branch: fallbackBranch,
      resultSha,
      reason: "could not fast-forward checked-out branch " + baseBranch + " cleanly",
    };
  }

  // baseBranch is not currently checked out, and still at baseSha: safe atomic ref update
  const upd = runGit(repoDir, ["update-ref", "refs/heads/" + baseBranch, resultSha, baseSha]);
  if (upd.ok) {
    return { fastForwarded: true, branch: baseBranch, resultSha };
  }
  runGit(repoDir, ["branch", "-f", fallbackBranch, resultSha]);
  return {
    fastForwarded: false,
    branch: fallbackBranch,
    resultSha,
    reason: "failed to update ref refs/heads/" + baseBranch + ": " + upd.stderr,
  };
}
