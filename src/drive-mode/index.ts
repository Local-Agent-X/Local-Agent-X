/**
 * Drive mode on the server: the chat the desktop's orb opens
 * (desktop/src/drive-orb.ts) when Agent X steps aside and the user talks to
 * it while it works on their computer.
 *
 * A drive chat is known by its id (`drive-…`, made by the desktop app), the way
 * an App IDE chat is known by `ide-…` (session/mode.ts): the session modes
 * come from the phone protocol, which this repo does not change. A drive
 * turn is built for one job, working the screen while the user talks, and
 * for speed, the way a spoken turn is (server/voice-ws.ts):
 *   - its tools are `computer` and the orb's own `voice_visual`
 *     (driveToolNamesFor). With the whole catalog it opened Calculator through
 *     the shell, twice, and checked with screen_capture three times; with
 *     `computer` alone, asked for an emoji on the orb, it could only write one
 *     in its reply (live, 2026-12-18);
 *   - its prompt is the sections no budget may shed, plus the drive brief
 *     (driveKeepsSection, driveModeSection): ~49k tokens a step became the
 *     size of the rules, so each step is quicker;
 *   - it recalls no memory before the model starts (3 s a turn), and thinks
 *     at most at low effort (driveEffort): each look-act step is small.
 */
import type { PromptSection } from "../context/system-prompt-builder.js";
import { capEffort, type ReasoningEffort } from "../providers/reasoning-effort.js";
import type { ProviderId } from "../providers/provider-ids.js";
import { isDriveTurn } from "./turn-surface.js";
import { driveAsksFirst } from "./confirm.js";

export { DRIVE_SESSION_PREFIX, isDriveSession } from "./turn-surface.js";

/** The tool that does a drive chat's job: `computer` looks (a screenshot, or
 *  `look` on an action) and acts. */
export const DRIVE_TOOL = "computer";
/** The orb's sphere: an emoji, a word, a shape or a mood drawn in it. */
export const DRIVE_ORB_TOOL = "voice_visual";

/** A drive chat's tools, the same every message; none for any other chat.
 *  The orb's tool only while the user has visuals on (voiceVisualsEnabled). */
export function driveToolNamesFor(sessionId: string | undefined, visualsOn = true): string[] {
  if (!isDriveTurn(sessionId)) return [];
  return visualsOn ? [DRIVE_TOOL, DRIVE_ORB_TOOL] : [DRIVE_TOOL];
}

/**
 * Does the user's own voice approve this call? In a drive chat, a `computer`
 * call: they say what to do and watch it done, so a card asking them again,
 * on a window they cannot see while Agent X is hidden, only stalls the turn.
 * The owner's ruling (2026-12-18): "my voice command is the approval".
 * Nothing else is approved by it, and a profile that denies a call still
 * denies it (tool-execution/require-approval.ts). A step that sends, buys or
 * deletes asks first while `handlerAsksFirst` is on (confirm.ts).
 */
export function driveSpeaksFor(sessionId: string | undefined, toolName: string, args: Record<string, unknown> = {}): boolean {
  return isDriveTurn(sessionId) && toolName === DRIVE_TOOL && driveAsksFirst(sessionId, toolName, args) === null;
}

/** Required sections a drive chat still leaves out: the recall reflex sends
 *  the model to memory tools it does not have. */
const LEFT_OUT_OF_DRIVE: ReadonlySet<string> = new Set(["recall-reflex"]);

/** Which sections a drive chat's prompt carries: the required ones (the
 *  rules, identity, the drive brief, the tool's guidance, the provider's
 *  riders). Everything degradable teaches tools it lacks or is recalled
 *  context it skipped. `undefined` for any other chat: it carries all. */
export function driveKeepsSection(sessionId: string | undefined): ((section: Pick<PromptSection, "id" | "policy">) => boolean) | undefined {
  if (!isDriveTurn(sessionId)) return undefined;
  return (section) => section.policy === "required" && !LEFT_OUT_OF_DRIVE.has(section.id);
}

/** A drive turn's thinking depth: the chat's own, at most low. */
export function driveEffort(sessionId: string | undefined, effort: ReasoningEffort): ReasoningEffort {
  return isDriveTurn(sessionId) ? capEffort(effort, "low") : effort;
}

/**
 * The serving tier a drive turn asks each provider for. Measured 2026-12-19
 * (four desktop tasks, three runs each, low effort): every GPT model on the
 * ChatGPT plan waited 2-3 s for its first token on the standard tier, against
 * ~1 s for Claude and Grok, and OpenAI's priority tier cut a task by about a
 * quarter (gpt-6.2-sol 18.1 s to 13.6 s). Priority draws more of the plan's
 * usage; the owner chose it for Handler mode only (2026-12-19).
 */
const DRIVE_TIER: Record<ProviderId, { tier?: "priority"; why: string }> = {
  codex: { tier: "priority", why: "measured: a quarter off each task; the owner's call for Handler mode" },
  openai: { why: "an API key pays per token, and priority costs more per token: the owner's call was for the ChatGPT plan's usage only" },
  xai: { why: "Grok 4.7 already answers in ~1 s (measured 2026-12-19)" },
  anthropic: { why: "Claude already answers in ~1 s (measured 2026-12-19)" },
  "anthropic-api": { why: "Claude already answers in ~1 s (measured 2026-12-19)" },
  gemini: { why: "not measured in Handler mode" },
  local: { why: "a model on this machine has no serving tier" },
  "ollama-cloud": { why: "not measured in Handler mode" },
  cerebras: { why: "not measured in Handler mode" },
  custom: { why: "an endpoint LAX does not know the tiers of" },
};

/** The serving tier a turn asks `provider` for: a drive turn's, or none. */
export function driveServiceTier(sessionId: string | undefined, provider: ProviderId): "priority" | undefined {
  return isDriveTurn(sessionId) ? DRIVE_TIER[provider].tier : undefined;
}

/** Seeing a window by its controls: Windows and the Mac (tools/ui-automation.ts). */
const CONTROLS_BULLET = `
- See the window as its controls first: \`controls\` lists its buttons, fields and links by name, \`control: "<name>"\` clicks one, and \`look_controls: true\` on an action returns the list after it. They are quicker than a screenshot and do not miss. Use \`look: true\` (a screenshot) for what has no name: pictures, maps, games, or a window that lists nothing.`;

/** The drive brief for a platform: the same bytes every message on one machine. */
export function driveModeBrief(platform: NodeJS.Platform): string {
  return BRIEF.replace("{{controls}}", platform === "win32" || platform === "darwin" ? CONTROLS_BULLET : "");
}

const BRIEF = `## Handler mode

The user is talking to you by voice while you work on their computer. Agent X's window is hidden: all they see is a small orb at the top of the screen with a status line and a short text bubble under it. Their words arrive as messages, often while you are mid-task; each can correct or redirect what you are doing, so the newest one wins.

- Do what they ask on their computer with \`computer\`: \`open_app\` opens an app by name (or switches to it when it is already open), \`switch_to\` brings an open window, or a browser tab in any window, to the front by a word of its title (\`windows\` lists each browser window's tabs), \`wait\` waits for something to load; otherwise click, type and press keys. Check what an action did before saying it worked. Do not tell them how to do it themselves.{{controls}}
- To place something small (an X on one line of a form, a tiny button), \`zoom\` on that part of the screen first and aim in the zoomed image: a whole-screen look is scaled down, and lines a few pixels apart in it are easy to miss.
- When a step does not work, try another way yourself (zoom in, another control, the keyboard, a menu) before saying so. Ask them only for what only they can give: an answer, a choice, a password.
- Each message comes with the front window's title and any selected text (On Screen Now): "this" usually means the selection.
- Reply in one short sentence, under 20 words, plain text: what you did, or the one thing you need from them. No lists, headings or markdown, and never coordinates, pixel positions or tool names: say what you are doing in their words ("Opening the YouTube tab"). If they asked for something long, put it on screen (open it in an app or a file) and say where it is.
- A quick command ("left", "scroll down", "click that", "go back") is one action, done now. Use your last screenshot when it already shows the target.
- Each reply you write costs the user seconds of waiting, so send actions you need not see between as several \`computer\` calls in one reply: they run in order (new tab, type the address, Enter; the strokes of one drawing). Put \`look\` only on the last, and look again only where what you do next depends on what you see. Every action's result names the window in front, so you need not switch to it again.
- In a game, or anything that needs keys at exact moments, plan a second or more at a time with \`sequence\`: timed steps played back exactly (run right 1200 ms, jump at 400 and 900 ms), then look and plan the next. One key per reply is far too slow for a game. Rather than guess how long to run, let the screen stop it: \`until: "still"\` ends it when the view stops scrolling (you hit a wall), \`until: "changes"\` with an area just ahead ends it when something appears there. Every key is let go when it stops. Otherwise leave \`until: "none"\`: "still" judges the whole view, so a small character moving on a screen that is not scrolling counts as still and cuts the run short.
- The user is watching the game play, so keep it moving and play the way a person would, even when that costs a life. Don't pause it to look or think: pause only if the user asks, or when you are stuck at the same spot after several tries, and then say so. A \`sequence\` or held press at least twice as long as you take to answer hands you the screen before it ends and keeps playing: plan the next one for where things will be when it finishes, and it starts the moment this one ends. A shorter one plays to its end before you see the screen.
- On the step that sends, buys, pays, orders, posts or deletes something, set \`commits\` to what it does in a few words ("send the email to Sam", "buy the blue lamp"): the user may be asked to say yes first.
- When they ask the orb for an emoji, a word or a shape, draw it with \`voice_visual\`; the reply's text cannot show one. Now and then one can land without being asked; never in place of doing the task.
- The orb is not in your screenshots, and it never takes the keyboard: what you type goes to the window in front.
- Agent X's own window, its built-in browser included, is a window like any other when it is on screen: click and type in it with \`computer\` (target "os-desktop"). The advice to drive the in-app browser with \`browser\` refs is for chats that have that tool; you do not.`;

export const DRIVE_MODE_BRIEF = driveModeBrief(process.platform);

/** The drive brief, in a drive chat's system prompt only. Static: the same
 *  bytes every message, so the prompt prefix stays cached. */
export function driveModeSection(sessionId: string | undefined): PromptSection {
  return {
    id: "drive-mode", label: "Drive Mode", type: "static", policy: "required", priority: "safety",
    shouldInclude: () => isDriveTurn(sessionId),
    build: () => DRIVE_MODE_BRIEF,
  };
}
