import type { GraphSnapshot, NodeState, NodeWithSessions } from "./store.ts";

// Pure ASCII, Markdown (with Mermaid diagram), status-bar, and widget
// renderers for a GraphSnapshot. Uses no external dependencies.

const BADGE: Record<NodeState, string> = {
  WAITING: "[ ]",
  WORKING: "[~]",
  VALIDATING: "[?]",
  DONE: "[✓]",
  FAILED: "[✗]",
  NEEDS_HUMAN: "[!]",
};

function computeLayers(nodes: NodeWithSessions[]): Map<string, number> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  const getDepth = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle guard for rendering drafts
    visiting.add(id);
    const node = byId.get(id);
    let d = 0;
    if (node) {
      for (const inp of node.input_node_ids) {
        if (byId.has(inp)) d = Math.max(d, getDepth(inp) + 1);
      }
      if (node.remediates && byId.has(node.remediates)) {
        d = Math.max(d, getDepth(node.remediates));
      }
    }
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };

  for (const n of nodes) getDepth(n.id);
  return depth;
}

function summarizeCounts(snap: GraphSnapshot) {
  const active = snap.nodes.filter((n) => !n.remediated_by);
  let done = 0;
  let working = 0;
  let validating = 0;
  let waiting = 0;
  let failed = 0;
  let needsHuman = 0;
  let totalCost = 0;
  let totalIn = 0;
  let totalCacheRead = 0;
  let totalOut = 0;
  for (const n of snap.nodes) {
    totalCost += n.estimated_cost;
    totalIn += n.input_tokens;
    totalCacheRead += n.cache_read_tokens ?? 0;
    totalOut += n.output_tokens;
  }
  for (const n of active) {
    if (n.state === "DONE") done++;
    else if (n.state === "WORKING") working++;
    else if (n.state === "VALIDATING") validating++;
    else if (n.state === "WAITING") waiting++;
    else if (n.state === "FAILED") failed++;
    else if (n.state === "NEEDS_HUMAN") needsHuman++;
  }
  return {
    activeTotal: active.length,
    done,
    working,
    validating,
    waiting,
    failed,
    needsHuman,
    totalCost,
    totalIn,
    totalCacheRead,
    totalOut,
  };
}

function fmtCost(cost: number): string {
  return "$" + cost.toFixed(cost >= 1 ? 2 : 4);
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "") + "k";
  return String(n);
}

function fmtDurationSec(durSec: number): string {
  const sec = Math.max(0, Math.round(durSec));
  if (sec >= 3600) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return h + "h" + m + "m";
  }
  if (sec >= 60) return Math.floor(sec / 60) + "m" + (sec % 60) + "s";
  return sec + "s";
}

function truncate(text: string, maxLen: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  return flat.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

export function renderAscii(snap: GraphSnapshot): string {
  const { meta, nodes } = snap;
  const lines: string[] = [];
  lines.push(meta.id + " [" + meta.status + "] — " + truncate(meta.summary?.trim() || meta.goal, 100));
  if (meta.base_branch || meta.result_sha) {
    const parts: string[] = [];
    if (meta.base_branch) parts.push("base: " + meta.base_branch + (meta.base_sha ? "@" + meta.base_sha.slice(0, 7) : ""));
    if (meta.result_sha) parts.push("result: " + meta.result_sha.slice(0, 7));
    lines.push("  " + parts.join(" · "));
  }
  lines.push(
    "  settings: max_parallel=" + meta.max_parallel +
      " max_rework_depth=" + meta.max_rework_depth +
      " timeout=" + meta.node_timeout_min + "m" +
      (meta.worktree_setup ? " setup=" + JSON.stringify(truncate(meta.worktree_setup, 60)) : ""),
  );

  if (nodes.length === 0) {
    lines.push("  (no nodes yet)");
    return lines.join("\n");
  }

  const layers = computeLayers(nodes);
  const maxLayer = Math.max(0, ...layers.values());
  lines.push("");

  for (let layer = 0; layer <= maxLayer; layer++) {
    const group = nodes.filter((n) => layers.get(n.id) === layer);
    if (group.length === 0) continue;
    lines.push("Layer " + layer + ":");
    for (const n of group) {
      const workSpec = n.work_model ? n.work_agent + ":" + n.work_model : n.work_agent;
      const valSpec = n.validator_model ? n.validator_agent + ":" + n.validator_model : n.validator_agent;
      const parts: string[] = [
        "  " + BADGE[n.state] + " " + n.id,
        n.validation_only
          ? "(validate-only/" + valSpec + ")"
          : n.research
            ? "(research:" + workSpec + ", no validator)"
            : "(" + workSpec + "/" + valSpec + ")",
      ];
      if (n.locks && n.locks.length > 0) parts.push("{locks: " + n.locks.join(", ") + "}");
      if (n.state === "WORKING" && n.setup_started_at) parts.push("(setting up)");
      if (n.input_node_ids.length > 0) parts.push("<- " + n.input_node_ids.join(", "));
      if (n.remediates) parts.push("[remediates " + n.remediates + ", depth " + n.rework_depth + "/" + n.max_rework_depth + "]");
      if (n.remediated_by) parts.push("(remediated by " + n.remediated_by + ")");
      if (n.commit_sha) parts.push("@" + n.commit_sha.slice(0, 7));
      if (n.started_at) {
        const endMs = n.completed_at ? Date.parse(n.completed_at) : Date.now();
        parts.push(fmtDurationSec((endMs - Date.parse(n.started_at)) / 1000));
      }
      if (n.input_tokens > 0 || n.output_tokens > 0) {
        parts.push(fmtTokens(n.input_tokens) + "in/" + fmtTokens(n.output_tokens) + "out");
      }
      if (n.estimated_cost > 0) {
        parts.push(fmtCost(n.estimated_cost));
      }
      lines.push(parts.join(" "));
      if ((n.state === "FAILED" || n.state === "NEEDS_HUMAN") && !n.remediated_by && n.failure_reason) {
        const tag = [n.failure_phase, n.failure_class].filter(Boolean).join("/");
        lines.push("      " + (tag ? "[" + tag + "] " : "") + n.failure_reason.split("\n")[0]);
      }
    }
  }

  const c = summarizeCounts(snap);
  const summary: string[] = [c.done + "/" + c.activeTotal + " done"];
  if (c.working) summary.push(c.working + " working");
  if (c.validating) summary.push(c.validating + " validating");
  if (c.waiting) summary.push(c.waiting + " waiting");
  if (c.failed) summary.push(c.failed + " failed");
  if (c.needsHuman) summary.push(c.needsHuman + " needs-human");
  if (meta.approved_at) {
    const endMs = meta.completed_at ? Date.parse(meta.completed_at) : Date.now();
    summary.push(fmtDurationSec((endMs - Date.parse(meta.approved_at)) / 1000));
  }
  if (c.totalIn > 0 || c.totalOut > 0) {
    const cachePct =
      c.totalIn > 0 && c.totalCacheRead > 0
        ? " (" + Math.round((c.totalCacheRead / c.totalIn) * 100) + "% cached)"
        : "";
    summary.push(fmtTokens(c.totalIn) + " in" + cachePct + " / " + fmtTokens(c.totalOut) + " out (provider-reported)");
  }
  if (c.totalCost > 0) summary.push(fmtCost(c.totalCost));
  lines.push("", "Progress: " + summary.join(" · "));

  return lines.join("\n");
}

function mermaidId(id: string): string {
  return "n_" + id.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function renderMermaid(snap: GraphSnapshot): string {
  const lines: string[] = ["flowchart TD"];
  for (const n of snap.nodes) {
    const label = n.id + "<br/>" + n.state;
    lines.push("  " + mermaidId(n.id) + "[\"" + label + "\"]:::" + n.state.toLowerCase());
  }
  for (const n of snap.nodes) {
    for (const inp of n.input_node_ids) {
      lines.push("  " + mermaidId(inp) + " --> " + mermaidId(n.id));
    }
    if (n.remediates) {
      lines.push("  " + mermaidId(n.remediates) + " -.-> " + mermaidId(n.id));
    }
  }
  lines.push("  classDef waiting fill:#eef,stroke:#88a");
  lines.push("  classDef working fill:#ffe,stroke:#aa4");
  lines.push("  classDef validating fill:#eef,stroke:#48c");
  lines.push("  classDef done fill:#efe,stroke:#4a4");
  lines.push("  classDef failed fill:#fee,stroke:#c44");
  lines.push("  classDef needs_human fill:#fdd,stroke:#a00,stroke-width:2px");
  return lines.join("\n") + "\n";
}

export function renderMarkdown(snap: GraphSnapshot): string {
  const { meta, nodes } = snap;
  const c = summarizeCounts(snap);
  const lines: string[] = [];

  lines.push("# Graph " + meta.id);
  lines.push("");
  lines.push("- **Goal:** " + meta.goal);
  lines.push("- **Status:** `" + meta.status + "`");
  if (meta.base_branch) {
    lines.push("- **Base:** `" + meta.base_branch + "`" + (meta.base_sha ? " (`" + meta.base_sha.slice(0, 7) + "`)" : ""));
  }
  if (meta.result_sha) {
    lines.push("- **Result:** `" + meta.result_sha + "`");
  }
  lines.push(
    "- **Settings:** `max_parallel=" + meta.max_parallel +
      "`, `max_rework_depth=" + meta.max_rework_depth +
      "`, `node_timeout_min=" + meta.node_timeout_min + "`" +
      (meta.worktree_setup ? ", `worktree_setup=" + meta.worktree_setup + "`" : ""),
  );
  lines.push(
    "- **Progress:** " + c.done + "/" + c.activeTotal + " done" +
      (c.totalIn || c.totalOut
        ? " (" + c.totalIn + " in / " + c.totalOut + " out provider-reported tokens" +
          (c.totalCost > 0 ? ", " + fmtCost(c.totalCost) : "") + ")"
        : ""),
  );
  lines.push("");

  if (nodes.length > 0) {
    lines.push("## DAG");
    lines.push("");
    lines.push("```mermaid");
    lines.push("flowchart TD");
    for (const n of nodes) {
      const label = n.id + "<br/>" + n.state;
      lines.push("  " + mermaidId(n.id) + "[\"" + label + "\"]:::" + n.state.toLowerCase());
    }
    for (const n of nodes) {
      for (const inp of n.input_node_ids) {
        lines.push("  " + mermaidId(inp) + " --> " + mermaidId(n.id));
      }
      if (n.remediates) {
        lines.push("  " + mermaidId(n.remediates) + " -.-> " + mermaidId(n.id));
      }
    }
    lines.push("  classDef waiting fill:#eef,stroke:#88a");
    lines.push("  classDef working fill:#ffe,stroke:#aa4");
    lines.push("  classDef validating fill:#eef,stroke:#48c");
    lines.push("  classDef done fill:#efe,stroke:#4a4");
    lines.push("  classDef failed fill:#fee,stroke:#c44");
    lines.push("  classDef needs_human fill:#fdd,stroke:#a00,stroke-width:2px");
    lines.push("```");
    lines.push("");
  }

  lines.push("## Nodes");
  lines.push("");
  for (const n of nodes) {
    lines.push("### " + n.id + " (" + n.state + ")");
    lines.push("");
    lines.push("- **Inputs:** " + (n.input_node_ids.length ? n.input_node_ids.map((i) => "`" + i + "`").join(", ") : "_none_"));
    lines.push(
      "- **Agents:** work=`" + n.work_agent + "`" +
        (n.work_model ? " (`" + n.work_model + "`)" : "") +
        ", validator=`" + n.validator_agent + "`" +
        (n.validator_model ? " (`" + n.validator_model + "`)" : ""),
    );
    if (n.remediates) lines.push("- **Remediates:** `" + n.remediates + "` (depth " + n.rework_depth + "/" + n.max_rework_depth + ")");
    if (n.remediated_by) lines.push("- **Remediated by:** `" + n.remediated_by + "`");
    if (n.commit_sha) lines.push("- **Commit:** `" + n.commit_sha + "`");
    if (n.failure_reason) {
      lines.push(
        "- **Failure:** " +
          [n.failure_phase, n.failure_class].filter(Boolean).join("/") +
          " — " + n.failure_reason,
      );
    }
    if (n.input_tokens || n.output_tokens || n.estimated_cost) {
      lines.push(
        "- **Usage:** " + n.input_tokens + " in / " + n.output_tokens + " out" +
          (n.estimated_cost > 0 ? " (" + fmtCost(n.estimated_cost) + ")" : ""),
      );
    }
    lines.push("");
    lines.push("**Task:**");
    lines.push("");
    lines.push(n.task_description);
    lines.push("");
    lines.push("**Definition of Done:**");
    lines.push("");
    lines.push(n.definition_of_done);
    lines.push("");
  }

  return lines.join("\n");
}

export function renderSummaryLine(snap: GraphSnapshot): string {
  const c = summarizeCounts(snap);
  const parts: string[] = [snap.meta.id + " " + snap.meta.status, c.done + "/" + c.activeTotal + " done"];
  if (c.working) parts.push(c.working + " working");
  if (c.validating) parts.push(c.validating + " validating");
  if (c.failed) parts.push(c.failed + " failed");
  if (c.needsHuman) parts.push(c.needsHuman + " NEEDS_HUMAN");
  return "graph: " + parts.join(" · ");
}

export function renderWidgetLines(snap: GraphSnapshot): string[] {
  const lines: string[] = [renderSummaryLine(snap)];
  const active = snap.nodes.filter((n) => !n.remediated_by);
  for (const n of active) {
    if (n.state === "WORKING" || n.state === "VALIDATING" || n.state === "FAILED" || n.state === "NEEDS_HUMAN") {
      const extra = n.failure_reason ? " — " + n.failure_reason.split("\n")[0].slice(0, 60) : "";
      const label = n.state === "WORKING" && n.setup_started_at ? "setting up" : n.state.toLowerCase();
      lines.push("  " + BADGE[n.state] + " " + n.id + " (" + label + ")" + extra);
    }
  }
  return lines;
}
