/**
 * The kept learned procedures for the app in front: what Handler mode found
 * about an app ("export is Ctrl+M in Premiere"), offered the next time that
 * app's window is in front (docs/proposals/handler-mode.md item 7).
 *
 * A procedure names its app (`app:` in its SKILL.md, set by the review that
 * proposed it). It is offered only while verified active, through the same
 * check the suggestion nudge uses (learned-suggestion.ts
 * verifiedActiveProtocol): a draft, a discarded or a tampered record never is.
 *
 * The whole body is given, not a nudge to load it: a Handler turn has
 * `computer` alone, no `protocol` tool to load one with, and its commands are
 * a few words ("export this"), too few for the wording match to admit
 * anything. The front window says which app the words are about.
 */
import crossSessionLearner from "../cognition/cross-session-learning/index.js";
import type { LearnedCandidate } from "../cognition/cross-session-learning/types.js";
import { getAllProtocols } from "./index.js";
import { loadLearnedProtocol, type LearnedProtocolRecord } from "./learned-lifecycle.js";
import { verifiedActiveProtocol } from "./learned-suggestion.js";
import type { Protocol } from "./types.js";

/** At most this many procedures ride on a turn. */
export const APP_PROCEDURES_MAX = 3;
/** Each body is cut here: they are meant to be a few lines. */
export const APP_PROCEDURE_BODY_MAX_CHARS = 1500;

export interface AppProcedure { app: string; name: string; description: string; body: string }

const words = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** Does the window `title` belong to `app`: its name, as whole words, is in the title. */
export function titleNamesApp(title: string, app: string): boolean {
  const name = words(app);
  return name.trim().length > 0 && words(title).includes(name);
}

/** The verified-active procedures for the app whose window is titled `title`. */
export function selectAppProcedures(
  title: string,
  candidates: readonly LearnedCandidate[],
  protocols: Protocol[],
  loadRecord: (slug: string) => LearnedProtocolRecord,
): AppProcedure[] {
  const found: AppProcedure[] = [];
  for (const candidate of candidates) {
    if (found.length >= APP_PROCEDURES_MAX) break;
    let protocol: Protocol | null = null;
    try {
      protocol = verifiedActiveProtocol(candidate, protocols, loadRecord);
    } catch {
      continue; // a missing, malformed, or tampered learned record is never offered
    }
    if (!protocol?.app || !titleNamesApp(title, protocol.app)) continue;
    const body = (protocol.body ?? "").trim();
    found.push({
      app: protocol.app,
      name: candidate.suggestion?.name ?? protocol.name,
      description: protocol.description,
      body: body.length > APP_PROCEDURE_BODY_MAX_CHARS ? `${body.slice(0, APP_PROCEDURE_BODY_MAX_CHARS)}…` : body,
    });
  }
  return found;
}

/** selectAppProcedures over this machine's store; none when it cannot be read. */
export function appProceduresFor(title: string | null | undefined): AppProcedure[] {
  if (!title) return [];
  try {
    return selectAppProcedures(title, crossSessionLearner.getCandidates(), getAllProtocols(), loadLearnedProtocol);
  } catch {
    return [];
  }
}
