/**
 * Everything one personal agent did, as a timeline, and any one entry of it
 * step by step: what the agent had just read, what it did, whether the call
 * ran, was refused or is waiting for the user, and what the agent said about
 * why. For finding where a run went wrong and why.
 *
 * Nothing new is written for this. An entry is a background run of the agent
 * (agent-store/run-store.ts) or a turn of its standing chat that used a tool
 * (the chat's action log, ops/action-ledger.ts). Its steps are read from the
 * op's own message log (canonical-loop/public/op-steps.ts), the durable record
 * every op already keeps and that agent ops are never pruned from. Watching a
 * run again never runs anything.
 */
import { AgentRunStore, AgentTemplateStore, type AgentRun } from "../agent-store/index.js";
import { readOpSteps, type OpReplay } from "../canonical-loop/public/op-steps.js";
import { readSessionActions, type ActionLedgerEntry } from "../ops/action-ledger.js";
import { agentBindings } from "../session/agent-binding.js";
import { isPersonalAgent } from "./personal.js";
import { runSessionOf } from "./personal-runs.js";

export interface ActivityEntry {
  /** `run:<runId>` for a background run, `chat:<opId>` for a turn of its chat. */
  id: string;
  kind: "run" | "chat";
  /** The run's name ("Steve · Email"), or what the chat turn was asked. */
  title: string;
  /** When it started, epoch ms. */
  at: number;
  status: AgentRun["status"] | "done";
  /** Tool calls it made. */
  actions: number;
  /** Of those, how many were refused or are waiting for the user. */
  held: number;
}

const HELD = new Set(["blocked", "declined"]);
const CHAT_TURNS_READ = 400;
const RUNS_READ = 500;

function tally(entries: readonly ActionLedgerEntry[]): { actions: number; held: number } {
  const statuses = entries.flatMap((entry) => entry.actions.map((action) => action.status));
  return { actions: statuses.length, held: statuses.filter((status) => HELD.has(status)).length };
}

/** The op a run ran as: recorded on the run, or read from its action log. */
function opOfRun(run: AgentRun): string | undefined {
  return run.opId ?? readSessionActions(runSessionOf(run.id), { limit: 1 })[0]?.opId;
}

function runEntries(agentId: string, runs: AgentRunStore): ActivityEntry[] {
  return runs.list({ limit: RUNS_READ }).runs
    .filter((run) => run.templateId === agentId)
    .map((run) => ({ id: `run:${run.id}`, kind: "run" as const, title: run.name, at: run.startedAt, status: run.status, ...tally(readSessionActions(runSessionOf(run.id))) }));
}

/** The chat's turns that used a tool, one entry per op. */
function chatEntries(chatId: string): ActivityEntry[] {
  const byOp = new Map<string, ActionLedgerEntry[]>();
  for (const entry of readSessionActions(chatId, { limit: CHAT_TURNS_READ })) {
    byOp.set(entry.opId, [...(byOp.get(entry.opId) ?? []), entry]);
  }
  return [...byOp.entries()]
    .map(([opId, entries]) => ({ id: `chat:${opId}`, kind: "chat" as const, title: entries[0].task || "In its chat", at: Date.parse(entries[0].ts), status: "done" as const, ...tally(entries) }))
    .filter((entry) => entry.actions > 0);
}

/** One agent's timeline, newest first. Empty for an agent that is not a personal agent. */
export function listAgentActivity(agentId: string, limit = 100, runs = AgentRunStore.getInstance()): ActivityEntry[] {
  if (!isPersonalAgent(AgentTemplateStore.getInstance().get(agentId))) return [];
  const chatId = agentBindings().chatOf(agentId);
  return [...runEntries(agentId, runs), ...(chatId ? chatEntries(chatId) : [])]
    .sort((a, b) => b.at - a.at)
    .slice(0, limit);
}

/**
 * One entry of an agent's timeline, step by step; null when the entry is not
 * this agent's or has no record. The check is on the record, never on the id's
 * say-so: a run must be this agent's, a chat turn must be in its chat's log.
 */
export function replayAgentActivity(agentId: string, entryId: string, runs = AgentRunStore.getInstance()): (OpReplay & { entry: ActivityEntry }) | null {
  const entry = listAgentActivity(agentId, Number.MAX_SAFE_INTEGER, runs).find((candidate) => candidate.id === entryId);
  if (!entry) return null;
  const run = entry.kind === "run" ? runs.get(entryId.slice("run:".length)) : null;
  const opId = run ? opOfRun(run) : entry.kind === "chat" ? entryId.slice("chat:".length) : undefined;
  if (!opId) return null;
  return { entry, ...readOpSteps(opId) };
}
