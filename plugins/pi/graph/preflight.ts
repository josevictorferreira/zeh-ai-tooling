import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Structural, agent-name, and git pre-flight checks for a graph DAG.
// Uses Node built-ins only so cli.ts can run directly under plain `node`.

const BUILTIN_SUBAGENT_TYPES = ["explorer", "researcher", "worker", "oracle"] as const;
const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface PreflightNode {
  id: string;
  input_node_ids?: string[];
  task_description: string;
  definition_of_done: string;
  work_agent?: string;
  validator_agent?: string;
  remediates?: string | null;
  remediated_by?: string | null;
  max_rework_depth?: number;
  validation_only?: boolean;
  research?: boolean;
  locks?: string[];
}

export interface PreflightSettings {
  max_parallel?: number;
  max_rework_depth?: number;
  node_timeout_min?: number;
  baseline_checks?: string[] | null;
}

export interface PreflightResult {
  ok: boolean;
  errors: string[];
  terminalNodeId?: string;
  topologicalOrder?: string[];
}

export interface GitPreflightResult {
  ok: boolean;
  errors: string[];
  branch?: string;
  headSha?: string;
}

function readMdNames(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3));
  } catch {
    return [];
  }
}

export function discoverAgentNames(opts?: {
  graphAgentsDir?: string;
  userSubagentsDir?: string;
}): Set<string> {
  const names = new Set<string>(BUILTIN_SUBAGENT_TYPES);
  const graphAgentsDir =
    opts?.graphAgentsDir ?? join(dirname(fileURLToPath(import.meta.url)), "agents");
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const userSubagentsDir = opts?.userSubagentsDir ?? join(agentDir, "subagents");
  for (const name of readMdNames(graphAgentsDir)) names.add(name);
  for (const name of readMdNames(userSubagentsDir)) names.add(name);
  return names;
}

export function checkDag(
  nodes: PreflightNode[],
  opts?: {
    knownAgents?: ReadonlySet<string>;
    settings?: PreflightSettings;
  },
): PreflightResult {
  const errors: string[] = [];

  if (opts?.settings) {
    const s = opts.settings;
    if (s.max_parallel !== undefined && (!Number.isInteger(s.max_parallel) || s.max_parallel < 1)) {
      errors.push("max_parallel must be an integer >= 1 (got " + s.max_parallel + ")");
    }
    if (s.max_rework_depth !== undefined && (!Number.isInteger(s.max_rework_depth) || s.max_rework_depth < 0)) {
      errors.push("max_rework_depth must be an integer >= 0 (got " + s.max_rework_depth + ")");
    }
    if (s.node_timeout_min !== undefined && (!Number.isInteger(s.node_timeout_min) || s.node_timeout_min < 1)) {
      errors.push("node_timeout_min must be an integer >= 1 (got " + s.node_timeout_min + ")");
    }
    if (s.baseline_checks != null && (!Array.isArray(s.baseline_checks) || s.baseline_checks.some((c) => typeof c !== "string" || !c.trim()))) {
      errors.push("baseline_checks must be an array of non-empty shell commands");
    }
  }

  if (nodes.length === 0) {
    errors.push("graph must contain at least one node");
    return { ok: false, errors };
  }

  const byId = new Map<string, PreflightNode>();
  for (const n of nodes) {
    if (!n.id || !NODE_ID_RE.test(n.id)) {
      errors.push("invalid node id \"" + n.id + "\": must match " + NODE_ID_RE.source);
    } else if (n.id === "result") {
      errors.push("node id \"result\" is reserved for the graph result branch");
    }
    if (byId.has(n.id)) {
      errors.push("duplicate node id \"" + n.id + "\"");
    } else {
      byId.set(n.id, n);
    }
    if (!n.task_description || !n.task_description.trim()) {
      errors.push("node \"" + n.id + "\" is missing task_description");
    }
    if (!n.definition_of_done || !n.definition_of_done.trim()) {
      errors.push("node \"" + n.id + "\" is missing definition_of_done");
    }
    if (n.max_rework_depth !== undefined && (!Number.isInteger(n.max_rework_depth) || n.max_rework_depth < 0)) {
      errors.push("node \"" + n.id + "\" max_rework_depth must be an integer >= 0");
    }
    if (n.definition_of_done && /handoff\.md/i.test(n.definition_of_done)) {
      errors.push(
        "node \"" + n.id + "\" definition_of_done mentions handoff.md; validators never see the handoff, so every DoD item must be checkable from the code and real commands",
      );
    }
    if (n.locks !== undefined) {
      if (!Array.isArray(n.locks) || n.locks.some((l) => typeof l !== "string" || !l.trim())) {
        errors.push("node \"" + n.id + "\" locks must be an array of non-empty strings");
      }
    }
    // a remediation node re-checks the failed node's commit, so it needs no inputs
    if (n.validation_only && !n.remediates && (n.input_node_ids ?? []).length === 0) {
      errors.push("node \"" + n.id + "\" is validation_only but has no input_node_ids (nothing to validate)");
    }
    if (n.research && n.validation_only) {
      errors.push("node \"" + n.id + "\" cannot be both research and validation_only");
    }
    if (n.research && (n.input_node_ids ?? []).length > 1) {
      errors.push("node \"" + n.id + "\" is a research node with more than one input; research reads one tree, so give it at most one input");
    }
    if (opts?.knownAgents) {
      const workAgent = n.work_agent ?? (n.research ? "investigator" : "builder");
      const valAgent = n.validator_agent ?? "validator";
      if (!opts.knownAgents.has(workAgent)) {
        errors.push("node \"" + n.id + "\" references unknown work_agent \"" + workAgent + "\"");
      }
      if (!opts.knownAgents.has(valAgent)) {
        errors.push("node \"" + n.id + "\" references unknown validator_agent \"" + valAgent + "\"");
      }
    }
  }

  // Edge validation + adjacency for Kahn's topological sort
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  for (const n of byId.values()) {
    const seenInputs = new Set<string>();
    for (const inputId of n.input_node_ids ?? []) {
      if (inputId === n.id) {
        errors.push("node \"" + n.id + "\" cannot depend on itself");
        continue;
      }
      if (seenInputs.has(inputId)) {
        errors.push("node \"" + n.id + "\" lists duplicate input \"" + inputId + "\"");
        continue;
      }
      seenInputs.add(inputId);
      if (!byId.has(inputId)) {
        errors.push("node \"" + n.id + "\" references unknown input \"" + inputId + "\"");
        continue;
      }
      dependents.get(inputId)!.push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
  }

  // A research node's only output is findings for its dependents
  for (const n of byId.values()) {
    if (n.research && !n.remediated_by && (dependents.get(n.id) ?? []).length === 0) {
      errors.push("node \"" + n.id + "\" is a research node with no dependents; its findings would reach no node (the graph cannot end on research)");
    }
  }

  // Cycle detection via Kahn's algorithm
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length < byId.size) {
    const inCycle = [...byId.keys()].filter((id) => !order.includes(id));
    errors.push("graph contains a cycle involving: " + inCycle.join(", "));
  }

  // Single terminal check across active (non-superseded) nodes
  const activeIds = new Set([...byId.values()].filter((n) => !n.remediated_by).map((n) => n.id));
  const consumed = new Set<string>();
  for (const n of byId.values()) {
    if (!activeIds.has(n.id)) continue;
    for (const inputId of n.input_node_ids ?? []) {
      consumed.add(inputId);
    }
  }
  const terminals = [...activeIds].filter((id) => !consumed.has(id));
  if (terminals.length !== 1) {
    errors.push(
      "graph must have a single terminal node (found " +
        terminals.length +
        (terminals.length > 0 ? ": " + terminals.join(", ") : "") +
        ")",
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    terminalNodeId: terminals.length === 1 ? terminals[0] : undefined,
    topologicalOrder: order.length === byId.size ? order : undefined,
  };
}

function gitOut(repoDir: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    return { ok: false, stdout: "", stderr: String(e.stderr ?? e.message ?? "").trim() };
  }
}

export function checkGitRepo(repoDir: string): GitPreflightResult {
  const errors: string[] = [];

  const inside = gitOut(repoDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return { ok: false, errors: ["not a git repository: " + repoDir] };
  }

  const branchRes = gitOut(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : undefined;
  if (!branch) {
    errors.push("repository HEAD is detached; checkout a branch before approving a graph");
  }

  const shaRes = gitOut(repoDir, ["rev-parse", "HEAD"]);
  const headSha = shaRes.ok && shaRes.stdout ? shaRes.stdout : undefined;
  if (!headSha) {
    errors.push("repository has no HEAD commit yet");
  }

  // Ignore .agents/graphs/ since the graph state itself lives there.
  const statusRes = gitOut(repoDir, ["status", "--porcelain", "--", ".", ":(exclude).agents/graphs"]);
  if (!statusRes.ok) {
    errors.push("git status failed: " + statusRes.stderr);
  } else if (statusRes.stdout.length > 0) {
    const lines = statusRes.stdout.split("\n").slice(0, 8);
    errors.push(
      "working tree is dirty (commit or stash changes before approving):\n  " + lines.join("\n  "),
    );
  }

  return { ok: errors.length === 0, errors, branch, headSha };
}

export function preflight(
  nodes: PreflightNode[],
  opts?: {
    knownAgents?: ReadonlySet<string>;
    settings?: PreflightSettings;
    repoDir?: string;
  },
): PreflightResult & { branch?: string; headSha?: string } {
  const dag = checkDag(nodes, { knownAgents: opts?.knownAgents, settings: opts?.settings });
  if (!opts?.repoDir) return dag;
  const git = checkGitRepo(opts.repoDir);
  return {
    ok: dag.ok && git.ok,
    errors: [...dag.errors, ...git.errors],
    terminalNodeId: dag.terminalNodeId,
    topologicalOrder: dag.topologicalOrder,
    branch: git.branch,
    headSha: git.headSha,
  };
}

const MOBILE_RE = /\b(mobile|android|ios|emulator|simulator|react native|expo|on-device|device)\b/i;
const WEB_RE = /\b(browser|web ui|page|route|form|layout|css|component|frontend|playwright)\b/i;
const API_RE = /\b(endpoint|http|rest|graphql|api route|status code)\b/i;
const LIVE_CHECK_RE = /\b(on (the )?(emulator|simulator|device)|in (a|the) (real )?browser|live (realm|service|server|environment)|manual(ly)? (qa|test)|screenshots?|screen recordings?)\b/i;
// "fix every row in triage.md": a fan-out over a file whose length is unknown when the graph is planned
const FAN_OUT_RE = /\b(every|each|all)\b[^.\n]{0,40}?\b(rows?|items?|findings?|issues?|tickets?|complaints?)\b[^\n]{0,30}?\b(in|from|of)\s+`?\S+\.(md|json|csv|txt)\b/i;
const QA_AGENTS = new Set(["web-qa", "mobile-qa", "api-qa"]);

/**
 * Non-blocking planner hints printed by `apply` and `validate`: a node whose
 * text suggests mobile, browser or API work but keeps the default validator,
 * a builder DoD that asks for device/browser/live checks or screenshots a QA
 * validator should own, a builder task that fans out over every item of a
 * file, and a QA agent used as a committing builder.
 */
export function lintDag(nodes: PreflightNode[]): string[] {
  const notes: string[] = [];
  for (const n of nodes) {
    // research nodes have no validator and build nothing
    if (n.remediated_by || n.research) continue;
    const text = n.task_description + "\n" + n.definition_of_done;
    const validator = n.validator_agent ?? "validator";
    const workAgent = n.work_agent ?? "builder";
    if (validator === "validator") {
      if (MOBILE_RE.test(text)) notes.push("node \"" + n.id + "\" mentions mobile work but uses the default validator; consider validator_agent \"mobile-qa\"");
      else if (WEB_RE.test(text)) notes.push("node \"" + n.id + "\" mentions browser/UI work but uses the default validator; consider validator_agent \"web-qa\"");
      else if (API_RE.test(text)) notes.push("node \"" + n.id + "\" mentions HTTP/API work but uses the default validator; consider validator_agent \"api-qa\"");
    }
    if (!n.validation_only && workAgent !== "designer" && LIVE_CHECK_RE.test(n.definition_of_done)) {
      notes.push(
        "node \"" + n.id + "\" asks its " + workAgent + " for device/browser/live checks; keep builder DoD items headless (typecheck, tests, lint, build) and leave live QA to a QA validator",
      );
    }
    if (!n.validation_only && FAN_OUT_RE.test(n.task_description)) {
      notes.push(
        "node \"" + n.id + "\" works through every item of a file whose length is unknown when the graph is planned; one node must fit well inside node_timeout_min, so cap it (e.g. RED items only, or at most N) and leave the rest to a follow-up graph",
      );
    }
    if (!n.validation_only && QA_AGENTS.has(workAgent)) {
      notes.push(
        "node \"" + n.id + "\" runs " + workAgent + " as a builder, which must commit; a report-only QA node should be research: true (no commit, findings.md checked by the harness, no validator)",
      );
    }
    if (validator === "reviewer" && LIVE_CHECK_RE.test(n.definition_of_done)) {
      notes.push(
        "node \"" + n.id + "\" uses reviewer but its DoD needs live QA; add a separate validation_only node with a QA validator",
      );
    }
  }
  return notes;
}
