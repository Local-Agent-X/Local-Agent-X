// Per-turn agent-request preparation pipeline. Thin orchestrator — each
// numbered step delegates to a focused module under ./prepare-request/*.
//
// Long-task routing happens in chat.ts via Fix E — it routes Codex long
// tasks to the worker pool with a fresh context, NOT to a different
// provider. Auto-falling-back to Anthropic was the wrong call: it
// defeated the worker pool's whole purpose, surprised users with
// unexpected provider switches, and never validated that workers can
// make Codex perform on long tasks. Workers + fresh context IS the fix.

import { turnHistory } from "./prepare-request/turn-history.js";
import { summariesMakeWay } from "./prepare-request/summary-while-idle.js";
import { openingsMakeWay } from "./prepare-request/opening-while-idle.js";
import { processAttachments } from "./attachments.js";
import type { AgentRequestInput, ForcedToolChoice, PreparedAgentRequest } from "./types.js";
import { resolveProvider } from "./resolve-provider.js";
import { noteResolvedAuthSource, noteResolvedModel } from "../cost-tracker.js";
import { providerUndercallsTools } from "../providers/provider-ids.js";
import { explicitTargetPin } from "./target-pin.js";
import { createLogger } from "../logger.js";

import { buildContext, isTrivialToolRequest, memoryPromptInputs } from "./prepare-request/build-context.js";
import { selectTools, type ToolSelectionResult } from "./prepare-request/tool-selection.js";
import { getLearnedProtocolSuggestion } from "../protocols/learned-suggestion.js";
import { driveEffort } from "../drive-mode/index.js";
import { isDriveTurn } from "../drive-mode/turn-surface.js";
import { isGreenfieldExpansion } from "./prepare-request/product-build-routing.js";
import { detectAndBoostCurate } from "./prepare-request/curate-nudge.js";
import { buildSystemPromptWithTelemetry } from "./prepare-request/build-system-prompt.js";
import { createPromptTelemetry, logPromptTelemetry } from "../prompt-telemetry.js";
import { appendSystemPromptSection } from "../context/system-prompt-builder.js";
import { noteBrowserSurface } from "../browser/off-screen-sessions.js";
import { handBackBrowser } from "../browser/live-view/user-hold.js";
import { toolsTagged } from "../tool-registry.js";
import type { ToolDefinition } from "../types.js";
import { runForSession } from "../session/private-session.js";

const logger = createLogger("agent-request.prepare-request");

const RECALL_TOOL = "search_past_sessions";

/**
 * Whether to force the cross-session recall tool on turn 0. Pure so the
 * decision (4 gates + intent-force precedence) is testable without the
 * prepare-request pipeline. Forces only when: nothing stronger already pinned
 * a tool, the known-projects scanner found prior content, the provider
 * under-calls tools (Grok et al), and the recall tool is actually available
 * this turn.
 */
export function shouldForceRecallSearch(opts: {
  toolAlreadyForced: boolean;
  knownProjectsFound: boolean;
  provider: string;
  toolNames: readonly string[];
}): boolean {
  return (
    !opts.toolAlreadyForced &&
    opts.knownProjectsFound &&
    providerUndercallsTools(opts.provider) &&
    opts.toolNames.includes(RECALL_TOOL)
  );
}

/** This turn's tools: the per-turn selection (prepare-request/tool-selection.ts),
 *  the same for a spoken turn as for a typed one. A spoken turn also loads the
 *  tools tagged `voice-fast`, the ones a call reaches for without searching. */
async function selectTurnTools(
  input: AgentRequestInput,
  resolved: { provider: string; model: string },
  cleanHistory: readonly { role: string; content?: unknown }[],
  protocolSuggestion: ReturnType<typeof getLearnedProtocolSuggestion>,
  stepStart: (label: string) => () => void,
): Promise<ToolSelectionResult> {
  const toolSel = await selectMessageTools(input, resolved, cleanHistory, protocolSuggestion, stepStart);
  return { ...toolSel, tools: withSpokenTools(toolSel.tools, input.channel, input.allAgentTools) };
}

/** A spoken turn's tools: the typed selection, plus the `voice-fast` tools
 *  it lacks. Any other channel's selection is returned as it is. */
export function withSpokenTools(
  selected: ToolDefinition[],
  channel: AgentRequestInput["channel"],
  allAgentTools: ToolDefinition[],
  spokenNames: readonly string[] = toolsTagged("voice-fast"),
): ToolDefinition[] {
  if (channel !== "voice") return selected;
  const loaded = new Set(selected.map((t) => t.name));
  const spoken = new Set(spokenNames);
  return [...selected, ...allAgentTools.filter((t) => spoken.has(t.name) && !loaded.has(t.name))];
}

async function selectMessageTools(
  input: AgentRequestInput,
  resolved: { provider: string; model: string },
  cleanHistory: readonly { role: string; content?: unknown }[],
  protocolSuggestion: ReturnType<typeof getLearnedProtocolSuggestion>,
  stepStart: (label: string) => () => void,
): Promise<ToolSelectionResult> {
  // A /greenfield build runs across MANY turns, but only its FIRST turn carries
  // the slash marker. Treat the whole session as a build once ANY prior user
  // turn was a /greenfield expansion.
  const priorMethodology = cleanHistory.some(
    (m) => m.role === "user" && typeof m.content === "string" && isGreenfieldExpansion(m.content),
  );
  const end = stepStart("selectTools");
  const toolSel = await selectTools({
    message: input.message,
    sessionId: input.sessionId,
    channel: input.channel,
    mode: input.mode,
    allAgentTools: input.allAgentTools,
    bridgeTools: input.bridgeTools,
    resolvedProvider: resolved.provider,
    resolvedModel: resolved.model,
    priorMethodology,
    protocolSuggestion,
  });
  end();
  return toolSel;
}

/** The turn's memory and context. The memory pipeline runs for every
 *  provider: the orchestrator's grounding signals help Codex the same way they
 *  help Claude. A lean (spoken) turn judges memory relevance by keyword. */
async function buildTurnMemory(
  input: AgentRequestInput,
  resolved: { provider: string; model: string },
  tier: ToolSelectionResult["tier"],
  protocolSuggestion: ReturnType<typeof getLearnedProtocolSuggestion>,
  stepStart: (label: string) => () => void,
): Promise<Awaited<ReturnType<typeof buildContext>>> {
  const end = stepStart("buildContext");
  const ctx = await buildContext({
    message: input.message,
    sessionId: input.sessionId,
    sessionMessages: input.sessionMessages,
    memoryManager: input.memoryManager,
    attachments: input.attachments,
    // A drive turn recalls nothing first: it works the screen (drive-mode/).
    skipMemory: input.skipMemory || isDriveTurn(input.sessionId),
    quietForMs: input.quietForMs,
    isCodexProvider: resolved.provider === "codex",
    isTrivialToolRequest: isTrivialToolRequest(input.message),
    tier,
    resolvedModel: resolved.model,
    protocolSuggestion,
    keywordGates: input.leanPrep,
    continues: input.continuationOf,
    mode: input.mode,
  });
  end();
  return ctx;
}

/**
 * Memory-curate nudge detection (Stage 1 regex + Stage 2 LLM). Its RETURN
 * value is empty unless LAX_MEMORY_INPROMPT_NUDGE=1; its only other effect is
 * a per-session boost counter the (post-reply) end-of-turn pass reads. So
 * awaiting it just added ~1.5-2s of pre-model latency for nothing
 * user-visible. Fire-and-forget by default; the boost lands long before
 * end-of-turn. Only block on it when the in-prompt nudge is actually on.
 * Lean callers (voice) never block on it, but still run it in the
 * background: the boost is the end-of-turn pass's only trigger, so skipping
 * it meant no fact was ever extracted from a spoken conversation.
 */
async function curateNudge(
  input: AgentRequestInput,
  resolved: { provider: string; model: string; apiKey: string },
  stepStart: (label: string) => () => void,
): Promise<string> {
  const curateInput = {
    message: input.message,
    sessionMessages: input.sessionMessages,
    sessionId: input.sessionId,
    resolvedProvider: resolved.provider,
    resolvedModel: resolved.model,
    resolvedApiKey: resolved.apiKey,
  };
  if (input.leanPrep || process.env.LAX_MEMORY_INPROMPT_NUDGE !== "1") {
    void detectAndBoostCurate(curateInput).catch(() => {});
    return "";
  }
  const end = stepStart("detectAndBoostCurate");
  const block = await detectAndBoostCurate(curateInput);
  end();
  return block;
}

/**
 * Per-step timing logs. Added 2026-05-27 after IDE-mode chat turns wedged
 * somewhere inside this pipeline with zero breadcrumbs: only the entry
 * [retry] log fired, then nothing until server restart. Tag each step
 * with the sessionId slice so IDE vs chat hangs are distinguishable.
 */
function stepTimer(sessionId: string): (label: string) => () => void {
  const sessTag = sessionId.slice(0, 16);
  return (label) => {
    const t = Date.now();
    logger.info(`[step] ${label} START sess=${sessTag}`);
    return () => logger.info(`[step] ${label} ${Date.now() - t}ms sess=${sessTag}`);
  };
}

/** Runs as its chat's work: recall, the routing classifiers and the history
 *  summary make model calls of their own (session/private-session.ts). */
export function prepareAgentRequest(input: AgentRequestInput): Promise<PreparedAgentRequest> {
  return runForSession(input.sessionId, () => buildAgentRequest(input));
}

/** The provider and model this turn runs on, and what follows at once from
 *  knowing them. */
async function resolveTurnTarget(input: AgentRequestInput, stepStart: ReturnType<typeof stepTimer>): Promise<Awaited<ReturnType<typeof resolveProvider>>> {
  const end = stepStart("resolveProvider");
  const resolved = await resolveProvider(
    input.config, input.secretsStore, input.dataDir,
    input.providerOverride,
    input.modelOverride,
  );
  end();
  // A local model's GPU, and the prompt in its runtime, are this turn's now
  // (prepare-request/opening-while-idle.ts).
  openingsMakeWay(resolved);
  // Record the resolved billing mode + model process-wide so the spend cap can
  // tell a flat-rate subscription (oauth) from a real per-call API key (it must
  // not block a subscriber whose per-call cost is zero) and apply a per-model
  // cap to the model actually in use.
  noteResolvedAuthSource(resolved.authSource);
  noteResolvedModel(resolved.model);
  return resolved;
}

async function buildAgentRequest(input: AgentRequestInput): Promise<PreparedAgentRequest> {
  summariesMakeWay();
  const stepStart = stepTimer(input.sessionId);

  // 1. Resolve provider + keys
  const resolved = await resolveTurnTarget(input, stepStart);
  let end: () => void;

  // 2. Sanitize, then apply the session's compaction checkpoint.
  //
  // This used to keep the last N ROWS and slide the cut every message, which
  // re-shaped the request prefix on a conversation that had not changed — the
  // provider cache missed every turn and a local runtime re-prefilled the whole
  // history. The checkpoint summarises the old part ONCE and reuses those exact
  // bytes until the tail has grown enough to be worth re-cutting
  // (context-manager/checkpoint-history.ts). The user's Compact cuts the same
  // checkpoint; a chat compacted before it did opens on a `system` row, which is
  // left alone.
  // A local model's window is settled first, so the cut is never made against
  // the unknown-window floor (prepare-request/turn-history.ts).
  end = stepStart("checkpointHistory");
  const checkpointed = await turnHistory(input, resolved);
  const cleanHistory = checkpointed.messages;
  end();

  // 3. Tool selection (tier filter + RAG re-rank + explicit build routes). Must
  // run before build-context so we know the tier (weak-tier context strip) and
  // before system-prompt build so an explicit build route's directive lands.
  // A spoken turn selects too (about 20 ms): it used to skip this and run on
  // a hand-picked belt of 18 tools where a typed turn had 74, and said it
  // couldn't do what typing the same words then did (2026-11-11).
  // The learned-workflow suggestion is computed ONCE per turn, here, because
  // two later steps need it: tool selection (the nudge's `protocol` tool must
  // be in the schema) and build-context (the nudge text itself).
  // A drive chat holds no `protocol` tool to follow one with (drive-mode/).
  const protocolSuggestion = isDriveTurn(input.sessionId) ? null : getLearnedProtocolSuggestion(input.message);

  const toolSel = await selectTurnTools(input, resolved, cleanHistory, protocolSuggestion, stepStart);

  // The turn's browsing stays off the desktop's screen when its user is away.
  noteBrowserSurface(input.sessionId, input.channel, input.voiceDevice);
  // A message to the chat says the user is done in its browser (live-view/).
  await handBackBrowser(input.sessionId, { quiet: true });

  // 4. Build per-turn memory + context (skip heavy parts for bridges/cron).
  const ctx = await buildTurnMemory(input, resolved, toolSel.tier, protocolSuggestion, stepStart);

  // 5. Memory-curate nudge detection.
  const memoryCurateBlock = await curateNudge(input, resolved, stepStart);

  // 6. Build the final system prompt (base + blocks + provider rider +
  // explicit build-route directive if applicable).
  end = stepStart("buildSystemPrompt");
  const promptBuild = await buildSystemPromptWithTelemetry({
    channel: input.channel,
    voiceDevice: input.voiceDevice,
    mode: input.mode,
    message: input.message,
    sessionId: input.sessionId,
    config: input.config,
    memoryIndex: input.memoryIndex,
    integrations: input.integrations,
    allAgentTools: input.allAgentTools,
    // The tools actually loaded this turn — drives the deferred-tool manifest
    // (allAgentTools − loadedTools) so the model can tool_search anything the
    // filtered schema omits. This is the discovery half of the lazy-load flip.
    loadedTools: toolSel.tools,
    systemPromptOverride: input.systemPromptOverride,
    bridgeContext: input.bridgeContext,
    resolvedProvider: resolved.provider,
    resolvedModel: resolved.model,
    ...memoryPromptInputs(ctx),
    memoryCurateBlock,
    buildTurnDirective: toolSel.productBuildTurn?.directive,
  });
  end();

  // 7. Process attachments. Images become message image-blocks; non-image files
  // (PDF/doc/etc.) get a system-prompt note handing the model the readable
  // "/uploads/<f>" PATH. One tested unit (attachments.ts) owns this — it used to
  // be inline and silently dropped non-images, 404'ing every PDF/doc upload.
  const { images, fileAttachmentNote } = processAttachments(input.attachments, input.uploadsDir);
  const sectionAwarePrompt = {
    systemPrompt: promptBuild.prompt,
    renderedPromptSections: [...promptBuild.renderedSections],
  };
  // Protocol-load notice. Appended here rather than folded into smartContext
  // because smartContext is fenced by asRecalledData as untrusted DATA, and a
  // "load this protocol" nudge is an instruction. buildContext has already
  // wrapped it with harnessNotice — the same first-party format the file-access
  // grounding and turn directives use. Degradable, and ranked LAST in the
  // kill order (context/prompt-degradation.ts) so retrieval is the final thing
  // a constrained local profile gives up rather than nearly the first.
  appendSystemPromptSection(sectionAwarePrompt, {
    id: "learned-protocol",
    label: "Learned Workflow",
    type: "dynamic",
    policy: "degradable", spentOn: "skills",
    text: ctx.protocolNotice,
  });
  appendSystemPromptSection(sectionAwarePrompt, {
    id: "file-attachments",
    label: "File Attachments",
    type: "dynamic",
    policy: "required", spentOn: "system_prompt",
    text: fileAttachmentNote,
  });
  const { systemPrompt, renderedPromptSections } = sectionAwarePrompt;
  const promptTelemetry = logPromptTelemetry(input.sessionId, createPromptTelemetry({
    profile: "full",
    provider: resolved.provider,
    model: resolved.model,
    authSource: resolved.authSource,
    prompt: systemPrompt,
    tools: toolSel.tools,
    allToolCount: input.allAgentTools.length,
    historyMessageCount: cleanHistory.length,
    sections: renderedPromptSections.map((section) => section.measurement),
  }));

  // 8. The tool this turn's first request is pinned to, if any.
  const toolChoice = turnToolChoice(toolSel, ctx.knownProjectsFound, resolved.provider);

  return {
    provider: resolved.provider,
    apiKey: resolved.apiKey,
    model: resolved.model,
    targetPin: explicitTargetPin(input.providerOverride, input.modelOverride),
    codexApiKey: resolved.codexApiKey,
    customBaseURL: resolved.customBaseURL,
    systemPrompt,
    tools: toolSel.tools,
    cleanHistory,
    recall: ctx.recall,
    backgroundCompletions: promptBuild.backgroundCompletions,
    ...(checkpointed.newCheckpoint ? { newCheckpoint: checkpointed.newCheckpoint } : {}),
    images,
    temperature: resolved.temperature,
    maxIterations: resolved.maxIterations,
    reasoningEffort: driveEffort(input.sessionId, input.reasoningEffortOverride ?? resolved.reasoningEffort),
    authSource: resolved.authSource,
    // Carried verbatim: `provider`/`model` above already describe the FALLBACK,
    // so without this the caller has no way to tell a rerouted turn from one
    // that ran on exactly what was asked for.
    providerSwitch: resolved.providerSwitch,
    toolChoice,
    promptTelemetry,
    renderedPromptSections,
    localModelCapabilityProfile: null,
  };
}

/**
 * The tool a turn's first request is pinned to: an EXPLICIT build route's tool
 * (/app-build kickoff, a resolved Product Build continuation action; nothing
 * guessed from the message's wording pins a tool), else the recall search for a
 * provider that under-calls tools when a known project was found.
 */
function turnToolChoice(
  toolSel: Awaited<ReturnType<typeof selectTurnTools>>,
  knownProjectsFound: boolean,
  provider: string,
): ForcedToolChoice | undefined {
  let toolChoice: ForcedToolChoice | undefined;
  const forcedName = toolSel.forcedToolName;
  if (forcedName) {
    if (toolSel.tools.some(t => t.name === forcedName)) {
      toolChoice = { type: "tool", name: forcedName };
      logger.info(`[build-route] forcing ${forcedName} (reason="${toolSel.productBuildTurn?.reason ?? "resolved route"}")`);
    } else {
      logger.warn(`[build-route] ${forcedName} is not in this turn's tool list — skipping force`);
    }
  }

  // Tool-shy recall force. Grok (and any provider that under-calls tools)
  // ignores the known-projects recall NUDGE and answers thin instead of
  // fetching the prior content. When the scanner DID find prior content and
  // nothing stronger already pinned a tool, force one search_past_sessions on
  // turn 0 so the recall actually happens. Strong providers self-call and are
  // left alone. The adapter releases the pin after turn 0.
  if (shouldForceRecallSearch({
    toolAlreadyForced: !!toolChoice,
    knownProjectsFound,
    provider,
    toolNames: toolSel.tools.map(t => t.name),
  })) {
    toolChoice = { type: "tool", name: RECALL_TOOL };
    logger.info(`[recall-force] ${provider} under-calls tools + known project in message — forcing ${RECALL_TOOL}`);
  }
  return toolChoice;
}
