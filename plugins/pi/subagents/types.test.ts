import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerTypes, resolveType, type SubagentType } from "./types.ts";

async function withTempAgentDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const prev = process.env.PI_CODING_AGENT_DIR;
  const dir = await mkdtemp(join(tmpdir(), "pi-subagents-types-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test("registered type resolves with its fields", async () => {
  await withTempAgentDir(async () => {
    const custom: SubagentType = {
      name: "test-builder",
      description: "Builds things for test",
      prompt: "Base builder instructions.",
      tools: ["read", "edit", "bash"],
      skills: ["some-skill"],
    };
    registerTypes([custom]);
    const resolved = await resolveType("test-builder");
    assert.equal(resolved.name, "test-builder");
    assert.equal(resolved.description, "Builds things for test");
    assert.equal(resolved.prompt, "Base builder instructions.");
    assert.deepEqual(resolved.tools, ["read", "edit", "bash"]);
    assert.deepEqual(resolved.skills, ["some-skill"]);
  });
});

test("override file replaces tools and appends body on a registered type", async () => {
  await withTempAgentDir(async (agentDir) => {
    registerTypes([
      {
        name: "test-validator",
        description: "Validates output",
        prompt: "Base validator prompt.",
        tools: ["read", "grep"],
      },
    ]);
    const subagentsDir = join(agentDir, "subagents");
    await mkdir(subagentsDir, { recursive: true });
    await writeFile(
      join(subagentsDir, "test-validator.md"),
      "---\ntools: [read, bash]\nmodel: velox/glm-5-4\n---\nExtra project rules.\n",
      "utf8",
    );
    const resolved = await resolveType("test-validator");
    assert.deepEqual(resolved.tools, ["read", "bash"]);
    assert.deepEqual(resolved.models, ["velox/glm-5-4"]);
    assert.equal(resolved.prompt, "Base validator prompt.\n\nExtra project rules.");
  });
});

test("unknown type throws with the known list including registered types", async () => {
  await withTempAgentDir(async () => {
    registerTypes([
      {
        name: "test-qa",
        description: "QA agent",
        prompt: "Test everything.",
      },
    ]);
    await assert.rejects(
      () => resolveType("does-not-exist"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /unknown subagent type "does-not-exist"/);
        assert.match(err.message, /explorer/);
        assert.match(err.message, /test-qa/);
        return true;
      },
    );
  });
});
