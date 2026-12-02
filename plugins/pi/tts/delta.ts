// The stretch of the session branch a single agent run appended, i.e. what
// changed between two consecutive stops. Pi persists no run-boundary entry, so
// the caller records the branch length at each stop and asks for the delta on
// the next one.

// deltaSince reads nothing from the entries, so any session entry is accepted.
export type Entry = unknown;

/** Pure: index range [from, to) of `branch` added since the previous stop. */
export function deltaSince(branch: readonly Entry[], previousLength: number): { from: number; to: number } {
  // A shorter branch means /tree or a fork rewound history: nothing lines up
  // with the old offset any more, so the whole current branch is the update.
  const from = previousLength > branch.length ? 0 : previousLength;
  return { from, to: branch.length };
}
