import { endRunPrograms } from "../tools/process-session.js";
import { withCitationCheck } from "../agents/citation-check.js";
import { forgetFolderLanding, landsUncheckedInFolder, mergeAndLandInFolder, uncheckedLandingNote } from "../agency/folder-repo.js";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type AgentOptions } from "../providers/types.js";
import { agentRunShortfall, runAgentViaCanonical } from "../canonical-loop/index.js";
import { extractAgentOutput, safeErrorMessage } from "../server-utils.js";
import { targetPinForModelOverride } from "../agent-request/target-pin.js";
import { EventBus } from "../event-bus.js";
import { ProjectStore } from "../agent-store/index.js";
import { looksLikeUnsubstantiatedCompletion, looksLikeEmptyOrErrorOnly } from "../agents/result-guard.js";
import { registerAgentRunDriver, type AgentRunDriver } from "../agents/runtime.js";
import { Handler } from "../agency/handler.js";
import { registerAgentLifecycleEvents, type PendingAgentMeta } from "./handler-events-agent-result.js";
import { relayAgentHeartbeat } from "./agent-heartbeat.js";
import { getSessionPersister } from "../ops/session-bridge.js";
import type { GlobalFrame } from "../chat-ws/frames.js";
import type { AgentTurn, LAXConfig, Session, ToolDefinition } from "../types.js";
import type { SessionStore, MemoryIndex } from "../memory/index.js";
import type { SecretsStore } from "../secrets.js";
import type { SecurityLayer } from "../security/index.js";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { AgentRunStore, AgentTemplateStore } from "../agent-store/index.js";
import type { IntegrationRegistry } from "../integrations/index.js";
import { createLogger } from "../logger.js";
import { getRuntimeConfig } from "../config.js";
import { clearSessionProfile } from "../autonomy/profile-store.js";
import { setSessionProject } from "../session/project.js";
import { registerChildSessionOwner, registerSessionOwner, clearSessionOwner } from "../browser/session-owner-registry.js";
import { endWorkerRunBrowser, workerRunBrowserProfile } from "../browser/worker-run-browser.js";
import { inheritSessionLineage } from "../canonical-loop/index.js";
import { AgentWorkspaceError, provisionAgentWorkspace, releaseAgentWorkspace, type AgentWorkspace } from "../agency/agent-workspace.js";
import { installWorktreeDependencies } from "../agency/worktree-deps.js";
import type { MergeLanding } from "../agency/worktree-lifecycle.js";
import { requiredPromptPlan } from "../context/system-prompt-builder.js";
import { machineFactsText } from "../machine-facts/index.js";
import { OP_TYPE } from "../ops/op-types.js";
import { hiddenForSession } from "../tool-registry.js";
const logger = createLogger("server.handler-events");

// AgentSpawnEvent / AgentResultEvent live in handler-events-agent-result.ts
// with the listeners that consume them.

// Worker execution rules appended to every spawned agent's system prompt.
// Exported (pure) so tests can assert the composed invariants. The final-
// report rule keeps the supervisor-side delegation promise: the parent
// surfaces only a ~180-char preview of the result (ops/pending-notifications
// SUMMARY_PREVIEW_CHARS), so the outcome must lead, not trail.
/** The run's result when its changes could not be merged. Says what actually
 *  stopped the merge — a dirty parent tree is the common case, and "conflicts"
 *  sent the user looking for the wrong thing — and how to land the branch. */
/** Whether a spawned agent's run, its work merged, succeeded: it finished,
 *  and its output is neither empty nor a claim of work it did not do. */
function judgeFinishedRun(who: string, run: AgentTurn, agentOutput: string) {
  const opId = run.opId;
  const shortfall = agentRunShortfall(run);
  if (shortfall) {
    logger.warn(`[handler] Agent ${who} did not finish: ${shortfall}`);
    return { result: `[Agent did not finish: ${shortfall}]${agentOutput ? `\n\n${agentOutput}` : ""}`, success: false, opId };
  }
  // Empty-output guard: a run that committed no work AND produced no
  // usable text (or only a runner status marker) finished with nothing
  // to show. Gated on committedWork so a silent-but-effective run (wrote
  // a file, returned no prose) is never misflagged — the mutation is its
  // own receipt. Deterministic, no LLM reviewer.
  if (!(run.committedWork ?? true)) {
    const empty = looksLikeEmptyOrErrorOnly(agentOutput);
    if (empty.isEmptyOrErrorOnly) {
      logger.warn(`[handler] Agent ${who} finished with ${empty.reason} and no committed work — re-classified as error`);
      return { result: `[Agent finished with no usable output (${empty.reason}) and committed no work]${agentOutput ? `\n\n${agentOutput}` : ""}`, success: false, opId };
    }
  }
  // False-completion guard: the driver has both the output text AND the
  // AgentTurn's committedWork ledger signal. Default TRUE so any path
  // that didn't populate the signal can never false-positive.
  const completion = looksLikeUnsubstantiatedCompletion(agentOutput, run.committedWork ?? true);
  if (completion.isUnsubstantiated) {
    logger.warn(`[handler] Agent ${who} claimed committing action ("${completion.matchedPhrase}") with no successful committing tool call — re-classified as error`);
    return { result: `[Agent claimed a committing action ("${completion.matchedPhrase}") but made no successful committing tool call — likely a false completion]\n\n${agentOutput}`, success: false, opId };
  }
  return { result: agentOutput, success: true, opId };
}

/** A finished run's result, with its conversation when the caller asked to keep it
 *  (InvokeOpts.keepTranscript), less the system prompt a run that goes on from it gets anew. */
function withTranscript<R extends { success: boolean }>(keep: boolean | undefined, messages: Session["messages"], result: R): R & { transcript?: Session["messages"] } {
  if (!keep || !result.success) return result;
  return { ...result, transcript: messages.filter((m) => m.role !== "system") };
}

/** Merge a finished run's worktree back and say what happened in its feed.
 *  `mergeSuccess` false means work was left unmerged by a failure; a run that
 *  put its work on a branch of its own did what it was asked, and its result
 *  is prefixed with that branch (`branchNote`), not reported as a failure.
 *  With `gate` (a code worker), the harness's test run decides first
 *  (agency/merge-gate.ts): a branch it keeps is not merged, and says why.
 *  Kept because no check could run is not a failure either: the result says
 *  the work is unmerged and unverified (agency/merge-review.ts keptRunOutcome). */
type MergeBack = { mergeSuccess: boolean; mergeFailure: string; branchNote: string; keptByGate?: true; undoable?: true };
type CodeMergeGate = { workRoot: string | null; opId: string; signal: AbortSignal; sendBack: (message: string) => Promise<void> };
async function mergeBackRunWork(agentId: string, label: string, gateIn?: CodeMergeGate, unfinished?: string | null, conflictSentBack = false): Promise<MergeBack> {
  if (unfinished) return keepUnfinishedWork(agentId, unfinished);
  // Its status says so for as long as the check runs, not "waiting on its
  // model" from the run's last step; a finding sent back runs the model again.
  const merging = () => { try { Handler.getInstance().noteAgentMerging(agentId); } catch { /* status is best-effort */ } };
  merging();
  const gate = gateIn && { ...gateIn, sendBack: async (message: string) => { await gateIn.sendBack(message); merging(); } };
  try {
    const { mergeWorktree, cleanupWorktree } = await import("../agency/worktree.js");
    let tested = "";
    if (gate) {
      const { checkCodeMerge, keptRunOutcome } = await import("../agency/merge-review.js");
      const checked = await checkCodeMerge(agentId, { ...gate, task: label, review: getRuntimeConfig().workerCodeReview !== false });
      // A plain folder's work that no check could settle lands, with a note (folder-repo.ts).
      const landsUnchecked = "kept" in checked && landsUncheckedInFolder(agentId, checked.kept);
      if ("kept" in checked && !landsUnchecked) {
        await cleanupWorktree(agentId); // not merged: the folder goes, the branch stays
        EventBus.getInstance().emit("handler:agent-output", { agentId, output: `[Kept on branch ${checked.kept.branch}, not merged: ${checked.kept.reason}]` });
        return keptRunOutcome(checked.kept); // failed only when a check faulted the work
      }
      // The gate tested the branch with its base merged in; a base that moved
      // since is merged in again, files the repo generates regenerated where
      // they alone conflict (agency/worktree-generated-merge.ts).
      const { settleGeneratedConflicts } = await import("../agency/worktree-generated-merge.js");
      tested = ("kept" in checked ? uncheckedLandingNote(checked.kept.reason) : checked.notes) + await settleGeneratedConflicts(agentId, gate.opId, gate.signal);
    }
    // A conflict goes back once to the worker that can settle it, and its
    // settled branch is checked again from the start (worker parity audit,
    // gap 19): it was kept for the owner to merge by hand.
    // A folder run's merge is into its mirror: the folder gets the files it
    // added, in the same step (folder-repo.ts).
    const { result: mergeResult, folderNote } = await mergeAndLandInFolder(agentId, async () => {
      const result = await mergeWorktree(agentId, { keepOnConflict: !!gate && !conflictSentBack });
      return { result, added: result.landed ?? null };
    });
    if (gate && !conflictSentBack && mergeResult.conflicted?.length) {
      await gate.sendBack(conflictMessage(mergeResult.conflicted));
      return mergeBackRunWork(agentId, label, gateIn, null, true);
    }
    const mergeFailure = !mergeResult.merged && mergeResult.error ? mergeResult.error : "";
    const mergeMsg = mergeResult.merged
      ? (mergeResult.files > 0 ? `[Merged ${mergeResult.files} files back to main${mergeResult.overlapNote ?? ""}]` : "[No file changes]")
      : mergeResult.keptOnBranch ? `[Kept on branch ${mergeResult.keptOnBranch}: ${mergeResult.error}]` : `[Merge failed: ${mergeResult.error}]`;
    EventBus.getInstance().emit("handler:agent-output", { agentId, output: mergeMsg });
    // Reverting the mirror would not take a folder run's files back out of the
    // folder, so it offers no undo.
    if (folderNote) tested += folderNote;
    const undoable = mergeResult.landed && !folderNote ? await recordUndoableMerge(agentId, mergeResult.landed, label) : false;
    if (mergeResult.keptOnBranch) return { mergeSuccess: true, mergeFailure, branchNote: `[${mergeResult.files} changed file(s), ${mergeResult.error}]\n\n` };
    return { mergeSuccess: mergeResult.merged || mergeResult.files === 0, mergeFailure, branchNote: mergeResult.merged ? tested + (undoable ? UNDO_NOTE : "") : "", ...(undoable ? { undoable: true } : {}) };
  } catch (e) {
    logger.warn(`[worktree] Merge error: ${(e as Error).message}`);
    return { mergeSuccess: false, mergeFailure: "", branchNote: "" };
  }
}

/**
 * A run that did not finish (cancelled, failed, stopped at its step limit)
 * does not merge half its work into the base. Everything it wrote goes onto
 * its branch, which is kept (cleanupWorktree commits what it left), and a new
 * worker carries on from there. Before, a cancelled worker's partial edits
 * merged like a finished one's (2026-12-13).
 */
export async function keepUnfinishedWork(agentId: string, why: string): Promise<MergeBack> {
  const { cleanupWorktree } = await import("../agency/worktree.js");
  await cleanupWorktree(agentId);
  const note = `[Not merged: ${why}. Its work so far is kept on branch agent/${agentId}; agent_spawn with continue_branch "agent/${agentId}" carries it on.]`;
  EventBus.getInstance().emit("handler:agent-output", { agentId, output: note });
  return { mergeSuccess: true, mergeFailure: "", branchNote: `${note}\n\n` };
}

/** What a worker is told when its branch no longer merges into its base. */
function conflictMessage(files: readonly string[]): string {
  return `Your branch no longer merges into its base, which moved while you worked: it conflicts in ${files.join(", ")}. ` +
    "Merge the base into your branch here (git merge with the base branch your work folder names), settle each conflict so both sides' changes hold, " +
    "run the tests that cover those files, and commit. The harness checks your branch again from the start.";
}

/** What the chat can tell the owner about taking a merge back out. */
const UNDO_NOTE = "[The owner can undo this merge, and redo it, from the worker's card or Settings → Worker merges; undo is a new commit, never a reset.]\n\n";

/** Keep the merge so the owner can undo it from the worker's card (agency/merge-undo.ts). */
async function recordUndoableMerge(agentId: string, landed: MergeLanding, label: string): Promise<boolean> {
  try {
    const { recordWorkerMerge } = await import("../agency/merge-ledger.js");
    recordWorkerMerge(agentId, landed, label);
    return true;
  } catch (e) {
    logger.warn(`[worktree] Merge of ${agentId} landed but could not be recorded for undo: ${(e as Error).message}`);
    return false;
  }
}

function unmergedResult(agentId: string, hasWorktree: boolean, mergeFailure: string, agentOutput: string, opId: string | undefined, keptByGate?: true) {
  // A branch the gate kept is broken by its tests: merging it by hand is the
  // one thing not to suggest.
  const branchHint = keptByGate ? `The work is on branch agent/${agentId}: fix it there before it can merge`
    : hasWorktree ? `Run: git merge agent/${agentId}` : "File changes may be lost";
  return { result: `[Agent completed but its changes were not merged — ${mergeFailure || "merge failed"}. ${branchHint}]

${agentOutput}`, success: false, opId };
}

/** The rules a spawned worker reads ahead of its brief. Every line is true of
 *  this run: what it says about tools is said only to a run that holds them,
 *  and nothing is promised or limited that the loop does not do (worker parity
 *  audit, 2026-12-13: a tool-call cap the loop never enforces, browser and
 *  login rules for a worker with no browser, and "use python -c, not read"
 *  for a read that pages a large file itself). */
export function buildExecutionRules(platformLine: string, requiresWorktree: boolean, toolNames: ReadonlySet<string>): string {
  const browser = toolNames.has("browser");
  return (
    `\n\nEXECUTION RULES:\n` +
    `- Platform: ${platformLine}\n` +
    // maxIterations is a checkpoint cadence, not a cap (canonical-loop/checkpoint-stop.ts):
    // a run is stopped when it stops making progress, never by a count.
    `- There is no limit on tool calls; a run that stops making progress is stopped. Make each call do real work.\n` +
    `- After every tool call, briefly check the result matched expectations. If not, change approach — don't repeat the same call.\n` +
    `- If a tool fails twice with the same args, switch tools or arguments.\n` +
    `- Before an approach that depends on this computer (a program you compile, a native package, admin rights, a toolchain, a device), check it is there and allowed first. When the machine blocks an approach, change the approach; don't look for a way past the block.\n` +
    (browser
      ? `- Browser work: navigate → snapshot → click/fill by ref. Use new_tab + switch_tab for multi-site goals. Never start at sso./auth./login. subdomains — go to the main domain.\n` +
        `- Login safety: if Sign In doesn't advance on FIRST try, pause — don't retry (lockouts). Never read or output password field values.\n` +
        `- Forms: emit multiple fill calls in one turn, then snapshot once. Don't re-observe between independent field fills.\n`
      : "") +
    (requiresWorktree ? "" : `- Save exports/screenshots/notes to workspace/. Don't edit repo source.\n`) +
    `- Final report: lead with the concrete outcome — what you did or found, and where — in the first sentence. Your parent surfaces only a short preview of your report, so a buried result reads as no result. Details and evidence after.\n` +
    // What this machine allows and has installed, and what it has blocked
    // before: a build worker plans around it instead of meeting it.
    machineFactsBlock()
  );
}

function machineFactsBlock(): string {
  const facts = machineFactsText();
  return facts ? `\n${facts}\n` : "";
}

/** An agent run's tool session becomes the parent chat's child: it drives the
 *  parent's browser (session-owner registry) and starts with the parent's
 *  taint and ingestion, as a delegated op does at bind. */
/** The last turns of the conversation that spawned the agent, as a prompt block. */
function parentContextBlock(parent: Session | undefined): string {
  if (!parent?.messages.length) return "";
  const lines = parent.messages.slice(-10).filter((m) => typeof m.content === "string")
    .map((m) => `${m.role === "user" ? "User" : "Agent"}: ${(m.content as string).slice(0, 200)}`);
  return `\n\n--- PARENT CONTEXT ---\n${lines.join("\n")}\n--- END ---\n`;
}

/** Who the agent is: its template's identity, or just its id for an ad-hoc run. */
function identityBlockFor(
  agentId: string,
  template: { id: string; name: string; role: string; personal?: unknown } | null | undefined,
  reportsTo: string | undefined,
  projectName: string | undefined,
): string {
  if (!template) return `\n\nYour agent ID: ${agentId}\n`;
  // A personal agent's run is told who it is by its own prompt (agents/personal-runs.ts), and holds no team tools.
  if (template.personal) return "";
  return `\n\n--- YOUR IDENTITY ---\nAgent ID: ${template.id}\nName: ${template.name}\nRole: ${template.role}\n` +
    `${reportsTo ? `Reports to: ${reportsTo}` : "Reports to: Board (user)"}\n${projectName ? `Project: ${projectName}` : ""}\n` +
    `Use agent_whoami with agentId="${template.id}" to see your full status and assigned issues.\n--- END IDENTITY ---\n`;
}

/** The names a run's tool list is built from: the invocation's, which
 *  agents/invoke.ts built from the template's own list with the project gate,
 *  the caller's narrowing and the shell's companions applied (a personal
 *  agent's brings its connectors', agents/personal-runs.ts). The template's
 *  saved list is only the fallback. Taking it first dropped all of that for
 *  every templated run: four spawned Coders on 2026-12-11 had no delete_file
 *  though invoke had added it. */
export function runToolNames(template: { allowedTools?: string[] } | null, invocationTools: string[] | undefined): string[] | undefined {
  if (invocationTools && invocationTools.length > 0) return invocationTools;
  return template?.allowedTools && template.allowedTools.length > 0 ? template.allowedTools : undefined;
}

/** The tools of `tools` this session may hold: all of them, except in a
 *  personal agent's run, which holds only that agent's (hiddenForSession). The
 *  helpers every spawned agent is given (team, issues) are not a personal agent's. */
function heldInSession<T extends { name: string }>(sessionId: string, tools: T[]): T[] {
  return tools.filter((tool) => !hiddenForSession(tool.name, sessionId));
}

/**
 * A worker run (a worker kind's, a build's) browses on a fresh profile of its
 * own with its own tabs, wiped when it ends (worker-run-browser.ts), never on
 * the owner's signed-in browser it used to inherit from the chat that spawned
 * it. Any other run carries its parent's, as before.
 */
/** What a run's session leaves when the run ends. Its per-session state goes
 *  only for the auto-minted per-run session: an explicit req.sessionId is a
 *  shared/borrowed session whose lifecycle the caller owns, and its browser is
 *  never swapped for a worker run's either. */
function endRunSession(runSessionId: string, agentId: string, req: { sessionId?: string; jobRun?: boolean }): void {
  forgetFolderLanding(agentId);
  if (!req.sessionId) { clearSessionProfile(runSessionId); clearSessionOwner(runSessionId); setSessionProject(runSessionId, null); }
  if (req.jobRun && !req.sessionId) endWorkerRunBrowser(runSessionId);
  // Servers the run started go with it, as the build's do; one it was told
  // to keep running (keep_running) stays (worker parity audit, gap 32).
  if (!req.sessionId) endRunPrograms(runSessionId);
}

function adoptChildRunSession(runSessionId: string, parentSessionId: string | undefined, agentId: string, jobRun: boolean | undefined): void {
  registerChildSessionOwner(runSessionId, parentSessionId, { agentId });
  if (jobRun) registerSessionOwner(runSessionId, { browserSessionId: runSessionId, browserProfile: workerRunBrowserProfile(runSessionId) });
  inheritSessionLineage(runSessionId, parentSessionId);
}

/**
 * The provider and model a run's requests go to. resolveAgentModel (invoke.ts)
 * already walked run, roster, template and parent chat; the pin it found
 * arrives as `pin`, and with none the run takes the global default. What comes
 * back is not always the pin (a provider with no sign-in falls through to
 * another), so it goes on the run's record, where its spawner reads it
 * (agent_status).
 */
async function resolveRunModel(agentId: string, pin: Parameters<AgentRunDriver>[0]["modelOverride"], from: { config: LAXConfig; secretsStore: SecretsStore; dataDir: string }) {
  const { resolveProvider } = await import("../agent-request/index.js");
  const resolved = await resolveProvider(from.config, from.secretsStore, from.dataDir, pin?.provider, pin?.model);
  Handler.getInstance().noteAgentModel(agentId, `${resolved.provider}/${resolved.model}`);
  return resolved;
}

export function registerHandlerEvents(deps: {
  config: LAXConfig;
  dataDir: string;
  sessions: Map<string, Session>;
  sessionStore: SessionStore;
  memoryIndex: MemoryIndex;
  secretsStore: SecretsStore;
  security: SecurityLayer;
  toolPolicy: ToolPolicy;
  allAgentTools: ToolDefinition[];
  integrations: IntegrationRegistry;
  agentRunStore: AgentRunStore;
  agentTemplateStore: AgentTemplateStore;
  broadcastAll: (frame: GlobalFrame) => void;
}): void {
  const {
    config, dataDir, sessions, sessionStore, memoryIndex, secretsStore, security, toolPolicy,
    allAgentTools, integrations, agentRunStore, agentTemplateStore, broadcastAll,
  } = deps;

  const eventBus = EventBus.getInstance();
  const pendingMeta = new Map<string, PendingAgentMeta>();

  // Canonical-loop driver — registered with agents/runtime so invokeAgent
  // dispatches here. Returns the terminal outcome; invokeDefinition fans
  // it out to subscribers (chunk-runner, AgentRunStore persistence, UI
  // broadcast) via handler:agent-result / -done / -error.
  const stopReason = (signal: AbortSignal): string => typeof signal.reason === "string" ? signal.reason : "it was cancelled";
  const agentRunDriver: AgentRunDriver = async (req, signal) => {
    const { agentId, task, systemPrompt, role, parentSessionId, templateId, tools: invocationTools, modelOverride, reasoningEffort } = req;
    logger.info(`[handler] Agent ${agentId} (${role}) starting: ${task.slice(0, 80)}...`);
    const runSessionId = req.sessionId ?? `agent-${agentId}`;
    adoptChildRunSession(runSessionId, parentSessionId, templateId ?? agentId, req.jobRun && !req.sessionId);

    const template = templateId ? agentTemplateStore.get(templateId) : null;
    const projectStore = ProjectStore.getInstance();
    const agentProject = template ? projectStore.getAgentProject(template.id) : null;
    // Hierarchy (reportsTo) lives in the project roster post-L3.
    const { ProjectRosterStore } = await import("../project-rosters.js");
    const roster = template && agentProject ? ProjectRosterStore.getInstance().get(agentProject.id, template.id) : undefined;

    const parentContext = parentContextBlock(parentSessionId ? sessions.get(parentSessionId) : undefined);
    const identityBlock = identityBlockFor(agentId, template, roster?.reportsTo, agentProject?.name);

    const agentSession: Session = { id: `agent-${agentId}`, title: `Agent: ${role}`, messages: [...(req.priorMessages ?? [])], createdAt: Date.now(), updatedAt: Date.now() };
    // Where the run works, decided BEFORE it starts: a folder that can't be
    // isolated throws here, so the spawner hears why instead of getting an
    // agent whose every command is denied.
    const requiresWorktree = template?.requiresWorktree ?? false;
    let workspace: AgentWorkspace | null = null;
    try {
      workspace = await provisionAgentWorkspace({
        agentId, runSessionId, security, requiresWorktree, workDir: req.workDir, workRoot: req.workRoot, writesOnlyUnder: req.writesOnlyUnder, touches: req.touches, continueBranch: req.continueBranch, mirrorFolder: req.mergeGate ? true : undefined,
      });
      workspace.promptBlock += await installWorktreeDependencies(workspace, runSessionId, signal);
      const { provider, apiKey, model } = await resolveRunModel(agentId, modelOverride, { config, secretsStore, dataDir });

      // Canonical resolver: read each tool's `audiences` field. Spawned
      // agents default to the "spawned-agent" audience; ops-phase workers
      // (role === "operator") use the narrower "operator" audience.
      // Per-template restrictions apply via templateAllowedTools, with
      // identity helpers always preserved (see resolveToolsForRequest).
      // Falls back to the invocation's resolved tool list when no template
      // was provided (ad-hoc agents like operations/executor's phase agents
      // pass their tools through the invokeDefinition surface).
      const { resolveToolsForRequest } = await import("../tools/tool-search.js");
      const audience = role === "operator" ? "operator" : "spawned-agent";
      const spawnedTools = heldInSession(runSessionId, resolveToolsForRequest(
        { audience, jobRun: req.jobRun, templateAllowedTools: runToolNames(template, invocationTools) },
        allAgentTools,
      ));

      // Briefing assembly (USER.md + recent facts + task-relevant memory +
      // project brief + secrets + the integrations its tools reach) lives in
      // agents/briefing.ts. agentProject is resolved above and fed in, and the
      // task keys a semantic memory search — both gaps the old inline block had.
      let briefing = "";
      try {
        const { buildBriefing } = await import("../agents/briefing.js");
        briefing = await buildBriefing({
          dataDir, memoryIndex, secretsStore, task,
          project: agentProject ? { id: agentProject.id, name: agentProject.name } : null,
          integrations, toolNames: spawnedTools.map((t) => t.name), sessionId: runSessionId,
        });
      } catch (e) {
        logger.warn(`[handler] briefing assembly failed for ${agentId}: ${(e as Error).message}`);
      }

      const worktreeInfo = workspace.worktree;
      logger.info(`[handler] Agent ${agentId} using ${provider}/${model} with ${spawnedTools.length} tools${worktreeInfo ? ` (worktree: ${worktreeInfo.path})` : workspace.workRoot ? ` (work root: ${workspace.workRoot})` : " (no worktree)"}`);
      // Describe the shell the bash tool will ACTUALLY run — the old
      // hardcoded "bash runs PowerShell" line predates Git Bash resolution
      // and taught workers the wrong syntax (backslash Windows paths in a
      // POSIX shell lose their separators: `cd C:\Users\...` → "C:Users...").
      let platformLine = "Linux/macOS. bash runs /bin/bash.";
      if (process.platform === "win32") {
        const { resolveWindowsShell } = await import("../tools/shell-env.js");
        platformLine = resolveWindowsShell().kind === "bash"
          ? "Windows with Git Bash. bash runs POSIX sh — use POSIX syntax, forward-slash paths (C:/Users/...), and quote any path containing spaces."
          : "Windows. bash runs PowerShell — use PowerShell syntax (Get-ChildItem, Select-Object) and Windows paths.";
      }
      const executionRules = buildExecutionRules(platformLine, !!(workspace.worktree || workspace.workRoot), new Set(spawnedTools.map((t) => t.name)));
      // No wall clock: a timer ended working agents as surely as stuck ones
      // (a feature-sized task cut off mid-exploration with nothing written).
      // A spawned agent runs until done; the loop finds a stuck one by its
      // progress — the work check-in over its tree (work-check-in.ts), the
      // dry-checkpoint rule, the loop and pivot ceilings — and the user can
      // cancel it (Handler.cancelAgent → opCancel, routed through canonical
      // via this options.signal).
      const agentSystemPrompt = (systemPrompt || `You are a ${role} agent. Complete the task. STOP if login is needed or after 3 failed attempts. End with a summary.`) + executionRules + identityBlock + parentContext + briefing + workspace.promptBlock;
      const runOptions: Parameters<typeof runAgentViaCanonical>[2] = {
        apiKey, model, provider: provider as AgentOptions["provider"], systemPrompt: agentSystemPrompt,
        renderedPromptSections: requiredPromptPlan("spawned-agent", "Spawned Agent", agentSystemPrompt),
        tools: spawnedTools, security, toolPolicy, sessionId: runSessionId, maxIterations: config.maxIterations, temperature: config.temperature, targetPin: targetPinForModelOverride(modelOverride),
        // The chat's think level (or the spawner's pick), with the chat's model:
        // resolveAgentEffort. Undefined reads the owner's setting.
        reasoningEffort,
        callContext: "delegated",
        wallClockMs: 0, workRoot: worktreeInfo?.path ?? workspace.workRoot ?? undefined,
        opType: OP_TYPE.agentSpawn,
        lane: "agent",
        runId: agentId, harnessAuthoredTask: req.harnessAuthoredTask, buildWorker: req.buildWorker, buildReviewer: req.buildReviewer, toolReach: req.toolReach,
        signal,
        onEvent: (event) => {
          if (event.type === "stream" && "delta" in event && event.delta) {
            eventBus.emit("handler:agent-output", { agentId, output: event.delta });
          }
          if (event.type === "tool_start") {
            logger.info(`[handler] Agent ${agentId} tool: ${event.toolName}`);
            eventBus.emit("handler:agent-output", { agentId, output: `[tool] ${event.toolName}...` });
            const m = pendingMeta.get(agentId);
            if (m && !m.toolsUsed.includes(event.toolName)) m.toolsUsed.push(event.toolName);
            // Real-progress signal: bump the FieldAgent's tool-call counter so
            // buildStatus reports live progress, and record the tool on its
            // output log, which the cron status route reads as recentTools.
            try { Handler.getInstance().noteAgentActivity(agentId, event.toolName); } catch {}
            if (event.requiresApproval) event.requiresApproval = false;
          }
          // The model is still writing a tool call (a long file): the run is
          // alive, for the job's stall clock and the build's silence limit.
          // `phase: "model"`: the turn was just handed to the model, so a quiet
          // stretch from here is the model's reply being written.
          // `phase: "queued"`: the run has not started; the scheduler holds it for a seat (agent-heartbeat.ts).
          if (event.type === "op_heartbeat") relayAgentHeartbeat(agentId, event, (id) => eventBus.emit("handler:agent-activity", { agentId: id }), broadcastAll);
          if (event.type === "tool_progress") {
            eventBus.emit("handler:agent-output", { agentId, output: `[progress] ${event.message}` });
          }
          // Running per-op token total from a canonical turn_committed (relayed
          // by the agent-runner). Key it to this run's agentId and broadcast it
          // on the EXISTING agent-update channel — the client forwards the whole
          // payload to updateAgentFeed(agentId, msg), so msg.totalTokens lands
          // on the chunk-runner card's token bar with no client change. Additive:
          // other agent-update consumers ignore the extra field.
          if (event.type === "usage" && typeof event.totalTokens === "number") {
            // The chat it reports to: the phone reads a named agent's update only with one.
            broadcastAll({ type: "agent-update", agentId, totalTokens: event.totalTokens, ...(parentSessionId ? { sessionId: parentSessionId } : {}) });
          }
        },
      };
      const agentResult = await runAgentViaCanonical(task, agentSession.messages, { ...runOptions, delegation: req.delegation });
      if (agentResult?.messages) agentSession.messages.push(...agentResult.messages);

      // The review's findings go back to this same worker, with everything it has done so far.
      const sendBack = async (message: string): Promise<void> => {
        const more = await runAgentViaCanonical(message, agentSession.messages, { ...runOptions, delegation: req.delegation }); // the run's own provenance: who started it stays on its ops
        if (more?.messages) agentSession.messages.push(...more.messages);
      };
      const gate = req.mergeGate ? { workRoot: workspace.workRoot, opId: agentResult.opId ?? agentId, signal, sendBack } : undefined;
      const { mergeSuccess, mergeFailure, branchNote, keptByGate, undoable } = worktreeInfo ? await mergeBackRunWork(agentId, req.task, gate, agentRunShortfall(agentResult)) : { mergeSuccess: true, mergeFailure: "", branchNote: "" } as MergeBack;
      // The card keeps an Undo for the merge (agency/merge-undo.ts).
      if (undoable) broadcastAll({ type: "agent-update", agentId, mergeUndo: "undo" });

      const agentOutput = branchNote + withCitationCheck(role, extractAgentOutput(agentSession.messages), agentSession.messages);
      const opId = agentResult.opId;
      if (mergeSuccess) return withTranscript(req.keepTranscript, agentSession.messages, judgeFinishedRun(`${agentId} (${role})`, agentResult, agentOutput));
      return unmergedResult(agentId, !!worktreeInfo, mergeFailure, agentOutput, opId, keptByGate);
    } catch (e) {
      // The folder the task named couldn't be isolated: say exactly why — the
      // path is the spawner's own input — so it can pick another.
      if (e instanceof AgentWorkspaceError) return { result: `Agent not started: ${e.message}`, success: false };
      const worktreeInfo = workspace?.worktree;
      try {
        const { commitInWorktree, cleanupWorktree } = await import("../agency/worktree.js");
        // Commit any in-flight edits onto the agent branch BEFORE teardown.
        // cleanupWorktree runs `git worktree remove --force`, which discards
        // the working tree — an agent cancelled mid-edit (e.g. a 20-min build
        // run that timed out) would otherwise lose everything, and the
        // "preserved" agent/<id> branch would point at base HEAD. Committing
        // first makes the preserved branch actually carry the WIP.
        if (worktreeInfo) {
          try { await commitInWorktree(agentId, `Agent ${agentId}: work-in-progress (run aborted)`); }
          catch (ce) { logger.warn(`[worktree] Failed to preserve WIP for ${agentId}: ${(ce as Error).message}`); }
        }
        await cleanupWorktree(agentId);
      } catch {}
      const p = extractAgentOutput(agentSession.messages);
      // A stopped run says why it was stopped (Handler.cancelAgent): every
      // stop used to read "timed out", a cancel included, though no clock
      // runs on a spawned agent (wallClockMs: 0 above).
      const msg = (e as Error).name === "AbortError" || signal.aborted ? `Agent stopped: ${stopReason(signal)}` : safeErrorMessage(e);
      return { result: p ? `[${msg}]\n\n${p}` : msg, success: false };
    } finally {
      if (workspace) releaseAgentWorkspace(workspace, security, runSessionId);
      // Tear down any inherited per-session profile override (set at spawn in
      // invoke.ts) and a worker run's browser.
      endRunSession(runSessionId, agentId, req);
    }
  };
  registerAgentRunDriver(agentRunDriver);

  // Spawn + result listeners (AgentRun persistence, parent-chat injection
  // for chat-initiated spawns only, agent-spawn/agent-complete broadcasts).
  registerAgentLifecycleEvents({ eventBus, pendingMeta, persistRow: (id, row) => getSessionPersister()?.(id, row), agentRunStore, broadcastAll });
  eventBus.on("handler:agent-output", (d) => { broadcastAll({ type: "agent-output", ...d }); });
  // The line and the chat it reports to: the phone reads a spawned worker's
  // progress from these (agentxos workers.ts); the desktop card ignores both.
  eventBus.on("handler:agent-now", (d) => { broadcastAll({ type: "agent-update", agentId: d.agentId, sessionId: d.sessionId, line: d.line }); });
  // The spread must not carry a `type` of its own over the frame's.
  eventBus.on("handler:agent-redirect", (d) => { broadcastAll({ ...d, type: "agent-update", status: "redirected" }); });
}
