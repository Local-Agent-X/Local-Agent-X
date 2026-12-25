/**
 * The line an entity page carries about itself: when it was last rebuilt. It
 * changes on every rebuild and says nothing about the entity, so the page
 * writer (index-forget.ts) and the reader that must not take it for content
 * (chunk-clock.ts) share it here.
 */

export function pageRebuiltLine(day: string): string {
  return `*Page rebuilt: ${day} (memory maintenance — NOT when these things happened; each fact carries its own date below)*`;
}

/** Also the wording pages had before 2026-09, which an old index can hold. */
export function isPageMaintenanceLine(line: string): boolean {
  return /^\*(?:Page rebuilt|Last reflected): \d{4}-\d{2}-\d{2}\b.*\*$/.test(line);
}
