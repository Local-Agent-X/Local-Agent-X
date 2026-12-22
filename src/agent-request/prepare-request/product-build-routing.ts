import { isSentByApp } from "../../chat-ws/app-message-text.js";
import type { ToolDefinition } from "../../types.js";
import {
  resolveAppBuildContinuation,
  type AppBuildContinuationResolution,
} from "../../auto-build/workflow-resolver.js";
import { toolsTagged } from "../../tool-registry.js";
import { SLASH_COMMAND_MARKER } from "../../slash-commands.js";

export type ProductBuildAction =
  | "build_app"
  | "start_app_build"
  | "run_build_plan"
  | "build_plan_status"
  | "build_plan_resume"
  | "conversation";

export interface ProductBuildTurn {
  kind: "continuation" | "ambiguous" | "methodology";
  action: ProductBuildAction | null;
  targetTool?: Exclude<ProductBuildAction, "conversation">;
  allowedWorkflowTools?: string[];
  projectDir?: string;
  reason: string;
  directive: string;
  /** The durable build is this session's own: it started it or took it up.
   *  Absent when it was found among other sessions' builds, which is a guess
   *  at whose build is meant on top of the wording's guess at what is asked. */
  ownBuild?: true;
  /** That build is running in the background right now, so it owns the
   *  project's files and this turn does not build inline (tool-selection.ts).
   *  From the build's own state, never from the message. */
  runningNow?: true;
}

export type ContinuationResolver = (sessionId: string) => AppBuildContinuationResolution;

const CONTINUATION_ACTION_RE = /\b(?:continue|resume|restart|pick\s+(?:it|this|that|the\s+build)\s+up|keep\s+(?:building|going)|status|progress)\b/i;
const BUILD_OBJECT_RE = /\b(?:app|build|product|project|orchestrat(?:or|ion))\b/i;
const BUILD_STATUS_RE = /\b(?:how(?:'s|\s+is)|what(?:'s|\s+is))\s+(?:the\s+|my\s+|that\s+)?(?:app|build|product|project)\b/i;
const NEW_BUILD_RE = /\b(?:(?:another|different|separate)\b(?:\s+[\w-]+){0,3}|(?:a|an)\s+(?:[\w-]+\s+){0,2}new\b(?:\s+[\w-]+){0,3})\s+(?:app|build|product|project)\b/i;

export function isProductBuildContinuationRequest(message: string): boolean {
  if (NEW_BUILD_RE.test(message)) return false;
  return BUILD_OBJECT_RE.test(message)
    && (CONTINUATION_ACTION_RE.test(message) || BUILD_STATUS_RE.test(message));
}

// A continuation is matched from wording (isProductBuildContinuationRequest),
// and wording is a guess: a question about adding an order button in "Scan
// Progress" for "the nutrishop app" matched "progress" + "app" (2026-10-23). So
// the turn tells the model what the durable build is and what continuing it
// calls, the model decides, and nothing pins its tool (tool-selection.ts).
const ONLY_IF_ASKED = "This was matched from the message's wording, so first decide whether the user is actually asking to continue or check that Product Build.";

function projectArg(projectDir: string | undefined): string {
  return projectDir ? ` with project_dir="${projectDir.replace(/\\/g, "/")}"` : "";
}

/** What is known of the build apart from the message: whose it is, and
 *  whether it is running. Only these take a tool away from the turn. A space
 *  game's brief said "Progress saves automatically", three old builds of other
 *  chats were on record, and its lead was sent out without write, edit or bash
 *  (2026-12-22). */
function buildFacts(resolution: Exclude<AppBuildContinuationResolution, { kind: "none" }>, sessionId: string): Pick<ProductBuildTurn, "ownBuild" | "runningNow"> {
  if (resolution.kind === "ambiguous") {
    return resolution.candidates.every(candidate => candidate.sessionIds.includes(sessionId)) ? { ownBuild: true } : {};
  }
  if (resolution.adopted) return {};
  return { ownBuild: true, ...(resolution.candidate.live ? { runningNow: true as const } : {}) };
}

function continuationTurn(resolution: AppBuildContinuationResolution, sessionId: string): ProductBuildTurn | null {
  if (resolution.kind === "none") return null;
  const facts = buildFacts(resolution, sessionId);
  if (resolution.kind === "ambiguous") {
    const projects = resolution.candidates
      .map(candidate => candidate.projectDir)
      .filter((value): value is string => Boolean(value))
      .map(value => value.replace(/\\/g, "/"));
    const question = projects.length > 0
      ? `Which Product Build project do you want to continue: ${projects.join(" or ")}?`
      : "Which Product Build project do you want to continue?";
    return {
      kind: "ambiguous",
      action: null,
      ...facts,
      reason: "Multiple durable Product Build candidates matched this continuation request.",
      directive:
        `${ONLY_IF_ASKED} If they are, do not call a build tool and do not guess: ask exactly one question: ${question} ` +
        "If they are not, answer the message normally.",
    };
  }

  const { candidate, action } = resolution;
  if (action === "conversation") {
    const instruction = candidate.phase === "planning"
      ? "Continue the existing spec-first planning conversation."
      : candidate.phase === "complete"
        ? "Tell the user the Product Build is complete and discuss next steps."
        : "Explain the current Product Build state and continue the conversation.";
    return {
      kind: "continuation",
      action,
      ...facts,
      projectDir: candidate.projectDir,
      reason: candidate.reason,
      directive:
        `Product Build continuation resolved to action=conversation${projectArg(candidate.projectDir)}. ` +
        `Reason: ${candidate.reason} ${ONLY_IF_ASKED} If they are: ${instruction} Do not call build_app or build inline. ` +
        "If they are not, answer the message normally.",
    };
  }

  return {
    kind: "continuation",
    action,
    ...facts,
    targetTool: action,
    projectDir: candidate.projectDir,
    reason: candidate.reason,
    directive:
      `Product Build continuation resolved to action=${action}${projectArg(candidate.projectDir)}. ` +
      `Reason: ${candidate.reason} ${ONLY_IF_ASKED} If they are, call ${action}${projectArg(candidate.projectDir)}; ` +
      "do not call build_app and do not build the app inline. If they are not, answer the message normally and call no build tool.",
  };
}

export function resolveProductBuildContinuationTurn(
  message: string,
  sessionId: string,
  resolver: ContinuationResolver = resolveAppBuildContinuation,
): ProductBuildTurn | null {
  // The wording is read to tell what the USER is asking. A message the app
  // sent is not a request of theirs: the build's decision packet says "build"
  // and lists "continue" among its answers, so it matched, and the turn that
  // was asked to decide was instead directed to call build_plan_status. A Grok
  // lead did, six to fourteen times per decision, and never decided
  // (label-check-grok, 2026-11-26).
  if (isSentByApp(message)) return null;
  if (!isProductBuildContinuationRequest(message)) return null;
  return continuationTurn(resolver(sessionId), sessionId);
}

const GREENFIELD_EXPANSION = /^\s*`\/greenfield`/;

/** True for the expanded message of a `/greenfield` invocation: the one slash
 *  command that is a Product Build. Others (`/senior-engineer`, `/vibe-code`, …)
 *  are methodologies for ordinary work, not builds, and keep the ordinary tools. */
export function isGreenfieldExpansion(message: string): boolean {
  const s = (message || "").trimStart();
  return s.startsWith(SLASH_COMMAND_MARKER) && GREENFIELD_EXPANSION.test(s.slice(SLASH_COMMAND_MARKER.length));
}

export function productBuildMethodologyTurn(firstTurn: boolean): ProductBuildTurn {
  if (firstTurn) {
    return {
      kind: "methodology",
      action: "start_app_build",
      targetTool: "start_app_build",
      allowedWorkflowTools: ["start_app_build"],
      reason: "The user explicitly invoked /greenfield.",
      directive:
        "The user explicitly invoked /greenfield. Call start_app_build now with the user's idea. " +
        "Do not call build_app and do not build inline.",
    };
  }
  return {
    kind: "methodology",
    action: "conversation",
    allowedWorkflowTools: toolsTagged("app-build-spec"),
    reason: "This session is already running a /greenfield build.",
    directive:
      "A /greenfield build is active. Continue it from where its ledger (spec/ledger.md) says it is. " +
      "Write scenarios with holdout_write and seal them with holdout_seal; when the owner approves the plan, " +
      "start the build with run_build_plan and score it with holdout_judge. " +
      "Never call build_app and never build inline.",
  };
}

const BUILD_WORKFLOW_TOOLS = new Set(toolsTagged("app-build"));


export function applyProductBuildToolRoute(
  tools: ToolDefinition[],
  allTools: ToolDefinition[],
  turn: ProductBuildTurn | null,
): ToolDefinition[] {
  if (!turn) return tools;
  const allowed = turn.allowedWorkflowTools ?? (turn.targetTool ? [turn.targetTool] : []);
  const routed = allTools.filter(tool => allowed.includes(tool.name));
  // Another chat's build, matched from wording: the tool that continues it is
  // offered, and the turn keeps every tool it had.
  if (turn.kind !== "methodology" && !turn.ownBuild) {
    return [...routed.filter(tool => !tools.some(held => held.name === tool.name)), ...tools];
  }
  const kept = tools.filter(tool => !BUILD_WORKFLOW_TOOLS.has(tool.name));
  return [...routed, ...kept];
}
