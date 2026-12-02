import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  checkTreeAtCommit,
  createWorktree,
  diffStat,
  ffMergeResult,
  isAncestor,
  isCleanWorktree,
  isMergeInProgress,
  mergeInputs,
  removeWorktree,
  revParse,
  unmergedFiles,
  verifyWorkCommit,
  type FinalMergeResult,
  type MergeInputRef,
} from "./git.ts";
import {
  buildMergePrompt,
  buildReplannerPrompt,
  buildValidationPrompt,
  buildWorkPrompt,
  parseVerdict,
  type PriorAttemptContext,
  type UpstreamHandoff,
} from "./prompts.ts";
import { renderMarkdown } from "./render.ts";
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

// Deterministic DAG scheduler and node lifecycle harness.
// Drives worktree setup -> multi-input merge -> builder -> validator -> DONE/FAILED,
// handles crash respawns, timeouts, re-planner notifications, and final FF merge.

const POLL_MS = 2_000;
const MAX_RESPAWNS = 2;

export interface LaunchAgentRequest {
  type: string;
  title: string;
  prompt: string;
  cwd: string;
  model?: string;
  window: string;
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

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface GraphRunner {
  launch(req: LaunchAgentRequest): Promise<{ taskId: string; model?: string; sessionFile?: string }>;
  poll(taskId: string): Promise<AgentSnapshot | undefined>;
  close(taskId: string): Promise<void>;
  readUsage?(sessionFile: string): Promise<UsageTotals | undefined>;
}

export interface HarnessCallbacks {
  onSnapshot?(snap: GraphSnapshot): void;
  onFailure?(event: { node: NodeRecord; prompt: string }): void;
  onBlocked?(snap: GraphSnapshot): void;
  onDone?(event: { snap: GraphSnapshot; mergeResult: FinalMergeResult }): void;
  onLog?(message: string): void;
}

export interface HarnessOptions {
  repoDir: string;
  graphDir: string;
  cliPath: string;
  runner: GraphRunner;
  callbacks?: HarnessCallbacks;
  pollMs?: number;
  now?: () => number;
}

export function readSessionUsage(sessionFile: string): UsageTotals | undefined {
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return undefined;
  }
  let inputTokens = 0;
  let outputTokens = 0;
  let cost = 0;
  let found = false;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: {
          role?: string;
          usage?: {
            input?: number;
            cacheRead?: number;
            cacheWrite?: number;
            output?: number;
            cost?: { total?: number };
          };
        };
      };
      if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
        const u = entry.message.usage;
        inputTokens += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
        outputTokens += u.output ?? 0;
        cost += u.cost?.total ?? 0;
        found = true;
      }
    } catch {
      // skip malformed or partially written line
    }
  }
  return found ? { inputTokens, outputTokens, cost } : undefined;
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
  readonly store: Store;
  private readonly runner: GraphRunner;
  private readonly callbacks: HarnessCallbacks;
  private readonly pollMs: number;
  private readonly now: () => number;

  private timer: ReturnType<typeof setInterval> | undefined;
  private stepping = false;
  private stopped = false;
  private notifiedFailures = new Set<string>();
  private lastBlockedSig: string | undefined;

  constructor(opts: HarnessOptions) {
    this.repoDir = opts.repoDir;
    this.graphDir = opts.graphDir;
    this.cliPath = opts.cliPath;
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

  private writePlan(): void {
    const snap = load(this.store);
    writeFileSync(join(this.graphDir, "plan.md"), renderMarkdown(snap), "utf8");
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

  async cancel(): Promise<void> {
    this.stop();
    const snap = load(this.store);
    for (const n of snap.nodes) {
      if (n.active_session_id) {
        try {
          await this.runner.close(n.active_session_id);
        } catch {
          // ignore
        }
        try {
          closeSession(this.store, n.active_session_id, {
            ended_at: this.nowIso(),
            outcome: "cancelled",
          });
        } catch {
          // ignore
        }
        patchNode(this.store, n.id, { active_session_id: null });
      }
      if (n.worktree_path && existsSync(n.worktree_path)) {
        removeWorktree(this.repoDir, n.worktree_path);
      }
    }
    patchMeta(this.store, { harness_pid: null });
    this.writePlan();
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

      // 2. Dispatch ready WAITING nodes up to max_parallel
      snap = load(this.store);
      const byId = new Map(snap.nodes.map((n) => [n.id, n]));
      let inFlight = snap.nodes.filter((n) => n.state === "WORKING" || n.state === "VALIDATING").length;
      const ready = snap.nodes.filter(
        (n) =>
          n.state === "WAITING" &&
          n.input_node_ids.every((inp) => byId.get(inp)?.state === "DONE"),
      );

      for (const node of ready) {
        if (inFlight >= snap.meta.max_parallel) break;
        const launched = await this.startNode(node, snap);
        mutated = true;
        if (launched) inFlight++;
      }

      // 3. Emit re-planner notifications for any unnotified, un-remediated FAILED nodes
      snap = load(this.store);
      for (const node of snap.nodes) {
        if (node.state === "FAILED" && !node.remediated_by && !this.notifiedFailures.has(node.id)) {
          this.notifiedFailures.add(node.id);
          this.emitFailure(node, snap);
        }
      }

      // 4. Check completion or blocked state
      snap = load(this.store);
      const active = snap.nodes.filter((n) => !n.remediated_by);
      const allDone = active.length > 0 && active.every((n) => n.state === "DONE");

      if (allDone) {
        const consumed = new Set<string>();
        for (const n of active) {
          for (const inp of n.input_node_ids) consumed.add(inp);
        }
        const terminal = active.find((n) => !consumed.has(n.id)) ?? active[active.length - 1];
        const mergeResult = ffMergeResult(
          this.repoDir,
          snap.meta.id,
          snap.meta.base_branch!,
          snap.meta.base_sha!,
          terminal.commit_sha!,
        );
        patchMeta(this.store, {
          status: "DONE",
          result_sha: terminal.commit_sha!,
          completed_at: this.nowIso(),
          harness_pid: null,
        });
        this.writePlan();
        this.stop();
        this.callbacks.onDone?.({ snap: load(this.store), mergeResult });
        return;
      }

      if (mutated) this.writePlan();

      const stillInFlight = active.some((n) => n.state === "WORKING" || n.state === "VALIDATING");
      const hasReady = active.some(
        (n) =>
          n.state === "WAITING" &&
          n.input_node_ids.every((inp) => snap.nodes.find((x) => x.id === inp)?.state === "DONE"),
      );
      const hasPendingFailed = active.some((n) => n.state === "FAILED");
      const needsHuman = active.filter((n) => n.state === "NEEDS_HUMAN");

      if (!stillInFlight && !hasReady && !hasPendingFailed && needsHuman.length > 0) {
        const sig = needsHuman.map((n) => n.id).sort().join(",");
        if (sig !== this.lastBlockedSig) {
          this.lastBlockedSig = sig;
          this.callbacks.onBlocked?.(snap);
        }
      } else {
        this.lastBlockedSig = undefined;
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

  private async failNode(
    node: NodeRecord,
    from: "WORKING" | "VALIDATING",
    phase: FailurePhase,
    reason: string,
    extraPatch: { verdict_path?: string } = {},
  ): Promise<void> {
    if (node.worktree_path && existsSync(node.worktree_path)) {
      removeWorktree(this.repoDir, node.worktree_path);
    }
    transition(this.store, node.id, from, "FAILED", {
      failure_phase: phase,
      failure_reason: reason,
      active_session_id: null,
      completed_at: this.nowIso(),
      ...extraPatch,
    });
  }

  private emitFailure(node: NodeRecord, snap: GraphSnapshot): void {
    const downstream = snap.nodes.filter(
      (n) => n.state === "WAITING" && !n.remediated_by && n.input_node_ids.includes(node.id),
    );
    const stat =
      node.start_sha && node.commit_sha ? diffStat(this.repoDir, node.start_sha, node.commit_sha) : undefined;
    const prompt = buildReplannerPrompt({
      graphDir: this.graphDir,
      cliPath: this.cliPath,
      node,
      verdictContent: readOptionalFile(node.verdict_path),
      handoffContent: readOptionalFile(node.handoff_path),
      diffStat: stat || undefined,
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
      const content = readOptionalFile(inp.handoff_path);
      if (content) {
        list.push({ id: inp.id, commitSha: inp.commit_sha, content });
      }
    }
    return list;
  }

  private collectPriorAttempt(node: NodeRecord, snap: GraphSnapshot): PriorAttemptContext | undefined {
    if (!node.remediates) return undefined;
    const prior = snap.nodes.find((n) => n.id === node.remediates);
    if (!prior) return undefined;
    const stat =
      prior.start_sha && prior.commit_sha ? diffStat(this.repoDir, prior.start_sha, prior.commit_sha) : undefined;
    return {
      node: prior,
      handoff: readOptionalFile(prior.handoff_path),
      verdict: readOptionalFile(prior.verdict_path),
      diffStat: stat || undefined,
    };
  }

  private async launchRole(
    node: NodeRecord,
    snap: GraphSnapshot,
    role: SessionRole,
    opts?: { failedInputId?: string; conflicts?: string[] },
  ): Promise<void> {
    const wt = node.worktree_path!;
    const upstreamHandoffs = this.collectUpstreamHandoffs(node, snap);
    let type: string;
    let model: string | undefined;
    let prompt: string;

    if (role === "merge") {
      type = "merge-resolver";
      prompt = buildMergePrompt({
        node,
        failedInputId: opts?.failedInputId ?? "upstream",
        conflicts: opts?.conflicts ?? unmergedFiles(wt),
        upstreamHandoffs,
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
      });
    } else {
      type = node.validator_agent;
      model = node.validator_model ?? undefined;
      const stat = diffStat(wt, node.start_sha!, node.commit_sha!);
      prompt = buildValidationPrompt({
        goal: snap.meta.goal,
        node,
        startSha: node.start_sha!,
        commitSha: node.commit_sha!,
        diffStat: stat,
        handoffContent: readOptionalFile(node.handoff_path),
      });
    }

    const launched = await this.runner.launch({
      type,
      title: role + ":" + node.id,
      prompt,
      cwd: wt,
      model,
      window: this.windowName(snap.meta.id),
    });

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
    const sortedIds = [...node.input_node_ids].sort();
    const remaining: MergeInputRef[] = [];
    for (const id of sortedIds) {
      const inp = byId.get(id);
      if (!inp?.commit_sha) continue;
      if (!isAncestor(wt, inp.commit_sha, "HEAD")) {
        remaining.push({ id: inp.id, sha: inp.commit_sha });
      }
    }
    return remaining;
  }

  private async startNode(node: NodeWithSessions, snap: GraphSnapshot): Promise<boolean> {
    const nodeDir = join(this.graphDir, "nodes", node.id);
    mkdirSync(nodeDir, { recursive: true });
    const handoffPath = join(nodeDir, "handoff.md");
    const verdictPath = join(nodeDir, "verdict.md");

    const byId = new Map(snap.nodes.map((n) => [n.id, n]));
    const sortedInputs: MergeInputRef[] = [...node.input_node_ids]
      .sort()
      .map((id) => ({ id, sha: byId.get(id)!.commit_sha! }));

    const baseSha = sortedInputs.length === 0 ? snap.meta.base_sha! : sortedInputs[0].sha;
    const additionalInputs = sortedInputs.slice(1);

    transition(this.store, node.id, "WAITING", "WORKING", {
      started_at: this.nowIso(),
      handoff_path: handoffPath,
      verdict_path: verdictPath,
    });

    let wt;
    try {
      wt = createWorktree(this.repoDir, snap.meta.id, node.id, baseSha, {
        setupCmd: snap.meta.worktree_setup,
      });
    } catch (err) {
      await this.failNode(
        loadNode(this.store, node.id)!,
        "WORKING",
        "work",
        err instanceof Error ? err.message : String(err),
      );
      return false;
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
          return true;
        }
        await this.failNode(
          loadNode(this.store, node.id)!,
          "WORKING",
          "merge",
          mergeRes.error ?? "git merge failed",
        );
        return false;
      }
      patchNode(this.store, node.id, { start_sha: mergeRes.headSha! });
    }

    await this.launchRole(loadNode(this.store, node.id)!, snap, "work");
    return true;
  }

  private async tickActiveNode(node: NodeWithSessions, snap: GraphSnapshot): Promise<boolean> {
    const activeSession = node.sessions.find((s) => s.id === node.active_session_id);

    // Timeout check
    if (node.started_at) {
      const elapsedMs = this.now() - Date.parse(node.started_at);
      if (elapsedMs >= snap.meta.node_timeout_min * 60_000) {
        if (node.active_session_id) {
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
            output_tokens: usage?.outputTokens,
            cost: usage?.cost,
          });
        }
        const phase: FailurePhase =
          node.state === "VALIDATING" ? "validation" : activeSession?.role === "merge" ? "merge" : "work";
        await this.failNode(
          node,
          node.state as "WORKING" | "VALIDATING",
          phase,
          "node timed out after " + snap.meta.node_timeout_min + " minutes",
        );
        return true;
      }
    }

    // Recovery if active_session_id was cleared mid-crash
    if (!node.active_session_id) {
      if (node.state === "VALIDATING" && node.commit_sha) {
        if (!node.worktree_path || !existsSync(node.worktree_path)) {
          const wt = createWorktree(this.repoDir, snap.meta.id, node.id, node.commit_sha, {
            setupCmd: snap.meta.worktree_setup,
          });
          patchNode(this.store, node.id, { worktree_path: wt.path, branch_name: wt.branch });
        }
        await this.launchRole(loadNode(this.store, node.id)!, snap, "validation");
        return true;
      }
      if (node.state === "WORKING" && node.worktree_path && existsSync(node.worktree_path)) {
        if (isMergeInProgress(node.worktree_path)) {
          await this.launchRole(node, snap, "merge");
        } else {
          await this.launchRole(node, snap, "work");
        }
        return true;
      }
      await this.failNode(
        node,
        node.state as "WORKING" | "VALIDATING",
        "crash",
        "worktree missing during recovery",
      );
      return true;
    }

    const agent = await this.runner.poll(node.active_session_id);

    // Still starting or running
    if (agent && (agent.status === "starting" || (agent.status === "running" && agent.paneAlive))) {
      return false;
    }

    // Settled normally (idle after >= 1 turn)
    if (agent && agent.status === "idle" && agent.turns >= 1) {
      const sessionFile = agent.sessionFile ?? activeSession?.session_file;
      const usage = await this.collectUsage(sessionFile);
      try {
        await this.runner.close(node.active_session_id);
      } catch {
        // ignore close error
      }
      const role: SessionRole =
        activeSession?.role ?? (node.state === "VALIDATING" ? "validation" : "work");

      if (role === "merge") {
        await this.handleMergeSettled(node, snap, agent, sessionFile, usage);
      } else if (role === "work") {
        await this.handleWorkSettled(node, snap, agent, sessionFile, usage);
      } else {
        await this.handleValidationSettled(node, agent, sessionFile, usage);
      }
      return true;
    }

    // Crashed / exited / pane gone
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
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

    if (node.respawns < MAX_RESPAWNS) {
      const nextRespawns = node.respawns + 1;
      patchNode(this.store, node.id, { respawns: nextRespawns, active_session_id: null });
      const role: SessionRole =
        activeSession?.role ?? (node.state === "VALIDATING" ? "validation" : "work");
      await this.launchRole(loadNode(this.store, node.id)!, snap, role);
      return true;
    }

    await this.failNode(
      node,
      node.state as "WORKING" | "VALIDATING",
      "crash",
      "subagent crashed " + (node.respawns + 1) + " times (respawn limit exceeded)",
    );
    return true;
  }

  private async handleMergeSettled(
    node: NodeWithSessions,
    snap: GraphSnapshot,
    agent: AgentSnapshot,
    sessionFile: string | null | undefined,
    usage: UsageTotals | undefined,
  ): Promise<void> {
    const wt = node.worktree_path!;
    const clean =
      agent.lastStopReason !== "error" && !isMergeInProgress(wt) && isCleanWorktree(wt);

    closeSession(this.store, node.active_session_id!, {
      ended_at: this.nowIso(),
      outcome: clean ? "ok" : "failed",
      model: agent.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

    if (!clean) {
      await this.failNode(
        node,
        "WORKING",
        "merge",
        agent.lastStopReason === "error"
          ? "merge-resolver ended with provider error"
          : "merge-resolver left unresolved merge or dirty working tree",
      );
      return;
    }

    const headSha = revParse(wt, "HEAD");
    patchNode(this.store, node.id, { start_sha: headSha, active_session_id: null });

    // Check if any remaining upstream inputs still need merging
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
    sessionFile: string | null | undefined,
    usage: UsageTotals | undefined,
  ): Promise<void> {
    const wt = node.worktree_path!;
    const verify =
      agent.lastStopReason === "error"
        ? { ok: false, reason: "builder ended with provider error" }
        : verifyWorkCommit(wt, node.start_sha!);

    closeSession(this.store, node.active_session_id!, {
      ended_at: this.nowIso(),
      outcome: verify.ok ? "ok" : "failed",
      model: agent.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

    if (!verify.ok || !verify.commitSha) {
      await this.failNode(node, "WORKING", "work", verify.reason ?? "work verification failed");
      return;
    }

    // Ensure handoff file exists (write fallback from final response if builder omitted it)
    if (node.handoff_path && !existsSync(node.handoff_path) && agent.result) {
      mkdirSync(dirname(node.handoff_path), { recursive: true });
      writeFileSync(node.handoff_path, agent.result + "\n", "utf8");
    }

    transition(this.store, node.id, "WORKING", "VALIDATING", {
      commit_sha: verify.commitSha,
      active_session_id: null,
    });

    await this.launchRole(loadNode(this.store, node.id)!, snap, "validation");
  }

  private async handleValidationSettled(
    node: NodeWithSessions,
    agent: AgentSnapshot,
    sessionFile: string | null | undefined,
    usage: UsageTotals | undefined,
  ): Promise<void> {
    const verdictText = agent.result ?? "";
    const verdictPath = node.verdict_path ?? join(this.graphDir, "nodes", node.id, "verdict.md");
    mkdirSync(dirname(verdictPath), { recursive: true });
    writeFileSync(verdictPath, verdictText + (verdictText.endsWith("\n") ? "" : "\n"), "utf8");

    const parsed = agent.lastStopReason === "error" ? null : parseVerdict(verdictText);
    const treeCheck =
      node.worktree_path && node.commit_sha
        ? checkTreeAtCommit(node.worktree_path, node.commit_sha)
        : { ok: true };

    const passed = parsed?.verdict === "PASS" && treeCheck.ok;

    closeSession(this.store, node.active_session_id!, {
      ended_at: this.nowIso(),
      outcome: passed ? "pass" : "fail",
      model: agent.model ?? null,
      session_file: sessionFile ?? null,
      input_tokens: usage?.inputTokens,
      output_tokens: usage?.outputTokens,
      cost: usage?.cost,
    });

    if (passed) {
      if (node.worktree_path && existsSync(node.worktree_path)) {
        removeWorktree(this.repoDir, node.worktree_path);
      }
      transition(this.store, node.id, "VALIDATING", "DONE", {
        verdict_path: verdictPath,
        active_session_id: null,
        completed_at: this.nowIso(),
      });
      return;
    }

    const reason =
      agent.lastStopReason === "error"
        ? "validator ended with provider error"
        : !treeCheck.ok
          ? "validator modified git HEAD: " + treeCheck.reason
          : !parsed
            ? "validator output missing valid VERDICT: PASS/FAIL line"
            : parsed.findings.split("\n")[0].slice(0, 300) || "validation failed";

    await this.failNode(node, "VALIDATING", "validation", reason, { verdict_path: verdictPath });
  }
}
