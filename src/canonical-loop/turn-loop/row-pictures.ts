/**
 * How many pictures a row puts in the model's request, and what they cost
 * there. Everything in the turn loop that sizes a view asks here: counted as
 * nothing, a desktop task's view read tens of thousands of tokens short, and
 * counted by its bytes, one screenshot read as large as a book.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { toolResultImages } from "./content-extract.js";

/** About what one picture costs. A desktop screenshot is drawn 1,280 pixels
 *  wide or less, 1,200 to 1,600 tokens on the hosted providers. A browser's is
 *  sent at 0.6 of its size (1280x800 as 768x480), about 350 to 500, so this
 *  counts it high; a local model's own figure runs from a few hundred up. */
export const TOKENS_PER_PICTURE = 1_500;

const NONE_LEFT_OUT: ReadonlySet<string> = new Set();

/** The pictures a row sends: a tool's are in its result, a person's beside
 *  their message. `leftOut` names the rows whose picture is not sent. */
export function picturesOnRow(row: Pick<CanonicalMessage, "role" | "content"> & { messageId?: string }, leftOut: ReadonlySet<string> = NONE_LEFT_OUT): number {
  if (row.role === "tool_result") return row.messageId !== undefined && leftOut.has(row.messageId) ? 0 : toolResultImages(row.content).length;
  const attached = row.role === "user" ? (row.content as { images?: unknown } | null | undefined)?.images : undefined;
  return Array.isArray(attached) ? attached.length : 0;
}

/** What the pictures on these rows cost to send. */
export function pictureTokens(rows: readonly CanonicalMessage[], leftOut?: ReadonlySet<string>): number {
  return rows.reduce((sum, m) => sum + picturesOnRow(m, leftOut), 0) * TOKENS_PER_PICTURE;
}
