/**
 * The account-number guard's switch (Settings → Security → Account numbers):
 * on unless security.json says `"dataEgressGuard": false`. On, a call that
 * would send a bank account number (IBAN), a card number or a US SSN somewhere
 * the user does not trust asks them first (tools/http-egress-guard.ts); a run
 * with nobody to ask does not send it. On by default because each kind is
 * confirmed (check digits, or the SSN's own form) and so rarely wrong: one
 * false question in 20,025 outgoing calls, before the IBAN check existed.
 * Read from disk on every call, so a change applies to the next one.
 * LAX_DATA_EGRESS_GUARD=1 or =0 holds it on or off whatever the file says
 * (ops, benchmarks that measure with and without it).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../../lax-data-dir.js";
import { createLogger } from "../../logger.js";
import { updateSecurityJson } from "./egress-policy-state.js";

const logger = createLogger("security");

export interface DataEgressGuardStatus {
  enabled: boolean;
  /** Set by the environment: the saved choice has no effect. */
  held: boolean;
}

export function dataEgressGuardStatus(): DataEgressGuardStatus {
  const env = process.env.LAX_DATA_EGRESS_GUARD;
  const held = env === "1" || env === "0";
  return { enabled: held ? env === "1" : !savedOff(), held };
}

/** Only a file that says so: one that cannot be read leaves the guard on. */
function savedOff(): boolean {
  try {
    const cfgPath = join(getLaxDir(), "security.json");
    return existsSync(cfgPath) && JSON.parse(readFileSync(cfgPath, "utf-8")).dataEgressGuard === false;
  } catch {
    return false;
  }
}

export function loadDataEgressGuard(): boolean {
  return dataEgressGuardStatus().enabled;
}

export function setDataEgressGuard(enabled: boolean): DataEgressGuardStatus {
  updateSecurityJson({ dataEgressGuard: enabled });
  logger.info(`[security] Account-number guard turned ${enabled ? "on" : "off"}`);
  return dataEgressGuardStatus();
}
