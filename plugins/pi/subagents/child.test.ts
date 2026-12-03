import { test } from "node:test";
import assert from "node:assert/strict";
import { trailingErrors } from "./child.ts";

const assistant = (stopReason: string) => ({ type: "message", message: { role: "assistant", stopReason, content: [] } });
const user = { type: "message", message: { role: "user", content: "retry" } };
const toolResult = { type: "message", message: { role: "toolResult", content: [] } };

test("trailingErrors counts provider errors since the last successful reply", () => {
  assert.equal(trailingErrors([user, assistant("error")]), 1);
  assert.equal(trailingErrors([user, assistant("error"), user, assistant("error"), user, assistant("error")]), 3);
});

test("trailingErrors starts over once a request succeeds", () => {
  const branch = [user, assistant("error"), user, assistant("toolUse"), toolResult, assistant("error")];
  assert.equal(trailingErrors(branch), 1);
  assert.equal(trailingErrors([user, assistant("error"), user, assistant("stop")]), 0);
});
