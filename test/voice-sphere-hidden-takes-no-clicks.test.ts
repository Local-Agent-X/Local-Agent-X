// @vitest-environment happy-dom
/// <reference lib="dom" />
//
// Hiding the voice sphere only faded its root out. The parts inside it that
// turn pointer events back on for themselves kept taking clicks meant for the
// chat underneath, and its two buttons could still be reached with Tab.
//
// Builds the sphere with its REAL show/hide/setMode and styles it with the real
// voice-sphere.css; only the WebGL, audio and animation modules are stubbed.
// happy-dom has no layout or hit-testing, so this reads computed styles: it
// does not show a click landing on the chat.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

vi.mock("../public/js/voice-sphere/scene.js", () => ({ initThree: () => {}, resize: () => {} }));
vi.mock("../public/js/voice-sphere/audio.js", () => ({ ensureBuffers: () => {}, playStartupChime: () => {} }));
vi.mock("../public/js/voice-sphere/animation.js", () => ({ tick: () => {} }));
vi.mock("../public/js/voice-sphere/morph.js", () => ({ morphTo: () => {}, baseSphereCopy: () => {}, genCloud: () => {} }));

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/css/voice-sphere.css"), "utf8");
const PARTS = [".vs-canvas-wrap", "canvas", ".vs-mode-toggle", ".vs-back-btn"];
const MODES = ["split", "fullscreen", "floating"];

let sphere: { show(mode: string): void; hide(): void };
const root = () => document.getElementById("voice-sphere-root") as HTMLElement;

/**
 * Reads the root and every part, keyed by name. It reads a copy put in the
 * sphere's place: happy-dom keeps which rules an element matched after a class
 * change two levels up, so the canvas itself would still answer as hidden.
 */
function ofEveryPart(read: (el: HTMLElement) => string): Record<string, string> {
  const live = root();
  const copy = live.cloneNode(true) as HTMLElement;
  live.replaceWith(copy);
  const found = [copy, ...copy.querySelectorAll<HTMLElement>("*")].map((el) => [
    el === copy ? "root" : PARTS.find((p) => el.matches(p)) ?? el.outerHTML,
    read(el),
  ]);
  copy.replaceWith(live);
  return Object.fromEntries(found);
}
/** pointer-events is inherited in a browser, but not by happy-dom's getComputedStyle. */
function pointerEvents(el: Element | null): string {
  if (!el) return "auto";
  return getComputedStyle(el).pointerEvents || pointerEvents(el.parentElement);
}
const pointerEventsOfAll = () => ofEveryPart(pointerEvents);
const visibilityOfAll = () => ofEveryPart((el) => getComputedStyle(el).visibility || "visible");
const all = (value: string) => Object.fromEntries(["root", ...PARTS].map((name) => [name, value]));

beforeAll(async () => {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  sphere = await import("../public/js/voice-sphere/lifecycle.js");
});

describe("the voice sphere's parts", () => {
  it("covers every mode the stylesheet defines", () => {
    const inCss = new Set([...css.matchAll(/\.vs-mode-([a-z]+)/g)].map((m) => m[1]));
    inCss.delete("toggle"); // the button that cycles the modes
    expect([...inCss].sort()).toEqual([...MODES].sort());
  });

  it.each(MODES)("take no pointer events once hidden in %s mode", (mode) => {
    sphere.show(mode);
    sphere.hide();
    expect(root().className).toContain(`vs-mode-${mode}`);
    expect(pointerEventsOfAll()).toEqual(all("none"));
  });

  it.each(MODES)("cannot be focused once hidden in %s mode", (mode) => {
    sphere.show(mode);
    sphere.hide();
    expect(visibilityOfAll()).toEqual(all("hidden"));
  });

  it("take no pointer events when hidden in the middle of a drag", () => {
    sphere.show("floating");
    root().classList.add("vs-dragging");
    sphere.hide();
    expect(pointerEventsOfAll()).toEqual(all("none"));
    root().classList.remove("vs-dragging");
  });

  it.each([
    ["split", { ...all("auto"), root: "none" }],
    ["fullscreen", all("auto")],
    ["floating", all("auto")],
  ])("stay visible and as clickable as before while shown in %s mode", (mode, expected) => {
    sphere.show(mode);
    sphere.hide();
    sphere.show(mode);
    expect(pointerEventsOfAll()).toEqual(expected);
    expect(visibilityOfAll()).toEqual(all("visible"));
  });
});

describe("the voice sphere's fade", () => {
  it("still fades and shrinks over 0.32s, and stays visible until it has", () => {
    sphere.show("fullscreen");
    expect(getComputedStyle(root()).opacity || "1").toBe("1");
    sphere.hide();
    const hidden = getComputedStyle(root());
    expect(hidden.opacity).toBe("0");
    const transition = hidden.getPropertyValue("transition").split(",").map((t) => t.trim());
    expect(transition).toContain("opacity 0.32s ease");
    expect(transition).toContain("transform 0.32s ease");
    expect(transition).toContain("visibility 0.32s ease");
  });
});
