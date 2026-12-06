import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Pi loads the extension once at startup, but cli.ts runs fresh on every call,
// so after an update the two can disagree. Both record a hash of this
// directory's sources so the CLI can refuse to steer a harness running older code.

const DIR = dirname(fileURLToPath(import.meta.url));

/** Hash of the extension's non-test .ts sources as they are on disk now. */
export function computeCodeVersion(dir = DIR): string {
  const hash = createHash("sha256");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .sort();
  for (const f of files) {
    hash.update(f + "\0");
    hash.update(readFileSync(join(dir, f)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/** The version of the code loaded into this process, fixed at import time. */
export const CODE_VERSION = computeCodeVersion();

/**
 * Why the CLI must not change a graph whose live harness runs other code, or
 * null. An old harness ignores fields a newer CLI relies on (e.g. retry
 * resuming from commit_sha), so a mismatch silently changes what a command does.
 */
export function harnessMismatch(
  meta: { harness_pid: number | null; harness_version: string | null },
  version = CODE_VERSION,
): string | null {
  if (!meta.harness_pid || meta.harness_version === version) return null;
  try {
    process.kill(meta.harness_pid, 0);
  } catch (err) {
    // ESRCH: the harness is gone, so nothing can misread the change
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return null;
  }
  return (
    "the harness running this graph (Pi pid " + meta.harness_pid + ", code " + (meta.harness_version ?? "older than version tracking") +
    ") was loaded from different graph extension code than this CLI (" + version + "), so it would misread this change. " +
    "Restart it first: /graph-stop, quit Pi, start Pi again, /graph-start, then rerun this command."
  );
}
