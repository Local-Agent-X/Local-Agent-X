/**
 * Tool surface for the canonical agent layer.
 *
 * Three primitives — the only way a delegating agent (main agent in
 * chat, CEO inside a project, any agent with delegation rights) talks
 * to the catalog and the runtime:
 *
 *   agent_list     - what agents I can delegate to (scope-filtered)
 *   agent_spawn    - invoke an agent from the catalog
 *   agent_create   - extend the catalog with a new agent definition
 *
 * agent_spawn's old ad-hoc shape ({name, role, systemPrompt, tools,
 * task}) is intentionally gone. Callers must reference a catalog entry
 * by id ("builtin-researcher", "tpl-...") or role slug ("researcher").
 * The "I just need an anonymous worker for one task" escape hatch is
 * killed by design — extend the catalog (or use the generic "worker"
 * role) instead. See docs/history/canonical-agent-design.md Q1.
 */

import { BRIEF_FIELD_PARAMETERS, briefFieldsFrom, composeBrief } from "./worker-brief.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import type { InvokeOpts, InvokeScope } from "./types.js";
import { AgentCatalog } from "./catalog.js";
import { invokeAgent, awaitAgentRunning, AgentNotFoundError, callerRunIdFromSession } from "./invoke.js";
import { allowedToolMatcher, resolveToolsForRequest } from "../tools/tool-search.js";
import { unifiedRegistry } from "../tools/registry.js";
import { taskNeedsArtifactEdit, canEditArtifacts, spawnMismatchMessage, namedToolsNote } from "./spawn-guard.js";
import { effortFromArg, modelPinFromArg } from "./spawn-model.js";
import { WHEN_DONE_PARAMETER, whenDoneFromArg, whenDoneLine } from "./spawn-when-done.js";
import type { WorkerKind } from "../tools/tool-kits.js";
import { REASONING_EFFORTS } from "../providers/reasoning-effort.js";
import { WHEN_TO_REVIEW, WORKER_KINDS, invokeWorkerKind, isWorkerKind, kindsThatCanCall, workerKindCanCall, workerKindDefinition, workerKindRefusal } from "./worker-kinds.js";
import { Handler } from "../agency/handler.js";
import { describeAgentModel } from "../agency/handler-status.js";
import { delegationFrom } from "../ops/delegation.js";
import { AgentTemplateStore } from "../agent-store/index.js";
import { operationIdOf, sessionIdOf } from "../tool-execution/internal-args.js";
import { workOfAgents } from "./agent-later-work.js";
// Loaded for its effect: it registers what a personal agent holds with the
// fence on a personal agent's chat (session/agent-binding.ts), in every process
// that builds the tool registry. Unregistered, such a chat reaches no tool.
import "./personal.js";
// Loaded for its effect too: it registers how a personal agent's run starts
// with the spawn door (invoke.ts), which otherwise refuses to run one.
import "./personal-runs.js";

/** What asking one of the user's personal agents means, as agent_list and
 *  agent_spawn tell the caller (personal-asks.ts is how it runs). */
const PERSONAL_AGENT_NOTE =
  "A personal agent is one of the user's own standing teammates. Asked with agent_spawn, it works in its OWN chat " +
  "(the user sees your request and its report there, and its name pulses in the sidebar under Agents while it works), " +
  "with its OWN tools, connectors and approval rules: it can only do what the user switched on for it, and anything it " +
  "would send, post, delete or change waits in the user's inbox for their yes unless they set it free for that. You cannot " +
  "change that, so never tell the user it will act straight away or skip a draft. Its answer comes back to you when it is " +
  "done; tell the user then what actually happened.";

function ok(content: string): ToolResult { return { content }; }
function err(content: string): ToolResult { return { content, isError: true }; }

/** What an agent creating an agent may grant it: any tool a spawned agent may
 *  hold, plus the caller's own. Undefined when the caller is the main chat
 *  (the human's own surface), which may grant anything. */
function grantableByCaller(sessionId: unknown): ((tool: string) => boolean) | undefined {
  const runId = callerRunIdFromSession(sessionId);
  if (!runId) return undefined;
  const spawnable = new Set(resolveToolsForRequest({ audience: "spawned-agent" }, unifiedRegistry.getAll()).map((t) => t.name));
  const status = Handler.getInstance().getAgentStatus(runId);
  const template = !Array.isArray(status) && status.templateId ? AgentTemplateStore.getInstance().get(status.templateId) : null;
  const own = allowedToolMatcher(template?.allowedTools ?? []);
  return (tool) => spawnable.has(tool) || own(tool) || (tool.endsWith("*") && template?.allowedTools.includes(tool) === true);
}

/** Whether the run about to start can call a tool: a worker kind's by its kit
 *  and reach, a team agent's by the surface its allow-list resolves to. */
function spawnedCanCall(kind: WorkerKind | undefined, allowedTools: string[]): (tool: string) => boolean {
  if (kind) return (tool) => workerKindCanCall(kind, tool);
  const surface = new Set(resolveToolsForRequest({ audience: "spawned-agent", templateAllowedTools: allowedTools }, unifiedRegistry.getAll()).map((t) => t.name));
  return (tool) => surface.has(tool);
}

function parseScope(args: Record<string, unknown>): InvokeScope | undefined {
  const projectId = args.project_id ?? args.projectId;
  return projectId ? { projectId: String(projectId) } : undefined;
}

/** What agent_spawn tells the model: how a worker reports back, the kinds,
 *  when the chat starts a review itself (worker-kinds.ts), and when to name
 *  an agent instead. */
const AGENT_SPAWN_DESCRIPTION =
  "Start a worker on a task. It runs in the background and reports back when done: a report reaches a " +
  "chat that is still working with its next tool results. For one that finishes after your turn has ended, " +
  "`when_done` decides: `wake_me` when you will act on its report (fix what it found, fit its part in, go on " +
  "with the request), and once every worker this chat started has finished the chat is woken with the reports " +
  "it has not read; `tell_user` when its report is the answer, which the user sees with no further call to you. " +
  "For a job, pass `kind`: research (finds things out on the web and in files, with sources; reads pages, " +
  "calls no API), code (changes a project in its own copy and tests it; needs work_dir; the one kind that can " +
  "load http_request), review (checks a change for what its " +
  "tests miss; changes nothing), read-only (reads files to answer; no web, no API). The harness decides what each kind holds. " +
  `${WHEN_TO_REVIEW} ` +
  "Pass `agent` instead only when the user names one of their agents or a team agent (an id like " +
  "'builtin-researcher' or 'tpl-...', or a role slug from agent_list). " +
  "Siblings: for a background task (one-off or a multi-step goal) with no specific agent, use `op_submit_async`.";

export function createAgentTools(): ToolDefinition[] {
  return [
    {
      name: "agent_list",
      compactDescription: "List the agents you can delegate to (name, role, id). Call before agent_spawn so you pick a real one.",
      description:
        "List the agents you can delegate to. Returns name, role, " +
        "description, and id for each agent on your roster. Use this " +
        "BEFORE agent_spawn so you pick a real catalog entry rather " +
        "than inventing a role. Optionally scope to a project's " +
        "roster via project_id.",
      parameters: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Optional project id to scope the catalog to that project's roster" },
        },
        required: [],
      },
      async execute(args) {
        const scope = parseScope(args);
        const defs = AgentCatalog.getInstance().list(scope);
        if (defs.length === 0) {
          return ok(scope
            ? `No agents on the roster for project ${scope.projectId}. Use agent_create to add one, or hire from the global catalog via the Agents page.`
            : `Catalog is empty.`);
        }
        // Display order: managers first (CEO and managerial roles drive
        // delegation hierarchies), specialists next (alphabetical by role),
        // generic Worker last. The catalog's underlying order is by
        // recency of update — that's wrong for a discovery list because
        // the most-recently-added agent (often the generic Worker or a
        // user-created template) gets surfaced ahead of every specialist
        // a human or LLM is actually looking for.
        const orderBucket = (role: string): number => {
          if (role === "ceo") return 0;
          if (role === "worker") return 2;
          return 1;
        };
        const sorted = [...defs].sort((a, b) => {
          const ab = orderBucket(a.role);
          const bb = orderBucket(b.role);
          if (ab !== bb) return ab - bb;
          return a.role.localeCompare(b.role);
        });
        const personal = (id: string) => !!AgentTemplateStore.getInstance().get(id)?.personal;
        const lines = sorted.map((d) => `${d.icon || "•"} ${d.name} (role: ${d.role}, id: ${d.id})${personal(d.id) ? " [the user's personal agent]" : ""} — ${d.description}`);
        const note = sorted.some((d) => personal(d.id)) ? `\n\n${PERSONAL_AGENT_NOTE}` : "";
        return ok(`${sorted.length} agent(s) available:\n\n${lines.join("\n")}${note}`);
      },
    },

    {
      name: "agent_spawn",
      compactDescription: "Start a worker on a task; it reports back when done.",
      description: AGENT_SPAWN_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...WORKER_KINDS], description: "Pass this, or agent." },
          agent: { type: "string", description: "Only an agent the user names: id or role slug." },
          task: { type: "string", description: "The goal: what the agent is to do. It cannot see this conversation, so say what it needs to know." },
          ...BRIEF_FIELD_PARAMETERS,
          project_id: { type: "string", description: "Optional project id: scopes the lookup and the project's tool gating" },
          name_override: { type: "string", description: "Optional run-specific display name" },
          work_dir: {
            type: "string",
            description:
              "The folder this task works in: the project or repo it is about (absolute path), or a new folder " +
              "name to create under the workspace. Pass it whenever the agent will change files or run commands " +
              "there. A git repo is isolated automatically: the agent works in its own worktree and the changes " +
              "merge back when it finishes.",
          },
          touches: {
            type: "array", items: { type: "string" },
            description: "Files or folders (relative to work_dir) this agent will change. Claimed for it from the start, so other agents working in the project are told who is on them.",
          },
          continue_branch: {
            type: "string",
            description: "A stopped worker's kept branch (agent/<id>): this worker starts from its commits. Same work_dir as before.",
          },
          model: {
            type: "string",
            description: "The model this run uses, as `provider/model` (e.g. `xai/grok-4.3`, `anthropic/claude-opus-5-5`). Leave it off to use the agent's own default. Use it when the user asked for a particular model on this task.",
          },
          effort: {
            type: "string", enum: [...REASONING_EFFORTS],
            description: "How hard this run thinks. Leave it off: the run thinks at this chat's level. Set it only when the user asked for another level on this task.",
          },
          when_done: WHEN_DONE_PARAMETER,
        },
        required: ["task", "when_done"],
      },
      // A worker works for this chat; one of the user's own agents by its own permissions.
      runsUnder: (args) => (args.agent ? workOfAgents([AgentCatalog.getInstance().get(String(args.agent), parseScope(args))?.id ?? args.agent]) : []),
      async execute(args) {
        try {
          const kind = args.kind;
          if (kind !== undefined && !isWorkerKind(kind)) return err(`kind must be one of: ${WORKER_KINDS.join(", ")}.`);
          if (kind && args.agent) return err("Pass kind or agent, not both.");
          if (!kind && !args.agent) return err("Pass kind (research, code, review or read-only) for a job, or agent for an agent the user named.");
          const sessionFromArgs = sessionIdOf(args);
          const scope = parseScope(args);
          // The goal, with what done looks like, what is ruled out and what to
          // report when given (worker-brief.ts).
          const task = composeBrief(briefFieldsFrom(args, String(args.task)));
          const picked = modelPinFromArg(args.model);
          if (picked && "error" in picked) return err(picked.error);
          const level = effortFromArg(args.effort);
          if (level && "error" in level) return err(level.error);
          const after = whenDoneFromArg(args.when_done);
          if ("error" in after) return err(after.error);
          // Router-correctness guard: a task that needs an existing artifact
          // edited must go to a worker that can locate + edit one in the run
          // this spawn creates — a delegated run (server/handler-events.ts),
          // where a shell call is parked unless the sandbox confines it. The
          // error names capable agents so the caller re-routes — it never
          // discourages delegating itself (always-delegate modes depend on
          // this distinction). See spawn-guard.ts.
          const def = kind ? workerKindDefinition(kind) : AgentCatalog.getInstance().get(String(args.agent), scope);
          if (def && taskNeedsArtifactEdit(task) && !canEditArtifacts(def.allowedTools, "delegated")) {
            const capable = kind
              ? [workerKindDefinition("code")]
              : AgentCatalog.getInstance().list(scope).filter((d) => canEditArtifacts(d.allowedTools, "delegated"));
            return err(spawnMismatchMessage(def.role, def.allowedTools, capable));
          }
          const opts: InvokeOpts = {
            parentSessionId: sessionFromArgs,
            reportsToSpawner: after.whenDone === "wake_me",
            scope,
            nameOverride: args.name_override ? String(args.name_override) : undefined,
            workDir: typeof args.work_dir === "string" && args.work_dir.trim() ? args.work_dir : undefined,
            touches: Array.isArray(args.touches) ? args.touches.filter((p): p is string => typeof p === "string") : undefined,
            continueBranch: typeof args.continue_branch === "string" && args.continue_branch.trim() ? args.continue_branch : undefined,
            ...(picked ? { modelOverride: picked.pin } : {}),
            ...(level ? { effortOverride: level.effort } : {}),
          };
          // The task is this agent's words, not the user's: the run inherits
          // the user's bans from the op calling us instead.
          const delegation = delegationFrom(sessionFromArgs ?? "", operationIdOf(args));
          const refusal = kind ? workerKindRefusal(kind, opts) : null;
          if (refusal) return err(refusal);
          const ref = kind
            ? invokeWorkerKind(kind, task, { ...opts, delegation })
            : invokeAgent(String(args.agent), task, { ...opts, delegation });
          // Lifecycle verification: invokeAgent void-fires runAgentViaDriver.
          // A crash during driver init (provider misconfig, missing
          // credentials, malformed system prompt) flips the FieldAgent to
          // status="failed" via finalizeExternalRun but never surfaced to
          // the caller before this check. Watch for the failure within 5s;
          // success path is unchanged.
          const reached = await awaitAgentRunning(ref.runId, 5000);
          if (!reached.running) {
            return err(`Agent spawn did not reach running state: ${reached.reason}`);
          }
          // One of the user's personal agents was asked, not a worker spawned:
          // say what that means, so nobody is promised what will not happen.
          if (AgentTemplateStore.getInstance().get(ref.definition.id)?.personal) {
            return ok(`Asked ${ref.definition.name} (run ${ref.runId}).\n\n${PERSONAL_AGENT_NOTE}`);
          }
          const status = Handler.getInstance().getAgentStatus(ref.runId);
          if (Array.isArray(status)) return ok(`Agent spawned: ${ref.runId}`);
          return ok(
            `Agent spawned: ${ref.runId}\n` +
            `Name: ${status.name}\n` +
            `Role: ${ref.definition.role} (id: ${ref.definition.id})\n` +
            `Model: ${describeAgentModel(status)}\n` +
            `Task: ${status.currentTask}\n` +
            `Status: ${status.status}\n` +
            whenDoneLine(after.whenDone) +
            namedToolsNote(task, spawnedCanCall(kind, def?.allowedTools ?? []), kindsThatCanCall),
          );
        } catch (e) {
          if (e instanceof AgentNotFoundError) return err(e.message);
          return err(`Failed to spawn agent: ${String(e)}`);
        }
      },
    },

    {
      name: "agent_create",
      description:
        "Add a new agent to the catalog. Use this when no existing " +
        "agent fits a recurring need (do NOT create one-offs — for " +
        "throwaway tasks, use the generic 'worker' role). The new " +
        "agent appears in the catalog and is invocable via " +
        "agent_spawn. Required: name, role, system_prompt, " +
        "allowed_tools. The user can see, edit, or trash any " +
        "agent you create. It does NOT make a personal agent (a standing " +
        "teammate with its own chat in the sidebar and on the Agents page): " +
        "when the user asks for an agent of their own, use agent_new; " +
        "agent_change changes one that exists.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Display name (e.g. 'Compliance Reviewer')" },
          role: { type: "string", description: "Lowercase role slug (e.g. 'compliance-reviewer')" },
          system_prompt: { type: "string", description: "The agent's load-bearing instructions" },
          allowed_tools: { type: "array", items: { type: "string" }, description: "Tool names this agent may call; `mcp_<server>_*` names every tool of one MCP server" },
          description: { type: "string", description: "One-line description for pickers and lists" },
          icon: { type: "string", description: "Optional emoji or short icon" },
        },
        required: ["name", "role", "system_prompt", "allowed_tools"],
      },
      async execute(args) {
        try {
          const requested = Array.isArray(args.allowed_tools) ? args.allowed_tools.map(String) : [];
          if (requested.length === 0) return err(`allowed_tools must be a non-empty list of tool names.`);
          // A name no tool answers to is a tool the agent silently lacks (the
          // roles once listed slack_send and browser_navigate); refuse it here,
          // where the author can fix it. A `*` entry names an MCP server's
          // tools, which exist only once the server is connected.
          const unknown = requested.filter((t) => !t.endsWith("*") && !unifiedRegistry.get(t));
          if (unknown.length > 0) return err(`Not tools: ${unknown.join(", ")}. Name registered tools (agent_list shows what each agent holds), or an MCP server's tools as mcp_<server>_*.`);
          // An agent may give an agent it creates any tool a spawned agent may
          // hold, plus any it holds itself — never a main-chat-only tool.
          const grantable = grantableByCaller(sessionIdOf(args));
          const refused = grantable ? requested.filter((t) => !grantable(t)) : [];
          const tools = requested.filter((t) => !refused.includes(t));
          if (tools.length === 0) return err(`None of those tools can be granted by an agent: ${refused.join(", ")}.`);
          const name = String(args.name).trim();
          const store = AgentTemplateStore.getInstance();
          const existing = store.findByName(name);
          if (existing) {
            return ok(
              `Agent '${existing.name}' already exists (id: ${existing.id}, role: ${existing.role}). ` +
              `Nothing was created. To spawn an instance use agent_spawn with template_id=${existing.id}. ` +
              `If you intended a distinct agent, retry with a different name.`,
            );
          }
          const template = store.create({
            name,
            role: String(args.role),
            systemPrompt: String(args.system_prompt),
            allowedTools: tools,
            description: String(args.description || `Agent for role ${args.role}`),
            icon: args.icon ? String(args.icon) : undefined,
          });
          return ok(
            `Created agent: ${template.name} (id: ${template.id}, role: ${template.role}).\n` +
            `Available via agent_spawn. Tools: ${template.allowedTools.join(", ")}.` +
            (refused.length > 0 ? `\nNot granted (an agent cannot give these): ${refused.join(", ")}.` : "") +
            // It is saved for good on this computer: the user is told where, so a role never appears unexplained.
            `\nTell the user it is saved as a role on this computer: it is under Roles for hand-offs on the Agents page, ` +
            "where they can edit or delete it, and New agent can start one of their own agents from it.",
          );
        } catch (e) {
          return err(`Failed to create agent: ${String(e)}`);
        }
      },
    },
  ];
}
