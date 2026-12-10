import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseModel, holdsSlot, parsePool } from "./pool.ts";
import type { TaskRecord } from "./state.ts";

const pool = parsePool({
  subagents: {
    models: [
      { model: "v/radagast", max: 2 },
      { model: "v/glm", max: 3 },
      { model: "v/deepseek", max: 2 },
      { model: "bad", max: 1 },
      { model: "v/zero", max: 0 },
    ],
  },
});

test("parsePool keeps valid entries in order", () => {
  assert.deepEqual(pool.map((e) => e.model), ["v/radagast", "v/glm", "v/deepseek"]);
  assert.deepEqual(parsePool({}), []);
  assert.deepEqual(parsePool(undefined), []);
});

test("chooseModel tries the preferred model, then the list in order, then gives up", () => {
  const counts = (o: Record<string, number>) => new Map(Object.entries(o));
  assert.equal(chooseModel("v/glm", pool, counts({})), "v/glm");
  assert.equal(chooseModel("v/glm", pool, counts({ "v/glm": 3 })), "v/radagast");
  assert.equal(chooseModel("v/glm", pool, counts({ "v/glm": 3, "v/radagast": 2 })), "v/deepseek");
  assert.equal(chooseModel("v/glm", pool, counts({ "v/glm": 3, "v/radagast": 2, "v/deepseek": 2 })), undefined);
  assert.equal(chooseModel(undefined, pool, counts({ "v/radagast": 1 })), "v/radagast");
  // a model outside the list has no cap
  assert.equal(chooseModel("other/x", pool, counts({ "other/x": 50 })), "other/x");
  // fallback after an error skips the failing model
  assert.equal(chooseModel(undefined, pool, counts({}), "v/radagast"), "v/glm");
  // no list: unchanged
  assert.equal(chooseModel("v/glm", [], counts({ "v/glm": 99 })), "v/glm");
});

test("holdsSlot counts open tasks with a live pane, or just launched without one", () => {
  const now = Date.parse("2026-01-01T00:10:00Z");
  const base = { model: "v/glm", status: "running", paneId: "%1", createdAt: "2026-01-01T00:00:00Z" } as TaskRecord;
  assert.equal(holdsSlot(base, new Set(["%1"]), now), true);
  assert.equal(holdsSlot(base, new Set(), now), false, "dead pane");
  assert.equal(holdsSlot({ ...base, status: "closed" }, new Set(["%1"]), now), false);
  assert.equal(holdsSlot({ ...base, status: "idle" }, new Set(["%1"]), now), true, "idle still holds its slot");
  assert.equal(holdsSlot({ ...base, paneId: undefined, createdAt: "2026-01-01T00:09:30Z" }, new Set(), now), true);
  assert.equal(holdsSlot({ ...base, paneId: undefined }, new Set(), now), false, "stale record without a pane");
});
