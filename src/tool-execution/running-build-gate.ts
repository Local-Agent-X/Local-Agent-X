/**
 * Before a call writes a file: a project whose Product Build is running is
 * written by that build, not beside it.
 *
 * A running build's workers each change their own copy of the project and the
 * engine lands their work in the project's folder, one chunk after another.
 * A chat that writes the same project meanwhile is a second builder in the
 * same files: its edits sit uncommitted under the engine's merges, and the
 * app gets built twice. What kept a chat from doing that was the turn's tool
 * list, taken away when the user's message read like "continue the build";
 * a message that read that way by accident lost write, edit and bash, and a
 * chat that resumed its build and then wrote the app anyway was stopped by
 * nothing (2026-12-22).
 *
 * So the write itself is judged, on what is known when it is made:
 *  - a build of the folder the file is in is running in this process
 *    (auto-build/orchestrator/manager.ts listActive), and
 *  - the call is not that build's own: not one of its builders or reviewers
 *    (ops/op-types.ts ofAutonomousBuild) and not a build tool, which answers
 *    for the folder itself (run_build_plan refuses a second build of it).
 *
 * `spec/` stays open: the build's lead records its decisions in the ledger
 * there while the build runs (auto-build/advisor/lead-role.ts).
 *
 * Refused, never asked: nobody's yes makes two builders in one folder safe,
 * and a build does not wait on its owner. Reading, and running the project's
 * checks, are untouched; only the paths a call names as written are judged
 * (write-targets.ts), so what a command writes without naming is not seen.
 */
import { resolve } from "node:path";
import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { CONTINUE, terminate } from "./context.js";
import { writeTargets } from "./write-targets.js";
import { blocked, tryLater } from "../tools/result-helpers.js";
import { USER_HINTS } from "../types.js";
import { policyRowOf } from "../tool-registry.js";
import { readOp } from "../ops/op-store.js";
import { ofAutonomousBuild } from "../ops/op-types.js";
import { normalizeAppBuildProjectDir } from "../auto-build/workflow-state.js";

export interface RunningBuild { opId: string; projectDir: string }

/** The builds running in this process. Imported when first asked: the build
 *  engine reaches back into tool execution, and a chat that never builds
 *  never loads it for this. */
async function runningBuilds(): Promise<RunningBuild[]> {
  const { listActive } = await import("../auto-build/orchestrator/manager.js");
  return listActive();
}

/** The folder inside a project that stays the chat's while its build runs. */
const LEAD_FOLDER = "spec";

const BUILD_TOOL_TAGS: readonly string[] = ["app-build", "app-build-spec"];

function isBuildTool(toolName: string): boolean {
  return (policyRowOf(toolName)?.tags ?? []).some((tag) => BUILD_TOOL_TAGS.includes(tag));
}

/** `path` relative to `projectDir` when it is inside it, however either is spelled. */
function insideProject(projectDir: string, path: string): string | null {
  const root = normalizeAppBuildProjectDir(resolve(projectDir));
  const target = normalizeAppBuildProjectDir(resolve(path));
  if (target === root) return "";
  return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : null;
}

/** The first file this call writes that a running build owns. */
export function writeIntoRunningBuild(paths: readonly string[], builds: readonly RunningBuild[]): { build: RunningBuild; path: string } | null {
  for (const path of paths) {
    for (const build of builds) {
      const rel = insideProject(build.projectDir, path);
      if (rel === null || rel === LEAD_FOLDER || rel.startsWith(`${LEAD_FOLDER}/`)) continue;
      return { build, path };
    }
  }
  return null;
}

/** Where the gate reads what is running and whose call this is; tests give their own. */
export interface RunningBuildFacts {
  builds?: () => Promise<RunningBuild[]> | RunningBuild[];
  opOf?: (opId: string) => Parameters<typeof ofAutonomousBuild>[0];
}

export async function runningBuildGate(ctx: ToolCallContext, facts: RunningBuildFacts = {}): Promise<PhaseOutcome> {
  const targets = writeTargets(ctx);
  if (targets.length === 0 || isBuildTool(ctx.tc.name)) return CONTINUE;
  const running = await (facts.builds ?? runningBuilds)();
  if (running.length === 0) return CONTINUE;
  if (ctx.operationId && ofAutonomousBuild((facts.opOf ?? readOp)(ctx.operationId))) return CONTINUE;
  const hit = writeIntoRunningBuild(targets.map((t) => t.path), running);
  if (!hit) return CONTINUE;
  const result = tryLater(blocked(
    `REFUSED: a build of ${hit.build.projectDir} is running (op ${hit.build.opId}), and its workers are writing that project. `
      + `This ${ctx.tc.name} call would write ${hit.path} beside them: two builders in the same files.`,
    {
      layer: "app-build",
      userHint: USER_HINTS.policy,
      recovery: "Do not write this project's files another way while the build runs. To change what gets built, say so in your "
        + "answer to the build's next decision (build_next, then build_decide), or wait until the build has stopped and edit then. "
        + `The project's ${LEAD_FOLDER}/ folder stays yours to write, and reading files and running its checks are not affected.`,
    },
  ), "A build is writing that project's files now. Try again once it has stopped.");
  return terminate(ctx, { rendered: "model", result, allowed: false });
}
