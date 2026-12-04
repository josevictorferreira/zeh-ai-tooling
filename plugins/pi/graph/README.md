# graph

Deterministic DAG execution of development tasks on top of [`subagents`](../subagents/): plan a task interactively with a Pi session into a validated DAG of work/validation nodes, confirm once with `/graph-start`, and let a TypeScript harness execute nodes in parallel git worktrees (each in its own live tmux pane) without ever touching your checked-out branch.

Design and decisions: [`.agents/specs/0004-graph/plan.md`](../.agents/specs/0004-graph/plan.md).

## Commands

| Command | Does |
| --- | --- |
| `/graph <goal>` | Creates `.agents/graphs/NNNN-<slug>/` (`graph.db` in WAL mode, `graph.json`, `.gitignore`), kicks off interactive planning in the current Pi session, and points the planner at `skill/SKILL.md` and `cli.ts`. |
| `/graph-start [id]` | Runs environment and DAG pre-flight checks. In `PLANNING`, renders the full topology and asks for confirmation (`Yes`/`No`) before transitioning to `RUNNING`. In `RUNNING` (resume after `/graph-stop` or Pi restart), skips confirmation and resumes immediately. |
| `/graph-status [id]` | Prints the ASCII topology with per-node states, SHAs, elapsed times, tokens, cost, tmux attach command, and merge command when `DONE`. |
| `/graph-stop` | Stops the active harness loop cleanly (closing running panes and clearing `harness_pid`) while leaving `status: RUNNING` so `/graph-start` can resume from the last durable state. |
| `/graph-clean [id] [--force]` | Deletes all `graph/<id>/*` branches once `graph/<id>/result` is merged into `HEAD` (or unconditionally with `--force`). |

No model-facing tools are registered. The planner/re-planner drives graph mutations strictly through the standalone CLI (`cli.ts`).

## Standalone CLI (`node cli.ts`)

`cli.ts`, `store.ts`, `preflight.ts`, and `render.ts` depend only on Node 24 built-ins (`node:sqlite`, `node:fs`, etc.) with erasable TypeScript — no build step, no Pi runtime required.

```sh
node plugins/pi/graph/cli.ts <graph-dir> <command> [args]
```

| Command | Allowed state | Does |
| --- | --- | --- |
| `apply <file\|->` | `PLANNING` only | Declaratively replaces all nodes and settings in one transaction (idempotent). |
| `validate` | Any | Runs DAG pre-flight checks (schema, acyclicity, single sink, known agents). |
| `show [node]` | Any | Prints the full graph snapshot or one node (with sessions) as JSON. |
| `render [--mermaid]` | Any | Prints the ASCII layer topology or a Mermaid flowchart. |
| `update-node <id> <file>` | Node `WAITING` | Patches task description, DoD, agents, or models on a waiting node. |
| `remediate <id> <file> --class implementation [--human]` | Node `FAILED` (or `NEEDS_HUMAN` with `--human`) | Atomically inserts remediation node `R`, copies inputs, rewires downstream inputs from `<id>` to `R`, increments `rework_depth` (enforcing `max_rework_depth`; `--human` resets depth to `0`). |
| `escalate <id> --class spec\|implementation --reason "<text>"` | Node `FAILED` | Marks node `NEEDS_HUMAN`, pausing only its downstream branch. |

Invoking `cli.ts` with `PI_SUBAGENT_TASK` set exits with code `2` before opening the database.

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
| `designer` | Optional `work_agent` for design nodes: UI/UX, web and mobile mockups, wireframes, infographics, design systems, visual assets | All tools, skills `frontend-design`, `wireframe`, `canvas-design`, `design-system`, `design-critique`, `mobile-ios-design`, `mobile-android-design`, `design-md`, `logo-design`, `agent-browser`, `a11y-debugging`, `vision-tools` |

Default models are set in each agent's frontmatter: `builder` and the QA validators (`validator`, `web-qa`, `mobile-qa`, `api-qa`) run on `velox/glm-5-4`; `reviewer`, `security-reviewer`, `debugger` and `designer` run on `velox/radagast`. A node's `work_model` / `validator_model` replaces the default for that node.

Skill names resolve from `~/.pi/agent/skills/` (the catalog). A name that matches a directory under [`agent-skills/`](agent-skills/) resolves there instead: those skills ship with this extension, are not installed globally, and so are visible only to the agents that list them (`android-emulator-qa` → `mobile-qa`). `mobile-qa` needs `adb` and a running emulator on the host (or the `agent-device` CLI on `PATH`); it never installs tooling.

## Git, Worktrees, and Artifacts

- **Zero mutation of your checkout:** Every node runs on its own branch `graph/<id>/<node>` in an isolated worktree outside the repo:
  `~/.pi/agent/graph/<cwd-slug>/<graph-id>/<node-id>/`.
- **Result branch:** When the single sink node reaches `DONE`, the harness points `graph/<id>/result` at the sink's validated `commit_sha`. Merge whenever ready (`git merge --no-ff graph/<id>/result`).
- **Per-graph state (`.agents/graphs/<id>/`):**
  - `graph.db` (gitignored, SQLite WAL) — authoritative state.
  - `graph.json` — atomic JSON snapshot exported on every mutation.
  - `plan.md` — planner-authored specification (never overwritten by CLI or harness).
  - `nodes/<node>/handoff.md` and `nodes/<node>/verdict.json` — builder handoff and independent validator verdict.

## Safety & Failure Handling

- **Unbiased validation:** Validators receive only the node's `definition_of_done`, `start_sha..commit_sha`, and `verdict.json` path — never the builder's `handoff.md` or prose. If a validator dirties the worktree or moves `HEAD`, the harness resets to `commit_sha` and respawns (up to 3 respawns).
- **Child guardrails:** Every graph subagent loads `graph/index.ts` in child mode (`PI_GRAPH_DIR` set), blocking `write`/`edit` outside its own `nodes/<node>/` directory under `graphDir` and blocking `bash` access to `graph/cli.ts`, `graph.db`, or `graph.json`.
- **Managed subagents:** Graph panes launch with `managed: true` and `PI_SUBAGENT_STATE_CWD = <repoRoot>` in tmux window `graph-<id>`, so `subagents`'s own poller and tools ignore them and never leak `subagent-result` messages into the planner.
- **Re-planning on failure:** When a node reaches `FAILED`, the harness steers the planner session with a `graph-failure` message containing structured findings so the planner can `remediate` or `escalate` via the CLI.

## Tests

```sh
cd plugins/pi
bun run check
bun run test
```
