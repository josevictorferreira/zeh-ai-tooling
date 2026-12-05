import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// Mechanical check of a research node's findings.md, run by the harness in
// place of a validator. Node built-ins only.

/**
 * Problems with a findings file: no `## Sources` section, or backticked repo
 * paths that do not exist. A path is only checked when its first segment
 * exists in the repo, so URLs, package names and paths outside it are skipped.
 */
export function checkFindings(text: string, repoDir: string): string[] {
  const problems: string[] = [];
  if (!/^#{1,6}\s*sources\b/im.test(text)) problems.push("findings have no `## Sources` section");
  const missing = new Set<string>();
  for (const m of text.matchAll(/`([^`\s]+)`/g)) {
    const cited = m[1];
    if (cited.includes("://") || cited.startsWith("@") || cited.startsWith("~") || isAbsolute(cited)) continue;
    // drop ./ and a :line, :line:col or #Lline suffix
    const path = cited.replace(/^\.\//, "").replace(/(?::\d+(?:[-:]\d+)*|#L\d+(?:-L?\d+)?)$/, "");
    if (!path.includes("/") || /[*?{}<>$]/.test(path)) continue;
    const first = path.split("/")[0];
    if (!first || first === ".." || !existsSync(join(repoDir, first))) continue;
    if (!existsSync(join(repoDir, path))) missing.add(cited);
  }
  if (missing.size > 0) {
    const list = [...missing].slice(0, 10).map((p) => "`" + p + "`").join(", ");
    problems.push("cited repo paths do not exist: " + list + (missing.size > 10 ? " (+" + (missing.size - 10) + " more)" : ""));
  }
  return problems;
}
