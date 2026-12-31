// The empty chat screen is drawn three times: the static #empty in app.html
// (first paint, before any JS), emptyHTML() in home-greeting.js (every later
// render), and the fallback in chat-render.js. Any drift between them is shown
// to every user for the first ~second of every load. The 2026-07-14 report: the
// static copy still carried the retired /hero.jpg card art, so the old artwork
// flashed on top of the new full-photo background on every boot.
//
// Look can't be asserted headlessly; the sync invariants and the greeting's
// words can.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const pub = (f: string) => readFileSync(join(here, "..", "public", f), "utf8");

/** The markup with the whitespace between tags gone, so copies compare by structure. */
const skeleton = (html: string) => html.replace(/>\s+</g, "><").trim();

let appHtml = "";
let greetingJs = "";
let chatRenderJs = "";
let staticEmpty = "";

beforeAll(() => {
  appHtml = pub("app.html");
  greetingJs = pub("js/home-greeting.js");
  chatRenderJs = pub("js/chat-render.js");
  const m = appHtml.match(/<div id="empty">[\s\S]*?\n {8}<\/div>/);
  expect(m, "static #empty block present in app.html").toBeTruthy();
  staticEmpty = m![0];
});

interface FakeElement { textContent: string; placeholder: string; innerHTML: string }
interface Page {
  greeting: FakeElement;
  input: FakeElement;
  messages: FakeElement;
  stored: Map<string, string>;
  api: {
    firstName(full: string): string;
    pickSlot(random: () => number): number;
    greetingText(slot: number, name: string, date: Date): string;
    artShift(windowWidth: number, left: number, width: number, heroWidth: number): number;
    lineCount: number;
  };
  /** The sideways move the hero was last given, as the stylesheet reads it. */
  shift(): string | undefined;
  /** A sidebar opened, closed or was dragged: the chat column is now here. */
  moveColumn(left: number, width: number): void;
  renderEmpty(): void;
  /** The first send: #empty leaves the page and the observer hears of it. */
  send(): void;
}

/** Loads home-greeting.js into a page with an empty chat, as the app does. */
async function load(opts: { name?: string; savedName?: string; random?: number; themePicture?: boolean } = {}): Promise<Page> {
  const WINDOW_WIDTH = 1920;
  let column = { left: 0, width: WINDOW_WIDTH };
  const heroStyle = new Map<string, string>();
  const hero = { offsetWidth: 300, style: { setProperty: (k: string, v: string) => void heroStyle.set(k, v) } };
  const empty = { querySelector: () => hero, getBoundingClientRect: () => column };
  const heard = new Map<string, () => void>();
  const greeting: FakeElement = { textContent: "", placeholder: "", innerHTML: "" };
  const input: FakeElement = { textContent: "", placeholder: "Message Agent X...", innerHTML: "" };
  const messages: FakeElement = { textContent: "", placeholder: "", innerHTML: "" };
  const stored = new Map<string, string>(opts.savedName ? [["lax_greeting_name", opts.savedName]] : []);
  let emptyShown = true;
  let observed: () => void = () => {};
  const window: Record<string, unknown> = {
    innerWidth: WINDOW_WIDTH,
    addEventListener: (type: string, cb: () => void) => void heard.set(type, cb),
  };
  const fields = opts.name ? [{ label: "Location", value: "Texas" }, { label: "Name", value: opts.name }] : [];
  runInNewContext(greetingJs, {
    window,
    document: {
      readyState: "complete",
      addEventListener: () => {},
      querySelector: (sel: string) =>
        sel === "#skin-bg .skin-media" ? (opts.themePicture ? {} : null)
          : emptyShown && sel === "#empty .home-greeting" ? greeting : null,
      getElementById: (id: string) =>
        id === "msg-input" ? input : id === "messages" ? messages : id === "empty" && emptyShown ? empty : null,
    },
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
    },
    MutationObserver: class { constructor(cb: () => void) { observed = cb; } observe() {} },
    apiJson: async () => ({ user: { fields } }),
    Math: Object.assign(Object.create(Math), { random: () => opts.random ?? 0 }),
    Date,
  });
  await new Promise((r) => setTimeout(r, 0));
  const api = window.homeGreeting as Page["api"];
  const renderEmpty = () => { emptyShown = true; (window.renderEmptyInto as (el: FakeElement) => void)(messages); };
  const send = () => { emptyShown = false; observed(); };
  const moveColumn = (left: number, width: number) => { column = { left, width }; heard.get("resize")!(); };
  return { greeting, input, messages, stored, api, renderEmpty, send, shift: () => heroStyle.get("--art-shift"), moveColumn };
}

describe("home empty-state parity (no first-paint flash of stale markup)", () => {
  it("no empty-state copy references the retired hero card art", () => {
    for (const [name, src] of [
      ["app.html", appHtml],
      ["home-greeting.js", greetingJs],
      ["chat-render.js", chatRenderJs],
    ] as const) {
      expect(src, `${name} references hero.jpg`).not.toMatch(/hero\.jpg/);
      expect(src, `${name} references hero-light.png`).not.toMatch(/hero-light\.png/);
      expect(src, `${name} uses the retired .hero-img class`).not.toMatch(/hero-img/);
    }
  });

  it("the static #empty, the generator and the chat-render fallback are one skeleton", async () => {
    const page = await load();
    page.renderEmpty();
    const fallback = chatRenderJs.match(/el\.innerHTML = `(<div id="empty">[^`]*)`/)?.[1].replace(/\\"/g, '"');
    expect(skeleton(staticEmpty)).toBe(page.messages.innerHTML);
    expect(fallback).toBe(page.messages.innerHTML);
  });

  it("static #empty paints no <img> and no words of the greeting before JS runs", () => {
    expect(staticEmpty).not.toMatch(/<img/);
    expect(staticEmpty).toContain('<p class="home-greeting"></p>');
  });

  it("the starter cards are gone from the page, its script and its styles", () => {
    for (const src of [appHtml, greetingJs, chatRenderJs, pub("css/app.css")]) {
      expect(src).not.toMatch(/hl-card|hl-starters|home-launcher|lax_home_style/);
    }
  });
});

describe("the greeting on the empty chat screen", () => {
  const at = (hour: number) => new Date(2026, 11, 30, hour, 15);

  it("says the time of day, by the user's own clock", async () => {
    const { api } = await load();
    expect(api.greetingText(0, "Peter", at(5))).toBe("Good morning, Peter");
    expect(api.greetingText(0, "Peter", at(11))).toBe("Good morning, Peter");
    expect(api.greetingText(0, "Peter", at(12))).toBe("Good afternoon, Peter");
    expect(api.greetingText(0, "Peter", at(16))).toBe("Good afternoon, Peter");
    expect(api.greetingText(0, "Peter", at(17))).toBe("Good evening, Peter");
    expect(api.greetingText(0, "Peter", at(2))).toBe("Good evening, Peter");
  });

  it("every line reads whole with a name and without one", async () => {
    const { api } = await load();
    for (let slot = 0; slot < api.lineCount; slot++) {
      const named = api.greetingText(slot, "Peter", at(9));
      const bare = api.greetingText(slot, "", at(9));
      expect(named).toMatch(/^[A-Z][^,]*, Peter\??$/);
      expect(bare).toBe(named.replace(", Peter", ""));
      expect(bare).not.toMatch(/,|\s$|undefined|null/);
    }
  });

  it("greets by the first name only, and by none when there is none to use", async () => {
    const { api } = await load();
    expect(api.firstName("Pedro Manrique")).toBe("Pedro");
    expect(api.firstName("  Ana  ")).toBe("Ana");
    expect(api.firstName("")).toBe("");
    expect(api.firstName("x".repeat(25))).toBe("");
  });

  it("is the time of day about half the time, and every other line can come up", async () => {
    const { api } = await load();
    expect(api.pickSlot(() => 0.49)).toBe(0);
    const seen = new Set<number>();
    for (let i = 0; i <= 100; i++) {
      const rolls = [0.5, i / 100];
      seen.add(api.pickSlot(() => rolls.shift()!));
    }
    expect([...seen].sort()).toEqual(Array.from({ length: api.lineCount - 1 }, (_, i) => i + 1));
  });

  it("greets at first paint with the name kept from the last open", async () => {
    const page = await load({ savedName: "Pedro Manrique", name: "Pedro Manrique" });
    expect(page.greeting.textContent).toMatch(/^Good (morning|afternoon|evening), Pedro$/);
  });

  it("takes the name from the profile, and keeps it for the next open", async () => {
    const page = await load({ name: "Pedro Manrique" });
    expect(page.greeting.textContent).toMatch(/, Pedro$/);
    expect(page.stored.get("lax_greeting_name")).toBe("Pedro Manrique");
  });

  it("stands without a name when the profile gives none, and drops one the profile no longer gives", async () => {
    expect((await load()).greeting.textContent).toMatch(/^Good (morning|afternoon|evening)$/);
    const page = await load({ savedName: "Pedro" });
    expect(page.greeting.textContent).toMatch(/^Good (morning|afternoon|evening)$/);
    expect(page.stored.get("lax_greeting_name")).toBe("");
  });

  it("keeps one line for the whole app open, across re-renders of the empty screen", async () => {
    const page = await load({ name: "Ana", random: 0.9 });
    const first = page.greeting.textContent;
    expect(first).not.toMatch(/^Good /);
    page.renderEmpty();
    page.renderEmpty();
    expect(page.greeting.textContent).toBe(first);
  });
});

describe("where the wordmark and the greeting sit", () => {
  it("on a theme's picture, which fills the window, they stay on the middle of the window", async () => {
    const page = await load({ themePicture: true });
    expect(page.shift()).toBe("0px");
    page.moveColumn(274, 1646); // left sidebar open
    expect(page.shift()).toBe("-137px");
    page.moveColumn(0, 1648); // right panel open
    expect(page.shift()).toBe("136px");
    page.moveColumn(274, 1388); // both open, the column a little left of the middle
    expect(page.shift()).toBe("-8px");
    page.moveColumn(0, 1920);
    expect(page.shift()).toBe("0px");
  });

  it("they stop at the column's edge, never under a sidebar", async () => {
    const page = await load({ themePicture: true });
    page.moveColumn(1400, 520);
    expect(page.shift()).toBe("-110px");
    page.moveColumn(1700, 220); // narrower than the hero: it stays where the column puts it
    expect(page.shift()).toBe("0px");
    expect(page.api.artShift(1920, 0, 400, 300)).toBe(50);
  });

  it("on the app's own art, which fills the chat column, they stay in the column's middle", async () => {
    const page = await load();
    page.moveColumn(274, 1646);
    expect(page.shift()).toBe("0px");
  });

  it("a fresh empty chat is placed as it is drawn, and the stylesheet applies the move", async () => {
    const page = await load({ themePicture: true });
    page.moveColumn(274, 1646);
    page.renderEmpty();
    expect(page.shift()).toBe("-137px");
    expect(pub("css/app.css")).toMatch(/\.home-hero\{[^}]*transform:translateX\(var\(--art-shift,0px\)\)/);
    for (const hears of ["new ResizeObserver(centerOnArt)", "getElementById('chat-main')", "'lax-skin-painted', centerOnArt"]) {
      expect(greetingJs).toContain(hears);
    }
  });
});

describe("the example request in the composer", () => {
  it("shows on the empty screen, changes with each new empty chat, and leaves on the first send", async () => {
    const page = await load();
    const first = page.input.placeholder;
    expect(first).not.toBe("Message Agent X...");
    page.renderEmpty();
    expect(page.input.placeholder).not.toBe(first);
    expect(page.input.placeholder).not.toBe("Message Agent X...");
    page.send();
    expect(page.input.placeholder).toBe("Message Agent X...");
  });

  it("leaves a placeholder another part of the app set, such as a room's", async () => {
    const page = await load();
    page.input.placeholder = "Tell the room what you need (its lead answers), or @ an agent";
    page.renderEmpty();
    page.send();
    expect(page.input.placeholder).toBe("Tell the room what you need (its lead answers), or @ an agent");
  });

  it("starts from the placeholder app.html ships", () => {
    expect(appHtml).toContain('placeholder="Message Agent X..."');
    expect(greetingJs).toContain("'Message Agent X...'");
  });
});
