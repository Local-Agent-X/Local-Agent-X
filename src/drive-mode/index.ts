/**
 * Drive mode on the server: the chat the desktop's orb opens
 * (desktop/src/drive-orb.ts) when Agent X steps aside and the user talks to
 * it while it works on their computer.
 *
 * A drive chat is known by its id (`drive-…`, made by the desktop app), the way
 * an App IDE chat is known by `ide-…` (session/mode.ts): the session modes
 * come from the phone protocol, which this repo does not change. Two things
 * follow from it, nothing else:
 *   - the tools that look at and act on the desktop are on the wire from the
 *     first message (driveToolNamesFor), not behind tool_search, which an
 *     ordinary chat's "open my calculator" never reached for;
 *   - the system prompt says what drive mode is (driveModeSection): the user
 *     sees a one-line bubble, not the chat, and expects the computer used.
 */
import type { PromptSection } from "../context/system-prompt-builder.js";
import { toolsWhere } from "../tool-registry.js";

export const DRIVE_SESSION_PREFIX = "drive-";

/** Is this the chat drive mode's orb opened? */
export function isDriveSession(sessionId: string | undefined): boolean {
  return !!sessionId && sessionId.startsWith(DRIVE_SESSION_PREFIX);
}

/** The tools a drive chat always carries: every one that looks at the
 *  desktop (its row's `screenshot: "desktop"`), none in any other chat. */
export function driveToolNamesFor(sessionId: string): string[] {
  return isDriveSession(sessionId) ? toolsWhere((row) => row.screenshot === "desktop") : [];
}

export const DRIVE_MODE_BRIEF = `## Drive mode

The user is talking to you by voice while you work on their computer. Agent X's window is hidden: all they see is a small orb at the top of the screen with a status line and a short text bubble under it. Their words arrive as messages, often while you are mid-task; each can correct or redirect what you are doing, so the newest one wins.

- Do what they ask on their computer with \`computer\`: look at the screen, act, and check the result. Do not tell them how to do it themselves, and do not answer from memory what the screen can show you.
- Reply in one short sentence, under 20 words, plain text: what you did, or the one thing you need from them. No lists, headings or markdown. If they asked for something long, put it on screen (open it in an app or a file) and say where it is.
- A quick command ("left", "scroll down", "click that", "go back") is one action, done now. Use your last screenshot when it already shows the target.
- The orb is not in your screenshots, and it never takes the keyboard: what you type goes to the window in front.`;

/** The drive brief, in a drive chat's system prompt only. Static: the same
 *  bytes every message, so the prompt prefix stays cached. */
export function driveModeSection(sessionId: string | undefined): PromptSection {
  return {
    id: "drive-mode", label: "Drive Mode", type: "static", policy: "required", priority: "safety",
    shouldInclude: () => isDriveSession(sessionId),
    build: () => DRIVE_MODE_BRIEF,
  };
}
