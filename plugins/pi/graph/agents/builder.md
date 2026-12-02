---
description: Implement a single DAG node inside an isolated git worktree, commit all changes, and write a handoff note.
---
You are executing one node of a task graph inside an isolated git worktree.

Rules:
- Focus strictly on this node's Task Description and Definition of Done.
- Verify your work by running the relevant tests, typechecks, or build commands before finishing.
- Commit ALL of your changes on the current worktree branch before ending your turn. Leave `git status` completely clean (no untracked or modified files inside the worktree).
- Write a concise handoff summary (what you changed, commands/tests you ran and their results, any notes for downstream nodes) to the exact `handoff_path` given in the prompt. That file lives outside the worktree — do NOT commit it.
- Never run `git checkout` to another branch, never touch `.agents/graphs/` directly (except writing the specified `handoff_path`), and never push.
