import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Append-only harness event log (`events.jsonl` in the graph directory): what
// the harness did and why, so a run can be audited without reading every child
// session. Node built-ins only, so cli.ts can read it under plain `node`.

export interface GraphEvent {
  ts: string;
  type: string;
  node?: string;
  [key: string]: unknown;
}

export function eventsPath(graphDir: string): string {
  return join(graphDir, "events.jsonl");
}

export function appendEvent(graphDir: string, event: GraphEvent): void {
  try {
    appendFileSync(eventsPath(graphDir), JSON.stringify(event) + "\n", "utf8");
  } catch {
    // the log is diagnostic; never fail the harness over it
  }
}

export function readEvents(graphDir: string, tail?: number): GraphEvent[] {
  const path = eventsPath(graphDir);
  if (!existsSync(path)) return [];
  const events: GraphEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as GraphEvent);
    } catch {
      // skip a partial trailing line
    }
  }
  return tail !== undefined && tail >= 0 ? events.slice(-tail) : events;
}

export function formatEvent(e: GraphEvent): string {
  const { ts, type, node, ...rest } = e;
  const time = ts.length >= 19 ? ts.slice(11, 19) : ts;
  const details = Object.entries(rest)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => k + "=" + (typeof v === "string" ? JSON.stringify(v.length > 160 ? v.slice(0, 159) + "…" : v) : JSON.stringify(v)))
    .join(" ");
  return time + " " + type.padEnd(14) + (node ? " " + node : "") + (details ? "  " + details : "");
}
