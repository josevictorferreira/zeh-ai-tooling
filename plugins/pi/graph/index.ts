import {
  getAgentDir,
  isToolCallEventType,
  parseFrontmatter,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeTask,
  defaultStateCwd,
  findOnPath,
  killPaneAndWait,
  launchTask,
  readTaskStatus,
  sendToTask,
  tmuxName,
} from "../subagents/api";
import { livePanes, type Exec } from "../subagents/tmux";
import { chooseModel, countOpenByModel, readPool } from "../subagents/pool.ts";
import { registerTypes, resolveSkills, resolveType, type SubagentType } from "../subagents/types";
import { checkGitRepo, checkDag, discoverAgentNames } from "./preflight.ts";
import { formatEvent, readEvents } from "./events.ts";
import { cleanGraphBranches, defaultStateDir, mainCheckoutGitWritePattern, mergeResultBranch, revParse } from "./git.ts";
import { GraphHarness, type GraphRunner } from "./harness.ts";
import { buildKickoffPrompt, buildMergeReview } from "./prompts.ts";
import { renderAscii, renderMermaid, renderSummaryLine, renderWidgetLines } from "./render.ts";
import { init, load, open, patchMeta, type GraphSnapshot } from "./store.ts";
import { readSessionUsage } from "./telemetry.ts";
import { CODE_VERSION, computeCodeVersion } from "./version.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const EXT_ENTRY = fileURLToPath(import.meta.url);
const CLI_PATH = join(EXT_DIR, "cli.ts");
const SKILL_PATH = join(EXT_DIR, "skill", "SKILL.md");
const AGENTS_DIR = join(EXT_DIR, "agents");
// Skills shipped with this extension. Not installed globally, so only agents that list them can load them.
const AGENT_SKILLS_DIR = join(EXT_DIR, "agent-skills");

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** graph/cli.ts, or graph.db / graph.json addressed through this graph's directory (not any path containing the words). */
export function blockedBashPattern(graphDir: string): RegExp {
  return new RegExp(
    "graph/cli\\.ts|(?:" + escapeRe(resolve(graphDir)) + "|\\.agents/graphs/[^/\\s'\"]+)/graph\\.(?:db|json)\\b",
    "i",
  );
}

function isInside(targetPath: string, rootDir: string): boolean {
  const rel = relative(resolve(rootDir), resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function registerChildGuard(
  pi: ExtensionAPI,
  graphDir: string,
  nodeDir: string | undefined,
  role: string | undefined,
  verdictPath: string | undefined,
  scratchDir: string | undefined,
  cleanupPath: string | undefined,
): void {
  const resolvedVerdict = verdictPath ? resolve(verdictPath) : undefined;
  const resolvedCleanup = cleanupPath ? resolve(cleanupPath) : undefined;
  // Validators may write scratch files (QA scripts, screenshots, logs) outside the repository.
  const scratchRoots = [tmpdir(), "/tmp", ...(scratchDir ? [scratchDir] : [])];
  const blockedBash = blockedBashPattern(graphDir);
  // graph dirs are <repo>/.agents/graphs/<id>
  const repoDir = resolve(graphDir, "..", "..", "..");
  const mainCheckoutWrite = mainCheckoutGitWritePattern(repoDir);
  pi.on("tool_call", (event, ctx) => {
    if (role === "validation") {
      if (isToolCallEventType("edit", event)) {
        return {
          block: true,
          reason: "Blocked: validator subagents may not edit files.",
        };
      }
      if (isToolCallEventType("write", event)) {
        const target = resolve(ctx.cwd, event.input.path);
        const allowed =
          target === resolvedVerdict ||
          target === resolvedCleanup ||
          (!isInside(target, ctx.cwd) && !isInside(target, graphDir) && scratchRoots.some((r) => isInside(target, r)));
        if (!allowed) {
          return {
            block: true,
            reason:
              "Blocked: validator subagents may only write their verdict file (" +
              (resolvedVerdict ?? "none") +
              "), the cleanup hook, or scratch files under " + (scratchDir ?? tmpdir()) + ".",
          };
        }
        return;
      }
      // Unbiased validation: the builder's handoff is not evidence.
      if (isToolCallEventType("read", event)) {
        const target = resolve(ctx.cwd, event.input.path);
        if (basename(target) === "handoff.md" && isInside(target, graphDir)) {
          return { block: true, reason: "Blocked: validators verify the code, not the builder's handoff.md." };
        }
      }
      if (isToolCallEventType("bash", event) && /handoff\.md/i.test(event.input.command)) {
        return { block: true, reason: "Blocked: validators verify the code, not the builder's handoff.md." };
      }
    }
    if (role === "research" && (isToolCallEventType("edit", event) || isToolCallEventType("write", event))) {
      // findings.md, blocked.md and cleanup.sh all live in the node directory
      const target = resolve(ctx.cwd, event.input.path);
      const allowed =
        (nodeDir !== undefined && isInside(target, nodeDir)) ||
        (!isInside(target, ctx.cwd) && !isInside(target, graphDir) && scratchRoots.some((r) => isInside(target, r)));
      if (!allowed) {
        return {
          block: true,
          reason:
            "Blocked: research subagents are read-only; they may only write in their node directory (" +
            (nodeDir ?? "none") + ") or scratch files under " + (scratchDir ?? tmpdir()) + ".",
        };
      }
      return;
    }
    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      const target = resolve(ctx.cwd, event.input.path);
      if (isInside(target, graphDir) && (!nodeDir || !isInside(target, nodeDir))) {
        return {
          block: true,
          reason:
            "Blocked: graph subagents may only write inside their own node directory (" +
            (nodeDir ?? "none") +
            "), not other files under " +
            graphDir,
        };
      }
      return;
    }
    if (isToolCallEventType("bash", event)) {
      if (blockedBash.test(event.input.command)) {
        return {
          block: true,
          reason: "Blocked: graph subagents may not access graph/cli.ts, graph.db, or graph.json.",
        };
      }
      if (mainCheckoutWrite.test(event.input.command)) {
        return {
          block: true,
          reason:
            "Blocked: " + repoDir + " is the user's own checkout; graph subagents may only read it " +
            "(git log/show/diff/status). Run git commands that change anything in your worktree (" + ctx.cwd + ") instead. " +
            "If a read-only command was blocked because it shares a line with a git write, run them as separate calls.",
        };
      }
    }
  });
}

function loadGraphAgentDefs(): SubagentType[] {
  if (!existsSync(AGENTS_DIR)) return [];
  const defs: SubagentType[] = [];
  for (const file of readdirSync(AGENTS_DIR).sort()) {
    if (!file.endsWith(".md")) continue;
    const name = file.slice(0, -3);
    const raw = readFileSync(join(AGENTS_DIR, file), "utf8");
    const parsed = parseFrontmatter<{
      description?: string;
      tools?: string[] | string;
      skills?: string[] | string;
      model?: string[] | string;
      models?: string[] | string;
      fallbackModel?: string;
    }>(raw);
    const fm = parsed.frontmatter;
    const toList = (v: string[] | string | undefined): string[] | undefined => {
      if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
      if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
      return undefined;
    };
    defs.push({
      name,
      description: typeof fm.description === "string" ? fm.description.trim() : name + " graph agent",
      prompt: parsed.body.trim(),
      tools: toList(fm.tools),
      skills: toList(fm.skills)?.map((s) => (existsSync(join(AGENT_SKILLS_DIR, s)) ? join(AGENT_SKILLS_DIR, s) : s)),
      models: toList(fm.models ?? fm.model),
      fallbackModel: typeof fm.fallbackModel === "string" ? fm.fallbackModel.trim() : undefined,
    });
  }
  return defs;
}

export function normalizeGoal(raw: string): string {
  let text = raw.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith("\"") && text.endsWith("\"")) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

const SLUG_STOP_WORDS = new Set([
  "a", "an", "the", "i", "we", "you", "me", "my", "our", "it", "this", "that", "these", "those",
  "is", "are", "be", "to", "of", "in", "on", "for", "and", "or", "with", "into", "from", "by", "at", "as",
  "want", "need", "please", "can", "could", "would", "should", "let", "lets", "let's", "ok", "okay", "so", "now", "then",
  "already", "just", "all", "some", "no", "not", "do", "make", "get", "fix", "issues", "issue",
]);

export function slugGoal(goal: string): string {
  const all = normalizeGoal(goal)
    .toLowerCase()
    .replace(/['’]/g, "") // "let's" -> "lets", a stop word, not "let" + "s"
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const content = all.filter((w) => !SLUG_STOP_WORDS.has(w) && !/^\d+$/.test(w));
  const words = (content.length > 0 ? content : all).slice(0, 5);
  const slug = words.join("-").slice(0, 40).replace(/-+$/g, "");
  return slug || "graph";
}

function graphsRootOf(repoDir: string): string {
  return join(repoDir, ".agents", "graphs");
}

function listGraphIds(repoDir: string): string[] {
  const root = graphsRootOf(repoDir);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((entry) => /^\d{4}-/.test(entry) && existsSync(join(root, entry, "graph.db")))
    .sort();
}

/** Tab completions for a graph id: the cwd repo's unfinished graphs, newest first. */
function openGraphCompletions(prefix: string): { value: string; label: string; description?: string }[] | null {
  let repoDir: string;
  try {
    repoDir = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
  const items: { value: string; label: string; description?: string }[] = [];
  for (const id of listGraphIds(repoDir).reverse()) {
    if (!id.startsWith(prefix.trim())) continue;
    let description: string | undefined;
    try {
      const graph = JSON.parse(readFileSync(join(graphsRootOf(repoDir), id, "graph.json"), "utf8"));
      if (graph.meta.status === "DONE") continue;
      const active = (graph.nodes as { state: string; remediated_by: string | null }[]).filter((n) => !n.remediated_by);
      const blocked = active.filter((n) => n.state === "NEEDS_HUMAN" || n.state === "FAILED").length;
      description =
        graph.meta.status + ", " + active.filter((n) => n.state === "DONE").length + "/" + active.length + " done" +
        (blocked ? ", " + blocked + " blocked" : "");
    } catch {
      // no readable export yet: still offer the id
    }
    items.push({ value: id, label: id, description });
  }
  return items.length > 0 ? items : null;
}

/** The settings of the repo's latest graph, from its exported `graph.json`. */
function readPreviousSettings(repoDir: string): { graphId: string; settings: Record<string, unknown> } | undefined {
  const graphId = listGraphIds(repoDir).at(-1);
  if (!graphId) return undefined;
  try {
    const meta = JSON.parse(readFileSync(join(graphsRootOf(repoDir), graphId, "graph.json"), "utf8")).meta;
    const settings: Record<string, unknown> = {};
    for (const key of ["max_parallel", "max_rework_depth", "node_timeout_min", "worktree_setup", "allowed_side_effects", "baseline_checks"]) {
      if (meta?.[key] != null && !(Array.isArray(meta[key]) && meta[key].length === 0)) settings[key] = meta[key];
    }
    return { graphId, settings };
  } catch {
    return undefined;
  }
}

function nextGraphId(repoDir: string, goal: string): string {
  const root = graphsRootOf(repoDir);
  let maxNum = 0;
  if (existsSync(root)) {
    for (const entry of readdirSync(root)) {
      const m = /^(\d{4})-/.exec(entry);
      if (m) maxNum = Math.max(maxNum, Number.parseInt(m[1], 10));
    }
  }
  const num = String(maxNum + 1).padStart(4, "0");
  return num + "-" + slugGoal(goal);
}

function resolveGraphDir(repoDir: string, idArg?: string): { id: string; dir: string } | { error: string } {
  const ids = listGraphIds(repoDir);
  if (ids.length === 0) return { error: "No graphs found under .agents/graphs/. Run /graph <goal> first." };
  const trimmed = idArg?.trim();
  if (!trimmed) {
    const newest = ids[ids.length - 1];
    return { id: newest, dir: join(graphsRootOf(repoDir), newest) };
  }
  const exact = ids.find((i) => i === trimmed);
  if (exact) return { id: exact, dir: join(graphsRootOf(repoDir), exact) };
  const prefix = ids.filter((i) => i.startsWith(trimmed));
  if (prefix.length === 1) return { id: prefix[0], dir: join(graphsRootOf(repoDir), prefix[0]) };
  if (prefix.length > 1) return { error: "Ambiguous graph id \"" + trimmed + "\": " + prefix.join(", ") };
  return { error: "Graph \"" + trimmed + "\" not found. Known: " + ids.join(", ") };
}

/** Longest a single baseline check may run before /graph-start gives up on it. */
const BASELINE_TIMEOUT_MS = 15 * 60_000;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function makeSubagentRunner(exec: Exec, ctx: ExtensionContext, graphId: string): GraphRunner {
  const stateCwd = defaultStateCwd(ctx);
  // One registry root per graph, not per Pi session: after a Pi restart the new
  // harness still finds (and keeps polling) the nodes that kept running.
  const root = "graph-" + graphId;
  // Pane of every task this runner launched: closing must still kill it when the
  // task record is gone (e.g. a home sync replaced ~/.pi/agent), or a respawn
  // would run beside the old session in the same worktree.
  const panes = new Map<string, string>();
  return {
    async launch(req) {
      const res = await launchTask(
        { exec, ctx },
        {
          type: req.type,
          title: req.title,
          prompt: req.prompt,
          cwd: req.cwd,
          stateCwd,
          model: req.model,
          window: req.window,
          env: req.env,
          managed: true,
          root,
          extensions: [EXT_ENTRY],
        },
      );
      panes.set(res.record.id, res.paneId);
      return {
        taskId: res.record.id,
        model: res.record.model,
        sessionFile: res.record.sessionFile,
      };
    },
    async poll(taskId) {
      const st = await readTaskStatus({ exec, ctx }, taskId, { stateCwd, root });
      if (!st) return undefined;
      return {
        status: st.record.status,
        turns: st.record.turns,
        lastStopReason: st.record.lastStopReason,
        model: st.record.model,
        sessionFile: st.record.sessionFile,
        paneAlive: st.paneAlive,
        result: st.result,
      };
    },
    async send(taskId, message, opts) {
      await sendToTask({ exec, ctx }, taskId, message, { stateCwd, root, steer: opts?.steer });
    },
    async close(taskId) {
      const closed = await closeTask({ exec, ctx }, taskId, { stateCwd, root });
      const pane = panes.get(taskId);
      // throws while the pane may still run: the harness then waits before relaunching
      if (closed.length === 0 && pane) await killPaneAndWait(exec, pane);
      panes.delete(taskId);
    },
    async readUsage(sessionFile) {
      return readSessionUsage(sessionFile);
    },
    async fallbackModel(agentType, failedModel) {
      // with a `subagents.models` list: the first other listed model with a free slot
      const pool = await readPool();
      if (pool.length > 0) {
        return chooseModel(undefined, pool, await countOpenByModel(await livePanes(exec)), failedModel ?? undefined);
      }
      try {
        return (await resolveType(agentType)).fallbackModel;
      } catch {
        return undefined;
      }
    },
  };
}

function mergeReview(graphDir: string): string {
  const planPath = join(graphDir, "plan.md");
  return buildMergeReview(readEvents(graphDir), existsSync(planPath) ? readFileSync(planPath, "utf8") : null);
}

export default function graphExtension(pi: ExtensionAPI) {
  // Child-mode guard (§3.11): in a graph subagent, register ONLY the tool_call guard.
  if (process.env.PI_GRAPH_DIR) {
    registerChildGuard(
      pi,
      process.env.PI_GRAPH_DIR,
      process.env.PI_GRAPH_NODE_DIR,
      process.env.PI_GRAPH_ROLE,
      process.env.PI_GRAPH_VERDICT_PATH,
      process.env.PI_GRAPH_SCRATCH,
      process.env.PI_GRAPH_CLEANUP,
    );
    return;
  }

  // Register graph-specific agent definitions (agents/*.md) into subagents registry.
  const graphAgentDefs = loadGraphAgentDefs();
  if (graphAgentDefs.length > 0) {
    registerTypes(graphAgentDefs);
  }

  const exec: Exec = (cmd, args, opts) => pi.exec(cmd, args, opts);
  let activeHarness: GraphHarness | undefined;

  function updateUi(ctx: ExtensionContext, snap: GraphSnapshot | undefined): void {
    if (!ctx.hasUI) return;
    if (!snap) {
      ctx.ui.setStatus("graph", undefined);
      ctx.ui.setWidget("graph", undefined);
      return;
    }
    ctx.ui.setStatus("graph", renderSummaryLine(snap));
    ctx.ui.setWidget("graph", renderWidgetLines(snap));
  }

  async function resolveRepoRoot(ctx: ExtensionContext): Promise<string | undefined> {
    const res = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd: ctx.cwd });
    if (res.code !== 0) return undefined;
    return res.stdout.trim() || undefined;
  }

  // ---- /graph <goal> ----
  pi.registerCommand("graph", {
    description:
      "Initialize a new task graph under .agents/graphs/NNNN-<slug>/ and start planning (--plan <file> reuses an existing plan).",
    handler: async (args, ctx) => {
      if (process.env.PI_SUBAGENT_TASK) {
        ctx.ui.notify("Refused: /graph cannot run inside a subagent.", "error");
        return;
      }
      let rest = args.trim();
      let planFile: string | undefined;
      const planMatch = /^--plan(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))\s*/.exec(rest);
      if (planMatch) {
        planFile = (planMatch[1] ?? planMatch[2] ?? planMatch[3]).replace(/^@/, "");
        rest = rest.slice(planMatch[0].length);
      }
      const goal = normalizeGoal(rest);
      if (!goal) {
        ctx.ui.notify("Usage: /graph [--plan <file>] <goal>", "warning");
        return;
      }
      const planSource = planFile ? resolve(ctx.cwd, planFile) : undefined;
      if (planSource && !existsSync(planSource)) {
        ctx.ui.notify("Plan file not found: " + planSource, "error");
        return;
      }
      const repoDir = await resolveRepoRoot(ctx);
      if (!repoDir) {
        ctx.ui.notify("Refused: /graph requires a git repository.", "error");
        return;
      }
      const gitCheck = checkGitRepo(repoDir);
      if (!gitCheck.headSha) {
        ctx.ui.notify("Refused: repository must have an initial commit (HEAD).", "error");
        return;
      }

      const previousSettings = readPreviousSettings(repoDir);
      const referencedDocs = [...goal.matchAll(/@(\S+)/g)]
        .map((m) => m[1].replace(/[.,;:)]+$/, ""))
        .filter((p) => existsSync(resolve(ctx.cwd, p)));
      const id = nextGraphId(repoDir, goal);
      const graphDir = join(graphsRootOf(repoDir), id);
      mkdirSync(graphDir, { recursive: true });
      writeFileSync(join(graphDir, ".gitignore"), "graph.db*\n", "utf8");

      const store = init(graphDir, { id, goal });
      const snap = load(store);
      store.close();
      updateUi(ctx, snap);
      if (planSource) copyFileSync(planSource, join(graphDir, "plan.md"));

      const availableAgents = [
        ...discoverAgentNames({
          graphAgentsDir: AGENTS_DIR,
          userSubagentsDir: join(getAgentDir(), "subagents"),
        }),
      ];
      const kickoff = buildKickoffPrompt({
        graphDir,
        cliPath: CLI_PATH,
        skillPath: SKILL_PATH,
        nodeBin: process.execPath,
        goal,
        availableAgents,
        planProvided: Boolean(planSource),
        previousSettings,
        referencedDocs: planSource ? undefined : referencedDocs,
      });

      ctx.ui.notify("Created graph " + id + " at " + graphDir, "info");
      pi.sendUserMessage(kickoff);
    },
  });

  // ---- /graph-start [id] ----
  pi.registerCommand("graph-start", {
    description: "Run pre-flight checks, confirm topology, and execute (or resume) a task graph.",
    getArgumentCompletions: openGraphCompletions,
    handler: async (args, ctx) => {
      if (process.env.PI_SUBAGENT_TASK) {
        ctx.ui.notify("Refused: /graph-start cannot run inside a subagent.", "error");
        return;
      }
      const repoDir = await resolveRepoRoot(ctx);
      if (!repoDir) {
        ctx.ui.notify("Refused: /graph-start requires a git repository.", "error");
        return;
      }

      const resolved = resolveGraphDir(repoDir, args);
      if ("error" in resolved) {
        ctx.ui.notify(resolved.error, "error");
        return;
      }
      const { id, dir: graphDir } = resolved;

      const store = open(graphDir);
      let snap: GraphSnapshot;
      try {
        snap = load(store);
      } finally {
        store.close();
      }

      if (snap.meta.status === "DONE") {
        ctx.ui.notify("Graph " + id + " is already DONE (result: graph/" + id + "/result).", "info");
        return;
      }

      if (snap.meta.harness_pid && snap.meta.harness_pid !== process.pid && isPidAlive(snap.meta.harness_pid)) {
        ctx.ui.notify(
          "Another Pi process (pid " + snap.meta.harness_pid + ") is already running graph " + id + ".",
          "error",
        );
        return;
      }

      // Environment + DAG pre-flight checks (§3.6)
      const errors: string[] = [];
      const gitCheck = checkGitRepo(repoDir);
      if (!gitCheck.headSha) {
        errors.push("Not a git repository with a valid HEAD commit.");
      }
      const isDirty = gitCheck.errors.some((e) => e.includes("working tree is dirty"));
      if (!(await findOnPath("tmux"))) {
        errors.push("tmux not found on PATH.");
      }

      if (computeCodeVersion() !== CODE_VERSION) {
        errors.push("The graph extension was updated on disk after this Pi process loaded it; quit and restart Pi so the harness runs the installed code.");
      }

      const dag = checkDag(snap.nodes);
      for (const e of dag.errors) errors.push(e);

      const activeNodes = snap.nodes.filter((n) => !n.remediated_by);
      const checkedAgents = new Set<string>();
      for (const node of activeNodes) {
        for (const agentName of [node.work_agent, node.validator_agent]) {
          if (checkedAgents.has(agentName)) continue;
          checkedAgents.add(agentName);
          try {
            const def = await resolveType(agentName);
            await resolveSkills(def.skills, ctx.cwd);
          } catch (err) {
            errors.push("Agent \"" + agentName + "\": " + (err as Error).message);
          }
        }
        for (const model of [node.work_model, node.validator_model]) {
          if (!model) continue;
          const slash = model.indexOf("/");
          if (slash <= 0 || !ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1))) {
            errors.push("Node \"" + node.id + "\" references unknown model \"" + model + "\".");
          }
        }
      }

      if (errors.length > 0) {
        ctx.ui.notify("Pre-flight failed:\n- " + errors.join("\n- "), "error");
        return;
      }

      const ascii = renderAscii(snap);
      writeFileSync(join(graphDir, "graph.mmd"), renderMermaid(snap), "utf8");

      if (snap.meta.status === "PLANNING" && snap.meta.baseline_checks.length > 0) {
        // A gate that already fails on the base commit makes every DoD that names it unsatisfiable.
        ctx.ui.notify("Running " + snap.meta.baseline_checks.length + " baseline check(s) on the base commit…", "info");
        const failed: string[] = [];
        for (const command of snap.meta.baseline_checks) {
          const res = await pi.exec("sh", ["-c", command], { cwd: repoDir, timeout: BASELINE_TIMEOUT_MS });
          if (res.code === 0) continue;
          const tail = (res.stdout + "\n" + res.stderr).trim().split("\n").slice(-30).join("\n");
          failed.push("### `" + command + "` (exit " + res.code + ")\n```\n" + tail + "\n```");
        }
        if (failed.length > 0) {
          void pi.sendMessage(
            {
              customType: "graph-baseline",
              display: true,
              content:
                "# Graph " + id + ": baseline checks fail before any node runs\n\n" +
                "These `baseline_checks` fail on the current checkout, so no node could satisfy a Definition of Done that requires them. " +
                "The graph was not started.\n\n" + failed.join("\n\n") + "\n\n" +
                "Fix the plan, then re-run `apply` and tell the user to run `/graph-start` again: add a first node that restores the gate " +
                "(every node that needs it takes it as input), or scope the DoD commands to what passes today, or drop a check that no DoD relies on. " +
                "Tell the user which you chose.",
              details: { graphId: id },
            },
            { triggerTurn: true },
          );
          ctx.ui.notify("Graph " + id + " not started: " + failed.length + " baseline check(s) failed.", "error");
          return;
        }
      }

      if (snap.meta.status === "PLANNING") {
        const dirtyNote = isDirty
          ? "\n\nWarning: main checkout has uncommitted changes (they are NOT part of the graph)."
          : "";
        if (!ctx.hasUI) {
          ctx.ui.notify("Cannot confirm /graph-start without interactive UI.", "error");
          return;
        }
        const ok = await ctx.ui.confirm(
          "Start graph " + id + "?",
          ascii + dirtyNote,
        );
        if (!ok) {
          ctx.ui.notify("Cancelled. Graph " + id + " remains in PLANNING.", "info");
          return;
        }

        const baseSha = revParse(repoDir, "HEAD");
        const baseBranch = gitCheck.branch ?? "HEAD";
        const s = open(graphDir);
        try {
          patchMeta(s, {
            base_branch: baseBranch,
            base_sha: baseSha,
            status: "RUNNING",
            approved_at: new Date().toISOString(),
          });
          snap = load(s);
        } finally {
          s.close();
        }
      }

      // Stop any prior harness owned by this session
      if (activeHarness) {
        activeHarness.close();
        activeHarness = undefined;
      }

      const runner = makeSubagentRunner(exec, ctx, id);
      const harness = new GraphHarness({
        repoDir,
        graphDir,
        cliPath: CLI_PATH,
        nodeBin: process.execPath,
        stateDir: defaultStateDir(),
        runner,
        callbacks: {
          onSnapshot: (s) => updateUi(ctx, s),
          onFailure: ({ node, prompt }) => {
            void pi.sendMessage(
              {
                customType: "graph-failure",
                display: true,
                content: prompt,
                details: { graphId: id, nodeId: node.id, phase: node.failure_phase },
              },
              { deliverAs: "steer", triggerTurn: true },
            );
          },
          onStalled: (s, report) => {
            const blockers = s.nodes
              .filter((n) => !n.remediated_by && (n.state === "NEEDS_HUMAN" || n.state === "FAILED"))
              .map((n) => n.id + " (" + n.state + ")")
              .join(", ");
            // a toast alone is easy to miss and says nothing about why; keep the reason in the conversation
            void pi.sendMessage(
              { customType: "graph-stalled", display: true, content: report, details: { graphId: id } },
              { triggerTurn: false },
            );
            ctx.ui.notify("Graph " + id + " is stalled waiting on: " + blockers, "warning");
            // nobody may be watching the terminal: same desktop notifier as the notify extension
            const off = ["0", "false", "off"].includes((process.env.NOTIFY_ENABLED || "1").toLowerCase());
            if (!off) {
              void pi
                .exec(
                  process.env.NOTIFY_COMMAND || "notify-send",
                  ["--app-name", "pi", "--urgency", "critical", "--expire-time", "0", "pi graph " + id + ": needs you", "Stalled on " + blockers],
                  { timeout: 5000 },
                )
                .catch(() => {});
            }
          },
          onDone: ({ snap: doneSnap, resultBranch }) => {
            updateUi(ctx, doneSnap);
            const review = mergeReview(harness.graphDir);
            const summary =
              renderAscii(doneSnap) +
              "\n\nResult branch: `" +
              resultBranch.branch +
              "` (" +
              resultBranch.resultSha.slice(0, 7) +
              ")\nMerge it into the current branch and delete the graph branches:\n  /graph-merge " +
              id +
              "\n(or by hand: git merge --no-ff " +
              resultBranch.branch +
              ", then /graph-clean " +
              id +
              ")" +
              (review ? "\n\nReview before merging:\n\n" + review : "");
            void pi.sendMessage(
              {
                customType: "graph-done",
                display: true,
                content: summary,
                details: { graphId: id, branch: resultBranch.branch, sha: resultBranch.resultSha },
              },
              { triggerTurn: false },
            );
            ctx.ui.notify("Graph " + id + " completed! Result on " + resultBranch.branch, "info");
            if (activeHarness === harness) {
              harness.close();
              activeHarness = undefined;
            }
          },
          onNotify: (text, level) => ctx.ui.notify(text, level),
        },
      });

      activeHarness = harness;
      updateUi(ctx, snap);
      harness.start();
      ctx.ui.notify("Graph " + id + " running (window: graph-" + id + ").", "info");
    },
  });

  // ---- /graph-status [id] ----
  pi.registerCommand("graph-status", {
    description: "Display graph topology, node states, models, elapsed time, tokens, cost, and tmux attach command.",
    handler: async (args, ctx) => {
      const repoDir = await resolveRepoRoot(ctx);
      if (!repoDir) {
        ctx.ui.notify("Not inside a git repository.", "error");
        return;
      }
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const showLog = tokens.includes("--log");
      const trimmed = tokens.filter((t) => t !== "--log").join(" ");
      let graphDir: string;
      let id: string;
      if (!trimmed && activeHarness) {
        graphDir = activeHarness.graphDir;
        id = load(activeHarness.store).meta.id;
      } else {
        const resolved = resolveGraphDir(repoDir, trimmed || undefined);
        if ("error" in resolved) {
          ctx.ui.notify(resolved.error, "error");
          return;
        }
        id = resolved.id;
        graphDir = resolved.dir;
      }

      const s = open(graphDir);
      const snap = load(s);
      s.close();
      updateUi(ctx, snap);

      const sessionName = await tmuxName(exec, ctx);
      const attachLine = "tmux attach -t " + sessionName + " \\; select-window -t graph-" + id;
      const live = snap.nodes
        .filter((n) => n.active_session_id)
        .map((n) => {
          const s = n.sessions.find((x) => x.id === n.active_session_id);
          return "  " + n.id + " (" + (s?.role ?? "?") + "): " + (s?.session_file ?? "session file not known yet");
        });
      const content =
        renderAscii(snap) +
        "\n\nWindow: graph-" + id + "\nAttach: " + attachLine +
        (live.length ? "\nLive sessions:\n" + live.join("\n") : "") +
        (snap.meta.result_sha ? "\nMerge:  /graph-merge " + id : "") +
        (showLog
          ? "\n\nHarness log (last 40 events):\n" +
            (readEvents(graphDir, 40).map(formatEvent).join("\n") || "(no events yet)")
          : "");

      pi.sendMessage(
        {
          customType: "graph-status",
          display: true,
          content,
          details: { graphId: id, status: snap.meta.status },
        },
        { triggerTurn: false },
      );
    },
  });

  // ---- /graph-clean [id] [--force] ----
  pi.registerCommand("graph-clean", {
    description: "Delete graph/<id>/* branches once graph/<id>/result is merged into HEAD (pass --force to delete unmerged).",
    handler: async (args, ctx) => {
      if (process.env.PI_SUBAGENT_TASK) {
        ctx.ui.notify("Refused: /graph-clean cannot run inside a subagent.", "error");
        return;
      }
      const repoDir = await resolveRepoRoot(ctx);
      if (!repoDir) {
        ctx.ui.notify("Not inside a git repository.", "error");
        return;
      }
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const force = tokens.includes("--force") || tokens.includes("-f");
      const idArg = tokens.find((t) => t !== "--force" && t !== "-f");

      const resolved = resolveGraphDir(repoDir, idArg);
      if ("error" in resolved) {
        ctx.ui.notify(resolved.error, "error");
        return;
      }

      const res = cleanGraphBranches(repoDir, resolved.id, { force });
      if (res.skippedReason) {
        ctx.ui.notify(res.skippedReason, "warning");
        return;
      }
      ctx.ui.notify(
        "Deleted " + res.deleted.length + " branch(es) for " + resolved.id + ": " + res.deleted.join(", "),
        "info",
      );
    },
  });

  // ---- /graph-merge [id] ----
  pi.registerCommand("graph-merge", {
    description: "Merge graph/<id>/result into the current branch (--no-ff), then delete the graph's branches.",
    handler: async (args, ctx) => {
      if (process.env.PI_SUBAGENT_TASK) {
        ctx.ui.notify("Refused: /graph-merge cannot run inside a subagent.", "error");
        return;
      }
      const repoDir = await resolveRepoRoot(ctx);
      if (!repoDir) {
        ctx.ui.notify("Not inside a git repository.", "error");
        return;
      }
      const resolved = resolveGraphDir(repoDir, args.trim() || undefined);
      if ("error" in resolved) {
        ctx.ui.notify(resolved.error, "error");
        return;
      }
      const s = open(resolved.dir);
      const snap = load(s);
      s.close();
      if (snap.meta.status !== "DONE") {
        ctx.ui.notify("Graph " + resolved.id + " is " + snap.meta.status + "; only a DONE graph can be merged.", "error");
        return;
      }
      const gitCheck = checkGitRepo(repoDir);
      const dirty = gitCheck.errors.find((e) => e.includes("working tree is dirty"));
      if (dirty) {
        ctx.ui.notify("Refused: " + dirty, "error");
        return;
      }
      if (snap.meta.base_branch && gitCheck.branch && gitCheck.branch !== snap.meta.base_branch && ctx.hasUI) {
        const ok = await ctx.ui.confirm(
          "Merge into " + gitCheck.branch + "?",
          "Graph " + resolved.id + " was based on " + snap.meta.base_branch + ", but " + gitCheck.branch + " is checked out.",
        );
        if (!ok) return;
      }
      const review = mergeReview(resolved.dir);
      if (review && ctx.hasUI) {
        pi.sendMessage(
          { customType: "graph-review", display: true, content: "# Graph " + resolved.id + ": review before merging\n\n" + review, details: { graphId: resolved.id } },
          { triggerTurn: false },
        );
        const ok = await ctx.ui.confirm("Merge graph " + resolved.id + "?", "Decisions taken without you and items left for your review are listed in the conversation.");
        if (!ok) return;
      }
      const merged = mergeResultBranch(repoDir, resolved.id);
      if (!merged.ok) {
        ctx.ui.notify(merged.message, "error");
        return;
      }
      const cleaned = cleanGraphBranches(repoDir, resolved.id);
      ctx.ui.notify(
        merged.message +
          (cleaned.skippedReason ? " " + cleaned.skippedReason : " Deleted " + cleaned.deleted.length + " graph branch(es)."),
        "info",
      );
    },
  });

  // ---- /graph-stop ----
  pi.registerCommand("graph-stop", {
    description: "Stop the running graph loop and close node panes (state stays resumable via /graph-start).",
    handler: async (_args, ctx) => {
      if (!activeHarness) {
        ctx.ui.notify("No running graph in this session.", "info");
        return;
      }
      const harness = activeHarness;
      activeHarness = undefined;
      await harness.stopAndClosePanes();
      harness.close();
      updateUi(ctx, undefined);
      ctx.ui.notify("Graph stopped and node panes closed. Run /graph-start to resume.", "info");
    },
  });

  pi.on("session_shutdown", async () => {
    if (activeHarness) {
      activeHarness.close();
      activeHarness = undefined;
    }
  });
}
