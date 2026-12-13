/**
 * A built-in template's tools follow its code default, and the user's own
 * changes to them stay.
 *
 * `seedDefaults` never touches a template already on disk, so a tool a
 * built-in's default gained never reached an existing install: each one was
 * pushed by a one-off migration (Office tools for the worker, `glob` for the
 * app builder). Instead, each built-in records the default tools it has seen
 * (`defaultToolsSeen`). A default tool not yet seen is added; a seen tool the
 * default dropped is removed. A tool the user removed was seen, so it stays
 * removed; one the user added was never in the default, so it stays.
 */

export interface TemplateToolState {
  allowedTools: string[];
  defaultToolsSeen?: string[];
}

export interface TemplateToolChange {
  added: string[];
  removed: string[];
}

/** Brings `template`'s tools up to `defaults`, in place. Null when nothing
 *  changed, the record of what it has seen included. */
export function refreshTemplateTools(template: TemplateToolState, defaults: readonly string[]): TemplateToolChange | null {
  const fresh = new Set(defaults);
  // Recorded before this field existed: nothing tells a removal by the user
  // from a tool the default gained later, so every default tool it lacks is
  // added, as the one-off migrations did, and from then on removals hold.
  const seen = new Set(template.defaultToolsSeen ?? []);
  const has = new Set(template.allowedTools);
  const added = defaults.filter((tool) => !seen.has(tool) && !has.has(tool));
  const removed = template.allowedTools.filter((tool) => seen.has(tool) && !fresh.has(tool));
  const seenChanged = seen.size !== fresh.size || [...fresh].some((tool) => !seen.has(tool));
  if (!added.length && !removed.length && !seenChanged) return null;
  const gone = new Set(removed);
  template.allowedTools = [...template.allowedTools.filter((tool) => !gone.has(tool)), ...added];
  template.defaultToolsSeen = [...defaults];
  return { added, removed };
}
