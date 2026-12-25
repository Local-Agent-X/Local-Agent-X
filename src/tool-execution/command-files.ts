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
import { credentialFilesNamed, filesReadByCommand, isPlacedPath, isSensitivePath, type CommandRead } from "../data-lineage/index.js";
import { createLogger } from "../logger.js";
import { realpathDeep } from "../security/layer/index.js";
import { isDotenvFile, isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { envCredentials, envSecretEvidence, envSecretSource, hasSecretEffect, keepOnlyFromSource, parseEnvFile, sessionOutputSource, type Setting } from "../security/secrets/index.js";
import { fileText } from "./dotenv-view.js";
import { EnvMask, isRemembered, type FileCredential } from "./env-mask.js";
import { carriesAny } from "./pipeline-carry.js";
import { settingsInText } from "./settings-text.js";

const logger = createLogger("tool-execution");

/** The path in `HEAD:.env` (a git revision's file) or `box:.env`; any other as it is. */
const pathInside = (path: string): string => path.replace(/^[^\\/:]{2,}:/, "");

const statOf = (path: string) => { try { return statSync(path); } catch { return null; } };

/** Changes whenever the file does; one that is not there has its own. */
const stampOf = (path: string): string => { const s = statOf(path); return s ? `${s.ino}:${s.size}:${s.mtimeMs}` : "none"; };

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

/** Lines of a command's own output that assign as a dotenv file does: where the
 *  file is out of reach (`git show`, `$DIR/.env`), what it printed says it. */
function settingsPrinted(output: string): Setting[] {
  return output.split("\n").flatMap((line) => {
    const m = /^[+-]?\s{0,8}(?:export\s+)?([A-Za-z_][\w.-]{0,127})=(\S.*)$/.exec(line.trimEnd());
    return m ? [{ name: m[1], value: m[2].replace(/^(["'`])(.*)\1$/, "$2") }] : [];
  });
}

/** The source a file's values are remembered under: the file itself, however
 *  its path is spelled (another case on Windows, a link to it). */
export function sourceOfFile(path: string): string {
  let real = path;
  try { real = realpathDeep(path); } catch { /* a link to itself: as written */ }
  return envSecretSource(process.platform === "win32" ? real.toLowerCase() : real);
}

const from = (source: string, settings: readonly Setting[]): FileCredential[] =>
  envCredentials(settings).map((credential) => ({ credential, from: source }));

/** The settings of the file at `path` now; null for one that is not there. */
const settingsOf = (path: string, dotenv: boolean): Setting[] | null => {
  const text = fileText(path);
  return text === null ? null : dotenv ? parseEnvFile(text).assignments : settingsInText(text);
};

/** Its credentials. Reading it is when what it held before is let go: a value
 *  rotated out of the file is no longer remembered from it. */
function credentialsOf(path: string, dotenv = true): FileCredential[] {
  const settings = settingsOf(path, dotenv);
  const source = sourceOfFile(path);
  if (settings === null) {
    // Too large to parse says nothing about what it holds; gone does.
    if (!statOf(path)) keepOnlyFromSource(source, new Set());
    return [];
  }
  const found = from(source, settings);
  keepOnlyFromSource(source, new Set(found.flatMap((f) => f.credential.secrets.filter(isRemembered).map((s) => s.text))));
  return found;
}

/** A file tool opened the dotenv file at `path`: what it dropped is let go. */
export const letGoOfDropped = (path: string): void => { credentialsOf(path); };

/** Of a file's credentials, those that are nobody's stand-in: what a template
 *  beside it may not show. `cp .env.example .env` gives both the same
 *  `POSTGRES_PASSWORD=postgres`, and the template goes on publishing it. */
const forCertain = (credentials: readonly FileCredential[]): FileCredential[] =>
  credentials.map((c) => ({ ...c, credential: { ...c.credential, secrets: c.credential.secrets.filter((s) => hasSecretEffect(envSecretEvidence(s), "hide:beside-template")) } })).filter((c) => c.credential.secrets.length > 0);

/** Key material has no setting to show; anything else may be mostly settings. */
const KEY_MATERIAL = /\.(?:pem|key|p12|pfx|jks|keystore|keychain-db|enc|dpapi|db)$|^id_/i;
const isSettings = (r: CommandRead): boolean => r.bare && !KEY_MATERIAL.test(basename(r.path));

export interface CommandFiles {
  /** Files whose text a command withholds. */
  keyFiles: CommandRead[];
  /** Files judged value by value, and what they held before the command ran. */
  valued: Array<{ path: string; as: "dotenv" | "settings" | "beside a template"; credentials: FileCredential[]; stamp: string }>;
  /** Each `name=value` of the files read, already judged. */
  judged: ReadonlySet<string>;
  /** Values judged no credential here, whatever they look like: the templates'
   *  own, and the ordinary settings of the files read. */
  ordinary: ReadonlySet<string>;
  /** Some file could not be placed, so its values are read off the output. */
  outOfReach: boolean;
  printed: boolean;
  /** The chat it runs in: what was read off an output alone is remembered for
   *  that chat (known-secrets.ts sessionOutputSource). */
  sessionId: string;
}

/** What the command reads, or null for nothing. Should judging it fail, every
 *  credential file it names is withheld: never shown unjudged. */
export function commandFilesBefore(command: string, cwd: string, sessionId: string): CommandFiles | null {
  let reads: CommandRead[] = [];
  try {
    reads = filesReadByCommand(command, cwd);
    return reads.length === 0 ? null : judged(reads, cwd, sessionId);
  } catch (e) {
    logger.error(`credential files of a command could not be judged, so they are withheld: ${(e as Error).name}`);
    const named = reads.length > 0 ? reads.filter((r) => r.kind === "sensitive") : credentialFilesNamed(command, cwd);
    return { keyFiles: named, valued: [], judged: new Set(), ordinary: new Set(), outOfReach: false, printed: false, sessionId };
  }
}

function judged(reads: readonly CommandRead[], cwd: string, sessionId: string): CommandFiles {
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
  const ordinary = new Set<string>();
  const assigned = new Set<string>();
  const add = (path: string, as: "dotenv" | "settings" | "beside a template") => {
    if (valued.some((v) => v.path === path)) return;
    const stamp = stampOf(path);
    const credentials = credentialsOf(path, as !== "settings");
    valued.push({ path, as, stamp, credentials: as === "beside a template" ? forCertain(credentials) : credentials });
    if (as !== "beside a template") for (const s of settingsOf(path, as !== "settings") ?? []) { ordinary.add(s.value); assigned.add(`${s.name}=${s.value}`); }
  };
  for (const { r, is } of kinds) if (is === "dotenv" || is === "settings") add(onDisk(r), is);
  for (const { r, is } of kinds) {
    if (is !== "template") continue;
    for (const path of dotenvBeside(onDisk(r))) add(path, "beside a template");
    for (const a of settingsOf(onDisk(r), true) ?? []) ordinary.add(a.value);
  }
  // A credential of a file read is that, whatever a template says.
  for (const v of valued) for (const { credential } of v.credentials) for (const s of [credential.value, ...credential.secrets.map((x) => x.text)]) ordinary.delete(s);
  // Re-wrapped or encoded, a value cannot be found in the output to be hidden:
  // withheld when one of the file's can get that far.
  const reshapesOne = (r: CommandRead): boolean => {
    if (r.reshapedAfter === undefined) return false;
    const held = valued.find((v) => v.path === onDisk(r))?.credentials.flatMap((c) => c.credential.secrets.filter((s) => hasSecretEffect(envSecretEvidence(s), "withhold:reshaped")).map((s) => s.text)) ?? [];
    return held.length > 0 && r.reshapedAfter.some((stages) => carriesAny(fileText(onDisk(r)) ?? "", held, stages));
  };
  return {
    keyFiles: kinds.filter(({ r, is }) => is === "key" || (is !== "template" && reshapesOne(r))).map((k) => k.r),
    valued, ordinary, judged: assigned,
    outOfReach: kinds.some(({ r, is }) => is === "dotenv" && !isPlacedPath(r.path)),
    printed: kinds.some(({ r, is }) => (is === "dotenv" || is === "settings") && r.prints),
    sessionId,
  };
}

/** The mask over what the command printed, by its files before it ran and now. */
export function maskOf(files: CommandFiles, output: string): EnvMask {
  // The files as they are now, for one the command made or changed (`vercel env pull && cat`).
  const now = files.valued.filter((v) => stampOf(v.path) !== v.stamp).flatMap(({ path, as }) => { const all = credentialsOf(path, as !== "settings"); return as === "beside a template" ? forCertain(all) : all; });
  const held = [...files.valued.flatMap((v) => v.credentials), ...now];
  // What no file read here holds: one inside a git revision, out of reach, or
  // gone. No file's next reading can withdraw it, so it is the chat's, and a
  // value a file does hold is that file's and not the output's.
  const texts = new Set(held.flatMap((c) => c.credential.secrets.map((s) => s.text)));
  const printed = files.outOfReach || files.printed
    ? from(sessionOutputSource(files.sessionId), settingsPrinted(output).filter((s) => !files.judged.has(`${s.name}=${s.value}`))).filter((c) => !c.credential.secrets.every((s) => texts.has(s.text)))
    : [];
  return new EnvMask([...held, ...printed], files.printed || files.outOfReach);
}

/** The mask over a template's text: every credential a dotenv file beside it
 *  holds for certain. */
export function templateMask(path: string): EnvMask {
  return new EnvMask(dotenvBeside(path).flatMap((file) => forCertain(credentialsOf(file))), false);
}
