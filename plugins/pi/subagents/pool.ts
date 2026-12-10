import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isTerminal, type TaskRecord } from "./state.ts";

// Machine-wide caps on how many subagents may use each model at once, from
// `subagents.models` in ~/.pi/agent/settings.json:
//   [{ "model": "velox/radagast", "max": 2 }, { "model": "velox/glm-5-4", "max": 3 }, ...]
// A launch tries its own model (explicit or the type's) first, then the list in
// order; when every capped model is full it waits. No list = no caps.

export interface PoolEntry {
  model: string;
  max: number;
}

/** A launch that found every model at its cap; graph and the launch tool retry later. */
export const POOL_FULL = "MODEL_POOL_FULL";

/** Records without a pane yet count for this long, so two quick launches see each other. */
const PENDING_MS = 120_000;

export function parsePool(settings: unknown): PoolEntry[] {
  const list = (settings as { subagents?: { models?: unknown } } | undefined)?.subagents?.models;
  if (!Array.isArray(list)) return [];
  return list.flatMap((e) => {
    const { model, max } = (e ?? {}) as { model?: unknown; max?: unknown };
    return typeof model === "string" && model.includes("/") && typeof max === "number" && max >= 1
      ? [{ model, max: Math.floor(max) }]
      : [];
  });
}

export async function readPool(): Promise<PoolEntry[]> {
  try {
    return parsePool(JSON.parse(await readFile(join(getAgentDir(), "settings.json"), "utf8")));
  } catch {
    return [];
  }
}

/**
 * The model to launch on: `preferred` when it is uncapped or has a free slot,
 * else the first listed model with one (skipping `avoid`), else undefined (all full).
 * Without a list, `preferred` is returned unchanged.
 */
export function chooseModel(
  preferred: string | undefined,
  pool: PoolEntry[],
  counts: Map<string, number>,
  avoid?: string,
): string | undefined {
  if (pool.length === 0) return preferred;
  const cap = new Map(pool.map((e) => [e.model, e.max]));
  const free = (m: string) => (counts.get(m) ?? 0) < (cap.get(m) ?? Infinity);
  if (preferred && preferred !== avoid && free(preferred)) return preferred;
  return pool.find((e) => e.model !== preferred && e.model !== avoid && free(e.model))?.model;
}

/** True when the record still holds a model slot: open, and its pane alive (or just launched). */
export function holdsSlot(record: TaskRecord, panes: Set<string>, now = Date.now()): boolean {
  if (!record.model || isTerminal(record.status)) return false;
  if (record.paneId) return panes.has(record.paneId);
  return now - Date.parse(record.createdAt) < PENDING_MS;
}

/** Open subagents per model across every directory and root on this machine. */
export async function countOpenByModel(panes: Set<string>): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const base = join(getAgentDir(), "subagents");
  for (const taskDir of await taskDirs(base)) {
    let names: string[];
    try {
      names = await readdir(taskDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const record = JSON.parse(await readFile(join(taskDir, name), "utf8")) as TaskRecord;
        if (holdsSlot(record, panes)) counts.set(record.model!, (counts.get(record.model!) ?? 0) + 1);
      } catch {
        // mid-rename or foreign file
      }
    }
  }
  return counts;
}

async function taskDirs(base: string): Promise<string[]> {
  const dirs: string[] = [];
  for (const cwd of await subdirs(base)) {
    for (const root of await subdirs(join(base, cwd))) dirs.push(join(base, cwd, root, "tasks"));
  }
  return dirs;
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}
