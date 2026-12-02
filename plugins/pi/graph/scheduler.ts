import type { MetaRecord, NodeRecord } from "./store.ts";

// Pure DAG readiness and completion planner (§3.8).

export interface SchedulePlan {
  launch: NodeRecord[];
  done: boolean;
  stalled: boolean;
  terminalNodeId?: string;
}

export function findTerminalNode(nodes: NodeRecord[]): NodeRecord | undefined {
  const active = nodes.filter((n) => !n.remediated_by);
  if (active.length === 0) return undefined;
  const consumed = new Set<string>();
  for (const n of active) {
    for (const inp of n.input_node_ids) consumed.add(inp);
  }
  return active.find((n) => !consumed.has(n.id));
}

export function plan(meta: MetaRecord, nodes: NodeRecord[], activeCount: number): SchedulePlan {
  const active = nodes.filter((n) => !n.remediated_by);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const terminal = findTerminalNode(nodes);

  if (terminal && active.every((n) => n.state === "DONE")) {
    return { launch: [], done: true, stalled: false, terminalNodeId: terminal.id };
  }

  const ready = active
    .filter(
      (n) =>
        n.state === "WAITING" &&
        n.input_node_ids.every((inp) => byId.get(inp)?.state === "DONE"),
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  const slots = Math.max(0, meta.max_parallel - activeCount);
  const launch = ready.slice(0, slots);
  const stalled = activeCount === 0 && ready.length === 0 && active.length > 0;

  return { launch, done: false, stalled, terminalNodeId: terminal?.id };
}
