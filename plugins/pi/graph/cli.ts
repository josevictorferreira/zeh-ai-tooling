import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkDag, discoverAgentNames } from "./preflight.ts";
import { renderAscii, renderMarkdown } from "./render.ts";
import {
  applyGraph,
  escalate,
  load,
  loadNode,
  open,
  patchNode,
  remediate,
  type FailureClass,
  type GraphDraft,
  type NodePatch,
  type Store,
} from "./store.ts";

// Standalone CLI for reading and mutating a graph SQLite store.
// Invoked by planner/re-planner sessions and humans via `node cli.ts ...`.
// Uses Node built-ins only — no Pi dependency.

const NODE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function usage(): string {
  return [
    "Usage: node cli.ts [--graph <dir>] <command> [options]",
    "",
    "Commands:",
    "  apply <file|->                    Replace draft nodes & settings (PLANNING only)",
    "  remediate <failed-id> --id <new> --task-file <f> --dod-file <f>",
    "            [--work-agent <a>] [--validator-agent <a>]",
    "            [--work-model <m>] [--validator-model <m>]",
    "            [--class implementation|spec] [--human]",
    "  escalate <failed-id> --class implementation|spec --reason <text>",
    "  update-node <waiting-id> [--task-file <f>] [--dod-file <f>]",
    "            [--work-agent <a>] [--validator-agent <a>]",
    "            [--work-model <m>] [--validator-model <m>]",
    "  status [--json]                   Show current graph state",
    "  inspect <node-id>                 Show node details, sessions, handoff, verdict",
  ].join("\n");
}

interface ParsedFlags {
  positionals: string[];
  values: Record<string, string>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  "graph",
  "id",
  "task-file",
  "dod-file",
  "task",
  "dod",
  "work-agent",
  "validator-agent",
  "work-model",
  "validator-model",
  "class",
  "reason",
  "reason-file",
]);

const BOOL_FLAGS = new Set(["human", "json", "help"]);

function parseArgs(argv: string[]): ParsedFlags {
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      booleans.add("help");
      continue;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      if (BOOL_FLAGS.has(name)) {
        booleans.add(name);
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        if (eq > 0) {
          values[name] = arg.slice(eq + 1);
        } else {
          if (i + 1 >= argv.length) throw new Error("flag --" + name + " requires a value");
          values[name] = argv[++i];
        }
        continue;
      }
      throw new Error("unknown flag: --" + name);
    }
    positionals.push(arg);
  }

  return { positionals, values, booleans };
}

function resolveGraphDir(explicit?: string): string {
  if (explicit) return resolve(explicit);
  if (process.env.PI_GRAPH_DIR) return resolve(process.env.PI_GRAPH_DIR);
  const graphsRoot = resolve(process.cwd(), ".agents", "graphs");
  if (!existsSync(graphsRoot)) {
    throw new Error("no --graph specified and " + graphsRoot + " does not exist");
  }
  const entries = readdirSync(graphsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(graphsRoot, d.name, "graph.db")))
    .map((d) => d.name)
    .sort();
  if (entries.length === 0) {
    throw new Error("no graphs found in " + graphsRoot);
  }
  return join(graphsRoot, entries[entries.length - 1]);
}

function writePlanMarkdown(store: Store): void {
  const snap = load(store);
  writeFileSync(join(store.graphDir, "plan.md"), renderMarkdown(snap), "utf8");
}

function readTextOption(values: Record<string, string>, fileKey: string, inlineKey: string): string | undefined {
  if (values[fileKey] !== undefined) {
    return readFileSync(values[fileKey], "utf8").trim();
  }
  if (values[inlineKey] !== undefined) {
    return values[inlineKey].trim();
  }
  return undefined;
}

function assertAgentKnown(role: string, name: string | undefined, known: ReadonlySet<string>): void {
  if (name === undefined) return;
  if (!known.has(name)) {
    throw new Error("unknown " + role + " \"" + name + "\"; known: " + [...known].sort().join(", "));
  }
}

function cmdApply(store: Store, args: ParsedFlags): void {
  const file = args.positionals[1];
  if (!file) throw new Error("apply requires a JSON file path (or '-' for stdin)");
  const raw = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  let draft: GraphDraft;
  try {
    draft = JSON.parse(raw) as GraphDraft;
  } catch (err) {
    throw new Error("invalid JSON in " + file + ": " + (err as Error).message);
  }
  if (!draft || typeof draft !== "object" || !Array.isArray(draft.nodes)) {
    throw new Error("draft JSON must be an object with a \"nodes\" array");
  }
  const known = discoverAgentNames();
  const check = checkDag(draft.nodes, { knownAgents: known, settings: draft.settings });
  if (!check.ok) {
    throw new Error("preflight failed:\n- " + check.errors.join("\n- "));
  }
  applyGraph(store, draft);
  writePlanMarkdown(store);
  process.stdout.write(renderAscii(load(store)) + "\n");
}

function cmdRemediate(store: Store, args: ParsedFlags): void {
  const failedId = args.positionals[1];
  if (!failedId) throw new Error("remediate requires <failed-id>");
  const newId = args.values["id"];
  if (!newId || !NODE_ID_RE.test(newId)) {
    throw new Error("remediate requires --id <new-id> matching " + NODE_ID_RE.source);
  }
  const taskDescription = readTextOption(args.values, "task-file", "task");
  const definitionOfDone = readTextOption(args.values, "dod-file", "dod");
  if (!taskDescription) throw new Error("remediate requires --task-file <f> (non-empty)");
  if (!definitionOfDone) throw new Error("remediate requires --dod-file <f> (non-empty)");

  const known = discoverAgentNames();
  assertAgentKnown("work_agent", args.values["work-agent"], known);
  assertAgentKnown("validator_agent", args.values["validator-agent"], known);

  const cls = args.values["class"] as FailureClass | undefined;
  if (cls !== undefined && cls !== "implementation" && cls !== "spec") {
    throw new Error("--class must be \"implementation\" or \"spec\"");
  }

  const created = remediate(
    store,
    failedId,
    {
      id: newId,
      task_description: taskDescription,
      definition_of_done: definitionOfDone,
      work_agent: args.values["work-agent"],
      validator_agent: args.values["validator-agent"],
      work_model: args.values["work-model"],
      validator_model: args.values["validator-model"],
    },
    { human: args.booleans.has("human"), failureClass: cls },
  );
  writePlanMarkdown(store);
  process.stdout.write(
    "remediated " + failedId + " -> " + created.id +
      " (depth " + created.rework_depth + "/" + created.max_rework_depth + ")\n",
  );
}

function cmdEscalate(store: Store, args: ParsedFlags): void {
  const failedId = args.positionals[1];
  if (!failedId) throw new Error("escalate requires <failed-id>");
  const cls = args.values["class"];
  if (cls !== "implementation" && cls !== "spec") {
    throw new Error("escalate requires --class implementation|spec");
  }
  const reason = readTextOption(args.values, "reason-file", "reason");
  if (!reason) throw new Error("escalate requires --reason <text> (or --reason-file <f>)");
  escalate(store, failedId, { failureClass: cls, reason });
  writePlanMarkdown(store);
  process.stdout.write("escalated " + failedId + " -> NEEDS_HUMAN (" + cls + ")\n");
}

function cmdUpdateNode(store: Store, args: ParsedFlags): void {
  const waitingId = args.positionals[1];
  if (!waitingId) throw new Error("update-node requires <waiting-id>");
  const known = discoverAgentNames();
  assertAgentKnown("work_agent", args.values["work-agent"], known);
  assertAgentKnown("validator_agent", args.values["validator-agent"], known);

  const patch: NodePatch = {};
  const taskDescription = readTextOption(args.values, "task-file", "task");
  const definitionOfDone = readTextOption(args.values, "dod-file", "dod");
  if (taskDescription !== undefined) {
    if (!taskDescription) throw new Error("task_description cannot be empty");
    patch.task_description = taskDescription;
  }
  if (definitionOfDone !== undefined) {
    if (!definitionOfDone) throw new Error("definition_of_done cannot be empty");
    patch.definition_of_done = definitionOfDone;
  }
  if (args.values["work-agent"] !== undefined) patch.work_agent = args.values["work-agent"];
  if (args.values["validator-agent"] !== undefined) patch.validator_agent = args.values["validator-agent"];
  if (args.values["work-model"] !== undefined) patch.work_model = args.values["work-model"] || null;
  if (args.values["validator-model"] !== undefined) patch.validator_model = args.values["validator-model"] || null;

  if (Object.keys(patch).length === 0) {
    throw new Error("update-node requires at least one field flag");
  }

  patchNode(store, waitingId, patch, { requireState: "WAITING" });
  writePlanMarkdown(store);
  process.stdout.write("updated " + waitingId + "\n");
}

function cmdStatus(store: Store, args: ParsedFlags): void {
  const snap = load(store);
  if (args.booleans.has("json")) {
    process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
  } else {
    process.stdout.write(renderAscii(snap) + "\n");
  }
}

function cmdInspect(store: Store, args: ParsedFlags): void {
  const nodeId = args.positionals[1];
  if (!nodeId) throw new Error("inspect requires <node-id>");
  const node = loadNode(store, nodeId);
  if (!node) throw new Error("node \"" + nodeId + "\" not found");

  const lines: string[] = [
    "Node: " + node.id,
    "State: " + node.state,
    "Inputs: " + (node.input_node_ids.length ? node.input_node_ids.join(", ") : "(none)"),
    "Agents: work=" + node.work_agent + (node.work_model ? " (" + node.work_model + ")" : "") +
      ", validator=" + node.validator_agent + (node.validator_model ? " (" + node.validator_model + ")" : ""),
    "Rework depth: " + node.rework_depth + "/" + node.max_rework_depth,
  ];
  if (node.remediates) lines.push("Remediates: " + node.remediates);
  if (node.remediated_by) lines.push("Remediated by: " + node.remediated_by);
  if (node.branch_name) lines.push("Branch: " + node.branch_name);
  if (node.worktree_path) lines.push("Worktree: " + node.worktree_path);
  if (node.start_sha) lines.push("Start SHA: " + node.start_sha);
  if (node.commit_sha) lines.push("Commit SHA: " + node.commit_sha);
  if (node.failure_phase || node.failure_class || node.failure_reason) {
    lines.push(
      "Failure: " +
        [node.failure_phase, node.failure_class].filter(Boolean).join("/") +
        (node.failure_reason ? " — " + node.failure_reason : ""),
    );
  }
  lines.push(
    "Usage: " + node.input_tokens + " in / " + node.output_tokens + " out ($" + node.estimated_cost.toFixed(4) + ")",
  );
  lines.push("", "--- Task ---", node.task_description);
  lines.push("", "--- Definition of Done ---", node.definition_of_done);

  if (node.sessions.length > 0) {
    lines.push("", "--- Sessions (" + node.sessions.length + ") ---");
    for (const s of node.sessions) {
      lines.push(
        "  " + s.id + " [" + s.role + "] " + (s.model ?? "default") +
          " outcome=" + (s.outcome ?? "running") +
          " tokens=" + s.input_tokens + "/" + s.output_tokens +
          " cost=$" + s.cost.toFixed(4),
      );
    }
  }

  if (node.handoff_path && existsSync(node.handoff_path)) {
    lines.push("", "--- Handoff (" + node.handoff_path + ") ---", readFileSync(node.handoff_path, "utf8").trim());
  }
  if (node.verdict_path && existsSync(node.verdict_path)) {
    lines.push("", "--- Verdict (" + node.verdict_path + ") ---", readFileSync(node.verdict_path, "utf8").trim());
  }

  process.stdout.write(lines.join("\n") + "\n");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.booleans.has("help") || args.positionals.length === 0) {
    process.stdout.write(usage() + "\n");
    return;
  }

  const cmd = args.positionals[0];
  const graphDir = resolveGraphDir(args.values["graph"]);
  if (!existsSync(join(graphDir, "graph.db"))) {
    throw new Error("graph database not found at " + join(graphDir, "graph.db"));
  }
  const store = open(graphDir);
  try {
    switch (cmd) {
      case "apply":
        cmdApply(store, args);
        break;
      case "remediate":
        cmdRemediate(store, args);
        break;
      case "escalate":
        cmdEscalate(store, args);
        break;
      case "update-node":
        cmdUpdateNode(store, args);
        break;
      case "status":
        cmdStatus(store, args);
        break;
      case "inspect":
        cmdInspect(store, args);
        break;
      default:
        throw new Error("unknown command: " + cmd + "\n\n" + usage());
    }
  } finally {
    store.close();
  }
}

try {
  main();
} catch (err) {
  process.stderr.write("error: " + (err instanceof Error ? err.message : String(err)) + "\n");
  process.exit(1);
}
