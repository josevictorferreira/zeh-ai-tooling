import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { Type } from "typebox";
import { closeTask, defaultStateCwd, launchTask, rootOf, sendToTask, tmuxName } from "./api";
import { registerChild } from "./child";
import { POOL_FULL } from "./pool.ts";
import {
  isTerminal,
  listRoots,
  listTree,
  readResult,
  readTask,
  resolveTaskId,
  shortId,
  updateTask,
  type TaskRecord,
} from "./state";
import { findSession, killSessionIfEmpty, listPanes, paneSession, renameSession, shellQuote, type Exec } from "./tmux";
import { BUILTIN_TYPES, describeType } from "./types";

// Subagents: delegate work to separate interactive `pi` processes in tmux
// panes. Every Pi process gets the launcher role (tools + /subagents); a
// process started by subagent_launch additionally gets the child role, which
// reports its turns back through the shared task files. See README.md.

const POLL_MS = 1500;
/** Poll interval while every open task is idle (waiting for its launcher). */
const IDLE_POLL_MS = 10_000;
const HANDBACK_CAP = 16 * 1024;
const CHECK_CAP = 64 * 1024;
const WAIT_DEFAULT_S = 600;
const WAIT_MAX_S = 3600;

function text(message: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text: message }], details };
}

function fail(message: string) {
  return text("subagents: " + message, { error: message });
}

/** Last `limit` tool calls recorded in a child's session file, as "name(args)". */
async function toolCallTail(sessionFile: string | undefined, limit: number): Promise<string[]> {
  if (!sessionFile) return [];
  let raw: string;
  try {
    raw = await readFile(sessionFile, "utf8");
  } catch {
    return [];
  }
  const calls: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
    for (const block of entry.message.content) {
      if (block?.type !== "toolCall") continue;
      const args = JSON.stringify(block.arguments ?? {});
      calls.push(block.name + "(" + (args.length > 80 ? args.slice(0, 77) + "..." : args) + ")");
    }
  }
  return calls.slice(-limit);
}

function describe(t: TaskRecord): string {
  return shortId(t.id) + " " + t.type + " \"" + t.title + "\" " + t.status + " turns=" + t.turns +
    (t.model ? " " + t.model : "") + (t.fellBack ? " (fell back)" : "") + (t.retried ? " (retried)" : "");
}

export default function (pi: ExtensionAPI) {
  const childTaskId = process.env.PI_SUBAGENT_TASK;
  const envRoot = process.env.PI_SUBAGENT_ROOT;
  const exec: Exec = (command, args, options) => pi.exec(command, args, options);
  if (childTaskId && envRoot) registerChild(pi, childTaskId, envRoot, exec);
  const mine = (ctx: ExtensionContext, tree: TaskRecord[]) =>
    tree.filter((t) => t.parentSessionId === ctx.sessionManager.getSessionId());
  const mineUnmanaged = (ctx: ExtensionContext, tree: TaskRecord[]) =>
    mine(ctx, tree).filter((t) => !t.managed);

  // ---- poller: watches this process's tasks and hands finished turns back ----
  const handed = new Map<string, number>(); // taskId -> last turn handed back
  const waited = new Map<string, number>(); // taskId -> active subagent_wait calls covering it
  const sent = new Set<string>(); // taskIds sent a message whose reply has not been handed back yet
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticking = false;
  let pollCtx: ExtensionContext | undefined;
  // Stay on the fast interval this long after a launch or send, until the child has picked the work up.
  let fastUntil = 0;

  interface Ready {
    task: TaskRecord;
    note: string;
    /** false when the task exited after its last result was already delivered. */
    fresh: boolean;
  }

  /** A task's turn or exit that has not been handed back yet; marks it handed. */
  /** `panes` undefined: tmux did not answer, so a missing pane proves nothing this time. */
  async function takeReady(cwd: string, root: string, t: TaskRecord, panes: Set<string> | undefined): Promise<Ready | undefined> {
    const last = handed.get(t.id) ?? 0;
    if (t.status === "idle" && t.turns > last) {
      handed.set(t.id, t.turns);
      sent.delete(t.id);
      return { task: t, note: "finished turn " + t.turns, fresh: true };
    }
    if (t.paneId && panes && !panes.has(t.paneId)) {
      const everHanded = handed.has(t.id);
      const updated = (await updateTask(cwd, root, t.id, { status: "exited" })) ?? { ...t, status: "exited" as const };
      handed.set(t.id, updated.turns);
      if (updated.turns > last) return { task: updated, note: "finished turn " + updated.turns + " and exited", fresh: true };
      if (!everHanded) return { task: updated, note: "exited before finishing a turn", fresh: true };
      return { task: updated, note: "exited without a new result", fresh: false };
    }
    return undefined;
  }

  async function formatReady(cwd: string, r: Ready): Promise<string> {
    const t = r.task;
    const header = "subagent " + t.type + " \"" + t.title + "\" (" + shortId(t.id) + ") " + r.note +
      (t.lastStopReason === "error" ? " [stopReason: error]" : "") + (t.fellBack ? " [fell back to " + t.model + "]" : "") +
      (t.retried ? " [retried]" : "");
    const result = r.fresh
      ? (await readResult(cwd, t.rootSessionId, t.id, HANDBACK_CAP)) ?? "(no result written)"
      : "(its last result was already delivered; subagent_check " + shortId(t.id) + " shows it again)";
    const footer = isTerminal(t.status)
      ? "The subagent has exited; call subagent_close to clear it from the tree."
      : "The subagent is still open: reply with subagent_send to continue it, or subagent_close when done.";
    return header + "\n\n" + result + "\n\n" + footer;
  }

  async function handBack(cwd: string, r: Ready): Promise<void> {
    const t = r.task;
    await pi.sendMessage(
      {
        customType: "subagent-result",
        display: true,
        content: await formatReady(cwd, r),
        details: { taskId: t.id, type: t.type, title: t.title, status: t.status, turns: t.turns, model: t.model },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
  }

  async function openTasks(ctx: ExtensionContext): Promise<TaskRecord[]> {
    return mineUnmanaged(ctx, await listTree(defaultStateCwd(ctx), rootOf(ctx))).filter((t) => !isTerminal(t.status));
  }

  async function tick(): Promise<void> {
    timer = undefined;
    const ctx = pollCtx;
    if (!ctx || ticking) return;
    ticking = true;
    let next: number | undefined = POLL_MS;
    try {
      const stateCwd = defaultStateCwd(ctx);
      const root = rootOf(ctx);
      const tasks = await openTasks(ctx);
      if (tasks.length === 0) {
        next = undefined;
        return;
      }
      const panes = await listPanes(exec);
      for (const t of tasks) {
        if (waited.has(t.id)) continue; // subagent_wait returns it instead
        const ready = await takeReady(stateCwd, root, t, panes);
        if (ready) await handBack(stateCwd, ready);
      }
      // Idle tasks only change when their launcher sends them something, and
      // subagent_send restarts the fast poll; a closed pane is still noticed.
      if (Date.now() > fastUntil && tasks.every((t) => t.status === "idle" && (handed.get(t.id) ?? 0) >= t.turns)) {
        next = IDLE_POLL_MS;
      }
    } catch {
      // a failed tick is retried on the next one
    } finally {
      ticking = false;
      if (next !== undefined && !timer) timer = setTimeout(tick, next);
    }
  }

  function startPoller(ctx: ExtensionContext): void {
    pollCtx = ctx;
    fastUntil = Date.now() + 3 * IDLE_POLL_MS;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, POLL_MS);
  }

  function stopPoller(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    pollCtx = undefined;
  }

  // ---- tools ----
  pi.registerTool({
    name: "subagent_launch",
    label: "Launch subagent",
    description:
      "Start a subagent: a separate interactive pi process in a tmux pane, in this working directory, with a " +
      "type-specific prompt, model and tools. Returns immediately, unless every model is at its machine-wide subagent cap: " +
      "then it waits for a slot (up to " + WAIT_DEFAULT_S / 60 + " min). Each time the subagent finishes a turn, " +
      "its final message is delivered to you as a `subagent-result` message, so do not poll for it. Types: " +
      Object.values(BUILTIN_TYPES).map(describeType).join("; ") + ". A subagent has only its type's tools: " +
      "do not ask an explorer, researcher or oracle to run commands.",
    promptSnippet: "Delegate a bounded task to an explorer, researcher, worker or oracle subagent",
    promptGuidelines: [
      "Use subagent_launch for independent, well-bounded work (recon, research, an implementation slice, a second opinion). Give it everything it needs in the prompt; it does not see your conversation.",
      "Subagent results arrive on their own as subagent-result messages. While a subagent works, continue with independent work, or end your turn: a finished subagent turn starts a new turn for you. If you need the result before you can continue, call subagent_wait. Never sleep in bash or loop on subagent_check to wait.",
      "Close subagents you no longer need with subagent_close; they stay open (and on screen) until you do.",
    ],
    parameters: Type.Object({
      type: Type.String({ minLength: 1, description: "Subagent type: explorer, researcher, worker, oracle, or a user-defined type." }),
      title: Type.String({ minLength: 1, maxLength: 80, description: "Short title shown in the tmux pane and in listings." }),
      prompt: Type.String({ minLength: 1, description: "The complete task for the subagent, self-contained." }),
      model: Type.Optional(Type.String({ minLength: 1, description: "\"provider/id\" for this launch only, replacing the type's model. Only when the user asks for a specific model." })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      let launched;
      try {
        launched = await launchTask(
          { exec, ctx },
          {
            type: params.type, title: params.title, prompt: params.prompt, model: params.model,
            waitForSlotMs: WAIT_DEFAULT_S * 1000, signal,
          },
        );
      } catch (err) {
        const full = (err as { code?: string }).code === POOL_FULL;
        return fail((err as Error).message + (full ? "; close subagents you no longer need (subagent_close) or retry later" : ""));
      }
      startPoller(ctx);
      const { record, paneId, tmuxSession, type } = launched;
      return text(
        "launched " + type.name + " \"" + params.title + "\" as " + shortId(record.id) + " in tmux session " + tmuxSession + " pane " + paneId +
          (record.model ? " with " + record.model : "") + ", tools: " + (type.tools ? type.tools.join(", ") : "all") +
          ". Its result will arrive as a subagent-result message.",
        { taskId: record.id, paneId, tmuxSession, model: record.model, tools: type.tools },
      );
    },
  });

  pi.registerTool({
    name: "subagent_check",
    label: "Check subagents",
    description:
      "Status of the subagents you launched: one line each, or the full detail of one task (status, model, " +
      "turns, last result, recent tool calls) when taskId is given. Results also arrive on their own; use " +
      "this to re-read a result or inspect a subagent that seems stuck.",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Task id or unique prefix (at least 4 characters). Omit for the overview." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const stateCwd = defaultStateCwd(ctx);
      const root = rootOf(ctx);
      const own = mineUnmanaged(ctx, await listTree(stateCwd, root));
      if (!params.taskId) {
        if (own.length === 0) return text("no subagents launched from this session", { tasks: [] });
        return text(own.map(describe).join("\n"), { tasks: own.map((t) => ({ id: t.id, status: t.status, turns: t.turns })) });
      }
      let t: TaskRecord;
      try {
        t = resolveTaskId(own, params.taskId);
      } catch (err) {
        return fail((err as Error).message);
      }
      const result = await readResult(stateCwd, root, t.id, CHECK_CAP);
      const tail = await toolCallTail(t.sessionFile, 10);
      const lines = [
        describe(t),
        "pane " + (t.paneId ?? "?") + " in tmux session " + ((await paneSession(exec, t.paneId)) ?? "(gone)") + (t.lastStopReason ? ", last stop reason " + t.lastStopReason : ""),
        "",
        "## Last result", result ?? "(none yet)",
      ];
      if (tail.length) lines.push("", "## Recent tool calls", ...tail);
      return text(lines.join("\n"), { taskId: t.id, status: t.status, turns: t.turns, model: t.model, paneId: t.paneId });
    },
  });

  pi.registerTool({
    name: "subagent_wait",
    label: "Wait for subagents",
    description:
      "Block until one of your open subagents finishes a turn or exits, then return its result (instead of it " +
      "arriving as a subagent-result message). Use only when you cannot continue without the result; otherwise " +
      "keep working or end your turn. Returns every result that is ready at that moment.",
    parameters: Type.Object({
      taskIds: Type.Optional(Type.Array(Type.String(), { description: "Task ids or unique prefixes to wait for. Omit to wait for any open subagent." })),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: WAIT_MAX_S, description: "Give up after this long (default " + WAIT_DEFAULT_S + ")." })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const stateCwd = defaultStateCwd(ctx);
      const root = rootOf(ctx);
      const open = await openTasks(ctx);
      let targets: TaskRecord[];
      try {
        targets = params.taskIds?.length ? params.taskIds.map((ref) => resolveTaskId(open, ref)) : open;
      } catch (err) {
        return fail((err as Error).message + " (only open subagents can be waited for)");
      }
      if (targets.length === 0) {
        return text("no open subagents to wait for; a subagent that already finished or exited was reported as a subagent-result message", { ready: [] });
      }
      // Idle, already handed back and not messaged since: nothing will come. The
      // hand-back may still be queued behind this call, so return those results now
      // when nothing else is pending, and otherwise leave them out of the wait.
      const settled = targets.filter((t) => t.status === "idle" && t.turns > 0 && t.turns <= (handed.get(t.id) ?? 0) && !sent.has(t.id));
      if (settled.length === targets.length) {
        const parts = await Promise.all(settled.map((t) => formatReady(stateCwd, { task: t, note: "is idle after turn " + t.turns + " (already reported as a subagent-result message)", fresh: true })));
        return text(parts.join("\n\n---\n\n"), { ready: settled.map((t) => t.id) });
      }
      const ids = [...new Set(targets.filter((t) => !settled.includes(t)).map((t) => t.id))];
      for (const id of ids) waited.set(id, (waited.get(id) ?? 0) + 1);
      const deadline = Date.now() + (params.timeoutSeconds ?? WAIT_DEFAULT_S) * 1000;
      try {
        while (!signal?.aborted && Date.now() < deadline) {
          const panes = await listPanes(exec);
          const ready: Ready[] = [];
          let stillOpen = 0;
          for (const id of ids) {
            const t = await readTask(stateCwd, root, id);
            if (!t || isTerminal(t.status)) continue;
            stillOpen++;
            const r = await takeReady(stateCwd, root, t, panes);
            if (r) ready.push(r);
          }
          if (ready.length === 0 && stillOpen === 0) return text("every subagent waited for was closed", { ready: [] });
          if (ready.length > 0) {
            const parts = await Promise.all(ready.map((r) => formatReady(stateCwd, r)));
            return text(parts.join("\n\n---\n\n"), { ready: ready.map((r) => r.task.id) });
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
        const now = (await Promise.all(ids.map((id) => readTask(stateCwd, root, id)))).filter((t): t is TaskRecord => !!t);
        return text((signal?.aborted ? "wait cancelled" : "timed out") + "; still running:\n" + now.map(describe).join("\n"),
          { ready: [], timedOut: !signal?.aborted });
      } finally {
        for (const id of ids) {
          const n = (waited.get(id) ?? 1) - 1;
          if (n > 0) waited.set(id, n);
          else waited.delete(id);
        }
        startPoller(ctx);
      }
    },
  });

  pi.registerTool({
    name: "subagent_send",
    label: "Message subagent",
    description:
      "Send a follow-up message to one of your open subagents (a question, a correction, more work). Its next " +
      "result arrives as a subagent-result message like the first one.",
    parameters: Type.Object({
      taskId: Type.String({ description: "Task id or unique prefix." }),
      message: Type.String({ minLength: 1, description: "The message, as a user would type it to that subagent." }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const stateCwd = defaultStateCwd(ctx);
      const root = rootOf(ctx);
      let t: TaskRecord;
      try {
        t = resolveTaskId(mineUnmanaged(ctx, await listTree(stateCwd, root)), params.taskId);
        await sendToTask({ exec, ctx }, t.id, params.message, { stateCwd });
      } catch (err) {
        return fail((err as Error).message);
      }
      sent.add(t.id);
      startPoller(ctx);
      return text("queued for " + shortId(t.id) + "; its reply will arrive as a subagent-result message", { taskId: t.id });
    },
  });

  pi.registerTool({
    name: "subagent_close",
    label: "Close subagent",
    description: "Close one of your subagents (and any subagents it launched): ends its pi process and tmux pane.",
    parameters: Type.Object({
      taskId: Type.String({ description: "Task id or unique prefix." }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const stateCwd = defaultStateCwd(ctx);
      const root = rootOf(ctx);
      const tree = await listTree(stateCwd, root);
      let t: TaskRecord;
      try {
        t = resolveTaskId(mineUnmanaged(ctx, tree), params.taskId);
      } catch (err) {
        return fail((err as Error).message);
      }
      if (t.status === "closed") return text(shortId(t.id) + " was already closed", { taskId: t.id });
      try {
        const closedIds = await closeTask({ exec, ctx }, t, { stateCwd, tree });
        for (const id of closedIds) handed.set(id, Number.MAX_SAFE_INTEGER);
        const closed = closedIds.map(shortId);
        return text("closed " + closed.join(", "), { taskId: t.id, closed });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  });

  // ---- /subagents [--all] ----
  pi.registerCommand("subagents", {
    description: "List this session's subagent tree (--all: every root recorded for this directory)",
    handler: async (args, ctx: ExtensionCommandContext) => {
      const stateCwd = defaultStateCwd(ctx);
      const roots = /(^|\s)--all(\s|$)/.test(args) ? await listRoots(stateCwd) : [rootOf(ctx)];
      const lines: string[] = [];
      for (const root of roots) {
        const tree = await listTree(stateCwd, root);
        if (roots.length > 1) lines.push("root " + shortId(root) + " (" + tree.length + " tasks)");
        const render = (parent: string, depth: number) => {
          for (const t of tree.filter((x) => x.parentSessionId === parent)) {
            lines.push("  ".repeat(depth + (roots.length > 1 ? 1 : 0)) + describe(t));
            render(t.id, depth + 1);
          }
        };
        render(root, 0);
        if (tree.length === 0 && roots.length === 1) lines.push("no subagents in this session");
      }
      if (roots.length === 0) lines.push("no subagent history for " + stateCwd);
      const name = (await paneSession(exec, process.env.TMUX_PANE)) ?? (await findSession(exec, rootOf(ctx)));
      if (name) lines.push("", "panes live in tmux session " + name + " (tmux attach -t " + shellQuote("=" + name) + ")");
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // ---- shutdown: nobody is left to collect orphaned subagents ----
  // (managed tasks are their owner's to close: graph leaves running nodes working for the next /graph-start)
  pi.on("session_shutdown", async (_event, ctx) => {
    stopPoller();
    const stateCwd = defaultStateCwd(ctx);
    const root = rootOf(ctx);
    const tree = await listTree(stateCwd, root);
    for (const t of mineUnmanaged(ctx, tree)) {
      if (t.status === "closed") continue;
      try {
        const closedIds = await closeTask({ exec, ctx }, t, { stateCwd, tree });
        for (const id of closedIds) handed.set(id, Number.MAX_SAFE_INTEGER);
      } catch {
        // best effort; the pane may already be gone
      }
    }
    if (!envRoot) await killSessionIfEmpty(exec, root).catch(() => undefined);
  });

  // ---- /name: keep the root's tmux session named after this pi session ----
  pi.on("session_info_changed", async (event, ctx) => {
    if (envRoot) return; // a subagent's name does not name the shared session
    await renameSession(exec, rootOf(ctx), await tmuxName(exec, ctx, event.name)).catch(() => undefined);
  });
}
