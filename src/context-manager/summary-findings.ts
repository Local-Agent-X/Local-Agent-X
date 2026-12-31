/**
 * The FINDINGS a summary lists (compaction.ts COMPACTION_SYSTEM_PROMPT), read
 * out of its text. The summary is the only copy: whoever shows findings
 * elsewhere reads them from the one in view each time and keeps none.
 */

/** A section's first line, however the model dressed it: `FINDINGS:`,
 *  `**FINDINGS:**`, `## FINDINGS`. */
const SECTION = /^[\s#*]*([A-Z]{2,}(?:_[A-Z]+)*)(?:[\s*]*:[\s*]*(.*)|[\s*]*)$/;
const BULLET = /^(\s*)(?:[-*•]|\d+[.)])\s+/;

/** The findings in `summary`, one a line, in the order it lists them. */
export function findingsIn(summary: string): string[] {
  const found: string[] = [];
  let inside = false;
  let indent = 0;
  for (const line of summary.split("\n")) {
    const section = SECTION.exec(line);
    if (section) {
      inside = section[1] === "FINDINGS";
      if (inside && section[2]?.trim()) found.push(section[2].trim());
      continue;
    }
    // The bracketed lines a summary is framed by (summary-row.ts).
    if (line.startsWith("[")) inside = false;
    if (!inside || !line.trim()) continue;
    const bullet = BULLET.exec(line);
    const starts = bullet !== null && (found.length === 0 || bullet[1].length <= indent);
    const words = line.replace(BULLET, "").trim();
    if (starts) indent = bullet[1].length;
    // A wrapped line, or a point under the last one, belongs to it.
    if (starts || found.length === 0) found.push(words);
    else found[found.length - 1] += ` ${words}`;
  }
  return found;
}
