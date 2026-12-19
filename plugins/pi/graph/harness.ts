import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent } from "./events.ts";
import { checkFindings } from "./findings.ts";
import {
  addWorktree,
  checkTreeAtCommit,
  defaultStateDir,
  diffStat,
  isAncestor,
  isMergeInProgress,
  isMergeResolved,
  isUsableWorktree,
  mergeInputs,
  removeWorktree,
  resetCleanToCommit,
  revParse,
  runWorktreeSetupAsync,
  setResultBranch,
  unmergedFiles,
  verifyWorkCommit,
  wipCommitIfDirty,
  type MergeInputRef,
  type ResultBranchInfo,
} from "./git.ts";
import {
  buildMergePrompt,
  buildReplannerPrompt,
  buildStalledReport,
  buildResearchPrompt,
  buildTimeWarning,
  buildValidationPrompt,
  buildWorkPrompt,
  parseVerdictJson,
  type NodeContext,
  type PriorAttemptContext,
  type UpstreamHandoff,
  type VerdictData,
} from "./prompts.ts";
import { renderMermaid } from "./render.ts";
import { findTerminalNode, plan } from "./scheduler.ts";
import {
  closeSession,
  insertSession,
  load,
  loadNode,
  open,
  patchMeta,
  patchNode,
  patchSession,
  transition,
  type FailurePhase,
  type GraphSnapshot,
  type NodeRecord,
  type NodeWithSessions,
  type SessionRecord,
  type SessionRole,
  type Store,
} from "./store.ts";
import { isLastAssistantEmptyStop, lastAssistantText, readSessionUsage, toolCallsSinceLastUser, type UsageTotals } from "./telemetry.ts";
import { CODE_VERSION } from "./version.ts";

// Deterministic DAG scheduler and node lifecycle harness (§3.8, §3.9).
// No Pi SDK imports — all side effects are injected via GraphRunner so
// every state-machine path is unit-testable under plain `node --test`.

const POLL_MS = 2_000;
const MAX_RESPAWNS = 2;
const MAX_EMPTY_RETRIES = 2;
/** Completion nudges per session; every nudge after the first needs tool calls since the previous one. */
const MAX_NUDGES = 3;
/** Recheck interval for a launch deferred because every subagent model was at its cap. */
const POOL_RETRY_MS = 15_000;
/** Share of a session's time budget after which it is told to wrap up. */
const WARN_FRACTION = 0.8;
/** Wait before each relaunch after a provider error; its length is the retry limit. */
const PROVIDER_BACKOFF_MS = [30_000, 120_000, 300_000];
/** The provider could not be reached at all (DNS, refused or timed-out connection): an outage, not a bad request. */
const NETWORK_ERROR_RE = /EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT|Connect Timeout|Connection error|fetch failed/i;
/** Wait between relaunches during an outage once PROVIDER_BACKOFF_MS is used up; these never fail the node. */
const NETWORK_RETRY_MS = 600_000;
const USAGE_REFRESH_MS = 60_000;
/** Consecutive polls a session must look dead before it is respawned (one bad tmux answer is not a death). */
const DEATH_CONFIRM_POLLS = 3;
/** How often a running node's worktree is checked for lost git metadata. */
const WORKTREE_CHECK_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 60_000;

export type { UsageTotals };

export interface LaunchAgentRequest {
  type: string;
  title: string;
  prompt: string;
  cwd: string;
  model?: string;
  window: string;
  env: Record<string, string>;
}

export interface AgentSnapshot {
  status: "starting" | "running" | "idle" | "exited" | "closed";
  turns: number;
  lastStopReason?: string;
  model?: string;
  sessionFile?: string;
  paneAlive: boolean;
  result?: string;
}

export interface GraphRunner {
  launch(req: LaunchAgentRequest): Promise<{ taskId: string; model?: string; sessionFile?: string }>;
  poll(taskId: string): Promise<AgentSnapshot | undefined>;
  /** `steer` interrupts a running turn between tool calls instead of queueing behind it. */
  send(taskId: string, message: string, opts?: { steer?: boolean }): Promise<void>;
  close(taskId: string): Promise<void>;
  readUsage?(sessionFile: string): Promise<UsageTotals | undefined>;
  isEmptyStop?(sessionFile: string | null | undefined, agent: AgentSnapshot): boolean;
  /** Tool calls made since the latest user message (a nudge); defaults to reading the session file. */
  toolCallsSinceNudge?(sessionFile: string | null | undefined, agent: AgentSnapshot): number;
  /** The agent type's `fallbackModel`, used for relaunches after a provider error. */
  fallbackModel?(agentType: string, failedModel?: string | null): Promise<string | undefined>;
}

type LaunchRoleOptions = { failedInputId?: string; conflicts?: string[]; interrupted?: boolean };

export interface HarnessCallbacks {
  onSnapshot?(snap: GraphSnapshot): void;
  onFailure?(event: { node: NodeRecord; prompt: string }): void;
  /** `report` is a user-facing summary of the blocking nodes and how to resume. */
  onStalled?(snap: GraphSnapshot, report: string): void;
  onDone?(event: { snap: GraphSnapshot; resultBranch: ResultBranchInfo }): void;
  onNotify?(text: string, level: "info" | "warning" | "error"): void;
}

export interface HarnessOptions {
  repoDir: string;
  graphDir: string;
  cliPath: string;
  nodeBin?: string;
  stateDir?: string;
  /** Parent of per-node scratch directories; defaults to `<tmpdir>/pi-graph`. */
  scratchRoot?: string;
  runner: GraphRunner;
  callbacks?: HarnessCallbacks;
  pollMs?: number;
  now?: () => number;
}

interface SetupJob {
  after: "start" | "recover";
  done: boolean;
  error?: string;
}

type ActiveState = "WORKING" | "VALIDATING";

function readOptionalFile(path: string | null | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  try {
    const text = readFileSync(path, "utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstLine(text: string | undefined, max = 300): string {
  const line = (text ?? "").replace(/^\[provider error\]\s*/, "").split("\n")[0].trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export class GraphHarness {
  readonly repoDir: string;
  readonly graphDir: string;
  readonly cliPath: string;
  readonly nodeBin: string;
  readonly stateDir: string;
  readonly scratchRoot: string;
  readonly store: Store;
  private readonly runner: GraphRunner;
  private readonly callbacks: HarnessCallbacks;
  private readonly pollMs: number;
  private readonly now: () => number;

  private timer: ReturnType<typeof setInterval> | undefined;
  private stepping = false;
  private stopped = false;
  private lastMessages = new Map<string, string>();
  private nudges = new Map<string, number>();
  /** Launches waiting for a model slot, replayed with the same arguments. */
  private deferredLaunches = new Map<string, { role: SessionRole; opts?: LaunchRoleOptions }>();
  private emptyRetries = new Map<string, number>();
  private handledTurns = new Map<string, number>();
  private warnedSessions = new Set<string>();
  private usageRefreshedAt = new Map<string, number>();
  /** Last message of an interrupted session, quoted to its replacement. */
  private interruptNotes = new Map<string, string>();
  /** Model override for the next launch after a provider error, keyed `<node>:work|validation`. */
  private nextModel = new Map<string, string>();
  private setups = new Map<string, SetupJob>();
  private lastStalledSig: string | undefined;
  /** Nodes whose failure report this harness run delivered (a restart delivers none again). */
  private reportedNow = new Set<string>();
  /** Consecutive unreachable-provider errors per node. */
  private networkErrors = new Map<string, number>();
  /** True until the first step ends: sessions found dead then died with the previous harness. */
  private firstStep = true;
  /** Polls in a row a session looked dead, keyed by session id. */
  private deadPolls = new Map<string, number>();
  /** Session whose pane could not be confirmed closed, keyed by node: no relaunch until it is. */
  private unclosed = new Map<string, string>();
  private worktreeCheckedAt = new Map<string, number>();

  constructor(opts: HarnessOptions) {
    this.repoDir = opts.repoDir;
    this.graphDir = opts.graphDir;
    this.cliPath = opts.cliPath;
    this.nodeBin = opts.nodeBin ?? process.execPath;
    this.stateDir = opts.stateDir ?? defaultStateDir();
    this.scratchRoot = opts.scratchRoot ?? join(tmpdir(), "pi-graph");
    this.runner = opts.runner;
    this.callbacks = opts.callbacks ?? {};
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.store = open(opts.graphDir);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private event(type: string, node?: string, data?: Record<string, unknown>): void {
    appendEvent(this.graphDir, { ts: this.nowIso(), type, ...(node ? { node } : {}), ...(data ?? {}) });
  }

  private windowName(graphId: string): string {
    return "graph-" + graphId;
  }

  private nodeDir(nodeId: string): string {
    return join(this.graphDir, "nodes", nodeId);
  }

  /** Verdict of a validator that left criteria unverified, kept for the one that continues it. */
  private partialVerdictPath(nodeId: string): string {
    return join(this.nodeDir(nodeId), "verdict.partial.json");
  }

  private blockedPath(nodeId: string): string {
    return join(this.nodeDir(nodeId), "blocked.md");
  }

  private cleanupPath(nodeId: string): string {
    return join(this.nodeDir(nodeId), "cleanup.sh");
  }

  private scratchDir(graphId: string, nodeId: string): string {
    return join(this.scratchRoot, graphId, nodeId);
  }

  private syncOutputs(): void {
    const snap = load(this.store);
    try {
      writeFileSync(join(this.graphDir, "graph.mmd"), renderMermaid(snap), "utf8");
    } catch {
      // non-fatal
    }
    this.callbacks.onSnapshot?.(snap);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    patchMeta(this.store, { harness_pid: process.pid, harness_version: CODE_VERSION });
    this.event("harness-start", undefined, { pid: process.pid, version: CODE_VERSION });
    void this.step();
    this.timer = setInterval(() => {
      void this.step();
    }, this.pollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.stopped = true;
  }

  close(): void {
    this.stop();
    try {
      const snap = load(this.store);
      if (snap.meta.harness_pid === process.pid) {
        patchMeta(this.store, { harness_pid: null });
      }
    } catch {
      // ignore if db already closed
    }
    this.store.close();
  }

  /** Stop loop and close node panes while leaving graph state resumable (§3.3 /graph-stop). */
  async stopAndClosePanes(): Promise<void> {
    this.stop();
    const snap = load(this.store);
    for (const n of snap.nodes) {
      if (n.active_session_id) await this.closeAgent(n.active_session_id, n.id);
    }
    patchMeta(this.store, { harness_pid: null });
    this.event("harness-stop");
    this.syncOutputs();
  }

  async step(): Promise<void> {
    if (this.stepping || this.stopped) return;
    try {
      await this.stepOnce();
    } catch (err) {
      // the loop runs from a timer: a rejection here would be unhandled and take pi down with it
      this.stepping = false;
      this.firstStep = false;
      this.event("harness-error", undefined, { error: errorText(err).slice(0, 600) });
      this.callbacks.onNotify?.("Graph harness error (will retry next tick): " + firstLine(errorText(err), 200), "error");
    }
  }

  private async stepOnce(): Promise<void> {
    this.stepping = true;
    try {
      let snap = load(this.store);
      if (snap.meta.status !== "RUNNING") {
        this.stop();
        return;
      }

      let mutated = false;

      // 1. Poll active WORKING / VALIDATING nodes
      for (const node of snap.nodes) {
        if (node.state !== "WORKING" && node.state !== "VALIDATING") continue;
        const changed = await this.tickActiveNode(node, snap);
        if (changed) mutated = true;
      }

      // 2. Plan & dispatch ready WAITING nodes up to max_parallel
      snap = load(this.store);
      const activeCount = snap.nodes.filter((n) => n.state === "WORKING" || n.state === "VALIDATING").length;
      const schedule = plan(snap.meta, snap.nodes, activeCount);

      for (const node of schedule.launch) {
        const full = loadNode(this.store, node.id);
        if (!full || full.state !== "WAITING") continue;
        await this.startNode(full, snap);
        mutated = true;
      }

      // 3. Emit one failure report per FAILED (or builder-blocked) node; persisted so restarts don't repeat it
      snap = load(this.store);
      for (const node of snap.nodes) {
        if (node.remediated_by || node.failure_notified_at) continue;
        const blocked = node.state === "NEEDS_HUMAN" && node.failure_phase === "blocked";
        if (node.state !== "FAILED" && !blocked) continue;
        patchNode(this.store, node.id, { failure_notified_at: this.nowIso() });
        this.reportedNow.add(node.id);
        this.emitFailure(node, snap);
        this.event("failure-notified", node.id, { phase: node.failure_phase });
        mutated = true;
      }

      // 4. Recompute completion / stall state
      snap = load(this.store);
      const postActiveCount = snap.nodes.filter((n) => n.state === "WORKING" || n.state === "VALIDATING").length;
      const post = plan(snap.meta, snap.nodes, postActiveCount);

      if (post.done) {
        const terminal = findTerminalNode(snap.nodes);
        const resultSha = terminal!.commit_sha!;
        const resultBranch = setResultBranch(this.repoDir, snap.meta.id, resultSha);
        patchMeta(this.store, {
          status: "DONE",
          result_sha: resultSha,
          completed_at: this.nowIso(),
          harness_pid: null,
        });
        this.event("done", undefined, { branch: resultBranch.branch, sha: resultSha });
        this.syncOutputs();
        this.stop();
        this.callbacks.onDone?.({ snap: load(this.store), resultBranch });
        return;
      }

      if (mutated) this.syncOutputs();

      // a FAILED node reported in this run is the planner's to handle; one reported before a restart is not
      const awaitingPlanner = snap.nodes.some(
        (n) => n.state === "FAILED" && !n.remediated_by && this.reportedNow.has(n.id),
      );
      if (post.stalled && !awaitingPlanner) {
        const blockers = snap.nodes
          .filter((n) => !n.remediated_by && (n.state === "NEEDS_HUMAN" || n.state === "FAILED"))
          .sort((a, b) => a.id.localeCompare(b.id));
        const blocking = blockers.map((n) => n.id + ":" + n.state).join(",");
        if (blocking && blocking !== this.lastStalledSig) {
          this.lastStalledSig = blocking;
          this.event("stalled", undefined, { blocking });
          this.callbacks.onStalled?.(
            snap,
            buildStalledReport({
              graphId: snap.meta.id,
              graphDir: this.graphDir,
              cliPath: this.cliPath,
              nodeBin: this.nodeBin,
              blockers,
              reportedNow: this.reportedNow,
            }),
          );
        }
      } else {
        this.lastStalledSig = undefined;
      }
    } finally {
      this.stepping = false;
      this.firstStep = false;
    }
  }

  private async collectUsage(sessionFile: string | null | undefined): Promise<UsageTotals | undefined> {
    if (!sessionFile) return undefined;
    if (this.runner.readUsage) {
      return this.runner.readUsage(sessionFile);
    }
    return readSessionUsage(sessionFile);
  }

  /** Runs the commands a session registered in its node's cleanup.sh, then removes the file (§A8). */
  private async runCleanup(nodeId: string): Promise<void> {
    const path = this.cleanupPath(nodeId);
    const script = readOptionalFile(path);
    if (!script) return;
    try {
      unlinkSync(path);
    } catch {
      // ignore
    }
    const code = await new Promise<number | null>((resolveCode) => {
      const child = spawn("sh", ["-c", script], { cwd: this.nodeDir(nodeId), stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGKILL"), CLEANUP_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        resolveCode(null);
      });
      child.on("close", (exit) => {
        clearTimeout(timer);
        resolveCode(exit);
      });
    });
    this.event("cleanup", nodeId, { exit: code });
  }

  private async closeAgent(sessionId: string, nodeId: string): Promise<void> {
    try {
      await this.runner.close(sessionId);
    } catch (err) {
      // the pane may still be running: launchRole waits for it rather than start a second session beside it
      this.unclosed.set(nodeId, sessionId);
      this.event("close-failed", nodeId, { session: sessionId, error: firstLine(errorText(err), 300) });
    }
    this.deadPolls.delete(sessionId);
    this.worktreeCheckedAt.delete(nodeId);
    await this.runCleanup(nodeId);
  }

  /** Retry closing a session whose pane could not be confirmed gone; true once nothing is left running. */
  private async closeLeftover(nodeId: string): Promise<boolean> {
    const sessionId = this.unclosed.get(nodeId);
    if (!sessionId) return true;
    try {
      await this.runner.close(sessionId);
    } catch {
      return false;
    }
    this.unclosed.delete(nodeId);
    this.event("close-confirmed", nodeId, { session: sessionId });
    return true;
  }

  /** Close the pane, run cleanup, and record the session's outcome, reason, file and usage. */
  private async endSession(
    nodeId: string,
    sessionId: string,
    agent: AgentSnapshot | undefined,
    session: SessionRecord | undefined,
    outcome: string,
    reason?: string,
  ): Promise<void> {
    const sessionFile = agent?.sessionFile ?? session?.session_file ?? null;
    const usage = await this.collectUsage(sessionFile);
    await this.closeAgent(sessionId, nodeId);
    closeSession(this.store, sessionId, {
      ended_at: this.nowIso(),
      outcome,
      reason: reason ?? null,
      model: agent?.model ?? session?.model ?? null,
      session_file: sessionFile,
      input_tokens: usage?.inputTokens,
      cache_read_tokens: usage?.cacheReadTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });
    this.warnedSessions.delete(sessionId);
    this.usageRefreshedAt.delete(sessionId);
    this.event("session-end", nodeId, { session: sessionId, outcome, reason });
  }

  private async maybeRetryEmptyStop(
    nodeId: string,
    sessionId: string,
    agent: AgentSnapshot,
    sessionFile: string | null | undefined,
  ): Promise<boolean> {
    const count = this.emptyRetries.get(sessionId) ?? 0;
    if (count >= MAX_EMPTY_RETRIES) return false;
    const isEmpty = this.runner.isEmptyStop
      ? this.runner.isEmptyStop(sessionFile, agent)
      : isLastAssistantEmptyStop(sessionFile);
    if (!isEmpty) return false;
    this.emptyRetries.set(sessionId, count + 1);
    this.handledTurns.set(sessionId, agent.turns);
    this.event("empty-stop-retry", nodeId, { session: sessionId, attempt: count + 1 });
    await this.runner.send(
      sessionId,
      "Your previous response ended with no text or tool calls. Please continue your task.",
    );
    return true;
  }

  /**
   * A session gets one completion nudge, and another (up to MAX_NUDGES) only when it
   * made tool calls since the previous one: an agent that keeps working but stops
   * early is nudged again, one that just replies is not.
   */
  private canNudge(sessionId: string, agent: AgentSnapshot, sessionFile: string | null | undefined): boolean {
    const count = this.nudges.get(sessionId) ?? 0;
    if (count === 0) return true;
    if (count >= MAX_NUDGES) return false;
    const calls = this.runner.toolCallsSinceNudge
      ? this.runner.toolCallsSinceNudge(sessionFile, agent)
      : toolCallsSinceLastUser(sessionFile);
    return calls > 0;
  }

  private async nudge(nodeId: string, sessionId: string, agent: AgentSnapshot, message: string): Promise<void> {
    this.nudges.set(sessionId, (this.nudges.get(sessionId) ?? 0) + 1);
    this.handledTurns.set(sessionId, agent.turns);
    // the reasons are the "- " lines; the header alone says nothing in the log
    const reasons = message.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2, 300));
    this.event("nudge", nodeId, {
      session: sessionId,
      message: firstLine(message, 200),
      ...(reasons.length > 0 ? { reasons } : {}),
    });
    await this.runner.send(sessionId, message);
  }

  private async failNode(
    node: NodeRecord,
    from: ActiveState,
    phase: FailurePhase,
    reason: string,
    opts?: { lastMessage?: string; commitWip?: boolean },
  ): Promise<void> {
    if (opts?.lastMessage) {
      this.lastMessages.set(node.id, opts.lastMessage);
    }
    this.setups.delete(node.id);
    let commitSha = node.commit_sha;
    if (node.worktree_path && existsSync(node.worktree_path)) {
      // a research node's tree holds nothing worth keeping
      if (opts?.commitWip && !node.research) {
        const wipSha = wipCommitIfDirty(node.worktree_path, node.id);
        if (wipSha) {
          commitSha = wipSha;
        } else if (from === "WORKING" && node.start_sha) {
          // clean tree, but commits already made: keep them for remediation / retry
          const head = revParse(node.worktree_path, "HEAD");
          if (head !== node.start_sha && isAncestor(node.worktree_path, node.start_sha, head)) commitSha = head;
        }
      }
      this.removeNodeWorktree(node.id, node.worktree_path);
    }
    transition(this.store, node.id, from, "FAILED", {
      failure_phase: phase,
      failure_reason: reason,
      failed_from: from,
      failure_notified_at: null,
      commit_sha: commitSha ?? null,
      active_session_id: null,
      setup_started_at: null,
      completed_at: this.nowIso(),
    });
    this.event("failed", node.id, { phase, from, reason, commit: commitSha ?? undefined });
  }

  private removeNodeWorktree(nodeId: string, wt: string): void {
    const error = removeWorktree(this.repoDir, wt);
    if (error) this.event("worktree-remove-failed", nodeId, { path: wt, error: firstLine(error, 300) });
  }

  private emitFailure(node: NodeWithSessions, snap: GraphSnapshot): void {
    const downstream = snap.nodes.filter(
      (n) => n.state === "WAITING" && !n.remediated_by && n.input_node_ids.includes(node.id),
    );
    const verdictRaw = readOptionalFile(node.verdict_path);
    const verdict: VerdictData | null = verdictRaw ? parseVerdictJson(verdictRaw) : null;
    const last = node.sessions[node.sessions.length - 1];
    const prompt = buildReplannerPrompt({
      graphDir: this.graphDir,
      cliPath: this.cliPath,
      nodeBin: this.nodeBin,
      node,
      verdict,
      lastMessage: this.lastMessages.get(node.id),
      lastSession: last
        ? { role: last.role, model: last.model, sessionFile: last.session_file, outcome: last.outcome, reason: last.reason }
        : undefined,
      downstreamNodes: downstream,
      atDepthLimit: node.rework_depth >= node.max_rework_depth,
    });
    this.callbacks.onFailure?.({ node, prompt });
  }

  private collectUpstreamHandoffs(node: NodeRecord, snap: GraphSnapshot): UpstreamHandoff[] {
    const byId = new Map(snap.nodes.map((n) => [n.id, n]));
    const list: UpstreamHandoff[] = [];
    for (const inpId of [...node.input_node_ids].sort()) {
      const inp = byId.get(inpId);
      if (!inp) continue;
      list.push({
        id: inp.id,
        commitSha: inp.commit_sha,
        handoffPath: inp.handoff_path,
        content: readOptionalFile(inp.handoff_path),
      });
    }
    return list;
  }

  private collectPriorAttempt(node: NodeRecord, snap: GraphSnapshot): PriorAttemptContext | undefined {
    if (!node.remediates) return undefined;
    const prior = snap.nodes.find((n) => n.id === node.remediates);
    if (!prior) return undefined;
    const stat =
      prior.start_sha && prior.commit_sha ? diffStat(this.repoDir, prior.start_sha, prior.commit_sha) : undefined;
    const verdictRaw = readOptionalFile(prior.verdict_path);
    return {
      node: prior,
      verdict: verdictRaw ? parseVerdictJson(verdictRaw) : null,
      verdictRaw,
      diffStat: stat || undefined,
    };
  }

  private modelKey(nodeId: string, role: SessionRole): string {
    return nodeId + ":" + (role === "validation" ? "validation" : "work");
  }

  private async launchRole(
    node: NodeRecord,
    snap: GraphSnapshot,
    role: SessionRole,
    opts?: LaunchRoleOptions,
  ): Promise<void> {
    if (!(await this.closeLeftover(node.id))) {
      // the previous session's pane may still be working in this worktree: try again on a later tick
      if (!this.deferredLaunches.has(node.id)) this.event("close-wait", node.id, { role, session: this.unclosed.get(node.id) });
      this.deferredLaunches.set(node.id, { role, opts });
      patchNode(this.store, node.id, {
        active_session_id: null,
        retry_after: new Date(this.now() + POOL_RETRY_MS).toISOString(),
      });
      return;
    }
    const wt = node.worktree_path!;
    const upstreamHandoffs = this.collectUpstreamHandoffs(node, snap);
    const nDir = this.nodeDir(node.id);
    mkdirSync(nDir, { recursive: true });
    const scratch = this.scratchDir(snap.meta.id, node.id);
    mkdirSync(scratch, { recursive: true });
    const planPath = join(this.graphDir, "plan.md");
    const context: NodeContext = {
      planPath: existsSync(planPath) ? planPath : undefined,
      scratchDir: scratch,
      cleanupPath: this.cleanupPath(node.id),
      allowedSideEffects: snap.meta.allowed_side_effects,
      timeBudgetMin: snap.meta.node_timeout_min,
    };
    const goal = snap.meta.summary?.trim() || snap.meta.goal;
    // after a harness restart the in-memory note is gone: fall back to the dead session's transcript
    const previousSessionFile = opts?.interrupted
      ? // same role only: a validator must never be handed the builder's words
        loadNode(this.store, node.id)?.sessions.filter((s) => s.role === role && s.session_file && existsSync(s.session_file)).at(-1)?.session_file ?? undefined
      : undefined;
    const previousMessage = opts?.interrupted
      ? this.interruptNotes.get(node.id) ?? lastAssistantText(previousSessionFile)
      : undefined;
    this.interruptNotes.delete(node.id);
    // provider_errors is back at 0 after `retry`, whose explicit models then win over a fallback
    if (node.provider_errors === 0) this.nextModel.delete(this.modelKey(node.id, role));
    const override = this.nextModel.get(this.modelKey(node.id, role));

    let type: string;
    let model: string | undefined;
    let prompt: string;

    if (role === "merge") {
      // Conflict resolution runs as a `merge` session of the node's work_agent (§3.7, §6)
      type = node.work_agent;
      model = override ?? node.work_model ?? undefined;
      prompt = buildMergePrompt({
        node,
        failedInputId: opts?.failedInputId ?? "upstream",
        conflicts: opts?.conflicts ?? unmergedFiles(wt),
        upstreamHandoffs,
        interrupted: opts?.interrupted,
      });
    } else if (role === "work" && node.research) {
      type = node.work_agent;
      model = override ?? node.work_model ?? undefined;
      prompt = buildResearchPrompt({
        goal,
        node,
        findingsPath: node.handoff_path!,
        blockedPath: this.blockedPath(node.id),
        upstreamHandoffs,
        interrupted: opts?.interrupted,
        previousMessage,
        context,
      });
    } else if (role === "work") {
      type = node.work_agent;
      model = override ?? node.work_model ?? undefined;
      prompt = buildWorkPrompt({
        goal,
        node,
        handoffPath: node.handoff_path!,
        blockedPath: this.blockedPath(node.id),
        upstreamHandoffs,
        priorAttempt: this.collectPriorAttempt(node, snap),
        interrupted: opts?.interrupted,
        previousMessage,
        previousSessionFile,
        context,
      });
    } else {
      type = node.validator_agent;
      model = override ?? node.validator_model ?? undefined;
      prompt = buildValidationPrompt({
        goal,
        node,
        baseSha: snap.meta.base_sha,
        startSha: node.start_sha!,
        commitSha: node.commit_sha!,
        verdictPath: node.verdict_path!,
        interrupted: opts?.interrupted,
        previousMessage,
        previousSessionFile,
        partialVerdict: parseVerdictJson(readOptionalFile(this.partialVerdictPath(node.id)) ?? ""),
        context,
      });
    }

    const env: Record<string, string> = {
      PI_GRAPH_DIR: this.graphDir,
      PI_GRAPH_NODE_DIR: nDir,
      PI_GRAPH_ROLE: node.research && role === "work" ? "research" : role,
      PI_GRAPH_SCRATCH: scratch,
      PI_GRAPH_CLEANUP: this.cleanupPath(node.id),
      // worktrees never carry a CodeGraph index
      CODEGRAPH_AUTO_INIT: "0",
      CODEGRAPH_DISABLE: "1",
    };
    if (role === "validation" && node.verdict_path) {
      env.PI_GRAPH_VERDICT_PATH = node.verdict_path;
    }

    let launched;
    try {
      launched = await this.runner.launch({
        type,
        title: role + ":" + node.id,
        prompt,
        cwd: wt,
        model,
        window: this.windowName(snap.meta.id),
        env,
      });
    } catch (err) {
      if ((err as { code?: string }).code === "MODEL_POOL_FULL") {
        // every model is at its machine-wide cap: keep the node and try again on a later tick
        if (previousMessage) this.interruptNotes.set(node.id, previousMessage);
        if (!this.deferredLaunches.has(node.id)) this.event("pool-wait", node.id, { role, reason: errorText(err) });
        this.deferredLaunches.set(node.id, { role, opts });
        patchNode(this.store, node.id, {
          active_session_id: null,
          retry_after: new Date(this.now() + POOL_RETRY_MS).toISOString(),
        });
        return;
      }
      this.deferredLaunches.delete(node.id);
      // no pane to wait for: fail the node rather than reject the step (which would crash pi)
      const state = role === "validation" ? "VALIDATING" : "WORKING";
      await this.failNode(node, state, "crash", "launch failed: " + errorText(err), {
        commitWip: state === "WORKING",
      });
      return;
    }

    this.deferredLaunches.delete(node.id);
    this.handledTurns.set(launched.taskId, 0);
    insertSession(this.store, {
      id: launched.taskId,
      node_id: node.id,
      role,
      model: launched.model ?? model ?? null,
      session_file: launched.sessionFile ?? null,
      started_at: this.nowIso(),
    });
    patchNode(this.store, node.id, {
      active_session_id: launched.taskId,
      deadline_from: this.nowIso(),
      retry_after: null,
    });
    this.event("launch", node.id, {
      session: launched.taskId,
      role,
      agent: type,
      model: launched.model ?? model,
      interrupted: opts?.interrupted || undefined,
    });
  }

  private remainingInputsToMerge(node: NodeRecord, snap: GraphSnapshot): MergeInputRef[] {
    const byId = new Map(snap.nodes.map((n) => [n.id, n]));
    const wt = node.worktree_path!;
    const remaining: MergeInputRef[] = [];
    for (const id of [...node.input_node_ids].sort()) {
      const inp = byId.get(id);
      if (!inp?.commit_sha) continue;
      if (!isAncestor(wt, inp.commit_sha, "HEAD")) {
        remaining.push({ id: inp.id, sha: inp.commit_sha });
      }
    }
    return remaining;
  }

  private async startNode(node: NodeWithSessions, snap: GraphSnapshot): Promise<void> {
    const nDir = this.nodeDir(node.id);
    mkdirSync(nDir, { recursive: true });
    // a research node's output is its findings; downstream prompts quote it like a handoff
    const handoffPath = join(nDir, node.research ? "findings.md" : "handoff.md");
    const verdictPath = join(nDir, "verdict.json");

    const byId = new Map(snap.nodes.map((n) => [n.id, n]));
    let baseSha: string;

    if (node.remediates) {
      // Remediation node starts from the failed node's commit_sha (§3.7)
      const prior = byId.get(node.remediates);
      baseSha = prior?.commit_sha ?? prior?.start_sha ?? snap.meta.base_sha!;
    } else if (node.commit_sha) {
      // `retry` after a work-phase crash: continue from the committed (or WIP) work
      baseSha = node.commit_sha;
    } else {
      const sorted = [...node.input_node_ids].sort();
      baseSha = sorted.length === 0 ? snap.meta.base_sha! : byId.get(sorted[0])!.commit_sha!;
    }

    transition(this.store, node.id, "WAITING", "WORKING", {
      started_at: node.started_at ?? this.nowIso(),
      handoff_path: handoffPath,
      verdict_path: verdictPath,
    });
    this.event("start", node.id, { base: baseSha, resumed: node.commit_sha ? true : undefined });

    await this.prepareWorktree(loadNode(this.store, node.id)!, baseSha, "start", snap);
  }

  /**
   * Creates the node's worktree at `ref`. With `worktree_setup`, the setup runs
   * in the background and the node continues on a later tick (§A5).
   */
  private async prepareWorktree(
    node: NodeRecord,
    ref: string,
    after: SetupJob["after"],
    snap: GraphSnapshot,
  ): Promise<void> {
    const state = node.state as ActiveState;
    let wt;
    try {
      wt = addWorktree(this.repoDir, snap.meta.id, node.id, ref, { stateDir: this.stateDir });
    } catch (err) {
      await this.failNode(node, state, "crash", errorText(err));
      return;
    }
    const resumed = node.commit_sha !== null && state === "WORKING";
    patchNode(this.store, node.id, {
      worktree_path: wt.path,
      branch_name: wt.branch,
      ...(after === "start" && !resumed ? { start_sha: wt.startSha } : {}),
    });

    // the investigator reads code and docs and needs no dependencies; a QA research run starts the app
    const setupCmd = node.research && node.work_agent === "investigator" ? undefined : snap.meta.worktree_setup?.trim();
    if (setupCmd) {
      const job: SetupJob = { after, done: false };
      this.setups.set(node.id, job);
      patchNode(this.store, node.id, { setup_started_at: this.nowIso() });
      this.event("setup-start", node.id);
      runWorktreeSetupAsync(this.repoDir, wt.path, node.id, setupCmd).then(
        () => {
          job.done = true;
        },
        (err) => {
          job.done = true;
          job.error = errorText(err);
        },
      );
      return;
    }
    await this.afterWorktreeReady(loadNode(this.store, node.id)!, after, snap);
  }

  private async afterWorktreeReady(node: NodeRecord, after: SetupJob["after"], snap: GraphSnapshot): Promise<void> {
    if (after === "recover") {
      await this.launchRecovery(node, snap);
      return;
    }
    await this.mergeRemainingThenProceed(node, snap, {});
  }

  /** Merge any inputs not yet in HEAD, then start work (or validation for a validation-only node). */
  private async mergeRemainingThenProceed(
    node: NodeRecord,
    snap: GraphSnapshot,
    opts: { interrupted?: boolean },
  ): Promise<void> {
    const wt = node.worktree_path!;
    const remaining = node.remediates ? [] : this.remainingInputsToMerge(node, snap);
    if (remaining.length > 0) {
      const mergeRes = mergeInputs(wt, remaining);
      this.event("merge-inputs", node.id, {
        inputs: remaining.map((r) => r.id),
        ok: mergeRes.ok,
        conflicts: mergeRes.conflicts?.length ? mergeRes.conflicts : undefined,
      });
      if (!mergeRes.ok) {
        if (mergeRes.conflicts && mergeRes.conflicts.length > 0) {
          await this.launchRole(node, snap, "merge", {
            failedInputId: mergeRes.failedInputId,
            conflicts: mergeRes.conflicts,
          });
          return;
        }
        await this.failNode(node, "WORKING", "merge", mergeRes.error ?? "git merge failed", { commitWip: true });
        return;
      }
      // a resumed node keeps its original start_sha so earlier commits still count as its work
      if (node.commit_sha === null) patchNode(this.store, node.id, { start_sha: mergeRes.headSha! });
    }
    await this.proceedToWork(loadNode(this.store, node.id)!, snap, opts);
  }

  private async proceedToWork(node: NodeRecord, snap: GraphSnapshot, opts: { interrupted?: boolean }): Promise<void> {
    if (node.validation_only) {
      const head = revParse(node.worktree_path!, "HEAD");
      transition(this.store, node.id, "WORKING", "VALIDATING", { commit_sha: head, active_session_id: null });
      this.event("validation-only", node.id, { commit: head });
      await this.launchRole(loadNode(this.store, node.id)!, snap, "validation");
      return;
    }
    await this.launchRole(node, snap, "work", { interrupted: opts.interrupted });
  }

  /** Relaunch the right role for a node whose worktree exists but has no session. */
  private async launchRecovery(node: NodeRecord, snap: GraphSnapshot): Promise<void> {
    if (node.state === "VALIDATING") {
      await this.launchRole(node, snap, "validation", { interrupted: true });
    } else if (isMergeInProgress(node.worktree_path!)) {
      await this.launchRole(node, snap, "merge", { interrupted: true });
    } else {
      await this.mergeRemainingThenProceed(node, snap, { interrupted: true });
    }
  }

  /** Bring back a node with no active session: reuse its worktree, or recreate it first. */
  private async recoverNode(node: NodeRecord, snap: GraphSnapshot): Promise<void> {
    const usable = node.worktree_path ? isUsableWorktree(node.worktree_path) : false;
    if (usable && !node.setup_started_at) {
      await this.launchRecovery(node, snap);
      return;
    }
    if (node.worktree_path && existsSync(node.worktree_path)) {
      // setup interrupted by a restart, or git metadata lost (pruned admin dir): rebuild from the branch
      if (!usable) this.event("worktree-broken", node.id, { path: node.worktree_path });
      this.removeNodeWorktree(node.id, node.worktree_path);
    }
    if (node.setup_started_at) patchNode(this.store, node.id, { setup_started_at: null });
    const ref =
      node.branch_name ??
      (node.state === "VALIDATING" ? node.commit_sha : node.start_sha) ??
      snap.meta.base_sha!;
    await this.prepareWorktree(loadNode(this.store, node.id)!, ref, "recover", snap);
  }

  private async respawnOrFail(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    role: SessionRole,
    reason: string,
    opts?: {
      lastMessage?: string;
      providerError?: boolean;
      model?: string | null;
      harnessRestart?: boolean;
      /** Lost to the host (e.g. the worktree's git metadata vanished), not to the session. */
      environment?: boolean;
    },
  ): Promise<void> {
    if (opts?.lastMessage) this.interruptNotes.set(node.id, opts.lastMessage);
    const state = node.state as ActiveState;

    if (opts?.harnessRestart || opts?.environment) {
      // not through any fault of the node: no respawn budget used
      patchNode(this.store, node.id, { active_session_id: null });
      this.event("respawn", node.id, opts.harnessRestart ? { reason, harness_restart: true } : { reason, environment: true });
      await this.recoverNode(loadNode(this.store, node.id)!, snap);
      return;
    }

    if (opts?.providerError && NETWORK_ERROR_RE.test(reason)) {
      // An outage ends on its own: keep trying, slowly, without spending the provider retry budget.
      const count = this.networkErrors.get(node.id) ?? 0;
      this.networkErrors.set(node.id, count + 1);
      const delay = PROVIDER_BACKOFF_MS[count] ?? NETWORK_RETRY_MS;
      patchNode(this.store, node.id, {
        active_session_id: null,
        retry_after: new Date(this.now() + delay).toISOString(),
      });
      this.event("respawn", node.id, { reason, delay_s: delay / 1000, network_error: true });
      // one notice when it starts and one when it settles into the slow retry, not one per attempt
      if (count === 0 || count === PROVIDER_BACKOFF_MS.length) {
        this.callbacks.onNotify?.(
          "Graph node " + node.id + ": " + reason + "; " +
            (count === 0
              ? "retrying in " + Math.round(delay / 1000) + "s"
              : "provider still unreachable, retrying every " + Math.round(NETWORK_RETRY_MS / 60_000) + " min until it answers"),
          "warning",
        );
      }
      return;
    }

    if (opts?.providerError) {
      // Provider errors back off and may switch model; they do not use the crash respawn budget (§A3).
      if (node.provider_errors < PROVIDER_BACKOFF_MS.length) {
        const delay = PROVIDER_BACKOFF_MS[node.provider_errors];
        const key = this.modelKey(node.id, role);
        const agentType = role === "validation" ? node.validator_agent : node.work_agent;
        const fallback = await this.runner.fallbackModel?.(agentType, opts.model);
        if (fallback) {
          if (opts.model === fallback) this.nextModel.delete(key);
          else this.nextModel.set(key, fallback);
        }
        patchNode(this.store, node.id, {
          provider_errors: node.provider_errors + 1,
          active_session_id: null,
          retry_after: new Date(this.now() + delay).toISOString(),
        });
        const nextModel = this.nextModel.get(key);
        this.event("respawn", node.id, { reason, delay_s: delay / 1000, model: nextModel, provider_error: true });
        this.callbacks.onNotify?.(
          "Graph node " + node.id + ": " + reason + "; retrying in " + Math.round(delay / 1000) + "s" +
            (nextModel ? " on " + nextModel : ""),
          "warning",
        );
        return;
      }
      await this.failNode(node, state, "crash", reason + " (provider retry limit exceeded)", {
        lastMessage: opts.lastMessage,
        commitWip: state === "WORKING",
      });
      return;
    }

    if (node.respawns < MAX_RESPAWNS) {
      patchNode(this.store, node.id, { respawns: node.respawns + 1, active_session_id: null });
      this.event("respawn", node.id, { reason, attempt: node.respawns + 1 });
      await this.recoverNode(loadNode(this.store, node.id)!, snap);
      return;
    }

    await this.failNode(node, state, "crash", reason + " (respawn limit exceeded)", {
      lastMessage: opts?.lastMessage,
      commitWip: state === "WORKING",
    });
  }

  private async tickActiveNode(node: NodeWithSessions, snap: GraphSnapshot): Promise<boolean> {
    // Background worktree_setup
    const job = this.setups.get(node.id);
    if (job) {
      if (!job.done) return false;
      this.setups.delete(node.id);
      patchNode(this.store, node.id, { setup_started_at: null });
      const fresh = loadNode(this.store, node.id)!;
      if (job.error) {
        this.event("setup-failed", node.id, { error: firstLine(job.error) });
        await this.failNode(fresh, fresh.state as ActiveState, "crash", job.error);
        return true;
      }
      this.event("setup-done", node.id);
      await this.afterWorktreeReady(fresh, job.after, snap);
      return true;
    }

    const activeSession = node.sessions.find((s) => s.id === node.active_session_id);
    const role: SessionRole =
      activeSession?.role ?? (node.state === "VALIDATING" ? "validation" : "work");

    // No session: backoff wait, or recovery (crash mid-transition, restart, provider retry)
    if (!node.active_session_id) {
      if (node.retry_after && this.now() < Date.parse(node.retry_after)) return false;
      const deferred = this.deferredLaunches.get(node.id);
      if (deferred && node.worktree_path && existsSync(node.worktree_path)) {
        await this.launchRole(node, snap, deferred.role, deferred.opts);
        return true;
      }
      this.deferredLaunches.delete(node.id);
      await this.recoverNode(node, snap);
      return true;
    }

    const sessionId = node.active_session_id;
    const agent = await this.runner.poll(sessionId);
    let touched = false;

    // Persist the session file as soon as it is known (§A2), and refresh usage of long sessions
    if (agent?.sessionFile && activeSession && activeSession.session_file !== agent.sessionFile) {
      patchSession(this.store, sessionId, { session_file: agent.sessionFile });
      touched = true;
    }
    const sessionFile = agent?.sessionFile ?? activeSession?.session_file;
    if (agent && sessionFile && (agent.status === "running" || agent.status === "starting")) {
      const last = this.usageRefreshedAt.get(sessionId);
      if (last === undefined) {
        this.usageRefreshedAt.set(sessionId, this.now());
      } else if (this.now() - last >= USAGE_REFRESH_MS) {
        this.usageRefreshedAt.set(sessionId, this.now());
        const usage = await this.collectUsage(sessionFile);
        if (usage) {
          patchSession(this.store, sessionId, {
            input_tokens: usage.inputTokens,
            cache_read_tokens: usage.cacheReadTokens,
            output_tokens: usage.outputTokens,
            cost: usage.cost,
          });
          touched = true;
        }
      }
    }

    // Per-session time budget (§A1): warn at 80%, stop at 100%
    const deadlineFrom = node.deadline_from ?? node.started_at;
    if (deadlineFrom) {
      const budgetMs = snap.meta.node_timeout_min * 60_000;
      const elapsedMs = this.now() - Date.parse(deadlineFrom);
      if (elapsedMs >= budgetMs) {
        const reason = role + " session timed out after " + snap.meta.node_timeout_min + " minutes";
        await this.endSession(node.id, sessionId, agent, activeSession, "timeout", reason);
        this.event("timeout", node.id, { session: sessionId, role });
        await this.respawnOrFail(loadNode(this.store, node.id)!, snap, role, reason, { lastMessage: agent?.result });
        return true;
      }
      const running = agent && (agent.status === "running" || agent.status === "starting");
      if (running && elapsedMs >= WARN_FRACTION * budgetMs && !this.warnedSessions.has(sessionId)) {
        this.warnedSessions.add(sessionId);
        const minutesLeft = (budgetMs - elapsedMs) / 60_000;
        this.event("time-warning", node.id, { session: sessionId, minutes_left: Math.round(minutesLeft) });
        try {
          await this.runner.send(
            sessionId,
            buildTimeWarning({ role: node.research && role === "work" ? "research" : role, minutesLeft, handoffPath: node.handoff_path, verdictPath: node.verdict_path }),
            { steer: true },
          );
        } catch {
          // the session may have just ended; the next tick handles it
        }
      }
    }

    // Still starting or actively running
    if (agent && (agent.status === "starting" || (agent.status === "running" && agent.paneAlive))) {
      this.deadPolls.delete(sessionId);
      if (await this.checkWorktreeHealth(node, snap, sessionId, agent, activeSession, role)) return true;
      return touched;
    }

    // Idle with error stop reason: provider error (the child already retried in-session)
    if (agent && agent.status === "idle" && agent.lastStopReason === "error") {
      const reason = "provider error: " + (firstLine(agent.result) || "unknown error");
      const model = agent.model ?? activeSession?.model ?? null;
      await this.endSession(node.id, sessionId, agent, activeSession, "error", reason);
      await this.respawnOrFail(loadNode(this.store, node.id)!, snap, role, reason, {
        lastMessage: agent.result,
        providerError: true,
        model,
      });
      return true;
    }

    // Settled normally with a new turn beyond last handled turn
    const prevTurns = this.handledTurns.get(sessionId) ?? 0;
    if (agent && agent.status === "idle" && agent.turns > prevTurns) {
      this.networkErrors.delete(node.id);
      if (role === "merge") {
        await this.handleMergeSettled(node, snap, agent, activeSession);
      } else if (role === "work") {
        await this.handleWorkSettled(node, snap, agent, activeSession);
      } else {
        await this.handleValidationSettled(node, snap, agent, activeSession);
      }
      return true;
    }

    // Waiting for a nudged session to start/complete its next turn
    if (agent && agent.status === "idle" && agent.paneAlive && agent.turns <= prevTurns) {
      this.deadPolls.delete(sessionId);
      return touched;
    }

    // Crashed / exited / pane vanished -> heartbeat case 4 (respawn), once it has looked dead for a few polls
    // (a session found dead by a fresh harness died with the previous one: no need to wait)
    const restartLoss = !agent && this.firstStep;
    if (!restartLoss) {
      const polls = (this.deadPolls.get(sessionId) ?? 0) + 1;
      this.deadPolls.set(sessionId, polls);
      if (polls < DEATH_CONFIRM_POLLS) return touched;
    }
    this.deadPolls.delete(sessionId);
    const reason = agent ? "subagent " + agent.status + " unexpectedly (pane " + (agent.paneAlive ? "alive" : "gone") + ")" : "subagent task record vanished";
    await this.endSession(node.id, sessionId, agent, activeSession, "crash", reason);
    await this.respawnOrFail(loadNode(this.store, node.id)!, snap, role, reason, {
      lastMessage: agent?.result,
      harnessRestart: restartLoss,
    });
    return true;
  }

  /**
   * A worktree whose git metadata vanished (pruned admin dir after its files
   * were moved away and back) cannot be committed in or verified: stop the
   * session now instead of letting it work blind until it ends.
   */
  private async checkWorktreeHealth(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    sessionId: string,
    agent: AgentSnapshot,
    session: SessionRecord | undefined,
    role: SessionRole,
  ): Promise<boolean> {
    const wt = node.worktree_path;
    if (!wt) return false;
    const last = this.worktreeCheckedAt.get(node.id);
    if (last !== undefined && this.now() - last < WORKTREE_CHECK_MS) return false;
    this.worktreeCheckedAt.set(node.id, this.now());
    if (isUsableWorktree(wt)) return false;
    const reason = "worktree lost its git metadata (" + wt + ")";
    await this.endSession(node.id, sessionId, agent, session, "crash", reason);
    await this.respawnOrFail(loadNode(this.store, node.id)!, snap, role, reason, {
      lastMessage: agent.result,
      environment: true,
    });
    return true;
  }

  private async handleMergeSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    session: SessionRecord | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? session?.session_file;
    const wt = node.worktree_path!;
    const clean = isMergeResolved(wt);

    if (!clean && (await this.maybeRetryEmptyStop(node.id, sessionId, agent, sessionFile))) {
      return;
    }

    await this.endSession(node.id, sessionId, agent, session, clean ? "ok" : "failed",
      clean ? undefined : "merge left unresolved");

    if (!clean) {
      await this.failNode(
        node,
        "WORKING",
        "merge",
        "merge session left unresolved merge or dirty working tree",
        { lastMessage: agent.result, commitWip: true },
      );
      return;
    }

    const headSha = revParse(wt, "HEAD");
    patchNode(this.store, node.id, {
      ...(node.commit_sha === null ? { start_sha: headSha } : {}),
      active_session_id: null,
    });
    await this.mergeRemainingThenProceed(loadNode(this.store, node.id)!, snap, {});
  }

  private async handleWorkSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    session: SessionRecord | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? session?.session_file;
    const wt = node.worktree_path!;

    // The builder reported a spec-level blocker: skip validation, the planner decides it (§A9)
    const blocked = readOptionalFile(this.blockedPath(node.id));
    if (blocked) {
      await this.endSession(node.id, sessionId, agent, session, "blocked", "builder reported a blocker");
      let commitSha = node.commit_sha;
      if (existsSync(wt)) {
        if (!node.research) commitSha = wipCommitIfDirty(wt, node.id) ?? revParse(wt, "HEAD");
        this.removeNodeWorktree(node.id, wt);
      }
      transition(this.store, node.id, "WORKING", "FAILED", {
        failure_phase: "blocked",
        failure_class: "spec",
        failure_reason: blocked.length > 4_000 ? blocked.slice(0, 4_000) + "\n... [truncated]" : blocked,
        failed_from: "WORKING",
        failure_notified_at: null,
        commit_sha: commitSha ?? null,
        active_session_id: null,
        completed_at: this.nowIso(),
      });
      this.event("blocked", node.id, { reason: firstLine(blocked) });
      return;
    }

    if (node.research) {
      await this.handleResearchSettled(node, agent, session);
      return;
    }

    const verify = verifyWorkCommit(wt, node.start_sha!, {
      allowNoCommit: node.input_node_ids.length >= 2,
    });
    const handoffContent = readOptionalFile(node.handoff_path);

    const missing: string[] = [];
    if (!verify.ok) missing.push(verify.reason ?? "commit verification failed");
    if (!handoffContent) {
      missing.push("handoff file at `" + node.handoff_path + "` is missing or empty");
    }
    // A review/integration node that finds nothing to change must not invent an edit to get a commit
    const noCommitHint = verify.reason?.startsWith("no new commit")
      ? "\n\nIf the task genuinely needs no code change, do not invent one: record that with " +
        "`git commit --allow-empty -m \"<why no change was needed>\"` and say so in the handoff."
      : "";

    if (missing.length > 0) {
      if (await this.maybeRetryEmptyStop(node.id, sessionId, agent, sessionFile)) {
        return;
      }
      if (this.canNudge(sessionId, agent, sessionFile)) {
        await this.nudge(
          node.id,
          sessionId,
          agent,
          "Completion check failed — please fix before ending your turn:\n- " + missing.join("\n- ") + noCommitHint,
        );
        return;
      }
    }

    await this.endSession(node.id, sessionId, agent, session, missing.length === 0 ? "ok" : "failed",
      missing.length === 0 ? undefined : missing.join("; "));

    if (missing.length > 0 || !verify.commitSha) {
      await this.failNode(node, "WORKING", "work", missing.join("; "), {
        lastMessage: agent.result,
        commitWip: true,
      });
      return;
    }

    transition(this.store, node.id, "WORKING", "VALIDATING", {
      commit_sha: verify.commitSha,
      active_session_id: null,
    });

    await this.launchRole(loadNode(this.store, node.id)!, snap, "validation");
  }

  /** A research node completes on a mechanical findings check instead of a validator. */
  private async handleResearchSettled(
    node: NodeWithSessions,
    agent: AgentSnapshot,
    session: SessionRecord | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? session?.session_file;
    const wt = node.worktree_path!;
    const findings = readOptionalFile(node.handoff_path);
    const missing = findings
      ? checkFindings(findings, wt)
      : ["findings file at `" + node.handoff_path + "` is missing or empty"];

    if (missing.length > 0) {
      if (await this.maybeRetryEmptyStop(node.id, sessionId, agent, sessionFile)) return;
      if (this.canNudge(sessionId, agent, sessionFile)) {
        await this.nudge(
          node.id,
          sessionId,
          agent,
          "Findings check failed — please fix before ending your turn:\n- " + missing.join("\n- "),
        );
        return;
      }
    }

    await this.endSession(node.id, sessionId, agent, session, missing.length === 0 ? "ok" : "failed",
      missing.length === 0 ? undefined : missing.join("; "));

    if (missing.length > 0) {
      await this.failNode(node, "WORKING", "work", missing.join("; "), { lastMessage: agent.result });
      return;
    }

    // research changes no code: downstream nodes build on the tree it started from
    if (existsSync(wt)) this.removeNodeWorktree(node.id, wt);
    transition(this.store, node.id, "WORKING", "DONE", {
      commit_sha: node.start_sha,
      active_session_id: null,
      completed_at: this.nowIso(),
    });
    this.event("node-done", node.id, { commit: node.start_sha, research: true });
  }

  private async handleValidationSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    session: SessionRecord | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? session?.session_file;
    const wt = node.worktree_path!;

    if (!isUsableWorktree(wt)) {
      const reason = "worktree lost its git metadata (" + wt + ")";
      await this.endSession(node.id, sessionId, agent, session, "crash", reason);
      await this.respawnOrFail(loadNode(this.store, node.id)!, snap, "validation", reason, {
        lastMessage: agent.result,
        environment: true,
      });
      return;
    }

    // Ground truth tree check: validator MUST NOT modify HEAD or leave dirty tree (§3.8)
    const treeCheck = checkTreeAtCommit(wt, node.commit_sha!);
    if (!treeCheck.ok) {
      const reason = "validator modified worktree (" + treeCheck.reason + ")";
      await this.endSession(node.id, sessionId, agent, session, "crash", reason);
      resetCleanToCommit(wt, node.commit_sha!);
      await this.respawnOrFail(loadNode(this.store, node.id)!, snap, "validation", reason, {
        lastMessage: agent.result,
      });
      return;
    }

    const verdictPath = node.verdict_path ?? join(this.nodeDir(node.id), "verdict.json");
    const verdictRaw = readOptionalFile(verdictPath);
    const parsed = verdictRaw ? parseVerdictJson(verdictRaw) : null;

    if (!parsed) {
      if (await this.maybeRetryEmptyStop(node.id, sessionId, agent, sessionFile)) {
        return;
      }
      if (this.canNudge(sessionId, agent, sessionFile)) {
        await this.nudge(
          node.id,
          sessionId,
          agent,
          "Validation verdict file `" + verdictPath + "` is missing or invalid JSON. " +
            "Write valid JSON with `{ \"verdict\": \"pass\" | \"fail\", \"summary\": \"...\", \"findings\": [{ \"criterion\": \"...\", \"status\": \"pass\" | \"fail\", \"evidence\": \"...\" }] }`.",
        );
        return;
      }
    }

    const unverified = parsed ? parsed.findings.filter((f) => f.status === "unverified").length : 0;
    const passed = parsed?.verdict === "pass" && unverified === 0;

    // Out of time is not a defect: when nothing checked was wrong, one more validator finishes the rest.
    const continued = node.sessions.some((s) => s.role === "validation" && s.outcome === "incomplete");
    if (parsed && verdictRaw && unverified > 0 && !parsed.findings.some((f) => f.status === "fail") && !continued) {
      await this.endSession(node.id, sessionId, agent, session, "incomplete", unverified + " criteria left unverified");
      writeFileSync(this.partialVerdictPath(node.id), verdictRaw, "utf8");
      unlinkSync(verdictPath);
      patchNode(this.store, node.id, { active_session_id: null });
      this.event("validation-continue", node.id, { unverified });
      await this.launchRole(loadNode(this.store, node.id)!, snap, "validation");
      return;
    }

    await this.endSession(node.id, sessionId, agent, session, passed ? "pass" : "fail",
      parsed ? undefined : "no valid verdict.json");

    if (passed) {
      if (existsSync(wt)) {
        this.removeNodeWorktree(node.id, wt);
      }
      transition(this.store, node.id, "VALIDATING", "DONE", {
        verdict_path: verdictPath,
        active_session_id: null,
        completed_at: this.nowIso(),
      });
      this.event("node-done", node.id, { commit: node.commit_sha });
      return;
    }

    const reason = parsed ? parsed.summary : "validator did not write valid verdict.json";
    await this.failNode(node, "VALIDATING", "validation", reason, { lastMessage: agent.result });
  }
}
