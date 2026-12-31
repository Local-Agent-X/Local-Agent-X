/**
 * Orphaned-modules check: a "done" that leaves behind a module the request's
 * own edits stopped using.
 *
 * Removing a feature leaves its helpers behind. The type-check stays green (an
 * unimported module compiles), a grep for the feature's name finds nothing (the
 * helper never mentions it), and a diff-based audit cannot see a file nobody
 * edited. On flag-removal-v2 (scoreboard 2026-12-11, qwen4) the agent deleted
 * src/search/beta-search.ts, left src/search/rerank.ts that only it imported,
 * ran grep and tsc, both clean, and closed as done.
 *
 * Two halves:
 *  - the middleware, before each turn's calls run, records the modules that
 *    every source file those calls will write or delete imports, read while
 *    the files still hold their pre-edit content and resolved by the compiler
 *    (language-intel). These are the candidates;
 *  - the completion gate (decide-outcome-gates.ts), at a done-claim, asks
 *    orphaned-modules-search.ts which candidates that still exist nothing in
 *    the repository uses any more, and reopens the turn once, naming them.
 *
 * Which file an import loads is the compiler's answer, never a pattern match:
 * an earlier version matched imports as text and each review found another way
 * of writing one it missed (`./search/index.js`, aliases, config globs), each
 * a correct "done" sent back. The search's header says what it counts as a
 * use and why it can only err toward silence.
 *
 * What it reads is the file system, never the model's wording, so it holds for
 * every provider. Once per op: whatever the agent does with the list stands.
 * Fail-open: any fault logs and lets the done-claim through.
 */
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { changedPathsHere } from "../../security/layer/other-computer.js";
import { resolveAgentPath } from "../../workspace/paths.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { getLanguageIntel } from "../../language-intel/index.js";
import { createLogger } from "../../logger.js";
import { isSourceModule, MAX_SCAN_FILES, unusedModules, type SearchTarget } from "./orphaned-modules-search.js";

const logger = createLogger("canonical-loop.orphaned-modules");

const PROJECT_MARKERS = ["package.json", "tsconfig.json", "jsconfig.json"];
const STATE_KEY = "orphaned-modules";

interface OrphanState {
  /** Module (absolute path) -> the project root it was found in. */
  imported: Map<string, string>;
  fired: boolean;
  /** Bumped by every turn that made tool calls (the tree may have changed). */
  generation: number;
  /** The generation the last search ran against; -1 before the first. */
  checkedGeneration: number;
}

const createState = (): OrphanState => ({ imported: new Map(), fired: false, generation: 0, checkedGeneration: -1 });

/** The nearest folder at or above `file` that holds a project manifest. */
export function projectRootOf(file: string): string | null {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (PROJECT_MARKERS.some((m) => existsSync(join(dir, m)))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** The enclosing git work tree, else the project root: where a use could live. */
function scanRootOf(projectRoot: string): string {
  for (let dir = projectRoot; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return projectRoot;
  }
}

async function readSource(file: string): Promise<string | null> {
  try {
    return (await stat(file)).isFile() ? await readFile(file, "utf-8") : null;
  } catch {
    return null;
  }
}

/** Record the project modules `files` import right now (before the turn's calls change them). */
export async function recordImportsOf(opId: string, files: string[]): Promise<void> {
  const state = getMiddlewareState<OrphanState>(opId, STATE_KEY, createState);
  state.generation++;
  const sources = files.filter(isSourceModule);
  if (sources.length === 0) return;
  const resolver = await getLanguageIntel().importResolver();
  for (const file of sources) {
    const text = await readSource(file);
    const root = text === null ? null : projectRootOf(file);
    if (text === null || root === null) continue;
    for (const { resolved } of resolver.importsOf(file, text)) {
      if (resolved !== null && resolved !== file && isSourceModule(resolved)) state.imported.set(resolved, root);
    }
  }
}

/** Recorded modules that still exist and that nothing in their repository uses or names. */
export async function orphanedModules(opId: string): Promise<string[]> {
  const state = getMiddlewareState<OrphanState>(opId, STATE_KEY, createState);
  const byScanRoot = new Map<string, SearchTarget[]>();
  for (const [abs, projectRoot] of state.imported) {
    if (!existsSync(abs)) continue;
    const scanRoot = scanRootOf(projectRoot);
    byScanRoot.set(scanRoot, [...(byScanRoot.get(scanRoot) ?? []), { abs, projectRoot }]);
  }
  if (byScanRoot.size === 0) return [];
  // A fresh resolver: files were deleted since the candidates were recorded.
  const resolver = await getLanguageIntel().importResolver();
  const orphans: string[] = [];
  for (const [scanRoot, targets] of byScanRoot) {
    const unused = await unusedModules(targets, scanRoot, resolver);
    if (unused === null) {
      logger.warn(`op=${opId} ${scanRoot} has more than ${MAX_SCAN_FILES} text files: orphaned-module check skipped for ${targets.length} module(s) there`);
      continue;
    }
    for (const abs of unused) {
      const root = targets.find((t) => t.abs === abs)!.projectRoot;
      orphans.push(relative(root, abs).split(sep).join("/"));
    }
  }
  return orphans.sort();
}

/**
 * The check knows one thing: nothing loads these modules any more. It cannot
 * know whether all of a module belonged to what the request removed, so the
 * message never turns "unused" into "delete". On the coding set (qwen4,
 * 2026-12-12) a "delete it" reading removed a general telemetry helper, a
 * settings file holding `host` and a generic feature-flag helper, none of them
 * asked for. Deleting what the request did not name is the user's call.
 */
export function orphanedModulesNudge(orphans: string[]): string {
  return (
    "Before you call this done: files you changed or deleted in this request used to import these modules, and " +
    "now no import in the project loads them and no config entry or other file names them:\n\n" +
    `${orphans.map((o) => `  - ${o}`).join("\n")}\n\n` +
    "A type-check and a grep for the feature's name both pass with dead modules left behind. Unused is not the same " +
    "as part of what you removed, so read each one and pick what fits:\n" +
    "- Everything in it existed only for what the request removed: delete it and run the project's check again.\n" +
    "- It holds anything else (a general helper, a setting, an export the request did not mention): keep it, and say " +
    "in your answer that nothing uses it any more, so the user can decide.\n" +
    "- Something loads it that this check cannot see: keep it and name what uses it in your answer."
  );
}

/** The gate's verdict for this done-claim: the nudge, once per op, or null. */
export async function orphanedModulesGate(opId: string): Promise<string | null> {
  const state = getMiddlewareState<OrphanState>(opId, STATE_KEY, createState);
  if (state.fired || state.imported.size === 0) return null;
  // Nothing ran since the last search: the answer cannot have changed.
  if (state.checkedGeneration === state.generation) return null;
  state.checkedGeneration = state.generation;
  try {
    const started = Date.now();
    const orphans = await orphanedModules(opId);
    logger.debug(`op=${opId} orphaned-module search over ${state.imported.size} candidate(s) took ${Date.now() - started} ms`);
    if (orphans.length === 0) return null;
    state.fired = true;
    logger.info(`op=${opId} done-claim leaves ${orphans.length} module(s) nothing uses: ${orphans.join(", ")}; reopening once`);
    return orphanedModulesNudge(orphans);
  } catch (err) {
    logger.warn(`op=${opId} orphaned-module search failed, done-claim stands: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export const orphanedModulesMiddleware: CanonicalMiddleware = {
  name: "orphaned-modules",
  // The turn's calls are known and not yet run: the files they write or delete
  // still hold the imports they had. Never a directive: this hook only records.
  async afterModelCall(ctx) {
    try {
      if (ctx.toolCalls.length === 0) return { kind: "continue" };
      const sessionId = getSessionForOp(ctx.op.id);
      const files: string[] = [];
      for (const tc of ctx.toolCalls) {
        const paths = changedPathsHere(tc.tool, (tc.args ?? {}) as Record<string, unknown>, sessionId);
        for (const p of [...paths.writes, ...paths.deletes]) files.push(resolveAgentPath(p, sessionId));
      }
      // Any call (a shell rm, a git checkout) may change the tree: a later
      // done-claim searches again, even when this turn recorded nothing.
      await recordImportsOf(ctx.op.id, files);
    } catch (err) {
      logger.warn(`could not record imports before the turn's edits: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { kind: "continue" };
  },
};
