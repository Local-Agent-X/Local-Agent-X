/**
 * The opening of a chat's next message, read by its local model while the
 * chat is idle (canonical-loop/chat-runner/opening-read.ts says why).
 *
 * When it runs:
 *   - as a turn ends, at once: the conversation the next message replays is
 *     known then, and the person may answer within seconds;
 *   - again after side work on the same model, on a runtime with one slot:
 *     a memory write or a classifier replaced the chat's prompt there
 *     (local-runtimes/conversation-quiet.ts), and left alone the message
 *     after any pause would wait for the whole prompt to be read.
 *
 * It is given up the moment a turn starts on a local model: the GPU is that
 * turn's, and so is the prompt in the runtime. A turn on a cloud model takes
 * neither and changes nothing here.
 */
import type { Session } from "../../types.js";
import { hasOpeningBuilder, readOpeningAhead } from "../../canonical-loop/public/opening-read.js";
import { ollamaModelKey } from "../../local-runtimes/context-sizing-core.js";
import { onSideCallEnded } from "../../local-runtimes/conversation-quiet.js";
import { slotsForModel } from "../../local-runtimes/local-runtime-slots.js";
import { isServingChat } from "../../local-runtimes/residency.js";
import { runForSession } from "../../session/private-session.js";
import { createLogger } from "../../logger.js";
import { nextTurnHistory } from "./turn-history.js";

const logger = createLogger("agent-request.opening-while-idle");

/** How long after the last side call ends the chat's opening is read again:
 *  side calls held for the same quiet run one after another. */
export const READ_AGAIN_AFTER_MS = 15_000;

/** The chat whose prompt a model's runtime should hold, and how to read its opening. */
interface Opening {
  sessionId: string;
  model: string;
  read: (signal: AbortSignal) => Promise<void>;
  stop: AbortController | null;
  again: ReturnType<typeof setTimeout> | null;
}

/** Per model: the chat that last ended a turn on it. */
const openings = new Map<string, Opening>();

function run(opening: Opening): void {
  opening.stop?.abort();
  const stop = new AbortController();
  opening.stop = stop;
  void runForSession(opening.sessionId, () => opening.read(stop.signal))
    .catch((e) => { if (!stop.signal.aborted) logger.warn(`${opening.model}: the next opening of ${opening.sessionId.slice(0, 16)} was not read ahead: ${(e as Error).message}`); })
    .finally(() => { if (opening.stop === stop) opening.stop = null; });
}

/** A turn on this chat just ended on `ranOn`: its model reads the next message's opening. */
export function readOpeningWhileIdle(session: Pick<Session, "id" | "messages" | "compactionCheckpoint">, ranOn: { provider: string; model: string }): void {
  const { id, compactionCheckpoint } = session;
  if (!hasOpeningBuilder(id)) return;
  const rows = [...session.messages];
  const key = ollamaModelKey(ranOn.model);
  forget(key);
  const opening: Opening = {
    sessionId: id, model: ranOn.model, stop: null, again: null,
    read: async (signal) => {
      // The conversation the next message will replay, by the code that will
      // build it. None when that message folds the chat first: it reads the
      // folded chat from its start whatever was read here.
      const messages = await nextTurnHistory({ sessionMessages: rows, compactionCheckpoint, sessionId: id }, ranOn);
      if (!messages || signal.aborted) return;
      const read = await readOpeningAhead(id, messages, signal);
      if (read) logger.info(`${read.model}: read the next opening of ${id.slice(0, 16)} ahead in ${(read.ms / 1000).toFixed(1)} s (${read.promptTokens ?? "?"} prompt tokens, ${read.cachedTokens ?? "?"} from cache)`);
    },
  };
  openings.set(key, opening);
  run(opening);
}

function forget(key: string): void {
  const opening = openings.get(key);
  if (!opening) return;
  opening.stop?.abort();
  if (opening.again) clearTimeout(opening.again);
  openings.delete(key);
}

/** A turn is starting on `resolved`: a local model's GPU and prompt are its own now. */
export function openingsMakeWay(resolved: { provider: string; model: string }): void {
  if (resolved.provider !== "local" && resolved.provider !== "custom") return;
  // Every local runtime shares this machine's GPU, so every read makes way.
  for (const key of [...openings.keys()]) forget(key);
}

/** Side work on `model` ended: where it replaced the chat's prompt, read the opening again. */
function readAgainAfterSideWork(model: string): void {
  const opening = openings.get(ollamaModelKey(model));
  if (!opening) return;
  if (opening.again) clearTimeout(opening.again);
  opening.again = setTimeout(() => {
    opening.again = null;
    void slotsForModel(model).then((slots) => {
      // With a slot of its own the chat's prompt was never replaced.
      if (slots > 1 || openings.get(ollamaModelKey(model)) !== opening || opening.stop || isServingChat(model)) return;
      run(opening);
    }).catch(() => { /* the slot count was unreadable: nothing is read again */ });
  }, READ_AGAIN_AFTER_MS);
  opening.again.unref?.();
}

onSideCallEnded(readAgainAfterSideWork);

/** Test seam. */
export function _resetOpeningsForTests(): void {
  for (const key of [...openings.keys()]) forget(key);
}
