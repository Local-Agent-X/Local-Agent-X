/**
 * What a browser call presses, in the one shape the money card reads it
 * (purchase-guard.ts for order buttons it knows by name, unread-button.ts for
 * buttons it cannot read). Every action the browser tool offers is in PRESSES
 * or in PRESSES_NOTHING; press-target.test.ts fails for one that is in neither.
 */
import type { DurableRef } from "../../browser/observation-types.js";
import { parseKeyPress } from "../../browser/key-press.js";
import { refArgument } from "../../browser/ref-argument.js";
import { sealedTable } from "./action-tables.js";

export type PressTarget =
  /** `controlOnly`: the action is aimed at a field, and presses only when the
   *  ref is not one (both backends or one of them then clicks it). */
  | { by: "ref"; ref: number; controlOnly: boolean }
  | { by: "selector"; selector: string }
  | { by: "text"; text: string }
  | { by: "instruction"; instruction: string; value: string }
  /** Whatever has focus. */
  | { by: "focus" }
  | { by: "script"; script: string };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const fieldRef = (args: Record<string, unknown>): PressTarget | null => {
  const ref = refArgument(args);
  return ref === undefined ? null : { by: "ref", ref, controlOnly: true };
};

const PRESSES: Readonly<Record<string, (args: Record<string, unknown>) => PressTarget | null>> = {
  click: (args) => {
    const ref = refArgument(args);
    if (ref !== undefined) return { by: "ref", ref, controlOnly: false };
    const selector = text(args.selector);
    return selector ? { by: "selector", selector } : null;
  },
  click_text: (args) => (text(args.text) ? { by: "text", text: text(args.text) } : null),
  act: (args) => {
    const instruction = text(args.text) || text(args.value);
    return instruction ? { by: "instruction", instruction, value: text(args.value) } : null;
  },
  evaluate: (args) => ({ by: "script", script: text(args.script) }),
  // Enter and Space activate what has focus, with Shift held as well.
  press: (args) => {
    try {
      const { key, modifiers } = parseKeyPress(args.key);
      return (key === "Enter" || key === "Space") && modifiers.every((m) => m === "shift") ? { by: "focus" } : null;
    } catch { return null; /* no key: the action itself refuses it, in words */ }
  },
  // The in-app view clicks a field to type into it, and an upload clicks a
  // control that is no file input to open its chooser. By selector neither
  // clicks: the value is written to the element.
  fill: fieldRef,
  select: fieldRef,
  upload: fieldRef,
};

export const PRESSING_ACTIONS = sealedTable(Object.keys(PRESSES));
/** Moving between pages, reading, scrolling, and the browser's own lists and
 *  dialogs. dialog_accept answers a dialog a press already opened. */
export const PRESSES_NOTHING = sealedTable([
  "navigate", "new_tab", "switch_tab", "close_tab", "close", "tabs", "emulate",
  "snapshot", "observe", "extract", "screenshot", "layout_report", "images", "info", "scroll",
  "read_console", "read_network", "read_response", "history", "bookmarks", "bookmark_add",
  "downloads", "release_download", "dialog_accept", "dialog_dismiss",
]);

/** What this call presses; null when it presses nothing. */
export function pressTargetOf(action: string, args: Record<string, unknown>): PressTarget | null {
  return PRESSING_ACTIONS.has(action) ? PRESSES[action](args) : null;
}

/** Roles of a control that holds a value or a state, on an element that is not
 *  itself a button or a link. */
const HOLDS_STATE = new Set([
  "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider", "spinbutton", "menuitemcheckbox", "menuitemradio",
]);

/** Whether a click on this control presses it, by what the element is: a real
 *  button or link whatever role the page wrote on it, never a field. Any other
 *  element is one the page made clickable, unless its role says it holds a
 *  value; a role nobody knows is no reason to think it does not press. */
export function isPressed(control: Pick<DurableRef, "tag" | "type" | "role">): boolean {
  switch (control.tag.toUpperCase()) {
    case "BUTTON": case "A": return true;
    case "INPUT": return /^(?:submit|button|image|reset)$/i.test(control.type);
    case "SELECT": case "TEXTAREA": case "OPTION": return false;
    default: return !HOLDS_STATE.has(control.role.trim().toLowerCase().split(/\s+/)[0]);
  }
}

/** A button by what the element is, or by the role the page gave it. */
export const isButton = ({ tag, type, role }: Pick<DurableRef, "tag" | "type" | "role">): boolean =>
  /^button$/i.test(tag) || (/^input$/i.test(tag) && /^(?:submit|button|image)$/i.test(type)) || (role === "button" && !/^a$/i.test(tag));
