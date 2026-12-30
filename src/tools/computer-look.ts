/**
 * The two things every `computer` action may ask for beyond acting:
 *
 *  - space:"screenshot": its points are pixels in the session's last
 *    screenshot (computer-frame.ts), mapped to the desktop before the driver
 *    sees them. Without a screenshot to map from, the call is refused rather
 *    than guessed.
 *  - look:true: the result carries the screen as it is after the action, so
 *    the model sees what its step did without spending a round on
 *    screen_capture.
 *  - look_controls:true: the result carries the front window's controls
 *    after the action instead (computer-controls.ts): no picture to pay for.
 *  - neither: the result still names the window in front (`withFront`).
 *  - a planned run of keys long enough hands its result (and look) back one
 *    model-think before it ends while it keeps running, and the next action
 *    starts when it ends (computer-running.ts).
 *
 * `framed` wraps one action's tool with both. The action's own execute is
 * unchanged and still gets desktop pixels.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { captureLook, frameLine, frameToDesktop, frontWindow, frontWindowLine, lastFrame, LOOK_SETTLE_MS, screenOf } from "./computer-frame.js";
import { lookControlsText } from "./computer-controls.js";
import { afterRunning, handBackAtMs, noteCallStarted, noteResultReturned, plannedLengthMs, runReturningAt, thinkMs } from "./computer-running.js";
import { withNote } from "./result-helpers.js";

/** The point pairs an action can carry: click/move, and a drag's two ends. */
const POINT_ARGS = [["x", "y"], ["from_x", "from_y"], ["to_x", "to_y"]] as const;

type Args = Record<string, unknown>;

/** The call's points on the desktop, or why they can't be placed. */
export function desktopPoints(args: Args, sessionId: string): { args: Args } | { refusal: string } {
  if (args.space !== "screenshot") return { args };
  const frame = lastFrame(sessionId);
  if (!frame) {
    return { refusal: 'space:"screenshot" needs a screenshot to measure from, and this chat has none yet. Take one with screen_capture (or pass look:true on an action), then use pixels from that image.' };
  }
  const out: Args = { ...args };
  for (const [kx, ky] of POINT_ARGS) {
    if (args[kx] == null || args[ky] == null) continue;
    const p = frameToDesktop(frame, Number(args[kx]), Number(args[ky]));
    out[kx] = p.x;
    out[ky] = p.y;
  }
  return { args: out };
}

/** Wrap an action's tool with screenshot-space points and the after-action look. */
export function framed(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    async execute(args, signal) {
      const sessionId = sessionIdOf(args) ?? "default";
      const placed = desktopPoints(args, sessionId);
      if ("refusal" in placed) return { content: placed.refusal, isError: true };
      noteCallStarted(sessionId);
      const before = await afterRunning(sessionId, signal);
      const result = await looked(opening(before, await act(tool, placed.args, sessionId, signal)), args, placed.args, sessionId);
      noteResultReturned(sessionId);
      return result;
    },
  };
}

/** The result with what the call asked to see after it. */
async function looked(result: ToolResult, args: Args, placed: Args, sessionId: string): Promise<ToolResult> {
  if (result.isError) return result;
  if (args.look_controls === true) return withControls(result);
  if (args.look !== true) return withFront(result);
  return withLook(result, sessionId, placed);
}

/** Run the action; a planned run of keys hands back one think before it ends. */
async function act(tool: ToolDefinition, args: Args, sessionId: string, signal?: AbortSignal): Promise<ToolResult> {
  const planned = plannedLengthMs(tool.name, args);
  const at = handBackAtMs(planned, thinkMs(sessionId));
  if (!at) return tool.execute(args, signal);
  const label = tool.name.replace(/^computer_/, "");
  const ended = await runReturningAt(sessionId, label, at, signal, (s) => tool.execute(args, s));
  return ended ?? {
    content: `The ${label} is still running: ${at} ms in, about ${planned - at} ms left. ` +
      "Your next computer action starts the moment it ends, so plan it for where things will be then.",
  };
}

/** A result that opens with how the action still running before it ended.
 *  A failure keeps its own error first (withNote). */
function opening(before: string, result: ToolResult): ToolResult {
  return withNote(result, before, "\n");
}

/** How long an action without a look waits for the front window's title
 *  before leaving it out: the title is a convenience, never a delay. */
export const FRONT_TITLE_TIMEOUT_MS = 300;

/**
 * An action without a look still says which window has the keyboard when it
 * finished. Without it the model could not tell whether a run of blind
 * actions still went to the window it meant, and switched to the window
 * already in front before each stroke (ten needless steps in one Handler
 * drawing, 2026-12-19). Taken as the action ends, with no settle: an action
 * that opens a window is confirmed by its look, open_app or switch_to.
 */
async function withFront(result: ToolResult): Promise<ToolResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), FRONT_TITLE_TIMEOUT_MS); });
  const front = await Promise.race([frontWindow(), late]).finally(() => clearTimeout(timer));
  if (!front) return result;
  return { ...result, content: `${result.content}\n${frontWindowLine(front, [])}` };
}

async function withControls(result: ToolResult): Promise<ToolResult> {
  await new Promise((r) => setTimeout(r, LOOK_SETTLE_MS)); // the app redraws a moment after the input
  return { ...result, content: `${result.content}\n${await lookControlsText()}` };
}

async function withLook(result: ToolResult, sessionId: string, args: Args): Promise<ToolResult> {
  const near = { x: num(args.to_x ?? args.x), y: num(args.to_y ?? args.y) };
  try {
    const look = await captureLook(sessionId, near);
    return {
      ...result,
      content: [result.content, look.window, frameLine(look.frame)].filter(Boolean).join("\n"),
      _image: { mime: look.mime, b64: look.b64, path: "screen-capture", question: "The screen after this action.", screen: screenOf(look.frame) },
    } as ToolResult;
  } catch (e) {
    // The action ran; only the look failed. Say so instead of failing the step.
    return { ...result, content: `${result.content}\nThe screenshot after it failed: ${(e as Error).message}. Take one with screen_capture.` };
  }
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return v == null || !Number.isFinite(n) ? undefined : n;
}
