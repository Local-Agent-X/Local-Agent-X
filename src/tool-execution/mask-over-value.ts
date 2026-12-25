// The mask a file tool showed must not be saved over the value it stands for.
// `read` shows `groq = "gsk_****"` where the file holds the key; a whole-file
// `write` of what it showed would leave that text and no key (2026-12-25).
//
// Refused only when all of it is so: the file holds the value now, the file
// tools hide it behind exactly this mask, the new text has the mask where the
// value stood, and the value would be nowhere in the file afterwards. Anything
// else is somebody's own text: redacting a log to `password=****`, a test that
// expects `gsk_****`, a doc that says `<set>`. An edit that quotes the line it
// changes has seen the value, so it is never one of these; an `old_string`
// holding the mask matches nothing, and is told why.

import { readFileSync, statSync } from "node:fs";
import { containsNulByte } from "../binary-sniff.js";
import { maskSecretValues } from "../data-lineage/index.js";
import { isDotenvFile, isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { ENV_VALUE_MASK, parseEnvFile } from "../security/secrets/index.js";
import { callPaths } from "../tool-registry.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { isDotenvByAnotherName, templateMask } from "./command-files.js";

const MAX_FILE = 4 * 1024 * 1024;

export interface MaskOverValue { path: string; mask: string; quoted: boolean }

/** A value the file tools hide, its mask, and (`<set>` stands for any) its name. */
interface HiddenValue { value: string; shown: string; name?: string }

function hiddenIn(text: string, path: string): HiddenValue[] {
  if ((isDotenvFile(path) || isDotenvByAnotherName(path))) {
    return parseEnvFile(text).assignments.filter((a) => a.value !== "").map(({ name, value }) => ({ value, shown: ENV_VALUE_MASK, name }));
  }
  const hidden: HiddenValue[] = maskSecretValues(text, { knownOnly: true, vendorShapes: isEnvTemplate(path) }).hidden;
  if (!isEnvTemplate(path)) return hidden;
  // The mask `read` puts over a template (command-files.ts templateMask).
  const mask = templateMask(path);
  return [...hidden, ...parseEnvFile(text).assignments.filter((a) => mask.mask(a.value) === ENV_VALUE_MASK).map(({ name, value }) => ({ value, shown: ENV_VALUE_MASK, name }))];
}

/** Does `text` have the mask where the value stood: its own token, which nothing
 *  else in the file spells, or after the value's name however that is written? */
function standsIn(text: string, hidden: HiddenValue, onDisk: string): boolean {
  if (hidden.name === undefined) return text.includes(hidden.shown) && !onDisk.includes(hidden.shown);
  return parseEnvFile(text).assignments.some((a) => a.name === hidden.name && a.value === hidden.shown);
}

/** What the file holds after the call, for a tool that says it in its arguments;
 *  null for one whose result cannot be read off them. */
function textAfter(args: Record<string, unknown>, onDisk: string): string | null {
  if (typeof args.content === "string") return args.content;
  // Without an end line edit_lines inserts, and an insert loses nothing.
  if (typeof args.start_line !== "number" || typeof args.end_line !== "number" || typeof args.new_string !== "string") return null;
  const lines = onDisk.split("\n");
  lines.splice(args.start_line - 1, args.end_line - args.start_line + 1, args.new_string);
  return lines.join("\n");
}

/** Every text an edit looks for in the file. */
function quotedIn(args: Record<string, unknown>): string[] {
  const edits = Array.isArray(args.edits) ? args.edits as Array<{ old_string?: unknown } | null> : [];
  return [args.old_string, ...edits.map((e) => e?.old_string)].filter((t): t is string => typeof t === "string");
}

function fileNow(raw: string, sessionId: string | undefined): { path: string; text: string } | null {
  try {
    const path = resolveAgentPath(raw, sessionId);
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const bytes = readFileSync(path);
    return containsNulByte(bytes) ? null : { path, text: bytes.toString("utf-8") };
  } catch {
    return null; // nothing there now: nothing to lose
  }
}

/** The file whose hidden value this call would save its mask over, or quotes
 *  the mask of; null for any other call. */
export function maskOverValue(toolName: string, args: Record<string, unknown>, sessionId: string | undefined): MaskOverValue | null {
  for (const raw of callPaths(toolName, args).writes) {
    const file = fileNow(raw, sessionId);
    if (!file) continue;
    const after = textAfter(args, file.text);
    const quoted = quotedIn(args).filter((q) => !file.text.includes(q));
    if (after === null && quoted.length === 0) continue;
    for (const hidden of hiddenIn(file.text, file.path)) {
      if (after !== null && !after.includes(hidden.value) && standsIn(after, hidden, file.text)) return { path: file.path, mask: hidden.shown, quoted: false };
      if (quoted.some((q) => standsIn(q, hidden, file.text))) return { path: file.path, mask: hidden.shown, quoted: true };
    }
  }
  return null;
}
