/**
 * Who started each build, when someone other than the owner did: kept in the
 * data dir (`<lax data dir>/build-starters.json`), never in the build's own
 * state file (`.lax-build-run.json` in the project folder), which the agent's
 * file tools can write. A turn that rewrote that file before a resume would
 * otherwise make someone else's build the owner's. No agent file tool writes
 * this one (security/layer/lax-data-catalog.ts, "blocked").
 *
 * A stamp is kept under the build's project folder and its id, and a resume
 * finds it by either (resume.ts startFromSavedState), so a state file
 * rewritten to another id still resumes as the starter's build. A build the
 * owner starts afresh in a folder takes the folder back. Entries are never
 * dropped when a build ends: a paused or halted build is resumed later.
 *
 * The approved caller a stamp names (OpStartedByOther.peerId) is how its
 * revoke finds the build to stop (mcp-serve/handed-on-work.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../../lax-data-dir.js";
import { opStarterStamp } from "../../ops/op-starter.js";
import type { OpStartedByOther } from "../../ops/types.js";
import { samePath } from "../../update-rollback-state.js";
import { atomicWriteFileSync, ensureDirFor } from "../../util/json-store.js";

export interface BuildStarter {
  projectDir: string;
  opId: string;
  startedBy: OpStartedByOther;
  at: string;
}

function startersPath(): string {
  return join(getLaxDir(), "build-starters.json");
}

function readStarters(): BuildStarter[] {
  const path = startersPath();
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as { entries?: unknown };
    if (!Array.isArray(raw.entries)) return [];
    return raw.entries.flatMap((e: Partial<BuildStarter>) => {
      const startedBy = opStarterStamp(e?.startedBy);
      return startedBy && typeof e.projectDir === "string" && typeof e.opId === "string"
        ? [{ projectDir: e.projectDir, opId: e.opId, startedBy, at: typeof e.at === "string" ? e.at : "" }]
        : [];
    });
  } catch {
    return [];
  }
}

/**
 * Keep who started the build in `projectDir` with id `opId`: someone else's
 * stamp is kept; none (the owner's build) takes the folder and the id back.
 * False when a stamp could not be written: the build must not start, or it
 * would run as the owner's.
 */
export function keepBuildStarter(projectDir: string, opId: string, startedBy: OpStartedByOther | undefined): boolean {
  const entries = readStarters();
  const kept = entries.filter((e) => !samePath(e.projectDir, projectDir) && e.opId !== opId);
  if (!startedBy && kept.length === entries.length) return true;
  if (startedBy) kept.push({ projectDir, opId, startedBy, at: new Date().toISOString() });
  try {
    ensureDirFor(startersPath());
    atomicWriteFileSync(startersPath(), JSON.stringify({ entries: kept }, null, 2), { mode: 0o600 });
    return true;
  } catch (error) {
    process.stderr.write(`[build-starters] write failed: ${(error as Error).message}\n`);
    return !startedBy;
  }
}

/** Who started the build in `projectDir`, or the one with id `opId`, when
 *  someone other than the owner did. */
export function buildStarterOf(projectDir: string, opId: string): OpStartedByOther | undefined {
  return readStarters().find((e) => samePath(e.projectDir, projectDir) || e.opId === opId)?.startedBy;
}

/** Every build someone other than the owner started. */
export function buildStarters(): BuildStarter[] {
  return readStarters();
}
