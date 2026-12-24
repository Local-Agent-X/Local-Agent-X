// @vitest-environment happy-dom
/// <reference lib="dom" />
//
// The shortcuts help and the command palette both list "/" as the key that
// focuses the message box, but no key handler had a case for it, so pressing it
// did nothing.
//
// Runs the REAL shortcuts.js, on the message box, help overlay and Settings
// backdrop taken from app.html and hidden and shown by the real app.css, and
// presses keys as real, bubbling keydown events.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file: string) => readFileSync(join(publicDir, file), "utf8");
const g = globalThis as unknown as Record<string, any>;
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const messageBox = () => byId<HTMLTextAreaElement>("msg-input");

const appHtml = read("app.html");
/** One element's own markup from app.html: from its opening tag to `end`. */
function markup(start: string, end: string): string {
  const from = appHtml.indexOf(start);
  const to = appHtml.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`app.html no longer has ${start}`);
  return appHtml.slice(from, to + end.length);
}
const MESSAGE_BOX = markup('<textarea id="msg-input"', "</textarea>");
const HELP = markup('<div id="shortcuts-overlay"', "</div>\n    </div>\n  </div>".replaceAll("\n", appHtml.includes("\r\n") ? "\r\n" : "\n"));
const SETTINGS = markup('<div id="settings-modal-overlay"', ">") + "</div>";

/** Presses a key where the focus is, and returns the event as the browser would see it afterwards. */
function press(key: string, init: KeyboardEventInit = {}, target: Element = document.activeElement ?? document.body) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeAll(() => {
  const style = document.createElement("style");
  style.textContent = read("css/app.css");
  document.head.appendChild(style);
  g.esc = (s: string) => s;
  g.handleInputKeydown = () => {};
  for (const name of ["newChat", "openSettings", "closeSettings", "navigate", "sendMessage", "toggleAgentFeeds"]) g[name] = vi.fn();
  runInThisContext(read("js/shortcuts.js"));
});

beforeEach(() => {
  g.closeCommandPalette();
  document.body.innerHTML = `${HELP}
    <div id="page-chat" class="page active"><div id="input-area">${MESSAGE_BOX}</div></div>
    <div id="page-apps" class="page"></div>
    ${SETTINGS}
    <input id="other-input"><textarea id="other-textarea"></textarea>
    <select id="other-select"><option>a</option></select>
    <div id="editable" contenteditable="true" tabindex="0"><b id="inside-editable">x</b></div>
    <button id="a-button">b</button>`;
  (document.activeElement as HTMLElement | null)?.blur?.();
  vi.clearAllMocks();
});

describe("/ outside a field", () => {
  it("focuses the message box and types nothing", () => {
    expect(document.activeElement).toBe(document.body);
    const event = press("/");
    expect(document.activeElement).toBe(messageBox());
    expect(event.defaultPrevented).toBe(true);
    expect(messageBox().value).toBe("");
  });

  it("does so from a focused button, and on a layout where / needs Shift", () => {
    byId("a-button").focus();
    expect(press("/", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(messageBox());
  });

  it("does nothing while the chat page is not the one on screen", () => {
    byId("page-chat").classList.remove("active");
    byId("page-apps").classList.add("active");
    expect(press("/").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("/ that means something else", () => {
  it("is typed as before in the message box", () => {
    messageBox().focus();
    expect(press("/").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(messageBox());
  });

  it.each(["other-input", "other-textarea", "other-select", "editable"])("is left to a focused %s", (id) => {
    byId(id).focus();
    expect(press("/").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(byId(id));
  });

  it("is left to an editable element when the key lands on something inside it", () => {
    const event = press("/", {}, byId("inside-editable"));
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(messageBox());
  });

  it.each([
    ["Ctrl+/", { ctrlKey: true }],
    ["Meta+/", { metaKey: true }],
    ["Alt+/", { altKey: true }],
    ["a / inside an IME composition", { isComposing: true }],
    ["a held-down /", { repeat: true }],
  ] as Array<[string, KeyboardEventInit]>)("ignores %s", (_name, init) => {
    expect(press("/", init).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("ignores a / another handler already took", () => {
    byId("a-button").addEventListener("keydown", (e) => e.preventDefault());
    byId("a-button").focus();
    press("/");
    expect(document.activeElement).toBe(byId("a-button"));
  });
});

describe("/ with a dialog over the page", () => {
  const stays = () => {
    expect(press("/", {}, document.body).defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(messageBox());
  };
  it("stays out of the box behind Settings", () => {
    byId("settings-modal-overlay").classList.add("visible");
    stays();
  });
  it("stays out of the box behind the shortcuts help, and works once it is closed", () => {
    press("?");
    expect(byId("shortcuts-overlay").style.display).toBe("flex");
    stays();
    press("Escape");
    press("/");
    expect(document.activeElement).toBe(messageBox());
  });
  it("stays out of the box behind the command palette, even when its field lost the focus", () => {
    press("k", { ctrlKey: true });
    byId("cmd-search").blur();
    stays();
  });
});

describe("the rest of the shortcuts", () => {
  it("the palette's Focus Message Input focuses the same box", () => {
    press("k", { ctrlKey: true });
    const search = byId<HTMLInputElement>("cmd-search");
    expect(document.activeElement).toBe(search);
    search.value = "focus message";
    search.dispatchEvent(new Event("input"));
    expect(byId("cmd-results").textContent).toContain("Focus Message Input");
    press("Enter");
    expect(document.activeElement).toBe(messageBox());
  });

  it("Ctrl+N, Ctrl+J, Ctrl+, and ? still do what they did", () => {
    expect(press("n", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(g.newChat).toHaveBeenCalledTimes(1);
    expect(press("j", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(g.navigate).toHaveBeenCalledWith("agents");
    expect(press(",", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(g.openSettings).toHaveBeenCalledTimes(1);
    expect(press("?").defaultPrevented).toBe(true);
    expect(byId("shortcuts-overlay").style.display).toBe("flex");
  });
});
