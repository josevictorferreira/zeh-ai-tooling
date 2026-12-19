import type { ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";

// Thin tmux adapter. `exec` is pi.exec injected by the caller so this module can
// be driven from a scratch script against a private tmux server (`tmux -L`).
// Every call is bounded by a 5 s timeout; failures surface as thrown Errors
// carrying tmux's stderr so tool results can show them.

export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

export const WINDOW_NAME = "subagents";
const TIMEOUT = 5000;

// A launcher running in tmux gets its panes in a window of its own session.
// Outside tmux a session is created for the root, tagged with this user option
// and found by it, so its name is free to follow the pi session name.
const ROOT_OPTION = "@pi_root";

/** POSIX single-quote quoting; valid in sh, bash, zsh and fish. */
export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function tmux(exec: Exec, args: string[]): Promise<string> {
  const result = await exec("tmux", args, { timeout: TIMEOUT });
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || (result.killed ? "timed out" : "exit " + result.code);
    throw new Error("tmux " + args[0] + " failed: " + detail);
  }
  return result.stdout.trim();
}

export async function hasSession(exec: Exec, name: string): Promise<boolean> {
  const result = await exec("tmux", ["has-session", "-t", "=" + name], { timeout: TIMEOUT });
  return result.code === 0;
}

export interface SpawnOptions {
  /** Root session id; selects (or tags) the tmux session when `session` is unset. */
  root: string;
  /** The launcher's own tmux session; panes go to a window of it. Unset outside tmux. */
  session?: string;
  /** Name for the session created when the launcher is outside tmux and this root has none yet. */
  name: string;
  /** Task title; the pane is titled with paneName(title). */
  title: string;
  /** tmux window name inside the root's session; defaults to WINDOW_NAME ("subagents"). */
  window?: string;
  cwd: string;
  env: Record<string, string>;
  /** Shell command line, already quoted (see shellQuote). */
  command: string;
}

/** The tmux session holding this root's panes, found by its tag. */
export async function findSession(exec: Exec, root: string): Promise<string | undefined> {
  const result = await exec("tmux", ["list-sessions", "-F", "#{" + ROOT_OPTION + "}\t#{session_name}"], { timeout: TIMEOUT });
  if (result.code !== 0) return undefined;
  for (const line of result.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0 && line.slice(0, tab) === root) return line.slice(tab + 1);
  }
  return undefined;
}

/** Session name of a pane (the launcher's own, via $TMUX_PANE); undefined outside tmux. */
export async function paneSession(exec: Exec, paneId: string | undefined): Promise<string | undefined> {
  if (!paneId) return undefined;
  const result = await exec("tmux", ["display-message", "-p", "-t", paneId, "#{session_name}"], { timeout: TIMEOUT });
  return result.code === 0 ? result.stdout.trim() || undefined : undefined;
}

/** tmux rejects "." and ":" in session names. */
export function cleanName(name: string): string {
  return name.replace(/[.:]/g, "_").trim();
}

/** Pane title for a task: its first three words in snake_case. */
export function paneName(title: string): string {
  const words = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]+/g);
  return words?.slice(0, 3).join("_") ?? "subagent";
}

/**
 * Run `command` in a new pane: in a window of the launcher's session, or, when
 * the launcher is outside tmux, in the root's own session, created and tagged
 * when needed (the first subagent is then the first pane, no idle shell is
 * left). A name already taken by another session gets the root id appended.
 */
export async function spawnPane(exec: Exec, options: SpawnOptions): Promise<{ paneId: string; session: string }> {
  const window = options.window ? cleanName(options.window) : WINDOW_NAME;
  const envArgs = Object.entries(options.env).flatMap(([k, v]) => ["-e", k + "=" + v]);
  const common = ["-c", options.cwd, ...envArgs, "-P", "-F", "#{pane_id}"];
  let session = options.session ?? (await findSession(exec, options.root));
  let paneId: string;
  if (!session) {
    session = cleanName(options.name);
    if (await hasSession(exec, session)) session += "-" + options.root.slice(0, 8);
    paneId = await tmux(exec, ["new-session", "-d", "-s", session, "-n", window, ...common, options.command]);
    await tmux(exec, ["set-option", "-t", paneId, ROOT_OPTION, options.root]);
  } else {
    try {
      paneId = await tmux(exec, ["split-window", "-t", "=" + session + ":" + window, ...common, options.command]);
    } catch {
      // no such window (yet, or it was closed or renamed): start one, leaving the user's current window selected
      paneId = await tmux(exec, ["new-window", "-d", "-t", "=" + session + ":", "-n", window, ...common, options.command]);
    }
  }
  await exec("tmux", ["select-layout", "-t", paneId, "tiled"], { timeout: TIMEOUT });
  // pi sets the terminal title itself; keep ours, and show it on the pane border
  await exec("tmux", ["set-option", "-p", "-t", paneId, "allow-set-title", "off"], { timeout: TIMEOUT });
  await exec("tmux", ["select-pane", "-t", paneId, "-T", paneName(options.title)], { timeout: TIMEOUT });
  await exec("tmux", ["set-option", "-w", "-t", paneId, "pane-border-status", "top"], { timeout: TIMEOUT });
  return { paneId, session };
}

/** Rename the root's session, keeping it unique; returns the name it ends up with. */
export async function renameSession(exec: Exec, root: string, name: string): Promise<string | undefined> {
  const current = await findSession(exec, root);
  if (!current) return undefined;
  let next = cleanName(name);
  if (next === current) return current;
  if (await hasSession(exec, next)) next += "-" + root.slice(0, 8);
  const result = await exec("tmux", ["rename-session", "-t", "=" + current, next], { timeout: TIMEOUT });
  return result.code === 0 ? next : current;
}

/** Ids of every pane alive on the server (pane ids are unique server-wide). */
/**
 * Every live pane id, an empty set when no tmux server runs, or undefined when
 * tmux could not answer (timeout under load, transient error). Callers that
 * act on a missing pane must treat undefined as "unknown", not "gone".
 */
export async function listPanes(exec: Exec): Promise<Set<string> | undefined> {
  const result = await exec("tmux", ["list-panes", "-a", "-F", "#{pane_id}"], { timeout: TIMEOUT });
  if (result.code !== 0) {
    return /no server running|error connecting/i.test(result.stderr) ? new Set() : undefined;
  }
  return new Set(result.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
}

export async function livePanes(exec: Exec): Promise<Set<string>> {
  return (await listPanes(exec)) ?? new Set();
}

export async function killPane(exec: Exec, paneId: string): Promise<void> {
  const result = await exec("tmux", ["kill-pane", "-t", paneId], { timeout: TIMEOUT });
  // "can't find pane" / "no server running" mean it is already gone, which is what we want
  if (result.code !== 0 && !/can't find|no such|no server running/i.test(result.stderr)) {
    throw new Error("tmux kill-pane failed: " + (result.stderr.trim() || "exit " + result.code));
  }
}

/** Kill the root's session if no pane is left in it. */
export async function killSessionIfEmpty(exec: Exec, root: string): Promise<void> {
  const session = await findSession(exec, root);
  if (!session) return;
  const result = await exec("tmux", ["list-panes", "-s", "-t", "=" + session, "-F", "#{pane_id}"], { timeout: TIMEOUT });
  if (result.code === 0 && result.stdout.trim()) return;
  await exec("tmux", ["kill-session", "-t", "=" + session], { timeout: TIMEOUT });
}

/**
 * The tmux server's global environment, which new panes start from; undefined
 * when no server is running (a new server copies the caller's environment).
 * `-NAME` lines mark variables removed from it.
 */
export async function serverEnvironment(exec: Exec): Promise<Map<string, string | null> | undefined> {
  const result = await exec("tmux", ["show-environment", "-g"], { timeout: TIMEOUT });
  if (result.code !== 0) return undefined;
  const env = new Map<string, string | null>();
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("-")) env.set(line.slice(1).trim(), null);
    else {
      const eq = line.indexOf("=");
      if (eq > 0) env.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }
  return env;
}
