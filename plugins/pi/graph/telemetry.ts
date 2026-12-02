import { existsSync, readFileSync } from "node:fs";

// Sums token and cost usage from a Pi session .jsonl file (§2 finding 9).

export interface UsageTotals {
  inputTokens: number;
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
        outputTokens += u.output ?? 0;
        cost += u.cost?.total ?? 0;
        found = true;
      }
    } catch {
      // skip malformed or partial trailing line
    }
  }
  return found ? { inputTokens, outputTokens, cost } : undefined;
}
