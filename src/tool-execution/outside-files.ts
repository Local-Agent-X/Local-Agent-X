// Files an outside tool saved as they came (http_request's save_to), and which
// of them a later result shows the text of. The harness knows the path it
// saved to, so a file is known by its path and never by what is in it.
//
// Every session's, not the saving one's: another chat's read brings in the
// same bytes. In memory, like the ingestion mark itself, so a file saved
// before a restart, or by a run in the worker process, is not known. A copy or
// a moved file is not known either, and one rewritten since still counts.

import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { declaredPaths, outputOf, pathSpecsForCall, policyRowOf } from "../tool-registry.js";
import { importSectionPath } from "../tools/read-imports.js";
import type { ToolResult } from "../types.js";
import { resolveAgentPath } from "../workspace/paths.js";

/** Files remembered one by one. Past it the oldest is remembered by its folder
 *  instead, so it still counts, and so does anything else directly in that
 *  folder. Folders have the same ceiling, and past that one the oldest is
 *  forgotten. */
const MAX_REMEMBERED = 2_000;

/** Real path → the address it came from, oldest first. */
const savedFiles = new Map<string, string>();
const savedFolders = new Map<string, string>();

/** The file's one spelling on disk (links and letter case resolved). */
function onDisk(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Put it last; the oldest entry when that made one too many. */
function remember(saved: Map<string, string>, path: string, address: string): [string, string] | undefined {
  saved.delete(path);
  saved.set(path, address);
  if (saved.size <= MAX_REMEMBERED) return undefined;
  const oldest = saved.entries().next().value!;
  saved.delete(oldest[0]);
  return oldest;
}

/** An outside tool saved what `address` sent to `path`. */
export function recordOutsideFile(path: string, address: string): void {
  const oldest = remember(savedFiles, onDisk(path), address);
  if (oldest) remember(savedFolders, dirname(oldest[0]), oldest[1]);
}

function addressOf(path: string): string | undefined {
  const real = onDisk(path);
  return savedFiles.get(real) ?? savedFolders.get(dirname(real));
}

/**
 * The files a call was handed whose text its result shows. What the row says:
 * file content is its output, it hands the file to the model or to speech to
 * text, or the path is there for the row's own `read` action. A tool that
 * sends the file, or gives it to another agent, shows this session nothing.
 * `ocr` is named because its row states none of these. A search names where it
 * looks, not what it showed: filesPrinted has those.
 */
function filesOpened(toolName: string, args: Record<string, unknown>, sessionId: string | undefined): string[] {
  const shows = outputOf(toolName) === "file-content" || toolName === "ocr"
    || policyRowOf(toolName)?.destination?.some(({ to }) => to === "model" || to === "speech-to-text");
  return pathSpecsForCall(toolName, args)
    .filter((spec) => spec.action === "read" && !spec.searchRoot && (shows || spec.forActions?.includes("read")))
    .flatMap((spec) => declaredPaths(args, spec) ?? [])
    .map((path) => {
      try { return resolveAgentPath(path, sessionId); } catch { return path; }
    });
}

/** The files the tool says it printed lines of (types.ts PrintedFileText) and
 *  whose lines are still in the result: a search's limit can cut a file's off. */
function filesPrinted(result: ToolResult): string[] {
  const prints = result._prints;
  if (!prints) return [];
  if ("lines" in prints) return [prints.lines];
  const lines = result.content.split("\n");
  if ("numbered" in prints) return lines.map(importSectionPath).filter((path) => path !== null);
  const at = (path: string) => (prints.root ? resolve(prints.root, path) : path);
  if (!prints.located.some((path) => addressOf(at(path)) !== undefined)) return [];
  const longestFirst = [...prints.located].sort((a, b) => b.length - a.length);
  const owners = new Set(lines.map((line) => longestFirst.find((path) => printsLineOf(line, path))));
  return [...owners].filter((path) => path !== undefined).map(at);
}

/** Is this `<path>:<n>:<text>`, or `<path>-<n>-<text>` for a line of context?
 *  Asked of the longest path first: `notes-1-draft.txt:5:x` is a line of
 *  `notes-1-draft.txt`, though it reads as a context line of `notes` too. */
function printsLineOf(line: string, path: string): boolean {
  return line.startsWith(path) && /^([:-])\d+\1/.test(line.slice(path.length));
}

/** Where the saved files this result shows text of came from, each address
 *  once. `result` is as the tool built it: masked, a path or a line is no
 *  longer the file's. */
export function outsideAddressesShown(toolName: string, args: Record<string, unknown>, sessionId: string | undefined, result: ToolResult): string[] {
  if (result.isError || savedFiles.size === 0) return [];
  const addresses = [...filesOpened(toolName, args, sessionId), ...filesPrinted(result)].map(addressOf);
  return [...new Set(addresses.filter((address) => address !== undefined))];
}
