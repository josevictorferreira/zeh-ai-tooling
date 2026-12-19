# subagents

Delegate work from a Pi agent to **subagents**: separate, fully interactive `pi` processes, each in its own tmux pane, in the same working directory, with a type-specific system prompt, model, tool allowlist and skill set. The user can watch and type into every pane. Each time a subagent finishes a turn, the launching agent is interrupted with the result (Pi `steer` delivery), decides what to do, and continues. Subagents can launch subagents of their own; every descendant of one root Pi session lands in the same tmux session.

Design and decisions: `.agents/specs/0003-subagents/plan.md`.

## Tools (model-facing)

| Tool | Parameters | Does |
| --- | --- | --- |
| `subagent_launch` | `type`, `title` (≤ 80 chars), `prompt`, `model?` (`provider/id`, replaces the type's model for this launch) | Starts a pane running `pi --session-id <taskId> … "<prompt>"` and returns immediately with the task id and the child's tool list. An unknown model fails the launch. |
| `subagent_wait` | `taskIds?`, `timeoutSeconds?` (default 600, max 3600) | Blocks until one of the given (default: all open) subagents finishes a turn or exits and returns every result ready at that moment, instead of a `subagent-result` message. For when the launcher cannot continue without the result. |
| `subagent_check` | `taskId?` (id or unique prefix, ≥ 4 chars) | One line per own task, or the detail of one: status, model, turns, last result (≤ 64 KB), last 10 tool calls read from the child's session file. |
| `subagent_send` | `taskId`, `message` | Queues a follow-up user message for an open subagent; its reply arrives like any other result. |
| `subagent_close` | `taskId` | Closes the subagent and everything it launched: kills the pane, marks the task `closed`. |

A session only sees the tasks it launched itself (`parentSessionId` equals its own session id).

### Hand-back message

Every settled turn of a child produces one `subagent-result` custom message in the launcher, delivered with `deliverAs: "steer", triggerTurn: true`: after the launcher's current tool calls and before its next LLM call, or immediately if it is idle. Format:

```
subagent explorer "lsp hooks" (3f9c2a1b) finished turn 1 [stopReason: error] [fell back to velox/glm-5-3]

<final assistant text of the child, capped at 16 KB>

The subagent is still open: reply with subagent_send to continue it, or subagent_close when done.
```

Turns started by the user typing into the pane are handed back too. A child whose pane disappears is reported once as `exited`; when its last result was already delivered, that message carries only the header and footer.

The tool guidelines tell the launcher to keep working or end its turn while a subagent runs (a hand-back starts a new turn when it is idle), to use `subagent_wait` when it is blocked on a result, and never to `sleep` in bash or loop on `subagent_check`. The launch description lists each type's tools so the launcher does not ask a read-only type to run commands.

## Command

`/subagents [--all]` prints the launch tree of the current root (`<id8> <type> "<title>" <status> turns=<n> <model>`) and the `tmux attach` command for its tmux session. `--all` lists every root recorded for this directory, newest first (read-only history).

## Types

| Type | Default tools | Intent |
| --- | --- | --- |
| `explorer` | `read, grep, find, ls, codegraph_explore, codegraph_node, lsp` | Local recon: files with line ranges, entry points, data flow, risks, as a handoff brief. |
| `researcher` | `read, web_search, web_fetch, context7_resolve_library_id, context7_query_docs` | Research brief with conclusion, findings and sources. |
| `worker` | all | Implementation; reports changed files, verification commands, leftovers. |
| `oracle` | same as explorer | Second opinion: decision restated, risks, alternatives, one recommendation. |

Unknown names in a tool allowlist are ignored by Pi, so a type may list tools from sibling extensions that are not installed. A type without a `model` inherits the **launcher's current model**. A `model` list is assigned round-robin per launch of that type (counted per launcher process), so parallel subagents of one type spread over several models and their rate limits.

### Overrides: `~/.pi/agent/subagents/<type>.md`

```markdown
---
model: [velox/glm-5-3, velox/deepseek-v4-flash]
fallbackModel: google/gemini-2.5-flash-lite
tools: [read, grep, find, ls, bash]
skills: brainstorming, ./.pi/skills/repo-conventions
---
Prefer `rg` over `grep`. Always finish with a "Next steps" section.
```

- Frontmatter keys `model`, `fallbackModel`, `tools`, `skills` **replace** the built-in value (lists may be `a, b` or `[a, b]`).
- The body is **appended** to the built-in prompt.
- A file whose name is not a built-in type defines a new type; it needs `description` in the frontmatter and a body.
- `skills` entries are looked up as `~/.pi/agent/skills/<name>` then `<cwd>/.pi/skills/<name>`; an entry containing `/` is a path (relative to the cwd). The child is started with `--no-skills` plus one `--skill` per entry. An entry that resolves to nothing fails the launch.
- Files are read on every launch; edits apply without restarting Pi.

The child's system prompt is a fixed base ("you are a subagent of type X launched by another agent; your final message each turn is delivered verbatim to it…") + its tool allowlist, when the type has one, with an instruction to report what those tools could not do + type prompt + override body, passed through `--append-system-prompt <file>`.

## Model caps

`subagents.models` in `~/.pi/agent/settings.json` (nix: `zeh.ai.harnesses.pi.subagentModels`) caps how many subagents may use each model at once:

```json
{ "subagents": { "models": [
  { "model": "velox/radagast", "max": 2 },
  { "model": "velox/glm-5-4", "max": 3 },
  { "model": "velox/deepseek-v4-flash", "max": 2 }
] } }
```

- A slot is held by every open subagent on the machine (any repo, any root session, graph nodes included) whose pane is alive, idle ones too; a record without a pane yet counts for 2 minutes.
- A launch uses its own model (the `model` parameter, a graph node's model, or the type's) when that model is unlisted or has a free slot; otherwise the first listed model with a free slot.
- When every listed model is full, `subagent_launch` waits for a slot (up to 10 min, then fails telling the launcher to close subagents it no longer needs); the graph harness keeps the node and retries every 15 s.
- Choosing a model and writing the task record happen under one lock per Pi process, so parallel launches respect the caps; two Pi processes launching in the same instant can still overshoot by one.
- No list (or an empty one) means no caps.

## Fallback model and retry

Pi's own retry (`retry.*` in settings) runs first; `agent_settled` reports an error only after it gave up. The child then recovers:

- With a `subagents.models` list, the fallback is the first other listed model with a free slot (the type's `fallbackModel` is ignored); with none free, it retries the same model as below.
- With `fallbackModel` on the type (and no list), the first error makes it switch itself (`pi.setModel`), record `fellBack`, and send itself "the model was switched; continue the task".
- Without one, or once it has switched, it waits 30 s, records `retried`, and sends itself "retrying on the same model; continue the task". It does so for up to 5 errors in a row; any request that succeeds starts the count over, so a long task survives an upstream that fails now and then (503, connection resets, an intermittent 404).

The pane and partial work are kept. The error after the last retry is handed back to the parent like any result, tagged `[fell back to …]` or `[retried]`.

## Files and environment

State lives outside the repository, keyed like skill-state's checkpoints:

```
$XDG_STATE_HOME/pi/subagents/<cwd slug>/<rootSessionId>/tasks/   (default ~/.local/state/pi; PI_STATE_DIR overrides)
  <taskId>.json        status, parent, type, title, pane, model, turns…
  <taskId>.result.md   last final assistant text (overwritten each turn)
  <taskId>.inbox.jsonl follow-ups from subagent_send
  <taskId>.system.md   assembled system prompt
  <taskId>.prompt.md   initial prompt, read by the pane's shell
```

One file per task: the launcher writes it once, then only the child, then only the closer, so no locking is needed. Writes are tmp-then-rename.

Panes start from the tmux server's environment, which may predate the shell holding your API keys. The launcher therefore passes with `-e` every variable of its own environment whose value differs from `tmux show-environment -g`, except `PI_SUBAGENT_*`, `TMUX*`, `TERM*`, `SHLVL`, `PWD`, `OLDPWD` and `_`. When no tmux server runs yet, tmux starts one from the launcher's environment and nothing is forwarded. Forwarded values, secrets included, appear briefly in the `tmux` client's argv and stay in the pane's environment.

Panes also receive three variables: `PI_SUBAGENT_TASK` (task id = the child's session id), `PI_SUBAGENT_ROOT` (root session id, inherited unchanged by grandchildren), `PI_SUBAGENT_PARENT` (launching session id). `PI_SUBAGENT_TASK` switches the extension into the child role in that process.

When this extension is loaded from a repo checkout with `-e` (as opposed to `~/.pi/agent/extensions` or `<cwd>/.pi/extensions`), the launcher adds `-e <this index.ts>` to the child command so the child role is present there too. If a copy is also installed in one of those places, the launcher must have been started with `-ne` (the two copies' tools would conflict), so the child gets `-ne -e <this index.ts>` as well; such a dev-mode child has no sibling extensions.

## tmux

- When the launcher runs inside tmux, panes open in a `subagents` window of its own session. The window is created in the background, so the launcher's window stays selected; switch to it to watch. Roots sharing a tmux session share that window.
- When the launcher is outside tmux, the root gets its own session named `pi-<pi session name or cwd basename>` (`.` and `:` become `_`). A name another session already holds gets the root id8 appended. The session is tagged with the `@pi_root` user option and always found by that tag, so `/name` in the root renames it. The first subagent *is* the first pane (no idle shell); `/subagents` prints the attach command.
- One pane per task, `tiled` layout. Each pane is titled with the first three words of its task title in snake_case (`Find auth middleware usage` → `find_auth_middleware`, accents stripped). `allow-set-title` is turned off for the pane so pi's own terminal title does not replace it, and the window gets `pane-border-status top` so the title is visible.
- A pane cannot answer pi's project-trust prompt, so each child gets `--approve` or `--no-approve` matching the launcher's own trust decision.
- More than about four concurrent subagents gets cramped. `tmux break-pane -d` moves a pane to its own window; the pane id is kept, so it is still tracked.
- Panes get the tmux server's environment plus the launcher's differing variables (see above), so a tmux server started before your keys were exported no longer breaks children.
- Quitting a Pi session closes every subagent it launched (recursively); a root outside tmux also kills its tmux session once it has no panes. Task files are kept as history.

## Programmatic API (for sibling extensions)

Sibling extensions (such as [`graph`](../graph/)) can drive `subagents` programmatically via `api.ts` and `types.ts`:

- `registerTypes(defs)` (`types.ts`): registers additional built-in types on `globalThis[Symbol.for("my-pi-agent-plugins.subagents.types")]` so they resolve across Pi's per-extension module graphs and remain overridable by `~/.pi/agent/subagents/<type>.md`.
- `launchTask`, `closeTask`, `sendToTask`, `readTaskStatus` (`api.ts`): support `managed: true` (omits the task from `subagents`'s own poller, model-facing tools and `session_shutdown`: the owner closes it), `root` (registry root for the record instead of the launcher's session, so an owner that outlives one Pi session finds its tasks again), `cwd` (run the pane in a worktree), `stateCwd` / `PI_SUBAGENT_STATE_CWD` (keep task files under the root repo's state directory), `window` (place panes in a dedicated tmux window), `extraEnv`, and `extensions`. `sendToTask(..., { steer: true })` makes a busy child take the message as a steer (between tool calls) instead of a follow-up after its turn.

## Limits and failure policy

- No `tmux` or `pi` on `PATH`, unknown type, unresolvable skill, unknown or foreign task id: readable tool error, nothing launched.
- tmux failures (bad server, no permission) are returned with tmux's stderr; the pre-written record is removed.
- tmux rejects a command line over about 16 KB (`command too long`). The prompt is therefore passed as `"$(cat <taskId>.prompt.md)"` and does not count; the forwarded environment still does.
- Caps: result in the hand-back and `subagent_wait` 16 KB, in `subagent_check` 64 KB; tool-call tail 10 entries × 80 chars.
- No dependency scheduling, no result piping between tasks, no per-launch overrides other than `model`, no Windows/non-tmux backend.
- The launcher polls task files and `tmux list-panes` every 1.5 s while a task is starting or running, and every 10 s once all open tasks are idle and handed back. It stays fast for 30 s after a launch or `subagent_send`. The child polls its inbox every 1.5 s.

## Verification

There is no test suite. Checks that were run (scratch scripts, not committed):

1. `state.ts`/`types.ts`: tree and prefix resolution, inbox offsets, result capping, override merge (`tools` replaced, body appended), user-defined type, skill resolution and its failure.
2. `tmux.ts` against a private server (`tmux -L subagents-test`): panes added to a background window of an existing session with their titles kept against an OSC title change, session created with the first pane, per-pane env and cwd visible inside the pane, listing, kill, kill-when-empty; `shellQuote` round-trips quotes, `$`, backticks and newlines through `sh`, `bash` and `zsh`.
3. Child role in print mode (`PI_SUBAGENT_TASK=… pi --session-id … -p "Reply with the single word pong"`): record goes `running → idle (turns 1) → exited`, `sessionFile` set, `result.md` holds the reply; with an invalid primary key and `fallbackModel` set, the child switched models and still answered.
4. End to end with an interactive parent in tmux: see the commit message of the launcher commit for the scenario and observed screen output.
