import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SKIN_STYLE_HOOKS, SkinStyleError, checkSkinStyle, styleFiles } from "./skin-style.js";

const files = new Set(["stone.png", "runescape.woff2"]);
const ok = (css: string) => checkSkinStyle(css, files);
const refused = (css: string) => expect(() => ok(css)).toThrow(SkinStyleError);

describe("a theme stylesheet", () => {
  it("restyles the window with its own pictures and fonts", () => {
    const css = `@font-face { font-family: "RS"; src: url(runescape.woff2) format("woff2"); }
body { font-family: "RS", sans-serif; text-shadow: 1px 1px #000; }
#sidebar { background: url("stone.png") repeat; }
.msg.user::before { content: "Kaleb: \\201C"; }
@media (max-width: 800px) { #agent-feeds { display: none; } }
@keyframes wobble { 50% { transform: rotate(4deg); } }`;
    expect(ok(css)).toBe(css);
    expect(styleFiles(css).sort()).toEqual(["runescape.woff2", "stone.png"]);
  });

  it("reaches no network", () => {
    refused(`body { background: url(https://evil.example/x.png); }`);
    refused(`body { background: url("//evil.example/x.png"); }`);
    refused(`@import "https://evil.example/a.css";`);
    refused(`body { background: image-set("https://evil.example/x.png" 1x); }`);
    refused(`body { background: -webkit-image-set("x.png" 1x); }`);
    refused(`body { background: image("https://evil.example/x.png"); }`);
    refused(`@font-face { src: src("https://evil.example/f.woff2"); }`);
  });

  it("names only files the theme has", () => {
    refused(`body { background: url(missing.png); }`);
    refused(`body { background: url(../secrets.png); }`);
  });

  it("cannot hide a URL behind an escape or break out of the sheet", () => {
    refused(`body { background: u\\72l(https://evil.example/x.png); }`);
    refused(`@\\69mport "x.css";`);
    refused(`body { color: red; } }`);
    refused(`body { color: red;`);
    refused(`body { content: "unclosed }`);
    refused(`/* unclosed`);
    refused(`@layer lax { body { color: red } }`);
  });
});

describe("the parts of the window a theme can style", () => {
  const sources = [
    readFileSync("public/app.html", "utf8"),
    readFileSync("public/css/app.css", "utf8"),
    ...readdirSync("public/js").filter((f) => f.endsWith(".js")).map((f) => readFileSync(join("public/js", f), "utf8")),
  ].join("\n");
  it.each(SKIN_STYLE_HOOKS.filter(([sel]) => /[#.]/.test(sel)))("%s is in the app", (selector) => {
    for (const part of selector.match(/[#.][A-Za-z0-9_-]+/g) ?? []) {
      const name = part.slice(1);
      expect(sources.includes(part[0] === "#" ? `id="${name}"` : name), `${part} in ${selector}`).toBe(true);
    }
  });
});
