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
  remediated_by?: string | null;
  max_rework_depth?: number;
}

export interface PreflightSettings {
  max_parallel?: number;
  max_rework_depth?: number;
  node_timeout_min?: number;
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
    if (opts?.knownAgents) {
      const workAgent = n.work_agent ?? "builder";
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
