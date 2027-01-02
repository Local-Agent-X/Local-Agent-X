import { EventBus } from "../event-bus.js";
import type { ToolDefinition, ToolResult } from "../types.js";

import { Handler } from "./handler.js";
import { describeAgentModel } from "./handler-status.js";
import type { FieldAgentStatus } from "./handler-types.js";
import { looserThereRefusal } from "../autonomy/chat-profile.js";
import { delegatingStarter, delegationFrom } from "../ops/delegation.js";
import { operationIdOf, sessionIdOf } from "../tool-execution/internal-args.js";

function ok(content: string): ToolResult {
  return { content };
}

function err(content: string): ToolResult {
  return { content, isError: true };
}

const LISTED_TASK_MAX = 160;

/** A run's task on one line of the list of runs: its start, since the agent
 *  reading the list wrote the task. Three scouts' briefs, whole, made a list
 *  of three runs 14,000 characters long (2026-12-23). */
function listedTask(task: string): string {
  const line = task.replace(/\s+/g, " ").trim();
  return line.length > LISTED_TASK_MAX ? `${line.slice(0, LISTED_TASK_MAX)}…` : line;
}

/** Who started the work a call that puts words into another run belongs to:
 *  someone else's words make that run theirs (Handler.takeWordsFrom). */
function wordsFrom(args: Record<string, unknown>) {
  return delegatingStarter(sessionIdOf(args) ?? "", operationIdOf(args));
}

/** Why a run of another chat's takes no words from this call: it may do more there
 *  without asking than here. A finished one would go on for the chat it reported to. */
function looserRun(runId: string, args: Record<string, unknown>): string | undefined {
  const run = Handler.getInstance().getAgentStatus(runId);
  if (Array.isArray(run)) return undefined;
  const ended = run.status === "succeeded" || run.status === "failed";
  return looserThereRefusal(sessionIdOf(args), ended && run.parentSessionId ? run.parentSessionId : Handler.getInstance().sessionOfRun(runId));
}

/** A message to a worker that has finished: it goes on in the same
 *  conversation, as a Claude Code worker does (agents/worker-follow-up.ts).
 *  Null for a run still going, or not a worker kind's. */
async function followUpIfFinished(runId: string, message: string, args: Record<string, unknown>): Promise<ToolResult | null> {
  const status = Handler.getInstance().getAgentStatus(runId);
  if (Array.isArray(status) || (status.status !== "succeeded" && status.status !== "failed")) return null;
  const [{ followUpFinishedWorker }, { invokeWorkerKind, workerKindRefusal }] = await Promise.all([
    import("../agents/worker-follow-up.js"), import("../agents/worker-kinds.js"),
  ]);
  const followed = await followUpFinishedWorker(runId, message, delegationFrom(sessionIdOf(args) ?? "", operationIdOf(args)), invokeWorkerKind, workerKindRefusal);
  if (!followed) return null;
  if ("refused" in followed) return err(followed.refused);
  return ok(`Run ${runId} had finished; it goes on with your message and everything it did before, as run ${followed.ref.runId}. You are woken with its report.`);
}

/** What agent_status tells the model it is for. */
const AGENT_STATUS_DESCRIPTION =
  "Check the runtime status of a SPAWNED agent run by its run_id " +
  "(the value agent_spawn returned): what it is doing, and the model " +
  "it is actually running on. Omit run_id to list every " +
  "currently-running agent run. NOT for checking whether an agent " +
  "role exists in the catalog (use agent_list for that). NOT for " +
  "discovering available roles (also agent_list). If you haven't " +
  "called agent_spawn yet, there's nothing for this tool to report.";

/** What agent_status answers: one run in full, or every running one a line each. */
function statusText(result: FieldAgentStatus | FieldAgentStatus[]): string {
  if (Array.isArray(result)) {
    if (result.length === 0) return "No active agents.";
    return result.map(
      (s) =>
        `${s.id} [${s.role}] "${s.name}" - ${s.status}` +
        ` | Model: ${describeAgentModel(s)}` +
        (s.currentTask ? ` | Task: ${listedTask(s.currentTask)}` : "") +
        ` | ${s.outputLines} lines | ${(s.elapsed / 1000).toFixed(1)}s` +
        (s.now ? ` | Now: ${s.now}` : ""),
    ).join("\n");
  }
  const s = result;
  return (
    `ID: ${s.id}\n` +
    `Name: ${s.name}\n` +
    `Role: ${s.role}\n` +
    `Status: ${s.status}\n` +
    `Model: ${describeAgentModel(s)}\n` +
    `Task: ${s.currentTask ?? "(none)"}\n` +
    `Progress: ${s.progress}%\n` +
    `Output lines: ${s.outputLines}\n` +
    `Elapsed: ${(s.elapsed / 1000).toFixed(1)}s\n` +
    `Tokens used: ${s.tokensUsed}` +
    (s.now ? `\nNow: ${s.now}` : "")
  );
}

export function createHandlerTools(): ToolDefinition[] {
  return [
    {
      name: "agent_redirect",
      description: "Change a running agent's task or focus to a new instruction.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "ID of the agent to redirect" },
          instruction: { type: "string", description: "New instruction for the agent" },
        },
        required: ["agent_id", "instruction"],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          const looser = looserRun(String(args.agent_id), args);
          if (looser) return err(`Agent ${args.agent_id} was not redirected: ${looser}`);
          handler.redirectAgent(String(args.agent_id), String(args.instruction), wordsFrom(args));
          return ok(`Agent ${args.agent_id} redirected to: ${args.instruction}`);
        } catch (e) {
          return err(`Failed to redirect agent: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    },
    {
      name: "agent_pause",
      description: "Pause a running agent's execution. Takes effect at the agent's next turn boundary (its in-flight tool call finishes first); agent_resume continues it.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "ID of the agent to pause" },
        },
        required: ["agent_id"],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          handler.pauseAgent(String(args.agent_id));
          return ok(`Agent ${args.agent_id} paused.`);
        } catch (e) {
          return err(`Failed to pause agent: ${String(e)}`);
        }
      },
    },
    {
      name: "agent_resume",
      description: "Resume a paused agent's execution.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "ID of the agent to resume" },
        },
        required: ["agent_id"],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          handler.resumeAgent(String(args.agent_id));
          return ok(`Agent ${args.agent_id} resumed.`);
        } catch (e) {
          return err(`Failed to resume agent: ${String(e)}`);
        }
      },
    },
    {
      name: "agent_cancel",
      description: "Cancel a running agent and clean up its resources.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "ID of the agent to cancel" },
        },
        required: ["agent_id"],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          handler.cancelAgent(String(args.agent_id));
          return ok(`Agent ${args.agent_id} cancelled.`);
        } catch (e) {
          return err(`Failed to cancel agent: ${String(e)}`);
        }
      },
    },
    {
      name: "agent_status",
      description: AGENT_STATUS_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: "Run id returned by agent_spawn (looks like 'field-agent-...'). NOT a role slug like 'researcher' and NOT a catalog id like 'builtin-researcher'. Omit to list every active run.",
          },
        },
        required: [],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          const requestedId = args.agent_id ? String(args.agent_id) : undefined;
          // Catch the most common LLM mistake: passing a role slug or
          // catalog id where a run id was expected. Both look nothing
          // like the handler's spawn ids ("field-agent-..."). Loudly
          // redirect instead of returning a generic "not found."
          if (requestedId && !requestedId.startsWith("field-agent-") && !requestedId.startsWith("primal-agent-")) {
            return err(
              `"${requestedId}" doesn't look like a run id. agent_status takes the run_id ` +
              `that agent_spawn returned (starts with "field-agent-" or "primal-agent-"). ` +
              `If you wanted to see what AGENTS are available, call agent_list. ` +
              `If you haven't spawned anything yet, call agent_spawn first.`,
            );
          }
          return ok(statusText(handler.getAgentStatus(requestedId)));
        } catch (e) {
          return err(`Failed to get status: ${String(e)}`);
        }
      },
    },
    {
      name: "agent_output",
      description: "Get recent output from a specific agent: one line per tool it started, and once it has finished, its report in full as the last entry.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "ID of the agent" },
          tail: { type: "number", description: "Number of recent lines to return (default 50)" },
        },
        required: ["agent_id"],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          const output = handler.getAgentOutput(String(args.agent_id));
          const tail = args.tail ? Number(args.tail) : 50;
          const lines = output.slice(-tail);
          // Output lines only grow when a tool starts: say what it is doing now.
          const status = handler.getAgentStatus(String(args.agent_id));
          const now = !Array.isArray(status) && status.now ? `[now] ${status.now}` : "";
          if (lines.length === 0) return ok(now || "No output yet.");
          return ok(now ? `${lines.join("\n")}\n${now}` : lines.join("\n"));
        } catch (e) {
          return err(`Failed to get output: ${String(e)}`);
        }
      },
    },
    {
      name: "agent_message",
      description: "Send a message or instruction to an agent run. A running one reads it at its next turn. A finished worker (agent_spawn with kind) goes on with it as its next turn, with everything it read and did before, as a new run (its run_id comes back); you are woken with its report.",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "ID of the agent" },
          message: { type: "string", description: "Message to send" },
        },
        required: ["agent_id", "message"],
      },
      async execute(args) {
        try {
          const handler = Handler.getInstance();
          const looser = looserRun(String(args.agent_id), args);
          if (looser) return err(`Message not sent: ${looser}`);
          const resumed = await followUpIfFinished(String(args.agent_id), String(args.message), args);
          if (resumed) return resumed;
          handler.messageAgent(String(args.agent_id), String(args.message), wordsFrom(args));
          return ok(`Message sent to ${args.agent_id}.`);
        } catch (e) {
          return err(`Failed to message agent: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    },
  ];
}
