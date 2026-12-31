/**
 * A profile file's text as everything reads it: the prompt, the Memory tab's
 * card, and whoever asks what name it gives. Comments are out and stacked
 * duplicates are collapsed, so no two readers of one file see different fields.
 */
import { join } from "node:path";
import { stripHtmlComments } from "../sanitize.js";
import { establishedName, isRealName, nameLineValue } from "./profile-name.js";
import { safeReadTextFile } from "./utils.js";

/** The text of a profile, from what is on disk. */
export function profileText(raw: string): string {
  const text = stripHtmlComments(raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")).trim();
  return dedupeProfileLines(text).join("\n").trim();
}

/** The user's name from USER.md in `memoryDir`, or "" when it gives none or cannot be read. */
export function userNameIn(memoryDir: string): string {
  return establishedName(profileText(safeReadTextFile(join(memoryDir, "USER.md")) ?? ""));
}

/** The text of a "- rule" line of a profile; undefined for any other line, a "- Field: value" one included. */
export function ruleBulletOf(line: string): string | undefined {
  const text = /^\s*-\s+(.+?)\s*$/.exec(line)?.[1];
  return text === undefined || /^[^:]{1,40}:/.test(text) ? undefined : text;
}

interface Block {
  rawHeadingLine: string;
  scalarOrder: string[];
  scalars: Map<string, string>;
  subOrder: string[];
  subs: Map<string, { rawHeadingLine: string; body: string[] }>;
  /** This stretch of the block has given its real name (profile-name.ts: the first one wins). */
  nameSettled: boolean;
}

/** Latest non-empty wins. An empty value only sticks if no prior value. */
function keepScalar(block: Block, field: string, value: string): void {
  if (!block.scalarOrder.includes(field)) block.scalarOrder.push(field);
  const prior = block.scalars.get(field);
  if (value || prior === undefined || !prior.trim()) block.scalars.set(field, value);
}

/** The first real name of a stretch wins; a repeated block's real name replaces it
 *  (a correction appended whole), and a placeholder never does. */
function keepName(block: Block, value: string): void {
  if (block.nameSettled) return;
  if (isRealName(value)) block.nameSettled = true;
  else if (isRealName(block.scalars.get("Name") ?? "")) return;
  keepScalar(block, "Name", value);
}

/** Structural dedupe only (headings/scalars/subsections) — no contradiction
 *  sweep. Shared core for the sync and LLM-confirmed entries. */
export function dedupeProfileLines(content: string): string[] {
  const lines = content.split("\n");

  // No fast-path. Even files with a single top-level heading can have
  // duplicate subsections + scalar bullets piled up from append-style
  // writes — we run the full normalize on every save so the file
  // self-heals instead of accumulating contradictions.
  const TOP_HEADING = /^#\s+(.+?)\s*$/;
  const SUB_HEADING = /^(##)\s+(.+?)\s*$/;
  // With no "##" open, a deeper heading starts a section of its own. Read as
  // plain text it was dropped, and the fields under it joined the block's own.
  const FIRST_SUB_HEADING = /^(#{2,6})\s+(.+?)\s*$/;
  const SCALAR = /^-\s+([^:\n]+?):\s*(.*)$/;

  // Normalize the two specific garbage patterns we've seen in real
  // corruption: stacked "## ## Heading" and same-name "## Foo## Foo".
  // Apply repeatedly until stable so triple-stacked cases also resolve.
  const normalizeHeadingLine = (line: string): string => {
    let prev = "";
    let cur = line;
    while (cur !== prev) {
      prev = cur;
      cur = cur
        .replace(/^##(?:\s+##)+\s+(.+)$/, "## $1")
        .replace(/^##\s+([^#]+?)##\s+\1\s*$/, "## $1")
        .replace(/^##\s+([^#]+?)##\s+.+$/, "## $1");
    }
    return cur;
  };

  const groups = new Map<string, Block>();
  const groupOrder: string[] = [];
  const preamble: string[] = [];

  let currentBlock: Block | null = null;
  let currentSub: { rawHeadingLine: string; body: string[] } | null = null;

  const flushSub = () => {
    if (!currentBlock || !currentSub) return;
    const key = currentSub.rawHeadingLine.trim();
    if (!currentBlock.subOrder.includes(key)) currentBlock.subOrder.push(key);
    // Latest-wins: a later occurrence of the same subheading overwrites.
    currentBlock.subs.set(key, currentSub);
    currentSub = null;
  };

  for (const line of lines) {
    const top = line.match(TOP_HEADING);
    if (top) {
      flushSub();
      const key = top[1].trim().toLowerCase();
      let block = groups.get(key);
      if (!block) {
        block = {
          rawHeadingLine: line,
          scalarOrder: [],
          scalars: new Map(),
          subOrder: [],
          subs: new Map(),
          nameSettled: false,
        };
        groups.set(key, block);
        groupOrder.push(key);
      }
      currentBlock = block;
      currentBlock.nameSettled = false;
      continue;
    }
    if (!currentBlock) {
      preamble.push(line);
      continue;
    }
    const normalizedHeading = normalizeHeadingLine(line);
    const sub: RegExpMatchArray | null = normalizedHeading.match(currentSub ? SUB_HEADING : FIRST_SUB_HEADING);
    if (sub) {
      flushSub();
      currentSub = { rawHeadingLine: `${sub[1]} ${sub[2].trim()}`, body: [] };
      continue;
    }
    if (currentSub) {
      currentSub.body.push(line);
      continue;
    }
    const name = nameLineValue(line);
    const scalar = line.match(SCALAR);
    if (name !== null) keepName(currentBlock, name);
    else if (scalar) keepScalar(currentBlock, scalar[1].trim(), scalar[2].trim());
    // Blank / comment / freeform line in the scalar zone — drop on dedupe.
    // (HTML comments are stripped by the reader anyway; blank lines are
    // re-inserted on emit.)
  }
  flushSub();

  const out: string[] = [];
  for (const line of preamble) out.push(line);
  for (const key of groupOrder) {
    const b = groups.get(key)!;
    if (out.length && out[out.length - 1].trim() !== "") out.push("");
    out.push(b.rawHeadingLine);
    if (b.scalarOrder.length) {
      out.push("");
      for (const field of b.scalarOrder) {
        const v = b.scalars.get(field) ?? "";
        // Don't pad an empty value with a trailing space — keeps clean
        // input round-tripping cleanly through dedupe.
        out.push(v ? `- ${field}: ${v}` : `- ${field}:`);
      }
    }
    for (const subKey of b.subOrder) {
      const sub = b.subs.get(subKey);
      if (!sub) continue;
      // Avoid stacking two blank lines between consecutive empty-bodied
      // subheadings — input "## A\n\n## B\n" round-trips cleanly.
      if (out.length && out[out.length - 1].trim() !== "") out.push("");
      out.push(sub.rawHeadingLine);
      for (const bl of sub.body) out.push(bl);
    }
  }
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  return out;
}
