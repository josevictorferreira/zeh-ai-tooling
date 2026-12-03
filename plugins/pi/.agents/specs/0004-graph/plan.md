# Implementation Plan: `graph` Extension (DAG execution of development tasks on top of `subagents`)

Status: design approved in brainstorm on 2026-12-02; nothing implemented yet.
Source brief: "Graph Engineering" (user, 2026-12-02). Deviations from it are listed in §6.

> Naming note: this file is the plan for **building the extension**. The `plan.md` the
> extension's planner writes at run time lives in `.agents/graphs/<id>/plan.md` and is described in §3.4.

## 1. Goal

A Pi extension, `plugins/pi/graph/`, that runs a long development task as a directed acyclic graph:

- `/graph <goal>` creates `.agents/graphs/NNNN-<slug>/`, and the current session (the **planner**) brainstorms a Definition of Done with the user, writes `plan.md`, and builds the DAG through a Graph CLI.
- `/graph-start` runs a pre-flight gate, shows the topology, and after the user confirms, a **deterministic harness** (code, no LLM) schedules nodes: one git worktree and one `WORK` subagent per node, then a separate `VALIDATION` subagent, in parallel where the graph allows.
- State is a SQLite database in WAL mode (`graph.db`) with a `graph.json` snapshot rewritten after every mutation.
- On a failed validation or an unresolved merge conflict the harness wakes the planner as **re-planner**, which may only append a remediation node or escalate to `NEEDS_HUMAN`; the rework limit is enforced by the CLI, not by the model.
- When the single sink node is `DONE`, the branch `graph/<id>/result` points at its commit. The user's checked-out branch is never touched.

### Non-goals (v1)

- `mobile-qa` agent. Follow-up §8: it starts with adding an Android/iOS MCP server to `catalog/mcp/`.
- Headless (non-tmux) node execution; a daemon that outlives the Pi session.
- Adding arbitrary new nodes after approval. The re-planner can `remediate`, `update-node` (WAITING nodes) and `escalate`, nothing else.
- Merging the result into the user's branch, opening PRs, deleting node branches.
- A `pi-graph` binary on `PATH` or any Nix change. The CLI is `node <extension dir>/cli.ts`.
- Catalog/renderer changes. Graph agents are Markdown inside the extension.

## 2. Findings that shape the design

Verified on 2026-12-02 in this checkout unless marked otherwise.

1. **Pi runs on Node 24.22.3** (`.pi-wrapped` execs `nodejs-24.22.3/bin/node …/cli.js`). A probe extension loaded with `pi -ne -e` imported `node:sqlite` through jiti and reported SQLite 3.54.0; `process.execPath` is that `node`. Plain `node cli.ts` with `.ts` relative imports and `node:sqlite` in WAL mode also works (type stripping, no flag, no warning). `@types/node` 22.20.5 already ships `sqlite.d.ts`. So: no new dependency, and the CLI is invoked as `<process.execPath> <dir>/cli.ts`.
2. **A plain-`node` CLI cannot import Pi packages**: `@earendil-works/pi-coding-agent` does not resolve from `~/.pi/agent/extensions/graph/`. Every module the CLI imports must use Node built-ins only, `.ts` import specifiers, and erasable TypeScript (no `enum`, no parameter properties).
3. **`subagents` is model-facing only.** The launch logic is inline in the `subagent_launch` tool (`subagents/index.ts:311-400`) and always uses `ctx.cwd`. The harness needs a programmatic launch with its own `cwd`.
4. **Subagent state is keyed by `ctx.cwd`** in both roles (`subagents/child.ts:49-50`, `:107`, `:128`). A child started in a worktree would look for its task record under the worktree's slug and never find it. State must be addressed by the launcher's cwd, passed down explicitly.
5. **The subagents poller hands every owned task back to the LLM** as a `subagent-result` steer (`subagents/index.ts:208-218`, `:224-250`). Harness-owned node sessions must be excluded, or each node turn would wake the planner.
6. **Pi may load each extension through its own module graph** (`skill-state/tool-registry.ts:8-16` works around this with a `globalThis` registry). `graph` importing `../subagents/api.ts` gets a second module instance, so anything that must be shared (the type registry, the launch serialisation chain at `subagents/index.ts:155`) lives on `globalThis`.
7. **tmux window name is fixed** (`WINDOW_NAME = "subagents"`, `subagents/tmux.ts:10`, used at `:84-90`). Graph nodes get their own window so they do not crowd the user's ad-hoc subagents.
8. **Quitting a Pi session closes every subagent it launched** (`subagents/index.ts:586-599`). So the harness cannot outlive the session; recovery after a restart is a respawn, which the brief already requires.
9. **Session files carry per-message usage**: `"usage":{"input":…,"output":…,"cacheRead":…,"cost":{"total":…}}` in `~/.pi/agent/sessions/**.jsonl`; `TaskRecord.sessionFile` points at the child's file. Token and cost telemetry is a sum over that file. `cost.total` is 0 for providers without pricing.
10. **Git ref names**: `graph/0001-x` and `graph/0001-x/n1` cannot both exist. The result branch is therefore `graph/<id>/result` and `result` is a reserved node id.
11. **Existing test convention**: `plugins/pi/package.json` has `"test": "node --test '*/*.test.ts'"`; `tts/queue.test.ts:1-30` is the style (node:test, `assert/strict`, `.ts` imports, pure functions).
12. **Available skills/MCP**: `brainstorming`, `browser-dev-cycle`, `adversarial-ux-test` exist in `catalog/skills`; `chrome-devtools` exists in `catalog/mcp`; no mobile MCP, no "development best practices" skill (that guidance goes in the agent prompt bodies).

## 3. Design

### 3.1 Layout

```text
plugins/pi/graph/
├── index.ts        # commands, child guard hook, agent type registration        (Pi APIs)
├── harness.ts      # the scheduling loop; all effects injected                   (no Pi imports)
├── scheduler.ts    # pure: nodes -> next actions                                 (pure)
├── git.ts          # worktree, branch, merge, clean/HEAD checks over Exec        (pure + exec)
├── prompts.ts      # kickoff, work, merge, validator prompts, failure report     (pure)
├── telemetry.ts    # sum usage from a Pi session .jsonl                          (node built-ins)
├── store.ts        # node:sqlite schema, transitions, snapshot export            (node built-ins) ┐
├── preflight.ts    # schema + DAG validation                                     (pure)           │ imported
├── render.ts       # ASCII and Mermaid topology                                  (pure)           │ by cli.ts
├── cli.ts          # the Graph CLI                                               (node built-ins) ┘
├── agents/{builder,validator,web-qa}.md
├── skill/SKILL.md  # Graph CLI reference, handed only to the planner
├── *.test.ts
└── README.md
```

Rules for the whole extension: ONLY use `@earendil-works/pi-coding-agent`, `typebox` and Node built-ins. `store.ts`, `preflight.ts`, `render.ts`, `cli.ts` ONLY use Node built-ins, import each other with `.ts` specifiers, and use erasable TypeScript (finding 2).

### 3.2 Changes to `subagents` (prerequisite)

| Change | Where | Why |
| --- | --- | --- |
| Extract `launchTask(deps, opts)`, `closeTask`, `sendToTask`, `readTaskStatus` into `subagents/api.ts`; `subagent_launch/close/send` call them | `api.ts` (new), `index.ts` | finding 3 |
| `opts`: `type`, `title`, `prompt`, `model?`, `cwd` (child working dir), `stateCwd` (where the record lives), `env?`, `window?`, `managed?` | `api.ts` | findings 3, 4, 7 |
| State cwd: every state call uses `process.env.PI_SUBAGENT_STATE_CWD ?? ctx.cwd`; launch always sets that variable for the child | `index.ts`, `child.ts` | finding 4 |
| `TaskRecord.managed?: boolean`; the poller and the five model-facing tools skip managed tasks; shutdown cleanup and `/subagents` keep them | `state.ts`, `index.ts` | finding 5 |
| `registerTypes(defs)`: a `globalThis` registry that `resolveType` consults next to `BUILTIN_TYPES`, with the same override merge | `types.ts` | graph agents, finding 6 |
| Launch serialisation chain moved to `globalThis` | `api.ts` | finding 6 |
| `SpawnOptions.window?` (default `WINDOW_NAME`) | `tmux.ts` | finding 7 |

Behaviour of the existing tools must not change; the checks from `subagents/README.md` "Verification" 3 and 4 are re-run after the refactor.

### 3.3 Commands

| Command | Does |
| --- | --- |
| `/graph <goal>` | Refused in a subagent or outside a git repo. Slugs the goal (lowercase, non-alphanumerics to `-`, first 5 words, ≤ 40 chars, fallback `graph`), picks `max(existing NNNN) + 1`, creates `.agents/graphs/NNNN-<slug>/` with `.gitignore` (`graph.db*`), initialises `graph.db`, then sends the kickoff prompt (§3.4) as a user message. |
| `/graph-start [id]` | Default id: newest graph. Runs pre-flight (§3.6), prints the ASCII topology, writes `graph.mmd`, asks `ctx.ui.confirm`. On yes: records `base_branch`/`base_sha` (first start only), sets `RUNNING`, starts the harness. On a graph that is already `RUNNING` it skips the confirm and resumes (§3.9). |
| `/graph-status [id]` | Topology with per-node state, model, rework depth, elapsed time, tokens, cost; tmux attach command. |
| `/graph-stop` | Stops the loop and closes node panes. State stays as is; `/graph-start` resumes. |

Only `/graph-start`, typed by the user, starts execution. The planner has no tool or CLI command that does.

### 3.4 Planning

The kickoff prompt (in `prompts.ts`) tells the planner, in this order:

1. Use the `brainstorming` skill to resolve ambiguities and agree an explicit Definition of Done with the user, with two overrides stated at the top and repeated at the end: write the result ONLY to `<graph dir>/plan.md`, and stop after it (no spec under `docs/`, no implementation-plan skill).
2. `plan.md` sections, fixed: `Goal`, `Scope` (in / out), `Decisions`, `Definition of Done` (checkable items). It describes what is built and how it is accepted; no topology, agents or models.
3. Read `<extension dir>/skill/SKILL.md`, write `<graph dir>/graph.draft.json`, run `apply` then `validate`, fix what `validate` reports.
4. Show the `render` output and tell the user to run `/graph-start`.

`skill/SKILL.md` is not installed as a Pi skill, so no child discovers it.

### 3.5 Storage (`store.ts`)

`graph.db`, opened with `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON`. Every mutation is one `BEGIN IMMEDIATE` transaction followed by `exportSnapshot` (write `graph.json.tmp`, rename).

```sql
CREATE TABLE meta (
  id TEXT PRIMARY KEY, goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PLANNING','RUNNING','DONE')),
  base_branch TEXT, base_sha TEXT, result_sha TEXT,
  max_parallel INTEGER NOT NULL DEFAULT 4,
  max_rework_depth INTEGER NOT NULL DEFAULT 2,
  node_timeout_min INTEGER NOT NULL DEFAULT 90,
  worktree_setup TEXT,            -- optional shell command run in each new worktree (e.g. "bun install")
  harness_pid INTEGER,            -- the Pi process running the loop
  created_at TEXT NOT NULL, approved_at TEXT, completed_at TEXT
);
CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  input_node_ids TEXT NOT NULL DEFAULT '[]',      -- JSON array
  task_description TEXT NOT NULL, definition_of_done TEXT NOT NULL,
  work_agent TEXT NOT NULL DEFAULT 'builder', validator_agent TEXT NOT NULL DEFAULT 'validator',
  work_model TEXT, validator_model TEXT,
  state TEXT NOT NULL DEFAULT 'WAITING'
    CHECK (state IN ('WAITING','WORKING','VALIDATING','DONE','FAILED','NEEDS_HUMAN')),
  remediates TEXT REFERENCES nodes(id), remediated_by TEXT REFERENCES nodes(id),
  rework_depth INTEGER NOT NULL DEFAULT 0, max_rework_depth INTEGER NOT NULL,
  worktree_path TEXT, branch_name TEXT, start_sha TEXT, commit_sha TEXT,
  handoff_path TEXT, verdict_path TEXT,
  active_session_id TEXT, respawns INTEGER NOT NULL DEFAULT 0,
  failure_phase TEXT,             -- work | merge | validation | crash
  failure_class TEXT,             -- implementation | spec (set by the re-planner)
  failure_reason TEXT,
  started_at TEXT, completed_at TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost REAL NOT NULL DEFAULT 0
);
CREATE TABLE sessions (            -- the brief's `session_log`; a node has several sessions
  id TEXT PRIMARY KEY,             -- subagent task id = Pi session id
  node_id TEXT NOT NULL REFERENCES nodes(id),
  role TEXT NOT NULL CHECK (role IN ('merge','work','validation')),
  model TEXT, session_file TEXT, started_at TEXT NOT NULL, ended_at TEXT,
  outcome TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0
);
```

Forward-only transitions, as a table in code:

```text
WAITING -> WORKING            WORKING -> VALIDATING | FAILED
VALIDATING -> DONE | FAILED   FAILED -> NEEDS_HUMAN
```

`transition(db, id, from, to, patch)` runs `UPDATE nodes SET … WHERE id = ? AND state = ?`. Zero rows changed with the node already in `to` is a no-op (idempotent); any other mismatch throws with both states named. A pair that is not in the table throws before touching the DB.

`graph.json` is `{ meta, nodes: [{…, sessions: […]}] }`. It is output only; nothing reads it back.

### 3.6 Graph CLI (`cli.ts`) and pre-flight (`preflight.ts`)

Invocation: `<node> <extension dir>/cli.ts <graph dir> <command> [args]`. Exit 0 with JSON or text on stdout; exit 1 with one error per line on stderr; **exit 2 immediately when `PI_SUBAGENT_TASK` is set**.

| Command | Allowed when | Does |
| --- | --- | --- |
| `apply <file\|->` | `PLANNING` | Declarative: `{ settings?: {max_parallel, max_rework_depth, node_timeout_min, worktree_setup}, nodes: [...] }` replaces all nodes in one transaction. Re-running with the same file is a no-op. |
| `validate` | any | Runs pre-flight; prints every violation. |
| `show [node]` | any | JSON of the graph or one node with its sessions. |
| `render [--mermaid]` | any | Topology by level: node, inputs, agents, models, state. |
| `update-node <id> <file>` | node `WAITING` | Patch of task, DoD, agents, models. |
| `remediate <failed> <file> --class implementation` | node `FAILED`, or `NEEDS_HUMAN` with `--human` | One transaction: insert node `R` (`remediates = failed`, `input_node_ids` copied from it, `rework_depth = failed + 1`, or 0 with `--human`), set `failed.remediated_by`, replace `failed` with `R` in every downstream `input_node_ids`. **Refused when `failed.rework_depth >= failed.max_rework_depth`** unless `--human`. Same `R` id and content again is a no-op. |
| `escalate <id> --class spec\|implementation --reason <text>` | node `FAILED` | `FAILED -> NEEDS_HUMAN`, records class and reason. |

Pre-flight checks (pure, shared by `validate`, `apply`, `remediate` and `/graph-start`):

- node id matches `^[a-z0-9][a-z0-9-]{0,39}$` and is not `result`; ids unique;
- `task_description` and `definition_of_done` non-empty;
- every `input_node_ids` entry exists, no self-reference, no duplicates;
- no cycle (Kahn); the error names the nodes left over;
- exactly one sink among nodes without `remediated_by`.

Environment checks, only in `/graph-start` (they need Pi): git repository with a `HEAD`; `tmux` on `PATH`; every `work_agent`/`validator_agent` resolves with its skills (`resolveType`, `resolveSkills`); every model is in `ctx.modelRegistry`; no live `harness_pid` other than this process. A dirty main checkout is a warning in the confirm dialog ("uncommitted changes are not part of the graph").

### 3.7 Workspace and git (`git.ts`)

- Graph folder (in the repo): `.agents/graphs/<id>/{plan.md, graph.db, graph.json, graph.mmd, nodes/<node>/{handoff.md, verdict.json}}`. Handoffs and verdicts live here, addressed by absolute path, so they never take part in a merge.
- Worktrees (outside the repo): `<getAgentDir()>/graph/<cwd slug>/<id>/<node>`, same slugging as `subagents/state.ts:50-56`.
- Node branch: `graph/<id>/<node>`. Result branch: `graph/<id>/result`.

Start commit of a node's worktree:

| Inputs | Start |
| --- | --- |
| none | `meta.base_sha` |
| one | that input's `commit_sha` |
| several | first input's `commit_sha` (inputs sorted by id), then `git merge --no-ff --no-edit` of each other input in order |
| remediation node | `commit_sha` of the node it remediates |

Merge conflict: the merge is left in progress and a `merge` session (the node's `work_agent`) is launched with a resolve-only prompt. When it settles the harness requires no unmerged paths, a clean tree and a completed merge; otherwise `WORKING -> FAILED` with `failure_phase = merge`. Only then does the `work` session start.

When a node fails with a dirty worktree the harness commits it as `graph: wip <node> (failed)` so a remediation node has a deterministic start. A worktree is removed when its node reaches `DONE`, `FAILED` or `NEEDS_HUMAN`; branches are kept.

If `meta.worktree_setup` is set it runs in each new worktree before the first session (10 min timeout); a non-zero exit fails the node with `failure_phase = crash`.

### 3.8 Harness (`harness.ts`, `scheduler.ts`)

`scheduler.ts` is pure: `plan(meta, nodes, activeCount) -> { launch: Node[], done: boolean, stalled: boolean }`. A node is ready when it is `WAITING` and every input is `DONE`; launches are capped by `max_parallel`, ordered by id. `done` = the sink is `DONE`. `stalled` = nothing active, nothing ready, not done.

`harness.ts` takes its effects as one injected object so it runs under `node --test` without Pi or tmux:

```ts
interface Deps {
  db: Store; exec: Exec; agents: Agents;   // Agents = launch / status / send / close (backed by subagents/api.ts)
  usage(sessionFile: string): Promise<Usage>;
  wake(report: string): void;              // steer message to the planner
  notify(text: string, level: "info" | "warning" | "error"): void;
  now(): Date;
}
```

One tick every 2 s, never re-entrant:

1. **Launch** each ready node: create worktree (§3.7), `WAITING -> WORKING` with `worktree_path`, `branch_name`, `start_sha`, `started_at`; run setup; launch the `merge` or `work` session; insert the `sessions` row; set `active_session_id`.
2. **Work settled** (task `idle` with a new turn): check ground truth: `git status --porcelain` empty, `HEAD != start_sha`, `handoff.md` exists and is non-empty. On a miss, `send` one nudge naming what is missing; a second miss is `FAILED` (`failure_phase = work`). On success: close the session, record usage, set `commit_sha`, `WORKING -> VALIDATING`, launch the validator.
3. **Validation settled**: `HEAD` must still equal `commit_sha` and the tree must be clean, else `git reset --hard` + `git clean -fd` and the session counts as a crash (respawn). Then `verdict.json` must parse as `{ verdict: "pass" | "fail", summary, findings: [{ criterion, status, evidence }] }`; one nudge if it does not. `pass` -> `DONE`; `fail` -> `FAILED` (`failure_phase = validation`).
4. **Heartbeat**: an active node whose pane is gone, whose last stop reason is still `error` after the child's own retry, or that has run longer than `node_timeout_min`, is respawned in the same worktree with the original prompt plus "a previous session was interrupted; inspect `git status` and `git log` and continue". `respawns > 2` -> `FAILED` (`failure_phase = crash`).
5. **Failure**: on any `-> FAILED`, `wake` the planner with the failure report (§3.10).
6. **Completion**: sink `DONE` -> `git branch -f graph/<id>/result <sha>`, `meta.status = DONE`, loop stops, summary shown (nodes, wall time, tokens, cost, the `git merge` line). **Stall** -> one notification listing the `NEEDS_HUMAN`/`FAILED` nodes; the loop keeps ticking so a later `remediate` is picked up.

The harness uses `store.ts` in-process; it does not spawn the CLI. The CLI and the harness share the transition table, and SQLite arbitrates between the two processes.

### 3.9 Recovery

`/graph-start` on a `RUNNING` graph (after `/graph-stop`, a crash or a Pi restart) takes `harness_pid`, then treats every `WORKING`/`VALIDATING` node whose `active_session_id` has no live pane as heartbeat case 4. Nodes never move backward; a missing worktree for an active node is recreated from `branch_name`.

### 3.10 Re-planning

Failure report (custom message `graph-failure`, `deliverAs: "steer", triggerTurn: true`, pattern at `subagents/index.ts:208-218`):

- node id, phase, `rework_depth`/`max_rework_depth`, task, DoD;
- for validation: the verdict findings; for work/merge/crash: the reason and the child's last message, labelled as an untrusted claim;
- the instruction to classify the failure as **implementation** or **spec/plan** (impossible or contradictory DoD), and the two exact command lines: `remediate … --class implementation` or `escalate … --class … --reason …`. When the depth limit is reached only `escalate` is offered.

`NEEDS_HUMAN` pauses that branch only. The planner reports to the user; once they agree on a fix it runs `remediate --human` and, if the spec changed, `update-node` on affected WAITING nodes.

### 3.11 Unbiased validation and access control

- The validator prompt contains the task, the DoD, `start_sha`, `commit_sha` (so it runs `git diff start..commit` itself), and the verdict path. It never contains the builder's final message or the handoff path, and says that any claim found in the repository is unverified until checked.
- Downstream `work` prompts contain the upstream `handoff.md` paths and commit SHAs.
- Children get `PI_GRAPH_DIR` and `PI_GRAPH_NODE_DIR` in their environment. In a process with `PI_GRAPH_DIR` set, `graph/index.ts` registers only a `tool_call` hook (pattern at `codegraph/index.ts:212-224`) that blocks `edit`/`write` to any path under `PI_GRAPH_DIR` except `PI_GRAPH_NODE_DIR`, and blocks `bash` commands matching `graph/cli\.ts|graph\.db|graph\.json`.
- Firm: the CLI refuses to run for a subagent (exit 2). Best-effort: the hook (a determined child could still reach `graph.db` through an unmatched shell path). `graph.json` tampering is harmless because it is regenerated.

### 3.12 Agents (`agents/*.md`)

Same frontmatter as subagent overrides (`subagents/README.md` "Overrides"), registered through `registerTypes` at load; users override or add types in `~/.pi/agent/subagents/<name>.md`.

| Agent | Tools | Skills | Prompt essentials |
| --- | --- | --- | --- |
| `builder` | all | Pi's normal discovery | Minimum change, match existing style, use codegraph/lsp to navigate, run the project's checks, **commit**, write `handoff.md` (summary, files changed, key decisions, how to verify). Never asks the user; a blocker goes in the handoff. |
| `validator` | `read, grep, find, ls, bash, lsp, codegraph_explore, codegraph_node` + the MCP adapter's tool | `browser-dev-cycle` | Verify each DoD item against ground truth (diff, tests, lsp, running the thing); change nothing; write `verdict.json`; a criterion without evidence is `fail`. |
| `web-qa` | as validator | `browser-dev-cycle`, `adversarial-ux-test` | Browser-first: exercise the changed flows in a real browser, console and network clean, then the validator rules. |

No model is set in these files: a node uses `work_model`/`validator_model` when the planner sets them, else the type's `model` from a user override, else the launcher's model. Routing cheap models to builders is therefore a one-line override (`~/.pi/agent/subagents/builder.md`), documented in the README.

## 4. Implementation steps

Each step ends with `cd plugins/pi && bun run check && bun run test` passing and a commit. TDD for every step that lists a test file: write the failing tests first, then the minimum code; when a test fails, revise the implementation, not the test. Touch ONLY the files listed per step. Dependencies: ONLY those in §3.1.

Stop and report instead of continuing when: a new dependency seems necessary; a step needs files outside its list; an existing `subagents` behaviour would have to change; checks cannot be made to pass within the step.

**Style anchors** (read before step 1; re-read before steps 8 and 10):
- `plugins/pi/tts/queue.test.ts:1-30`: test structure, `.ts` imports, pure functions under test.
- `plugins/pi/subagents/state.ts:50-110`: per-cwd directory under `getAgentDir()`, tmp-then-rename writes, small exported functions.
- `plugins/pi/subagents/tmux.ts:8` and `:76-96`: effects through an injected `Exec`, 5 s timeouts.
- `plugins/pi/subagents/index.ts:208-218`: `pi.sendMessage` with `deliverAs: "steer", triggerTurn: true`.
- `plugins/pi/codegraph/index.ts:212-224`: `tool_call` hook returning `{ block: true, reason }`.
- `plugins/pi/skill-state/tool-registry.ts:8-16`: `globalThis` registry shared between extension module graphs.

### Step 1: `subagents/api.ts` extraction (≈ 120 min)
Files: `subagents/api.ts` (new), `subagents/index.ts`, `subagents/tmux.ts`.
- Move the body of `subagent_launch.execute` into `launchTask(deps, opts)`; move close and send likewise; add `readTaskStatus`. `deps = { exec, ctx }`. Add `cwd`, `env`, `window` options; `SpawnOptions.window`. Launch chain on `globalThis`.
- The three tools become thin wrappers with unchanged parameters and output text.
- Verify: `bun run check`; then README "Verification" 3 (child in print mode goes `running -> idle -> exited`) and a manual `subagent_launch` + `subagent_close` of an `explorer` from an interactive session in tmux.

### Step 2: state cwd, managed tasks, type registry (≈ 90 min)
Files: `subagents/state.ts`, `subagents/child.ts`, `subagents/index.ts`, `subagents/types.ts`, `subagents/types.test.ts` (new).
- `stateCwd`: `PI_SUBAGENT_STATE_CWD ?? ctx.cwd` in both roles; `launchTask` sets the variable and takes `stateCwd` (default: the launcher's own state cwd).
- `TaskRecord.managed`; poller and model-facing tools filter it out; shutdown and `/subagents` do not.
- `registerTypes` + `resolveType` consulting it.
- Tests first: a registered type resolves; an override file replaces its `tools` and appends its body; an unknown name still throws with the known list.
- Verify: tests; then launch a `worker` with `cwd` set to a scratch `git worktree` through a scratch extension calling `launchTask`: the record under the launcher's slug reaches `idle`, and no `subagent-result` message arrives when `managed: true`.

### Step 3: `store.ts` (≈ 150 min)
Files: `graph/store.ts`, `graph/store.test.ts`.
- Tests first: init creates the schema in WAL mode; every allowed transition succeeds; every other pair throws; repeating a transition is a no-op; `exportSnapshot` matches the DB after each mutation; two connections writing alternately lose nothing; `remediate` rewires all downstream inputs atomically, copies inputs, increments depth, is refused at the limit, is a no-op when repeated, and resets depth with `human`.
- Then `open`, `init`, `applyGraph`, `transition`, `patchNode`, `remediate`, `escalate`, `insertSession`, `closeSession`, `load`, `exportSnapshot`.
- Verify: `node --test graph/store.test.ts`.

### Step 4: `preflight.ts` + `render.ts` (≈ 90 min)
Files: `graph/preflight.ts`, `graph/render.ts`, `graph/preflight.test.ts`.
- Tests first: one test per check in §3.6 (bad id, reserved `result`, empty DoD, unknown input, self-reference, 2-cycle and 3-cycle naming the nodes, two sinks, zero nodes); a valid diamond passes; `render` puts each node on its topological level and `--mermaid` emits one edge per dependency.
- Verify: `node --test graph/preflight.test.ts`.

### Step 5: `cli.ts` (≈ 120 min)
Files: `graph/cli.ts`, `graph/cli.test.ts`.
- Tests first, spawning `process.execPath cli.ts` against a temp dir: `apply` then `validate` then `show` round-trip; `apply` outside `PLANNING` exits 1; `remediate` at the depth limit exits 1 and names `escalate`; `escalate` moves the node to `NEEDS_HUMAN`; any command with `PI_SUBAGENT_TASK=x` exits 2 and leaves the DB unchanged; `graph.json` is rewritten after each mutating command.
- Verify: `node --test graph/cli.test.ts`.

### Step 6: `git.ts` (≈ 120 min)
Files: `graph/git.ts`, `graph/git.test.ts`.
- Tests first, against temp repositories with an `Exec` shim over `child_process.execFile`: worktree from base; from one input; from two inputs with a clean merge; a conflicting merge reports the unmerged paths and leaves the merge in progress; `isMergeResolved`; `isClean`/`head`; wip commit on a dirty tree; worktree removal keeps the branch; `setResultBranch`.
- Verify: `node --test graph/git.test.ts`.

### Step 7: `scheduler.ts`, `prompts.ts`, `telemetry.ts` (≈ 90 min)
Files: `graph/scheduler.ts`, `graph/prompts.ts`, `graph/telemetry.ts`, `graph/scheduler.test.ts`.
- Tests first: readiness with zero/one/many inputs; `max_parallel` cap and id ordering; a remediated `FAILED` input does not block (downstream was rewired); `done` and `stalled`; the validator prompt contains DoD and both SHAs and contains neither the handoff path nor the work result; the failure report offers only `escalate` at the limit; `usage()` sums a fixture `.jsonl` copied from finding 9's shape.
- Verify: `node --test graph/scheduler.test.ts`.

### Step 8: `harness.ts`, happy path (≈ 150 min)
Files: `graph/harness.ts`, `graph/harness.test.ts`.
- Tests first, with a real temp repo, a real store and a scripted fake `Agents` (its "builder" commits a file and writes the handoff, its "validator" writes a verdict): a linear chain reaches `DONE` in order; a diamond runs the two middle nodes concurrently, merges them, and `graph/<id>/result` contains both changes; `max_parallel = 1` never has two active sessions; usage is summed onto the node; worktrees are gone and branches remain at the end.
- Verify: `node --test graph/harness.test.ts`.

### Step 9: `harness.ts`, failure paths (≈ 150 min)
Files: `graph/harness.ts`, `graph/harness.test.ts`.
- Tests first: missing commit gets one nudge then `FAILED(work)`; a validator that moves `HEAD` is reset and respawned; unparsable verdict gets one nudge; `fail` verdict wakes the planner once with the findings; a remediation applied through `store.remediate` mid-run is picked up and the graph completes; a vanished session is respawned and the third loss is `FAILED(crash)`; timeout; a merge conflict launches a `merge` session and an unresolved one is `FAILED(merge)`; a stall notifies once; restarting a harness on a `RUNNING` graph recovers active nodes without moving any state backward.
- Verify: `node --test graph/harness.test.ts`.

### Step 10: `index.ts`, agents, skill (≈ 150 min)
Files: `graph/index.ts`, `graph/agents/{builder,validator,web-qa}.md`, `graph/skill/SKILL.md`.
- The four commands (§3.3), environment checks, `Deps` wired to `subagents/api.ts`, `pi.sendMessage` and `ctx.ui`; child guard hook when `PI_GRAPH_DIR` is set; `registerTypes` from the Markdown files; `session_shutdown` stops the loop.
- Check the MCP adapter's tool name in an installed session (`pi.getActiveTools()`) and put it in the validator allowlists.
- `SKILL.md`: every CLI command with one example, the `graph.draft.json` shape, node sizing guidance (one reviewable change per node, a checkable DoD, a single sink that verifies `plan.md`'s DoD), when to pick `web-qa`, and the re-planning rules of §3.10.
- Verify: `bun run check`; in a scratch repo, `pi -ne -e <checkout>/subagents/index.ts -e <checkout>/graph/index.ts`: `/graph demo task` creates `0001-demo-task/` with `graph.db` in WAL mode; a second `/graph` creates `0002-…`; `/graph-start` on a hand-applied two-node graph prints the topology and asks for confirmation; declining starts nothing.

### Step 11: live end-to-end (≈ 90 min, no new files expected)
In a scratch git repository inside tmux, with real models:
1. `/graph add a greet(name) function with a test, and a CLI flag that calls it`: brainstorm, `plan.md`, a 3-node graph, `/graph-start`.
2. Observe: two panes in window `graph-0001-…`, each in its own worktree; `graph.json` moving through the states; no `subagent-result` messages in the planner; result branch contains both changes; `/graph-status` shows tokens.
3. Failure drill: a node whose DoD demands a test that cannot pass with its task as written; observe the `graph-failure` wake-up, a `remediate`, then (with `max_rework_depth: 1`) a refused `remediate` and an `escalate` to `NEEDS_HUMAN`.
4. Kill a node's pane by hand: it is respawned. Quit Pi mid-run, restart, `/graph-start`: it resumes.
5. From a builder pane, ask it to run the CLI and to edit `graph.json`: exit 2 and a blocked tool call.
Fix what this finds inside the step that owns the code, with a test where the harness fakes can express it.

### Step 12: documentation (≈ 60 min)
Files: `graph/README.md`, `subagents/README.md`, `plugins/pi/AGENTS.md`, `plugins/pi/README.md`.
- `graph/README.md` in the shape of `subagents/README.md`: commands, lifecycle, CLI, files, agents and overrides (including the cheap-builder override), limits, verification that was actually run, branch clean-up one-liner.
- `subagents/README.md`: the programmatic API, `managed`, `PI_SUBAGENT_STATE_CWD`, `registerTypes`; remove "no dependency scheduling" only where it is no longer true of the pair.
- `AGENTS.md`: structure, where-to-look rows and code-map rows for `graph`; fix the "no tests" sentence.

## 5. Verification summary (definition of done)

- `cd plugins/pi && bun run check && bun run test` pass; `git add -A && nix flake check` passes at the repo root.
- Every transition outside the table in §3.5 is rejected by a test; a repeated transition, `apply` and `remediate` are no-ops by test.
- Two processes mutating one graph concurrently lose no update (store test) and `graph.json` equals the DB after every mutation.
- The harness tests of steps 8 and 9 pass without Pi, tmux or a model.
- The existing `subagents` tools behave as before (README checks 3 and 4 re-run after step 2).
- Step 11 was run and its five observations hold; what was observed is recorded in `graph/README.md` "Verification".
- A subagent cannot run the CLI (exit 2) and is blocked from `edit`/`write` on graph files.
- The user's checked-out branch and working tree are byte-identical before and after a full run (`git status`, `git rev-parse HEAD`).

## 6. Decisions taken and alternatives rejected

| Decision | Rejected | Why |
| --- | --- | --- |
| Nodes run as tmux-pane subagents through a new `subagents/api.ts` | Headless `pi -p --mode json`; hybrid | User choice. Visible and steerable; inherits registry, fallback/retry, env forwarding, trust handling. |
| The `/graph` session is planner and re-planner | Fresh re-planner subagent per failure; dedicated planner pane | User choice. It holds the plan context, can talk to the user, and makes the CLI rule one env check. Cost: its context grows on long runs. |
| Result on `graph/<id>/result`, user merges | Fast-forward the starting branch; leave node branches only | User choice. Never touches the checked-out branch. |
| Agents as Markdown in the extension, `mobile-qa` deferred | All four now; `catalog/agents` + a new pi renderer | User choice. No mobile MCP exists; no renderer or snapshot change. |
| Exactly one sink node | A special final-integration phase | Integration becomes an ordinary multi-input node validated against `plan.md`'s DoD; no extra code path. |
| Kebab-case folder slug, generated in code | `snake_case` identifier generated by an LLM | The brief's own example (`0001-user-auth-flow`) and `.agents/specs/` are kebab; a slug needs no model call. |
| SQLite WAL via `node:sqlite` | JSON + `flock` | The brief's preference; verified available in Pi's runtime with no dependency (finding 1). |
| Harness mutates through `store.ts` in-process | Spawning the CLI for every transition | Same code and the same transition table as the CLI; a process per transition buys nothing. |
| `sessions` table | A single `session_log` column | A node has work, validation, merge and respawned sessions; node totals are sums. |
| `remediates` link, inputs copied | Remediation node with the failed node as an input | Readiness means "all inputs `DONE`"; a `FAILED` input would never satisfy it. |
| Conflict resolution as a `merge` session of the node's `work_agent` | A fifth agent type; sending every conflict to the re-planner | The node's validator checks the outcome anyway; the re-planner is only involved when resolution fails. |
| Handoff and verdict in the graph folder | Committed inside the worktree | Identical paths on parallel branches would conflict at every merge. |
| Worktrees under the Pi agent dir | Inside `.agents/graphs/<id>/` | Searches and tools in the main checkout would see every file several times. |
| CLI as `node <dir>/cli.ts` | A `packages/pi-graph` wrapper on `PATH` | No Nix change; the planner gets the exact command line in its prompt. Revisit if typing it by hand becomes common. |
| Rework limit enforced in `remediate` | Trusting the re-planner to count | The circuit breaker must not depend on the model that is being limited. |

## 7. Risks and open points

- **Guard hook is best-effort.** A child can reach `graph.db` through a shell path the regex misses. The CLI env check is the firm barrier. If this proves insufficient, move `graph.db` out of the repo next to the worktrees and keep only `graph.json` in the graph folder.
- **Planner context growth.** Every failure report lands in the `/graph` session. Reports are capped (verdict findings, last message ≤ 4 KB). If long runs exhaust it, the fresh-re-planner option from the brainstorm is the fallback and needs a role token for the CLI.
- **Fresh worktrees lack untracked setup** (`node_modules`, `.env`). `worktree_setup` covers installs; secrets files are the user's to handle and the README says so.
- **Validators that write build output** into tracked paths will trip the clean-tree check and be respawned. The validator prompt says to keep the tree clean; watch for this in step 11.
- **tmux crowding** above `max_parallel = 4`; the default stays 4 and the README points at `tmux break-pane`.
- **Rate limits** with several builders on one model: mitigated by the existing round-robin `model` list on a type override.
- **`cost.total` is 0** for providers without pricing data, so `estimated_cost` can under-report; tokens are always exact.
- **MCP tool name** for the validator allowlist is unverified until step 10.
- **Two Pi processes on one graph**: `harness_pid` with a liveness check prevents a second loop; a stale pid from a crashed process is taken over.

## 8. Follow-ups (not in this plan)

1. `mobile-qa`: add an Android/iOS MCP server to `catalog/mcp/`, then `agents/mobile-qa.md`.
2. `/graph-clean <id>`: delete node branches and the worktree directory of a finished graph.
3. Adding new nodes mid-run, if re-planning turns out to need more than remediation.
