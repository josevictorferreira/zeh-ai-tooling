import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Git worktree, deterministic multi-input merge, commit verification, and
// result branch helpers for a graph run. Never modifies the user's checked-out branch.

const SETUP_TIMEOUT_MS = 10 * 60_000;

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

export interface ResultBranchInfo {
  branch: string;
  resultSha: string;
}

export interface CleanBranchesResult {
  deleted: string[];
  skippedReason?: string;
}

export function cwdSlug(cwd: string): string {
  return resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * Root of the graph's runtime state (worktrees live under `<root>/graph/`).
 * Kept out of `~/.pi/agent`, which a Nix rebuild moves aside and re-copies:
 * a worktree caught in that window disappears under a running session.
 */
export function defaultStateDir(): string {
  return (
    process.env.PI_STATE_DIR ||
    join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi")
  );
}

export function worktreePath(
  repoDir: string,
  graphId: string,
  nodeId: string,
  stateDir = defaultStateDir(),
): string {
  return join(stateDir, "graph", cwdSlug(repoDir), graphId, nodeId);
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// git subcommands that change refs, the index or files (read-only uses such as
// `branch --contains`, `stash list` or `worktree list` stay allowed)
const GIT_WRITE =
  "\\bgit\\b[^|;&\\n]*?\\s(?:reset|checkout|switch|restore|commit|merge|rebase|clean|add|rm|mv|cherry-pick|revert|am|apply|update-ref|update-index|push|pull|" +
  "stash(?!\\s+(?:list|show))|worktree\\s+(?:add|remove|prune|move|repair)|branch\\s+-[dDmMfc])\\b";

/**
 * Matches a shell command that runs a writing git command against the user's
 * own checkout (`cd <repo> && git reset`, `git -C <repo> commit`,
 * `GIT_DIR=<repo>/.git ...`). Subagents work in their worktree; the checkout is
 * the user's and must never change under them.
 */
export function mainCheckoutGitWritePattern(repoDir: string): RegExp {
  // the repo itself (or its .git), not a path below it such as .agents/graphs/...
  const repo = escapeRe(resolve(repoDir)) + "(?:/\\.git)?/?(?=[\\s'\";&|)]|$)";
  return new RegExp("(?=[\\s\\S]*" + repo + ")(?=[\\s\\S]*" + GIT_WRITE + ")");
}

export function branchName(graphId: string, nodeId: string): string {
  return "graph/" + graphId + "/" + nodeId;
}

export function resultBranchName(graphId: string): string {
  return "graph/" + graphId + "/result";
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

export function isMergeResolved(worktreeDir: string): boolean {
  return !isMergeInProgress(worktreeDir) && unmergedFiles(worktreeDir).length === 0 && isCleanWorktree(worktreeDir);
}

function resolveExistingExcludesFile(repoDir: string): string | undefined {
  const configured = runGit(repoDir, ["config", "--path", "core.excludesFile"]);
  if (configured.ok && configured.stdout && existsSync(configured.stdout)) {
    return configured.stdout;
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const defaultPath = join(xdg, "git", "ignore");
  return existsSync(defaultPath) ? defaultPath : undefined;
}

/**
 * Any untracked paths created by `worktree_setup` (e.g. symlinks to directories
 * listed with a trailing slash in `.gitignore`) are added to a per-worktree
 * `core.excludesFile` under the worktree's own gitdir so `git status`,
 * `git add -A`, and `git clean -fd` ignore them without touching the main
 * repository's `.git/info/exclude`.
 */
function excludeWorktreeSetupPaths(repoDir: string, wtPath: string): void {
  const status = spawnSync("git", ["status", "--porcelain", "-z", "--untracked-files=normal"], {
    cwd: wtPath,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (status.status !== 0 || !status.stdout) return;

  const untracked: string[] = [];
  for (const entry of status.stdout.split("\0")) {
    if (entry.startsWith("?? ")) {
      const p = entry.slice(3).replace(/\/+$/, "");
      if (p) untracked.push("/" + p);
    }
  }
  if (untracked.length === 0) return;

  const wtGitDirRes = runGit(wtPath, ["rev-parse", "--git-dir"]);
  if (!wtGitDirRes.ok || !wtGitDirRes.stdout) return;
  const wtGitDir = resolve(wtPath, wtGitDirRes.stdout);

  const extEnabled = runGit(repoDir, ["config", "--bool", "extensions.worktreeConfig"]);
  if (!extEnabled.ok || extEnabled.stdout !== "true") {
    const setExt = runGit(repoDir, ["config", "extensions.worktreeConfig", "true"]);
    if (!setExt.ok) return;
  }

  const lines: string[] = [];
  const existing = resolveExistingExcludesFile(repoDir);
  if (existing) {
    try {
      lines.push(readFileSync(existing, "utf8").trimEnd());
    } catch {
      // ignore unreadable user excludes file
    }
  }
  lines.push("# Auto-excluded untracked entries created by graph worktree_setup", ...untracked);

  const exclPath = join(wtGitDir, "graph-setup-exclude");
  writeFileSync(exclPath, lines.join("\n") + "\n", "utf8");
  runGit(wtPath, ["config", "--worktree", "core.excludesFile", exclPath]);
}

/** `git worktree add` only (fast); pair with `runWorktreeSetupAsync`. */
export function addWorktree(
  repoDir: string,
  graphId: string,
  nodeId: string,
  baseSha: string,
  opts?: { stateDir?: string },
): WorktreeInfo {
  const wtPath = worktreePath(repoDir, graphId, nodeId, opts?.stateDir);
  const branch = branchName(graphId, nodeId);
  mkdirSync(dirname(wtPath), { recursive: true });

  // Prune any stale worktree admin entries (e.g. directory removed after reboot)
  runGit(repoDir, ["worktree", "prune"]);
  if (existsSync(wtPath)) {
    removeWorktree(repoDir, wtPath);
  }

  const add = runGit(repoDir, ["worktree", "add", "-B", branch, wtPath, baseSha]);
  if (!add.ok) {
    throw new Error("git worktree add failed for " + nodeId + ": " + (add.stderr || add.stdout));
  }
  return { path: wtPath, branch, startSha: revParse(wtPath, "HEAD") };
}

function setupError(nodeId: string, code: number | null, stdout: string, stderr: string): Error {
  const detail = (stderr + "\n" + stdout).trim();
  return new Error(
    "worktree_setup failed (exit " + code + ") for " + nodeId + (detail ? ": " + detail.slice(0, 600) : ""),
  );
}

/**
 * Runs `worktree_setup` in the background (the harness keeps polling other
 * nodes meanwhile). On failure the worktree is removed and the promise rejects.
 */
export function runWorktreeSetupAsync(
  repoDir: string,
  wtPath: string,
  nodeId: string,
  setupCmd: string,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("sh", ["-c", setupCmd], { cwd: wtPath, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < 20_000) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 20_000) stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), SETUP_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      removeWorktree(repoDir, wtPath);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        removeWorktree(repoDir, wtPath);
        reject(setupError(nodeId, code, stdout, stderr));
        return;
      }
      excludeWorktreeSetupPaths(repoDir, wtPath);
      resolvePromise();
    });
  });
}

export function createWorktree(
  repoDir: string,
  graphId: string,
  nodeId: string,
  baseSha: string,
  opts?: { setupCmd?: string | null; stateDir?: string },
): WorktreeInfo {
  const wt = addWorktree(repoDir, graphId, nodeId, baseSha, opts);

  if (opts?.setupCmd && opts.setupCmd.trim()) {
    const setup = spawnSync("sh", ["-c", opts.setupCmd], {
      cwd: wt.path,
      encoding: "utf8",
      timeout: SETUP_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (setup.status !== 0) {
      removeWorktree(repoDir, wt.path);
      throw setupError(nodeId, setup.status, setup.stdout ?? "", setup.stderr ?? "");
    }
    excludeWorktreeSetupPaths(repoDir, wt.path);
  }

  return wt;
}

/**
 * Merge additional input commits into `worktreeDir` in the given order using `--no-ff`.
 * On conflict, leaves conflict markers in place (without aborting) so a merge session
 * can resolve and commit, and returns the remaining inputs still to merge afterwards.
 */
export function mergeInputs(worktreeDir: string, inputs: MergeInputRef[]): MergeResult {
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i];
    const msg = "graph: merge input " + inp.id;
    const res = runGit(worktreeDir, ["merge", "--no-ff", "--no-edit", "-m", msg, inp.sha]);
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

export function verifyWorkCommit(
  worktreeDir: string,
  startSha: string,
  opts?: { allowNoCommit?: boolean },
): VerifyCommitResult {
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
    if (opts?.allowNoCommit) {
      return { ok: true, commitSha: headSha };
    }
    return {
      ok: false,
      reason: "no new commit was created (HEAD is still at start_sha " + startSha.slice(0, 7) + ")",
    };
  }

  const anc = runGit(worktreeDir, ["merge-base", "--is-ancestor", startSha, headSha]);
  if (!anc.ok) {
    return {
      ok: false,
      reason: "HEAD " + headSha.slice(0, 7) + " is not a descendant of start_sha " + startSha.slice(0, 7),
    };
  }

  return { ok: true, commitSha: headSha };
}

export function checkTreeAtCommit(worktreeDir: string, expectedSha: string): { ok: boolean; reason?: string } {
  const headRes = runGit(worktreeDir, ["rev-parse", "HEAD"]);
  if (!headRes.ok) return { ok: false, reason: "cannot read HEAD" };
  if (headRes.stdout !== expectedSha) {
    return { ok: false, reason: "HEAD moved from " + expectedSha.slice(0, 7) + " to " + headRes.stdout.slice(0, 7) };
  }
  if (!isCleanWorktree(worktreeDir)) {
    return { ok: false, reason: "validator left uncommitted changes in worktree" };
  }
  return { ok: true };
}

export function resetCleanToCommit(worktreeDir: string, commitSha: string): void {
  runGit(worktreeDir, ["reset", "--hard", commitSha]);
  runGit(worktreeDir, ["clean", "-fd"]);
}

/**
 * If a failed node left uncommitted changes in its worktree, commit them as
 * `graph: wip <nodeId> (failed)` so a remediation node starts from a deterministic commit.
 * Returns the new HEAD SHA if a WIP commit was created, else null.
 */
export function wipCommitIfDirty(worktreeDir: string, nodeId: string): string | null {
  if (!existsSync(worktreeDir)) return null;
  if (isMergeInProgress(worktreeDir)) {
    runGit(worktreeDir, ["merge", "--abort"]);
  }
  if (isCleanWorktree(worktreeDir)) return null;
  const add = runGit(worktreeDir, ["add", "-A"]);
  if (!add.ok) return null;
  const commit = runGit(worktreeDir, ["commit", "--no-verify", "-m", "graph: wip " + nodeId + " (failed)"]);
  if (!commit.ok) return null;
  return revParse(worktreeDir, "HEAD");
}

/**
 * Never throws: returns an error text when the directory could not be deleted
 * (e.g. files a rootless container wrote under a sub-uid), so a cleanup
 * failure cannot take down the harness.
 */
export function removeWorktree(
  repoDir: string,
  wtPath: string,
  opts?: { deleteBranch?: string },
): string | undefined {
  runGit(repoDir, ["worktree", "remove", "--force", wtPath]);
  let error: string | undefined;
  if (existsSync(wtPath)) {
    try {
      rmSync(wtPath, { recursive: true, force: true });
    } catch (err) {
      // container-owned files can only be removed from inside the user namespace
      spawnSync("podman", ["unshare", "rm", "-rf", wtPath], { stdio: "ignore" });
      if (existsSync(wtPath)) error = err instanceof Error ? err.message : String(err);
    }
  }
  runGit(repoDir, ["worktree", "prune"]);
  if (opts?.deleteBranch) {
    runGit(repoDir, ["branch", "-D", opts.deleteBranch]);
  }
  const parent = dirname(wtPath);
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmSync(parent, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup race
  }
  return error;
}

/** True when `wtPath` is a git work tree whose HEAD resolves (its admin dir was not pruned). */
export function isUsableWorktree(wtPath: string): boolean {
  if (!existsSync(wtPath)) return false;
  return runGit(wtPath, ["rev-parse", "--verify", "-q", "HEAD"]).ok;
}

export function setResultBranch(
  repoDir: string,
  graphId: string,
  resultSha: string,
): ResultBranchInfo {
  const branch = resultBranchName(graphId);
  const res = runGit(repoDir, ["branch", "-f", branch, resultSha]);
  if (!res.ok) {
    throw new Error("failed to set result branch " + branch + ": " + (res.stderr || res.stdout));
  }
  return { branch, resultSha };
}

export function listGraphBranches(repoDir: string, graphId: string): string[] {
  const prefix = "refs/heads/graph/" + graphId + "/";
  const res = runGit(repoDir, ["for-each-ref", "--format=%(refname:short)", prefix]);
  if (!res.ok || !res.stdout) return [];
  return res.stdout.split("\n").filter(Boolean);
}

/**
 * Deletes all `graph/<graphId>/*` branches once `graph/<graphId>/result` is
 * merged into `HEAD` (or unconditionally with `{ force: true }`).
 */
export function cleanGraphBranches(
  repoDir: string,
  graphId: string,
  opts?: { force?: boolean },
): CleanBranchesResult {
  const branches = listGraphBranches(repoDir, graphId);
  if (branches.length === 0) {
    return { deleted: [], skippedReason: "No graph/" + graphId + "/* branches found." };
  }

  const headRef = runGit(repoDir, ["symbolic-ref", "--short", "HEAD"]);
  const currentBranch = headRef.ok ? headRef.stdout : undefined;
  if (currentBranch && branches.includes(currentBranch)) {
    return {
      deleted: [],
      skippedReason: "Refused: currently checked out on " + currentBranch + ". Switch branches first.",
    };
  }

  const resBranch = resultBranchName(graphId);
  if (!opts?.force && branches.includes(resBranch)) {
    const resSha = runGit(repoDir, ["rev-parse", resBranch]);
    if (resSha.ok && resSha.stdout && !isAncestor(repoDir, resSha.stdout, "HEAD")) {
      return {
        deleted: [],
        skippedReason:
          "Result branch " +
          resBranch +
          " is not merged into HEAD yet. Merge it first (`git merge --no-ff " +
          resBranch +
          "`) or pass `--force`.",
      };
    }
  }

  const deleted: string[] = [];
  for (const b of branches) {
    const del = runGit(repoDir, ["branch", "-D", b]);
    if (del.ok) deleted.push(b);
  }
  return { deleted };
}

/**
 * Merges `graph/<id>/result` into the checked-out branch of `repoDir` with
 * `--no-ff`. On conflict the merge is aborted so the checkout is left as it was.
 */
export function mergeResultBranch(repoDir: string, graphId: string): { ok: boolean; message: string } {
  const branch = resultBranchName(graphId);
  if (!runGit(repoDir, ["rev-parse", "--verify", "-q", "refs/heads/" + branch]).ok) {
    return { ok: false, message: "No " + branch + " branch; the graph has not finished." };
  }
  const res = runGit(repoDir, ["merge", "--no-ff", "--no-edit", branch]);
  if (!res.ok) {
    const conflicts = unmergedFiles(repoDir);
    if (isMergeInProgress(repoDir)) runGit(repoDir, ["merge", "--abort"]);
    return {
      ok: false,
      message:
        "git merge " + branch + " failed" +
        (conflicts.length ? " with conflicts in " + conflicts.join(", ") + " (merge aborted)" : "") +
        ": " + (res.stderr || res.stdout),
    };
  }
  return { ok: true, message: "Merged " + branch + " (" + revParse(repoDir, "HEAD").slice(0, 7) + ")." };
}
