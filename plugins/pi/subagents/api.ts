import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { access } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendInbox,
  descendantsOf,
  isTerminal,
  listTree,
  newTaskId,
  readResult,
  readTask,
  removeTask,
  shortId,
  updateTask,
  writePrompt,
  writeSystemPrompt,
  writeTask,
  type TaskRecord,
} from "./state";
import { killPane, listPanes, livePanes, paneSession, serverEnvironment, shellQuote, spawnPane, type Exec } from "./tmux";
import { buildSystemPrompt, resolveSkills, resolveType, type SubagentType } from "./types";
import { chooseModel, countOpenByModel, POOL_FULL, readPool } from "./pool.ts";

// Programmatic API shared by the subagents tools and sibling extensions (e.g.
// graph). Mutable coordination state (launch serialisation chain and per-type
// round-robin counters) lives on globalThis because Pi may load each extension
// through its own jiti module graph.

const CLOSE_WAIT_MS = 10_000;
const DEFAULT_RESULT_CAP = 16 * 1024;
// Set per pane by the launcher or by tmux itself; never forwarded from the launcher.
const NOT_FORWARDED = /^(PI_SUBAGENT_.*|TMUX|TMUX_PANE|TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|SHLVL|PWD|OLDPWD|_)$/;

const SPAWN_KEY = Symbol.for("my-pi-agent-plugins.subagents.spawning");
const LAUNCH_COUNT_KEY = Symbol.for("my-pi-agent-plugins.subagents.launchCount");
const POOL_PICK_KEY = Symbol.for("my-pi-agent-plugins.subagents.poolPick");
const POOL_POLL_MS = 5000;

type GlobalStore = Record<symbol, unknown>;

function sharedLaunchCount(): Map<string, number> {
  const g = globalThis as unknown as GlobalStore;
  if (!g[LAUNCH_COUNT_KEY]) g[LAUNCH_COUNT_KEY] = new Map<string, number>();
  return g[LAUNCH_COUNT_KEY] as Map<string, number>;
}

/** Serialize tmux spawns across extensions so parallel launches share one new session or window. */
function enqueueSpawn<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as unknown as GlobalStore;
  const prev = (g[SPAWN_KEY] as Promise<unknown> | undefined) ?? Promise.resolve();
  const next = prev.then(fn);
  g[SPAWN_KEY] = next.catch(() => undefined);
  return next;
}

/** Serialize model choice + record write across extensions in this process, so caps hold for parallel launches. */
function enqueuePoolPick<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as unknown as GlobalStore;
  const prev = (g[POOL_PICK_KEY] as Promise<unknown> | undefined) ?? Promise.resolve();
  const next = prev.then(fn);
  g[POOL_PICK_KEY] = next.catch(() => undefined);
  return next;
}

function assertKnownModel(ctx: ExtensionContext, model: string | undefined): void {
  if (!model) return;
  const slash = model.indexOf("/");
  if (slash <= 0 || !ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1))) {
    throw new Error("unknown model \"" + model + "\"; expected \"provider/id\" of a configured model");
  }
}

export interface SubagentDeps {
  exec: Exec;
  ctx: ExtensionContext;
}

export interface LaunchOptions {
  type: string;
  title: string;
  prompt: string;
  model?: string;
  /** Working directory for the child process; defaults to ctx.cwd. */
  cwd?: string;
  /** Directory whose subagents state slug holds the task record; defaults to ctx.cwd. */
  stateCwd?: string;
  /** Extra environment variables for the child pane. */
  env?: Record<string, string>;
  /** tmux window name inside the root's session; defaults to "subagents". */
  window?: string;
  /** Owned by another extension (skipped by subagents poller, model-facing tools and shutdown). */
  managed?: boolean;
  /**
   * Registry root for the task record; defaults to the launcher's root session.
   * An owner that outlives one Pi session (graph) passes a stable root so a
   * restarted launcher finds its still-running tasks again.
   */
  root?: string;
  /** Extra extension entry paths to pass with `-e` when running outside Pi's discovery dirs. */
  extensions?: string[];
  /**
   * How long to wait for a free model slot when every model in `subagents.models`
   * is at its cap; 0 (default) throws an error with `code: POOL_FULL` at once.
   */
  waitForSlotMs?: number;
  signal?: AbortSignal;
}

export interface LaunchResult {
  record: TaskRecord;
  paneId: string;
  tmuxSession: string;
  type: SubagentType;
}

export interface TaskStatusSnapshot {
  record: TaskRecord;
  paneAlive: boolean;
  result: string | undefined;
}

export function rootOf(ctx: ExtensionContext): string {
  return process.env.PI_SUBAGENT_ROOT ?? ctx.sessionManager.getSessionId();
}

export function defaultStateCwd(ctx: ExtensionContext): string {
  return process.env.PI_SUBAGENT_STATE_CWD ?? ctx.cwd;
}

/** The tmux session holding a root's panes: the launcher's own, or outside tmux one named after the pi session name (or cwd). */
export async function tmuxName(
  exec: Exec,
  ctx: ExtensionContext,
  label = ctx.sessionManager.getSessionName(),
): Promise<string> {
  const own = await paneSession(exec, process.env.TMUX_PANE);
  return own ?? "pi-" + (label?.trim() || basename(ctx.cwd)).slice(0, 40);
}

/**
 * Extra `-e` for the child when Pi would not discover this extension there on
 * its own: discovery covers <agentDir>/extensions, installed packages under
 * <agentDir>, and <cwd>/.pi/extensions; a repo checkout loaded with `-e` is
 * not covered. Pi dedupes extension paths by string, so passing `-e` for a
 * discoverable copy would load (and register) everything twice. When a copy is
 * also installed, the launcher itself can only have started with `-ne` (both
 * copies would conflict), so the child mirrors that.
 */
async function childExtensionArgs(cwd: string, extraExtensions?: string[]): Promise<string[]> {
  const own = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
  const discovered = [resolve(getAgentDir(), "extensions"), join(resolve(cwd), ".pi", "extensions")];
  const isDiscovered = (p: string) =>
    discovered.some((dir) => p.startsWith(dir + "/")) || p.startsWith(resolve(getAgentDir()) + "/");
  const extra = (extraExtensions ?? []).filter((p) => !isDiscovered(p));
  if (isDiscovered(own)) {
    return extra.flatMap((p) => ["-e", p]);
  }
  const args = ["-e", own, ...extra.flatMap((p) => ["-e", p])];
  for (const dir of discovered) {
    try {
      await access(join(dir, "subagents", "index.ts"));
      return ["-ne", ...args];
    } catch {
      // no installed copy here
    }
  }
  return args;
}

export async function findOnPath(binary: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      await access(candidate);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/**
 * Launcher variables the pane would not get: tmux starts panes from its
 * server's environment, which may predate the shell that set API keys. With no
 * server running, tmux starts one from this process's environment, so nothing
 * needs forwarding.
 */
async function forwardedEnv(exec: Exec): Promise<Record<string, string>> {
  const server = await serverEnvironment(exec);
  if (!server) return {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || NOT_FORWARDED.test(key) || server.get(key) === value) continue;
    env[key] = value;
  }
  return env;
}

export async function launchTask(deps: SubagentDeps, opts: LaunchOptions): Promise<LaunchResult> {
  const { exec, ctx } = deps;
  const childCwd = opts.cwd ?? ctx.cwd;
  const stateCwd = opts.stateCwd ?? defaultStateCwd(ctx);

  const type = await resolveType(opts.type);
  const skills = await resolveSkills(type.skills, childCwd);
  const [piBin, tmuxBin] = await Promise.all([findOnPath("pi"), findOnPath("tmux")]);
  if (!piBin) throw new Error("`pi` not found on PATH");
  if (!tmuxBin) throw new Error("`tmux` not found on PATH");

  const root = opts.root ?? rootOf(ctx);
  const id = newTaskId();
  const now = new Date().toISOString();
  let preferred = opts.model;
  if (!preferred && type.models) {
    const counts = sharedLaunchCount();
    const n = counts.get(type.name) ?? 0;
    counts.set(type.name, n + 1);
    preferred = type.models[n % type.models.length];
  }
  preferred ??= ctx.model ? ctx.model.provider + "/" + ctx.model.id : undefined;
  const record: TaskRecord = {
    id,
    parentSessionId: ctx.sessionManager.getSessionId(),
    rootSessionId: root,
    type: type.name,
    title: opts.title,
    prompt: opts.prompt,
    model: preferred,
    fallbackModel: type.fallbackModel,
    status: "starting",
    turns: 0,
    ...(opts.managed ? { managed: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const pool = await readPool();
  const deadline = Date.now() + (opts.waitForSlotMs ?? 0);
  let files: { systemFile: string; promptFile: string } | undefined;
  for (;;) {
    // choosing and writing the record under one lock: parallel launches count each other
    files = await enqueuePoolPick(async () => {
      const model = pool.length > 0
        ? chooseModel(preferred, pool, await countOpenByModel(await livePanes(exec)))
        : preferred;
      if (pool.length > 0 && !model) return undefined;
      assertKnownModel(ctx, model);
      record.model = model;
      record.createdAt = record.updatedAt = new Date().toISOString();
      try {
        const systemFile = await writeSystemPrompt(stateCwd, root, id, buildSystemPrompt(type));
        const promptFile = await writePrompt(stateCwd, root, id, opts.prompt);
        await writeTask(stateCwd, record);
        return { systemFile, promptFile };
      } catch (err) {
        throw new Error("cannot write task files: " + (err as Error).message);
      }
    });
    if (files) break;
    if (Date.now() >= deadline || opts.signal?.aborted) {
      throw Object.assign(
        new Error("every subagent model is at its cap (" + pool.map((e) => e.model + " " + e.max).join(", ") + ")"),
        { code: POOL_FULL },
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(POOL_POLL_MS, deadline - Date.now())));
  }
  const { systemFile, promptFile } = files;
  const model = record.model;

  const argv = [
    piBin, "--session-id", id, "-n", type.name + ": " + opts.title,
    // the pane cannot answer pi's project-trust prompt; reuse the launcher's decision
    ctx.isProjectTrusted() ? "--approve" : "--no-approve",
    ...(await childExtensionArgs(childCwd, opts.extensions)),
    ...(model ? ["--model", model] : []),
    ...(type.tools ? ["--tools", type.tools.join(",")] : []),
    ...(skills ? ["--no-skills", ...skills.flatMap((p) => ["--skill", p])] : []),
    "--append-system-prompt", systemFile,
  ];
  let paneId: string;
  let tmuxSession: string;
  try {
    ({ paneId, session: tmuxSession } = await enqueueSpawn(async () => spawnPane(exec, {
      // the tmux session follows the launcher, whatever root the record uses
      root: rootOf(ctx),
      session: await paneSession(exec, process.env.TMUX_PANE),
      name: await tmuxName(exec, ctx),
      title: opts.title,
      window: opts.window,
      cwd: childCwd,
      env: {
        ...(await forwardedEnv(exec)),
        ...(opts.env ?? {}),
        PI_SUBAGENT_TASK: id,
        PI_SUBAGENT_ROOT: root,
        PI_SUBAGENT_PARENT: record.parentSessionId,
        PI_SUBAGENT_STATE_CWD: stateCwd,
      },
      // the prompt is read from its file so its size does not count against tmux's command limit
      command: argv.map(shellQuote).join(" ") + " -- \"$(cat " + shellQuote(promptFile) + ")\"",
    })));
  } catch (err) {
    await removeTask(stateCwd, root, id);
    throw err;
  }
  const updated = (await updateTask(stateCwd, root, id, { paneId })) ?? { ...record, paneId };
  return { record: updated, paneId, tmuxSession, type };
}

/** Close a task and every descendant it launched (deepest first). Returns closed task ids. */
export async function closeTask(
  deps: SubagentDeps,
  target: string | TaskRecord,
  opts?: { stateCwd?: string; tree?: TaskRecord[]; root?: string },
): Promise<string[]> {
  const { exec, ctx } = deps;
  const stateCwd = opts?.stateCwd ?? defaultStateCwd(ctx);
  const root = opts?.root ?? rootOf(ctx);
  const tree = opts?.tree ?? (await listTree(stateCwd, root));
  const record = typeof target === "string" ? tree.find((t) => t.id === target) : target;
  if (!record) return [];

  const closed: string[] = [];
  for (const d of descendantsOf(tree, record.id)) {
    if (d.status !== "closed") {
      closed.push(...(await closeTask(deps, d, { stateCwd, tree: [], root: d.rootSessionId })));
    }
  }
  if (record.paneId && record.status !== "closed") await killPaneAndWait(exec, record.paneId);
  await updateTask(stateCwd, record.rootSessionId, record.id, { status: "closed", closedAt: new Date().toISOString() });
  closed.push(record.id);
  return closed;
}

/**
 * Kill a pane and wait until tmux confirms it is gone. A kill that times out
 * under load is retried; throws when the pane may still be running, so the
 * caller never starts a replacement beside it.
 */
export async function killPaneAndWait(exec: Exec, paneId: string): Promise<void> {
  const deadline = Date.now() + CLOSE_WAIT_MS;
  let lastError: unknown;
  for (;;) {
    try {
      await killPane(exec, paneId);
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    const panes = await listPanes(exec);
    if (panes && !panes.has(paneId)) return;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    "pane " + paneId + " may still be running" + (lastError instanceof Error ? ": " + lastError.message : ""),
  );
}

export async function sendToTask(
  deps: SubagentDeps,
  taskId: string,
  message: string,
  opts?: { stateCwd?: string; root?: string; steer?: boolean },
): Promise<TaskRecord> {
  const { ctx } = deps;
  const stateCwd = opts?.stateCwd ?? defaultStateCwd(ctx);
  const root = opts?.root ?? rootOf(ctx);
  const record = await readTask(stateCwd, root, taskId);
  if (!record) throw new Error("no task \"" + shortId(taskId) + "\"");
  if (isTerminal(record.status)) {
    throw new Error("subagent " + shortId(record.id) + " is " + record.status + "; launch a new one instead");
  }
  await appendInbox(stateCwd, root, record.id, message, { steer: opts?.steer });
  return record;
}

export async function readTaskStatus(
  deps: SubagentDeps,
  taskId: string,
  opts?: { stateCwd?: string; root?: string; maxResultBytes?: number; panes?: Set<string> },
): Promise<TaskStatusSnapshot | undefined> {
  const { exec, ctx } = deps;
  const stateCwd = opts?.stateCwd ?? defaultStateCwd(ctx);
  const root = opts?.root ?? rootOf(ctx);
  const record = await readTask(stateCwd, root, taskId);
  if (!record) return undefined;
  const panes = opts?.panes ?? (await listPanes(exec));
  // tmux not answering says nothing about the pane: report it alive and let the next poll decide
  const paneAlive = record.paneId ? (panes ? panes.has(record.paneId) : true) : false;
  const result = await readResult(stateCwd, root, record.id, opts?.maxResultBytes ?? DEFAULT_RESULT_CAP);
  return { record, paneAlive, result };
}
