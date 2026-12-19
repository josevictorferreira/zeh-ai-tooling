import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOWED_TRANSITIONS,
  applyGraph,
  closeSession,
  escalate,
  exportSnapshot,
  init,
  insertSession,
  load,
  open,
  patchMeta,
  patchNode,
  patchSession,
  remediate,
  retryNode,
  transition,
  type NodeState,
} from "./store.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-store-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ALL_STATES: NodeState[] = ["WAITING", "WORKING", "VALIDATING", "DONE", "FAILED", "NEEDS_HUMAN"];

test("init creates the schema in WAL mode and writes initial graph.json", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-demo", goal: "Build demo" });
    try {
      const row = store.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(row.journal_mode.toLowerCase(), "wal");
      const snap = load(store);
      assert.equal(snap.meta.id, "0001-demo");
      assert.equal(snap.meta.goal, "Build demo");
      assert.equal(snap.meta.status, "PLANNING");
      assert.equal(snap.meta.max_parallel, 4);
      assert.equal(snap.meta.max_rework_depth, 2);
      assert.equal(snap.meta.node_timeout_min, 90);
      assert.deepEqual(snap.nodes, []);
      const onDisk = JSON.parse(readFileSync(join(dir, "graph.json"), "utf8"));
      assert.deepEqual(onDisk, snap);
    } finally {
      store.close();
    }
  });
});

test("every allowed transition succeeds and every disallowed pair throws", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-trans", goal: "Test transitions" });
    try {
      applyGraph(store, {
        nodes: [
          { id: "n1", task_description: "t", definition_of_done: "d" },
        ],
      });

      // Test every disallowed pair before touching DB
      for (const from of ALL_STATES) {
        for (const to of ALL_STATES) {
          if (ALLOWED_TRANSITIONS[from].includes(to)) continue;
          assert.throws(
            () => transition(store, "n1", from, to),
            /invalid transition/,
            `expected ${from} -> ${to} to be rejected`,
          );
        }
      }

      // Walk all allowed paths
      // Path 1: WAITING -> WORKING -> VALIDATING -> DONE
      transition(store, "n1", "WAITING", "WORKING", { started_at: "2026-12-02T00:00:00Z" });
      assert.equal(load(store).nodes[0].state, "WORKING");
      transition(store, "n1", "WORKING", "VALIDATING", { commit_sha: "abc123" });
      assert.equal(load(store).nodes[0].state, "VALIDATING");
      transition(store, "n1", "VALIDATING", "DONE", { completed_at: "2026-12-02T00:10:00Z" });
      assert.equal(load(store).nodes[0].state, "DONE");

      // Path 2: WAITING -> WORKING -> FAILED -> NEEDS_HUMAN
      applyGraph(store, {
        nodes: [
          { id: "n2", task_description: "t", definition_of_done: "d" },
          { id: "n3", task_description: "t", definition_of_done: "d" },
        ],
      });
      transition(store, "n2", "WAITING", "WORKING");
      transition(store, "n2", "WORKING", "FAILED", { failure_phase: "work", failure_reason: "no commit" });
      assert.equal(load(store).nodes.find((n) => n.id === "n2")?.state, "FAILED");
      transition(store, "n2", "FAILED", "NEEDS_HUMAN", { failure_class: "spec", failure_reason: "impossible" });
      assert.equal(load(store).nodes.find((n) => n.id === "n2")?.state, "NEEDS_HUMAN");

      // Path 3: WAITING -> WORKING -> VALIDATING -> FAILED
      transition(store, "n3", "WAITING", "WORKING");
      transition(store, "n3", "WORKING", "VALIDATING");
      transition(store, "n3", "VALIDATING", "FAILED", { failure_phase: "validation" });
      assert.equal(load(store).nodes.find((n) => n.id === "n3")?.state, "FAILED");
    } finally {
      store.close();
    }
  });
});

test("repeating a transition is a no-op and wrong current state throws", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-idem", goal: "Idempotent transitions" });
    try {
      applyGraph(store, {
        nodes: [{ id: "n1", task_description: "t", definition_of_done: "d" }],
      });
      transition(store, "n1", "WAITING", "WORKING", { start_sha: "sha1" });
      // Repeating WAITING -> WORKING when already WORKING is a no-op
      transition(store, "n1", "WAITING", "WORKING", { start_sha: "sha2" });
      assert.equal(load(store).nodes[0].state, "WORKING");
      assert.equal(load(store).nodes[0].start_sha, "sha1");

      // Wrong current state: VALIDATING -> DONE when currently WORKING must throw naming both states
      assert.throws(
        () => transition(store, "n1", "VALIDATING", "DONE"),
        /VALIDATING.*WORKING|WORKING.*VALIDATING/,
      );
    } finally {
      store.close();
    }
  });
});

test("exportSnapshot matches the DB after each mutation", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-snap", goal: "Snapshot sync" });
    const assertDiskMatches = () => {
      const fromDisk = JSON.parse(readFileSync(join(dir, "graph.json"), "utf8"));
      assert.deepEqual(fromDisk, load(store));
    };
    try {
      applyGraph(store, {
        settings: { max_parallel: 2, max_rework_depth: 1 },
        nodes: [{ id: "n1", task_description: "build", definition_of_done: "tests pass" }],
      });
      assertDiskMatches();

      patchMeta(store, { status: "RUNNING", base_branch: "main", base_sha: "deadbeef" });
      assertDiskMatches();

      transition(store, "n1", "WAITING", "WORKING");
      assertDiskMatches();

      insertSession(store, {
        id: "sess-1",
        node_id: "n1",
        role: "work",
        model: "velox/glm-5-4",
        started_at: "2026-12-02T00:00:00Z",
      });
      assertDiskMatches();

      closeSession(store, "sess-1", {
        ended_at: "2026-12-02T00:05:00Z",
        outcome: "ok",
        input_tokens: 1000,
        output_tokens: 250,
        cost: 0.015,
      });
      assertDiskMatches();
      const n1 = load(store).nodes[0];
      assert.equal(n1.input_tokens, 1000);
      assert.equal(n1.output_tokens, 250);
      assert.equal(n1.estimated_cost, 0.015);
      assert.equal(n1.sessions.length, 1);

      exportSnapshot(store);
      assertDiskMatches();
    } finally {
      store.close();
    }
  });
});

test("two connections writing alternately lose nothing", () => {
  withTempDir((dir) => {
    const s1 = init(dir, { id: "0001-conc", goal: "Concurrency" });
    const s2 = open(dir);
    try {
      applyGraph(s1, {
        nodes: [
          { id: "a", task_description: "ta", definition_of_done: "da" },
          { id: "b", task_description: "tb", definition_of_done: "db" },
        ],
      });
      transition(s1, "a", "WAITING", "WORKING");
      transition(s2, "b", "WAITING", "WORKING");
      patchNode(s1, "a", { respawns: 1 });
      patchNode(s2, "b", { respawns: 2 });
      transition(s1, "a", "WORKING", "VALIDATING");
      transition(s2, "b", "WORKING", "VALIDATING");
      transition(s1, "a", "VALIDATING", "DONE");
      transition(s2, "b", "VALIDATING", "DONE");

      const snap = load(s1);
      const a = snap.nodes.find((n) => n.id === "a")!;
      const b = snap.nodes.find((n) => n.id === "b")!;
      assert.equal(a.state, "DONE");
      assert.equal(a.respawns, 1);
      assert.equal(b.state, "DONE");
      assert.equal(b.respawns, 2);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "graph.json"), "utf8")), snap);
    } finally {
      s1.close();
      s2.close();
    }
  });
});

test("remediate rewires downstream inputs, copies inputs, increments depth, enforces limit, is idempotent, and resets depth with human", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-rem", goal: "Remediation", maxReworkDepth: 1 });
    try {
      applyGraph(store, {
        nodes: [
          { id: "n0", task_description: "base", definition_of_done: "done" },
          { id: "n1", input_node_ids: ["n0"], task_description: "build", definition_of_done: "works", work_agent: "builder", validator_agent: "web-qa" },
          { id: "n2", input_node_ids: ["n1"], task_description: "down1", definition_of_done: "done" },
          { id: "n3", input_node_ids: ["n0", "n1"], task_description: "down2", definition_of_done: "done" },
        ],
      });
      patchMeta(store, { status: "RUNNING" });
      transition(store, "n0", "WAITING", "WORKING");
      transition(store, "n0", "WORKING", "VALIDATING");
      transition(store, "n0", "VALIDATING", "DONE");
      transition(store, "n1", "WAITING", "WORKING");
      transition(store, "n1", "WORKING", "FAILED", { failure_phase: "work", failure_reason: "missed" });

      const r1 = remediate(store, "n1", {
        id: "n1-fix1",
        task_description: "build again",
        definition_of_done: "works properly",
      });
      assert.equal(r1.id, "n1-fix1");
      assert.deepEqual(r1.input_node_ids, ["n0"]);
      assert.equal(r1.remediates, "n1");
      assert.equal(r1.rework_depth, 1);
      assert.equal(r1.max_rework_depth, 1);
      assert.equal(r1.validator_agent, "web-qa");

      const snap1 = load(store);
      assert.equal(snap1.nodes.find((n) => n.id === "n1")?.remediated_by, "n1-fix1");
      assert.deepEqual(snap1.nodes.find((n) => n.id === "n2")?.input_node_ids, ["n1-fix1"]);
      assert.deepEqual(snap1.nodes.find((n) => n.id === "n3")?.input_node_ids, ["n0", "n1-fix1"]);

      // Repeating same remediate is a no-op
      const r1Again = remediate(store, "n1", {
        id: "n1-fix1",
        task_description: "build again",
        definition_of_done: "works properly",
      });
      assert.equal(r1Again.id, "n1-fix1");
      assert.equal(load(store).nodes.length, 5);

      // Fail n1-fix1: now at rework_depth 1 == max_rework_depth 1 -> refused without --human
      transition(store, "n1-fix1", "WAITING", "WORKING");
      transition(store, "n1-fix1", "WORKING", "FAILED", { failure_phase: "validation" });
      assert.throws(
        () => remediate(store, "n1-fix1", { id: "n1-fix2", task_description: "try 2", definition_of_done: "d" }),
        /escalate/i,
      );

      // Escalate to NEEDS_HUMAN
      escalate(store, "n1-fix1", { failureClass: "implementation", reason: "depth limit hit" });
      assert.equal(load(store).nodes.find((n) => n.id === "n1-fix1")?.state, "NEEDS_HUMAN");

      // Remediate with human: true works on NEEDS_HUMAN and resets rework_depth to 0
      const r2 = remediate(
        store,
        "n1-fix1",
        { id: "n1-fix2", task_description: "human guided fix", definition_of_done: "passes" },
        { human: true },
      );
      assert.equal(r2.rework_depth, 0);
      assert.equal(r2.remediates, "n1-fix1");
      assert.deepEqual(r2.input_node_ids, ["n0"]);
      const snap2 = load(store);
      assert.deepEqual(snap2.nodes.find((n) => n.id === "n2")?.input_node_ids, ["n1-fix2"]);
      assert.deepEqual(snap2.nodes.find((n) => n.id === "n3")?.input_node_ids, ["n0", "n1-fix2"]);
    } finally {
      store.close();
    }
  });
});

test("applyGraph is rejected outside PLANNING and is idempotent in PLANNING", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-apply", goal: "Apply" });
    try {
      const draft = {
        settings: { max_parallel: 3, worktree_setup: "bun install" },
        nodes: [{ id: "a", task_description: "ta", definition_of_done: "da" }],
      };
      applyGraph(store, draft);
      const before = load(store);
      applyGraph(store, draft);
      assert.deepEqual(load(store), before);

      patchMeta(store, { status: "RUNNING" });
      assert.throws(() => applyGraph(store, draft), /PLANNING/);
    } finally {
      store.close();
    }
  });
});

test("open migrates legacy DB without cache_read_tokens and closeSession rolls up cache_read_tokens", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-mig", goal: "Migrate" });
    applyGraph(store, {
      nodes: [{ id: "a", task_description: "ta", definition_of_done: "da" }],
    });
    // Simulate a legacy DB created before cache_read_tokens existed
    store.db.exec("ALTER TABLE nodes DROP COLUMN cache_read_tokens;");
    store.db.exec("ALTER TABLE sessions DROP COLUMN cache_read_tokens;");
    store.close();

    const migrated = open(dir);
    try {
      insertSession(migrated, { id: "s1", node_id: "a", role: "work", started_at: "2026-12-02T00:00:00Z" });
      closeSession(migrated, "s1", {
        ended_at: "2026-12-02T00:01:00Z",
        outcome: "ok",
        input_tokens: 1000,
        cache_read_tokens: 850,
        output_tokens: 200,
        cost: 0.02,
      });
      const snap = load(migrated);
      assert.equal(snap.nodes[0].cache_read_tokens, 850);
      assert.equal(snap.nodes[0].sessions[0].cache_read_tokens, 850);
    } finally {
      migrated.close();
    }
  });
});

test("retryNode returns a crash-failed node to where it failed without new nodes or rework depth", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-retry-"));
  try {
    const store = init(dir, { id: "0001-demo", goal: "Retry" });
    applyGraph(store, {
      nodes: [
        { id: "a", task_description: "t", definition_of_done: "d" },
        { id: "b", task_description: "t", definition_of_done: "d" },
        { id: "c", input_node_ids: ["a", "b"], task_description: "t", definition_of_done: "d" },
      ],
    });
    patchMeta(store, { status: "RUNNING" });
    transition(store, "a", "WAITING", "WORKING", { start_sha: "s1" });
    transition(store, "a", "WORKING", "FAILED", { failure_phase: "crash", failed_from: "WORKING", commit_sha: "c1", respawns: 2 });
    transition(store, "b", "WAITING", "WORKING", { start_sha: "s2" });
    transition(store, "b", "WORKING", "VALIDATING", { commit_sha: "c2" });
    transition(store, "b", "VALIDATING", "FAILED", { failure_phase: "crash", failed_from: "VALIDATING", provider_errors: 3 });

    const a = retryNode(store, "a", { work_model: "p/m" });
    assert.equal(a.state, "WAITING");
    assert.equal(a.commit_sha, "c1");
    assert.equal(a.respawns, 0);
    assert.equal(a.work_model, "p/m");
    assert.equal(a.failure_phase, null);
    const b = retryNode(store, "b");
    assert.equal(b.state, "VALIDATING");
    assert.equal(b.provider_errors, 0);
    assert.equal(load(store).nodes.length, 3);

    assert.throws(() => retryNode(store, "c"), /must be FAILED|requires node "c" to be FAILED/);
    transition(store, "a", "WAITING", "WORKING");
    transition(store, "a", "WORKING", "FAILED", { failure_phase: "validation" });
    assert.throws(() => retryNode(store, "a"), /only for infrastructure failures/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyGraph stores summary, allowed_side_effects, validation_only and locks; patchSession rolls up usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-fields-"));
  try {
    const store = init(dir, { id: "0001-demo", goal: "Fields" });
    applyGraph(store, {
      settings: { summary: "Fix account screen", allowed_side_effects: "may create test users in realm acely" },
      nodes: [
        { id: "a", task_description: "t", definition_of_done: "d", locks: ["android-emulator"] },
        { id: "qa", input_node_ids: ["a"], task_description: "t", definition_of_done: "d", validation_only: true },
      ],
    });
    const snap = load(store);
    assert.equal(snap.meta.summary, "Fix account screen");
    assert.equal(snap.meta.allowed_side_effects, "may create test users in realm acely");
    assert.deepEqual(snap.nodes[0].locks, ["android-emulator"]);
    assert.equal(snap.nodes[1].validation_only, true);
    assert.equal(snap.nodes[0].validation_only, false);

    insertSession(store, { id: "s1", node_id: "a", role: "work", started_at: "2026-01-01T00:00:00Z" });
    patchSession(store, "s1", { session_file: "/x.jsonl", input_tokens: 40, output_tokens: 5 });
    const node = load(store).nodes[0];
    assert.equal(node.sessions[0].session_file, "/x.jsonl");
    assert.equal(node.input_tokens, 40);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remediate creates a validation-only node only when the spec asks for one", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-rem-vo", goal: "Remediation" });
    try {
      applyGraph(store, {
        nodes: [
          { id: "n0", task_description: "base", definition_of_done: "done" },
          { id: "qa", input_node_ids: ["n0"], task_description: "qa", definition_of_done: "ok", validation_only: true, validator_agent: "web-qa" },
          { id: "qb", input_node_ids: ["n0"], task_description: "qb", definition_of_done: "ok", validation_only: true, validator_agent: "web-qa" },
        ],
      });
      patchMeta(store, { status: "RUNNING" });
      transition(store, "n0", "WAITING", "WORKING");
      transition(store, "n0", "WORKING", "VALIDATING");
      transition(store, "n0", "VALIDATING", "DONE");
      for (const id of ["qa", "qb"]) {
        transition(store, id, "WAITING", "WORKING");
        transition(store, id, "WORKING", "VALIDATING");
        transition(store, id, "VALIDATING", "FAILED", { failure_phase: "validation", failure_reason: "x" });
      }
      const recheck = remediate(store, "qa", { id: "qa-fix1", task_description: "re-check", definition_of_done: "ok", validation_only: true });
      assert.equal(recheck.validation_only, true);
      // idempotent re-run with the same spec
      assert.equal(remediate(store, "qa", { id: "qa-fix1", task_description: "re-check", definition_of_done: "ok", validation_only: true }).id, "qa-fix1");
      const codeFix = remediate(store, "qb", { id: "qb-fix1", task_description: "fix the bug", definition_of_done: "ok" });
      assert.equal(codeFix.validation_only, false);
    } finally {
      store.close();
    }
  });
});

test("a fix for a failed validation-only check keeps the check's validator and re-verifies its items", () => {
  withTempDir((dir) => {
    const store = init(dir, { id: "0001-rem-qa", goal: "Remediation" });
    try {
      applyGraph(store, {
        nodes: [
          { id: "n0", task_description: "base", definition_of_done: "done" },
          { id: "qa", input_node_ids: ["n0"], task_description: "qa", definition_of_done: "1. DELETE /api/me returns 204", validation_only: true, validator_agent: "api-qa" },
        ],
      });
      patchMeta(store, { status: "RUNNING" });
      transition(store, "n0", "WAITING", "WORKING");
      transition(store, "n0", "WORKING", "VALIDATING");
      transition(store, "n0", "VALIDATING", "DONE");
      transition(store, "qa", "WAITING", "WORKING");
      transition(store, "qa", "WORKING", "VALIDATING");
      transition(store, "qa", "VALIDATING", "FAILED", { failure_phase: "validation", failure_reason: "x" });

      assert.throws(
        () => remediate(store, "qa", { id: "qa-fix1", task_description: "fix realm", definition_of_done: "realm fixed", validator_agent: "security-reviewer" }),
        /validator_agent must stay "api-qa"/,
      );
      const spec = { id: "qa-fix1", task_description: "fix realm", definition_of_done: "realm fixed" };
      const fix = remediate(store, "qa", spec);
      assert.equal(fix.validator_agent, "api-qa");
      assert.match(fix.definition_of_done, /^realm fixed\n\nAlso re-verify every item of the check this node replaces \(qa\):\n1\. DELETE \/api\/me returns 204$/);
      assert.equal(remediate(store, "qa", spec).id, "qa-fix1", "re-running the same command is idempotent");
    } finally {
      store.close();
    }
  });
});
