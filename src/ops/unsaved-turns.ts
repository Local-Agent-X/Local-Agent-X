/**
 * The chat turns whose chat does not have them on disk yet.
 *
 * A turn's op ends before its chat is written. A process that died in between
 * left an op that is over, which no recovery looks at, and a message and reply
 * no chat shows. So each turn is noted here, one empty file named after its op,
 * from before its op is written until its chat is saved; the next start saves what is
 * still noted (routes/chat/run-chat-turn/orphaned-turn.ts). A chat's own rows
 * cannot say this: a message missing from it may have been taken back.
 *
 * An op that is noted so says it (Op.savedIsNoted): with no note, its chat has
 * the turn, or had it. One without the mark is from a version that kept no
 * notes, and nothing can tell whether its chat ever had it.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";

const logger = createLogger("ops.unsaved-turns");
const FOLDER = join(getLaxDir(), "unsaved-chat-turns");

/** False when it could not be noted. */
export function noteTurnUnsaved(opId: string): boolean {
  try {
    mkdirSync(FOLDER, { recursive: true });
    writeFileSync(join(FOLDER, opId), "");
    return true;
  } catch (e) {
    logger.warn(`${opId} is not noted, and is lost if the server stops before its chat is saved: ${(e as Error).message}`);
    return false;
  }
}

export function isTurnUnsaved(opId: string): boolean { return existsSync(join(FOLDER, opId)); }

export function noteTurnSaved(opId: string): void {
  try { rmSync(join(FOLDER, opId), { force: true }); } catch (e) { logger.warn(`${opId} is still noted as unsaved: ${(e as Error).message}`); }
}

export function unsavedTurnIds(): string[] {
  try { return readdirSync(FOLDER); } catch { return []; } // none was ever noted
}
