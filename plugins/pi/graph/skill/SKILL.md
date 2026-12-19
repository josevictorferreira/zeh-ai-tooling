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
`work_model`, or `validator_model` on a `WAITING` node. Once the graph has started, a changed
`definition_of_done` needs `--decision "<what changed and why>"`; it is logged and shown to the
user before `/graph-merge`.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth update-node api-auth patch.json
```

### `remediate <failed-id> <file> --class implementation [--human]`
Atomically inserts a remediation node `R` (`remediates = failed-id`, copies `input_node_ids`,
rewires downstream inputs from `failed-id` to `R`, increments `rework_depth`).
- Refused when `rework_depth >= max_rework_depth` unless `--human` is passed (after consulting the user).
- `--human` is also required to remediate a `NEEDS_HUMAN` node, and resets `rework_depth` to `0`.
- `--decision "<text>"` is required, unless `--human` is passed, when the failed node is a builder
  blocker (phase `blocked`) or `--class spec` is given: you are settling a plan question without the
  user, so say what you decided and why. It is logged and shown to the user before `/graph-merge`.
- The file takes `id`, `task_description`, `definition_of_done` and, optionally, `work_agent`,
  `validator_agent`, `work_model` and `validator_model`; each one left out is copied from the failed node.
  It may also set `"validation_only": true` (default `false`, even when the failed node was validation-only):
  use it when nothing needs fixing and only the check must run again, e.g. the user changed the DoD
  after a spec failure. Leave it out when code has to change, so a builder runs first.
  A builder fix for a failed validation-only check replaces that check downstream, so the check would
  never run again: the CLI keeps the check's `validator_agent` (it refuses another one) and appends the
  check's Definition of Done to the fix's. Write the fix's own DoD for the defect only.
  Name the remediation after the original node, not the previous fix: `p3-fix1`, `p3-fix2`, not `p3-fix1-fix2`.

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

### `retry <failed-id> [--work-model M] [--validator-model M]` (node `FAILED` with `failure_phase = crash`)
Puts a node that failed for an infrastructure reason (provider/model error, timeout, pane crash)
back where it failed: `VALIDATING` if it failed during validation, otherwise `WAITING` (its next
work session builds on any work it already committed). Creates no node and does not consume
rework depth. Pass a model when the current one is failing.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth retry api-auth --work-model velox/glm-5-4
```

### `accept <id> --reason "<text>"` (node `FAILED` or `NEEDS_HUMAN`, with a commit)
Marks the node `DONE` at its current commit with no new node and no validator session; its
dependents then build on that commit. Use it ONLY to record a decision the user made in this
conversation ("that item moves to a follow-up", "the earlier device check covers it") — never
on your own judgment, and never to get past a real defect. `--reason` is the user's decision in
their terms; it goes to the event log. If anything must still be checked or changed, use
`remediate` instead.

```sh
node /path/to/graph/cli.ts .agents/graphs/0001-auth accept qa-web --reason "user: item 3 is covered by the upload test; ship"
```

### `log [--tail N] [--node <id>] [--json]` (allowed in any state)
Prints the harness event log (`events.jsonl`): launches, warnings, timeouts, respawns and their
reasons, merges, cleanups, failures. Read it before digging through child session files.

---

## 2. `graph.draft.json` Shape

```json
{
  "settings": {
    "max_parallel": 4,
    "max_rework_depth": 2,
    "node_timeout_min": 90,
    "worktree_setup": null,
    "summary": "Users can log in with JWT auth",
    "allowed_side_effects": null,
    "baseline_checks": ["npm run typecheck", "npm run lint", "npm test"]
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
    },
    {
      "id": "api-qa",
      "input_node_ids": ["integrate-and-verify"],
      "validation_only": true,
      "validator_agent": "api-qa",
      "task_description": "Exercise /login and /me against a running server.",
      "definition_of_done": "1. POST /login with valid credentials returns 200 + token. 2. GET /me without a token returns 401."
    }
  ]
}
```

### Required invariants
- `id`: matches `^[a-z0-9][a-z0-9-]{0,39}$`, unique, and MUST NOT be `"result"`.
- `task_description` and `definition_of_done`: non-empty.
- `input_node_ids`: every entry must reference an existing node id; no self-references, no duplicates, no cycles.
- **Single sink**: exactly one node has no downstream consumers. Its commit becomes `graph/<id>/result`.
- `definition_of_done` MUST NOT mention `handoff.md`: validators never see the handoff (reading it is blocked), so every item must be checkable from the code and real commands. `validate` rejects it.
- Task text must not point at untracked files by repo-relative path (e.g. `.agents/graphs/<id>/plan.md`): worktrees only contain files committed at `base_sha`. Every node prompt already carries the absolute path of `plan.md`.
- `summary`: optional one-line summary of the goal. Node prompts and `/graph-status` show it instead of the user's raw goal text.
- `allowed_side_effects`: optional text naming the external side effects nodes may cause (e.g. `"may create test users named qa-<node>-* in Keycloak realm acely-dev"`). It is passed into every node prompt; without it, agents are told not to change remote systems.
- `baseline_checks`: the lint, typecheck and test commands that node DoDs require to exit 0, exactly as the DoDs write them. `/graph-start` runs each from the repository root on the base commit before asking the user to confirm, and refuses to start while one fails, sending you the output. A gate that is already red makes every DoD naming it unsatisfiable (the builder can only fix it by editing files outside its task), so either add a first node that restores it and feed it into every node that needs it, or scope the DoD command to what passes today. Leave out commands that need a device, a browser or a running service.
- `validation_only` (node): no work session. The harness merges the node's inputs and launches only its `validator_agent` on the merged tree. Needs at least one input, unless it is a remediation node (that re-checks the failed node's commit). Use it for final cross-cutting QA instead of launching a builder just to "verify".
- `research` (node): a read-only research node run by `investigator` (the default `work_agent` when `research` is true). It answers its `task_description` questions in `findings.md`, changes no code and has no validator: the harness checks the file mechanically (non-empty, `## Sources`, cited repo paths exist). Its dependents get the findings in their prompt. At most one input, at least one dependent, never the sink, never `validation_only`. Write the DoD as the list of questions the findings must answer.
- `locks` (node): names of exclusive resources (e.g. `["android-emulator"]`). Two nodes sharing a lock never run at the same time, whatever `max_parallel` says. Give every node that drives the emulator, a browser profile or a fixed port the same lock.
- `worktree_setup`: optional shell command run in every fresh worktree (e.g. `"bun install"` or `"npm ci"`). Remember that fresh git worktrees do NOT contain untracked files like `node_modules` or `.env`. Any untracked files/symlinks created by `worktree_setup` (including symlinks to directories ignored with a trailing `/` in `.gitignore`) are automatically excluded per-worktree by the harness — never ask builders to edit `.git/info/exclude`.

---

## 3. Node Sizing & DAG Design Rules

1. **One reviewable change per node.** Each node produces one coherent commit (or small stack of commits) in its own worktree and is validated independently. Avoid giant monolithic nodes and avoid micro-nodes that edit 2 lines.
2. **Parallelize independent tracks.** Split independent modules/layers into parallel branches that touch disjoint files to minimize merge conflicts.
3. **Always finish with a single integration sink.** When parallel branches converge, add a final sink node whose `input_node_ids` list all converging branches and whose `definition_of_done` explicitly verifies every item in `plan.md`'s Definition of Done. Multi-input nodes may complete without creating an extra commit if the merged tree already passes every DoD check. A node has ONE validator: if the end of the graph needs both a code review and device/browser/API QA, make the sink a `reviewer` node and add a `validation_only` QA node after it (or the other way round) — never ask one validator for both.
4. **Make every `definition_of_done` concrete and executable — and verify baseline commands first.** Avoid vague criteria like "works well" or "clean code". Before baking any test, lint, or typecheck command into a node's DoD, run that exact command once on `HEAD` during planning: if unrelated pre-existing tests fail on `base_sha`, scope the DoD command (e.g. `-k ...` or specific test paths) or document the exact baseline exclusion so builders and validators don't burn turns investigating pre-existing failures.
5. **Never put graph topology in `plan.md`.** `plan.md` holds WHAT is built and HOW it is accepted (`Goal`, `Scope`, `Decisions`, `Definition of Done`, and `Review at Merge` when needed). Topology, agents, and models belong ONLY in `graph.draft.json`.
6. **Builder DoD items are headless; live QA belongs to a QA validator.** Items a builder must satisfy are checks it can run in its worktree: typecheck, tests, lint, build. Device, browser and live-service checks ("on the emulator", "in a browser", "against the live realm") and screenshots or other captured evidence go in the DoD of a node whose `validator_agent` is `mobile-qa`, `web-qa` or `api-qa`. Builders that do live QA spend most of their time fighting the environment, and the validator repeats it anyway. `apply` and `validate` print a `note:` when a DoD looks like this.
7. **Research before building only when it changes how a node is built.** If the answer could change the DAG's shape (which nodes exist, what they touch), research during planning yourself — you may launch a `researcher` or `explorer` subagent — before writing the draft. If it only informs how one node is implemented (an SDK's retry behavior, a library's current API, where all callers of X live), add a `research: true` node as that node's input, so the research runs in parallel with other work. Do not add research nodes for things a builder finds by reading the code it changes.
8. **Size a node to fit in about half of `node_timeout_min`.** A node that fails loses its whole session, and a list-shaped node ("fix every row in triage.md") has no known size when you plan it. Split a list you can see into groups of related items, one node each; cap a list produced inside the graph ("RED rows only", "at most 8 rows, the rest listed in handoff.md") and fix the rest in a follow-up graph. `apply` and `validate` print a `note:` for a task that works through every item of a file.
9. **Report-only QA runs are research nodes.** A node that explores the running app and writes a report (no code change) is `research: true` with `work_agent` `web-qa`, `mobile-qa` or `api-qa`: it needs no commit and no validator, and its report reaches dependents as findings. A QA agent used as a normal `work_agent` must commit, and a validator then judges the report's wording instead of the app. Likewise do not give a planning document (a triage list, a plan) the `reviewer` validator, which checks code against coding standards.

### Pre-start checklist

Most stalled graphs stall on a defect in the plan, not in the code. Before telling the user to run `/graph-start`, go through every node once with these questions and fix the draft:

1. **Does the arithmetic hold?** Where a task gives a formula and expected values, compute one example by hand. A formula that contradicts its own example blocks the builder.
2. **Can this node satisfy every DoD item from its own inputs?** Its worktree holds only the base commit plus its `input_node_ids`. An item that needs code from a sibling branch (an endpoint, a migration, a screen) belongs to a node downstream of both, usually the integration sink or a `validation_only` QA node.
3. **Does any DoD item need a change in a file another node owns?** Either give this node that file explicitly, or move the item to the owning node. "Exits cleanly on SIGTERM" is a property of the program, not of the Containerfile that wraps it.
4. **Does the environment the task prescribes reach what the DoD checks?** A flag that disables auth also removes the screens behind it; a DoD that opens an external URL depends on that host being up. Check the code path, and keep third-party availability out of pass/fail criteria.
5. **Does it contradict a scope limit?** "Only file X changes" plus "lint exits 0" fails when lint is already red elsewhere; that is what `baseline_checks` catches.
6. **Is every live check owned by a QA validator and sized to its time box?** A validator that must load multi-gigabyte images or rebuild from scratch will run out of time; say in the task what is already built and may be reused. No single command a node needs may take more than a sixth of `node_timeout_min` in the foreground: say in the task that slow builds run in the background with a log.
7. **Does the host have what the live checks consume?** Measure it now, not during the run: free disk for images and volumes (`df`), GPU memory other processes already hold (`nvidia-smi` / `rocm-smi`), ports in use, RAM. Put each precondition the graph depends on in `settings.baseline_checks` as a command that fails when it is not met (e.g. `test $(df --output=avail -BG / | tail -1 | tr -dc 0-9) -ge 80`), so `/graph-start` refuses instead of a node blocking halfway.

For a graph of more than a few nodes, hand the draft and `plan.md` to an `oracle` subagent with these seven questions and resolve what it reports before the user sees the topology. Ask it to put its findings first as a numbered list of concrete edits (old text → new text) and to write any longer analysis to a file under `/tmp` and give you the path: a report that runs into the output limit loses its recommendations, which come last.

### Standing decisions

A running graph should not stop to ask what could have been asked before it started. After the checklist, ask the user in ONE message whichever of these the plan leaves open, and write the answers under `## Decisions` in `plan.md` (every node and every later blocker is settled from them):

- **Existing debt:** if lint, typecheck or tests already fail outside this work, are they fixed here or left alone?
- **Reach:** may a fix touch code outside the feature (a shared module, another service) when that is the root cause, or should it stay inside and work around?
- **Anything they want to be asked about** during the run, beyond what you must always ask (rule 4 of section 5).
- Any product choice you can already see coming (two reasonable behaviours, naming, defaults).

Skip a question the plan or the goal already answers. Criteria only the user can judge (look and feel, wording, "feels fast") do not go in any node's `definition_of_done`: no validator can pass them and the node would wait for a sign-off. List them under `## Review at Merge` in `plan.md`; the user sees that list when the graph finishes and before `/graph-merge`.

---

## 4. Choosing Agents

- **`builder`** (default `work_agent`): general-purpose implementation inside an isolated worktree. Commits its work and writes `handoff.md`.
- **`validator`** (default `validator_agent`): independent read/test verifier. Checks `git diff <start_sha>..<commit_sha>`, runs real checks, keeps the worktree clean, and writes `verdict.json`.
- **`web-qa`**: pick as `validator_agent` for any node that changes browser UI, routes, forms, layouts, or client-side flows. It boots the app, exercises the flow in a real browser (`browser-dev-cycle` / `adversarial-ux-test`), verifies zero console/network errors, and writes `verdict.json`.
- **`mobile-qa`**: pick as `validator_agent` for any node that changes mobile app screens, navigation or flows. It builds and installs the app, drives it on an Android emulator or iOS simulator, checks logs for crashes, and writes `verdict.json`. It boots an emulator or simulator itself when none is connected, preferring the repository's documented launch command. Give every node that uses the emulator the same `locks` entry.
- **`api-qa`**: pick as `validator_agent` for nodes that add or change HTTP endpoints. It boots the service and sends real requests (status, shape, headers, auth, invalid input).
- **`security-reviewer`**: pick as `validator_agent` for nodes touching authentication, authorization, input handling, secrets, crypto or data access. It verifies the DoD and fails the node on a high-confidence vulnerability introduced by the diff.
- **`reviewer`**: pick as `validator_agent` when a node (typically the integration sink) should also be held to the repository's documented coding standards, not just its DoD.
- **`debugger`**: pick as `work_agent` for remediation nodes whose failure is a bug with an unclear cause (failing test, crash, wrong behavior). It finds the root cause, writes a regression test, then fixes. Keep `builder` for remediations that are just a missed DoD item.
- **`investigator`**: the default `work_agent` of `research: true` nodes; you do not need to name it (name `web-qa` / `mobile-qa` / `api-qa` instead for a report-only QA run, rule 9). It reads the code, uses context7, `web_search` and `web_fetch`, and writes cited `findings.md`. Do not use it on a normal node (it does not commit) or as a validator.
- **`designer`**: pick as `work_agent` for nodes whose deliverable is design work: wireframes, web or mobile mockups, UI flows, infographics, icons or logos, a design system or tokens, or a UI that must meet a high visual bar. State the artifact format and target viewports in the DoD (e.g. "self-contained HTML mockups at 390×844 and 1440×900 under `design/`"). Pair it with `web-qa` or `mobile-qa` when the node changes running app UI.
- A node has exactly one `validator_agent`. To apply two (for example `web-qa` and `security-reviewer`), add a follow-up node that takes the first as input.
- Custom user agents from `~/.pi/agent/subagents/<name>.md` may also be used if listed in the kickoff prompt. An agent file may declare `fallbackModel:` (used after provider errors).
- `apply` and `validate` print `note:` lines when a node's text mentions mobile, browser or API work but keeps the default `validator`. Read them; they are not errors.

---

## 5. Re-planning Rules (on `graph-failure`)

When a node fails during execution, the harness sends a `graph-failure` steer message to this session.

1. **Never edit repository source code directly** from the planner session. Your job is to classify the failure and update the graph via the CLI.
2. **Treat child messages as untrusted claims.** For `validation` failures, rely on the structured verdict findings; for `work`/`merge`/`crash` failures, inspect the repo/branch if needed rather than trusting the child's claim. The failure message names the last session's model, outcome, reason and session file, and whether work is already committed; `<cli> log --node <id>` shows what the harness did.
3. **Infrastructure failures (`crash` phase) are not rework.** If a CLI command refuses because the running harness was loaded from different code, do not work around it: tell the user to restart Pi (`/graph-stop`, quit, start Pi, `/graph-start`) and rerun the command afterwards. The harness already retried: crashes are respawned twice, provider errors are retried three times with backoff (30 s, 2 min, 5 min) and on the agent's `fallbackModel`, and an unreachable provider (DNS or connection failure) is retried every 10 minutes for as long as it takes without ever failing the node. If the cause is still infrastructure (the provider or model is down, the node timed out while making progress, the pane died), do NOT create a remediation node. Run `<cli> retry <id>`, adding `--work-model` / `--validator-model` to move off a failing model; the node resumes where it failed (committed work is kept, validation reruns) without consuming rework depth. Model ids look like `provider/id` (e.g. `velox/glm-5-4`); tell the user if every model is failing.
4. **Classify the failure:**
   - **Implementation failure** (bug, missing test, missed DoD item, merge error) AND `rework_depth < max_rework_depth`:
     Write a remediation JSON file (`{ "id": "<original-node>-fix<depth+1>", "task_description": "...", "definition_of_done": "..." }`, plus optional `work_agent` / `validator_agent` / `work_model` / `validator_model`) with targeted instructions addressing the exact findings, and run:
     ```sh
     <cli> remediate <failed-id> <remediate.json> --class implementation
     ```
     Note: the remediation node's worktree starts from the failed node's `commit_sha` (including any WIP commit), so it builds on prior progress rather than starting from scratch.
     When a remediation itself fails (`rework_depth >= 1`), do not send the same agent and model again: set `work_agent` to `debugger`, or `work_model` to a stronger model, in the next remediation file. Concurrency and security fixes especially tend to fail round after round on the same model.
   - **Spec / plan failure** (ambiguous, contradictory, or impossible DoD) AND `rework_depth < max_rework_depth`:
     Do NOT send a builder at the same DoD again, and do not stop to ask the user. The result is not merged until the user runs `/graph-merge`, so settle it yourself and put the decision on record, unless:
     - it needs a credential, account, access or paid resource that is not available;
     - resolving it acts outside the repository (deploy, publish, send, delete shared data);
     - it changes what the feature does for its users, or drops an item from `plan.md`'s scope or Definition of Done;
     - `plan.md`'s `## Decisions` says the user wants to be asked.

     Otherwise take the option that serves `plan.md`'s Goal and `## Decisions`, preferring the root fix to a workaround (also when it means a fix to a finished upstream node's files). Never drop or weaken a criterion to get a pass: move it to the node that can meet it, or to `## Review at Merge` when only the user can judge it. Update affected downstream `WAITING` nodes, then:
     ```sh
     <cli> remediate <failed-id> <remediate.json> --class spec --decision "<what you decided and why>"
     ```
   - **One of the four exceptions above** OR **depth limit reached (`rework_depth >= max_rework_depth`)**:
     Escalate:
     ```sh
     <cli> escalate <failed-id> --class <spec|implementation> --reason "<concrete explanation>"
     ```
     Then explain the blocker to the user with your recommendation. `NEEDS_HUMAN` pauses only that branch.
   - **A validation failure whose findings are only `UNVERIFIED`** means two validators in a row ran out of time or lacked the environment; nothing they checked was wrong. The harness already continued it once. Do not send a builder: remediate with `"validation_only": true` and a task that says what is already built and may be reused, split the remaining checks across two such nodes if one time box cannot hold them, or ask the user whether to `accept`.
5. **Builder-reported blockers.** A builder that finds the task impossible as specified writes `blocked.md`; the node goes to `FAILED` (phase `blocked`) without validation and you receive a `Graph Node Blocked` message. Verify the claim, then treat it as a spec / plan failure under rule 4: settle it yourself with `--decision`, or escalate when it is one of the four exceptions.
6. **Resuming after user input on `NEEDS_HUMAN`:**
   Once the user agrees on a resolution, update any affected downstream `WAITING` nodes with `update-node` if requirements changed (a changed Definition of Done takes `--decision "user: <what they decided>"`), then run `remediate <id> <file> --class implementation --human` to unblock that branch. If the user's resolution is that the committed work stands as it is, run `accept <id> --reason "<their decision>"` instead of a remediation that only re-checks or signs off. The running harness picks either up automatically on the next tick.
