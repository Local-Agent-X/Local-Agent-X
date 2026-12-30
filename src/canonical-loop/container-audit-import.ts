/**
 * The signed audit records a container wrote, carried into this machine's
 * trail before the container's own state folder is deleted. A container cannot
 * append to the server's file, so its calls would leave no record otherwise.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { listAuditFiles, parseAuditLines } from "../threat/audit-crypto.js";
import { CryptoAuditTrail, getSharedAuditTrail } from "../threat/audit-trail.js";

/** `stateDir` is the container's data folder; `opId` the run it served. */
export function importContainerAudit(stateDir: string, opId: string): void {
  const dir = join(stateDir, "audit");
  const trail = getSharedAuditTrail(getLaxDir());
  for (const { path } of listAuditFiles(dir).reverse()) {
    // Rows that do not verify are still worth reading, and must not pass for
    // ones that do.
    const intact = CryptoAuditTrail.verify(path).valid;
    if (!intact) {
      trail.record({ sessionId: opId, event: "container_audit_broken", decision: "warn", reason: "The records from this run's container do not verify; they follow, marked unverified" });
    }
    for (const { sessionId, event, toolName, decision, reason, role, controlsApplied, threatScore, threatLevel, dataLabels, timestamp } of parseAuditLines(readFileSync(path, "utf-8"))) {
      trail.record({ sessionId, event, toolName, decision, role, controlsApplied, threatScore, threatLevel, dataLabels,
        reason: `[container ${timestamp}${intact ? "" : ", unverified"}] ${reason}` });
    }
  }
  // Read once: a cleanup that is tried again must not record them twice.
  rmSync(dir, { recursive: true, force: true });
}
