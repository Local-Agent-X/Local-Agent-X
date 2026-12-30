import type { ToolPolicy } from "../tool-policy/index.js";
import type { ToolDefinition } from "../types.js";
import { createLogger } from "../logger.js";
import { ioClassOf } from "../tool-registry.js";

const logger = createLogger("tool-coverage");

/** Boot-time coverage audit — catch newly-registered tools that don't
 *  have a matching policy rule (would hit deny-by-default at runtime).
 *  Same shape as runSecurityAudit + printAuditReport already wired in
 *  logStartup. We dedupe by name across allAgentTools + bridgeTools
 *  since some tools register on both surfaces. The report goes to the
 *  startup banner via the same logger.error path; if any tool is
 *  uncovered, it'll be visible immediately on server boot instead of
 *  surfacing as a "BLOCKED by tool-policy" failure to a real user. */
export async function reportToolCoverage(
  { allAgentTools, bridgeTools, toolPolicy }: { allAgentTools: ToolDefinition[]; bridgeTools: ToolDefinition[]; toolPolicy: ToolPolicy },
): Promise<void> {
  const { auditPolicyCoverage, printPolicyCoverageReport } = await import("../tool-policy/index.js");
  const seen = new Set<string>();
  const names: string[] = [];
  for (const t of [...allAgentTools, ...bridgeTools]) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    names.push(t.name);
  }
  printPolicyCoverageReport(auditPolicyCoverage(names, toolPolicy));
  // A tool nobody classified is refused at every call (run-rules.ts), so a
  // developer should see it here before a user does.
  const unclassified = names.filter((name) => ioClassOf(name) === undefined);
  if (unclassified.length > 0) {
    logger.error(`  \x1b[31m✖\x1b[0m ${unclassified.length} of ${names.length} tools say nothing of what they reach, and every call to them is refused: ${unclassified.join(", ")}. Give each a row in src/tool-policy/.`);
  }
}
