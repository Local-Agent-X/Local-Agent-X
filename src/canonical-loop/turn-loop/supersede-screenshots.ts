/**
 * Only the newest screenshot of each screen stays in the model's view.
 *
 * A screenshot is the screen as it was when it was taken: once a newer one of
 * the same screen exists, the older one shows a state that is gone. Kept, it
 * was re-read on every round: a desktop task's history carried every capture
 * so far, and a local model reading image tokens at a fraction of its text
 * speed spent ~20 s a round on pictures it no longer needed (qwen4 on the
 * desktop-speed rig, 2026-12-17).
 *
 * "Same screen" is the screen the policy row's `screenshot` fact names: the
 * desktop (screen_capture and computer's after-action look both), a browser
 * page, a device are different screens, and one never replaces another.
 * Which tools return which screen is that fact, never a name list here.
 *
 * Only the newest is kept, not the newest few, for the prompt cache: the row
 * that loses its picture is always the previous screenshot of that screen, so
 * a provider's cached prefix (a local runtime's KV cache) holds up to there
 * and the next round re-reads only what came after it. Keeping two would put
 * the change one screenshot further back, and every round would re-read the
 * kept picture after it.
 *
 * The row keeps its text and gets a line saying its picture was replaced, so
 * the model knows a screenshot was there. Per-turn view only; op_messages
 * keep every image.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { screenshotOf } from "../../tool-registry.js";

export const SUPERSEDED_SCREENSHOT_NOTE = "[Screenshot left out: a newer one of this screen comes later.]";

type ToolCallRef = { id?: unknown; name?: unknown };

function callNames(messages: CanonicalMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !m.content || typeof m.content !== "object") continue;
    const calls = (m.content as { toolCalls?: unknown }).toolCalls;
    if (!Array.isArray(calls)) continue;
    for (const c of calls as ToolCallRef[]) if (typeof c.id === "string" && typeof c.name === "string") names.set(c.id, c.name);
  }
  return names;
}

function images(m: CanonicalMessage): unknown[] {
  if (m.role !== "tool_result" || !m.content || typeof m.content !== "object") return [];
  const imgs = (m.content as { images?: unknown }).images;
  return Array.isArray(imgs) ? imgs : [];
}

function withoutPicture(m: CanonicalMessage): CanonicalMessage {
  const { images: _images, ...rest } = m.content as Record<string, unknown>;
  const text = typeof rest.text === "string" ? rest.text : "";
  return { ...m, content: { ...rest, text: text ? `${text}\n${SUPERSEDED_SCREENSHOT_NOTE}` : SUPERSEDED_SCREENSHOT_NOTE } };
}

/** The view with every screenshot but the newest of each screen left out.
 *  `changed` is true when a picture was taken out. */
export function supersedeScreenshots(messages: CanonicalMessage[]): { messages: CanonicalMessage[]; changed: boolean } {
  const names = callNames(messages);
  const newest = new Map<string, number>();
  const screenOf = (m: CanonicalMessage): string | null => {
    if (images(m).length === 0) return null;
    const name = names.get(String((m.content as { toolCallId?: unknown }).toolCallId ?? ""));
    return name ? screenshotOf(name) ?? null : null;
  };
  messages.forEach((m, i) => { const screen = screenOf(m); if (screen) newest.set(screen, i); });
  let changed = false;
  const out = messages.map((m, i) => {
    const screen = screenOf(m);
    if (!screen || newest.get(screen) === i) return m;
    changed = true;
    return withoutPicture(m);
  });
  return { messages: changed ? out : messages, changed };
}
