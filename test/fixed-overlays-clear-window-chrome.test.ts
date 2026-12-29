import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// A position:fixed element is placed against the viewport, and on Windows the
// app's own 32px titlebar draws over the viewport's top (z 99999). A fixed
// banner, drawer or backdrop that starts at the top therefore loses its first
// 32px: the voice warning showed half cut off. And a backdrop that centres its
// dialog with plain `align-items:center` pushes a dialog taller than the window
// past BOTH edges, where no scroll reaches it: the Email setup form's fields and
// Save button could not be reached. app.css owns the fix once: --chrome-top and
// the .window-overlay rule (safe centring, scrolls). This scan fails any fixed
// element in the shipped UI that goes around them.

const root = join(process.cwd(), "public");

// Fixed elements allowed at the very top, each with why it is right there.
const TOP_ALLOWED: Array<{ file: string; marker: string; reason: string }> = [
  { file: "css/app.css", marker: "#desktop-titlebar{display:flex", reason: "it is the window chrome" },
  { file: "js/brand-mark.js", marker: "position:fixed !important;top:0 !important;left:0 !important", reason: "the app's icon and name, the titlebar's left end" },
  { file: "css/app.css", marker: "#sidebar-controls{position:fixed", reason: "rides inside the titlebar on Windows, z-index above it" },
  { file: "css/app.css", marker: "#sidebar-agents-controls{position:fixed", reason: "rides inside the titlebar on Windows, z-index above it" },
  { file: "css/app.css", marker: "body::after{content:''", reason: "decorative scanlines, pointer-events:none" },
  { file: "css/app.css", marker: "#skin-bg,#fx-canvas,#fx-frame{", reason: "the skin's background layer, behind everything" },
  { file: "css/browser-workspace.css", marker: "body.browser-chat-overlay-renderer", reason: "its own overlay window, which has no titlebar" },
  { file: "drive-orb.html", marker: "#voice-sphere-root", reason: "its own frameless window, which has no titlebar" },
  { file: "js/mockup-page-edit.js", marker: "host.style.cssText = 'all:initial!important", reason: "drawn inside the edited app's own frame, which has no titlebar" },
];

function shippedUiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "vendor") out.push(...shippedUiFiles(path));
    } else if (/\.(css|js|html)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

// The declarations around one `position:fixed`: its CSS block or its inline
// style string, bounded by the nearest brace or quote on each side.
function declarationsAround(text: string, at: number): { start: number; body: string } {
  const opens = ["{", '"', "'", "`"].map(c => text.lastIndexOf(c, at));
  const start = Math.max(...opens) + 1;
  const closes = ["}", '"', "'", "`"].map(c => text.indexOf(c, at)).filter(i => i >= 0);
  const end = closes.length ? Math.min(...closes) : text.length;
  return { start, body: text.slice(start, end) };
}

function fixedDeclarations() {
  const found: Array<{ file: string; line: number; body: string; context: string }> = [];
  for (const path of shippedUiFiles(root)) {
    const text = readFileSync(path, "utf-8");
    const file = relative(root, path).replace(/\\/g, "/");
    for (const match of text.matchAll(/position\s*:\s*fixed/g)) {
      const { start, body } = declarationsAround(text, match.index!);
      const line = text.slice(0, match.index).split("\n").length;
      const context = text.slice(Math.max(0, start - 200), start + body.length);
      found.push({ file, line, body, context });
    }
  }
  return found;
}

const startsAtTop = (body: string) =>
  /(^|[;\s{])inset\s*:\s*0(?![.\d])/.test(body)
  || /(^|[;\s{])top\s*:\s*0(?![.\d])/.test(body)
  || [...body.matchAll(/(^|[;\s{])top\s*:\s*(\d+(?:\.\d+)?)px/g)].some(m => Number(m[2]) < 32);

// A backdrop spans the window top to bottom; a bar or toast does not.
const coversWindowHeight = (body: string) =>
  /(^|[;\s{])inset\s*:/.test(body)
  || (/(^|[;\s{])top\s*:/.test(body) && /(^|[;\s{])bottom\s*:/.test(body));

describe("fixed elements clear the window chrome", () => {
  const declarations = fixedDeclarations();

  it("finds the fixed elements it checks", () => {
    expect(declarations.length).toBeGreaterThan(20);
  });

  it("no fixed element starts under the titlebar without --chrome-top", () => {
    const offenders = declarations
      .filter(d => startsAtTop(d.body) && !d.body.includes("--chrome-top"))
      .filter(d => !TOP_ALLOWED.some(a => a.file === d.file && d.context.includes(a.marker)))
      .map(d => `${d.file}:${d.line}  ${d.body.trim().slice(0, 120)}`);
    expect(offenders, "start it at var(--chrome-top) (app.css), or for a dialog backdrop use class=\"window-overlay\"").toEqual([]);
  });

  it("no fixed backdrop centres its dialog unsafely", () => {
    const offenders = declarations
      .filter(d => coversWindowHeight(d.body) && /align-items\s*:\s*center/.test(d.body))
      .map(d => `${d.file}:${d.line}  ${d.body.trim().slice(0, 120)}`);
    expect(offenders, "a dialog backdrop uses class=\"window-overlay\": it centres only while the dialog fits, and scrolls").toEqual([]);
  });

  it("the shared overlay rule starts below the chrome, centres safely and scrolls", () => {
    const css = readFileSync(join(root, "css", "app.css"), "utf-8");
    expect(css).toMatch(/body\.platform-win\{--chrome-top:32px\}/);
    const rule = css.match(/\.window-overlay,[^{]*\{([^}]*)\}/);
    expect(rule, ".window-overlay rule in app.css").not.toBeNull();
    expect(rule![1]).toContain("position:fixed");
    expect(rule![1]).toContain("inset:var(--chrome-top) 0 0 0");
    expect(rule![1]).toContain("align-items:safe center");
    expect(rule![1]).toContain("overflow-y:auto");
  });
});
