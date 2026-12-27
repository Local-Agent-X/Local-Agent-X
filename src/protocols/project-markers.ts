/**
 * EXP-17: project-aware skill triggering.
 *
 * A message-only selector cannot see that the workspace IS a Supabase
 * project; the user in one says "add a customers table", not "supabase". A
 * skill may declare `project-markers` (files such as `supabase/config.toml`),
 * and a marker found on disk admits the skill the way a verbatim trigger
 * would. The lookup is bounded by the message's own words, never a walk — a
 * workspace can hold 100k files.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Protocol } from "./types.js";

const MAX_TOKENS = 200;
const MAX_DIRS = 12;
const MAX_NAME = 80;

/** Whether a word of the message may be looked up as a directory's name. */
const mayName = (token: string): boolean =>
  token !== "" && token.length <= MAX_NAME && !token.includes("..") && !/^[.-]/.test(token);

const isDirectory = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

/** The word without whatever is on its ends that is no letter, mark or digit of
 *  any script, nor one of _ . -
 *  Read in from each end a character at a time: a regex anchored at the end
 *  starts again at every character of a long run inside the word. */
function trimToName(word: string): string {
  const kept = /[\p{L}\p{M}\p{N}_.-]/u;
  let start = 0;
  while (start < word.length) {
    const char = String.fromCodePoint(word.codePointAt(start)!);
    if (kept.test(char)) break;
    start += char.length;
  }
  let end = word.length;
  while (end > start) {
    const pair = end - start > 1 ? word.codePointAt(end - 2)! : 0;
    const char = pair > 0xffff ? String.fromCodePoint(pair) : word[end - 1];
    if (kept.test(char)) break;
    end -= char.length;
  }
  return word.slice(start, end);
}

/** The directories a marker may sit in: the workspace root and any directory
 *  directly under it that the message names ("in the acme-api project").
 *
 *  Each word is looked up first with everything but ASCII trimmed off its ends,
 *  which finds acme-api in `acme-api에서`. What that finds comes first. Then each
 *  word is looked up with the letters of every script kept, as one name and
 *  never a path, in the composed and decomposed spellings of its accents (a
 *  folder made on a Mac may be stored decomposed). That is one lookup for an
 *  ASCII word and at most six for any other. */
export function projectDirsNamedIn(message: string, root: string): string[] {
  const dirs = [root];
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of message.split(/\s+/).slice(0, MAX_TOKENS)) {
    const token = raw.replace(/^[^\w.-]+|[^\w.-]+$/g, "");
    words.push(token, trimToName(raw));
    if (!mayName(token) || seen.has(token)) continue;
    seen.add(token);
    const dir = join(root, token);
    if (isDirectory(dir)) dirs.push(dir);
    if (dirs.length >= MAX_DIRS) break;
  }
  for (const word of words) {
    if (dirs.length >= MAX_DIRS) break;
    if (word.length > MAX_NAME) continue; // Before normalize, which is work on a long word too.
    for (const name of [word, word.normalize("NFC"), word.normalize("NFD")]) {
      if (!mayName(name) || /[\\/:]/.test(name)) continue;
      const dir = join(root, name);
      if (dirs.includes(dir)) break; // Found already; where spellings are one name, the next would find it again.
      if (seen.has(name)) continue;
      seen.add(name);
      if (!isDirectory(dir)) continue;
      dirs.push(dir);
      break;
    }
  }
  return dirs;
}

/** True for a protocol whose declared marker exists in one of `dirs`. */
export function projectMarkerHitIn(dirs: string[]): (protocol: Protocol) => boolean {
  return (protocol) => (protocol.projectMarkers ?? []).some((marker) => dirs.some((dir) => existsSync(join(dir, marker))));
}
