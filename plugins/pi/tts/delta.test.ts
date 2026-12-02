import { test } from "node:test";
import assert from "node:assert/strict";
import { deltaSince, type Entry } from "./delta.ts";

const user = (id: string, text: string): Entry => ({ type: "message", id, message: { role: "user", content: text } });
const assistant = (id: string, text: string): Entry => ({
  type: "message",
  id,
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const toolResult = (id: string): Entry => ({
  type: "message",
  id,
  message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "out" }] },
});

test("everything is new on the first stop of the session", () => {
  const branch = [user("u1", "fix the bug"), toolResult("t1"), assistant("a1", "done")];
  assert.deepEqual(deltaSince(branch, 0), { from: 0, to: 3 });
});

test("only entries appended since the previous stop are new", () => {
  const branch = [
    user("u1", "fix the bug"),
    assistant("a1", "done"),
    user("u2", "also add tests"),
    toolResult("t2"),
    assistant("a2", "tests added"),
  ];
  assert.deepEqual(deltaSince(branch, 3), { from: 3, to: 5 });
});

test("a shrunken or rewound branch (tree navigation) is treated as a fresh start", () => {
  const branch = [user("u1", "fix the bug"), assistant("a1", "done")];
  assert.deepEqual(deltaSince(branch, 99), { from: 0, to: 2 });
});

test("nothing new when the branch did not grow", () => {
  assert.deepEqual(deltaSince([user("u1", "hi")], 1), { from: 1, to: 1 });
});
