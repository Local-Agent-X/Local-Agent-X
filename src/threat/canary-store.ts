/**
 * The install's canary set, kept on disk so a restart embeds the same tokens.
 *
 * The tokens sit in the system text of every request, ahead of the
 * conversation. A provider's prompt cache is keyed on everything before a
 * cached position, so a token that changes voids every entry after it. Until
 * 2026-12-25 the set was minted once per process: on the first message after a
 * restart every open conversation was written to the cache again in full (a
 * 307K-token conversation, twice in one night, each time the app was rebuilt
 * under it), and a hybrid local model re-read its whole head.
 *
 * So the set outlives the process and changes only when a breach burns it
 * (canaries.ts rotateCanaries), which is also when it is written again. The
 * tripwire is as strong as before: the tokens are as long and as random, they
 * are the app's own file (enrolled with its other at-rest secrets, so the
 * agent's file tools neither read nor write it), and a token the model has
 * leaked is still replaced at once.
 *
 * A file that is not three well-formed tokens reads as absent and is replaced.
 * An empty or common string taken as a token would match every reply.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeSecretFileAtomic } from "../auth/secret-file.js";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";

const logger = createLogger("threat.canary-store");

/** Under the data dir. Enrolled in APP_AT_REST_SECRET_BASENAMES. */
export const CANARY_STORE_BASENAME = "prompt-canaries.json";

const TOKEN_SHAPES = [/^CANARY-[0-9a-f]{16}-ALPHA$/, /^SENTINEL-[0-9a-f]{16}-BRAVO$/, /^TRIPWIRE-[0-9a-f]{16}-CHARLIE$/] as const;

function storePath(): string {
  return join(getLaxDir(), CANARY_STORE_BASENAME);
}

function wellFormed(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === TOKEN_SHAPES.length
    && TOKEN_SHAPES.every((shape, i) => typeof value[i] === "string" && shape.test(value[i] as string));
}

/** The stored set, or null when there is none to use. */
export function readStoredCanaries(): string[] | null {
  try {
    if (!existsSync(storePath())) return null;
    const stored = (JSON.parse(readFileSync(storePath(), "utf-8")) as { canaries?: unknown } | null)?.canaries;
    if (wellFormed(stored)) return [...stored];
    logger.warn("the stored canary set is not three well-formed tokens; a new set replaces it");
  } catch (e) {
    logger.warn(`the stored canary set could not be read (${(e as NodeJS.ErrnoException).code ?? "unreadable"}); a new set replaces it`);
  }
  return null;
}

/**
 * Keep `canaries` for the next process. A set that cannot be written still
 * guards this process; the next one mints its own, at the cost of one cache
 * rewrite per open conversation.
 */
export function storeCanaries(canaries: readonly string[]): void {
  try {
    mkdirSync(getLaxDir(), { recursive: true });
    writeSecretFileAtomic(storePath(), JSON.stringify({ canaries, storedAt: new Date().toISOString() }) + "\n");
  } catch (e) {
    logger.warn(`the canary set could not be stored (${(e as NodeJS.ErrnoException).code ?? "write failed"}); a restart will mint a new one`);
  }
}
