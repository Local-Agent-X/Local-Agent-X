/**
 * The Name a profile gives: the user's in USER.md, the agent's in IDENTITY.md.
 * One rule for every reader: auto-extract (which fills an empty Name line), the
 * resolver's same-subject rule (a fact about "Peter" and one about "the user"
 * are about the same person), the Memory tab's card, and the prompt's
 * <identity_names>. They read it off the profile's text (profile-text.ts).
 *
 * The name is the first real one on a Name line in the profile's top block:
 * from the start of the file, past its `# About Me` / `# Agent Identity` title,
 * to the next heading of any level. The shipped profiles keep their fields
 * there. A Name line under a later heading ("## Family", "## Retired names")
 * is someone else's or an old one, and is never the profile's name.
 */

/** A Name line, as the product writes it (`- Name: x`) or as people type it
 *  (`name: x`). An indented one is a detail of the bullet above it
 *  ("- Wife:" / "  - Name: Jenny"), so it is not the profile's. */
const NAME_LINE = /^-?[ \t]*Name[ \t]*:[ \t]*(.*?)\s*$/i;

/** A value that is no name: blank, the new install's "(not yet named)", or the
 *  words people write for "no name". */
const UNNAMED = /^$|^\(?\s*not yet named\b|^\(?\s*unknown\s*\)?$|^n\/a$|^none$|^-+$/i;

/** What a Name line says, placeholder included; null when the line is not one. */
export function nameLineValue(line: string): string | null {
  return NAME_LINE.exec(line)?.[1] ?? null;
}

export function isRealName(value: string): boolean {
  return !UNNAMED.test(value);
}

/** The top block's Name lines, by line index. A heading ends the block, except the
 *  title: the file's first heading, a `#` one, with no Name line above it. */
function topNameLines(content: string): Array<{ index: number; value: string }> {
  const found: Array<{ index: number; value: string }> = [];
  let titled = false;
  // A commented-out line says nothing; blanked in place so the indexes hold.
  const visible = content.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "));
  for (const [index, line] of visible.split("\n").entries()) {
    if (/^#{1,6}\s/.test(line)) {
      if (titled || found.length > 0 || !/^#\s/.test(line)) break;
      titled = true;
      continue;
    }
    const value = nameLineValue(line);
    if (value !== null) found.push({ index, value });
  }
  return found;
}

/** The name a profile gives, or "" when it gives none. */
export function establishedName(content: string): string {
  return topNameLines(content).find((l) => isRealName(l.value))?.value ?? "";
}

/** The line a writer sets the profile's name on: the top block's first Name line, or -1. */
export function nameLineIndex(content: string): number {
  return topNameLines(content)[0]?.index ?? -1;
}
