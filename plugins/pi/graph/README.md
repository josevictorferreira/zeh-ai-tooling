# graph

Deterministic DAG execution of development tasks on top of [`subagents`](../subagents/): plan a task interactively with a Pi session into a validated DAG of work/validation nodes, confirm once with `/graph-start`, and let a TypeScript harness execute nodes in parallel git worktrees (each in its own live tmux pane) without ever touching your checked-out branch.

Design and decisions: [`.agents/specs/0004-graph/plan.md`](../.agents/specs/0004-graph/plan.md).

## Commands

| Command | Does |
| --- | --- |
| `/graph [--plan <file>] <goal>` | Creates `.agents/graphs/NNNN-<slug>/` (`graph.db` in WAL mode, `graph.json`, `.gitignore`; the slug is the first five content words of the goal, stop words dropped), kicks off interactive planning in the current Pi session, and points the planner at `skill/SKILL.md` and `cli.ts`. With `--plan`, the file is copied to `plan.md` and the planner skips brainstorming and goes straight to building the DAG.  The kickoff prompt offers the previous graph's settings (`worktree_setup`, timeouts) as defaults, and points the planner at files the goal mentions as `@path` instead of starting with brainstorming. |
| `/graph-start [id]` | Runs environment and DAG pre-flight checks. In `PLANNING`, renders the full topology and asks for confirmation (`Yes`/`No`) before transitioning to `RUNNING`. In `RUNNING` (resume after `/graph-stop` or Pi restart), skips confirmation and resumes immediately. Tab after the command completes `id` from the repo's unfinished graphs, newest first. |
| `/graph-status [id] [--log]` | Prints the ASCII topology with per-node states, SHAs, elapsed times, provider-reported tokens, cost (when non-zero), the session file of every running node, the tmux attach command, and the merge command when `DONE`. `--log` appends the last 40 harness events. |
| `/graph-stop` | Stops the active harness loop cleanly (closing running panes and clearing `harness_pid`) while leaving `status: RUNNING` so `/graph-start` can resume from the last durable state. Quitting Pi instead leaves running nodes working in their panes; the next `/graph-start` adopts them (their task records live under the per-graph registry root `graph-<id>`, not the Pi session) and their time budget keeps counting. |
| `/graph-merge [id]` | For a `DONE` graph: lists the decisions taken without you and the items left for your review and asks to confirm, refuses on a dirty checkout, asks before merging into a branch other than the graph's base, runs `git merge --no-ff graph/<id>/result` (aborting on conflict), then deletes the graph's branches. |
| `/graph-clean [id] [--force]` | Deletes all `graph/<id>/*` branches once `graph/<id>/result` is merged into `HEAD` (or unconditionally with `--force`). |

No model-facing tools are registered. The planner/re-planner drives graph mutations strictly through the standalone CLI (`cli.ts`).

## Standalone CLI (`node cli.ts`)

`cli.ts`, `store.ts`, `preflight.ts`, and `render.ts` depend only on Node 24 built-ins (`node:sqlite`, `node:fs`, etc.) with erasable TypeScript — no build step, no Pi runtime required.

```sh
node plugins/pi/graph/cli.ts <graph-dir> <command> [args]
```

| Command | Allowed state | Does |
| --- | --- | --- |
| `apply <file\|->` | `PLANNING` only | Declaratively replaces all nodes and settings in one transaction (idempotent). Prints `note:` hints, e.g. a mobile node on the default validator. |
| `validate` | Any | Runs DAG pre-flight checks (schema, acyclicity, single sink, known agents). |
| `show [node]` | Any | Prints the full graph snapshot or one node (with sessions) as JSON. |
| `render [--mermaid]` | Any | Prints the ASCII layer topology or a Mermaid flowchart. |
| `update-node <id> <file>` | Node `WAITING` | Patches task description, DoD, agents, or models on a waiting node. |
| `remediate <id> <file> --class implementation\|spec [--human] [--decision <text>]` | Node `FAILED` (or `NEEDS_HUMAN` with `--human`) | Atomically inserts remediation node `R` (the file may override agents and models, and set `validation_only` to only re-run the check), copies inputs, rewires downstream inputs from `<id>` to `R`, increments `rework_depth` (enforcing `max_rework_depth`; `--human` resets depth to `0`). |
| `escalate <id> --class spec\|implementation --reason "<text>"` | Node `FAILED` | Marks node `NEEDS_HUMAN`, pausing only its downstream branch. |
| `retry <id> [--work-model M] [--validator-model M]` | Node `FAILED` with `failure_phase = crash` | Returns the node to where it failed (`VALIDATING`, or `WAITING` keeping its committed work) with fresh respawn/provider budgets; no new node, no rework depth. |
| `accept <id> --reason "<text>"` | Node `FAILED` or `NEEDS_HUMAN` with a commit | Records the user's decision to take the node's commit as it stands: the node becomes `DONE` with no new node and no validator session, and the reason is logged as an `accepted` event. |
| `log [--tail N] [--node id] [--json]` | Any | Prints the harness event log (`events.jsonl`). |

Invoking `cli.ts` with `PI_SUBAGENT_TASK` set exits with code `2` before opening the database.

`apply`, `update-node`, `remediate`, `escalate`, `retry` and `accept` refuse (exit `1`) while a live harness runs code other than the CLI's: Pi loads the extension once, but `cli.ts` runs fresh on every call, so after an update an old harness would misread new state (for example, ignore `retry`'s resume point and restart the node from its inputs). The harness records a hash of the extension's sources (`version.ts`) as `meta.harness_version` when it starts; `/graph-start` likewise refuses when the extension on disk changed after Pi loaded it.

## Agents

Built-in graph agent types (registered via `subagents/types.ts`'s `registerTypes` and overridable with `~/.pi/agent/subagents/<name>.md`):

| Agent | Role | Tools |
| --- | --- | --- |
| `builder` | Default `work_agent` (and merge conflict resolution) | All tools |
| `validator` | Default `validator_agent` (independent diff/test verification) | `read, grep, find, ls, bash, write` (guarded to `verdict.json` only), `lsp, codegraph_explore, codegraph_node, codemode, tool_search` |
| `web-qa` | Optional `validator_agent` for browser/UI nodes | Same as `validator` + Playwright/DevTools MCP tools, skills `browser-dev-cycle`, `adversarial-ux-test`, `agent-browser`, `exploratory-testing`, `agentic-browser-testing`, `a11y-debugging`, `debug-optimize-lcp`, `web-perf` |
| `mobile-qa` | Optional `validator_agent` for mobile UI nodes (Android emulator / iOS simulator) | Same as `validator`, skills `android-emulator-qa` (bundled), `agent-device`, `android-emulator`, `ios-simulator`, `dogfood` |
| `api-qa` | Optional `validator_agent` for HTTP API nodes | Same as `validator`, skill `api-testing` |
| `security-reviewer` | Optional `validator_agent` for nodes touching auth, input handling, secrets or data access | Same as `validator`, skill `security-review` |
| `reviewer` | Optional `validator_agent` (typically on the sink) that also checks documented repo standards | Same as `validator`, skill `code-review` |
| `debugger` | Optional `work_agent` for remediation nodes: root cause, regression test, fix | All tools, skills `systematic-debugging`, `test-driven-development`, `verification-before-completion` |
| `investigator` | Default `work_agent` of research nodes (`research: true`): answers questions from the code and current docs, writes `findings.md` with sources; read-only, no validator | `read, grep, find, ls, bash, write` (guarded to the node directory and scratch), `lsp, web_search, web_fetch, context7_resolve_library_id, context7_query_docs, codemode, tool_search` |
| `designer` | Optional `work_agent` for design nodes: UI/UX, web and mobile mockups, wireframes, infographics, design systems, visual assets | All tools, skills `frontend-design`, `wireframe`, `canvas-design`, `design-system`, `design-critique`, `mobile-ios-design`, `mobile-android-design`, `design-md`, `logo-design`, `agent-browser`, `a11y-debugging` |

Agent frontmatter may also set `fallbackModel` (used when relaunching after a provider error; every bundled agent falls back to the other default model). The harness never gates a node on the environment: an agent that needs a device or service starts it itself (`mobile-qa` boots an emulator when none is connected).

Default models are set in each agent's frontmatter: `builder` and the QA validators (`validator`, `web-qa`, `mobile-qa`, `api-qa`) run on `velox/glm-5-4`; `reviewer`, `security-reviewer`, `debugger` and `designer` run on `velox/radagast`; `investigator` runs on `velox/deepseek-v4-flash`. A node's `work_model` / `validator_model` replaces the default for that node.

Skill names resolve from `~/.pi/agent/skills/` (the catalog). A name that matches a directory under [`agent-skills/`](agent-skills/) resolves there instead: those skills ship with this extension, are not installed globally, and so are visible only to the agents that list them (`android-emulator-qa` → `mobile-qa`). `mobile-qa` needs `adb` and a running emulator on the host (or the `agent-device` CLI on `PATH`); it never installs tooling.

## Git, Worktrees, and Artifacts

- **Zero mutation of your checkout:** Every node runs on its own branch `graph/<id>/<node>` in an isolated worktree outside the repo:
  `$XDG_STATE_HOME/pi/graph/<cwd-slug>/<graph-id>/<node-id>/` (default `~/.local/state/pi`, override with `PI_STATE_DIR`). Not under `~/.pi/agent`: a Nix rebuild moves that directory aside and copies it back, and a worktree caught in that window disappears under its session.
- **Result branch:** When the single sink node reaches `DONE`, the harness points `graph/<id>/result` at the sink's validated `commit_sha`. Merge whenever ready (`git merge --no-ff graph/<id>/result`).
- **Per-graph state (`.agents/graphs/<id>/`):**
  - `graph.db` (gitignored, SQLite WAL) — authoritative state.
  - `graph.json` — atomic JSON snapshot exported on every mutation.
  - `plan.md` — planner-authored specification (never overwritten by CLI or harness).
  - `nodes/<node>/handoff.md` and `nodes/<node>/verdict.json` — builder handoff and independent validator verdict.
  - `nodes/<node>/findings.md` — a research node's output (in place of `handoff.md`), quoted into its dependents' work prompts.
  - `nodes/<node>/blocked.md` — written by a builder that finds the task impossible as specified; fails the node (phase `blocked`) and hands the question to the planner.
  - `nodes/<node>/cleanup.sh` — commands a session registers to stop what it started; run and removed by the harness whenever a session of that node ends.
  - `events.jsonl` — append-only harness log (launch, time warning, timeout, respawn + reason, provider backoff, setup, merge, cleanup, failure notice, done).
- **Scratch:** each node gets `<tmpdir>/pi-graph/<graph-id>/<node>/` (`PI_GRAPH_SCRATCH`) for QA scripts, screenshots and logs.

## Safety & Failure Handling

- **Time budget per session:** `node_timeout_min` applies to each session (work, merge, validation) from its own launch, so a slow builder no longer eats the validator's time. At 80% the session gets a steer ("N minutes left: commit, write the handoff / verdict, stop"); at 100% it is closed and respawned, and the replacement prompt quotes the last message of the interrupted session. `started_at` is the node's real start and never resets.
- **Telemetry:** a session's file is recorded on the first poll that reports it, token totals of running sessions are refreshed every minute, and timed-out sessions keep their file and usage. Every closed session stores a `reason`.
- **Provider errors:** the child first retries in-session (see `subagents`). If the session still ends on a provider error, the harness relaunches after 30 s, 2 min and 5 min, switching to the agent's `fallbackModel`; these retries do not count against the two crash respawns. When they run out, the node fails with phase `crash` and the failure message names the error, model, session file and any committed work, and offers `retry`. An unreachable provider (DNS failure, refused or timed-out connection) is an outage, not an error budget: after the same three waits the harness relaunches every 10 minutes until the provider answers, and never fails the node for it.
- **Failure notices are sent once** (`failure_notified_at` is persisted), not again on every `/graph-start`.
- **Background `worktree_setup`:** setup runs asynchronously; the node shows `(setting up)` and the harness keeps polling other nodes. A setup interrupted by a restart is redone.
- **Dead sessions:** a session is respawned only after it looks dead on 3 polls in a row (a tmux that does not answer counts as alive, not as "pane gone"). Before any relaunch the old pane must be confirmed closed; while it cannot be (`close-failed` event), the node waits (`close-wait`) and retries every 15 s rather than run a second session in the same worktree.
- **Broken worktrees:** a worktree whose git metadata is gone (its admin dir pruned) is detected within a minute while a session runs, or on recovery, and rebuilt from the node's branch; the session is relaunched without using a respawn. A worktree that cannot be deleted (files a rootless container wrote under a sub-uid; `podman unshare rm` is tried) is logged as `worktree-remove-failed` instead of crashing Pi, and any other error in a harness step is logged as `harness-error` and retried on the next tick.
- **Your checkout is read-only to nodes:** the child guard blocks git commands that would change the repository you launched the graph from (`cd <repo> && git reset`, `git -C <repo> commit`, …); reads (`log`, `show`, `diff`, `status`) stay allowed.
- **Model caps:** launches follow `subagents.models` (see [`subagents`](../subagents/README.md#model-caps)): a node uses its agent's or its own model while it has a free slot, else the next listed model with one. When all are full the node stays where it is, logs one `pool-wait` event and retries every 15 s; the wait counts against neither its time budget nor its respawns. After a provider error the relaunch goes to the first other listed model with a free slot instead of the agent's `fallbackModel`.
- **Exclusive resources:** nodes with a common `locks` entry never run concurrently.
- **Validation-only nodes** (`validation_only: true`) merge their inputs and launch only the validator.
- **Research nodes** (`research: true`, default agent `investigator`) take at most one input and must have a dependent. They skip `worktree_setup` when run by `investigator` (a QA agent doing a report-only run gets it), change no code and get no validator: the harness checks `findings.md` itself (non-empty, a `## Sources` section, and every backticked repo path exists), nudges on a miss (see completion nudges), then marks the node `DONE` at the commit it started from and discards the worktree. Dependents get the findings in their prompt.
- **Completion nudges:** a session that ends without its required output (commit + `handoff.md`, `findings.md` or `verdict.json`) is nudged once. It is nudged again, up to 3 times, only if it made tool calls since the previous nudge, so an agent that keeps working but stops early is not failed while one that just replies is. A work session with no new commit is told to record a deliberate no-op with `git commit --allow-empty` rather than invent an edit.
- **Builder blockers:** `blocked.md` fails the node with phase `blocked` and the planner gets a `graph-failure` message, skipping a doomed validation.
- **Planner decisions:** the planner settles blockers and spec failures itself and only escalates to `NEEDS_HUMAN` for missing access, actions outside the repository, a change to what the feature does, or something `plan.md` says to ask about. `remediate` then requires `--decision`, as does `update-node` when it changes a Definition of Done on a started graph. Decisions, accepted nodes and `plan.md`'s `## Review at Merge` items are listed when the graph finishes and again, with a confirmation, by `/graph-merge`.
- **Stalls:** when nothing can run, the harness posts a `graph-stalled` message listing each blocking node, its state and how to resume. `/graph-start` on an already stalled graph repeats it with each node's failure reason, since failure reports are delivered only once. The same stall also goes to the desktop through `NOTIFY_COMMAND` (default `notify-send`, off with `NOTIFY_ENABLED=0`), as in the [`notify`](../notify/) extension.
- **Baseline checks:** `settings.baseline_checks` lists the gate commands node DoDs rely on. `/graph-start` runs them on the base commit before the confirmation (15 minutes each at most); if one fails the graph stays in `PLANNING` and the planner gets a `graph-baseline` message with the output.
- **Unverified criteria:** a validator marks a criterion it could not check `unverified` instead of `fail`. When a verdict has unverified findings and no failed one, the harness keeps it as `verdict.partial.json` and launches one more validator that carries the passed findings over and checks only the rest. A second incomplete verdict fails the node as before.
- **Restarts:** a session found dead on a harness's first tick died with the previous harness. It is relaunched in the same worktree without using the node's respawn budget, and its replacement is given the old session's last message and transcript path.
- **Host and remote side effects:** agents are told not to touch processes, devices, port mappings or caches they did not start, to register cleanup commands, and to change remote systems only within the plan's `allowed_side_effects` (passed into every node prompt).
- **Graph children** run with `CODEGRAPH_DISABLE=1` (worktrees have no index) and without the `hindsight_retain` tool (unvalidated work must not become a stored lesson).

- **Unbiased validation:** Validators receive only the node's `definition_of_done`, `start_sha..commit_sha`, and `verdict.json` path — never the builder's `handoff.md` or prose; the guard blocks reading any `handoff.md` under the graph directory, and `validate` rejects a DoD that mentions it. If a validator dirties the worktree or moves `HEAD`, the harness resets to `commit_sha` and respawns (up to 3 respawns).
- **Child guardrails:** Every graph subagent loads `graph/index.ts` in child mode (`PI_GRAPH_DIR` set), blocking `write`/`edit` outside its own `nodes/<node>/` directory under `graphDir` and blocking `bash` commands that name `graph/cli.ts` or this graph's `graph.db` / `graph.json`. Validators may `write` only their verdict, the cleanup hook, and files under the scratch/temp directory; research sessions (`PI_GRAPH_ROLE=research`) only their node directory and the scratch/temp directory.
- **Managed subagents:** Graph panes launch with `managed: true` and `PI_SUBAGENT_STATE_CWD = <repoRoot>` in tmux window `graph-<id>`, so `subagents`'s own poller and tools ignore them and never leak `subagent-result` messages into the planner.
- **Re-planning on failure:** When a node reaches `FAILED`, the harness steers the planner session with a `graph-failure` message containing structured findings so the planner can `remediate`, `retry` (infrastructure failures) or `escalate` via the CLI.

## Tests

```sh
cd plugins/pi
bun run check
bun run test
```
