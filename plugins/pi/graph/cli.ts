import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendEvent, formatEvent, readEvents } from "./events.ts";
import { checkDag, discoverAgentNames, lintDag } from "./preflight.ts";
import { renderAscii, renderMermaid } from "./render.ts";
import {
  acceptNode,
  applyGraph,
  escalate,
  load,
  loadNode,
  open,
  patchNode,
  remediate,
  retryNode,
  type FailureClass,
  type GraphDraft,
  type NodePatch,
  type RemediationSpec,
} from "./store.ts";
import { harnessMismatch } from "./version.ts";

// Standalone Node CLI for planner and re-planner graph mutations.
// Runs directly under plain `node` with no Pi imports or build step.
//
// Invocation: node cli.ts <graph-dir> <command> [args...]
// (Also accepts `--graph <dir>` or `PI_GRAPH_DIR` / latest `.agents/graphs/*`.)
// Exits with code 2 immediately when `PI_SUBAGENT_TASK` is set.

const COMMANDS = new Set([
  "apply",
  "validate",
  "show",
  "render",
  "status",
  "inspect",
  "update-node",
  "remediate",
  "escalate",
  "retry",
  "accept",
  "log",
]);

function die(message: string, code = 1): never {
  process.stderr.write("error: " + message + "\n");
  process.exit(code);
}

function readJsonInput(source: string): unknown {
  const raw = source === "-" ? readFileSync(0, "utf8") : readFileSync(source, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    die("invalid JSON in " + source + ": " + (err instanceof Error ? err.message : String(err)));
  }
}

function readTextFile(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (err) {
    die("cannot read file \"" + path + "\": " + (err instanceof Error ? err.message : String(err)));
  }
}

interface ParsedArgs {
  graphDir?: string;
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  let graphDir: string | undefined;
  const rawPos: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--graph" || a === "-g") {
      graphDir = argv[++i];
      if (!graphDir) die("--graph requires a directory path");
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--") && key !== "json" && key !== "human" && key !== "mermaid") {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      rawPos.push(a);
    }
  }

  // Support both `<graphDir> <command> ...` (§3.6) and `<command> ... --graph <dir>`
  let command: string;
  let positionals: string[];
  if (!graphDir && rawPos.length >= 2 && !COMMANDS.has(rawPos[0]) && COMMANDS.has(rawPos[1])) {
    graphDir = rawPos[0];
    command = rawPos[1];
    positionals = rawPos.slice(2);
  } else {
    command = rawPos[0] ?? "";
    positionals = rawPos.slice(1);
  }

  return { graphDir, command, positionals, flags };
}

function resolveGraphDir(explicit?: string): string {
  const fromEnv = explicit ?? process.env.PI_GRAPH_DIR;
  if (fromEnv) {
    const full = resolve(fromEnv);
    if (!existsSync(join(full, "graph.db"))) {
      die("no graph.db found in " + full);
    }
    return full;
  }
  const base = resolve(process.cwd(), ".agents", "graphs");
  if (!existsSync(base)) {
    die("no graph directory specified and " + base + " does not exist");
  }
  const dirs = readdirSync(base)
    .map((name) => join(base, name))
    .filter((p) => {
      try {
        return statSync(p).isDirectory() && existsSync(join(p, "graph.db"));
      } catch {
        return false;
      }
    })
    .sort();
  if (dirs.length === 0) {
    die("no graph.db found under " + base);
  }
  return dirs[dirs.length - 1];
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function printNotes(notes: string[]): void {
  for (const n of notes) process.stderr.write("note: " + n + "\n");
}

function assertAgentKnown(role: string, name: string | undefined, known: ReadonlySet<string>): void {
  if (name !== undefined && !known.has(name)) {
    die("unknown " + role + " \"" + name + "\" (known: " + [...known].sort().join(", ") + ")");
  }
}

// Commands that change a graph a live harness may be running.
const MUTATING_COMMANDS = new Set(["apply", "update-node", "remediate", "escalate", "retry", "accept"]);

function main(): void {
  // Firm access control (§3.6): subagents may never invoke the Graph CLI.
  if (process.env.PI_SUBAGENT_TASK) {
    process.stderr.write("error: graph CLI is forbidden inside a subagent (PI_SUBAGENT_TASK is set)\n");
    process.exit(2);
  }

  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.command) {
    die(
      "usage: cli.ts <graph-dir> <apply|validate|show|render|update-node|remediate|escalate|retry|accept|log> [args...]",
    );
  }

  const graphDir = resolveGraphDir(parsed.graphDir);
  const store = open(graphDir);
  if (MUTATING_COMMANDS.has(parsed.command)) {
    const mismatch = harnessMismatch(load(store).meta);
    if (mismatch) {
      store.close();
      die(mismatch);
    }
  }

  try {
    switch (parsed.command) {
      case "apply": {
        const source = parsed.positionals[0];
        if (!source) die("apply requires a JSON file path or '-' for stdin");
        const raw = readJsonInput(source) as GraphDraft;
        if (!raw || typeof raw !== "object" || !Array.isArray(raw.nodes)) {
          die("draft JSON must be an object with a 'nodes' array");
        }
        const known = discoverAgentNames();
        const check = checkDag(raw.nodes, { knownAgents: known, settings: raw.settings });
        if (!check.ok) {
          for (const e of check.errors) process.stderr.write(e + "\n");
          process.exit(1);
        }
        applyGraph(store, raw);
        process.stdout.write(renderAscii(load(store)) + "\n");
        printNotes(lintDag(raw.nodes));
        break;
      }

      case "validate": {
        const snap = load(store);
        const known = discoverAgentNames();
        const check = checkDag(snap.nodes, {
          knownAgents: known,
          settings: {
            max_parallel: snap.meta.max_parallel,
            max_rework_depth: snap.meta.max_rework_depth,
            node_timeout_min: snap.meta.node_timeout_min,
            baseline_checks: snap.meta.baseline_checks,
          },
        });
        if (!check.ok) {
          for (const e of check.errors) process.stderr.write(e + "\n");
          process.exit(1);
        }
        process.stdout.write("OK (" + snap.nodes.filter((n) => !n.remediated_by).length + " active nodes, terminal: " + check.terminalNodeId + ")\n");
        printNotes(lintDag(snap.nodes));
        break;
      }

      case "show":
      case "inspect": {
        const nodeId = parsed.positionals[0];
        if (nodeId) {
          const node = loadNode(store, nodeId);
          if (!node) die("node \"" + nodeId + "\" not found");
          process.stdout.write(JSON.stringify(node, null, 2) + "\n");
        } else {
          const snap = load(store);
          process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
        }
        break;
      }

      case "render":
      case "status": {
        const snap = load(store);
        if (parsed.flags.json) {
          process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
        } else if (parsed.flags.mermaid) {
          process.stdout.write(renderMermaid(snap));
        } else {
          process.stdout.write(renderAscii(snap) + "\n");
        }
        break;
      }

      case "update-node": {
        const nodeId = parsed.positionals[0];
        if (!nodeId) die("update-node requires <node-id>");
        const existing = loadNode(store, nodeId);
        if (!existing) die("node \"" + nodeId + "\" not found");
        if (existing.state !== "WAITING") {
          die("update-node only allowed on WAITING nodes (node \"" + nodeId + "\" is " + existing.state + ")");
        }

        const patch: NodePatch = {};
        const jsonFile = parsed.positionals[1];
        if (jsonFile) {
          const obj = readJsonInput(jsonFile) as Record<string, unknown>;
          if (typeof obj.task_description === "string") patch.task_description = obj.task_description;
          if (typeof obj.definition_of_done === "string") patch.definition_of_done = obj.definition_of_done;
          if (typeof obj.work_agent === "string") patch.work_agent = obj.work_agent;
          if (typeof obj.validator_agent === "string") patch.validator_agent = obj.validator_agent;
          if (typeof obj.work_model === "string" || obj.work_model === null) patch.work_model = obj.work_model;
          if (typeof obj.validator_model === "string" || obj.validator_model === null) {
            patch.validator_model = obj.validator_model;
          }
          if (typeof obj.validation_only === "boolean") patch.validation_only = obj.validation_only;
          if (typeof obj.research === "boolean") patch.research = obj.research;
          if (Array.isArray(obj.locks)) {
            if (obj.locks.some((l) => typeof l !== "string" || !l.trim())) die("locks must be an array of non-empty strings");
            patch.locks = obj.locks as string[];
          }
        }

        const taskFile = strFlag(parsed.flags, "task-file");
        const taskStr = strFlag(parsed.flags, "task");
        const dodFile = strFlag(parsed.flags, "dod-file");
        const dodStr = strFlag(parsed.flags, "dod");
        const workAgent = strFlag(parsed.flags, "work-agent");
        const valAgent = strFlag(parsed.flags, "validator-agent");
        const workModel = strFlag(parsed.flags, "work-model");
        const valModel = strFlag(parsed.flags, "validator-model");

        if (taskFile) patch.task_description = readTextFile(taskFile);
        else if (taskStr) patch.task_description = taskStr;
        if (dodFile) patch.definition_of_done = readTextFile(dodFile);
        else if (dodStr) patch.definition_of_done = dodStr;
        if (workAgent) patch.work_agent = workAgent;
        if (valAgent) patch.validator_agent = valAgent;
        if (workModel) patch.work_model = workModel;
        if (valModel) patch.validator_model = valModel;

        if (Object.keys(patch).length === 0) {
          die("update-node requires a JSON patch file or at least one field flag");
        }
        if (patch.definition_of_done && /handoff\.md/i.test(patch.definition_of_done)) {
          die("definition_of_done must not mention handoff.md (validators never see the handoff)");
        }
        const known = discoverAgentNames();
        assertAgentKnown("work_agent", patch.work_agent, known);
        assertAgentKnown("validator_agent", patch.validator_agent, known);

        // Once the graph runs, a changed Definition of Done is a decision the user reviews at /graph-merge.
        const dodChanged = patch.definition_of_done !== undefined && patch.definition_of_done !== existing.definition_of_done;
        const decision = strFlag(parsed.flags, "decision");
        if (dodChanged && load(store).meta.status !== "PLANNING") {
          if (!decision?.trim()) die("changing definition_of_done on a started graph requires --decision <what changed and why>");
          appendEvent(graphDir, { ts: new Date().toISOString(), type: "decision", node: nodeId, decision, dod_changed: true });
        }

        patchNode(store, nodeId, patch);
        const updated = loadNode(store, nodeId);
        process.stdout.write(JSON.stringify(updated, null, 2) + "\n");
        break;
      }

      case "remediate": {
        const failedId = parsed.positionals[0];
        if (!failedId) die("remediate requires <failed-node-id>");

        let spec: RemediationSpec;
        const jsonFile = parsed.positionals[1];
        if (jsonFile) {
          const obj = readJsonInput(jsonFile) as Partial<RemediationSpec>;
          if (!obj || typeof obj !== "object") die("remediate file must be a JSON object");
          if (!obj.id || !obj.task_description || !obj.definition_of_done) {
            die("remediate JSON must contain id, task_description, and definition_of_done");
          }
          spec = {
            id: obj.id,
            task_description: obj.task_description,
            definition_of_done: obj.definition_of_done,
            work_agent: obj.work_agent,
            validator_agent: obj.validator_agent,
            work_model: obj.work_model,
            validator_model: obj.validator_model,
            validation_only: obj.validation_only,
          };
        } else {
          const newId = strFlag(parsed.flags, "id");
          const taskFile = strFlag(parsed.flags, "task-file");
          const taskStr = strFlag(parsed.flags, "task");
          const dodFile = strFlag(parsed.flags, "dod-file");
          const dodStr = strFlag(parsed.flags, "dod");
          if (!newId) die("remediate requires a JSON file or --id <new-node-id>");
          const task = taskFile ? readTextFile(taskFile) : taskStr;
          const dod = dodFile ? readTextFile(dodFile) : dodStr;
          if (!task) die("remediate requires --task-file or --task");
          if (!dod) die("remediate requires --dod-file or --dod");
          spec = {
            id: newId,
            task_description: task,
            definition_of_done: dod,
            work_agent: strFlag(parsed.flags, "work-agent"),
            validator_agent: strFlag(parsed.flags, "validator-agent"),
            work_model: strFlag(parsed.flags, "work-model"),
            validator_model: strFlag(parsed.flags, "validator-model"),
          };
        }

        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(spec.id) || spec.id === "result") {
          die("invalid remediation node id \"" + spec.id + "\"");
        }
        const known = discoverAgentNames();
        assertAgentKnown("work_agent", spec.work_agent, known);
        assertAgentKnown("validator_agent", spec.validator_agent, known);

        const failureClass = strFlag(parsed.flags, "class") as FailureClass | undefined;
        if (failureClass && failureClass !== "implementation" && failureClass !== "spec") {
          die("--class must be 'implementation' or 'spec'");
        }
        const human = parsed.flags.human === true;
        // A blocker or spec failure settled without the user goes on record for /graph-merge.
        const decision = strFlag(parsed.flags, "decision");
        const ownCall = !human && (failureClass === "spec" || loadNode(store, failedId)?.failure_phase === "blocked");
        if (ownCall && !decision?.trim()) {
          die("remediating a blocked node or a spec failure without --human requires --decision <what you decided and why>");
        }

        remediate(store, failedId, spec, {
          failureClass: failureClass ?? "implementation",
          human,
        });
        if (decision?.trim()) {
          appendEvent(graphDir, { ts: new Date().toISOString(), type: "decision", node: failedId, decision, remediation: spec.id });
        }
        process.stdout.write(renderAscii(load(store)) + "\n");
        break;
      }

      case "escalate": {
        const nodeId = parsed.positionals[0];
        if (!nodeId) die("escalate requires <node-id>");
        const failureClass = strFlag(parsed.flags, "class") as FailureClass | undefined;
        const reason = strFlag(parsed.flags, "reason");
        if (failureClass !== "implementation" && failureClass !== "spec") {
          die("escalate requires --class implementation|spec");
        }
        if (!reason || !reason.trim()) {
          die("escalate requires --reason <text>");
        }
        escalate(store, nodeId, { failureClass, reason });
        process.stdout.write(renderAscii(load(store)) + "\n");
        break;
      }

      case "retry": {
        const nodeId = parsed.positionals[0];
        if (!nodeId) die("retry requires <node-id>");
        const workModel = strFlag(parsed.flags, "work-model");
        const valModel = strFlag(parsed.flags, "validator-model");
        for (const m of [workModel, valModel]) {
          if (m !== undefined && m.indexOf("/") <= 0) die("model \"" + m + "\" must be \"provider/id\"");
        }
        const node = retryNode(store, nodeId, { work_model: workModel, validator_model: valModel });
        process.stdout.write("Node " + nodeId + " is " + node.state + " again; the running harness picks it up on its next tick.\n");
        process.stdout.write(renderAscii(load(store)) + "\n");
        break;
      }

      case "accept": {
        const nodeId = parsed.positionals[0];
        if (!nodeId) die("accept requires <node-id>");
        const reason = strFlag(parsed.flags, "reason");
        if (!reason || !reason.trim()) die("accept requires --reason <text> (the user's decision)");
        const node = acceptNode(store, nodeId);
        appendEvent(graphDir, { ts: new Date().toISOString(), type: "accepted", node: nodeId, reason, commit: node.commit_sha });
        process.stdout.write("Node " + nodeId + " is DONE at " + node.commit_sha + "; the running harness picks up its dependents on its next tick.\n");
        process.stdout.write(renderAscii(load(store)) + "\n");
        break;
      }

      case "log": {
        const tailFlag = strFlag(parsed.flags, "tail");
        const tail = tailFlag === undefined ? 50 : Number.parseInt(tailFlag, 10);
        if (!Number.isInteger(tail) || tail < 0) die("--tail must be a non-negative integer");
        const nodeFilter = strFlag(parsed.flags, "node");
        let events = readEvents(graphDir);
        if (nodeFilter) events = events.filter((e) => e.node === nodeFilter);
        if (tail > 0) events = events.slice(-tail);
        if (parsed.flags.json) {
          for (const e of events) process.stdout.write(JSON.stringify(e) + "\n");
        } else if (events.length === 0) {
          process.stdout.write("(no harness events yet)\n");
        } else {
          for (const e of events) process.stdout.write(formatEvent(e) + "\n");
        }
        break;
      }

      default:
        die("unknown command \"" + parsed.command + "\"");
    }
  } catch (err) {
    die(err instanceof Error ? err.message : String(err));
  } finally {
    store.close();
  }
}

main();
