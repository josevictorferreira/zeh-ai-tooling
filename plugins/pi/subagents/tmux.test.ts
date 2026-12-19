import { test } from "node:test";
import assert from "node:assert/strict";
import { listPanes, paneName, spawnPane, type Exec } from "./tmux.ts";

test("paneName keeps the first three words in snake_case", () => {
  assert.equal(paneName("Find auth middleware usage"), "find_auth_middleware");
  assert.equal(paneName("Fix-the  flaky/CI test"), "fix_the_flaky");
  assert.equal(paneName("Análise de código"), "analise_de_codigo");
  assert.equal(paneName("Review"), "review");
});

test("paneName falls back when the title has no words", () => {
  assert.equal(paneName("!!!"), "subagent");
});

/** Records tmux argv; answers has-session/list-sessions as "nothing there". */
function fakeTmux(): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (_command, args) => {
    calls.push(args);
    const missing = args[0] === "has-session";
    const stdout = args[0] === "list-sessions" ? "" : "%7";
    return { stdout, stderr: "", code: missing ? 1 : 0, killed: false };
  };
  return { exec, calls };
}

const base = { root: "root-id", name: "pi-demo", cwd: "/tmp", env: {}, command: "true", title: "Find auth flows" };

test("spawnPane splits a window of the launcher's session and titles the pane", async () => {
  const { exec, calls } = fakeTmux();
  const result = await spawnPane(exec, { ...base, session: "work" });
  assert.deepEqual(result, { paneId: "%7", session: "work" });
  const verbs = calls.map((c) => c[0]);
  assert.ok(!verbs.includes("new-session"), "no session is created");
  const split = calls.find((c) => c[0] === "split-window");
  assert.ok(split?.includes("=work:subagents"));
  assert.ok(calls.some((c) => c[0] === "select-pane" && c.join(" ").endsWith("-T find_auth_flows")));
});

test("spawnPane creates the window without switching to it when the split fails", async () => {
  const { exec, calls } = fakeTmux();
  const failing: Exec = async (command, args, options) =>
    args[0] === "split-window"
      ? { stdout: "", stderr: "can't find window", code: 1, killed: false }
      : exec(command, args, options);
  await spawnPane(failing, { ...base, session: "work" });
  const created = calls.find((c) => c[0] === "new-window");
  assert.ok(created?.includes("-d"));
  assert.ok(created?.includes("=work:"));
});

test("spawnPane creates a tagged session when the launcher is outside tmux", async () => {
  const { exec, calls } = fakeTmux();
  const result = await spawnPane(exec, base);
  assert.equal(result.session, "pi-demo");
  assert.ok(calls.some((c) => c[0] === "new-session" && c.includes("pi-demo")));
  assert.ok(calls.some((c) => c[0] === "set-option" && c.includes("@pi_root")));
});

test("listPanes tells an unanswered tmux apart from one with no panes", async () => {
  const answer = (code: number, stdout: string, stderr: string, killed = false): Exec =>
    async () => ({ stdout, stderr, code, killed });
  assert.deepEqual(await listPanes(answer(0, "%1\n%2\n", "")), new Set(["%1", "%2"]));
  assert.deepEqual(await listPanes(answer(1, "", "no server running on /tmp/tmux-1000/default")), new Set());
  assert.equal(await listPanes(answer(-1, "", "", true)), undefined, "a timeout is unknown, not empty");
});
