/**
 * The autopilot Operation's event log and its operation.json, written by the
 * round loop (loop.ts) and by the end of the shift (shift-end.ts).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { autopilotRecord, type Operation } from "./operation-types.js";
import { writeOperationRecord } from "../ops/operation-record-file.js";

import { createLogger } from "../logger.js";
const logger = createLogger("autopilot.loop");

export function addOpEvent(op: Operation, level: Operation["events"][number]["level"], message: string): void {
  op.events.push({ ts: Date.now(), level, message });
  // Cap event log to last 200 to bound memory.
  if (op.events.length > 200) op.events = op.events.slice(-200);
}

export function persistOp(op: Operation, workspaceDir: string): void {
  try {
    const opDir = join(workspaceDir, op.id);
    if (!existsSync(opDir)) return;
    writeOperationRecord(opDir, JSON.stringify(autopilotRecord(op), null, 2));
  } catch (e) {
    logger.warn(`[autopilot.loop] persist failed: ${(e as Error).message}`);
  }
}
