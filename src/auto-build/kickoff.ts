import { existsSync } from "node:fs";
import { bossJudgmentProvider, buildStartNotes, settleBuildModels } from "./build-models.js";
import { runWithJudgmentProvider } from "../classifiers/judgment-provider-scope.js";
import { dirname, isAbsolute, resolve } from "node:path";
import { recordAppDescription } from "../app-runtime/app-build-brief.js";
import { specSummary } from "../app-runtime/app-description.js";
import { realpathDeep } from "../workspace/paths.js";
import type { ToolResult } from "../types.js";
import { blocked } from "../tools/result-helpers.js";
import { DEFAULT_CHUNK_REVIEW } from "./chunk-review/default-review.js";
import { checkSystemic, readBuildState } from "./failure-recovery.js";
import { startOrchestration } from "./orchestrator/manager.js";
import type { OpStartedByOther } from "../ops/types.js";
import type {
  StartOrchestrationOptions,
  StartOrchestrationResult,
} from "./orchestrator/manager.js";
import { parsePlanFile } from "./plan-parser.js";
import { projectsDir, resolveProjectDir } from "./project-paths.js";
import { planCoverageNotes, planCoverageProblem, suiteDriveProblem } from "./scenario-coverage.js";

export const FEATURE_FLAG_ENV = "LAX_AUTO_BUILD_ENABLED";
const LEGACY_FEATURE_FLAG_ENV = "PRIMAL_AUTO_BUILD_ENABLED";
export const AUTO_BUILD_DISABLED_RECOVERY =
  `App building is switched off on this install (${FEATURE_FLAG_ENV}). Tell the user: it comes back when they unset that flag and restart LAX. Do not build the app another way unless they ask.`;

export function isFeatureEnabled(): boolean {
  const raw = process.env[FEATURE_FLAG_ENV] ?? process.env[LEGACY_FEATURE_FLAG_ENV] ?? "";
  const value = String(raw).trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(value);
}

function disabledResult(): ToolResult {
  return {
    content:
      `BLOCKED — run_build_plan was explicitly disabled via ${FEATURE_FLAG_ENV} ` +
      `(set to 0/false/no/off). The tool is opt-out and runs by default; unset the flag ` +
      `or set it to any other value, then restart to re-enable.`,
    isError: true,
    status: "blocked",
    metadata: {
      layer: "app-build",
      recovery: AUTO_BUILD_DISABLED_RECOVERY,
    },
  };
}

/** Said once when the run starts: what it will not check (scenario-coverage.ts). */
function withCoverageNotes(message: string, projectDir: string): string {
  const notes = planCoverageNotes(projectDir);
  return notes.length ? `${message}\n\nNot checked in this run:\n${notes.map((n) => `- ${n}`).join("\n")}` : message;
}

/** An app this builds is described by its spec, read again at every start so a
 *  new spec for the same app replaces the line. Only for a project that is one
 *  of the user's apps: the record is not written into any other folder. */
function describeFromSpec(projectDir: string): void {
  if (dirname(projectDir) === realpathDeep(projectsDir())) recordAppDescription(projectDir, specSummary(projectDir));
}

export interface BuildPlanKickoffInput {
  projectDir: unknown;
  planPath?: unknown;
  startingChunk?: unknown;
  maxChunks?: unknown;
  sessionId?: unknown;
  /** `provider/model` for the build's judgments and its workers; kept with
   *  the project (build-models.ts). */
  bossModel?: unknown;
  workerModel?: unknown;
  handoffModel?: unknown;
  signal?: AbortSignal;
  /** Who started the build, when someone other than the owner did. */
  startedBy?: OpStartedByOther;
}

export type BuildPlanKickoff = (input: BuildPlanKickoffInput) => Promise<ToolResult>;

interface BuildPlanKickoffDeps {
  start: (opts: StartOrchestrationOptions) => StartOrchestrationResult;
  diagnoseSystemic: (
    projectDir: string,
    gate: string,
    recentHalts: ReturnType<typeof readBuildState>["haltHistory"],
  ) => Promise<string>;
}

async function diagnoseSystemic(
  projectDir: string,
  gate: string,
  recentHalts: ReturnType<typeof readBuildState>["haltHistory"],
): Promise<string> {
  try {
    const { consultAdvisor } = await import("./advisor/index.js");
    const advice = await runWithJudgmentProvider(() => bossJudgmentProvider(projectDir), () => consultAdvisor({
      kind: "systemic-halt-pattern",
      gate,
      recentHalts,
      projectDir,
    }));
    return advice?.haltReason ? `\n\nAdvisor diagnostic:\n${advice.haltReason}` : "";
  } catch {
    return "";
  }
}

/** Where the run starts and how many chunks it takes: the caller's numbers
 *  when they are positive, else the plan's first chunk and all of them. */
function runWindowOf(input: BuildPlanKickoffInput, firstChunk: number): { startingChunk: number; maxChunks: number | undefined } {
  const startingChunkArg = Number(input.startingChunk);
  const maxChunksArg = Number(input.maxChunks);
  return {
    startingChunk: Number.isFinite(startingChunkArg) && startingChunkArg > 0 ? Math.floor(startingChunkArg) : firstChunk,
    maxChunks: Number.isFinite(maxChunksArg) && maxChunksArg > 0 ? Math.floor(maxChunksArg) : undefined,
  };
}

export function createBuildPlanKickoff(
  overrides: Partial<BuildPlanKickoffDeps> = {},
): BuildPlanKickoff {
  const deps: BuildPlanKickoffDeps = {
    start: overrides.start ?? startOrchestration,
    diagnoseSystemic: overrides.diagnoseSystemic ?? diagnoseSystemic,
  };

  return async input => {
    if (input.signal?.aborted) return cancelledKickoff();
    if (!isFeatureEnabled()) return disabledResult();

    const projectDir = resolveProjectDir(input.projectDir);
    if (!projectDir) {
      return {
        content: "run_build_plan requires 'project_dir' (bare project name like 'petbook', or an absolute path).",
        isError: true,
      };
    }
    if (!existsSync(projectDir)) {
      return { content: `project_dir does not exist: ${projectDir}`, isError: true };
    }

    const planPathRaw = String(input.planPath || "").trim();
    const planPath = planPathRaw
      ? (isAbsolute(planPathRaw) ? planPathRaw : resolve(projectDir, planPathRaw))
      : resolve(projectDir, "spec", "plan.md");
    if (!existsSync(planPath)) {
      return {
        content: `plan not found at ${planPath}. Plan it with /greenfield first (it writes spec/plan.md), or pass plan_path explicitly.`,
        isError: true,
      };
    }

    let plan;
    try {
      plan = parsePlanFile(planPath);
    } catch (error) {
      return { content: `plan parse failed: ${(error as Error).message}`, isError: true };
    }
    if (input.signal?.aborted) return cancelledKickoff();
    const uncovered = planCoverageProblem(projectDir, plan) ?? suiteDriveProblem(projectDir);
    if (uncovered) return { content: uncovered, isError: true };

    const buildState = readBuildState(projectDir);
    const systemic = checkSystemic(buildState);
    if (systemic.systemic) {
      const diagnostic = await deps.diagnoseSystemic(
        projectDir,
        systemic.gate || "",
        buildState.haltHistory.slice(-3),
      );
      return {
        content:
          `BLOCKED — ${systemic.advice}${diagnostic}\n\n` +
          `To override: delete .lax-build-history.json in the project dir, or amend the spec / fix the gate cause first.`,
        isError: true,
        status: "blocked",
        metadata: {
          layer: "app-build",
          systemic_gate: systemic.gate,
          systemic_count: systemic.count,
          advisor_diagnosed: diagnostic.length > 0,
          recovery: "The build keeps halting at the same gate. Fix what the advice above names (amend the spec or the gate cause), then run the plan again; if that needs a product decision, tell the user exactly which.",
        },
      };
    }

    const { startingChunk, maxChunks } = runWindowOf(input, plan.chunks[0].number);
    const sessionId = typeof input.sessionId === "string" && input.sessionId.trim()
      ? input.sessionId.trim()
      : `orchestrator-${Date.now().toString(36)}`;
    const chosen = settleBuildModels(projectDir, sessionId, input.bossModel, input.workerModel, input.handoffModel);
    if ("refused" in chosen) return chosen.refused;

    let kick: StartOrchestrationResult;
    try {
      if (input.signal?.aborted) return cancelledKickoff();
      describeFromSpec(projectDir);
      kick = deps.start({
        sessionId,
        projectDir,
        planPath,
        plan,
        startingChunk,
        maxChunks,
        ...DEFAULT_CHUNK_REVIEW,
        ...(input.startedBy ? { startedBy: input.startedBy } : {}),
      });
    } catch (error) {
      const message = (error as Error).message;
      if (message.includes("already running")) {
        return blocked(`Build plan kickoff blocked: ${message}`, {
          layer: "app-build",
          recovery: "Use build_plan_status for the running Product Build instead of starting another.",
        });
      }
      return { content: `Build plan kickoff failed: ${message}`, isError: true, status: "error" };
    }

    const notice = await buildStartNotes(chosen.models);
    return {
      content: withCoverageNotes(notice ? `${kick.initialMessage}\n${notice}` : kick.initialMessage, projectDir),
      status: "running",
      session_id: kick.opId,
      metadata: {
        op_id: kick.opId,
        project_dir: projectDir,
        plan_chunks: plan.chunks.length,
        starting_chunk: startingChunk,
        max_chunks: maxChunks,
      },
    };
  };
}

export const kickoffBuildPlan = createBuildPlanKickoff();

function cancelledKickoff(): ToolResult {
  return {
    content: "Build plan kickoff was cancelled before the orchestrator started.",
    isError: true,
    status: "error",
    metadata: { cancelled: true },
  };
}
