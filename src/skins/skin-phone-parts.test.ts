/**
 * The paired phone draws a theme's message, reply, message box and buttons from the
 * same stylesheet as the window (skin-phone-parts.ts): only values it can draw as they
 * are get through, and the rest is left out rather than guessed at.
 */
import { describe, expect, it } from "vitest";
import { PART_OF_SELECTOR, skinPhoneParts } from "./skin-phone-parts.js";
import { SKIN_STYLE_HOOKS } from "./skin-style.js";

describe("skinPhoneParts", () => {
  it("reads each part's background, text, border, radius and glow", () => {
    const css = `
      .msg.user { background: linear-gradient(135deg, rgba(245,122,18,.30), rgba(211,32,27,.22)) !important;
                  border: 1.5px solid rgba(255,138,31,.7); box-shadow: 0 0 14px rgba(255,138,31,.25); border-radius: 18px; }
      .msg.assistant { background-color: #101830; color: #e8f0ff; }
      #input-box { border: 2px solid #ff8a1f; }
      .input-btn { background: #1b4da8; color: white; }`;
    expect(skinPhoneParts(css)).toEqual({
      userMessage: {
        background: "linear-gradient(135deg, rgba(245,122,18,.30), rgba(211,32,27,.22))",
        border: { width: 1.5, color: "rgba(255,138,31,.7)" },
        shadow: "0 0 14px rgba(255,138,31,.25)",
        radius: 18,
      },
      reply: { background: "#101830", text: "#e8f0ff" },
      messageBox: { border: { width: 2, color: "#ff8a1f" } },
      button: { background: "#1b4da8", text: "white" },
    });
  });

  it("resolves :root variables, and leaves out a value whose variable is missing", () => {
    const css = `:root { --gold: #FFC43A; } .msg.user { color: var(--gold); background: var(--nope); }`;
    expect(skinPhoneParts(css)).toEqual({ userMessage: { text: "#FFC43A" } });
  });

  it("leaves out pictures, keeping the colour beside one", () => {
    expect(skinPhoneParts(".msg.user { background: url(stone.png) }")).toEqual({});
    expect(skinPhoneParts(".msg.user { background: #222 url(stone.png) no-repeat }")).toEqual({ userMessage: { background: "#222" } });
  });

  it("refuses what the phone cannot draw as it is", () => {
    const css = `.msg.user { border-radius: 50%; box-shadow: 0 0 1em red; color: currentColor;
                 background: radial-gradient(circle, #000, #fff); }`;
    expect(skinPhoneParts(css)).toEqual({});
  });

  it("takes only the exact selectors, later rules over earlier, and skips at-rules and states", () => {
    const css = `/* a { } */ @font-face { font-family: X; src: url(x.ttf); }
      @media (max-width: 600px) { .msg.user { color: #111 } }
      .msg.user:hover { color: #222 } #sidebar .msg.user { color: #333 }
      .msg.user { color: #444 } .msg.user, .other { color: #555 }`;
    expect(skinPhoneParts(css)).toEqual({ userMessage: { text: "#555" } });
  });

  it("names only parts of the window the stylesheet can style", () => {
    const hooks = new Set(SKIN_STYLE_HOOKS.map(([sel]) => sel));
    for (const sel of Object.keys(PART_OF_SELECTOR)) expect(hooks.has(sel)).toBe(true);
  });
});
