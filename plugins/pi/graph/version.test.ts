import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_VERSION, computeCodeVersion, harnessMismatch } from "./version.ts";

test("computeCodeVersion changes with sources and ignores tests", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-version-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    const v1 = computeCodeVersion(dir);
    writeFileSync(join(dir, "a.test.ts"), "test\n");
    assert.equal(computeCodeVersion(dir), v1);
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    assert.notEqual(computeCodeVersion(dir), v1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(computeCodeVersion(), CODE_VERSION);
});

test("harnessMismatch only objects to a live harness running other code", () => {
  assert.equal(harnessMismatch({ harness_pid: null, harness_version: null }), null);
  assert.equal(harnessMismatch({ harness_pid: process.pid, harness_version: CODE_VERSION }), null);
  assert.match(harnessMismatch({ harness_pid: process.pid, harness_version: null }) ?? "", /older than version tracking.*restart|Restart/s);
  assert.match(harnessMismatch({ harness_pid: process.pid, harness_version: "0123456789ab" }) ?? "", /0123456789ab/);
  // a dead pid: nothing is running the graph
  assert.equal(harnessMismatch({ harness_pid: 2 ** 22 + 12345, harness_version: "old" }), null);
});
