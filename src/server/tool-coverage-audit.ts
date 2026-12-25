import type { ToolPolicy } from "../tool-policy/index.js";
import type { ToolDefinition } from "../types.js";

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
  const { auditKernelCoverage, printKernelCoverageReport } = await import("../ari-kernel/index.js");
  const seen = new Set<string>();
  const names: string[] = [];
  for (const t of [...allAgentTools, ...bridgeTools]) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    names.push(t.name);
  }
  printPolicyCoverageReport(auditPolicyCoverage(names, toolPolicy));
  // Twin audit for AriKernel's TOOL_CLASS_MAP. Unmapped tools fail
  // closed at runtime — surface the gap at boot so devs catch it before
  // a user does. (The TOOL_CLASS_MAP × TOOL_RISK alignment invariant
  // that used to be a runtime audit is now enforced at compile time
  // via the single TOOLS record in src/tool-registry.ts.)
  printKernelCoverageReport(auditKernelCoverage(names));
}
