// Which files a tool call created, for the task-artifacts registry
// (data-lineage/task-artifacts.ts). Stat the targets BEFORE execute, so after a
// success only files the agent itself CREATED are enrolled: an overwrite of a
// pre-existing user file must never become a "task artifact". Best-effort like
// the freshness guard: any stat/resolve failure skips recording and never
// fails the tool call; a tool that creates nothing pays one Set lookup.

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { workspaceRoot } from "../config.js";
import { markArtifactWritten, recordAgentFolder, recordTaskArtifact } from "../data-lineage/task-artifacts.js";
import { isExternalIngestingTool } from "../data-lineage/external.js";
import { MAX_SCANNED_CHARS, recordCommandNumbers } from "../data-lineage/command-numbers.js";
import { shellCommandOf, waitsForShellCommand } from "../tool-registry.js";
import { statusOf } from "../tools/result-helpers.js";
import type { ToolResult } from "../types.js";
import { CREATE_CLASS, createTargetPath, writtenPaths, shellComputes, shellCreateTargets, shellMkdirTargets, shellNamedPaths, shellRunDir } from "./create-target-path.js";
import { deleteLine, priorRunsLeave } from "./delete-prefix.js";
import { cwdOf } from "./internal-args.js";

export interface OutputBefore { path: string; mtimeMs: number | null }

export interface PendingCreates {
  /** A create-class call's output path, absent before execute. */
  target: string | null;
  /** The tool saves what it fetched as it came (http_request's save_to): the
   *  file is a download, not the agent's writing (policy row `externalContent`). */
  fetched: boolean;
  /** Files the call writes or edits that existed before it: if one was a
   *  download, the agent's change makes it the agent's own. */
  changed: string[];
  /** A shell command's own write targets, absent before it ran. */
  shell: string[];
  /** When the command computes (shellComputes), every file it overwrites by
   *  name, with its time before (null: absent): what it printed there is read
   *  for numbers after it ends (command-numbers.ts). */
  outputs: OutputBefore[];
  /** The command computes its own output: what it prints is recorded. */
  computes: boolean;
  /** The folders its `mkdir`s and its other operands name, absent before it ran. */
  folders: string[];
  /** Where the command runs, listed before it ran, so a folder a program makes
   *  under a name the command never said (`apt-get source`, `git clone`) is
   *  still seen: new there afterwards, and born while the command ran. */
  runDir: { dir: string; before: Set<string>; startMs: number } | null;
  /** The shell command and where it ran, for whether a folder it made could
   *  hold anything but its own output. */
  line: { command: string; cwd: string } | null;
}

/** Above this many entries the run folder is not watched: a home or a drive
 *  root is not where a program drops its output. */
const RUN_DIR_ENTRY_CAP = 2_000;

function listRunDir(dir: string): PendingCreates["runDir"] {
  try {
    const names = readdirSync(dir);
    return names.length > RUN_DIR_ENTRY_CAP ? null : { dir, before: new Set(names), startMs: Date.now() };
  } catch {
    return null; // not a folder yet, or unreadable: nothing to compare against
  }
}

export function statCreateTargets(toolName: string, args: Record<string, unknown>, sessionId: string | undefined): PendingCreates {
  const pending: PendingCreates = { target: null, fetched: false, changed: [], shell: [], outputs: [], computes: false, folders: [], runDir: null, line: null };
  if (!sessionId) return pending;
  if (CREATE_CLASS.has(toolName)) {
    try {
      const target = createTargetPath(toolName, args);
      if (target && !existsSync(target)) pending.target = target;
      pending.fetched = isExternalIngestingTool(toolName);
    } catch { /* lineage is best-effort — never block the call */ }
  }
  if (!pending.fetched) {
    try { pending.changed = writtenPaths(toolName, args).filter((p) => existsSync(p)); } catch { /* lineage is best-effort */ }
  }
  const command = waitsForShellCommand(toolName) ? shellCommandOf(toolName, args) : undefined;
  if (command) {
    // Where shell-tool.ts runs the command.
    try {
      const targets = shellCreateTargets(command, cwdOf(args) || workspaceRoot());
      pending.shell = targets.filter((p) => !existsSync(p));
      pending.computes = shellComputes(command, cwdOf(args) || workspaceRoot());
      if (pending.computes) pending.outputs = targets.map((path) => ({ path, mtimeMs: modifiedAt(path) }));
    } catch { /* lineage is best-effort */ }
    const cwd = cwdOf(args) || workspaceRoot();
    pending.line = { command, cwd };
    try {
      pending.folders = [...new Set([...shellMkdirTargets(command, cwd), ...shellNamedPaths(command, cwd)])].filter((p) => !existsSync(p));
    } catch { /* lineage is best-effort */ }
    try { pending.runDir = listRunDir(shellRunDir(command, cwd)); } catch { /* lineage is best-effort */ }
  }
  return pending;
}

/** How far a file system's timestamp may trail Date.now(): Linux stamps files
 *  from a coarse clock a few milliseconds behind it, so a folder made just
 *  after the command started read as born before it. A folder moved in from
 *  elsewhere keeps a birth time far older than this. */
const BIRTH_CLOCK_SLACK_MS = 1_000;

/** How far a file system's timestamp may run AHEAD of Date.now(): on Windows
 *  a file made just before a Date.now() read stamps a birth time after it
 *  (measured 2026-11-29: 36-57% of files, by up to 2.05 ms), so a file the
 *  command made just before it ended read as born after the end, and its
 *  folder kept the card the end time exists to drop (flaky on Windows CI).
 *  Five times the lead measured, and far shorter than the gap before any
 *  later command could bring something in (a model turn at least): a file a
 *  later command brings in still falls after the end and keeps the card. */
const BIRTH_CLOCK_LEAD_MS = 10;

/** The folders that appeared where the command ran, born while it ran. */
function foldersBornInRunDir(watch: NonNullable<PendingCreates["runDir"]>): string[] {
  const born: string[] = [];
  for (const name of readdirSync(watch.dir)) {
    if (watch.before.has(name)) continue;
    const p = join(watch.dir, name);
    try {
      const s = lstatSync(p);
      if (s.isDirectory() && s.birthtimeMs >= watch.startMs - BIRTH_CLOCK_SLACK_MS) born.push(p);
    } catch { /* gone again: nothing made */ }
  }
  return born;
}

/**
 * When the command ended, if nothing it ran could have put existing data in
 * `folder`: no move or link lands there (delete-prefix.ts). What it did put
 * there is then its own output, whatever dates that carries: an archive's
 * files are extracted with the dates they were packed with, and read as older
 * than the folder they were just extracted into (2026-11-28: `mkdir x && unzip
 * a.zip -d x`, then `rm -r x` forty seconds later, waited on a card).
 */
function ownOutputUntil(line: PendingCreates["line"], folder: string, endedMs: number): number | undefined {
  if (!line) return undefined;
  const read = deleteLine(line.command);
  return read !== null && priorRunsLeave(read, Number.MAX_SAFE_INTEGER, folder, line.cwd) ? endedMs : undefined;
}

/** SUCCESS-only means envelope status "ok" — not merely !isError: a `running`
 *  (async-started) result has produced no finished deliverable yet, and a
 *  failed call enrolls nothing even if it left partial bytes behind (like the
 *  external-ingestion mark). */
export function enrollCreatedFiles(sessionId: string | undefined, pending: PendingCreates, result: ToolResult): void {
  if (!sessionId || statusOf(result) !== "ok") return;
  if (pending.target) {
    try { recordTaskArtifact(sessionId, pending.target, pending.fetched ? "fetched" : "written"); } catch { /* lineage is best-effort */ }
  }
  for (const p of pending.changed) {
    try { markArtifactWritten(sessionId, p); } catch { /* lineage is best-effort */ }
  }
  // Absent before the command and a regular file after it: the command made it.
  for (const p of pending.shell) {
    try { if (lstatSync(p).isFile()) recordTaskArtifact(sessionId, p); } catch { /* not created: nothing to enroll */ }
  }
  // In the file system's clock, which can run ahead of Date.now().
  const endedMs = Date.now() + BIRTH_CLOCK_LEAD_MS;
  for (const p of pending.folders) {
    try { if (lstatSync(p).isDirectory()) recordAgentFolder(sessionId, p, ownOutputUntil(pending.line, p, endedMs)); } catch { /* not created: nothing to enroll */ }
  }
  if (pending.runDir) {
    try {
      for (const p of foldersBornInRunDir(pending.runDir)) recordAgentFolder(sessionId, p, ownOutputUntil(pending.line, p, endedMs));
    } catch { /* lineage is best-effort */ }
  }
  if (pending.computes) recordPrintedNumbers(sessionId, pending.outputs, result);
}

function modifiedAt(path: string): number | null {
  try {
    const s = lstatSync(path);
    return s.isFile() ? s.mtimeMs : null;
  } catch {
    return null;
  }
}

/** The head of a file the command wrote, up to what is scanned for numbers.
 *  Every target is an overwrite (`>`, `tee`), so all of it is the command's. */
function readHead(path: string): string {
  const buf = Buffer.alloc(MAX_SCANNED_CHARS);
  const fd = openSync(path, "r");
  try {
    return buf.subarray(0, readSync(fd, buf, 0, MAX_SCANNED_CHARS, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The numbers a finished shell command printed, on its output and in the
 *  files it wrote by name: what the run computed (command-numbers.ts). */
function recordPrintedNumbers(sessionId: string, outputs: OutputBefore[], result: ToolResult): void {
  if (typeof result.content === "string") recordCommandNumbers(sessionId, result.content);
  for (const out of outputs) {
    try {
      const now = modifiedAt(out.path);
      if (now !== null && now !== out.mtimeMs) recordCommandNumbers(sessionId, readHead(out.path));
    } catch { /* unreadable: nothing recorded */ }
  }
}
