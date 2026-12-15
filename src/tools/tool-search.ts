import type { Audience, ToolDefinition, ToolResult } from "../types.js";
import { UnifiedToolRegistry } from "./registry.js";
import { formatToolSearchResult } from "./tool-search-result.js";
import { selectTools } from "./tool-kits.js";
import { hiddenForSession, policyRowOf } from "../tool-registry.js";
import { detectInjection, injectionFinding } from "../sanitize.js";

/**
 * Canonical per-request tool resolver.
 *
 * One function that reads each tool's `audiences` field. Audience mapping
 * lives in src/tools/audience-map.ts.
 *
 * Behavior is keyed on audience:
 *  - "main-chat":     eager set for main-chat + keyword routing + literal-call detection
 *  - "spawned-agent": fixed eager set, no message inspection
 *  - "operator":      fixed eager set, no message inspection, no identity-tool intersection
 *
 * Deterministic for a given (registry, request) pair. The only non-pure step is
 * the availability gate below: a tool may declare an `available()` predicate
 * that inspects live machine state (see isToolAvailable).
 *
 * WHERE THE AVAILABILITY GATE DOES *NOT* RUN — read this before assuming it is
 * universal. Three production paths reach the model without passing through
 * resolveToolsForRequest()/filterAvailableTools(), all of them fail-OPEN and all
 * of them unchanged from before the gate existed:
 *
 *  1. The bridge channels. selectTools() in
 *     src/agent-request/prepare-request/tool-selection.ts takes
 *     `if (isBridge) tools = input.bridgeTools` and never calls this resolver,
 *     so a Telegram/WhatsApp turn ships its bridge tool set ungated.
 *  2. Post-gate re-derivation on the chat path. That same function re-derives
 *     its result from the RAW `allAgentTools` after the gate has run (the RAG
 *     union, the provider tool cap, the tool_search re-add, the product-build
 *     route), so an unavailable tool can be added back into the schema.
 *  3. Keyword search. UnifiedToolRegistry.search() — the body of the
 *     `tool_search` tool below — scores the whole store, so a hidden tool
 *     remains findable by name. That one is the deliberate recovery path; see
 *     the docstring on search() in src/tools/registry.ts.
 *
 * In every case the model gets a tool that cannot work and receives that tool's
 * own explicit error, which is strictly better than the failure this mechanism
 * exists to prevent (a tool that works being silently invisible). Narrowing any
 * of them would turn a fail-open path fail-closed and is a separate decision,
 * not a bug fix.
 */

export interface ResolveRequest {
  audience: Audience;
  /** User message text. Only used when audience === "main-chat". */
  message?: string;
  /** Optional per-template tool restriction. Intersected as final pass for
   *  spawned-agent audience; an entry ending in `*` matches by prefix
   *  (allowedToolMatcher). Always-on helpers (issue_*, agent_whoami,
   *  agent_team_list, agent_wakeup, task_* planning tools) are preserved
   *  regardless of the allow-list — see ALWAYS_ON_TOOLS. */
  templateAllowedTools?: string[];
  /** A run the harness starts for one job and ends with that job's report (a
   *  build's worker or reviewer): it is on no team, so its allow-list plus the
   *  step tools is its whole surface (JOB_RUN_TOOLS). */
  jobRun?: boolean;
  /** Optional keyword router. Lets the caller (tool-filter.ts) inject the
   *  TOOL_KEYWORD_MAP without forcing the resolver to import it. Only used
   *  for main-chat. */
  keywordRouter?: (message: string, allTools: ToolDefinition[]) => Set<string>;
  /** Optional literal-tool-call detector. Same injection pattern as
   *  keywordRouter. Only used for main-chat. */
  literalCallDetector?: (message: string, allTools: ToolDefinition[]) => Set<string>;
}

// How an agent coordinates with its team: the issue tracker, its team, the
// shared project brief every agent on a project can read and update, and the
// task tools (the open-steps completion gate in canonical-loop seeds and
// enforces a step plan on every worker run, so they ride along regardless of
// how narrow the template's allow-list is; they mutate nothing but
// ~/.lax/tasks.json, not a capability escalation).
const ALWAYS_ON_TOOLS: ReadonlySet<string> = new Set(selectTools({
  tags: ["issues", "team", "project-brief", "tasks"],
  except: { agent_escalate: "reaches a person (the manager or the user's inbox), so a template grants it" },
}));

// What a job run keeps of the always-on set: the step list, which the
// open-steps gate seeds on every worker run. It has no issue tracker, team or
// project brief to coordinate through, and three days of build workers and
// reviewers never called one of those eleven tools while every model call
// carried their schemas. wrap_up is out because it ends the run: a worker that
// closed with it had delivered no report (twice, 2026-11-26 to 11-28).
const JOB_RUN_TOOLS: ReadonlySet<string> = new Set(selectTools({
  tags: ["tasks"],
  except: { wrap_up: "ends the run, and a job run ends with its report tool" },
}));

/**
 * Availability gate for one tool. See ToolDefinition.available in src/types.ts.
 *
 * Every branch that isn't an explicit `false` from a predicate that ran cleanly
 * returns TRUE. Absent predicate → available. Predicate throws → available (and
 * the throw is contained here, so one bad predicate can't take down tool
 * resolution for every other tool). Non-boolean return → available.
 *
 * tool_search and ALWAYS_ON_TOOLS are checked BEFORE the predicate and can
 * never be hidden: tool_search is the escape hatch by which the model reaches a
 * deferred tool, and the always-on identity/coordination helpers are how a
 * spawned agent reports back. Losing either is unrecoverable at runtime.
 */
export function isToolAvailable(tool: ToolDefinition): boolean {
  if (tool.name === "tool_search" || ALWAYS_ON_TOOLS.has(tool.name)) return true;
  if (!tool.available) return true;
  try {
    return tool.available() !== false;
  } catch {
    return true;
  }
}

/**
 * Drop tools whose availability predicate says they cannot work right now.
 * Shared by the request seam below and the deferred-tool manifest inputs
 * (build-system-prompt.ts) so a hidden tool can't reappear by name there.
 *
 * Cost, measured rather than assumed: a full pass over the real 84-tool
 * catalog is 0.62ms on this box, dominated by the three email predicates'
 * getSmtp/ImapConfig() reads of ~/.lax/email.json (~18µs per readFileSync,
 * several per call). Two passes per turn (resolver + manifest) ≈ 1.2ms against
 * a multi-second model call. DELIBERATELY NOT CACHED: a TTL cache would buy
 * back a fraction of a millisecond and pay for it with a window where a tool
 * the user just configured is still hidden — which is the exact invisible
 * failure this whole mechanism exists to prevent. If a future predicate is
 * genuinely expensive (network, spawn), it should memoize inside itself.
 */
export function filterAvailableTools(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.filter(isToolAvailable);
}

/** The tools a prompt may name in this session: available here, and not kept
 *  out of the session (hiddenForSession), since tool_search would refuse to
 *  load one there. The tool nudges and the deferred-tool manifest read it,
 *  typed and spoken alike. */
export function toolsNameableInSession(tools: ToolDefinition[], sessionId: string | undefined): ToolDefinition[] {
  return filterAvailableTools(tools).filter((t) => !hiddenForSession(t.name, sessionId));
}

export function resolveToolsForRequest(
  req: ResolveRequest,
  catalog: ToolDefinition[],
): ToolDefinition[] {
  // Availability gate runs first, for every audience — so a tool that can't
  // work never consumes a scarce slot in what THIS function returns. Fail-open
  // per tool (isToolAvailable). It is not a guarantee about the final schema:
  // selectTools() re-derives from the raw catalog downstream of here. See the
  // module docstring above for the three paths the gate does not cover.
  const all = filterAvailableTools(catalog);

  // Main-chat is the only audience that inspects the message.
  if (req.audience === "main-chat") {
    return resolveMainChat(req, all);
  }

  // Non-chat audiences: return everything tagged with this audience.
  let result = all.filter(t => t.audiences?.includes(req.audience));

  // Spawned-agent: the per-template allow-list defines the surface, and the
  // identity/coordination helpers (agent_whoami, issue_*, etc.) are always
  // included. Resolve from the full set — identity and most template tools
  // carry no spawned-agent audience tag, so filtering the audience-gated
  // subset would drop them and the agent would get neither.
  if (req.audience === "spawned-agent" && req.templateAllowedTools && req.templateAllowedTools.length > 0) {
    const allowed = allowedToolMatcher(req.templateAllowedTools);
    const always = req.jobRun ? JOB_RUN_TOOLS : ALWAYS_ON_TOOLS;
    result = all.filter(t => allowed(t.name) || always.has(t.name));
  }

  return result;
}

/** Does a tool name match an allow-list? An entry ending in `*` matches by
 *  prefix, so one entry (`mcp_slack_*`) admits every tool of one MCP server
 *  without naming tools that only exist once the server is connected. */
export function allowedToolMatcher(allowed: readonly string[]): (name: string) => boolean {
  const exact = new Set(allowed.filter((entry) => !entry.endsWith("*")));
  const prefixes = allowed.filter((entry) => entry.endsWith("*")).map((entry) => entry.slice(0, -1));
  return (name) => exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix));
}

function resolveMainChat(req: ResolveRequest, all: ToolDefinition[]): ToolDefinition[] {
  const msg = req.message ?? "";
  const literalCalls = req.literalCallDetector
    ? req.literalCallDetector(msg, all)
    : new Set<string>();
  const keyworded = req.keywordRouter
    ? req.keywordRouter(msg, all)
    : new Set<string>();

  const included = new Set<string>();
  for (const t of all) {
    if (t.audiences?.includes("main-chat")) included.add(t.name);
  }
  for (const name of literalCalls) included.add(name);
  for (const name of keyworded) included.add(name);

  const prioritized = new Set([...literalCalls, ...keyworded]);
  return [
    ...all.filter(t => prioritized.has(t.name)),
    ...all.filter(t => included.has(t.name) && !prioritized.has(t.name)),
  ];
}

export const toolSearchEnhancements = {
  category: "system" as const,
  tags: ["search", "find", "tool", "discover"],
  readOnly: true,
  concurrencySafe: true,
  defer: false,
};

/**
 * Backwards-compatible alias. Real implementation lives in
 * src/tools/registry.ts as UnifiedToolRegistry. Existing call sites that
 * import { ToolRegistry } from "./tool-search.js" continue to work and
 * delegate to the same store.
 */
export { UnifiedToolRegistry as ToolRegistry } from "./registry.js";
export { unifiedRegistry } from "./registry.js";

/**
 * What the injection screen finds in the descriptions written off this
 * computer (a connected MCP server's tools, which have no policy row). LAX's
 * own descriptions are not screened: list_secrets' "Does NOT reveal secret
 * values" read as a credential-dump request, the result came back marked as
 * planted text, and a model took the shell it had just loaded for
 * unavailable (2026-12-14). Reported on the result so the pipeline's screen
 * (tool-execution/injection-exposure.ts) takes this verdict instead of
 * re-reading the whole result; a finding is left unset so it screens the
 * result itself and adds its note.
 */
function outsideTextFinding(matches: ReadonlyArray<{ name: string; description: string }>): { score: number; labels: string[] } | undefined {
  const outside = matches.filter((t) => policyRowOf(t.name) === undefined);
  return injectionFinding(outside.flatMap((t) => detectInjection(`${t.name} ${t.description}`))) ? undefined : { score: 0, labels: [] };
}

export function createToolSearchTool(registry: UnifiedToolRegistry): ToolDefinition {
  return {
    name: "tool_search",
    description:
      "Load tools you don't have yet. Give exact names to load just those " +
      "(\"gmail_read\" or \"gmail_read, gmail_send\"), or keywords to load the " +
      "best matches. Loaded tools are callable on your next step.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Exact tool names (comma-separated), or keywords to match against names, tags and descriptions",
        },
        max_results: {
          type: "number",
          description: "Maximum results to return (default 5)",
        },
      },
      required: ["query"],
    },
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const query = String(args.query ?? "");
      const max = typeof args.max_results === "number" ? args.max_results : 5;
      const matches = registry.search(query, max);

      if (matches.length === 0) {
        return { content: "No tools matched the query." };
      }

      // Names and descriptions only. Each tool found is loaded, and the model gets
      // its schema from the load itself (the next request's tool list, or a
      // provider's inline reference: anthropic-client/deferred-tools.ts), so a
      // copy of every schema here would be the same tokens twice — and this
      // result is never pruned (context-manager/prune-tool-results.ts).
      return { content: formatToolSearchResult(matches), metadata: { injection: outsideTextFinding(matches) } };
    },
  };
}
