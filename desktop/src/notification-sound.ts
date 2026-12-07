// The sound a toast makes (Settings → Appearance → Notification sound): the
// OS's own chime, none, or a sound file the user picked. A picked file is
// copied into the data dir, so moving or deleting the original changes
// nothing. The OS plays its own chime itself; for any other choice the toast
// is shown silent, and for the user's file the main window plays it
// (preload.ts), since the main process has no audio of its own.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { basename, extname, join, resolve } from "path";
import { LAX_DIR } from "./config";
import { getSetting, setSetting } from "./settings";
import { getMainWindow } from "./window";

export type NotificationSoundChoice = "system" | "none" | "custom";

export interface NotificationSoundState {
  choice: NotificationSoundChoice;
  /** The picked file's name, "" when none is on disk. */
  fileName: string;
}

export const SOUND_DIR = join(LAX_DIR, "notification-sounds");
export const MAX_SOUND_BYTES = 5 * 1024 * 1024;
export const PLAY_SOUND_CHANNEL = "play-notification-sound";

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

/** Why this file cannot be the notification sound, or null when it can. */
export function soundFileProblem(name: string, bytes: number): string | null {
  if (!soundMime(name)) return "That is not a sound file LAX can play. Pick an MP3, WAV, OGG, M4A, AAC, FLAC or WebM file.";
  if (bytes === 0) return "That file is empty.";
  if (bytes > MAX_SOUND_BYTES) return "That file is over 5 MB. A notification sound should be a few seconds long.";
  return null;
}

/** The stored copy of the user's sound, or null when there is none on disk. */
function customSoundPath(): string | null {
  const name = getSetting("notificationSoundFile");
  if (!name) return null;
  const path = join(SOUND_DIR, basename(name));
  return existsSync(path) ? path : null;
}

export function notificationSoundState(): NotificationSoundState {
  const path = customSoundPath();
  const choice = getSetting("notificationSound");
  // A custom choice whose file is gone plays the OS chime (takeOverToastSound),
  // so the setting says so instead of naming a sound that will not play.
  return { choice: choice === "custom" && !path ? "system" : choice, fileName: path ? basename(path) : "" };
}

/** Sets the choice; "custom" only takes when a file was picked before. */
export function setNotificationSoundChoice(choice: unknown): NotificationSoundState {
  const valid = choice === "system" || choice === "none" || choice === "custom";
  if (valid && (choice !== "custom" || customSoundPath())) setSetting("notificationSound", choice);
  return notificationSoundState();
}

/** Copies the picked file in, in place of the last one, and makes it the sound. Throws the reason it cannot be. */
export function adoptSoundFile(source: string): NotificationSoundState {
  const name = basename(source);
  const problem = soundFileProblem(name, statSync(source).size);
  if (problem) throw new Error(problem);
  mkdirSync(SOUND_DIR, { recursive: true });
  const target = join(SOUND_DIR, name);
  if (resolve(source) !== resolve(target)) copyFileSync(source, target);
  for (const old of readdirSync(SOUND_DIR)) if (old !== name) rmSync(join(SOUND_DIR, old), { force: true });
  setSetting("notificationSoundFile", name);
  setSetting("notificationSound", "custom");
  return notificationSoundState();
}

/** Plays the user's file in the main window. False when there is no file or no window to play it in. */
export function playCustomSound(): boolean {
  const path = customSoundPath();
  const win = getMainWindow();
  if (!path || !win || win.isDestroyed()) return false;
  win.webContents.send(PLAY_SOUND_CHANNEL, { data: readFileSync(path), mime: soundMime(path) });
  return true;
}

/**
 * Called as a toast shows. Plays the user's sound when that is the choice, and
 * says whether the OS chime must stay quiet. When the file cannot play, the
 * toast keeps the OS chime rather than arriving without a sound.
 */
export function takeOverToastSound(): boolean {
  const choice = getSetting("notificationSound");
  if (choice === "none") return true;
  if (choice === "custom") return playCustomSound();
  return false;
}
