import type { GraphEvent } from "./events.ts";
import type { NodeRecord } from "./store.ts";

// Pure prompt builders for kickoff (planner), work, merge, unbiased validation,
// and failure reports (re-planner), plus strict verdict.json parsing.

const HANDOFF_CAP = 8_000;
const LAST_MSG_CAP = 4_000;
const PREV_MSG_CAP = 1_500;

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
  /** `unverified`: not checked (out of time, environment unavailable), as opposed to checked and wrong. */
  status: "pass" | "fail" | "unverified";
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
    if (f.status !== "pass" && f.status !== "fail" && f.status !== "unverified") return null;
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

/** Environment every node session gets: plan, scratch space, cleanup hook, allowed side effects. */
export interface NodeContext {
  planPath?: string;
  scratchDir?: string;
  cleanupPath?: string;
  allowedSideEffects?: string | null;
  /** The session's time budget (graph `node_timeout_min`). */
  timeBudgetMin?: number;
}

function contextSection(ctx: NodeContext | undefined): string[] {
  if (!ctx) return [];
  const lines: string[] = [];
  if (ctx.planPath) lines.push("- **Plan:** `" + ctx.planPath + "` (read it for the overall Goal, Scope and Decisions).");
  if (ctx.scratchDir) {
    lines.push("- **Scratch directory:** `" + ctx.scratchDir + "` — put temporary scripts, screenshots and logs here, never in the worktree.");
  }
  if (ctx.cleanupPath) {
    lines.push(
      "- **Cleanup hook:** for every process, emulator, port mapping or server you start, append the shell command that stops it to `" +
        ctx.cleanupPath + "`. The harness runs that file when your session ends, even if you are stopped early.",
    );
  }
  lines.push(
    "- **Long commands:** give every `bash` call that runs tests, builds or servers a `timeout`, and wrap test runs in `timeout <seconds>` so a hang ends instead of eating your time budget. Never search from `/` or `$HOME` (`find /`, `rg ~`): look in the worktree and its `node_modules`, or ask the package manager.",
  );
  if (ctx.timeBudgetMin) {
    const cap = Math.max(5, Math.floor(ctx.timeBudgetMin / 6));
    lines.push(
      "- **Time budget:** this session is stopped after " + ctx.timeBudgetMin + " minutes. No single foreground command may run longer than " + cap +
        " minutes: start anything slower (image builds, `make up`, full end-to-end runs) in the background with its output in a log under the scratch directory (`nohup <cmd> > <log> 2>&1 &`, plus its stop command in the cleanup hook), then check the log with short calls so you can react to a failure early.",
    );
  }
  lines.push(
    "- **Allowed external side effects:** " +
      (ctx.allowedSideEffects && ctx.allowedSideEffects.trim()
        ? ctx.allowedSideEffects.trim()
        : "none declared. Do not create, change or delete anything in remote systems (accounts, data, cloud resources)."),
  );
  return ["", "## Environment", ...lines];
}

function interruptedNote(kind: string, previousMessage: string | undefined, sessionFile?: string): string[] {
  const lines = [
    "**Note:** A previous " + (kind ? kind + " " : "") + "session was interrupted; inspect `git status` and `git log` and continue.",
  ];
  if (sessionFile) {
    lines.push("Its transcript is `" + sessionFile + "` (JSON lines); read its tail if you need what it had already found out.");
  }
  if (previousMessage && previousMessage.trim()) {
    lines.push(
      "",
      "Last message of the interrupted session (unverified; check it against the worktree):",
      "> " + clip(previousMessage, PREV_MSG_CAP).split("\n").join("\n> "),
    );
  }
  lines.push("");
  return lines;
}

export function buildKickoffPrompt(opts: {
  graphDir: string;
  cliPath: string;
  skillPath: string;
  nodeBin: string;
  goal: string;
  availableAgents: string[];
  /** plan.md was supplied with `/graph --plan`; skip brainstorming. */
  planProvided?: boolean;
  /** Settings of the repo's most recent earlier graph, offered as defaults. */
  previousSettings?: { graphId: string; settings: Record<string, unknown> };
  /** Existing files the goal mentions as `@path`. */
  referencedDocs?: string[];
}): string {
  const cliCmd = shellQuote(opts.nodeBin) + " " + shellQuote(opts.cliPath) + " " + shellQuote(opts.graphDir);
  const planPath = opts.graphDir + "/plan.md";
  const draftPath = opts.graphDir + "/graph.draft.json";
  const previous = opts.previousSettings
    ? [
      "   - The previous graph `" + opts.previousSettings.graphId + "` used these `settings`; reuse them (especially `worktree_setup`) unless this plan needs different ones:",
      "     `" + JSON.stringify(opts.previousSettings.settings) + "`",
    ]
    : [];

  if (opts.planProvided) {
    return [
      "# Graph Planning Session",
      "",
      "**Goal:** " + opts.goal,
      "**Graph directory:** `" + opts.graphDir + "`",
      "**Plan (already written):** `" + planPath + "`",
      "",
      "The plan was supplied by the user. Do NOT brainstorm and do NOT rewrite it unless it lacks a checkable `## Definition of Done`; in that case ask the user only for what is missing.",
      "",
      "## Workflow",
      "1. Read `" + planPath + "`.",
      "2. Read `" + opts.skillPath + "` for the Graph CLI reference and DAG sizing rules.",
      "   - Available agents: " + [...opts.availableAgents].sort().join(", "),
      ...previous,
      "3. Write `" + draftPath + "` and apply + validate it:",
      "   ```sh",
      "   " + cliCmd + " apply " + shellQuote(draftPath),
      "   " + cliCmd + " validate",
      "   " + cliCmd + " render",
      "   ```",
      "   Fix any validation errors reported by `validate`.",
      "   List in `settings.baseline_checks` every lint, typecheck and test command a node's Definition of Done requires to exit 0; `/graph-start` runs them on the base commit and refuses to start while one fails.",
      "   Then review the draft against the skill's pre-start checklist (section 3) and fix what it turns up.",
      "   Then ask the user, in ONE message, the standing questions the plan leaves open (skill section 3, \"Standing decisions\") and record the answers under `## Decisions` in `plan.md`. Once the graph runs you settle blockers from them without asking.",
      "4. Show the `render` topology output to the user and tell them to run `/graph-start` when ready to execute.",
      "",
      "Do NOT write implementation code.",
    ].join("\n");
  }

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
    opts.referencedDocs && opts.referencedDocs.length > 0
      ? "1. The goal references " + opts.referencedDocs.map((d) => "`" + d + "`").join(", ") + ". Read them first. If they already settle the design and a checkable Definition of Done, do NOT brainstorm and do NOT ask about scope: the user refined them before calling you. Cover everything they describe, decide what they leave to judgement yourself, record each such call under `## Decisions`, and base `" + planPath + "` on them; the only questions before the draft are ones where the documents contradict themselves or the environment makes an item impossible. Otherwise load and follow the `brainstorming` skill for what they leave open (honoring the two overrides above)."
      : "1. Load and follow the `brainstorming` skill to resolve ambiguities and agree an explicit, testable Definition of Done with the user (honoring the two overrides above).",
    "2. Write `" + planPath + "` with these exact fixed sections (describe WHAT is built and HOW it is accepted — no graph topology, agents, or models):",
    "   - `## Goal`",
    "   - `## Scope` (In scope / Out of scope)",
    "   - `## Decisions`",
    "   - `## Definition of Done` (checkable items)",
    "   - `## Review at Merge` (only if needed: criteria only the user can judge, such as look and feel or wording; no node checks them, the user sees the list before `/graph-merge`)",
    "3. Read `" + opts.skillPath + "` for the Graph CLI reference and DAG sizing rules.",
    "   - Available agents: " + [...opts.availableAgents].sort().join(", "),
    ...previous,
    "4. Write `" + draftPath + "` and apply + validate it:",
    "   ```sh",
    "   " + cliCmd + " apply " + shellQuote(draftPath),
    "   " + cliCmd + " validate",
    "   " + cliCmd + " render",
    "   ```",
    "   Fix any validation errors reported by `validate`.",
    "   List in `settings.baseline_checks` every lint, typecheck and test command a node's Definition of Done requires to exit 0; `/graph-start` runs them on the base commit and refuses to start while one fails.",
    "   Then review the draft against the skill's pre-start checklist (section 3) and fix what it turns up.",
    "   Then ask the user, in ONE message, the standing questions the plan leaves open (skill section 3, \"Standing decisions\") and record the answers under `## Decisions` in `plan.md`. Once the graph runs you settle blockers from them without asking.",
    "5. Show the `render` topology output to the user and tell them to run `/graph-start` when ready to execute.",
    "",
    "**Reminder of overrides:** Write ONLY to `" + planPath + "` and stop after building & validating the graph — do NOT write under `docs/`, do NOT run an implementation-plan skill, and do NOT write implementation code.",
  ].join("\n");
}

export function buildWorkPrompt(opts: {
  goal: string;
  node: NodeRecord;
  handoffPath: string;
  blockedPath?: string;
  upstreamHandoffs: UpstreamHandoff[];
  priorAttempt?: PriorAttemptContext;
  interrupted?: boolean;
  previousMessage?: string;
  previousSessionFile?: string;
  context?: NodeContext;
}): string {
  const { goal, node, handoffPath, blockedPath, upstreamHandoffs, priorAttempt, interrupted } = opts;
  const sections: string[] = [
    "# Graph Node: " + node.id,
    "",
    "**Graph Goal:** " + goal,
    "",
  ];

  if (interrupted) {
    sections.push(...interruptedNote("", opts.previousMessage, opts.previousSessionFile));
  }

  sections.push(
    "## Task Description",
    node.task_description,
    "",
    "## Definition of Done",
    node.definition_of_done,
  );

  sections.push(...contextSection(opts.context));

  if (upstreamHandoffs.length > 0) {
    sections.push("", "## Upstream Nodes");
    for (const up of upstreamHandoffs) {
      const meta: string[] = [];
      if (up.commitSha) meta.push("commit `" + up.commitSha + "`");
      if (up.handoffPath) meta.push(upstreamNoteLabel(up.handoffPath) + " `" + up.handoffPath + "`");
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
  if (blockedPath) {
    sections.push(
      "3. If the task cannot be done as specified (the plan or Definition of Done contradicts what you verified, or a required external resource or decision is missing), do not work around it: write the blocker and the evidence to `" +
        blockedPath + "`, commit what you have, and end your turn. The planner then settles it instead of the node going to a doomed validation.",
    );
  }

  return sections.join("\n");
}

function upstreamNoteLabel(path: string): string {
  return path.endsWith("findings.md") ? "findings" : "handoff";
}

/** Read-only research node: answers questions in findings.md; no commit, no validator. */
export function buildResearchPrompt(opts: {
  goal: string;
  node: NodeRecord;
  findingsPath: string;
  blockedPath?: string;
  upstreamHandoffs: UpstreamHandoff[];
  interrupted?: boolean;
  previousMessage?: string;
  context?: NodeContext;
}): string {
  const { goal, node, findingsPath, blockedPath, upstreamHandoffs } = opts;
  const sections: string[] = ["# Research Node: " + node.id, "", "**Graph Goal:** " + goal, ""];

  if (opts.interrupted) {
    sections.push("**Note:** A previous research session was interrupted; read `" + findingsPath + "` if it exists and continue from it.");
    if (opts.previousMessage && opts.previousMessage.trim()) {
      sections.push(
        "",
        "Last message of the interrupted session (unverified):",
        "> " + clip(opts.previousMessage, PREV_MSG_CAP).split("\n").join("\n> "),
      );
    }
    sections.push("");
  }

  sections.push(
    "## Questions",
    node.task_description,
    "",
    "## What the Findings Must Answer",
    node.definition_of_done,
    ...contextSection(opts.context),
  );

  if (upstreamHandoffs.length > 0) {
    sections.push("", "## Upstream Nodes");
    for (const up of upstreamHandoffs) {
      sections.push("", "### " + up.id + (up.handoffPath ? " (" + upstreamNoteLabel(up.handoffPath) + " `" + up.handoffPath + "`)" : ""));
      if (up.content) sections.push(clip(up.content, HANDOFF_CAP));
    }
  }

  sections.push(
    "",
    "## Rules",
    "- This node is read-only: do not edit, create or commit files in the worktree. The harness discards the worktree when you finish. Clone libraries and write scripts in the scratch directory.",
    "- No validator checks your work; the nodes that depend on this one build on it. Cite every claim: repo paths in backticks relative to the repository root (optionally with `:line`), and URLs for anything from the web. Prefer primary sources (official docs, source code, changelogs) and note versions.",
    "- Separate what you verified from what you infer, and list what you could not find or confirm.",
    "",
    "## Completion Requirements",
    "1. Write your findings to `" + findingsPath + "` with an answer for every item above, followed by a `## Sources` section listing the URLs and repo paths you used. The harness checks that the file is non-empty, has `## Sources`, and that every backticked repo path exists.",
  );
  if (blockedPath) {
    sections.push(
      "2. If the questions cannot be answered as asked (they rest on a wrong premise, or need access or a decision you do not have), write the blocker and the evidence to `" +
        blockedPath + "` and end your turn.",
    );
  }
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
  previousMessage?: string;
  previousSessionFile?: string;
  /** Verdict of an earlier validator of this commit that left criteria unverified. */
  partialVerdict?: VerdictData | null;
  context?: NodeContext;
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
    sections.push(...interruptedNote("validation", opts.previousMessage, opts.previousSessionFile));
  }

  const partial = opts.partialVerdict;
  if (partial) {
    const done = partial.findings.filter((f) => f.status === "pass");
    const open = partial.findings.filter((f) => f.status !== "pass");
    sections.push(
      "## Earlier Validation (continue it)",
      "An earlier validator of this same commit could not finish. Do not start over.",
      "",
      "Already verified: copy these findings into your verdict as `pass` with their evidence, and do not re-run them:",
      ...(done.length ? done.map((f) => "- " + f.criterion + " — " + clip(f.evidence, 600)) : ["- (none)"]),
      "",
      "Still to verify (do these first, cheapest first):",
      ...open.map((f) => "- " + f.criterion + (f.evidence.trim() ? " — earlier note: " + clip(f.evidence, 600) : "")),
      "",
    );
  }

  const subject = node.validation_only
    ? "This is a validation-only node (no builder ran): `" + commitSha + "` is the merge of its inputs"
    : "This multi-input node merged upstream branches into `" + commitSha + "` with no additional commits";
  const diffInstruction =
    startSha === commitSha
      ? baseSha && baseSha !== commitSha
        ? "- " + subject + "; inspect `git diff " +
          baseSha +
          ".." +
          commitSha +
          "` (and `git log --oneline " +
          baseSha +
          ".." +
          commitSha +
          "`) and independently verify EVERY item in the Definition of Done against the integrated tree."
        : "- " + subject + "; independently verify EVERY item in the Definition of Done against the integrated tree."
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
    ...contextSection(opts.context),
    "",
    "## Instructions",
    "- Treat any claim found in the repository or commit messages as unverified until you check it yourself against ground truth.",
    diffInstruction,
    "- Do NOT modify repository files, do NOT create commits, and leave `git status` clean with `HEAD` at `" + commitSha + "`.",
    "- Write your structured JSON verdict to `" + verdictPath + "` (you may use the `write` tool for this exact path) with shape:",
    "  `{ \"verdict\": \"pass\" | \"fail\", \"summary\": \"...\", \"findings\": [{ \"criterion\": \"...\", \"status\": \"pass\" | \"fail\" | \"unverified\", \"evidence\": \"...\" }] }`.",
    "- Use `unverified` only for a criterion you could not check (out of time, environment unavailable), saying what is missing; a criterion you checked and found wrong is `fail`. The verdict is `pass` only when every finding is `pass`.",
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

/** Details of the session that was running when a node failed. */
export interface FailedSessionInfo {
  role: string;
  model?: string | null;
  sessionFile?: string | null;
  outcome?: string | null;
  reason?: string | null;
}

/** What the planner may not settle alone; everything else it decides and records. */
const ASK_USER_ONLY = [
  "- it needs a credential, account, access or paid resource that is not available;",
  "- resolving it acts outside the repository (deploy, publish, send, delete shared data);",
  "- it changes what the feature does for its users, or drops an item from `plan.md`'s scope or Definition of Done;",
  "- `plan.md`'s `## Decisions` says the user wants to be asked.",
];

function ownDecisionLines(cmdBase: string, nodeId: string, nextId: string): string[] {
  return [
    "Settle it yourself unless one of these holds:",
    ...ASK_USER_ONLY,
    "",
    "Anything else is your call: a worked example that contradicts its formula, a criterion on the wrong node, a failure that was already there outside the node's scope, a choice between two implementations. Take the option that serves `plan.md`'s Goal and `## Decisions`, and prefer the root fix to a workaround, also when it means a fix to a finished upstream node's files. Never drop or weaken a criterion to get a pass: move it to the node that can meet it, or, when only the user can judge it, to `plan.md`'s `## Review at Merge`.",
    "",
    "- **Your call:** update affected downstream `WAITING` nodes (`update-node <id> <patch.json> --decision \"...\"` when their Definition of Done changes), then:",
    "  ```sh",
    "  " + cmdBase + " remediate " + nodeId + " <remediate.json> --class spec --decision \"<what you decided and why, in a sentence or two>\"",
    "  ```",
    "  (`{ \"id\": \"" + nextId + "\", \"task_description\": \"...\", \"definition_of_done\": \"...\" }`.) The decision is shown to the user before `/graph-merge`; do not stop to ask.",
    "- **The user's call:** pause this branch and ask, giving your recommendation:",
    "  ```sh",
    "  " + cmdBase + " escalate " + nodeId + " --class spec --reason \"<what the user must decide>\"",
    "  ```",
  ];
}

export function buildReplannerPrompt(opts: {
  graphDir: string;
  cliPath: string;
  nodeBin: string;
  node: NodeRecord;
  verdict?: VerdictData | null;
  lastMessage?: string;
  lastSession?: FailedSessionInfo;
  downstreamNodes: NodeRecord[];
  atDepthLimit: boolean;
}): string {
  const { graphDir, cliPath, nodeBin, node, verdict, lastMessage, downstreamNodes, atDepthLimit } = opts;
  const cmdBase = shellQuote(nodeBin) + " " + shellQuote(cliPath) + " " + shellQuote(graphDir);

  if (node.state === "NEEDS_HUMAN" && node.failure_phase === "blocked") {
    return [
      "# Graph Node Blocked: " + node.id,
      "",
      "The builder of `" + node.id + "` stopped and reported a spec-level blocker. The node is `NEEDS_HUMAN`; only its downstream branch is paused.",
      "",
      "## Blocker (builder's claim — verify before acting)",
      clip(node.failure_reason ?? "(empty)", LAST_MSG_CAP),
      ...(node.commit_sha ? ["", "Work so far is committed at `" + node.commit_sha + "`."] : []),
      "",
      "## Action Required",
      "1. Check the claim against the repository or the live system yourself.",
      "2. Explain the blocker to the user and agree a resolution (change the plan, the DoD, or the environment).",
      "3. Update affected downstream `WAITING` nodes with `update-node` if requirements changed, then unblock this branch:",
      "   ```sh",
      "   " + cmdBase + " remediate " + node.id + " <remediate.json> --class spec --human",
      "   ```",
      ...(node.commit_sha
        ? [
          "   If the user decides the committed work is acceptable as it stands, record that instead (no new node, no validator run):",
          "   ```sh",
          "   " + cmdBase + " accept " + node.id + " --reason \"<the user's decision>\"",
          "   ```",
        ]
        : []),
    ].join("\n");
  }

  if (node.failure_phase === "blocked") {
    return [
      "# Graph Node Blocked: " + node.id,
      "",
      "The builder of `" + node.id + "` stopped and reported that the task cannot be done as specified. Its downstream branch waits until you resolve it.",
      "",
      "## Blocker (builder's claim — verify before acting)",
      clip(node.failure_reason ?? "(empty)", LAST_MSG_CAP),
      ...(node.commit_sha ? ["", "Work so far is committed at `" + node.commit_sha + "`; a remediation node starts from it."] : []),
      ...(downstreamNodes.length > 0
        ? ["", "## Downstream WAITING Nodes", ...downstreamNodes.map((d) => "- `" + d.id + "` (inputs: " + d.input_node_ids.join(", ") + ")")]
        : []),
      "",
      "## Action Required",
      "Check the claim against the repository or the live system yourself. Do NOT edit repository source code directly.",
      "",
      ...(atDepthLimit
        ? [
          "**Rework depth limit reached (" + node.rework_depth + "/" + node.max_rework_depth + ").** Only escalation is permitted:",
          "```sh",
          cmdBase + " escalate " + node.id + " --class spec --reason \"<concrete blocker>\"",
          "```",
          "then explain the blocker to the user with your recommendation.",
        ]
        : ownDecisionLines(cmdBase, node.id, node.id + "-fix" + (node.rework_depth + 1))),
    ].join("\n");
  }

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
    if (opts.lastSession || node.commit_sha) {
      const s = opts.lastSession;
      sections.push("", "## Last Session");
      if (s) {
        sections.push("- **Role:** `" + s.role + "`" + (s.outcome ? " (outcome `" + s.outcome + "`)" : ""));
        if (s.model) sections.push("- **Model:** `" + s.model + "`");
        if (s.reason) sections.push("- **Reason:** " + s.reason);
        if (s.sessionFile) sections.push("- **Session file:** `" + s.sessionFile + "`");
      }
      if (node.commit_sha) {
        const committed = node.failed_from === "VALIDATING" || (node.start_sha && node.commit_sha !== node.start_sha);
        sections.push(
          "- **Commit:** `" + node.commit_sha + "`" +
            (committed ? (node.failed_from === "VALIDATING" ? " (work already committed and awaiting validation)" : " (work already committed)") : ""),
        );
      }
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

  if (node.failure_phase === "crash") {
    sections.push(
      "",
      "**This is a `crash`-phase failure.** If the cause is infrastructure (provider/model error, timeout, pane crash) rather than a defect, retry the node where it failed. This creates no node and does not consume rework depth; pass a different model if the current one is failing:",
      "```sh",
      cmdBase + " retry " + node.id + " [--work-model <provider/id>] [--validator-model <provider/id>]",
      "```",
    );
  }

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
      "- **If spec/plan failure:** do not send a builder at the same Definition of Done again.",
      "",
      ...ownDecisionLines(cmdBase, node.id, nextId),
    );
  }

  return sections.join("\n");
}

/**
 * What the user reads before merging a graph: decisions the planner took without
 * them, nodes accepted as they stood, and `plan.md`'s `## Review at Merge` items.
 * Empty when there is nothing to review.
 */
export function buildMergeReview(events: GraphEvent[], planText: string | null): string {
  const lines: string[] = [];
  const decisions = events.filter((e) => e.type === "decision");
  if (decisions.length > 0) {
    lines.push("## Decisions taken during the run", ...decisions.map((e) => "- `" + e.node + "`: " + String(e.decision)));
  }
  const accepted = events.filter((e) => e.type === "accepted");
  if (accepted.length > 0) {
    if (lines.length) lines.push("");
    lines.push("## Nodes accepted without validation", ...accepted.map((e) => "- `" + e.node + "`: " + String(e.reason)));
  }
  const review = /^## Review at Merge[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(planText ?? "")?.[1].trim();
  if (review) {
    if (lines.length) lines.push("");
    lines.push("## Review at Merge (from plan.md)", review);
  }
  return lines.join("\n");
}

/** Steer sent when a session has used most of its time budget. */
/**
 * User-facing report for a graph that cannot advance. Nodes in `reportedNow`
 * already got a full failure report in this harness run, so only their state is listed.
 */
export function buildStalledReport(opts: {
  graphId: string;
  graphDir: string;
  cliPath: string;
  nodeBin: string;
  blockers: NodeRecord[];
  reportedNow: ReadonlySet<string>;
}): string {
  const cmdBase = shellQuote(opts.nodeBin) + " " + shellQuote(opts.cliPath) + " " + shellQuote(opts.graphDir);
  const lines: string[] = [
    "# Graph " + opts.graphId + " is stalled",
    "",
    "Nothing can run until these nodes are resolved; everything downstream of them is paused.",
  ];
  for (const node of opts.blockers) {
    lines.push("", "## `" + node.id + "` — " + node.state + " (" + (node.failure_phase ?? "unknown") + ")");
    if (opts.reportedNow.has(node.id)) {
      lines.push("Reported above.");
      continue;
    }
    lines.push(clip(node.failure_reason ?? "(no reason recorded)", LAST_MSG_CAP));
    if (node.verdict_path && node.failure_phase === "validation") lines.push("", "Verdict: `" + node.verdict_path + "`");
    lines.push(
      "",
      node.state === "NEEDS_HUMAN"
        ? "To resume: agree a resolution, then `" + cmdBase + " remediate " + node.id + " <remediate.json> --class <spec|implementation> --human`" +
          (node.commit_sha ? ", or `accept " + node.id + " --reason \"<decision>\"` to take its commit as it stands." : ".")
        : "To resume: `" + cmdBase + " remediate " + node.id + " <remediate.json> --class implementation`, `retry " + node.id + "` (infrastructure failure) or `escalate " + node.id + "`.",
    );
  }
  return lines.join("\n");
}

export function buildTimeWarning(opts: {
  role: string;
  minutesLeft: number;
  handoffPath?: string | null;
  verdictPath?: string | null;
}): string {
  const left = Math.max(1, Math.round(opts.minutesLeft));
  const head = "About " + left + " minute" + (left === 1 ? "" : "s") + " remain before this session is stopped. ";
  if (opts.role === "validation") {
    return head +
      "Stop starting new checks. Write the verdict now to `" + (opts.verdictPath ?? "verdict.json") +
      "`: mark every criterion you could not verify `unverified` with what is missing, then end your turn.";
  }
  if (opts.role === "merge") {
    return head + "Finish resolving the merge, commit it, leave `git status` clean, and end your turn.";
  }
  if (opts.role === "research") {
    return head +
      "Stop researching. Write what you have to `" + (opts.handoffPath ?? "findings.md") +
      "` with its `## Sources` section, list the questions still open, and end your turn.";
  }
  return head +
    "Wrap up: commit what you have (`git status` must be clean), write the handoff note to `" +
    (opts.handoffPath ?? "handoff.md") + "` saying what is done and what is not, and end your turn.";
}
