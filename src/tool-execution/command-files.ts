// The credential files a shell command names, as they stood BEFORE it ran.
//
// A command can empty, move or replace the file it printed (`cat .env; rm .env`,
// `mv .env x.txt && cat x.txt`): read afterwards, there is nothing left to look
// for in its output, and the values went to the model (review of 2026-12-25).
// So the pre-execute floor reads them once, and delivery judges by that. A file
// that is there afterwards and was not, or changed, is read then as well.
//
// By what a file is:
//  - a dotenv file: its credentials are masked where they stand;
//  - a dotenv template (`.env.example`) is an ordinary file, but for a value it
//    shares with a dotenv file beside it, which is no stand-in;
//  - a settings file with credentials in it, named with no folder (`.npmrc`,
//    `credentials.json`): the same, so `cat .npmrc` shows its registry line;
//  - any other credential file withholds what a command prints of it.

import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { filesReadByCommand, isPlacedPath, isSensitivePath, type CommandRead } from "../data-lineage/index.js";
import { realpathDeep } from "../security/layer/index.js";
import { isDotenvFile, isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { envCredentials, parseEnvFile, type Setting } from "../security/secrets/index.js";
import { fileText } from "./dotenv-view.js";
import { EnvMask, type FileCredential } from "./env-mask.js";

/** The path in `HEAD:.env` (a git revision's file) or `box:.env`; any other as it is. */
const pathInside = (path: string): string => path.replace(/^[^\\/:]{2,}:/, "");

const statOf = (path: string) => { try { return statSync(path); } catch { return null; } };

/** The dotenv files in the folder of `path`. */
function dotenvBeside(path: string): string[] {
  const dir = dirname(path);
  try {
    return readdirSync(dir).filter(isDotenvFile).slice(0, 32).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Is this template really a dotenv file: a link of either kind to one? By which
 *  file it is, not what it is called. */
export function isDotenvByAnotherName(path: string): boolean {
  if (!isEnvTemplate(path)) return false;
  try {
    if (lstatSync(path).isSymbolicLink() || realpathDeep(path) !== resolve(path)) return !isEnvTemplate(realpathDeep(path)) && isSensitivePath(realpathDeep(path));
  } catch { return false; }
  const own = statOf(path);
  return !!own && own.nlink > 1 && dotenvBeside(path).some((other) => { const s = statOf(other); return s?.ino === own.ino && s.dev === own.dev; });
}

/** Settings as dotenv, JSON, INI, netrc and npmrc files write them. */
const PAIR = /(?<![\w.-])([A-Za-z_][\w.-]{0,127})["']?[ \t]{0,16}(?:[=:]|[ \t])[ \t]{0,16}(?:"((?:[^"\\\n]|\\.){0,16384})"|'([^'\n]{0,16384})'|([^\s"',;}]{1,16384}))/g;

function settingsIn(text: string): Setting[] {
  return [...text.matchAll(PAIR)].map((m) => {
    if (m[2] === undefined) return { name: m[1], value: m[3] ?? m[4] };
    try { return { name: m[1], value: JSON.parse(`"${m[2]}"`) as string }; } catch { return { name: m[1], value: m[2] }; }
  });
}

/** Lines of a command's own output that assign as a dotenv file does: where the
 *  file is out of reach (`git show`, `$DIR/.env`), what it printed says it. */
function settingsPrinted(output: string): Setting[] {
  return output.split("\n").flatMap((line) => {
    const m = /^[+-]?\s{0,8}(?:export\s+)?([A-Za-z_][\w.-]{0,127})=(\S.*)$/.exec(line.trimEnd());
    return m ? [{ name: m[1], value: m[2].replace(/^(["'`])(.*)\1$/, "$2") }] : [];
  });
}

const from = (path: string, settings: readonly Setting[]): FileCredential[] =>
  envCredentials(settings).map((credential) => ({ credential, from: path }));

const dotenvCredentials = (path: string): FileCredential[] => from(path, parseEnvFile(fileText(path) ?? "").assignments);

/** Key material has no setting to show; anything else may be mostly settings. */
const KEY_MATERIAL = /\.(?:pem|key|p12|pfx|jks|keystore|keychain-db|enc|dpapi|db)$|^id_/i;
const isSettings = (r: CommandRead): boolean => r.bare && !KEY_MATERIAL.test(basename(r.path));

export interface CommandFiles {
  /** Files whose text a command withholds. */
  keyFiles: CommandRead[];
  /** Files judged value by value, and what they held before the command ran. */
  valued: Array<{ path: string; settings: boolean; credentials: FileCredential[] }>;
  /** Values the templates publish, as they stood before the command. */
  published: ReadonlySet<string>;
  /** Some file could not be placed, so its values are read off the output. */
  outOfReach: boolean;
  printed: boolean;
}

export function commandFilesBefore(command: string, cwd: string): CommandFiles | null {
  const reads = filesReadByCommand(command, cwd);
  if (reads.length === 0) return null;
  // `git show HEAD:.env`: the committed file is nearly always the one on disk.
  const onDisk = (r: CommandRead) => (isPlacedPath(r.path) ? r.path : resolve(cwd, pathInside(r.path)));
  const kind = (r: CommandRead): "key" | "dotenv" | "template" | "settings" => {
    if (r.unread) return "key";
    if (r.kind === "template") return isDotenvByAnotherName(onDisk(r)) ? "dotenv" : "template";
    // One too large to parse has no values to look for: withheld, as a key is.
    if (isDotenvFile(pathInside(r.path))) return statOf(onDisk(r)) && fileText(onDisk(r)) === null ? "key" : "dotenv";
    return isPlacedPath(r.path) && isSettings(r) && fileText(r.path) !== null ? "settings" : "key";
  };
  const kinds = reads.map((r) => ({ r, is: kind(r) }));
  const valued: CommandFiles["valued"] = [];
  const add = (path: string, settings: boolean) => {
    if (valued.some((v) => v.path === path)) return;
    valued.push({ path, settings, credentials: settings ? from(path, settingsIn(fileText(path) ?? "")) : dotenvCredentials(path) });
  };
  const published = new Set<string>();
  for (const { r, is } of kinds) {
    if (is === "dotenv" || is === "settings") add(onDisk(r), is === "settings");
    if (is !== "template") continue;
    for (const path of dotenvBeside(onDisk(r))) add(path, false);
    for (const a of parseEnvFile(fileText(onDisk(r)) ?? "").assignments) published.add(a.value);
  }
  // A value a dotenv file holds is that file's, whatever a template says.
  for (const v of valued) for (const { credential } of v.credentials) for (const s of [credential.value, ...credential.secrets.map((x) => x.text)]) published.delete(s);
  return {
    keyFiles: kinds.filter((k) => k.is === "key").map((k) => k.r),
    valued, published,
    outOfReach: kinds.some(({ r, is }) => is === "dotenv" && !isPlacedPath(r.path)),
    printed: kinds.some(({ r, is }) => (is === "dotenv" || is === "settings") && r.prints),
  };
}

/** The mask over what the command printed, by its files before it ran and now. */
export function maskOf(files: CommandFiles, output: string): EnvMask {
  const now = files.valued.flatMap(({ path, settings }) => (settings ? from(path, settingsIn(fileText(path) ?? "")) : dotenvCredentials(path)));
  const printed = files.outOfReach || files.printed ? from(files.valued[0]?.path ?? "a credential file", settingsPrinted(output)) : [];
  return new EnvMask([...files.valued.flatMap((v) => v.credentials), ...now, ...printed], files.printed || files.outOfReach);
}

/** The mask over a template's text: every value a dotenv file beside it holds. */
export function templateMask(path: string): EnvMask {
  return new EnvMask(dotenvBeside(path).flatMap(dotenvCredentials), true);
}
