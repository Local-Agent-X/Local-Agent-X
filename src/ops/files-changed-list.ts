/**
 * The files an op changed, as its result names them to the chat. Three
 * places listed the first 5 and an ellipsis, so the chat that checks a
 * worker's change was shown a fraction of it (worker parity audit, gap 31).
 * Each now names up to 40, and how many more there are.
 */
const LISTED = 40;

export function filesChangedList(files: readonly string[]): string {
  const more = files.length > LISTED ? ` (+${files.length - LISTED} more)` : "";
  return `${files.slice(0, LISTED).join(", ")}${more}`;
}
