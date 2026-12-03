import type { NodeRecord } from "./store.ts";

// Pure prompt builders for kickoff (planner), work, merge, unbiased validation,
// and failure reports (re-planner), plus strict verdict.json parsing.

const HANDOFF_CAP = 8_000;
const LAST_MSG_CAP = 4_000;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max) + "\n... [truncated]";
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export interface VerdictFinding {
  criterion: string;
  status: "pass" | "fail";
  evidence: string;
}

export interface VerdictData {
  verdict: "pass" | "fail";
  summary: string;
  findings: VerdictFinding[];
}

export function parseVerdictJson(raw: string): VerdictData | null {
  if (!raw || !raw.trim()) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const v = obj as Record<string, unknown>;
  if (v.verdict !== "pass" && v.verdict !== "fail") return null;
  if (typeof v.summary !== "string" || !v.summary.trim()) return null;
  if (!Array.isArray(v.findings)) return null;
  const findings: VerdictFinding[] = [];
  for (const item of v.findings) {
    if (!item || typeof item !== "object") return null;
    const f = item as Record<string, unknown>;
    if (typeof f.criterion !== "string" || !f.criterion.trim()) return null;
    if (f.status !== "pass" && f.status !== "fail") return null;
    if (typeof f.evidence !== "string") return null;
    findings.push({ criterion: f.criterion, status: f.status, evidence: f.evidence });
  }
  return { verdict: v.verdict, summary: v.summary.trim(), findings };
}

export interface UpstreamHandoff {
  id: string;
  commitSha?: string | null;
  handoffPath?: string | null;
  content?: string;
}

export interface PriorAttemptContext {
  node: NodeRecord;
  verdict?: VerdictData | null;
  verdictRaw?: string;
  diffStat?: string;
}

export function buildKickoffPrompt(opts: {
  graphDir: string;
  cliPath: string;
  skillPath: string;
  nodeBin: string;
  goal: string;
  availableAgents: string[];
}): string {
  const cliCmd = shellQuote(opts.nodeBin) + " " + shellQuote(opts.cliPath) + " " + shellQuote(opts.graphDir);
  const planPath = opts.graphDir + "/plan.md";
  const draftPath = opts.graphDir + "/graph.draft.json";

  return [
    "# Graph Planning Session",
    "",
    "**Goal:** " + opts.goal,
    "**Graph directory:** `" + opts.graphDir + "`",
    "",
    "**IMPORTANT OVERRIDES for brainstorming (read carefully):**",
    "1. Write the resulting plan ONLY to `" + planPath + "` (never under `docs/` or `.agents/specs/`).",
    "2. STOP after writing `" + planPath + "` — do NOT invoke any implementation-plan skill or start implementing code.",
    "",
    "## Workflow",
    "1. Load and follow the `brainstorming` skill to resolve ambiguities and agree an explicit, testable Definition of Done with the user (honoring the two overrides above).",
    "2. Write `" + planPath + "` with these exact fixed sections (describe WHAT is built and HOW it is accepted — no graph topology, agents, or models):",
    "   - `## Goal`",
    "   - `## Scope` (In scope / Out of scope)",
    "   - `## Decisions`",
    "   - `## Definition of Done` (checkable items)",
    "3. Read `" + opts.skillPath + "` for the Graph CLI reference and DAG sizing rules.",
    "   - Available agents: " + [...opts.availableAgents].sort().join(", "),
    "4. Write `" + draftPath + "` and apply + validate it:",
    "   ```sh",
    "   " + cliCmd + " apply " + shellQuote(draftPath),
    "   " + cliCmd + " validate",
    "   " + cliCmd + " render",
    "   ```",
    "   Fix any validation errors reported by `validate`.",
    "5. Show the `render` topology output to the user and tell them to run `/graph-start` when ready to execute.",
    "",
    "**Reminder of overrides:** Write ONLY to `" + planPath + "` and stop after building & validating the graph — do NOT write under `docs/`, do NOT run an implementation-plan skill, and do NOT write implementation code.",
  ].join("\n");
}

export function buildWorkPrompt(opts: {
  goal: string;
  node: NodeRecord;
  handoffPath: string;
  upstreamHandoffs: UpstreamHandoff[];
  priorAttempt?: PriorAttemptContext;
  interrupted?: boolean;
}): string {
  const { goal, node, handoffPath, upstreamHandoffs, priorAttempt, interrupted } = opts;
  const sections: string[] = [
    "# Graph Node: " + node.id,
    "",
    "**Graph Goal:** " + goal,
    "",
  ];

  if (interrupted) {
    sections.push(
      "**Note:** A previous session was interrupted; inspect `git status` and `git log` and continue.",
      "",
    );
  }

  sections.push(
    "## Task Description",
    node.task_description,
    "",
    "## Definition of Done",
    node.definition_of_done,
  );

  if (upstreamHandoffs.length > 0) {
    sections.push("", "## Upstream Nodes");
    for (const up of upstreamHandoffs) {
      const meta: string[] = [];
      if (up.commitSha) meta.push("commit `" + up.commitSha + "`");
      if (up.handoffPath) meta.push("handoff `" + up.handoffPath + "`");
      sections.push("", "### " + up.id + (meta.length ? " (" + meta.join(", ") + ")" : ""));
      if (up.content) sections.push(clip(up.content, HANDOFF_CAP));
    }
  }

  if (priorAttempt) {
    sections.push(
      "",
      "## Prior Failed Attempt (" + priorAttempt.node.id + ")",
      "This node remediates `" + priorAttempt.node.id + "` (rework depth " +
        node.rework_depth + "/" + node.max_rework_depth + "). Your worktree starts from the prior attempt's commit.",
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
    if (priorAttempt.verdict) {
      sections.push("", "### Prior Validation Findings", priorAttempt.verdict.summary);
      for (const f of priorAttempt.verdict.findings) {
        sections.push("- [" + f.status.toUpperCase() + "] " + f.criterion + ": " + f.evidence);
      }
    } else if (priorAttempt.verdictRaw) {
      sections.push("", "### Prior Validation Output", clip(priorAttempt.verdictRaw, LAST_MSG_CAP));
    }
  }

  const commitRequirement =
    node.input_node_ids.length >= 2
      ? "1. Commit any changes you make on the current worktree branch with a clear message. `git status` MUST be clean. (Because this node starts from a fresh merge commit of its upstream inputs, if all DoD checks already pass with no further code edits needed, leaving `HEAD` at that merge commit with a clean working tree is valid.)"
      : "1. Commit ALL your changes on the current worktree branch with a clear message. `git status` MUST be clean.";

  sections.push(
    "",
    "## Completion Requirements",
    commitRequirement,
    "2. Write a non-empty handoff note (summary, files changed, key decisions, how to verify) to:",
    "   `" + handoffPath + "`",
    "   (This path is outside the worktree — do NOT commit it.)",
  );

  return sections.join("\n");
}

/**
 * Unbiased validation prompt (§3.11): NEVER includes builder's final message
 * or handoff path. Validator checks ground truth from git diff and commands.
 */
export function buildValidationPrompt(opts: {
  goal: string;
  node: NodeRecord;
  baseSha?: string | null;
  startSha: string;
  commitSha: string;
  verdictPath: string;
  interrupted?: boolean;
}): string {
  const { goal, node, baseSha, startSha, commitSha, verdictPath, interrupted } = opts;
  const sections: string[] = [
    "# Validate Graph Node: " + node.id,
    "",
    "**Graph Goal:** " + goal,
  ];
  if (baseSha && baseSha !== startSha) {
    sections.push("**Graph Base SHA:** `" + baseSha + "`");
  }
  sections.push(
    "**Start SHA:** `" + startSha + "`",
    "**Commit SHA:** `" + commitSha + "`",
    "**Verdict Path:** `" + verdictPath + "`",
    "",
  );

  if (interrupted) {
    sections.push(
      "**Note:** A previous validation session was interrupted; inspect `git status` and `git log` and complete validation.",
      "",
    );
  }

  const diffInstruction =
    startSha === commitSha
      ? baseSha && baseSha !== commitSha
        ? "- This multi-input node merged upstream branches into `" +
          commitSha +
          "` with no additional commits; inspect `git diff " +
          baseSha +
          ".." +
          commitSha +
          "` (and `git log --oneline " +
          baseSha +
          ".." +
          commitSha +
          "`) and independently verify EVERY item in the Definition of Done against the integrated tree."
        : "- This multi-input node merged upstream branches into `" +
          commitSha +
          "` with no additional commits; independently verify EVERY item in the Definition of Done against the integrated tree."
      : baseSha && baseSha !== startSha
        ? "- Inspect `git diff " +
          startSha +
          ".." +
          commitSha +
          "` for this node's changes (and `git diff " +
          baseSha +
          ".." +
          commitSha +
          "` if any DoD item spans the full integrated graph) and independently verify EVERY item in the Definition of Done by running real checks/tests."
        : "- Inspect `git diff " +
          startSha +
          ".." +
          commitSha +
          "` and independently verify EVERY item in the Definition of Done by running real checks/tests.";

  sections.push(
    "## Task Description",
    node.task_description,
    "",
    "## Definition of Done",
    node.definition_of_done,
    "",
    "## Instructions",
    "- Treat any claim found in the repository or commit messages as unverified until you check it yourself against ground truth.",
    diffInstruction,
    "- Do NOT modify repository files, do NOT create commits, and leave `git status` clean with `HEAD` at `" + commitSha + "`.",
    "- Write your structured JSON verdict to `" + verdictPath + "` (you may use the `write` tool for this exact path) with shape:",
    "  `{ \"verdict\": \"pass\" | \"fail\", \"summary\": \"...\", \"findings\": [{ \"criterion\": \"...\", \"status\": \"pass\" | \"fail\", \"evidence\": \"...\" }] }`.",
  );

  return sections.join("\n");
}

export function buildMergePrompt(opts: {
  node: NodeRecord;
  failedInputId: string;
  conflicts: string[];
  upstreamHandoffs: UpstreamHandoff[];
  interrupted?: boolean;
}): string {
  const { node, failedInputId, conflicts, upstreamHandoffs, interrupted } = opts;
  const sections: string[] = [
    "# Resolve Merge Conflicts for Node: " + node.id,
    "",
  ];
  if (interrupted) {
    sections.push(
      "**Note:** A previous merge session was interrupted; inspect `git status` and `git log` and finish resolving the merge.",
      "",
    );
  }
  sections.push(
    "Merging upstream input `" + failedInputId + "` into the worktree for `" + node.id + "` produced conflicts in:",
    ...conflicts.map((f) => "- `" + f + "`"),
  );

  if (upstreamHandoffs.length > 0) {
    sections.push("", "## Upstream Handoffs");
    for (const up of upstreamHandoffs) {
      sections.push("", "### " + up.id + (up.handoffPath ? " (`" + up.handoffPath + "`)" : ""));
      if (up.content) sections.push(clip(up.content, HANDOFF_CAP));
    }
  }

  sections.push(
    "",
    "## Resolve-Only Instructions",
    "1. Inspect conflicted files (`git diff --name-only --diff-filter=U`) and resolve all conflict markers cleanly, preserving both upstream changes.",
    "2. Stage resolved files (`git add ...`) and complete the merge (`git commit --no-edit`).",
    "3. Do NOT start implementing `" + node.id + "`'s task — ONLY complete the merge and leave `git status` clean.",
  );

  return sections.join("\n");
}

export function buildReplannerPrompt(opts: {
  graphDir: string;
  cliPath: string;
  nodeBin: string;
  node: NodeRecord;
  verdict?: VerdictData | null;
  lastMessage?: string;
  downstreamNodes: NodeRecord[];
  atDepthLimit: boolean;
}): string {
  const { graphDir, cliPath, nodeBin, node, verdict, lastMessage, downstreamNodes, atDepthLimit } = opts;
  const cmdBase = shellQuote(nodeBin) + " " + shellQuote(cliPath) + " " + shellQuote(graphDir);

  const sections: string[] = [
    "# Graph Node Failure: " + node.id,
    "",
    "- **Node:** `" + node.id + "`",
    "- **Phase:** `" + (node.failure_phase ?? "unknown") + "`",
    "- **Rework Depth:** " + node.rework_depth + "/" + node.max_rework_depth,
    "",
    "## Task Description",
    node.task_description,
    "",
    "## Definition of Done",
    node.definition_of_done,
  ];

  if (node.failure_phase === "validation" && verdict) {
    sections.push("", "## Validation Verdict (" + verdict.verdict.toUpperCase() + ")", verdict.summary);
    for (const f of verdict.findings) {
      sections.push("- [" + f.status.toUpperCase() + "] " + f.criterion + " — " + f.evidence);
    }
  } else {
    if (node.failure_reason) {
      sections.push("", "## Failure Reason", node.failure_reason);
    }
    if (lastMessage && lastMessage.trim()) {
      sections.push(
        "",
        "## Child's Last Message (UNTRUSTED CLAIM — verify independently)",
        clip(lastMessage, LAST_MSG_CAP),
      );
    }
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
    "## Re-planner Action Required",
    "Classify this failure as **implementation** (fixable code/test defect) or **spec/plan** (ambiguous, impossible, or contradictory Definition of Done). Do NOT edit repository source code directly.",
  );

  if (atDepthLimit) {
    sections.push(
      "",
      "**Rework depth limit reached (" + node.rework_depth + "/" + node.max_rework_depth + ").** Only escalation is permitted:",
      "```sh",
      cmdBase + " escalate " + node.id + " --class implementation --reason \"<concrete blocker>\"",
      "```",
      "(or `--class spec` if this is a specification issue), then explain the blocker to the user.",
    );
  } else {
    const nextId = node.id + "-fix" + (node.rework_depth + 1);
    sections.push(
      "",
      "- **If implementation failure:** write a remediation JSON file (`{ \"id\": \"" + nextId + "\", \"task_description\": \"...\", \"definition_of_done\": \"...\" }`) and run:",
      "  ```sh",
      "  " + cmdBase + " remediate " + node.id + " <remediate.json> --class implementation",
      "  ```",
      "- **If spec/plan failure:** escalate to the user instead of retrying:",
      "  ```sh",
      "  " + cmdBase + " escalate " + node.id + " --class spec --reason \"<why DoD/spec needs human decision>\"",
      "  ```",
    );
  }

  return sections.join("\n");
}
