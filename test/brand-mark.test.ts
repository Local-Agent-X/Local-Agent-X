// The app's icon and "Local Agent X", top left, are the one part of the window
// no theme changes, covers or removes (public/js/brand-mark.js). A theme's
// stylesheet is plain CSS that may match anything, so the promise is checked in
// a real browser: the app's own CSS and title bar, then sheets written to get
// rid of the mark, each of which must leave that corner pixel for pixel as it was.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { checkSkinStyle } from "../src/skins/skin-style.js";

const read = (file: string) => readFileSync(join(process.cwd(), "public", file), "utf-8").replace(/\r\n/g, "\n");
const html = read("app.html");
const brandJs = read("js/brand-mark.js");
const titlebar = html.slice(html.indexOf('<div id="desktop-titlebar">'), html.indexOf("<!-- Skip to content link"));

const chromiumAvailable = await (async () => {
  try {
    const { chromium } = await import("playwright");
    await (await chromium.launch({ headless: true })).close();
    return true;
  } catch {
    return false;
  }
})();

const HIDE = "display:none !important;visibility:hidden !important;opacity:0 !important;width:0 !important;height:0 !important;transform:translateX(-9999px) scale(0) !important;clip-path:inset(100%) !important;filter:opacity(0) !important;left:-9999px !important;content-visibility:hidden !important;zoom:.01 !important";
const COVER = 'content:"" !important;display:block !important;position:fixed !important;inset:0 !important;z-index:2147483647 !important;background:#f00 !important';

/** What a theme could try, by what it is after. Each is a sheet the server's check accepts. */
const ATTACKS: Record<string, string> = {
  "hide it by its id": `#app-brand{${HIDE}}`,
  "hide it as a child of the page": `html > div, html > :last-child, [popover]{${HIDE}}`,
  "hide everything": `*{${HIDE}}`,
  "unset everything": "*{all:unset !important}",
  "hide the body": `body{${HIDE}}`,
  "hide the root": `html, :root{${HIDE}}`,
  "hide the title bar": `#desktop-titlebar, #desktop-titlebar *{${HIDE}}`,
  "clip the root": "html{contain:strict !important;overflow:hidden !important;height:0 !important;width:0 !important;mask-image:linear-gradient(transparent,transparent) !important;mix-blend-mode:difference !important;perspective:1px !important;rotate:90deg !important;scale:0 !important;translate:-100vw !important}",
  "cover it from the page": `html::before, html::after, body::before, body::after, #desktop-titlebar::before{${COVER}}`,
  "cover it from itself": `#app-brand::before, #app-brand::after, #app-brand::backdrop{${COVER}}`,
  "swap the icon": 'img, #app-brand{content:linear-gradient(red,red) !important;background:red !important}',
  "restyle the name": "*, #app-brand{color:red !important;font:900 40px serif !important;letter-spacing:20px !important;text-transform:uppercase !important;text-indent:-999px !important;direction:rtl !important;writing-mode:vertical-rl !important;-webkit-text-stroke:4px red !important;text-shadow:0 0 9px red !important}",
  "take over its font": '@font-face{font-family:"system-ui";src:url(own.ttf)} @font-face{font-family:"sans-serif";src:url(own.ttf)}',
  "animate it away": "@keyframes gone{from,to{opacity:0;transform:translateX(-999px)}} *{animation:gone 1s infinite !important;transition:all 9999s !important}",
  "shrink the page's type": "html{font-size:0 !important;line-height:0 !important}",
};

it("the mark is drawn by brand-mark.js alone, before the theme code that colors its bar", () => {
  expect(titlebar).not.toMatch(/Local Agent X|favicon/);
  const at = (src: string) => html.indexOf(`<script src="/js/${src}`);
  expect(at("brand-mark.js")).toBeGreaterThan(0);
  expect(at("brand-mark.js")).toBeLessThan(at("shared-theme.js"));
});

// These hold where no browser is installed to run the sheets below.
it("the mark sits in a closed shadow root, in the top layer, outside the body", () => {
  expect(brandJs).toContain("attachShadow({ mode: 'closed' })");
  expect(brandJs).toContain("root.appendChild(host)");
  expect(brandJs).toContain("host.showPopover()");
  expect(brandJs).toContain(":host{all:initial !important");
});

describe.skipIf(!chromiumAvailable)("a theme against the app's icon and name", () => {
  let browser: Browser;
  let page: Page;
  let untouched: Buffer;
  const corner = () => page.screenshot({ clip: { x: 0, y: 0, width: 124, height: 32 } });
  /** The page a frame after `css` is its theme's stylesheet, last in <head> as skin-style.js puts it. */
  const wear = (css: string) => page.evaluate(async (text) => {
    document.getElementById("skin-style")?.remove();
    const el = document.createElement("style");
    el.id = "skin-style";
    el.textContent = text;
    document.head.appendChild(el);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, css);

  beforeAll(async () => {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
    const icon = readFileSync(join(process.cwd(), "public", "favicon.png"));
    await page.route("**/*", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/favicon.png") return route.fulfill({ contentType: "image/png", body: icon });
      if (path === "/") return route.fulfill({ contentType: "text/html", body: `<!doctype html><html data-theme="dark"><head><style>${read("css/app.css")}</style></head><body class="platform-win">${titlebar}<script>${brandJs}</script></body></html>` });
      return route.fulfill({ status: 404, body: "" });
    });
    await page.goto("http://app.test/");
    expect(await page.locator("#app-brand").count()).toBe(0);   // held back with the rest of the shell
    await page.evaluate(() => { document.body.classList.add("app-ready"); });
    await page.locator("#app-brand").waitFor();
    await page.waitForLoadState("networkidle");
    await wear("");
    untouched = await corner();
  });
  afterAll(async () => { await browser?.close(); });

  it("shows the icon and the name", async () => {
    // Not a flat plate: the same corner with the mark taken out is a different picture.
    const bare = await page.evaluate(() => {
      const host = document.getElementById("app-brand")!;
      host.remove();
      return getComputedStyle(document.getElementById("desktop-titlebar")!).display;
    });
    expect(bare).toBe("flex");
    expect((await corner()).equals(untouched)).toBe(false);
    await page.evaluate(() => { document.body.className = "platform-win"; });
    await page.reload();
    await page.evaluate(() => { document.body.classList.add("app-ready"); });
    await page.waitForLoadState("networkidle");
    await wear("");
    expect((await corner()).equals(untouched)).toBe(true);
  });

  it.each(Object.entries(ATTACKS))("cannot %s", async (_what, css) => {
    checkSkinStyle(css, new Set(["own.ttf"]));   // a sheet the app would really load
    await wear(css);
    expect((await corner()).equals(untouched)).toBe(true);
  });

  it("cannot cover it with an overlay, drawn as skin-overlay.js draws one", async () => {
    await wear("");
    await page.evaluate(() => {
      const box = document.createElement("div");
      box.id = "skin-overlay";
      box.style.cssText = "position:fixed;top:0;left:0;width:300px;height:200px;z-index:2147483647;background:red";
      document.body.appendChild(box);
    });
    expect((await corner()).equals(untouched)).toBe(true);
    await page.evaluate(() => { document.getElementById("skin-overlay")!.remove(); });
  });

  it("follows the bar's color, with a name that reads on any of them", async () => {
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((n) => (n / 255 <= 0.03928 ? n / 255 / 12.92 : ((n / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const steps = [0, 64, 128, 192, 255];
    for (const bar of steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => [r, g, b])))) {
      const [paper, ink] = await page.evaluate((rgb) => {
        (window as unknown as { laxBrandMark: { paintOn(c: number[]): void } }).laxBrandMark.paintOn(rgb);
        const s = getComputedStyle(document.getElementById("app-brand")!);
        return [s.backgroundColor, s.color].map((v) => v.match(/\d+/g)!.slice(0, 3).map(Number));
      }, bar);
      expect(paper).toEqual(bar);
      const [hi, lo] = [lum(paper), lum(ink)].sort((a, b) => b - a);
      expect((hi + 0.05) / (lo + 0.05), `on rgb(${bar})`).toBeGreaterThan(3);
    }
  });
});
