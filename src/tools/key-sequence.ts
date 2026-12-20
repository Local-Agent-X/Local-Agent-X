/**
 * `computer` action:"sequence": a short timed plan of key presses, played back
 * on this machine with exact timing (input-driver.ts playKeyEdges).
 *
 * One model step takes seconds, and a game needs presses a fraction of a
 * second apart: one press per step left a platformer unplayable (Handler mode,
 * 2026-12-20). Here the model sends "hold right from 0 to 1200 ms, tap jump
 * at 400 and 900 ms" once, and the whole of it plays out from one call. It is
 * an ordinary tool action, so every provider can send it.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { playKeyEdges, type KeyEdge } from "./input-driver.js";
import { withControlGlow } from "./computer-control-glow.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { runWatched, watchedLine, watchSpecOf } from "./screen-watch.js";

/** The longest a sequence may run, from its first press to its last release. */
export const MAX_SEQUENCE_MS = 10_000;
/** The most steps one sequence may hold. */
export const MAX_SEQUENCE_STEPS = 40;
/** A step with no hold is held this long: a few frames, so a game sees it. */
export const SEQUENCE_TAP_MS = 50;

/** The steps as key edges in play order, or why they are refused. */
export function sequenceEdges(raw: unknown): KeyEdge[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "steps must be a list of {keys, at_ms, hold_ms}.";
  if (raw.length > MAX_SEQUENCE_STEPS) return `A sequence holds at most ${MAX_SEQUENCE_STEPS} steps; send the rest as another.`;
  const edges: Array<KeyEdge & { order: number }> = [];
  for (const [i, step] of raw.entries()) {
    const s = (step ?? {}) as Record<string, unknown>;
    const keys = Array.isArray(s.keys) ? s.keys.map(String).filter(Boolean) : [];
    const at = Number(s.at_ms ?? 0);
    const hold = Number(s.hold_ms ?? SEQUENCE_TAP_MS);
    if (keys.length === 0) return `Step ${i + 1} has no keys.`;
    if (!Number.isFinite(at) || at < 0) return `Step ${i + 1}: at_ms must be 0 or more.`;
    if (!Number.isFinite(hold) || hold <= 0) return `Step ${i + 1}: hold_ms must be more than 0.`;
    const end = Math.round(at + hold);
    if (end > MAX_SEQUENCE_MS) return `Step ${i + 1} ends at ${end} ms; a sequence runs at most ${MAX_SEQUENCE_MS} ms. Send the rest as another.`;
    // A chord goes down in the order given and comes up in reverse, as press does.
    keys.forEach((key, k) => edges.push({ at: Math.round(at), key, down: true, order: k }));
    keys.forEach((key, k) => edges.push({ at: end, key, down: false, order: keys.length - k }));
  }
  // In time order; at one moment a release goes first, so a key let go and
  // pressed again at the same instant is pressed again.
  edges.sort((a, b) => a.at - b.at || Number(a.down) - Number(b.down) || a.order - b.order);
  return edges.map(({ at, key, down }) => ({ at, key, down }));
}

/** The schema of a sequence's steps, shared with the collapsed computer tool. */
export const SEQUENCE_STEPS_SCHEMA = {
  type: "array",
  description: "Timed key steps (sequence): {keys, at_ms, hold_ms}",
  items: {
    type: "object",
    properties: {
      keys: { type: "array", items: { type: "string" } },
      at_ms: { type: "number" },
      hold_ms: { type: "number" },
    },
    required: ["keys"],
  },
};

export const sequenceTool: ToolDefinition = {
  name: "computer_sequence",
  description:
    "Play a timed plan of key presses in one call, for a game or anything that needs keys at exact moments. " +
    "Each step: keys (pressed together), at_ms (when it goes down, from the start), hold_ms (how long, default " +
    `${SEQUENCE_TAP_MS}). Steps overlap freely: [{keys:["right"],at_ms:0,hold_ms:1200},{keys:["space"],at_ms:400}] ` +
    `runs right for 1.2 s and jumps at 0.4 s. At most ${MAX_SEQUENCE_STEPS} steps and ${MAX_SEQUENCE_MS} ms. ` +
    "until:'still' stops it the moment the screen holds still (a view that stopped scrolling); until:'changes' " +
    "stops it when the area x, y to to_x, to_y changes (something appeared there). Every key is released when it stops.",
  parameters: {
    type: "object",
    properties: {
      steps: SEQUENCE_STEPS_SCHEMA,
      until: { type: "string", enum: ["none", "changes", "still"] },
      still_ms: { type: "number" },
    },
    required: ["steps"],
  },
  async execute(args, signal): Promise<ToolResult> {
    const edges = sequenceEdges(args.steps);
    if (typeof edges === "string") return { content: edges, isError: true };
    const watch = watchSpecOf(args);
    if (typeof watch === "string") return { content: watch, isError: true };
    const steps = (args.steps as unknown[]).length;
    const played = `Played ${steps} step${steps === 1 ? "" : "s"} over ${edges[edges.length - 1].at} ms.`;
    if (!watch) {
      await withControlGlow(() => playKeyEdges(edges, signal));
      return { content: played };
    }
    const watched = await runWatched(watch, sessionIdOf(args) ?? "default", signal, (s) => withControlGlow(() => playKeyEdges(edges, s)));
    if (typeof watched === "string") return { content: watched, isError: true };
    const line = watchedLine(watch, watched);
    return { content: watched.firedAtMs !== undefined ? `${line} Every key is released.` : `${played} ${line}` };
  },
};
