/**
 * Widening an op's tool set mid-flight.
 *
 * Look the tool up in the unified registry, add it to the dispatcher's
 * executable map, and re-register the op's tool list so the model's NEXT
 * request schema includes it. Two callers:
 *
 *  - tool_search: the model asked for a tool it could not see, and the
 *    search returned schemas as text.
 *  - a call BY NAME to a tool the schema does not carry (EXP-20, 2026-09-24):
 *    a model that knows a tool calls it whether or not the schema lists it.
 *    The 27B, with `delete_file` out of an essentials-membership schema,
 *    called it by name, was refused as "hallucinated", fell to a shell
 *    ladder and burned six rounds on a one-call task. Loading the name the
 *    way a tool_search hit is loaded costs one round less and reaches
 *    exactly the set tool_search already reaches — no new capability. The
 *    call then dispatches through every per-call gate (approval, run-rule,
 *    policy, the un-named-delete card) unchanged.
 *
 * Both callers share one admission path: a spawned agent's allow-list is a
 * boundary and a delegated worker's denylist applies at augmentation time,
 * not just at spawn time — a search, or a name, is not a reason to widen a
 * run that was deliberately restricted.
 * Neither applies the availability gate: tool_search never did (documented
 * fail-open in tools/tool-search.ts — an unconfigured tool returns its own
 * error), and by-name loading keeps parity rather than becoming a second,
 * stricter rule for the same reach.
 *
 * An earlier second caller was tried and removed (EXP-7c/7d, 2026-09-21):
 * adding a tool's COMPANION when it runs. Its "already present" check was
 * keyed on the executable map, which then held every tool, so it never
 * registered anything. Presence here is the op's schema set — `toolMap` IS
 * the schema set since the dispatcher builds it from the op's tools.
 *
 * Split out of chat-tool-dispatcher.ts when the companion path landed.
 */
import type { ToolDefinition } from "../types.js";
import type { CallContext } from "../tool-execution/context.js";
import { unifiedRegistry } from "../tools/registry.js";
import { toolSearchResultNames } from "../tools/tool-search-result.js";
import { registerToolsForOp } from "./runtime.js";
import { isDeniedForDelegatedWorker, type DelegatedBelt } from "../ops/tools/delegated-toolset.js";
import { readOp } from "../ops/op-store.js";
import { deniedInContext, hiddenForSession } from "../tool-registry.js";
import { outsideWorkerToolLimit } from "../session/policy.js";
import { executionSessionOf } from "./delegated-session-lineage.js";
import { createLogger } from "../logger.js";

const logger = createLogger("canonical-loop.tool-augmentation");

/** What a delegated caller may load, read from its op record (durable, so the
 *  answer is the same at augmentation as at spawn): a spawned agent (the
 *  agent lane) is BOUNDED — its template's allow-list is its whole surface,
 *  resolved in full when it started, so nothing is added but the tools its
 *  op names as its reach (a worker kind's, routing.toolReach); a delegated
 *  worker (the other lanes) widens freely except for its belt's denylist.
 *  `runsAs`: the session its calls run in, where a worker's limits are. */
type CallerReach =
  | { bounded: true; reach: ReadonlySet<string>; sessionId: string | undefined; runsAs: string | undefined }
  | { bounded: false; belt: DelegatedBelt | undefined; sessionId: string | undefined; runsAs: string | undefined };

function reachOf(opId: string, callContext: CallContext | undefined): CallerReach {
  const op = readOp(opId);
  const runsAs = op ? executionSessionOf(op) : undefined;
  if (callContext !== "delegated") return { bounded: false, belt: undefined, sessionId: op?.sessionId, runsAs };
  const routing = op?.contextPack?.routing;
  if (op?.lane === "agent") {
    // A build's chunk worker is the one agent-lane run that widens: it holds
    // what a build-lane worker with its work root may, by the same denylist.
    // Bounded to its small kit, a worker told to test on the phone was refused
    // the phone tool and drove adb through the shell (2026-11-26).
    if (routing?.buildWorker && routing.workRoot) return { bounded: false, belt: { lane: "build", workRoot: routing.workRoot, buildWorker: true }, sessionId: op.sessionId, runsAs };
    return { bounded: true, reach: new Set(routing?.toolReach ?? []), sessionId: op.sessionId, runsAs };
  }
  return { bounded: false, belt: op ? { lane: op.lane, workRoot: routing?.workRoot } : undefined, sessionId: op?.sessionId, runsAs };
}

/** A registered tool this caller may not load: outside a bounded run's
 *  allow-list, on a delegated worker's denylist, kept out of the op's session
 *  (an in-editor chat does not spawn or steer workers), outside the tool limit
 *  of the job the caller works for, or refused in this
 *  call context by its own row (a scheduled job does not schedule jobs). */
function deniedForCaller(name: string, callContext: CallContext | undefined, reach: CallerReach): boolean {
  if (reach.bounded && !reach.reach.has(name)) return true;
  if (hiddenForSession(name, reach.sessionId)) return true;
  if (reach.runsAs && outsideWorkerToolLimit(reach.runsAs, name)) return true;
  if (callContext && deniedInContext(name, callContext)) return true;
  return !reach.bounded && callContext === "delegated" && isDeniedForDelegatedWorker(name, reach.belt);
}

/** Whether a call to `name` would run for this op: the tool is already offered, or it
 *  is registered and the caller may load it by name (the rule `admit` applies). Read
 *  only. Refusal hints use it so they never send the model to a tool it can't call. */
export function canCallByName(
  name: string,
  opId: string | undefined,
  toolMap: ReadonlyMap<string, ToolDefinition>,
  callContext: CallContext | undefined,
): boolean {
  if (toolMap.has(name)) return true;
  if (!opId || !unifiedRegistry.get(name)) return false;
  return !deniedForCaller(name, callContext, reachOf(opId, callContext));
}

/** The one admission path. Returns the tools newly added to `toolMap`. */
function admit(
  names: readonly string[],
  opId: string,
  toolMap: Map<string, ToolDefinition>,
  beforeRegister: ((tools: ToolDefinition[]) => void) | undefined,
  callContext: CallContext | undefined,
  via: string,
): ToolDefinition[] {
  const discovered: ToolDefinition[] = [];
  const reach = reachOf(opId, callContext);
  for (const name of names) {
    if (!name || toolMap.has(name) || discovered.some((t) => t.name === name)) continue;
    // The boundary holds at AUGMENTATION time, not just spawn time: a bounded
    // agent or a delegated worker must not search — or name — its way to a
    // tool it was not given.
    if (deniedForCaller(name, callContext, reach)) {
      logger.warn(`[augment] blocked tool '${name}' for ${reach.bounded ? "bounded agent" : callContext === "delegated" ? "delegated worker" : "this session"} op=${opId.slice(0, 12)} (${via})`);
      continue;
    }
    const tool = unifiedRegistry.get(name);
    if (!tool) continue;
    discovered.push(tool);
  }
  if (discovered.length === 0) return discovered;

  const augmentedTools = [...toolMap.values(), ...discovered];
  beforeRegister?.(augmentedTools);
  for (const tool of discovered) toolMap.set(tool.name, tool);
  registerToolsForOp(opId, augmentedTools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })));
  logger.info(`[augment] +${discovered.length} tool(s) for op=${opId.slice(0, 12)} (${via}): ${discovered.map((t) => t.name).join(", ")}`);
  return discovered;
}

/**
 * Parse tool_search's JSON output, look discovered tools up in the unified
 * registry, and union them into the op's executable + schema-visible tool
 * sets. Mutates `toolMap` in place and re-registers the op's tool list.
 * Idempotent — tools already present in toolMap are skipped.
 */
export function augmentFromToolSearch(
  content: string,
  opId: string,
  toolMap: Map<string, ToolDefinition>,
  beforeRegister?: (tools: ToolDefinition[]) => void,
  callContext?: CallContext,
): void {
  const names = toolSearchResultNames(content);
  admit(names, opId, toolMap, beforeRegister, callContext, "tool_search");
}

/**
 * The model called `name` and the op's schema does not carry it. Load it if
 * the registry knows it, exactly as a tool_search hit would be loaded; the
 * caller then dispatches the call normally. Returns true when the tool was
 * added — false for an unknown, denied, or already-present name, in which
 * case the call proceeds to the ordinary unknown-tool corrective.
 */
export function augmentByName(
  name: string,
  opId: string,
  toolMap: Map<string, ToolDefinition>,
  beforeRegister?: (tools: ToolDefinition[]) => void,
  callContext?: CallContext,
): boolean {
  return admit([name], opId, toolMap, beforeRegister, callContext, "by name").length > 0;
}
