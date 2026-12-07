/**
 * Machine facts: what this computer allows and has installed, checked at
 * startup and daily (server/background-jobs), plus every way it has stopped
 * a command (recorded by the shell tool and the build gate). Read by chat's
 * system prompt and every spawned agent's, so a plan is made knowing them.
 */
import { createLogger } from "../logger.js";
import { probeMachineFacts } from "./probe.js";
import { readMachineFacts, withRefusal, writeMachineFacts, type MachineFactsFile } from "./store.js";
import { renderMachineFacts, renderMachineFactsSince } from "./render.js";

export { renderMachineFacts } from "./render.js";
export type { MachineFactsFile, SeenRefusal } from "./store.js";

const logger = createLogger("machine-facts");

let cache: MachineFactsFile | null = null;

function current(): MachineFactsFile {
  if (!cache) cache = readMachineFacts();
  return cache;
}

/** The "## This machine" text, or "" before anything is known. */
export function machineFactsText(): string {
  return renderMachineFacts(current());
}

/** What is known now that `frozen` (a session's earlier machineFactsText) lacks, or "". */
export function machineFactsSinceText(frozen: string): string {
  return renderMachineFactsSince(current(), frozen);
}

/** Probe again and keep the result; what was seen blocking stays. */
export async function refreshMachineFacts(): Promise<void> {
  const probed = await probeMachineFacts();
  cache = { ...readMachineFacts(), probed };
  writeMachineFacts(cache);
}

/** Remember that this machine stopped a command, for every later plan. */
export function recordMachineRefusal(refusal: { what: string; advice?: string; command: string }): void {
  try {
    cache = withRefusal(readMachineFacts(), refusal);
    writeMachineFacts(cache);
  } catch (e) {
    logger.warn(`[machine-facts] could not record a refusal: ${(e as Error).message}`);
  }
}

/** Test seam: forget the in-memory copy. */
export function _resetMachineFactsCache(): void {
  cache = null;
}
