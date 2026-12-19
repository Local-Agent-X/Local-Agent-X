/**
 * The names Handler mode's listener is told to expect, likeliest first: what
 * the open windows are called (front first), then the apps on the machine.
 * The speech-to-text takes as many as it can hold (the GPU sidecar's Whisper
 * fits them into its prompt, python/voice/_server/vocabulary.py; a cloud
 * engine sends them as its hint).
 *
 * Before it, the owner's Handler chats came back with "quad code" for Claude
 * Code and "YouTube shirt" for a YouTube short (2026-12-18); on synthetic
 * speech, Whisper heard "Switch to Clawed Code" two times in three without
 * the names and never with them (2026-12-19).
 *
 * The names stay on this machine: they go to the local sidecar, or to the
 * cloud engine the owner chose for speech, which already hears every word.
 */
import { openWindows, type DesktopWindow } from "../tools/desktop-windows.js";
import { installedApps } from "../tools/installed-apps.js";

/** More than any engine takes; the list is ranked, so what is cut is least likely. */
export const DRIVE_VOCABULARY_MAX = 300;
/** A part of a title longer than this is a sentence (a page's headline), not a name. */
const TITLE_PART_MAX_WORDS = 5;

/** "(3) Shorts - YouTube - Google Chrome" → ["Shorts", "YouTube", "Google Chrome"]. */
export function titleNames(title: string): string[] {
  return title.replace(/^\(\d+\)\s*/, "").split(/\s+[-–—|·]\s+/)
    .map((p) => p.replace(/[●•*]+\s*$/, "").trim())
    .filter((p) => p.length > 1 && p.split(/\s+/).length <= TITLE_PART_MAX_WORDS && /[a-z]/i.test(p));
}

export interface DriveVocabularyDeps {
  windows(): Promise<readonly DesktopWindow[] | null>;
  apps(): Promise<readonly string[]>;
}

const live: DriveVocabularyDeps = { windows: () => openWindows(), apps: () => installedApps() };

/** The names, without repeats, likeliest first. A source that fails adds none. */
export async function driveVocabulary(deps: DriveVocabularyDeps = live): Promise<string[]> {
  const [windows, apps] = await Promise.all([
    deps.windows().catch(() => null),
    deps.apps().catch(() => [] as readonly string[]),
  ]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of [...(windows ?? []).flatMap((w) => titleNames(w.title)), ...apps]) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= DRIVE_VOCABULARY_MAX) break;
  }
  return out;
}
