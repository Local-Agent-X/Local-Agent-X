/**
 * What is on screen when a drive turn starts: the front window's title and
 * the text selected in it, read when the message arrives.
 *
 * "Rewrite this", "what does this error mean" and "reply to this" point at
 * the screen. Without this the model spent a screenshot (and a step) finding
 * what "this" was; with it, the turn starts knowing. The selection is read
 * through UI Automation's text selection (tools/ui-automation.ts), never by
 * copying: the user's clipboard is left as it was. A password field's text is
 * never read.
 *
 * Both come from other apps, so the section is external content, wrapped. A
 * read that is slow or fails leaves the line out: the turn never waits long
 * for it.
 *
 * After them, the kept learned procedures for the app in front
 * (protocols/learned-app-procedures.ts): what an earlier Handler run found
 * out about that app, so this one starts from it.
 */
import { wrapExternalContent } from "../sanitize.js";
import { harnessNotice } from "../context/system-prompt-builder.js";
import { appProceduresFor, type AppProcedure } from "../protocols/learned-app-procedures.js";
import { frontWindow } from "../tools/computer-frame.js";
import { readSelection } from "../tools/ui-automation.js";
import { isDriveTurn } from "./turn-surface.js";

/** At most this much of a selection rides on the turn. */
export const SELECTION_MAX_CHARS = 2000;
/** The longest the turn waits for the screen to answer. */
export const SCREEN_NOW_TIMEOUT_MS = 800;

function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p.catch(() => null), new Promise<null>((r) => { setTimeout(() => r(null), ms).unref(); })]);
}

/** The section's text from what was read; "" when there is nothing to say. */
export function screenNowText(title: string | null, selection: string | null): string {
  const lines: string[] = [];
  if (title) lines.push(`Front window: ${JSON.stringify(title)}`);
  const sel = selection?.trim();
  if (sel) {
    const cut = sel.length > SELECTION_MAX_CHARS ? `${sel.slice(0, SELECTION_MAX_CHARS)}…` : sel;
    lines.push(`Selected text in it:\n${cut}`);
  }
  if (lines.length === 0) return "";
  const body = `${lines.join("\n")}\n(Read when the user's message arrived; "this" usually means the selection.)`;
  return wrapExternalContent(body, "screen now");
}

/** The kept procedures for the app in front, as a notice; "" when there are none. */
export function appProceduresText(procedures: readonly AppProcedure[]): string {
  if (procedures.length === 0) return "";
  const blocks = procedures.map((p) => `## ${p.name} (${p.app})\n${p.description}\n\n${p.body}`);
  return harnessNotice(
    `KEPT PROCEDURES FOR ${procedures[0].app.toUpperCase()}`,
    `Learned in earlier Handler runs in the app in front and kept. Follow the one that fits the request instead of finding the way again; ignore them if none does.\n\n${blocks.join("\n\n")}`,
  );
}

/** The On Screen Now section for a drive turn; "" for any other chat. */
export async function screenNowSection(sessionId: string | undefined, procedures: (title: string | null) => AppProcedure[] = appProceduresFor): Promise<string> {
  if (!isDriveTurn(sessionId)) return "";
  const [front, selection] = await Promise.all([
    within(frontWindow(), SCREEN_NOW_TIMEOUT_MS),
    within(readSelection(SELECTION_MAX_CHARS), SCREEN_NOW_TIMEOUT_MS),
  ]);
  const title = front?.title ?? null;
  return screenNowText(title, selection) + appProceduresText(procedures(title));
}
