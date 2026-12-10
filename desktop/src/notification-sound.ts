// The sound a toast makes (Settings → Appearance → Notification sound): the
// OS's own chime, none, the user's own sounds, or the sounds of the theme that
// is on. The user's own are up to 10 files, copied into the data dir so moving
// or deleting the originals changes nothing; the theme's are files in the
// theme's folder on the server (src/skins/skin-files.ts). Either way one is
// played at random, never the same one twice in a row. The OS plays its own
// chime itself; for any other choice the toast is shown silent and the main
// window plays the sound (preload.ts), since the main process has no audio of
// its own. The window says how many sounds the theme that is on has
// (public/js/skin.js), and plays one of them itself when asked.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { basename, extname, join, resolve } from "path";
import { LAX_DIR } from "./config";
import { getSetting, setSetting } from "./settings";
import { getMainWindow } from "./window";

export type NotificationSoundChoice = "system" | "none" | "custom" | "theme";

export interface NotificationSoundState {
  choice: NotificationSoundChoice;
  /** The user's own sounds on disk, by name. */
  fileNames: string[];
  max: number;
  /** The theme that is on, and how many sounds it has (0: none, or no theme). */
  themeName: string;
  themeSounds: number;
  /** Why some picked files were not added, when any were not. */
  error?: string;
}

export const SOUND_DIR = join(LAX_DIR, "notification-sounds");
export const MAX_SOUND_BYTES = 5 * 1024 * 1024;
export const MAX_SOUNDS = 10;
export const PLAY_SOUND_CHANNEL = "play-notification-sound";
export const PLAY_THEME_SOUND_CHANNEL = "play-theme-sound";

const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
};

/** The extensions the file picker offers, without the dot. */
export const SOUND_EXTENSIONS = Object.keys(MIME_BY_EXT).map((e) => e.slice(1));

export function soundMime(file: string): string | null {
  return MIME_BY_EXT[extname(file).toLowerCase()] ?? null;
}

/** Why this file cannot be a notification sound, or null when it can. */
export function soundFileProblem(name: string, bytes: number): string | null {
  if (!soundMime(name)) return "That is not a sound file LAX can play. Pick an MP3, WAV, OGG, M4A, AAC, FLAC or WebM file.";
  if (bytes === 0) return "That file is empty.";
  if (bytes > MAX_SOUND_BYTES) return "That file is over 5 MB. A notification sound should be a few seconds long.";
  return null;
}

/** The stored copies of the user's sounds that are on disk, in the order added. */
function customSoundPaths(): string[] {
  const names = getSetting("notificationSoundFiles") ?? [];
  return names.map((n) => join(SOUND_DIR, basename(n))).filter((p) => existsSync(p));
}

/** The theme that is on, as the window last said (themeChanged). Not kept
 *  across a restart: until the window says, a theme choice plays the OS chime. */
let theme = { name: "", sounds: 0 };

export function notificationSoundState(): NotificationSoundState {
  const paths = customSoundPaths();
  const choice = getSetting("notificationSound");
  // A choice that has nothing to play plays the OS chime (takeOverToastSound),
  // so the setting says so instead of naming sounds that will not play.
  const playable = (choice === "custom" && paths.length > 0) || (choice === "theme" && theme.sounds > 0) || choice === "system" || choice === "none";
  return {
    choice: playable ? choice : "system",
    fileNames: paths.map((p) => basename(p)),
    max: MAX_SOUNDS,
    themeName: theme.name,
    themeSounds: theme.sounds,
  };
}

/** Sets the choice; "custom" only takes once a sound was added. "theme" is
 *  kept even while the theme that is on has none: the next one may. */
export function setNotificationSoundChoice(choice: unknown): NotificationSoundState {
  const valid = choice === "system" || choice === "none" || choice === "custom" || choice === "theme";
  if (valid && (choice !== "custom" || customSoundPaths().length > 0)) setSetting("notificationSound", choice);
  return notificationSoundState();
}

/**
 * Copies the picked files in beside the sounds already there and makes them
 * the sound. A file with the name of one already there replaces it. Past
 * MAX_SOUNDS, or when a file cannot be a sound, the rest are still added and
 * `error` says what was left out.
 */
export function addSoundFiles(sources: string[]): NotificationSoundState {
  const names = customSoundPaths().map((p) => basename(p));
  const problems: string[] = [];
  let full = 0;
  for (const source of sources) {
    const name = basename(source);
    const problem = soundFileProblem(name, statSync(source).size);
    if (problem) { problems.push(`${name}: ${problem}`); continue; }
    if (!names.includes(name) && names.length >= MAX_SOUNDS) { full++; continue; }
    mkdirSync(SOUND_DIR, { recursive: true });
    const target = join(SOUND_DIR, name);
    if (resolve(source) !== resolve(target)) copyFileSync(source, target);
    if (!names.includes(name)) names.push(name);
  }
  if (full) problems.push(`${full} more did not fit: you can have up to ${MAX_SOUNDS} sounds.`);
  if (names.length) {
    setSetting("notificationSoundFiles", names);
    setSetting("notificationSound", "custom");
  }
  forgetUnlisted(names);
  const state = notificationSoundState();
  return problems.length ? { ...state, error: problems.join(" ") } : state;
}

/** Takes one of the user's sounds out. With none left, the OS chime plays again. */
export function removeSoundFile(name: unknown): NotificationSoundState {
  const names = customSoundPaths().map((p) => basename(p)).filter((n) => n !== name);
  setSetting("notificationSoundFiles", names);
  if (!names.length && getSetting("notificationSound") === "custom") setSetting("notificationSound", "system");
  forgetUnlisted(names);
  return notificationSoundState();
}

/** A file in the sound folder that is not one of the user's sounds goes. */
function forgetUnlisted(names: string[]): void {
  if (!existsSync(SOUND_DIR)) return;
  for (const file of readdirSync(SOUND_DIR)) if (!names.includes(file)) rmSync(join(SOUND_DIR, file), { force: true });
}

/** The window's word on the theme that is on: its name and how many sounds it has. */
export function themeChanged(input: unknown): NotificationSoundState {
  const r = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const sounds = Number(r.sounds);
  theme = {
    name: typeof r.name === "string" ? r.name.slice(0, 80) : "",
    sounds: Number.isInteger(sounds) && sounds > 0 ? Math.min(sounds, MAX_SOUNDS) : 0,
  };
  return notificationSoundState();
}

let lastPlayed = -1;

/** Which of `count` sounds to play: any at random, but not the one played
 *  last time when there is another. */
export function pickSoundIndex(count: number, random: () => number = Math.random): number {
  if (count <= 1) return 0;
  let i = Math.floor(random() * (count - 1));
  if (i >= lastPlayed && lastPlayed >= 0 && lastPlayed < count) i++;
  lastPlayed = i;
  return i;
}

function playableWindow() {
  const win = getMainWindow();
  return win && !win.isDestroyed() ? win : null;
}

/** Plays one of the user's sounds in the main window. False when there is none or no window to play it in. */
export function playCustomSound(): boolean {
  const paths = customSoundPaths();
  const win = playableWindow();
  if (!paths.length || !win) return false;
  const path = paths[pickSoundIndex(paths.length)];
  win.webContents.send(PLAY_SOUND_CHANNEL, { data: readFileSync(path), mime: soundMime(path) });
  return true;
}

/** Asks the window to play one of the theme's sounds, by its index in the theme. */
function playThemeSound(): boolean {
  const win = playableWindow();
  if (!theme.sounds || !win) return false;
  win.webContents.send(PLAY_THEME_SOUND_CHANNEL, { index: pickSoundIndex(theme.sounds) });
  return true;
}

/**
 * Called as a toast shows. Plays the chosen sound when the choice is one of
 * ours, and says whether the OS chime must stay quiet. When nothing can play,
 * the toast keeps the OS chime rather than arriving without a sound.
 */
export function takeOverToastSound(): boolean {
  const choice = getSetting("notificationSound");
  if (choice === "none") return true;
  if (choice === "custom") return playCustomSound();
  if (choice === "theme") return playThemeSound();
  return false;
}
