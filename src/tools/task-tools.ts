import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { overLimitRefusal } from "./shared/uncut-text.js";
import { atomicWriteFileSync } from "../util/json-store.js";
import { withAdjacentFileLock } from "../persistence/durable-jsonl.js";

interface Task {
  id: string;
  description: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  parent_id?: string;
  output?: string;
  /** Session that created the task. Lets the open-steps completion gate scope
   *  "unfinished work" to the conversation that declared it, instead of every
   *  task ever synced from any session or device. Absent on legacy/pre-scoping
   *  tasks — those simply never match a live session, so they never nag. */
  session_id?: string;
  created_at: string;
  updated_at: string;
}

const tasksPath = (): string => join(getLaxDir(), "tasks.json");
const STATUS_ICON: Record<Task["status"], string> =
  { pending: "\u23F3", in_progress: "\uD83D\uDD04", completed: "\u2705", failed: "\u274C" };
const VALID_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

/** The store as it is on disk: absent is an empty store; one that does not
 *  parse (a sync conflict, a hand edit) is reported, never read as empty —
 *  a write after that read would have saved every other session's steps away. */
function readTasks(): { tasks: Task[] } | { unreadable: string } {
  let raw: string;
  try {
    raw = readFileSync(tasksPath(), "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { tasks: [] };
    return { unreadable: (e as Error).message };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? { tasks: parsed as Task[] } : { unreadable: "it does not hold a list" };
  } catch (e) {
    return { unreadable: (e as Error).message };
  }
}

/** For a read: the stored tasks, or none when the store cannot be read. */
function loadTasks(): Task[] {
  const read = readTasks();
  return "tasks" in read ? read.tasks : [];
}

/** A read-modify-write of the store, under the lock the server and the worker
 *  process both take, so neither saves over a step the other just wrote.
 *  `change` returns what the caller reports, or a string to refuse with; the
 *  store is written only when `change` says it changed. */
function changeTasks<R>(change: (tasks: Task[]) => { result: R; changed: boolean } | string): R | string {
  mkdirSync(getLaxDir(), { recursive: true });
  try {
    return lockedChange(change);
  } catch (e) {
    return `The step list could not be changed (${(e as Error).message}), so it was left as it is.`;
  }
}

function lockedChange<R>(change: (tasks: Task[]) => { result: R; changed: boolean } | string): R | string {
  return withAdjacentFileLock(tasksPath(), () => {
    const read = readTasks();
    if ("unreadable" in read) return `The step list cannot be read (${read.unreadable}), so it was left as it is.`;
    const outcome = change(read.tasks);
    if (typeof outcome === "string") return outcome;
    if (outcome.changed) atomicWriteFileSync(tasksPath(), JSON.stringify(read.tasks, null, 2));
    return outcome.result;
  });
}

function now(): string { return new Date().toISOString(); }

/** The tasks a call can see: its own session's. The store is one file for
 *  every session and device, and a task id is a name the model picks
 *  ("read", "verify"), so two sessions naming the same step must not collide
 *  — a sub-agent once lost its plan to a finished session's "read". A call
 *  with no session (a legacy caller) sees every task, as it always did. */
function inScope(task: Task, sessionId: string): boolean {
  return !sessionId || task.session_id === sessionId;
}

function sessionOf(args: Record<string, unknown>): string {
  return (sessionIdOf(args) ?? "").trim();
}

/** An optional text argument as the caller meant it: its text, or undefined
 *  when it was left out. A caller that has to fill every argument (a strict
 *  tool schema) sends "" or null for the ones it has nothing to say in, so an
 *  empty value is an argument not given. It never means "replace what is
 *  stored with nothing": read that way, a status-only task_update erased the
 *  task's notes. Every optional argument of the task and plan tools is read
 *  through here. */
function given(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** The task `id` names within the session: an exact id, else the one task
 *  whose id starts with it — task_list prints the first 8 characters of a
 *  generated UUID, and a model that passes those back must land on that task,
 *  not mint a new one. */
function resolveTask(tasks: Task[], id: string, sessionId: string): { task: Task } | { error: string } {
  const visible = tasks.filter((t) => inScope(t, sessionId));
  const exact = visible.filter((t) => t.id === id);
  const matches = exact.length ? exact : visible.filter((t) => t.id.startsWith(id));
  if (matches.length === 1) return { task: matches[0] };
  if (matches.length === 0) return { error: `No task with id "${id}". task_list shows the ids; update_plan sets the steps.` };
  return { error: `"${id}" matches ${matches.length} tasks: ${matches.map((t) => t.id).join(", ")}. Pass the full id.` };
}

const taskList: ToolDefinition = {
  name: "task_list",
  description:
    "List tasks from the current session, optionally filtered by status or parent task. " +
    "Set all_sessions=true only when the user explicitly asks for the global task ledger.",
  parameters: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["pending", "in_progress", "completed", "failed"] },
      parent_id: { type: "string", description: "Filter subtasks of a parent" },
      all_sessions: { type: "boolean", description: "Include every session's tasks (default false)" },
    },
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    let items = loadTasks();
    if (args.all_sessions !== true) {
      const sessionId = sessionOf(args);
      items = items.filter((t) => inScope(t, sessionId));
    }
    const status = given(args.status);
    const parentId = given(args.parent_id)?.trim();
    if (status) items = items.filter((t) => t.status === status);
    if (parentId) items = items.filter((t) => t.parent_id === parentId);
    if (items.length === 0) return { content: "No tasks found." };
    const counts: Record<string, number> = {};
    for (const t of items) counts[t.status] = (counts[t.status] || 0) + 1;
    const summary = Object.entries(counts).map(([s, n]) => `${n} ${s}`).join(", ");
    const lines = items.map(
      (t, i) => `${i + 1}. ${STATUS_ICON[t.status]} [${t.status}] ${t.description} (${t.id.slice(0, 8)})`
    );
    return { content: `${items.length} tasks (${summary})\n\n${lines.join("\n")}` };
  },
};

const taskGet: ToolDefinition = {
  name: "task_get",
  description: "Get details for a specific task by ID (or the unique prefix task_list prints).",
  parameters: {
    type: "object",
    properties: { id: { type: "string", description: "Task ID, or a unique prefix of it" } },
    required: ["id"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const tasks = loadTasks();
    const sessionId = sessionOf(args);
    // An empty id is a prefix of every id: it named the session's only task.
    const id = given(args.id)?.trim();
    if (!id) return { content: "Missing required param: id", isError: true };
    const found = resolveTask(tasks, id, sessionId);
    if ("error" in found) return { content: found.error, isError: true };
    const { task } = found;
    const subs = tasks.filter((t) => t.parent_id === task.id && inScope(t, sessionId));
    const detail = [
      `ID:          ${task.id}`,
      `Description: ${task.description}`,
      `Status:      ${STATUS_ICON[task.status]} ${task.status}`,
      task.parent_id ? `Parent:      ${task.parent_id}` : null,
      task.output ? `Output:      ${task.output}` : null,
      `Created:     ${task.created_at}`,
      `Updated:     ${task.updated_at}`,
      subs.length ? `Subtasks:    ${subs.length}` : null,
    ].filter(Boolean);
    return { content: detail.join("\n") };
  },
};

/** A step as the chat draws it, live under the reply on the desktop and the phone
 *  (metadata.plan; agentxos progress.ts). */
export interface PlanStep { text: string; status: Task["status"] }

const MAX_PLAN_STEPS = 20;
const MAX_STEP_CHARS = 200;

/** The session's steps, in the order they were made: every task tool's result carries
 *  them, so the chat's step list follows the store whichever tool changed it. */
function planOf(tasks: Task[], sessionId: string): PlanStep[] {
  if (!sessionId) return [];
  return tasks.filter((t) => t.session_id === sessionId).slice(-MAX_PLAN_STEPS)
    .map((t) => ({ text: t.description, status: t.status }));
}

function planLine(plan: PlanStep[]): string {
  const done = plan.filter((s) => s.status === "completed").length;
  const current = plan.find((s) => s.status === "in_progress");
  return `Steps: ${done} of ${plan.length} done${current ? `; now: ${current.text}` : ""}.`;
}

/** Complete the in-progress step and start the next pending one. */
function advance(tasks: Task[], sessionId: string): void {
  const mine = tasks.filter((t) => t.session_id === sessionId);
  const current = mine.find((t) => t.status === "in_progress");
  if (current) { current.status = "completed"; current.updated_at = now(); }
  const next = mine.find((t) => t.status === "pending");
  if (next) { next.status = "in_progress"; next.updated_at = now(); }
}

/** The session's whole step list, replaced in place: the session's earlier steps go. */
function replacePlan(tasks: Task[], sessionId: string, items: unknown[]): string | undefined {
  if (items.length === 0 || items.length > MAX_PLAN_STEPS) return `items must hold 1 to ${MAX_PLAN_STEPS} steps.`;
  const ts = now();
  const steps: Task[] = [];
  for (const raw of items) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const text = given(o.content)?.trim() ?? "";
    const status = given(o.status) ?? "pending";
    if (!text) return "Every step needs its content.";
    const tooLong = overLimitRefusal([{ name: `items[${steps.length}].content`, value: text, max: MAX_STEP_CHARS }]);
    if (tooLong) return tooLong;
    if (!VALID_STATUSES.has(status)) return `Invalid status: ${status}`;
    steps.push({ id: randomUUID(), description: text, status: status as Task["status"], session_id: sessionId, created_at: ts, updated_at: ts });
  }
  const others = tasks.filter((t) => t.session_id !== sessionId);
  tasks.splice(0, tasks.length, ...others, ...steps);
  return undefined;
}

const updatePlan: ToolDefinition = {
  name: "update_plan",
  compactDescription: "The user's live step list for multi-step work: items = the whole list (replaces it). To move on, add advance_plan=true to the args of the call that starts the next step.",
  description:
    "Keep the step list the user sees under your reply, on the desktop and the phone, for work with several steps (editing files, " +
    "running commands, anything that takes more than a couple of tool calls). First call: items = the whole plan in order, short " +
    "imperative steps, the one you are starting 'in_progress', the rest 'pending', in the same response as your first tool call. " +
    "To move on, never call update_plan on its own: add \"advance_plan\": true to the arguments of the tool call that starts the next " +
    "step (any tool), and the harness completes the current step and starts the next. wrap_up completes the last step, so send no " +
    "update_plan before it. If the plan changes, send items again. 'failed' is for a step you tried and could not do; one you have " +
    "not done yet stays 'pending'. Skip it for a single action.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        description: `The whole plan, in order; replaces the list. Each step at most ${MAX_STEP_CHARS} characters.`,
        items: {
          type: "object",
          properties: { content: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "completed", "failed"] } },
          required: ["content", "status"],
        },
      },
      advance: { type: "boolean", description: "Complete the in-progress step and start the next pending one." },
    },
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const sessionId = sessionOf(args);
    if (!sessionId) return { content: "update_plan keeps a chat's step list and needs a chat session.", isError: true };
    const items = Array.isArray(args.items) ? args.items : undefined;
    if (!(args.advance === true) && !items) return { content: "Pass items (the whole plan) or advance=true.", isError: true };
    const plan = changeTasks((tasks) => {
      // A caller that has to fill every argument (a strict tool schema) sends
      // `items: []` beside `advance: true`. An empty list replaces nothing, so
      // that call is an advance; refusing it cost a step and a resent plan each
      // time (9 of 9, scoreboard run 2026-12-11).
      if (args.advance === true && !items?.length) advance(tasks, sessionId);
      else {
        const refused = replacePlan(tasks, sessionId, items!);
        if (refused) return refused;
      }
      return { result: planOf(tasks, sessionId), changed: true };
    });
    if (typeof plan === "string") return { content: plan, isError: true };
    return { content: planLine(plan), metadata: { plan } };
  },
};

/**
 * The step list advanced by a call that carries `advance_plan: true` instead of
 * a separate update_plan call (tool-execution/step-advance-carry.ts): the step
 * in progress is done and the next pending one starts. Empty when the session
 * has no list. Returns the list as the chat draws it.
 */
export function advanceStepList(sessionId: string): PlanStep[] {
  if (!sessionId) return [];
  const plan = changeTasks((tasks) => {
    if (!tasks.some((t) => t.session_id === sessionId)) return { result: [], changed: false };
    advance(tasks, sessionId);
    return { result: planOf(tasks, sessionId), changed: true };
  });
  return typeof plan === "string" ? [] : plan;
}

/**
 * wrap_up's close of the step list: the step in progress is done. A pending step stays
 * open, so the open-steps gate still sees declared work left undone. A step during
 * which background work was started that is still running (`liveWorkStartedAt`, each
 * an ISO time) is that work: it stays in progress until the work ends. Returns the list.
 */
export function finishCurrentStep(sessionId: string, liveWorkStartedAt: readonly string[] = [], since?: string): PlanStep[] {
  if (!sessionId) return [];
  const plan = changeTasks((tasks) => {
    // A list this request never touched is an earlier request's, shown as it
    // was left. Drawn again under this reply, an install that had failed read
    // as failed beside the message saying it was done (Label Check Sol,
    // 2026-11-26). It is not this request's to finish or to show.
    if (since && !tasks.some((t) => t.session_id === sessionId && t.updated_at >= since)) return { result: [], changed: false };
    const done = tasks.filter((t) => t.session_id === sessionId && t.status === "in_progress"
      && !liveWorkStartedAt.some((startedAt) => startedAt >= t.updated_at));
    for (const t of done) { t.status = "completed"; t.updated_at = now(); }
    return { result: planOf(tasks, sessionId), changed: done.length > 0 };
  });
  return typeof plan === "string" ? [] : plan;
}

/**
 * The steps still waiting to be started on a list the session has worked since
 * `since` (an ISO time: when the request being closed began). Empty when the
 * list was not touched in that time: steps an earlier request left open are
 * not this one's to finish (the same rule the open-steps gate keeps). The step
 * in progress is not counted: closing the turn is what finishes it.
 */
export function pendingStepsWorkedSince(sessionId: string, since: string): { id: string; description: string }[] {
  if (!sessionId || !since) return [];
  const mine = loadTasks().filter((t) => t.session_id === sessionId);
  if (!mine.some((t) => t.updated_at >= since)) return [];
  return mine.filter((t) => t.status === "pending").map((t) => ({ id: t.id, description: t.description }));
}

/**
 * The steps the session marked failed since `since` (an ISO time: when the
 * request being closed began). The mark is the agent's own word: a GPT chat
 * told to label a mailbox did two batches, wrote everything left as one step
 * marked "failed" that it had never started, and closed, because a failed step
 * is not an open one (2026-12-31). So a close that carries one is sent back
 * once (claimFailedStepsPush), to do the step or say what stopped it.
 */
export function failedStepsMarkedSince(sessionId: string, since: string | undefined): { id: string; description: string }[] {
  if (!sessionId || !since) return [];
  return loadTasks()
    .filter((t) => t.session_id === sessionId && t.status === "failed" && t.updated_at >= since)
    .map((t) => ({ id: t.id, description: t.description }));
}

/** What a push about failed steps says, whichever gate makes it. */
export const FAILED_STEPS_ADVICE =
  "Failed means you tried the step and something stopped it. A step you have not done yet, or did in part, is not failed: " +
  "do it now, and carry on until it is done. If something did stop it, say in one line what you tried and what stopped it.";

/** True the first time a request is pushed about its failed steps, by either
 *  gate; false after. Once per request, not per set: every update_plan writes
 *  new step ids, so a step that really is blocked would be pushed forever. */
const failedStepsPushed = new Set<string>();
export function claimFailedStepsPush(opId: string): boolean {
  if (failedStepsPushed.has(opId)) return false;
  failedStepsPushed.add(opId);
  if (failedStepsPushed.size > 500) failedStepsPushed.delete(failedStepsPushed.values().next().value!);
  return true;
}

/**
 * The open steps the agent was last told about, per session: one push per
 * distinct set, whoever makes it (the open-steps gate on a turn that ends in
 * prose, wrap_up on a turn that ends by calling it). Progress shrinks the set,
 * which earns another push; stopping on the same set has been answered, so the
 * turn ends instead of spinning. One short string per session.
 */
const pushedOpenSet = new Map<string, string>();
const openSetKey = (open: readonly { id: string }[]): string => open.map((t) => t.id).sort().join(",");

export function openSetAlreadyPushed(sessionId: string, open: readonly { id: string }[]): boolean {
  return pushedOpenSet.get(sessionId) === openSetKey(open);
}

export function markOpenSetPushed(sessionId: string, open: readonly { id: string }[]): void {
  pushedOpenSet.set(sessionId, openSetKey(open));
}

export const taskTools: ToolDefinition[] = [taskList, taskGet, updatePlan];

/** Open (pending / in_progress) tasks a given session created — the signal the
 *  open-steps completion gate reads to decide whether a turn that's about to end
 *  has left declared work unfinished. Scoped to sessionId so a task from another
 *  conversation or synced device never counts against this one. Returns id +
 *  description so the gate can name the remaining steps in its nudge. */
export function getOpenTasksForSession(sessionId: string): { id: string; description: string }[] {
  if (!sessionId) return [];
  return loadTasks()
    .filter((t) => t.session_id === sessionId && (t.status === "pending" || t.status === "in_progress"))
    .map((t) => ({ id: t.id, description: t.description }));
}
