import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFindings } from "./findings.ts";

test("checkFindings requires a Sources section and flags only cited repo paths that do not exist", () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-graph-findings-"));
  try {
    mkdirSync(join(repo, "src", "lib"), { recursive: true });
    writeFileSync(join(repo, "src", "lib", "a.ts"), "");
    const ok = [
      "Uses `src/lib/a.ts:12`, `./src/lib/a.ts#L3-L9` and `src/lib/`.",
      "Also `node_modules/x/index.js`, `@types/node`, `https://x.dev/a/b`, `/etc/hosts`, `src/**/*.ts`, `feat/branch`, `npm`.",
      "",
      "### Sources",
      "- https://x.dev/a/b",
    ].join("\n");
    assert.deepEqual(checkFindings(ok, repo), []);

    const bad = checkFindings("See `src/lib/b.ts:4` and `src/gone/c.ts`.", repo);
    assert.equal(bad.length, 2);
    assert.match(bad[0], /no `## Sources`/);
    assert.match(bad[1], /`src\/lib\/b\.ts:4`, `src\/gone\/c\.ts`/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
