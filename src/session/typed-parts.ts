/**
 * Which pieces of a sent message its owner typed. A page puts text of its own
 * around what was typed (the App IDE's instructions and preview errors, a list
 * of attached files), so its frame names the typed pieces beside the message
 * (`typedParts`).
 */
import { EXTERNAL_CONTENT_EVIDENCE_RE } from "../external-content-markers.js";
import { containsHarnessMarker } from "../harness-text.js";
import { createLogger } from "../logger.js";
import { userAuthoredRequest } from "../slash-commands.js";

const logger = createLogger("session.typed-parts");

const TYPED_PARTS_MAX = 256;

/** Text a client marked as pasted (`<pasted_content …>` to the first closing tag
 *  after it, or to the end when none closes it): the user put it there and may
 *  not have written it, or read it. */
interface Paste { start: number; bodyStart: number; end: number; closed: boolean }

/** The tag that opens or closes a paste, from `from` on: where it starts and ends. */
function tagFrom(name: RegExp, text: string, from: number): { start: number; end: number } | null {
  name.lastIndex = from;
  const tag = name.exec(text);
  const bracket = tag ? text.indexOf(">", name.lastIndex) : -1;
  return tag && bracket !== -1 ? { start: tag.index, end: bracket + 1 } : null;
}

/** Every paste in `text`. One pass over it: a tag with no ">" anywhere after it
 *  ends the search, since no later tag has one either. */
function pastesIn(text: string): Paste[] {
  const pastes: Paste[] = [];
  for (let from = 0; ;) {
    const open = tagFrom(/<pasted_content\b/gi, text, from);
    if (!open) return pastes;
    const close = tagFrom(/<\/pasted_content\b/gi, text, open.end);
    pastes.push({ start: open.start, bodyStart: open.end, end: close?.end ?? text.length, closed: close !== null });
    if (!close) return pastes;
    from = close.end;
  }
}

/** The stretches of `text` around its pastes, in order: one more than it has pastes. */
export function outsidePastes(text: string): string[] {
  const pastes = pastesIn(text);
  return [...pastes.map((paste, i) => text.slice(pastes[i - 1]?.end ?? 0, paste.start)), text.slice(pastes.at(-1)?.end ?? 0)];
}

/** `text` as the owner's words, as the gates read them: a slash command as they typed it, "" when it carries outside
 *  content or the harness's own text. */
export function wordsIn(text: string): string {
  // The markers' patterns take the blanks before them, over and over in a long
  // run; no marker holds more than a few.
  const blanksCut = text.replace(/\s{9,}/g, (run) => run.slice(0, 8));
  return containsHarnessMarker(blanksCut) || EXTERNAL_CONTENT_EVIDENCE_RE.test(text) ? "" : userAuthoredRequest(text);
}

/** Whether every piece is found in `stretches`, each after the one before it. */
function inOrder(pieces: readonly string[], stretches: readonly string[]): boolean {
  let stretch = 0;
  let from = 0;
  for (const piece of pieces) {
    let at = -1;
    while (stretch < stretches.length && (at = stretches[stretch].indexOf(piece, from)) === -1) { stretch++; from = 0; }
    if (at === -1) return false;
    from = at + piece.length;
  }
  return true;
}

/** The stretches of `said` a claimed piece may stand in: all outside its pastes.
 *  A tag nothing closes, in text no piece claims, is the page's own (a file of
 *  that name), so what follows it is not hidden. One a piece holds is a paste
 *  that was cut, and a closed one may be real: both hide what they hold. */
function claimable(said: string, parts: readonly string[]): string[] {
  const stretches = outsidePastes(said);
  const last = pastesIn(said).at(-1);
  if (!last || last.closed || parts.some((part) => pastesIn(part).some((paste) => !paste.closed))) return stretches;
  return [...stretches.slice(0, -1), said.slice(last.bodyStart)];
}

/** Whether `pieces` stand in `text` in order, each after the one before it. */
export function piecesStandIn(pieces: readonly string[], text: string): boolean {
  return inOrder(pieces, [text]);
}

function placed(claimed: unknown, message: string): string[] | null {
  if (!Array.isArray(claimed) || claimed.length > TYPED_PARTS_MAX || !claimed.every((p): p is string => typeof p === "string")) return null;
  const parts = claimed.filter((p) => p.trim());
  // Found again outside its pastes and a command's instructions, so naming a
  // piece of either gains nothing. Marks are not judged here: each reader judges
  // the whole message by its own (learned-pieces.ts, unnamed-delete-gate.ts).
  const said = userAuthoredRequest(message);
  return piecesStandIn(parts, message) && inOrder(parts.flatMap(outsidePastes), claimable(said, parts)) ? parts : null;
}

/**
 * The typed pieces a client names for `message`, checked where the message
 * enters. Undefined: it named none, and the whole message was typed (an older
 * page, the phone). Empty: nothing in it was typed. Pieces that are not all in
 * the message, in order, count as none: a claim can only lower what is taken
 * as the owner's words.
 */
export function typedPartsOf(claimed: unknown, message: string, sessionId: string): string[] | undefined {
  if (claimed === undefined) return undefined;
  const parts = placed(claimed, message);
  if (parts) return parts;
  logger.warn(`typed parts not accepted sess=${sessionId} count=${Array.isArray(claimed) ? claimed.length : "none"} msg_len=${message.length}: nothing in it counts as typed`);
  return [];
}
