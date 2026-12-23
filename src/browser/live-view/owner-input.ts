/**
 * The owner's mouse and keyboard, from the live view into the page.
 *
 * Not relayed-input.ts: that is a finger on a phone's still picture, for one
 * human check on either backend. This is a desktop's input on a moving one
 * (hover, wheel, buttons, key chords), only for the browser this server runs.
 * What is typed can be a password, so nothing here logs or returns it, and it
 * never passes through a tool call.
 */
import type { Page } from "playwright";

type Button = "left" | "middle" | "right";
export type OwnerInput =
  | { t: "mouse"; kind: "move" | "down" | "up"; x: number; y: number; button: Button; clicks: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "key"; key: string }
  | { t: "text"; text: string };

const MAX_TEXT = 20_000;
const MAX_WHEEL = 5_000;
const NAMED_KEYS = new Set([
  "Enter", "Tab", "Backspace", "Delete", "Escape", "Home", "End", "PageUp", "PageDown", "Insert",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
]);
const CHORD = /^((?:(?:Control|Shift|Alt|Meta)\+)*)(.+)$/;

const fraction = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 1;
const within = (v: unknown, max: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(-max, Math.min(max, v)) : 0);

/** The owner's input in a message, or null when it is not one. */
export function parseOwnerInput(m: Record<string, unknown>): OwnerInput | null {
  if (m.t === "mouse" || m.t === "wheel") {
    if (!fraction(m.x) || !fraction(m.y)) return null;
    if (m.t === "wheel") return { t: "wheel", x: m.x, y: m.y, dx: within(m.dx, MAX_WHEEL), dy: within(m.dy, MAX_WHEEL) };
    if (m.kind !== "move" && m.kind !== "down" && m.kind !== "up") return null;
    const button = m.button === "right" || m.button === "middle" ? m.button : "left";
    return { t: "mouse", kind: m.kind, x: m.x, y: m.y, button, clicks: m.clicks === 2 || m.clicks === 3 ? m.clicks : 1 };
  }
  if (m.t === "key" && typeof m.key === "string") {
    const named = CHORD.exec(m.key)?.[2] ?? "";
    return NAMED_KEYS.has(named) || /^[\x21-\x7e]$/.test(named) || named === "Space" ? { t: "key", key: m.key } : null;
  }
  if (m.t === "text" && typeof m.text === "string" && m.text && m.text.length <= MAX_TEXT) return { t: "text", text: m.text };
  return null;
}

/** Do it on `page`, whose visible area is `size` CSS pixels. */
export async function applyOwnerInput(page: Page, size: { width: number; height: number }, input: OwnerInput): Promise<void> {
  switch (input.t) {
    case "key": await page.keyboard.press(input.key); return;
    // One character goes as a key press, for a page that listens for keys;
    // more than one was pasted or composed.
    case "text": await ([...input.text].length === 1 ? page.keyboard.type(input.text) : page.keyboard.insertText(input.text)); return;
    case "wheel":
      await page.mouse.move(input.x * size.width, input.y * size.height);
      await page.mouse.wheel(input.dx, input.dy);
      return;
    case "mouse":
      await page.mouse.move(input.x * size.width, input.y * size.height);
      if (input.kind === "down") await page.mouse.down({ button: input.button, clickCount: input.clicks });
      if (input.kind === "up") await page.mouse.up({ button: input.button, clickCount: input.clicks });
  }
}
