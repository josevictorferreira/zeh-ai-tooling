import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkTreeAtCommit,
  createWorktree,
  defaultAgentDir,
  diffStat,
  isAncestor,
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
  type MergeInputRef,
  type ResultBranchInfo,
} from "./git.ts";
import {
  buildMergePrompt,
  buildReplannerPrompt,
  buildValidationPrompt,
  buildWorkPrompt,
  parseVerdictJson,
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
  transition,
  type FailurePhase,
  type GraphSnapshot,
  type NodeRecord,
  type NodeWithSessions,
  type SessionRole,
  type Store,
} from "./store.ts";
import { isLastAssistantEmptyStop, readSessionUsage, type UsageTotals } from "./telemetry.ts";

// Deterministic DAG scheduler and node lifecycle harness (§3.8, §3.9).
// No Pi SDK imports — all side effects are injected via GraphRunner so
// every state-machine path is unit-testable under plain `node --test`.

const POLL_MS = 2_000;
const MAX_RESPAWNS = 2;
const MAX_EMPTY_RETRIES = 2;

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
  send(taskId: string, message: string): Promise<void>;
  close(taskId: string): Promise<void>;
  readUsage?(sessionFile: string): Promise<UsageTotals | undefined>;
  isEmptyStop?(sessionFile: string | null | undefined, agent: AgentSnapshot): boolean;
}

export interface HarnessCallbacks {
  onSnapshot?(snap: GraphSnapshot): void;
  onFailure?(event: { node: NodeRecord; prompt: string }): void;
  onStalled?(snap: GraphSnapshot): void;
  onDone?(event: { snap: GraphSnapshot; resultBranch: ResultBranchInfo }): void;
  onNotify?(text: string, level: "info" | "warning" | "error"): void;
}

export interface HarnessOptions {
  repoDir: string;
  graphDir: string;
  cliPath: string;
  nodeBin?: string;
  agentDir?: string;
  runner: GraphRunner;
  callbacks?: HarnessCallbacks;
  pollMs?: number;
  now?: () => number;
}

function readOptionalFile(path: string | null | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  try {
    const text = readFileSync(path, "utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export class GraphHarness {
  readonly repoDir: string;
  readonly graphDir: string;
  readonly cliPath: string;
  readonly nodeBin: string;
  readonly agentDir: string;
  readonly store: Store;
  private readonly runner: GraphRunner;
  private readonly callbacks: HarnessCallbacks;
  private readonly pollMs: number;
  private readonly now: () => number;

  private timer: ReturnType<typeof setInterval> | undefined;
  private stepping = false;
  private stopped = false;
  private notifiedFailures = new Set<string>();
  private lastMessages = new Map<string, string>();
  private nudgedSessions = new Set<string>();
  private emptyRetries = new Map<string, number>();
  private handledTurns = new Map<string, number>();
  private lastStalledSig: string | undefined;

  constructor(opts: HarnessOptions) {
    this.repoDir = opts.repoDir;
    this.graphDir = opts.graphDir;
    this.cliPath = opts.cliPath;
    this.nodeBin = opts.nodeBin ?? process.execPath;
    this.agentDir = opts.agentDir ?? defaultAgentDir();
    this.runner = opts.runner;
    this.callbacks = opts.callbacks ?? {};
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.store = open(opts.graphDir);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private windowName(graphId: string): string {
    return "graph-" + graphId;
  }

  private nodeDir(nodeId: string): string {
    return join(this.graphDir, "nodes", nodeId);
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
    patchMeta(this.store, { harness_pid: process.pid });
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
      if (n.active_session_id) {
        try {
          await this.runner.close(n.active_session_id);
        } catch {
          // ignore
        }
      }
    }
    patchMeta(this.store, { harness_pid: null });
    this.syncOutputs();
  }

  async step(): Promise<void> {
    if (this.stepping || this.stopped) return;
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

      // 3. Emit failure reports for unnotified, un-remediated FAILED nodes
      snap = load(this.store);
      for (const node of snap.nodes) {
        if (node.state === "FAILED" && !node.remediated_by && !this.notifiedFailures.has(node.id)) {
          this.notifiedFailures.add(node.id);
          this.emitFailure(node, snap);
        }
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
        this.syncOutputs();
        this.stop();
        this.callbacks.onDone?.({ snap: load(this.store), resultBranch });
        return;
      }

      if (mutated) this.syncOutputs();

      const hasUnremediatedFailed = snap.nodes.some((n) => n.state === "FAILED" && !n.remediated_by);
      if (post.stalled && !hasUnremediatedFailed) {
        const blocking = snap.nodes
          .filter((n) => !n.remediated_by && (n.state === "NEEDS_HUMAN" || n.state === "FAILED"))
          .map((n) => n.id + ":" + n.state)
          .sort()
          .join(",");
        if (blocking && blocking !== this.lastStalledSig) {
          this.lastStalledSig = blocking;
          this.callbacks.onStalled?.(snap);
        }
      } else {
        this.lastStalledSig = undefined;
      }
    } finally {
      this.stepping = false;
    }
  }

  private async collectUsage(sessionFile: string | null | undefined): Promise<UsageTotals | undefined> {
    if (!sessionFile) return undefined;
    if (this.runner.readUsage) {
      return this.runner.readUsage(sessionFile);
    }
    return readSessionUsage(sessionFile);
  }

  private async maybeRetryEmptyStop(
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
    await this.runner.send(
      sessionId,
      "Your previous response ended with no text or tool calls. Please continue your task.",
    );
    return true;
  }

  private async failNode(
    node: NodeRecord,
    from: "WORKING" | "VALIDATING",
    phase: FailurePhase,
    reason: string,
    opts?: { lastMessage?: string; commitWip?: boolean },
  ): Promise<void> {
    if (opts?.lastMessage) {
      this.lastMessages.set(node.id, opts.lastMessage);
    }
    let commitSha = node.commit_sha;
    if (node.worktree_path && existsSync(node.worktree_path)) {
      if (opts?.commitWip) {
        const wipSha = wipCommitIfDirty(node.worktree_path, node.id);
        if (wipSha) commitSha = wipSha;
      }
      removeWorktree(this.repoDir, node.worktree_path);
    }
    transition(this.store, node.id, from, "FAILED", {
      failure_phase: phase,
      failure_reason: reason,
      commit_sha: commitSha ?? null,
      active_session_id: null,
      completed_at: this.nowIso(),
    });
  }

  private emitFailure(node: NodeRecord, snap: GraphSnapshot): void {
    const downstream = snap.nodes.filter(
      (n) => n.state === "WAITING" && !n.remediated_by && n.input_node_ids.includes(node.id),
    );
    const verdictRaw = readOptionalFile(node.verdict_path);
    const verdict: VerdictData | null = verdictRaw ? parseVerdictJson(verdictRaw) : null;
    const prompt = buildReplannerPrompt({
      graphDir: this.graphDir,
      cliPath: this.cliPath,
      nodeBin: this.nodeBin,
      node,
      verdict,
      lastMessage: this.lastMessages.get(node.id),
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

  private async launchRole(
    node: NodeRecord,
    snap: GraphSnapshot,
    role: SessionRole,
    opts?: { failedInputId?: string; conflicts?: string[]; interrupted?: boolean },
  ): Promise<void> {
    const wt = node.worktree_path!;
    const upstreamHandoffs = this.collectUpstreamHandoffs(node, snap);
    const nDir = this.nodeDir(node.id);
    mkdirSync(nDir, { recursive: true });

    let type: string;
    let model: string | undefined;
    let prompt: string;

    if (role === "merge") {
      // Conflict resolution runs as a `merge` session of the node's work_agent (§3.7, §6)
      type = node.work_agent;
      model = node.work_model ?? undefined;
      prompt = buildMergePrompt({
        node,
        failedInputId: opts?.failedInputId ?? "upstream",
        conflicts: opts?.conflicts ?? unmergedFiles(wt),
        upstreamHandoffs,
        interrupted: opts?.interrupted,
      });
    } else if (role === "work") {
      type = node.work_agent;
      model = node.work_model ?? undefined;
      prompt = buildWorkPrompt({
        goal: snap.meta.goal,
        node,
        handoffPath: node.handoff_path!,
        upstreamHandoffs,
        priorAttempt: this.collectPriorAttempt(node, snap),
        interrupted: opts?.interrupted,
      });
    } else {
      type = node.validator_agent;
      model = node.validator_model ?? undefined;
      prompt = buildValidationPrompt({
        goal: snap.meta.goal,
        node,
        baseSha: snap.meta.base_sha,
        startSha: node.start_sha!,
        commitSha: node.commit_sha!,
        verdictPath: node.verdict_path!,
        interrupted: opts?.interrupted,
      });
    }

    const env: Record<string, string> = {
      PI_GRAPH_DIR: this.graphDir,
      PI_GRAPH_NODE_DIR: nDir,
      PI_GRAPH_ROLE: role,
      CODEGRAPH_AUTO_INIT: "0",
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
      // no pane to wait for: fail the node rather than reject the step (which would crash pi)
      const state = role === "validation" ? "VALIDATING" : "WORKING";
      await this.failNode(node, state, "crash", "launch failed: " + (err instanceof Error ? err.message : String(err)), {
        commitWip: state === "WORKING",
      });
      return;
    }

    this.handledTurns.set(launched.taskId, 0);
    insertSession(this.store, {
      id: launched.taskId,
      node_id: node.id,
      role,
      model: launched.model ?? model ?? null,
      session_file: launched.sessionFile ?? null,
      started_at: this.nowIso(),
    });
    patchNode(this.store, node.id, { active_session_id: launched.taskId });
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
    const handoffPath = join(nDir, "handoff.md");
    const verdictPath = join(nDir, "verdict.json");

    const byId = new Map(snap.nodes.map((n) => [n.id, n]));
    let baseSha: string;
    let additionalInputs: MergeInputRef[] = [];

    if (node.remediates) {
      // Remediation node starts from the failed node's commit_sha (§3.7)
      const prior = byId.get(node.remediates);
      baseSha = prior?.commit_sha ?? prior?.start_sha ?? snap.meta.base_sha!;
    } else {
      const sortedInputs: MergeInputRef[] = [...node.input_node_ids]
        .sort()
        .map((id) => ({ id, sha: byId.get(id)!.commit_sha! }));
      baseSha = sortedInputs.length === 0 ? snap.meta.base_sha! : sortedInputs[0].sha;
      additionalInputs = sortedInputs.slice(1);
    }

    transition(this.store, node.id, "WAITING", "WORKING", {
      started_at: this.nowIso(),
      handoff_path: handoffPath,
      verdict_path: verdictPath,
    });

    let wt;
    try {
      wt = createWorktree(this.repoDir, snap.meta.id, node.id, baseSha, {
        setupCmd: snap.meta.worktree_setup,
        agentDir: this.agentDir,
      });
    } catch (err) {
      // worktree_setup failure fails node with failure_phase = crash (§3.7)
      await this.failNode(
        loadNode(this.store, node.id)!,
        "WORKING",
        "crash",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    patchNode(this.store, node.id, {
      worktree_path: wt.path,
      branch_name: wt.branch,
      start_sha: wt.startSha,
    });

    if (additionalInputs.length > 0) {
      const mergeRes = mergeInputs(wt.path, additionalInputs);
      if (!mergeRes.ok) {
        if (mergeRes.conflicts && mergeRes.conflicts.length > 0) {
          await this.launchRole(loadNode(this.store, node.id)!, snap, "merge", {
            failedInputId: mergeRes.failedInputId,
            conflicts: mergeRes.conflicts,
          });
          return;
        }
        await this.failNode(
          loadNode(this.store, node.id)!,
          "WORKING",
          "merge",
          mergeRes.error ?? "git merge failed",
          { commitWip: true },
        );
        return;
      }
      patchNode(this.store, node.id, { start_sha: mergeRes.headSha! });
    }

    await this.launchRole(loadNode(this.store, node.id)!, snap, "work");
  }

  private ensureWorktreeForRecovery(node: NodeRecord, snap: GraphSnapshot): NodeRecord {
    if (node.worktree_path && existsSync(node.worktree_path)) return node;
    const ref =
      node.branch_name ??
      (node.state === "VALIDATING" ? node.commit_sha : node.start_sha) ??
      snap.meta.base_sha!;
    const wt = createWorktree(this.repoDir, snap.meta.id, node.id, ref, {
      setupCmd: snap.meta.worktree_setup,
      agentDir: this.agentDir,
    });
    patchNode(this.store, node.id, { worktree_path: wt.path, branch_name: wt.branch });
    return loadNode(this.store, node.id)!;
  }

  private async respawnOrFail(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    role: SessionRole,
    reason: string,
    opts?: { lastMessage?: string },
  ): Promise<void> {
    if (node.respawns < MAX_RESPAWNS) {
      patchNode(this.store, node.id, {
        respawns: node.respawns + 1,
        active_session_id: null,
        started_at: this.nowIso(),
      });
      const recovered = this.ensureWorktreeForRecovery(loadNode(this.store, node.id)!, snap);
      await this.launchRole(recovered, snap, role, { interrupted: true });
      return;
    }

    await this.failNode(
      node,
      node.state as "WORKING" | "VALIDATING",
      "crash",
      reason + " (respawn limit exceeded)",
      { lastMessage: opts?.lastMessage, commitWip: node.state === "WORKING" },
    );
  }

  private async tickActiveNode(node: NodeWithSessions, snap: GraphSnapshot): Promise<boolean> {
    const activeSession = node.sessions.find((s) => s.id === node.active_session_id);
    const role: SessionRole =
      activeSession?.role ?? (node.state === "VALIDATING" ? "validation" : "work");

    // Recovery if active_session_id is missing (e.g. crash mid-transition)
    if (!node.active_session_id) {
      const recovered = this.ensureWorktreeForRecovery(node, snap);
      const recoverRole: SessionRole =
        recovered.state === "VALIDATING"
          ? "validation"
          : isMergeInProgress(recovered.worktree_path!)
            ? "merge"
            : "work";
      await this.launchRole(recovered, snap, recoverRole, { interrupted: true });
      return true;
    }

    // Timeout check (§3.8 heartbeat case 4 -> respawn, then crash after 2 respawns)
    if (node.started_at) {
      const elapsedMs = this.now() - Date.parse(node.started_at);
      if (elapsedMs >= snap.meta.node_timeout_min * 60_000) {
        try {
          await this.runner.close(node.active_session_id);
        } catch {
          // ignore
        }
        const usage = await this.collectUsage(activeSession?.session_file);
        closeSession(this.store, node.active_session_id, {
          ended_at: this.nowIso(),
          outcome: "timeout",
          input_tokens: usage?.inputTokens,
          cache_read_tokens: usage?.cacheReadTokens,
          output_tokens: usage?.outputTokens,
          cost: usage?.cost,
        });
        await this.respawnOrFail(
          loadNode(this.store, node.id)!,
          snap,
          role,
          "node timed out after " + snap.meta.node_timeout_min + " minutes",
        );
        return true;
      }
    }

    const agent = await this.runner.poll(node.active_session_id);

    // Still starting or actively running
    if (agent && (agent.status === "starting" || (agent.status === "running" && agent.paneAlive))) {
      return false;
    }

    // Idle with error stop reason -> heartbeat case 4 (respawn)
    if (agent && agent.status === "idle" && agent.lastStopReason === "error") {
      const sessionFile = agent.sessionFile ?? activeSession?.session_file;
      const usage = await this.collectUsage(sessionFile);
      try {
        await this.runner.close(node.active_session_id);
      } catch {
        // ignore
      }
      closeSession(this.store, node.active_session_id, {
        ended_at: this.nowIso(),
        outcome: "error",
        model: agent.model ?? activeSession?.model ?? null,
        session_file: sessionFile ?? null,
        input_tokens: usage?.inputTokens,
        cache_read_tokens: usage?.cacheReadTokens,
        output_tokens: usage?.outputTokens,
        cost: usage?.cost,
      });
      await this.respawnOrFail(
        loadNode(this.store, node.id)!,
        snap,
        role,
        "subagent stopped with provider error",
        { lastMessage: agent.result },
      );
      return true;
    }

    // Settled normally with a new turn beyond last handled turn
    const prevTurns = this.handledTurns.get(node.active_session_id) ?? 0;
    if (agent && agent.status === "idle" && agent.turns > prevTurns) {
      if (role === "merge") {
        await this.handleMergeSettled(node, snap, agent, activeSession?.session_file);
      } else if (role === "work") {
        await this.handleWorkSettled(node, snap, agent, activeSession?.session_file);
      } else {
        await this.handleValidationSettled(node, snap, agent, activeSession?.session_file);
      }
      return true;
    }

    // Waiting for a nudged session to start/complete its next turn
    if (agent && agent.status === "idle" && agent.paneAlive && agent.turns <= prevTurns) {
      return false;
    }

    // Crashed / exited / pane vanished -> heartbeat case 4 (respawn)
    const sessionFile = agent?.sessionFile ?? activeSession?.session_file;
    const usage = await this.collectUsage(sessionFile);
    try {
      await this.runner.close(node.active_session_id);
    } catch {
      // ignore
    }
    closeSession(this.store, node.active_session_id, {
      ended_at: this.nowIso(),
      outcome: "crash",
      model: agent?.model ?? activeSession?.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      cache_read_tokens: usage?.cacheReadTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });
    await this.respawnOrFail(
      loadNode(this.store, node.id)!,
      snap,
      role,
      "subagent exited unexpectedly",
      { lastMessage: agent?.result },
    );
    return true;
  }

  private async handleMergeSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    fallbackSessionFile: string | null | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? fallbackSessionFile;
    const wt = node.worktree_path!;
    const clean = isMergeResolved(wt);

    if (!clean && (await this.maybeRetryEmptyStop(sessionId, agent, sessionFile))) {
      return;
    }

    const usage = await this.collectUsage(sessionFile);
    try {
      await this.runner.close(sessionId);
    } catch {
      // ignore
    }

    closeSession(this.store, sessionId, {
      ended_at: this.nowIso(),
      outcome: clean ? "ok" : "failed",
      model: agent.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      cache_read_tokens: usage?.cacheReadTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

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
    patchNode(this.store, node.id, { start_sha: headSha, active_session_id: null });

    const remaining = this.remainingInputsToMerge(node, snap);
    if (remaining.length > 0) {
      const mergeRes = mergeInputs(wt, remaining);
      if (!mergeRes.ok) {
        if (mergeRes.conflicts && mergeRes.conflicts.length > 0) {
          await this.launchRole(loadNode(this.store, node.id)!, snap, "merge", {
            failedInputId: mergeRes.failedInputId,
            conflicts: mergeRes.conflicts,
          });
          return;
        }
        await this.failNode(
          loadNode(this.store, node.id)!,
          "WORKING",
          "merge",
          mergeRes.error ?? "git merge failed for remaining inputs",
          { commitWip: true },
        );
        return;
      }
      patchNode(this.store, node.id, { start_sha: mergeRes.headSha! });
    }

    await this.launchRole(loadNode(this.store, node.id)!, snap, "work");
  }

  private async handleWorkSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    fallbackSessionFile: string | null | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? fallbackSessionFile;
    const wt = node.worktree_path!;
    const verify = verifyWorkCommit(wt, node.start_sha!, {
      allowNoCommit: node.input_node_ids.length >= 2,
    });
    const handoffContent = readOptionalFile(node.handoff_path);

    const missing: string[] = [];
    if (!verify.ok) missing.push(verify.reason ?? "commit verification failed");
    if (!handoffContent) {
      missing.push("handoff file at `" + node.handoff_path + "` is missing or empty");
    }

    if (missing.length > 0) {
      if (await this.maybeRetryEmptyStop(sessionId, agent, sessionFile)) {
        return;
      }
      if (!this.nudgedSessions.has(sessionId)) {
        this.nudgedSessions.add(sessionId);
        this.handledTurns.set(sessionId, agent.turns);
        await this.runner.send(
          sessionId,
          "Completion check failed — please fix before ending your turn:\n- " + missing.join("\n- "),
        );
        return;
      }
    }

    const usage = await this.collectUsage(sessionFile);
    try {
      await this.runner.close(sessionId);
    } catch {
      // ignore
    }

    closeSession(this.store, sessionId, {
      ended_at: this.nowIso(),
      outcome: missing.length === 0 ? "ok" : "failed",
      model: agent.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      cache_read_tokens: usage?.cacheReadTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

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

  private async handleValidationSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    fallbackSessionFile: string | null | undefined,
  ): Promise<void> {
    const sessionId = node.active_session_id!;
    const sessionFile = agent.sessionFile ?? fallbackSessionFile;
    const wt = node.worktree_path!;

    // Ground truth tree check: validator MUST NOT modify HEAD or leave dirty tree (§3.8)
    const treeCheck = checkTreeAtCommit(wt, node.commit_sha!);
    if (!treeCheck.ok) {
      const usage = await this.collectUsage(sessionFile);
      try {
        await this.runner.close(sessionId);
      } catch {
        // ignore
      }
      resetCleanToCommit(wt, node.commit_sha!);
      closeSession(this.store, sessionId, {
        ended_at: this.nowIso(),
        outcome: "crash",
        model: agent.model ?? null,
        session_file: sessionFile ?? null,
        input_tokens: usage?.inputTokens,
        cache_read_tokens: usage?.cacheReadTokens,
        output_tokens: usage?.outputTokens,
        cost: usage?.cost,
      });
      await this.respawnOrFail(
        loadNode(this.store, node.id)!,
        snap,
        "validation",
        "validator modified worktree (" + treeCheck.reason + ")",
        { lastMessage: agent.result },
      );
      return;
    }

    const verdictPath = node.verdict_path ?? join(this.nodeDir(node.id), "verdict.json");
    const verdictRaw = readOptionalFile(verdictPath);
    const parsed = verdictRaw ? parseVerdictJson(verdictRaw) : null;

    if (!parsed) {
      if (await this.maybeRetryEmptyStop(sessionId, agent, sessionFile)) {
        return;
      }
      if (!this.nudgedSessions.has(sessionId)) {
        this.nudgedSessions.add(sessionId);
        this.handledTurns.set(sessionId, agent.turns);
        await this.runner.send(
          sessionId,
          "Validation verdict file `" + verdictPath + "` is missing or invalid JSON. " +
            "Write valid JSON with `{ \"verdict\": \"pass\" | \"fail\", \"summary\": \"...\", \"findings\": [{ \"criterion\": \"...\", \"status\": \"pass\" | \"fail\", \"evidence\": \"...\" }] }`.",
        );
        return;
      }
    }

    const usage = await this.collectUsage(sessionFile);
    try {
      await this.runner.close(sessionId);
    } catch {
      // ignore
    }

    const passed = parsed?.verdict === "pass";
    closeSession(this.store, sessionId, {
      ended_at: this.nowIso(),
      outcome: passed ? "pass" : "fail",
      model: agent.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      cache_read_tokens: usage?.cacheReadTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

    if (passed) {
      if (existsSync(wt)) {
        removeWorktree(this.repoDir, wt);
      }
      transition(this.store, node.id, "VALIDATING", "DONE", {
        verdict_path: verdictPath,
        active_session_id: null,
        completed_at: this.nowIso(),
      });
      return;
    }

    const reason = parsed ? parsed.summary : "validator did not write valid verdict.json";
    await this.failNode(node, "VALIDATING", "validation", reason, { lastMessage: agent.result });
  }
}
