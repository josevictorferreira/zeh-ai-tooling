import { existsSync, readFileSync } from "node:fs";

// Sums token and cost usage from a Pi session .jsonl file (§2 finding 9).

export interface UsageTotals {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cost: number;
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
  let cacheReadTokens = 0;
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
        cacheReadTokens += u.cacheRead ?? 0;
        outputTokens += u.output ?? 0;
        cost += u.cost?.total ?? 0;
        found = true;
      }
    } catch {
      // skip malformed or partial trailing line
    }
  }
  return found ? { inputTokens, cacheReadTokens, outputTokens, cost } : undefined;
}

/**
 * Returns true when the latest assistant message in `sessionFile` stopped with
 * `stopReason === "stop"` (not an error/toolUse), zero tool calls, and empty
 * text output (e.g. a provider thinking-only empty stop).
 */
export function isLastAssistantEmptyStop(sessionFile: string | null | undefined): boolean {
  if (!sessionFile || !existsSync(sessionFile)) return false;
  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return false;
  }
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: {
          role?: string;
          stopReason?: string;
          content?: string | Array<{ type?: string; text?: string }>;
        };
      };
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const stopReason = entry.message.stopReason ?? "stop";
      if (stopReason !== "stop") return false;
      const content = entry.message.content;
      if (typeof content === "string") return content.trim().length === 0;
      if (!Array.isArray(content)) return true;
      let hasToolCall = false;
      let text = "";
      for (const block of content) {
        if (block?.type === "toolCall") hasToolCall = true;
        else if (block?.type === "text" && typeof block.text === "string") text += block.text;
      }
      return !hasToolCall && text.trim().length === 0;
    } catch {
      // skip malformed trailing line
    }
  }
  return false;
}

/**
 * Counts the tool calls the assistant made after the latest user message in
 * `sessionFile` (e.g. after a harness nudge): zero means the agent answered the
 * nudge without doing anything.
 */
export function toolCallsSinceLastUser(sessionFile: string | null | undefined): number {
  if (!sessionFile || !existsSync(sessionFile)) return 0;
  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return 0;
  }
  let count = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; content?: string | Array<{ type?: string }> };
      };
      if (entry.type !== "message") continue;
      if (entry.message?.role === "user") count = 0;
      else if (entry.message?.role === "assistant" && Array.isArray(entry.message.content)) {
        count += entry.message.content.filter((block) => block?.type === "toolCall").length;
      }
    } catch {
      // skip malformed or partial trailing line
    }
  }
  return count;
}

/** Text of the latest assistant message that has any, e.g. to brief the session that replaces it. */
export function lastAssistantText(sessionFile: string | null | undefined): string | undefined {
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return undefined;
  }
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    try {
      const entry = JSON.parse(lines[i]) as {
        type?: string;
        message?: { role?: string; content?: string | Array<{ type?: string; text?: string }> };
      };
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const content = entry.message.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n")
          : "";
      if (text.trim()) return text.trim();
    } catch {
      // skip malformed or partial trailing line
    }
  }
  return undefined;
}
