/**
 * The chat turns whose chat does not have them on disk yet.
 *
 * A turn's op ends before its chat is written. A process that died in between
 * left an op that is over, which no recovery looks at, and a message and reply
 * no chat shows. So each turn is noted here, one empty file named after its op,
 * from its op's start until its chat is saved; the next start saves what is
 * still noted (routes/chat/run-chat-turn/orphaned-turn.ts). A chat's own rows
 * cannot say this: a message missing from it may have been taken back.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "../logger.js";
import { OPS_BASE } from "./op-store.js";

const logger = createLogger("ops.unsaved-turns");
const FOLDER = join(dirname(OPS_BASE), "unsaved-chat-turns");

export function noteTurnUnsaved(opId: string): void {
  try {
    mkdirSync(FOLDER, { recursive: true });
    writeFileSync(join(FOLDER, opId), "");
  } catch (e) { logger.warn(`${opId} is not noted, and is lost if the server stops before its chat is saved: ${(e as Error).message}`); }
}

export function noteTurnSaved(opId: string): void {
  try { rmSync(join(FOLDER, opId), { force: true }); } catch (e) { logger.warn(`${opId} is still noted as unsaved: ${(e as Error).message}`); }
}

export function unsavedTurnIds(): string[] {
  try { return readdirSync(FOLDER); } catch { return []; } // none was ever noted
}
