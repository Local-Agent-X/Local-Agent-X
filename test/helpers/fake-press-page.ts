/**
 * A page for press tests that need no browser: the document of the test itself
 * (happy-dom), pressed by either backend, with the browser tool, its gates and
 * both backends real. happy-dom draws nothing, so every element gets a line of its
 * own; the mouse goes to a line, a key to what has the focus, and a press is noted
 * instead of made. The look at the press (src/browser/isolated-read.ts) reads that
 * line or the focus with the names and controls of the source itself
 * (src/browser/control-facts.ts); what else it tells of a page is held to real
 * pages in the browser-money-press tests. These tests never skip.
 *
 * Imports nothing of the source at the top, since the mocks that use it stand in
 * for it.
 */
import type { Page } from "playwright";

const LINE = 30;
export const URL_NOW = { is: "https://shop.example/a" };
export interface Card { toolName: string; context: string }
export const fake = {
  manager: null as unknown,
  cards: [] as Card[],
  /** Answers a card; what it does to the page happens while the card is open. */
  answer: (async () => true) as (nth: number) => Promise<boolean>,
  pressed: [] as string[],
  /** Called before each wait for the page to settle, and each wait for a selector. */
  onWait: null as null | (() => void),
  /** The mouse has come to the element. */
  onMouse: null as null | ((el: Element | null) => void),
  mouse: 0,
};

const at = (y: number): Element | null => document.querySelectorAll("*")[Math.floor(y / LINE)] ?? null;
const reads = (el: Element | null) => (el?.id || (el?.textContent ?? "").replace(/\s+/g, " ").trim());
const press = (el: Element | null) => { fake.pressed.push(reads(el?.closest("button,a,input,[role=button]") ?? el)); };
const inPage = async (script: string) => new Function(`return ${script}`)() as unknown;
const move = (y: number) => { fake.mouse = y; fake.onMouse?.(at(y)); };
/** The browser's own answer to Enter in a field: its form's button. */
const keyed = (): Element | null => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  return el.tagName === "INPUT" ? el.closest("form")?.querySelector("button,input[type=submit]") ?? el : el;
};

type Original = () => Promise<unknown>;
export const stability = () => ({ waitForStability: async () => { fake.onWait?.(); } });
export const bridge = async (original: Original) => ({
  ...(await original() as object),
  browserExec: async (_view: string, script: string) => inPage(script),
  browserInput: async (_view: string, event: { type: string; y: number; keyCode?: string }) => {
    if (event.type === "mouseMove") move(event.y);
    if (event.type === "mouseDown") press(at(event.y));
    if (event.type === "keyDown" && /^(?:Enter|Space)$/.test(event.keyCode ?? "")) press(keyed());
  },
  browserLifecycle: async () => ({ ping: {} }),
});
export const backends = () => ({
  getBrowserManager: () => fake.manager, closeBrowser: async () => {}, withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
  resetWedgedBrowser: async () => "cdp-reset", BrowserWedgeError: class BrowserWedgeError extends Error {},
});
export const approvals = () => ({
  getApprovalManager: () => ({ requestApprovalDetailed: async (card: Card) => { fake.cards.push(card); return { approved: await fake.answer(fake.cards.length) }; } }),
});

interface Facts { name: string }
export const isolatedRead = async (original: Original) => {
  const { FACTS_HELPERS } = await import("../../src/browser/control-facts.js");
  const { PAYMENT_STATED_SCRIPT } = await import("../../src/browser/payment-stated.js");
  const controlsOf = new Function("el", `${FACTS_HELPERS}; return el ? pressedControls(el) : [];`) as (el: Element | null) => Facts[];
  const look = async (_tab: unknown, script: string) => {
    const [, y] = /lx = [\d.]+, ly = ([\d.]+)/.exec(script) ?? [];
    const el = y === undefined ? keyed() : at(Number(y));
    const controls = controlsOf(el), name = controls[0]?.name ?? "", control = el?.closest("button,a,input,[role=button]") ?? el;
    return {
      url: URL_NOW.is, card: { field: document.querySelector('[autocomplete^="cc-"]') !== null, number: false, expiry: false, code: false }, frames: [], unread: [],
      inFrame: false, pressedFrame: "", frameRead: false, inert: false, link: false, ownForm: false, opens: false, wallet: false, formTo: "",
      label: name, names: name ? [name] : [], tag: control?.tagName ?? "", ident: [control?.id, control?.getAttribute("name")].filter(Boolean).join(" "), controls,
      ...(script.includes("facts.stated") ? { stated: String(await inPage(PAYMENT_STATED_SCRIPT)) } : {}),
    };
  };
  return { ...(await original() as object), readPage: look, readView: look, runApart: async (_tab: unknown, script: string) => inPage(script), tabAddress: async () => URL_NOW.is, tabSteps: async () => [] };
};

/** The document as Playwright shows it, with the selectors its engines read. */
export async function driverPage(): Promise<Page> {
  const { kindSelector } = await import("../../src/browser/ref-fit.js");
  const said = (el: Element) => el.getAttribute("aria-label") ?? el.textContent ?? "";
  const handle = (el: Element) => ({
    evaluate: async (fn: (el: Element) => unknown) => fn(el), boundingBox: async () => el.getBoundingClientRect(), scrollIntoViewIfNeeded: async () => {},
    waitForElementState: async () => {}, hover: async () => { move(el.getBoundingClientRect().top); }, click: async () => press(el),
  });
  const found = (els: Element[]): Record<string, unknown> => ({
    count: async () => els.length, evaluateAll: async (fn: (els: Element[], of: unknown) => unknown, of: unknown) => fn(els, of),
    first: () => ({ ...handle(els[0]), elementHandle: async () => handle(els[0]) }), nth: (i: number) => ({ ...handle(els[i]), elementHandle: async () => handle(els[i]) }),
  });
  const byText = (form: RegExp) => [...document.body.querySelectorAll("*")].filter((el) => form.test(el.textContent ?? "") && ![...el.children].some((c) => form.test(c.textContent ?? "")));
  const byRole = (role: string, name?: RegExp) => [...document.querySelectorAll(kindSelector(role))].filter((el) => !name || name.test(said(el)));
  const engine = (selector: string): Element[] => {
    const text = /^text="?(.*?)"?$/.exec(selector), role = /^role=(\w+)(?:\[name="(.*)"\])?$/.exec(selector), xpath = /^(?:xpath=)?(\/\/.*)$/.exec(selector);
    if (text) return byText(new RegExp(text[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
    if (role) return byRole(role[1], role[2] === undefined ? undefined : new RegExp(role[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
    if (xpath) return /^\/\/button$/.test(xpath[1]) ? [...document.querySelectorAll("button")] : [];
    return selector.startsWith("xpath=") ? [] : [...document.querySelectorAll(selector)];
  };
  return {
    url: () => URL_NOW.is, title: async () => "", isClosed: () => false, viewportSize: () => ({ width: 1000, height: 9000 }), frames: () => [], mainFrame: () => null,
    waitForTimeout: async () => {}, waitForSelector: async () => { fake.onWait?.(); }, evaluate: inPage,
    mouse: { move: async (_x: number, y: number) => move(y), down: async () => press(at(fake.mouse)), up: async () => {} },
    keyboard: { down: async (key: string) => { if (key === "Enter" || key === "Space") press(keyed()); }, up: async () => {} },
    locator: (selector: string) => found(engine(selector)),
    getByRole: (role: string, { name }: { name?: RegExp } = {}) => found(byRole(role, name)),
    getByText: (form: RegExp) => found(byText(form)),
  } as unknown as Page;
}

/** Both backends over the document. */
export const FAKE_BROWSERS: Record<string, () => Promise<unknown>> = {
  "external Chrome": async () => {
    const [{ BrowserManager }, { ObservationRegistry }, page] = [await import("../../src/browser/manager.js"), await import("../../src/browser/observation.js"), await driverPage()];
    return Object.assign(Object.create(BrowserManager.prototype) as object, { registry: new ObservationRegistry(), page, getPage: async () => page, pressPage: async () => page, getCurrentUrl: () => URL_NOW.is, fingerprint: async () => "" });
  },
  "the in-app browser": async () => {
    const [{ ElectronInAppBackend }, { ObservationRegistry }, page] = [await import("../../src/browser/in-app-backend.js"), await import("../../src/browser/observation.js"), await driverPage()];
    const registry = new ObservationRegistry();
    const own = {
      viewId: "v", page, state: { url: URL_NOW.is }, activeTab: { registry }, ensureView: async () => {}, getCurrentUrl: () => URL_NOW.is, fingerprint: async () => "",
      observe: () => registry.observe(page), snapshot: async () => ObservationRegistry.format(await registry.observe(page)),
    };
    return Object.create(ElectronInAppBackend.prototype, Object.fromEntries(Object.entries(own).map(([k, value]) => [k, { value }]))) as unknown;
  },
};

/** Lines for the elements, nothing asked and nothing pressed yet. */
export function layOut(): void {
  Object.assign(fake, { cards: [], pressed: [], answer: async () => true, onWait: null, onMouse: null, mouse: 0 });
  URL_NOW.is = "https://shop.example/a";
  document.body.innerHTML = "";
  document.documentElement.lang = "en";
  Object.assign(document, { elementFromPoint: (_x: number, y: number) => at(y) });
  Object.defineProperty(document.documentElement, "clientWidth", { value: 1000, configurable: true });
  Object.defineProperty(document.documentElement, "clientHeight", { value: 9000, configurable: true });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const top = [...document.querySelectorAll("*")].indexOf(this) * LINE;
    return { x: 0, y: top, left: 0, top, width: 200, height: 20, right: 200, bottom: top + 20 } as DOMRect;
  };
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
  Element.prototype.scrollIntoView = () => {};
}
