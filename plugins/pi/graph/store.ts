import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

// SQLite WAL state store for a graph run, plus atomic graph.json snapshot
// export. Uses Node built-ins only and erasable TypeScript so cli.ts can run
// directly under plain `node` without Pi or any build step.

export type GraphStatus = "PLANNING" | "RUNNING" | "DONE";
export type NodeState = "WAITING" | "WORKING" | "VALIDATING" | "DONE" | "FAILED" | "NEEDS_HUMAN";
export type FailurePhase = "work" | "merge" | "validation" | "crash" | "blocked";
export type FailureClass = "implementation" | "spec";
export type SessionRole = "merge" | "work" | "validation";

export const ALLOWED_TRANSITIONS: Record<NodeState, readonly NodeState[]> = {
  WAITING: ["WORKING"],
  // WORKING -> NEEDS_HUMAN: the builder reported a spec-level blocker (blocked.md).
  // WORKING -> DONE: a research node whose findings passed the harness check (no validator).
  WORKING: ["VALIDATING", "DONE", "FAILED", "NEEDS_HUMAN"],
  VALIDATING: ["DONE", "FAILED"],
  DONE: [],
  // FAILED -> WAITING / VALIDATING: `retry` after an infrastructure failure (crash phase).
  // FAILED / NEEDS_HUMAN -> DONE: `accept`, the user taking the node's commit as it stands.
  FAILED: ["NEEDS_HUMAN", "WAITING", "VALIDATING", "DONE"],
  NEEDS_HUMAN: ["DONE"],
};

export interface MetaRecord {
  id: string;
  goal: string;
  status: GraphStatus;
  base_branch: string | null;
  base_sha: string | null;
  result_sha: string | null;
  max_parallel: number;
  max_rework_depth: number;
  node_timeout_min: number;
  worktree_setup: string | null;
  /** Planner-written one-line summary; used in node prompts and status instead of the raw goal. */
  summary: string | null;
  /** External side effects nodes may cause (e.g. "may create test users in realm X"). */
  allowed_side_effects: string | null;
  /** Gate commands (lint, typecheck, tests) that must pass on the base commit before the graph starts. */
  baseline_checks: string[];
  harness_pid: number | null;
  /** Source hash of the harness code the running Pi loaded (see version.ts). */
  harness_version: string | null;
  created_at: string;
  approved_at: string | null;
  completed_at: string | null;
}

export interface NodeRecord {
  id: string;
  input_node_ids: string[];
  task_description: string;
  definition_of_done: string;
  work_agent: string;
  validator_agent: string;
  work_model: string | null;
  validator_model: string | null;
  /** No work session: merge inputs, then validate the merged tree. */
  validation_only: boolean;
  /** Read-only research: writes findings.md, changes no code, and completes without a validator. */
  research: boolean;
  /** Exclusive resources; two nodes sharing a lock never run at the same time. */
  locks: string[];
  state: NodeState;
  remediates: string | null;
  remediated_by: string | null;
  rework_depth: number;
  max_rework_depth: number;
  worktree_path: string | null;
  branch_name: string | null;
  start_sha: string | null;
  commit_sha: string | null;
  handoff_path: string | null;
  verdict_path: string | null;
  active_session_id: string | null;
  respawns: number;
  failure_phase: FailurePhase | null;
  failure_class: FailureClass | null;
  failure_reason: string | null;
  /** State the node failed from (WORKING or VALIDATING); `retry` returns it there. */
  failed_from: NodeState | null;
  failure_notified_at: string | null;
  /** When the node first started WORKING; never reset by respawns. */
  started_at: string | null;
  /** Start of the current session's timeout budget; reset on every launch. */
  deadline_from: string | null;
  /** Earliest time the next session may launch (backoff after provider errors). */
  retry_after: string | null;
  provider_errors: number;
  /** Set while worktree_setup runs in the background. */
  setup_started_at: string | null;
  completed_at: string | null;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  estimated_cost: number;
}

export interface SessionRecord {
  id: string;
  node_id: string;
  role: SessionRole;
  model: string | null;
  session_file: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  /** Why the session ended (timeout, provider error text, pane exit, ...). */
  reason: string | null;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  cost: number;
}

export interface NodeWithSessions extends NodeRecord {
  sessions: SessionRecord[];
}

export interface GraphSnapshot {
  meta: MetaRecord;
  nodes: NodeWithSessions[];
}

export interface GraphSettingsDraft {
  max_parallel?: number;
  max_rework_depth?: number;
  node_timeout_min?: number;
  worktree_setup?: string | null;
  summary?: string | null;
  allowed_side_effects?: string | null;
  baseline_checks?: string[] | null;
}

export interface NodeDraft {
  id: string;
  input_node_ids?: string[];
  task_description: string;
  definition_of_done: string;
  work_agent?: string;
  validator_agent?: string;
  work_model?: string | null;
  validator_model?: string | null;
  max_rework_depth?: number;
  validation_only?: boolean;
  research?: boolean;
  locks?: string[];
}

export interface GraphDraft {
  settings?: GraphSettingsDraft;
  nodes: NodeDraft[];
}

export interface RemediationSpec {
  id: string;
  task_description: string;
  definition_of_done: string;
  work_agent?: string;
  validator_agent?: string;
  work_model?: string | null;
  validator_model?: string | null;
  /** Re-run only the validator on the inputs (e.g. after the user changed the DoD); default false. */
  validation_only?: boolean;
}

export interface NewSessionRecord {
  id: string;
  node_id: string;
  role: SessionRole;
  model?: string | null;
  session_file?: string | null;
  started_at: string;
}

export interface CloseSessionPatch {
  ended_at: string;
  outcome: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  cost?: number;
  session_file?: string | null;
  model?: string | null;
  reason?: string | null;
}

export interface SessionPatch {
  session_file?: string | null;
  model?: string | null;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  cost?: number;
}

export type MetaPatch = Partial<Omit<MetaRecord, "id" | "goal" | "created_at">>;
export type NodePatch = Partial<Omit<NodeRecord, "id" | "state">>;

export interface Store {
  db: DatabaseSync;
  graphDir: string;
  dbPath: string;
  jsonPath: string;
  close(): void;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PLANNING','RUNNING','DONE')),
  base_branch TEXT,
  base_sha TEXT,
  result_sha TEXT,
  max_parallel INTEGER NOT NULL DEFAULT 4,
  max_rework_depth INTEGER NOT NULL DEFAULT 2,
  node_timeout_min INTEGER NOT NULL DEFAULT 90,
  worktree_setup TEXT,
  summary TEXT,
  allowed_side_effects TEXT,
  baseline_checks TEXT,
  harness_pid INTEGER,
  harness_version TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  input_node_ids TEXT NOT NULL DEFAULT '[]',
  task_description TEXT NOT NULL,
  definition_of_done TEXT NOT NULL,
  work_agent TEXT NOT NULL DEFAULT 'builder',
  validator_agent TEXT NOT NULL DEFAULT 'validator',
  work_model TEXT,
  validator_model TEXT,
  validation_only INTEGER NOT NULL DEFAULT 0,
  research INTEGER NOT NULL DEFAULT 0,
  locks TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'WAITING'
    CHECK (state IN ('WAITING','WORKING','VALIDATING','DONE','FAILED','NEEDS_HUMAN')),
  remediates TEXT REFERENCES nodes(id),
  remediated_by TEXT REFERENCES nodes(id),
  rework_depth INTEGER NOT NULL DEFAULT 0,
  max_rework_depth INTEGER NOT NULL,
  worktree_path TEXT,
  branch_name TEXT,
  start_sha TEXT,
  commit_sha TEXT,
  handoff_path TEXT,
  verdict_path TEXT,
  active_session_id TEXT,
  respawns INTEGER NOT NULL DEFAULT 0,
  failure_phase TEXT,
  failure_class TEXT,
  failure_reason TEXT,
  failed_from TEXT,
  failure_notified_at TEXT,
  started_at TEXT,
  deadline_from TEXT,
  retry_after TEXT,
  provider_errors INTEGER NOT NULL DEFAULT 0,
  setup_started_at TEXT,
  completed_at TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  role TEXT NOT NULL CHECK (role IN ('merge','work','validation')),
  model TEXT,
  session_file TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT,
  reason TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0
);
`;

const NODE_PATCH_COLUMNS = new Set([
  "input_node_ids",
  "task_description",
  "definition_of_done",
  "work_agent",
  "validator_agent",
  "work_model",
  "validator_model",
  "validation_only",
  "research",
  "locks",
  "remediates",
  "remediated_by",
  "rework_depth",
  "max_rework_depth",
  "worktree_path",
  "branch_name",
  "start_sha",
  "commit_sha",
  "handoff_path",
  "verdict_path",
  "active_session_id",
  "respawns",
  "failure_phase",
  "failure_class",
  "failure_reason",
  "failed_from",
  "failure_notified_at",
  "started_at",
  "deadline_from",
  "retry_after",
  "provider_errors",
  "setup_started_at",
  "completed_at",
  "input_tokens",
  "cache_read_tokens",
  "output_tokens",
  "estimated_cost",
]);

const META_PATCH_COLUMNS = new Set([
  "status",
  "base_branch",
  "base_sha",
  "result_sha",
  "max_parallel",
  "max_rework_depth",
  "node_timeout_min",
  "worktree_setup",
  "summary",
  "allowed_side_effects",
  "harness_pid",
  "harness_version",
  "approved_at",
  "completed_at",
]);

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // transaction may already be rolled back
    }
    throw err;
  }
}

function hydrateNode(row: Record<string, unknown>): NodeRecord {
  const inputsRaw = typeof row.input_node_ids === "string" ? row.input_node_ids : "[]";
  return {
    id: String(row.id),
    input_node_ids: JSON.parse(inputsRaw) as string[],
    task_description: String(row.task_description),
    definition_of_done: String(row.definition_of_done),
    work_agent: String(row.work_agent),
    validator_agent: String(row.validator_agent),
    work_model: row.work_model == null ? null : String(row.work_model),
    validator_model: row.validator_model == null ? null : String(row.validator_model),
    validation_only: Number(row.validation_only ?? 0) === 1,
    research: Number(row.research ?? 0) === 1,
    locks: JSON.parse(typeof row.locks === "string" ? row.locks : "[]") as string[],
    state: String(row.state) as NodeState,
    remediates: row.remediates == null ? null : String(row.remediates),
    remediated_by: row.remediated_by == null ? null : String(row.remediated_by),
    rework_depth: Number(row.rework_depth),
    max_rework_depth: Number(row.max_rework_depth),
    worktree_path: row.worktree_path == null ? null : String(row.worktree_path),
    branch_name: row.branch_name == null ? null : String(row.branch_name),
    start_sha: row.start_sha == null ? null : String(row.start_sha),
    commit_sha: row.commit_sha == null ? null : String(row.commit_sha),
    handoff_path: row.handoff_path == null ? null : String(row.handoff_path),
    verdict_path: row.verdict_path == null ? null : String(row.verdict_path),
    active_session_id: row.active_session_id == null ? null : String(row.active_session_id),
    respawns: Number(row.respawns),
    failure_phase: row.failure_phase == null ? null : (String(row.failure_phase) as FailurePhase),
    failure_class: row.failure_class == null ? null : (String(row.failure_class) as FailureClass),
    failure_reason: row.failure_reason == null ? null : String(row.failure_reason),
    failed_from: row.failed_from == null ? null : (String(row.failed_from) as NodeState),
    failure_notified_at: row.failure_notified_at == null ? null : String(row.failure_notified_at),
    started_at: row.started_at == null ? null : String(row.started_at),
    deadline_from: row.deadline_from == null ? null : String(row.deadline_from),
    retry_after: row.retry_after == null ? null : String(row.retry_after),
    provider_errors: Number(row.provider_errors ?? 0),
    setup_started_at: row.setup_started_at == null ? null : String(row.setup_started_at),
    completed_at: row.completed_at == null ? null : String(row.completed_at),
    input_tokens: Number(row.input_tokens),
    cache_read_tokens: Number(row.cache_read_tokens ?? 0),
    output_tokens: Number(row.output_tokens),
    estimated_cost: Number(row.estimated_cost),
  };
}

function hydrateSession(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.id),
    node_id: String(row.node_id),
    role: String(row.role) as SessionRole,
    model: row.model == null ? null : String(row.model),
    session_file: row.session_file == null ? null : String(row.session_file),
    started_at: String(row.started_at),
    ended_at: row.ended_at == null ? null : String(row.ended_at),
    outcome: row.outcome == null ? null : String(row.outcome),
    reason: row.reason == null ? null : String(row.reason),
    input_tokens: Number(row.input_tokens),
    cache_read_tokens: Number(row.cache_read_tokens ?? 0),
    output_tokens: Number(row.output_tokens),
    cost: Number(row.cost),
  };
}

function hydrateMeta(row: Record<string, unknown>): MetaRecord {
  return {
    id: String(row.id),
    goal: String(row.goal),
    status: String(row.status) as GraphStatus,
    base_branch: row.base_branch == null ? null : String(row.base_branch),
    base_sha: row.base_sha == null ? null : String(row.base_sha),
    result_sha: row.result_sha == null ? null : String(row.result_sha),
    max_parallel: Number(row.max_parallel),
    max_rework_depth: Number(row.max_rework_depth),
    node_timeout_min: Number(row.node_timeout_min),
    worktree_setup: row.worktree_setup == null ? null : String(row.worktree_setup),
    summary: row.summary == null ? null : String(row.summary),
    allowed_side_effects: row.allowed_side_effects == null ? null : String(row.allowed_side_effects),
    baseline_checks: typeof row.baseline_checks === "string" ? (JSON.parse(row.baseline_checks) as string[]) : [],
    harness_pid: row.harness_pid == null ? null : Number(row.harness_pid),
    harness_version: row.harness_version == null ? null : String(row.harness_version),
    created_at: String(row.created_at),
    approved_at: row.approved_at == null ? null : String(row.approved_at),
    completed_at: row.completed_at == null ? null : String(row.completed_at),
  };
}

function encodeNodePatch(patch: NodePatch): { sets: string[]; values: SQLInputValue[] } {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    if (!NODE_PATCH_COLUMNS.has(key)) throw new Error("unknown node column: " + key);
    sets.push(key + " = ?");
    if (key === "input_node_ids" || key === "locks") {
      values.push(JSON.stringify(val));
    } else if (key === "validation_only" || key === "research") {
      values.push(val ? 1 : 0);
    } else {
      values.push(val as SQLInputValue);
    }
  }
  return { sets, values };
}

// Columns added after the first schema; older graph.db files gain them on open.
const MIGRATIONS: ReadonlyArray<readonly [table: string, column: string, ddl: string]> = [
  ["nodes", "cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["sessions", "cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["meta", "summary", "TEXT"],
  ["meta", "allowed_side_effects", "TEXT"],
  ["meta", "harness_version", "TEXT"],
  ["meta", "baseline_checks", "TEXT"],
  ["nodes", "validation_only", "INTEGER NOT NULL DEFAULT 0"],
  ["nodes", "research", "INTEGER NOT NULL DEFAULT 0"],
  ["nodes", "locks", "TEXT NOT NULL DEFAULT '[]'"],
  ["nodes", "failed_from", "TEXT"],
  ["nodes", "failure_notified_at", "TEXT"],
  ["nodes", "deadline_from", "TEXT"],
  ["nodes", "retry_after", "TEXT"],
  ["nodes", "provider_errors", "INTEGER NOT NULL DEFAULT 0"],
  ["nodes", "setup_started_at", "TEXT"],
  ["sessions", "reason", "TEXT"],
];

function ensureSchemaMigrations(db: DatabaseSync): void {
  const columns = new Map<string, Set<string>>();
  for (const [table, column, ddl] of MIGRATIONS) {
    let cols = columns.get(table);
    if (!cols) {
      const rows = db.prepare("PRAGMA table_info(" + table + ")").all() as Array<{ name: string }>;
      cols = new Set(rows.map((r) => r.name));
      columns.set(table, cols);
    }
    if (cols.size === 0) continue; // table not created yet (before init)
    if (!cols.has(column)) {
      db.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + ddl);
      cols.add(column);
    }
  }
}

export function open(graphDir: string): Store {
  const dbPath = join(graphDir, "graph.db");
  const jsonPath = join(graphDir, "graph.json");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  ensureSchemaMigrations(db);
  return {
    db,
    graphDir,
    dbPath,
    jsonPath,
    close() {
      db.close();
    },
  };
}

export interface InitOptions {
  id: string;
  goal: string;
  maxParallel?: number;
  maxReworkDepth?: number;
  nodeTimeoutMin?: number;
  worktreeSetup?: string | null;
  now?: string;
}

export function init(graphDir: string, opts: InitOptions): Store {
  mkdirSync(graphDir, { recursive: true });
  const store = open(graphDir);
  inTransaction(store.db, () => {
    store.db.exec(SCHEMA_SQL);
    const existing = store.db.prepare("SELECT id FROM meta LIMIT 1").get();
    if (!existing) {
      store.db
        .prepare(
          `INSERT INTO meta (id, goal, status, max_parallel, max_rework_depth, node_timeout_min, worktree_setup, created_at)
           VALUES (?, ?, 'PLANNING', ?, ?, ?, ?, ?)`,
        )
        .run(
          opts.id,
          opts.goal,
          opts.maxParallel ?? 4,
          opts.maxReworkDepth ?? 2,
          opts.nodeTimeoutMin ?? 90,
          opts.worktreeSetup ?? null,
          opts.now ?? new Date().toISOString(),
        );
    }
  });
  exportSnapshot(store);
  return store;
}

export function load(store: Store): GraphSnapshot {
  const metaRow = store.db.prepare("SELECT * FROM meta LIMIT 1").get() as Record<string, unknown> | undefined;
  if (!metaRow) throw new Error("graph database has no meta row");
  const meta = hydrateMeta(metaRow);
  const nodeRows = store.db.prepare("SELECT * FROM nodes ORDER BY rowid ASC").all() as Record<string, unknown>[];
  const sessionRows = store.db.prepare("SELECT * FROM sessions ORDER BY started_at ASC, rowid ASC").all() as Record<string, unknown>[];
  const sessionsByNode = new Map<string, SessionRecord[]>();
  for (const row of sessionRows) {
    const s = hydrateSession(row);
    let list = sessionsByNode.get(s.node_id);
    if (!list) {
      list = [];
      sessionsByNode.set(s.node_id, list);
    }
    list.push(s);
  }
  const nodes: NodeWithSessions[] = nodeRows.map((r) => {
    const n = hydrateNode(r);
    return { ...n, sessions: sessionsByNode.get(n.id) ?? [] };
  });
  return { meta, nodes };
}

export function loadNode(store: Store, id: string): NodeWithSessions | undefined {
  const row = store.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const sessionRows = store.db
    .prepare("SELECT * FROM sessions WHERE node_id = ? ORDER BY started_at ASC, rowid ASC")
    .all(id) as Record<string, unknown>[];
  return {
    ...hydrateNode(row),
    sessions: sessionRows.map(hydrateSession),
  };
}

export function exportSnapshot(store: Store): GraphSnapshot {
  const snap = load(store);
  const tmp = store.jsonPath + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  writeFileSync(tmp, JSON.stringify(snap, null, 2) + "\n", "utf8");
  renameSync(tmp, store.jsonPath);
  return snap;
}

export function patchMeta(store: Store, patch: MetaPatch): void {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    if (!META_PATCH_COLUMNS.has(key)) throw new Error("unknown meta column: " + key);
    sets.push(key + " = ?");
    values.push(val as SQLInputValue);
  }
  if (sets.length === 0) return;
  inTransaction(store.db, () => {
    store.db.prepare("UPDATE meta SET " + sets.join(", ")).run(...values);
  });
  exportSnapshot(store);
}

export function applyGraph(store: Store, spec: GraphDraft): void {
  const changed = inTransaction(store.db, () => {
    const metaRow = store.db.prepare("SELECT * FROM meta LIMIT 1").get() as Record<string, unknown> | undefined;
    if (!metaRow) throw new Error("graph database has no meta row");
    const meta = hydrateMeta(metaRow);
    if (meta.status !== "PLANNING") {
      throw new Error("apply is only allowed in PLANNING status (current status: " + meta.status + ")");
    }
    const maxParallel = spec.settings?.max_parallel ?? meta.max_parallel;
    const maxReworkDepth = spec.settings?.max_rework_depth ?? meta.max_rework_depth;
    const nodeTimeoutMin = spec.settings?.node_timeout_min ?? meta.node_timeout_min;
    const worktreeSetup =
      spec.settings && "worktree_setup" in spec.settings
        ? (spec.settings.worktree_setup ?? null)
        : meta.worktree_setup;
    const summary =
      spec.settings && "summary" in spec.settings ? (spec.settings.summary ?? null) : meta.summary;
    const allowedSideEffects =
      spec.settings && "allowed_side_effects" in spec.settings
        ? (spec.settings.allowed_side_effects ?? null)
        : meta.allowed_side_effects;
    const baselineChecks =
      spec.settings && "baseline_checks" in spec.settings
        ? [...(spec.settings.baseline_checks ?? [])]
        : meta.baseline_checks;

    const normalized = spec.nodes.map((n) => ({
      id: n.id,
      input_node_ids: [...(n.input_node_ids ?? [])],
      task_description: n.task_description,
      definition_of_done: n.definition_of_done,
      work_agent: n.work_agent ?? (n.research ? "investigator" : "builder"),
      validator_agent: n.validator_agent ?? "validator",
      work_model: n.work_model ?? null,
      validator_model: n.validator_model ?? null,
      max_rework_depth: n.max_rework_depth ?? maxReworkDepth,
      validation_only: n.validation_only === true,
      research: n.research === true,
      locks: [...(n.locks ?? [])],
    }));

    const existingRows = store.db.prepare("SELECT * FROM nodes ORDER BY rowid ASC").all() as Record<string, unknown>[];
    const existing = existingRows.map(hydrateNode);
    const settingsSame =
      maxParallel === meta.max_parallel &&
      maxReworkDepth === meta.max_rework_depth &&
      nodeTimeoutMin === meta.node_timeout_min &&
      worktreeSetup === meta.worktree_setup &&
      summary === meta.summary &&
      allowedSideEffects === meta.allowed_side_effects &&
      JSON.stringify(baselineChecks) === JSON.stringify(meta.baseline_checks);
    const nodesSame =
      existing.length === normalized.length &&
      existing.every((e, i) => {
        const n = normalized[i];
        return (
          e.id === n.id &&
          e.state === "WAITING" &&
          JSON.stringify(e.input_node_ids) === JSON.stringify(n.input_node_ids) &&
          e.task_description === n.task_description &&
          e.definition_of_done === n.definition_of_done &&
          e.work_agent === n.work_agent &&
          e.validator_agent === n.validator_agent &&
          e.work_model === n.work_model &&
          e.validator_model === n.validator_model &&
          e.max_rework_depth === n.max_rework_depth &&
          e.validation_only === n.validation_only &&
          e.research === n.research &&
          JSON.stringify(e.locks) === JSON.stringify(n.locks)
        );
      });
    if (settingsSame && nodesSame) return false;

    store.db
      .prepare(
        `UPDATE meta SET max_parallel = ?, max_rework_depth = ?, node_timeout_min = ?, worktree_setup = ?,
           summary = ?, allowed_side_effects = ?, baseline_checks = ?`,
      )
      .run(maxParallel, maxReworkDepth, nodeTimeoutMin, worktreeSetup, summary, allowedSideEffects, JSON.stringify(baselineChecks));

    store.db.prepare("DELETE FROM sessions").run();
    store.db.prepare("DELETE FROM nodes").run();
    const insert = store.db.prepare(
      `INSERT INTO nodes (
        id, input_node_ids, task_description, definition_of_done,
        work_agent, validator_agent, work_model, validator_model, max_rework_depth,
        validation_only, research, locks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const n of normalized) {
      insert.run(
        n.id,
        JSON.stringify(n.input_node_ids),
        n.task_description,
        n.definition_of_done,
        n.work_agent,
        n.validator_agent,
        n.work_model,
        n.validator_model,
        n.max_rework_depth,
        n.validation_only ? 1 : 0,
        n.research ? 1 : 0,
        JSON.stringify(n.locks),
      );
    }
    return true;
  });
  if (changed) exportSnapshot(store);
}

export function transition(
  store: Store,
  id: string,
  from: NodeState,
  to: NodeState,
  patch: NodePatch = {},
): void {
  if (!ALLOWED_TRANSITIONS[from]?.includes(to)) {
    throw new Error("invalid transition " + from + " -> " + to + " for node \"" + id + "\"");
  }
  const changed = inTransaction(store.db, () => {
    const { sets, values } = encodeNodePatch(patch);
    const sql = "UPDATE nodes SET state = ?" + (sets.length ? ", " + sets.join(", ") : "") + " WHERE id = ? AND state = ?";
    const result = store.db.prepare(sql).run(to, ...values, id, from);
    if (result.changes === 0) {
      const row = store.db.prepare("SELECT state FROM nodes WHERE id = ?").get(id) as { state: string } | undefined;
      if (!row) throw new Error("node \"" + id + "\" not found");
      if (row.state === to) return false; // idempotent
      throw new Error(
        "cannot transition node \"" + id + "\" from " + from + " to " + to + ": current state is " + row.state,
      );
    }
    return true;
  });
  if (changed) exportSnapshot(store);
}

export function patchNode(
  store: Store,
  id: string,
  patch: NodePatch,
  opts?: { requireState?: NodeState },
): void {
  const { sets, values } = encodeNodePatch(patch);
  if (sets.length === 0) return;
  inTransaction(store.db, () => {
    const row = store.db.prepare("SELECT state FROM nodes WHERE id = ?").get(id) as { state: string } | undefined;
    if (!row) throw new Error("node \"" + id + "\" not found");
    if (opts?.requireState && row.state !== opts.requireState) {
      throw new Error(
        "node \"" + id + "\" must be in state " + opts.requireState + " (current state: " + row.state + ")",
      );
    }
    store.db.prepare("UPDATE nodes SET " + sets.join(", ") + " WHERE id = ?").run(...values, id);
  });
  exportSnapshot(store);
}

export function remediate(
  store: Store,
  failedId: string,
  spec: RemediationSpec,
  opts?: { human?: boolean; failureClass?: FailureClass },
): NodeRecord {
  const human = opts?.human ?? false;
  const failureClass = opts?.failureClass ?? "implementation";
  const result = inTransaction(store.db, () => {
    const failedRow = store.db.prepare("SELECT * FROM nodes WHERE id = ?").get(failedId) as Record<string, unknown> | undefined;
    if (!failedRow) throw new Error("node \"" + failedId + "\" not found");
    const failed = hydrateNode(failedRow);

    const workAgent = spec.work_agent ?? failed.work_agent;
    const validatorAgent = spec.validator_agent ?? failed.validator_agent;
    const workModel = spec.work_model !== undefined ? spec.work_model : failed.work_model;
    const validatorModel = spec.validator_model !== undefined ? spec.validator_model : failed.validator_model;

    // A builder fix for a failed validation-only check takes the check's place
    // downstream, so the check would never run again: its validator re-verifies
    // the check's items along with the fix.
    const replacesCheck = failed.validation_only && spec.validation_only !== true;
    if (replacesCheck && validatorAgent !== failed.validator_agent) {
      throw new Error(
        "\"" + failedId + "\" is a validation-only " + failed.validator_agent + " check; a fix node replaces it downstream, so its " +
          "validator_agent must stay \"" + failed.validator_agent + "\" to re-run that check (got \"" + validatorAgent + "\"). " +
          "Omit validator_agent, or make this remediation validation_only.",
      );
    }
    const checkDod = failed.definition_of_done.trim();
    const definitionOfDone =
      replacesCheck && !spec.definition_of_done.includes(checkDod)
        ? spec.definition_of_done.trimEnd() +
          "\n\nAlso re-verify every item of the check this node replaces (" + failedId + "):\n" + checkDod
        : spec.definition_of_done;

    if (failed.remediated_by !== null) {
      if (failed.remediated_by === spec.id) {
        const existingRow = store.db.prepare("SELECT * FROM nodes WHERE id = ?").get(spec.id) as Record<string, unknown> | undefined;
        if (existingRow) {
          const existing = hydrateNode(existingRow);
          if (
            existing.remediates === failedId &&
            existing.task_description === spec.task_description &&
            existing.definition_of_done === definitionOfDone &&
            existing.work_agent === workAgent &&
            existing.validator_agent === validatorAgent &&
            existing.work_model === workModel &&
            existing.validator_model === validatorModel &&
            existing.validation_only === (spec.validation_only === true)
          ) {
            return { node: existing, changed: false };
          }
        }
      }
      throw new Error("node \"" + failedId + "\" is already remediated by \"" + failed.remediated_by + "\"");
    }

    if (human) {
      if (failed.state !== "FAILED" && failed.state !== "NEEDS_HUMAN") {
        throw new Error(
          "remediate --human requires node \"" + failedId + "\" to be FAILED or NEEDS_HUMAN (current: " + failed.state + ")",
        );
      }
    } else if (failed.state !== "FAILED") {
      throw new Error(
        "remediate requires node \"" + failedId + "\" to be FAILED (current: " + failed.state + ")",
      );
    }

    if (!human && failed.rework_depth >= failed.max_rework_depth) {
      throw new Error(
        "rework depth limit (" + failed.rework_depth + "/" + failed.max_rework_depth +
          ") reached for node \"" + failedId + "\"; use escalate instead",
      );
    }

    const collision = store.db.prepare("SELECT id FROM nodes WHERE id = ?").get(spec.id);
    if (collision) {
      throw new Error("node id \"" + spec.id + "\" already exists");
    }

    const newDepth = human ? 0 : failed.rework_depth + 1;
    store.db
      .prepare(
        `INSERT INTO nodes (
          id, input_node_ids, task_description, definition_of_done,
          work_agent, validator_agent, work_model, validator_model,
          state, remediates, rework_depth, max_rework_depth, locks, research, validation_only
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'WAITING', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        spec.id,
        JSON.stringify(failed.input_node_ids),
        spec.task_description,
        definitionOfDone,
        workAgent,
        validatorAgent,
        workModel,
        validatorModel,
        failedId,
        newDepth,
        failed.max_rework_depth,
        JSON.stringify(failed.locks),
        failed.research ? 1 : 0,
        spec.validation_only ? 1 : 0,
      );

    store.db
      .prepare("UPDATE nodes SET remediated_by = ?, failure_class = ? WHERE id = ?")
      .run(spec.id, failureClass, failedId);

    const allRows = store.db.prepare("SELECT id, input_node_ids FROM nodes WHERE id != ?").all(spec.id) as Array<{
      id: string;
      input_node_ids: string;
    }>;
    const updateInputs = store.db.prepare("UPDATE nodes SET input_node_ids = ? WHERE id = ?");
    for (const row of allRows) {
      const inputs = JSON.parse(row.input_node_ids) as string[];
      if (inputs.includes(failedId)) {
        const rewired = inputs.map((x) => (x === failedId ? spec.id : x));
        updateInputs.run(JSON.stringify(rewired), row.id);
      }
    }

    const inserted = store.db.prepare("SELECT * FROM nodes WHERE id = ?").get(spec.id) as Record<string, unknown>;
    return { node: hydrateNode(inserted), changed: true };
  });
  if (result.changed) exportSnapshot(store);
  return result.node;
}

export function escalate(
  store: Store,
  id: string,
  opts: { failureClass: FailureClass; reason: string },
): void {
  transition(store, id, "FAILED", "NEEDS_HUMAN", {
    failure_class: opts.failureClass,
    failure_reason: opts.reason,
  });
}

/**
 * The user takes a FAILED or NEEDS_HUMAN node's commit as it stands: the node
 * becomes DONE with no further session, and its dependents build on that commit.
 * The failure fields stay as the record of what was waived.
 */
export function acceptNode(store: Store, id: string): NodeRecord {
  const node = loadNode(store, id);
  if (!node) throw new Error("node \"" + id + "\" not found");
  if (node.state !== "FAILED" && node.state !== "NEEDS_HUMAN") {
    throw new Error("accept requires node \"" + id + "\" to be FAILED or NEEDS_HUMAN (current: " + node.state + ")");
  }
  if (node.remediated_by) {
    throw new Error("node \"" + id + "\" is already remediated by \"" + node.remediated_by + "\"");
  }
  if (!node.commit_sha) {
    throw new Error("node \"" + id + "\" has no commit to accept; use remediate");
  }
  transition(store, id, node.state, "DONE", { completed_at: new Date().toISOString() });
  return loadNode(store, id)!;
}

export function insertSession(store: Store, session: NewSessionRecord): void {
  inTransaction(store.db, () => {
    store.db
      .prepare(
        `INSERT INTO sessions (id, node_id, role, model, session_file, started_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.node_id,
        session.role,
        session.model ?? null,
        session.session_file ?? null,
        session.started_at,
      );
  });
  exportSnapshot(store);
}

export function closeSession(store: Store, id: string, patch: CloseSessionPatch): void {
  inTransaction(store.db, () => {
    const existing = store.db.prepare("SELECT node_id FROM sessions WHERE id = ?").get(id) as
      | { node_id: string }
      | undefined;
    if (!existing) throw new Error("session \"" + id + "\" not found");
    const sets = ["ended_at = ?", "outcome = ?"];
    const values: SQLInputValue[] = [patch.ended_at, patch.outcome];
    if (patch.input_tokens !== undefined) {
      sets.push("input_tokens = ?");
      values.push(patch.input_tokens);
    }
    if (patch.cache_read_tokens !== undefined) {
      sets.push("cache_read_tokens = ?");
      values.push(patch.cache_read_tokens);
    }
    if (patch.output_tokens !== undefined) {
      sets.push("output_tokens = ?");
      values.push(patch.output_tokens);
    }
    if (patch.cost !== undefined) {
      sets.push("cost = ?");
      values.push(patch.cost);
    }
    if (patch.session_file !== undefined) {
      sets.push("session_file = ?");
      values.push(patch.session_file);
    }
    if (patch.model !== undefined) {
      sets.push("model = ?");
      values.push(patch.model);
    }
    if (patch.reason !== undefined) {
      sets.push("reason = ?");
      values.push(patch.reason);
    }
    store.db.prepare("UPDATE sessions SET " + sets.join(", ") + " WHERE id = ?").run(...values, id);
    rollupNodeUsage(store, existing.node_id);
  });
  exportSnapshot(store);
}

/** Update a running session's file, model or usage without closing it. */
export function patchSession(store: Store, id: string, patch: SessionPatch): void {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    sets.push(key + " = ?");
    values.push(val as SQLInputValue);
  }
  if (sets.length === 0) return;
  inTransaction(store.db, () => {
    const existing = store.db.prepare("SELECT node_id FROM sessions WHERE id = ?").get(id) as
      | { node_id: string }
      | undefined;
    if (!existing) throw new Error("session \"" + id + "\" not found");
    store.db.prepare("UPDATE sessions SET " + sets.join(", ") + " WHERE id = ?").run(...values, id);
    rollupNodeUsage(store, existing.node_id);
  });
  exportSnapshot(store);
}

function rollupNodeUsage(store: Store, nodeId: string): void {
    const totals = store.db
      .prepare(
        `SELECT
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cost), 0) AS cost
         FROM sessions WHERE node_id = ?`,
      )
      .get(nodeId) as {
      input_tokens: number;
      cache_read_tokens: number;
      output_tokens: number;
      cost: number;
    };

    store.db
      .prepare(
        "UPDATE nodes SET input_tokens = ?, cache_read_tokens = ?, output_tokens = ?, estimated_cost = ? WHERE id = ?",
      )
      .run(totals.input_tokens, totals.cache_read_tokens, totals.output_tokens, totals.cost, nodeId);
}

/**
 * Put a node that failed for an infrastructure reason (failure_phase = crash)
 * back where it failed: WAITING (its branch keeps any committed work, which the
 * next work session builds on) or VALIDATING. Does not create a node and does
 * not consume rework depth.
 */
export function retryNode(
  store: Store,
  id: string,
  opts?: { work_model?: string | null; validator_model?: string | null },
): NodeRecord {
  const node = loadNode(store, id);
  if (!node) throw new Error("node \"" + id + "\" not found");
  if (node.state !== "FAILED") {
    throw new Error("retry requires node \"" + id + "\" to be FAILED (current: " + node.state + ")");
  }
  if (node.remediated_by) {
    throw new Error("node \"" + id + "\" is already remediated by \"" + node.remediated_by + "\"");
  }
  if (node.failure_phase !== "crash") {
    throw new Error(
      "retry is only for infrastructure failures (failure_phase = crash); node \"" + id + "\" failed in phase " +
        node.failure_phase + ". Use remediate or escalate.",
    );
  }
  const toValidating = node.failed_from === "VALIDATING" && node.commit_sha !== null;
  transition(store, id, "FAILED", toValidating ? "VALIDATING" : "WAITING", {
    work_model: opts?.work_model,
    validator_model: opts?.validator_model,
    respawns: 0,
    provider_errors: 0,
    retry_after: null,
    failure_phase: null,
    failure_reason: null,
    failed_from: null,
    failure_notified_at: null,
    completed_at: null,
    active_session_id: null,
    worktree_path: null,
    setup_started_at: null,
  });
  return loadNode(store, id)!;
}
