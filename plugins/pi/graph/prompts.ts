import type { NodeRecord } from "./store.ts";

// Prompt builders for builder, validator, merge-resolver, planner, and
// re-planner turns, plus strict VERDICT: PASS|FAIL parsing.

const HANDOFF_CAP = 8_000;
const VERDICT_CAP = 8_000;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max) + "\n... [truncated]";
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export interface UpstreamHandoff {
  id: string;
  commitSha?: string | null;
  content: string;
}

export interface PriorAttemptContext {
  node: NodeRecord;
  handoff?: string;
  verdict?: string;
  diffStat?: string;
}

export function buildWorkPrompt(opts: {
  goal: string;
  node: NodeRecord;
  handoffPath: string;
  upstreamHandoffs: UpstreamHandoff[];
  priorAttempt?: PriorAttemptContext;
}): string {
  const { goal, node, handoffPath, upstreamHandoffs, priorAttempt } = opts;
  const sections: string[] = [
    "# Graph Node: " + node.id,
    "",
    "**Graph Goal:** " + goal,
    "",
    "## Task Description",
    node.task_description,
    "",
    "## Definition of Done",
    node.definition_of_done,
  ];

  if (upstreamHandoffs.length > 0) {
    sections.push("", "## Upstream Handoffs");
    for (const up of upstreamHandoffs) {
      const sha = up.commitSha ? " (`" + up.commitSha.slice(0, 7) + "`)" : "";
      sections.push("", "### " + up.id + sha, clip(up.content, HANDOFF_CAP));
    }
  }

  if (priorAttempt) {
    sections.push(
      "",
      "## Prior Failed Attempt (" + priorAttempt.node.id + ")",
      "This node remediates `" + priorAttempt.node.id + "` (rework depth " +
        node.rework_depth + "/" + node.max_rework_depth + ").",
    );
    if (priorAttempt.node.failure_phase || priorAttempt.node.failure_reason) {
      sections.push(
        "- **Failure:** " +
          [priorAttempt.node.failure_phase, priorAttempt.node.failure_class].filter(Boolean).join("/") +
          (priorAttempt.node.failure_reason ? " — " + priorAttempt.node.failure_reason : ""),
      );
    }
    if (priorAttempt.diffStat) {
      sections.push("", "### Prior Diff Stat", "```", clip(priorAttempt.diffStat, 2_000), "```");
    }
    if (priorAttempt.handoff) {
      sections.push("", "### Prior Handoff", clip(priorAttempt.handoff, HANDOFF_CAP));
    }
    if (priorAttempt.verdict) {
      sections.push("", "### Prior Validation Verdict", clip(priorAttempt.verdict, VERDICT_CAP));
    }
  }

  sections.push(
    "",
    "## Completion Requirements",
    "1. Commit all your changes on the current worktree branch with a descriptive message. `git status` MUST be clean.",
    "2. Write a concise handoff note (changes made, tests/checks run and results, caveats for downstream nodes) to:",
    "   `" + handoffPath + "`",
    "   (This path is outside the worktree — do NOT commit it.)",
  );

  return sections.join("\n");
}

export function buildValidationPrompt(opts: {
  goal: string;
  node: NodeRecord;
  startSha: string;
  commitSha: string;
  diffStat: string;
  handoffContent?: string;
}): string {
  const { goal, node, startSha, commitSha, diffStat, handoffContent } = opts;
  const sections: string[] = [
    "# Validate Graph Node: " + node.id,
    "",
    "**Graph Goal:** " + goal,
    "**Commit Range:** `" + startSha + ".." + commitSha + "`",
    "",
    "## Task Description",
    node.task_description,
    "",
    "## Definition of Done",
    node.definition_of_done,
  ];

  if (diffStat) {
    sections.push("", "## Diff Stat (`git diff --stat " + startSha.slice(0, 7) + ".." + commitSha.slice(0, 7) + "`)", "```", clip(diffStat, 4_000), "```");
  }

  if (handoffContent) {
    sections.push("", "## Builder Handoff", clip(handoffContent, HANDOFF_CAP));
  }

  sections.push(
    "",
    "## Instructions",
    "- Inspect `git diff " + startSha + ".." + commitSha + "` and independently verify EVERY item in the Definition of Done.",
    "- Run the relevant test suite, typechecks, linters, or runtime checks directly.",
    "- Do NOT modify source files or create commits.",
    "- End your response with a standalone line containing `VERDICT: PASS` or `VERDICT: FAIL`, followed by concrete findings.",
  );

  return sections.join("\n");
}

export function buildMergePrompt(opts: {
  node: NodeRecord;
  failedInputId: string;
  conflicts: string[];
  upstreamHandoffs: UpstreamHandoff[];
}): string {
  const { node, failedInputId, conflicts, upstreamHandoffs } = opts;
  const sections: string[] = [
    "# Resolve Merge Conflicts for Node: " + node.id,
    "",
    "Merging upstream input `" + failedInputId + "` into the worktree for `" + node.id + "` produced conflicts in:",
    ...conflicts.map((f) => "- `" + f + "`"),
  ];

  if (upstreamHandoffs.length > 0) {
    sections.push("", "## Upstream Handoffs");
    for (const up of upstreamHandoffs) {
      sections.push("", "### " + up.id, clip(up.content, HANDOFF_CAP));
    }
  }

  sections.push(
    "",
    "## Instructions",
    "1. Inspect the conflicts (`git diff --name-only --diff-filter=U`) and resolve all conflict markers cleanly, preserving both upstream changes.",
    "2. Stage resolved files and run `git commit --no-edit`.",
    "3. Do NOT start implementing `" + node.id + "`'s task — only finish the merge cleanly.",
  );

  return sections.join("\n");
}

export function buildPlannerPrompt(opts: {
  graphDir: string;
  cliPath: string;
  goal: string;
  availableAgents: string[];
}): string {
  const cmdBase = "node " + shellQuote(opts.cliPath) + " --graph " + shellQuote(opts.graphDir);
  return [
    "# Graph Planning Session",
    "",
    "A new task graph has been initialized in `" + opts.graphDir + "`.",
    "",
    "**Goal:** " + opts.goal,
    "",
    "## Your Role (Planner)",
    "1. Explore the codebase as needed (you may launch `explorer` subagents) and discuss architecture, scope, and task boundaries with the user.",
    "2. Decompose the goal into a DAG of well-scoped, independently verifiable nodes.",
    "   - Valid DAG with a **single terminal node** (e.g., an integration/final-verification node if parallel branches exist).",
    "   - Each node needs a kebab-case `id`, `input_node_ids` (array of upstream node IDs), clear `task_description`, and concrete, testable `definition_of_done`.",
    "   - Available agents: " + opts.availableAgents.sort().join(", ") + " (defaults: `work_agent: \"builder\"`, `validator_agent: \"validator\"`; use `validator_agent: \"web-qa\"` for browser/UI verification).",
    "   - Optional `settings`: `max_parallel` (default 4), `max_rework_depth` (default 2), `node_timeout_min` (default 90), `worktree_setup` (shell command to run in each new worktree, e.g. `bun install`).",
    "3. Write a draft JSON file (`{ \"settings\": {...}, \"nodes\": [...] }`) and apply it via:",
    "   ```sh",
    "   " + cmdBase + " apply <draft.json>",
    "   ```",
    "   `apply` runs pre-flight checks, updates `graph.db` + `graph.json`, regenerates `plan.md`, and prints the ASCII DAG.",
    "4. Iterate with the user until they are happy with the plan. Do NOT start implementing code — execution starts when the user runs `/graph approve`.",
  ].join("\n");
}

export function buildReplannerPrompt(opts: {
  graphDir: string;
  cliPath: string;
  node: NodeRecord;
  verdictContent?: string;
  handoffContent?: string;
  diffStat?: string;
  downstreamNodes: NodeRecord[];
  atDepthLimit: boolean;
}): string {
  const { graphDir, cliPath, node, verdictContent, handoffContent, diffStat, downstreamNodes, atDepthLimit } = opts;
  const cmdBase = "node " + shellQuote(cliPath) + " --graph " + shellQuote(graphDir);

  const sections: string[] = [
    "# Graph Node Failed: " + node.id,
    "",
    "Node `" + node.id + "` entered `FAILED` during phase `" + (node.failure_phase ?? "unknown") +
      "` (rework depth " + node.rework_depth + "/" + node.max_rework_depth + ").",
  ];
  if (node.failure_reason) {
    sections.push("", "**Failure Reason:** " + node.failure_reason);
  }
  if (diffStat) {
    sections.push("", "## Diff Stat", "```", clip(diffStat, 2_000), "```");
  }
  if (handoffContent) {
    sections.push("", "## Builder Handoff", clip(handoffContent, 4_000));
  }
  if (verdictContent) {
    sections.push("", "## Validator Verdict", clip(verdictContent, 4_000));
  }
  if (downstreamNodes.length > 0) {
    sections.push(
      "",
      "## Downstream WAITING Nodes",
      ...downstreamNodes.map((d) => "- `" + d.id + "` (inputs: " + d.input_node_ids.join(", ") + ")"),
    );
  }

  sections.push(
    "",
    "## Your Role (Re-planner)",
    "Diagnose the failure (use `" + cmdBase + " inspect " + node.id + "` or read files if needed), classify it as `implementation` (builder mistake / fixable rework) or `spec` (ambiguous, impossible, or contradicting requirements), and take ONE action via the graph CLI. Do NOT edit repository source code directly.",
  );

  if (atDepthLimit) {
    sections.push(
      "",
      "**Rework depth limit reached (" + node.rework_depth + "/" + node.max_rework_depth + ").** Automatic remediation is disallowed; you MUST escalate:",
      "```sh",
      cmdBase + " escalate " + node.id + " --class implementation --reason \"...\"",
      "```",
      "(or `--class spec` if this is a specification issue), then explain the blocker clearly to the user.",
    );
  } else {
    sections.push(
      "",
      "- **If `implementation` failure:** write updated task & DoD files and remediate (rewires all downstream inputs atomically):",
      "  ```sh",
      "  " + cmdBase + " remediate " + node.id + " --id " + node.id + "-fix" + (node.rework_depth + 1) +
        " --task-file <task.md> --dod-file <dod.md> --class implementation",
      "  ```",
      "  (Optionally adjust downstream `WAITING` nodes with `" + cmdBase + " update-node <id> ...`.)",
      "- **If `spec` failure:** escalate to the user instead of retrying:",
      "  ```sh",
      "  " + cmdBase + " escalate " + node.id + " --class spec --reason \"...\"",
      "  ```",
    );
  }

  return sections.join("\n");
}

const VERDICT_LINE_RE = /^\s*(?:#{1,6}\s*)?[*_`]*VERDICT\s*:\s*(PASS|FAIL)[*_`]*\s*$/i;

export function parseVerdict(text: string): { verdict: "PASS" | "FAIL"; findings: string } | null {
  if (!text || !text.trim()) return null;
  const lines = text.split(/\r?\n/);
  let matchIdx = -1;
  let verdict: "PASS" | "FAIL" | null = null;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(VERDICT_LINE_RE);
    if (m) {
      matchIdx = i;
      verdict = m[1].toUpperCase() as "PASS" | "FAIL";
    }
  }
  if (!verdict || matchIdx < 0) return null;
  const after = lines.slice(matchIdx + 1).join("\n").trim();
  const before = lines.slice(0, matchIdx).join("\n").trim();
  const findings = after || before || text.trim();
  return { verdict, findings };
}
