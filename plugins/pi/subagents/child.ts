import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { chooseModel, countOpenByModel, readPool } from "./pool.ts";
import { readInboxFrom, readTask, updateTask, writeResult } from "./state.ts";
import { livePanes, type Exec } from "./tmux.ts";

// Child role: active only inside a subagent process (PI_SUBAGENT_TASK set).
// Talks to the launcher exclusively through the task files: status and the
// final text of every settled turn go out, follow-up messages come in through
// the inbox. The child never knows whether its parent is still alive.

const INBOX_POLL_MS = 1500;
// Pi's own retry (3 attempts, 2-8 s backoff) has already given up when
// agent_settled reports an error, so the same-model retry waits longer.
const RETRY_DELAY_MS = 30_000;
// Same-model retries allowed in a row; a request that succeeds starts the count over.
const MAX_RETRIES = 5;

/** Provider errors at the end of the branch, back to the last assistant message that succeeded. */
export function trailingErrors(branch: readonly unknown[]): number {
  let count = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry: any = branch[i];
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason !== "error") break;
    count++;
  }
  return count;
}

function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n")
    .trim();
}

/** Latest assistant message on the current branch (same walk as notify/tts). */
function lastAssistantMessage(ctx: ExtensionContext): { text: string; stopReason: string; errorMessage?: string } | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry: any = branch[i];
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const text = messageText(entry.message);
    const stopReason = typeof entry.message.stopReason === "string" ? entry.message.stopReason : "stop";
    if (!text && stopReason !== "error") continue;
    return {
      text,
      stopReason,
      errorMessage: typeof entry.message.errorMessage === "string" ? entry.message.errorMessage : undefined,
    };
  }
  return undefined;
}

export function registerChild(pi: ExtensionAPI, taskId: string, rootSessionId: string, exec: Exec): void {
  let current: ExtensionContext | undefined;
  let inboxOffset = 0;
  let inboxTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;

  const stateCwd = (ctx: ExtensionContext) => process.env.PI_SUBAGENT_STATE_CWD ?? ctx.cwd;
  const patch = (ctx: ExtensionContext, fields: Parameters<typeof updateTask>[3]) =>
    updateTask(stateCwd(ctx), rootSessionId, taskId, fields);

  async function pollInbox(): Promise<void> {
    const ctx = current;
    if (!ctx || polling) return;
    polling = true;
    try {
      const { entries, offset } = await readInboxFrom(stateCwd(ctx), rootSessionId, taskId, inboxOffset);
      inboxOffset = offset;
      let busy = !ctx.isIdle();
      for (const entry of entries) {
        await pi.sendUserMessage(entry.text, busy ? { deliverAs: entry.steer ? "steer" : "followUp" } : undefined);
        busy = true;
      }
    } catch {
      // the inbox is optional; a transient read error is retried next tick
    } finally {
      polling = false;
    }
  }

  /** With a `subagents.models` list, the first other listed model with a free slot; else the type's fallback. */
  async function fallbackFor(current: string | undefined, typeFallback: string | undefined): Promise<string | undefined> {
    const pool = await readPool();
    if (pool.length === 0) return typeFallback;
    return chooseModel(undefined, pool, await countOpenByModel(await livePanes(exec)), current);
  }

  /**
   * Recover from a provider error: switch once to a fallback model (see
   * fallbackFor), otherwise retry the same model after RETRY_DELAY_MS, up to
   * MAX_RETRIES errors in a row. True when a retry was started.
   */
  async function tryFallback(ctx: ExtensionContext, errorMessage: string | undefined): Promise<boolean> {
    const record = await readTask(stateCwd(ctx), rootSessionId, taskId);
    if (!record) return false;
    const fallbackModel = record.fellBack ? undefined : await fallbackFor(record.model, record.fallbackModel);
    if (!fallbackModel) {
      if (trailingErrors(ctx.sessionManager.getBranch()) > MAX_RETRIES) return false;
      await patch(ctx, { retried: true, status: "running" });
      setTimeout(() => {
        const live = current ?? ctx;
        const message = "The previous attempt failed with a provider error (" + (errorMessage ?? "unknown error") +
          "). Retrying on the same model; continue the task.";
        Promise.resolve(pi.sendUserMessage(message, live.isIdle() ? undefined : { deliverAs: "followUp" })).catch(() => undefined);
      }, RETRY_DELAY_MS);
      return true;
    }
    const slash = fallbackModel.indexOf("/");
    const model = slash > 0
      ? ctx.modelRegistry.find(fallbackModel.slice(0, slash), fallbackModel.slice(slash + 1))
      : undefined;
    if (!model) {
      await writeResult(stateCwd(ctx), rootSessionId, taskId,
        "[provider error] " + (errorMessage ?? "unknown error") + "\n\nfallback model " + fallbackModel + " not found; no retry.");
      return false;
    }
    if (!(await pi.setModel(model))) return false;
    await patch(ctx, { fellBack: true, model: fallbackModel, status: "running" });
    await pi.sendUserMessage(
      "The previous attempt failed with a provider error (" + (errorMessage ?? "unknown error") +
        "). The model was switched; continue the task.",
    );
    return true;
  }

  pi.on("session_start", async (_event, ctx) => {
    current = ctx;
    await patch(ctx, { sessionFile: ctx.sessionManager.getSessionFile(), status: "running" });
    if (!inboxTimer) inboxTimer = setInterval(pollInbox, INBOX_POLL_MS);
  });

  pi.on("agent_start", async (_event, ctx) => {
    current = ctx;
    await patch(ctx, { status: "running" });
  });

  pi.on("agent_settled", async (_event, ctx) => {
    current = ctx;
    const last = lastAssistantMessage(ctx);
    if (last) {
      const text = last.stopReason === "error"
        ? "[provider error] " + (last.errorMessage ?? "unknown error") + (last.text ? "\n\n" + last.text : "")
        : last.text;
      await writeResult(stateCwd(ctx), rootSessionId, taskId, text);
      if (last.stopReason === "error" && (await tryFallback(ctx, last.errorMessage))) return;
    }
    const record = await readTask(stateCwd(ctx), rootSessionId, taskId);
    await patch(ctx, { turns: (record?.turns ?? 0) + 1, status: "idle", lastStopReason: last?.stopReason });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (inboxTimer) clearInterval(inboxTimer);
    inboxTimer = undefined;
    const record = await readTask(stateCwd(ctx), rootSessionId, taskId);
    if (record && !record.closedAt) await patch(ctx, { status: "exited" });
  });
}
