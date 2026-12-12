/**
 * One dream batch, run until every session in it is either read or skipped.
 *
 * A provider can refuse a whole batch for one session in it (2026-12-11: a
 * chat that opened with a request Opus would not touch was in four batches,
 * each refused in 2 s with no output). The dream used to mark the batch read
 * anyway, so the other sessions sent with it were never consolidated. Now a
 * refused batch is split in half and each half sent again, down to the one
 * session the model will not read. That session is skipped: marked read and
 * never sent again, which the owner chose over holding it for another model
 * (the chats a model refuses are ones he does not need in memory).
 *
 * A refusal is recognised by its code, `model_refusal`, which every adapter
 * reports for its provider's policy stop (Anthropic `refusal`, OpenAI-compatible
 * and Ollama `content_filter`, Gemini `SAFETY` and kin; canonical-loop
 * `model-stop.ts`). A model that declines in prose and ends its turn normally
 * gives no signal: its batch counts as read, as any finished batch does.
 *
 * Any other failure (network, cancel) marks nothing: the sessions stay unread
 * and the next dream sends them again.
 */
import { MODEL_REFUSAL_CODE } from "../../canonical-loop/public/model-stop.js";
import type { SessionTranscript } from "../../memory/dream.js";
import type { AgentTurn } from "../../types.js";

export interface DreamBatchOutcome {
  /** Sessions a finished run read: record them. */
  read: SessionTranscript[];
  /** Sessions the model refused on their own: record them too, never send again. */
  skipped: SessionTranscript[];
  /** Why a run failed for a reason other than a refusal; its sessions stay unread. */
  failures: string[];
}

export async function runDreamBatch(
  batch: SessionTranscript[],
  run: (batch: SessionTranscript[]) => Promise<AgentTurn>,
): Promise<DreamBatchOutcome> {
  const turn = await run(batch);
  // A run stopped at its step limit still read the whole batch it was sent.
  if (turn.stopReason === "end_turn" || turn.stopReason === "max_iterations") {
    return { read: batch, skipped: [], failures: [] };
  }
  if (turn.errorCode !== MODEL_REFUSAL_CODE) {
    return { read: [], skipped: [], failures: [turn.errorMessage ?? `the run ended: ${turn.stopReason}`] };
  }
  if (batch.length === 1) return { read: [], skipped: batch, failures: [] };
  const mid = Math.ceil(batch.length / 2);
  const halves = [await runDreamBatch(batch.slice(0, mid), run), await runDreamBatch(batch.slice(mid), run)];
  return {
    read: halves.flatMap((h) => h.read),
    skipped: halves.flatMap((h) => h.skipped),
    failures: halves.flatMap((h) => h.failures),
  };
}
