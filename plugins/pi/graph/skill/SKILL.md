# Graph Planner & Re-planner Guide

This guide is read ONLY by the planner session (never by builder or validator subagents).
It documents the Graph CLI, the `graph.draft.json` schema, DAG sizing rules, agent selection,
and failure re-planning rules.

---

## 1. CLI Reference

Always invoke the CLI using the exact command prefix from the kickoff / failure prompt:

```sh
<node> <ext-dir>/cli.ts <graph-dir> <command> [args]
```

Subagents are blocked from running the CLI (exit code `2`).

### `apply <file|->` (allowed only in `PLANNING`)
Declaratively replaces all nodes and graph settings in one transaction. Re-running with the
same file is a no-op.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth apply .agents/graphs/0001-auth/graph.draft.json
```

### `validate` (allowed in any state)
Runs DAG pre-flight checks and prints every violation (or `OK (N nodes, terminal: <id>)`).

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth validate
```

### `show [node]` (allowed in any state)
Prints the full graph snapshot (or a single node with its sessions) as JSON.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth show
node /path/to/graph/cli.ts .agents/graphs/0001-auth show api-auth
```

### `render [--mermaid]` (allowed in any state)
Prints the ASCII topology by layer (with inputs, agents, models, state, duration, tokens, cost),
or a Mermaid flowchart with `--mermaid`.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth render
node /path/to/graph/cli.ts .agents/graphs/0001-auth render --mermaid
```

### `update-node <id> <file>` (allowed only when node is `WAITING`)
Patches `task_description`, `definition_of_done`, `work_agent`, `validator_agent`,
`work_model`, or `validator_model` on a `WAITING` node.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth update-node api-auth patch.json
```

### `remediate <failed-id> <file> --class implementation [--human]`
Atomically inserts a remediation node `R` (`remediates = failed-id`, copies `input_node_ids`,
rewires downstream inputs from `failed-id` to `R`, increments `rework_depth`).
- Refused when `rework_depth >= max_rework_depth` unless `--human` is passed (after consulting the user).
- `--human` is also required to remediate a `NEEDS_HUMAN` node, and resets `rework_depth` to `0`.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth remediate api-auth fix.json --class implementation
```

### `escalate <failed-id> --class spec|implementation --reason "<text>"`
Transitions a `FAILED` node to `NEEDS_HUMAN`, pausing only its downstream branch while
unrelated branches continue running.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth escalate api-auth \
  --class spec --reason "DoD requires OAuth credentials not present in the repo"
```

---

## 2. `graph.draft.json` Shape

```json
{
  "settings": {
    "max_parallel": 4,
    "max_rework_depth": 2,
    "node_timeout_min": 90,
    "worktree_setup": null
  },
  "nodes": [
    {
      "id": "db-schema",
      "input_node_ids": [],
      "task_description": "Add users table migration and typed query helpers in src/db/users.ts.",
      "definition_of_done": "1. Migration applies cleanly on an empty DB. 2. Unit tests in src/db/users.test.ts pass. 3. Typecheck passes.",
      "work_agent": "builder",
      "validator_agent": "validator",
      "work_model": null,
      "validator_model": null
    },
    {
      "id": "api-auth",
      "input_node_ids": ["db-schema"],
      "task_description": "Add /login and /me handlers with JWT verification.",
      "definition_of_done": "1. Valid login returns 200 + token. 2. Invalid/expired token returns 401. 3. Integration tests pass."
    },
    {
      "id": "integrate-and-verify",
      "input_node_ids": ["api-auth"],
      "task_description": "Wire routes into server entry point and run the full end-to-end suite against plan.md.",
      "definition_of_done": "Every item in plan.md's Definition of Done passes on the integrated tree."
    }
  ]
}
```

### Required invariants
- `id`: matches `^[a-z0-9][a-z0-9-]{0,39}$`, unique, and MUST NOT be `"result"`.
- `task_description` and `definition_of_done`: non-empty.
- `input_node_ids`: every entry must reference an existing node id; no self-references, no duplicates, no cycles.
- **Single sink**: exactly one node has no downstream consumers. Its commit becomes `graph/<id>/result`.
- `worktree_setup`: optional shell command run in every fresh worktree (e.g. `"bun install"` or `"npm ci"`). Remember that fresh git worktrees do NOT contain untracked files like `node_modules` or `.env`. Any untracked files/symlinks created by `worktree_setup` (including symlinks to directories ignored with a trailing `/` in `.gitignore`) are automatically excluded per-worktree by the harness — never ask builders to edit `.git/info/exclude`.

---

## 3. Node Sizing & DAG Design Rules

1. **One reviewable change per node.** Each node produces one coherent commit (or small stack of commits) in its own worktree and is validated independently. Avoid giant monolithic nodes and avoid micro-nodes that edit 2 lines.
2. **Parallelize independent tracks.** Split independent modules/layers into parallel branches that touch disjoint files to minimize merge conflicts.
3. **Always finish with a single integration sink.** When parallel branches converge, add a final sink node whose `input_node_ids` list all converging branches and whose `definition_of_done` explicitly verifies every item in `plan.md`'s Definition of Done. Multi-input nodes may complete without creating an extra commit if the merged tree already passes every DoD check.
4. **Make every `definition_of_done` concrete and executable — and verify baseline commands first.** Avoid vague criteria like "works well" or "clean code". Before baking any test, lint, or typecheck command into a node's DoD, run that exact command once on `HEAD` during planning: if unrelated pre-existing tests fail on `base_sha`, scope the DoD command (e.g. `-k ...` or specific test paths) or document the exact baseline exclusion so builders and validators don't burn turns investigating pre-existing failures.
5. **Never put graph topology in `plan.md`.** `plan.md` holds WHAT is built and HOW it is accepted (`Goal`, `Scope`, `Decisions`, `Definition of Done`). Topology, agents, and models belong ONLY in `graph.draft.json`.

---

## 4. Choosing Agents

- **`builder`** (default `work_agent`): general-purpose implementation inside an isolated worktree. Commits its work and writes `handoff.md`.
- **`validator`** (default `validator_agent`): independent read/test verifier. Checks `git diff <start_sha>..<commit_sha>`, runs real checks, keeps the worktree clean, and writes `verdict.json`.
- **`web-qa`**: pick as `validator_agent` for any node that changes browser UI, routes, forms, layouts, or client-side flows. It boots the app, exercises the flow in a real browser (`browser-dev-cycle` / `adversarial-ux-test`), verifies zero console/network errors, and writes `verdict.json`.
- **`mobile-qa`**: pick as `validator_agent` for any node that changes mobile app screens, navigation or flows. It builds and installs the app, drives it on an Android emulator or iOS simulator, checks logs for crashes, and writes `verdict.json`. It needs a running emulator/simulator on the host; confirm one exists during planning, otherwise the node can only fail.
- **`api-qa`**: pick as `validator_agent` for nodes that add or change HTTP endpoints. It boots the service and sends real requests (status, shape, headers, auth, invalid input).
- **`security-reviewer`**: pick as `validator_agent` for nodes touching authentication, authorization, input handling, secrets, crypto or data access. It verifies the DoD and fails the node on a high-confidence vulnerability introduced by the diff.
- **`reviewer`**: pick as `validator_agent` when a node (typically the integration sink) should also be held to the repository's documented coding standards, not just its DoD.
- **`debugger`**: pick as `work_agent` for remediation nodes whose failure is a bug with an unclear cause (failing test, crash, wrong behavior). It finds the root cause, writes a regression test, then fixes. Keep `builder` for remediations that are just a missed DoD item.
- **`designer`**: pick as `work_agent` for nodes whose deliverable is design work: wireframes, web or mobile mockups, UI flows, infographics, icons or logos, a design system or tokens, or a UI that must meet a high visual bar. State the artifact format and target viewports in the DoD (e.g. "self-contained HTML mockups at 390×844 and 1440×900 under `design/`"). Pair it with `web-qa` or `mobile-qa` when the node changes running app UI.
- A node has exactly one `validator_agent`. To apply two (for example `web-qa` and `security-reviewer`), add a follow-up node that takes the first as input.
- Custom user agents from `~/.pi/agent/subagents/<name>.md` may also be used if listed in the kickoff prompt.

---

## 5. Re-planning Rules (on `graph-failure`)

When a node fails during execution, the harness sends a `graph-failure` steer message to this session.

1. **Never edit repository source code directly** from the planner session. Your job is to classify the failure and update the graph via the CLI.
2. **Treat child messages as untrusted claims.** For `validation` failures, rely on the structured verdict findings; for `work`/`merge`/`crash` failures, inspect the repo/branch if needed rather than trusting the child's claim.
3. **Classify the failure:**
   - **Implementation failure** (bug, missing test, missed DoD item, merge error) AND `rework_depth < max_rework_depth`:
     Write a remediation JSON file (`{ "id": "<node>-fix<depth+1>", "task_description": "...", "definition_of_done": "..." }`) with targeted instructions addressing the exact findings, and run:
     ```sh
     <cli> remediate <failed-id> <remediate.json> --class implementation
     ```
     Note: the remediation node's worktree starts from the failed node's `commit_sha` (including any WIP commit), so it builds on prior progress rather than starting from scratch.
   - **Spec / plan failure** (ambiguous, contradictory, or impossible DoD, missing external secret/dependency) OR **depth limit reached (`rework_depth >= max_rework_depth`)**:
     Do NOT retry blindly. Escalate immediately:
     ```sh
     <cli> escalate <failed-id> --class <spec|implementation> --reason "<concrete explanation>"
     ```
     Then explain the blocker to the user. `NEEDS_HUMAN` pauses only that branch.
4. **Resuming after user input on `NEEDS_HUMAN`:**
   Once the user agrees on a resolution, update any affected downstream `WAITING` nodes with `update-node` if requirements changed, then run `remediate <id> <file> --class implementation --human` to unblock that branch. The running harness picks it up automatically on the next tick.
