// The desktop's projects, by name only (GET /api/project-names over the tunnel), so a
// client can group the conversations filed under one (SessionSummary.projectId). A
// project's folder, agents, secrets and tools stay on the desktop: none of them belongs
// in this list.

import { asRecord, asString } from "./guards.js";

/** One project. `codeFolder` is true for a folder code sessions work in and false for an
 *  ordinary project, so each side of a client's list shows its own. */
export type ProjectName = { id: string; name: string; codeFolder: boolean };

/** Narrow the list body to id, name and codeFolder, whatever else a row carries; a row
 *  without an id or a name is dropped. */
export function parseProjectNames(raw: unknown): ProjectName[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectName[] = [];
  for (const row of raw) {
    const r = asRecord(row);
    const id = r ? asString(r.id) : null;
    const name = r ? asString(r.name) : null;
    if (r === null || id === null || id === "" || name === null || name.trim() === "") continue;
    out.push({ id, name, codeFolder: r.codeFolder === true });
  }
  return out;
}
