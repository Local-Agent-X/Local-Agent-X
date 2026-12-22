/**
 * The situational digest: a row of the conversation, written to op_messages on
 * the rounds that carry one, on every provider.
 *
 * It used to be rebuilt every round and sent as the last row of that request
 * only, so no request held the digest the one before it ended with. Two things
 * depend on the earlier rows staying as they were sent:
 *
 *  - Claude's thinking. A thinking block is valid only behind the exact
 *    conversation it was written after. With the digest gone from in front of
 *    it, the API accepted the replayed block and silently left it out: on Opus
 *    5.6, Sonnet 5.6 and Opus 5.5, every block of every tool step came back
 *    `thinking_dropped / prefix_binding_mismatch` (2026-12-21, real requests).
 *  - Prompt caches that go by token prefix. A hybrid local model (qwen3.8)
 *    resumes only from checkpoints near the end of the last prompt, and
 *    re-read its whole 35k-token prompt on the message after a digest
 *    (2026-11-03).
 *
 * Saved, it is history like any other row: every later round and message
 * reads it back in place, merged with an adjacent user row exactly as this
 * round's request merged it (build-input.ts collapseAdjacentUserMessages), so
 * each request extends the last. It is a harness row ("digest",
 * harness-rows.ts): hidden from the transcript, memory and retract.
 *
 * Cadence: the first round with something to say, then every DIGEST_EVERY
 * rounds, because each one stays for good; between them the model reads the
 * last one. The `build` lane carries none: it has its own evidence and render
 * gates.
 */
import { createLogger } from "../../logger.js";
import type { Op } from "../../ops/types.js";
import { appendOpMessage, readOpMessages } from "../store.js";
import { buildSituationalAwareness } from "./situational-awareness.js";

const logger = createLogger("canonical-loop.digest-row");

/** Rounds between digests. */
export const DIGEST_EVERY = 8;

/** Lanes that carry a digest at all. */
function digestLane(op: Op): boolean {
  return op.lane === "interactive" || op.lane === "agent" || op.lane === "background";
}

export function digestRowId(opId: string, turnIdx: number): string {
  return `sa-${opId}-${turnIdx}`;
}

/** Write this round's digest row when one is due, before the round's input
 *  is built (turn-loop.ts), so build-input reads it back as history.
 *
 *  Advice, so a failed write costs this round its digest and nothing else: the
 *  next round, finding no row, tries again. Thrown, it failed the whole op when
 *  another process held the op's lock past the half-second append wait, before
 *  the lease heartbeat could settle who owns it (lease-worker-fencing.test.ts). */
export async function writeDigestRow(op: Op, turnIdx: number): Promise<void> {
  if (!digestLane(op)) return;
  const rows = readOpMessages(op.id);
  const prefix = `sa-${op.id}-`;
  const written = rows.filter((r) => r.messageId.startsWith(prefix)).map((r) => r.turnIdx);
  // A retried round already holds its row; otherwise wait out the cadence.
  if (written.includes(turnIdx)) return;
  if (written.length > 0 && turnIdx - Math.max(...written) < DIGEST_EVERY) return;
  const digest = await buildSituationalAwareness(op, turnIdx);
  if (!digest) return;
  const row = {
    messageId: digestRowId(op.id, turnIdx),
    opId: op.id,
    turnIdx,
    seqInTurn: rows.filter((r) => r.turnIdx === turnIdx).reduce((max, r) => Math.max(max, r.seqInTurn + 1), 0),
    role: "user" as const,
    content: { text: digest, kind: "digest" },
    createdAt: new Date().toISOString(),
  };
  try {
    appendOpMessage(row);
  } catch (e) {
    logger.warn(`op=${op.id} turn=${turnIdx} runs without a digest: ${(e as Error).message}`);
  }
}
