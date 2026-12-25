// A mask must not be saved over the value it stands for. The model is shown
// `apiKey: "gsk_****"` where a file holds the key; a whole-file `write` of what
// it was shown would replace the user's key with that text, and the key would
// be gone (2026-12-25). Judged against the file on disk: a mask is refused only
// where this app would show it in place of something the file holds now. A page
// that prints `****`, or a doc that says `<set>`, is nobody's key.

import { readFileSync, statSync } from "node:fs";
import { containsNulByte } from "../binary-sniff.js";
import { maskSecretValues } from "../data-lineage/index.js";
import { isDotenvFile } from "../security/layer/sensitive-paths.js";
import { redact } from "../security/secrets/index.js";
import { callPaths } from "../tool-registry.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { dotenvLinesShown } from "./dotenv-view.js";

/** Every mask the app writes: maskForDisplay's `gsk_****`, the result masker's
 *  `[redacted-secret:…]`, the scanner's and the registry's `[REDACTED…]`, with
 *  the four characters maskValue keeps, and the dotenv view's `<set>`. */
const MASK = /(?<!\*)[^\s*"'`=:,;(){}[\]<>]{0,4}\*{4}(?!\*)|[^\s"'`=:,;(){}[\]<>.]{0,4}(?:\.\.\.)?\[REDACTED(?:_SECRET|:[^\]\n]{1,60})?\]|\[redacted-secret:[^\]\n]{1,60}\]|<set>/g;
/** One that keeps part of the value names it; these stand for any. */
const NAMELESS = new Set(["****", "[REDACTED]", "[REDACTED_SECRET]", "<set>"]);
const MAX_FILE = 4 * 1024 * 1024;

/** The masks in `text`, a nameless one with what stands before it on its line. */
function masksIn(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of text.matchAll(MASK)) {
    if (!NAMELESS.has(m[0])) { found.set(m[0], m[0]); continue; }
    const before = text.slice(Math.max(0, m.index - 200), m.index);
    found.set(before.slice(before.lastIndexOf("\n") + 1).trimStart() + m[0], m[0]);
  }
  return found;
}

/** The file as this app's masks show it, in each of the ways it does. */
function shownAs(text: string, path: string): string[] {
  return [
    maskSecretValues(text, { knownOnly: true }).text, maskSecretValues(text).text, redact(text),
    ...(isDotenvFile(path) ? [dotenvLinesShown(text, path).text] : []),
  ];
}

/** The file whose hidden value one of `texts` would be saved over, and the mask. */
export function maskOverValue(toolName: string, args: Record<string, unknown>, sessionId: string | undefined, texts: readonly string[]): { path: string; mask: string } | null {
  const written = new Map(texts.flatMap((text) => [...masksIn(text)]));
  if (written.size === 0) return null;
  for (const raw of callPaths(toolName, args).writes) {
    let path: string;
    let onDisk: string;
    try {
      path = resolveAgentPath(raw, sessionId);
      const st = statSync(path);
      if (!st.isFile() || st.size > MAX_FILE) continue;
      const bytes = readFileSync(path);
      if (containsNulByte(bytes)) continue;
      onDisk = bytes.toString("utf-8");
    } catch {
      continue; // nothing there now: nothing to lose
    }
    const own = masksIn(onDisk);
    for (const shown of shownAs(onDisk, path)) {
      for (const [where, mask] of masksIn(shown)) if (!own.has(where) && written.has(where)) return { path, mask };
    }
  }
  return null;
}
