/**
 * What the browser money-press tests share: one real page in a real headless
 * Chromium, driven through the browser tool by either backend. A test file
 * mocks the modules with money-press-seam.ts before it
 * imports this.
 */
import type { Browser, Page } from "playwright";
import { createBrowserTools } from "../../src/tools/browser-tools/index.js";
import { _resetMoneyPressGateForTest } from "../../src/tools/browser-tools/money-press-gate.js";
import { _resetPurchaseGuardForTest } from "../../src/tools/browser-tools/purchase-guard.js";
import { _resetPressGuardForTest } from "../../src/browser/press-guard.js";
import { BrowserManager } from "../../src/browser/manager.js";
import { ElectronInAppBackend } from "../../src/browser/in-app-backend.js";
import { installDialogHandler } from "../../src/browser/dialog-handler.js";
import type { BrowserBackend } from "../../src/browser/backend.js";
import { resetProgress } from "../../src/browser/progress-tracker.js";
import { seam } from "./money-press-seam.js";

export { seam };

// Frames of other sites in processes of their own, as in the Chrome people use.
// *.redirect.test is this computer, for a test with a server of its own.
const LAUNCH = { headless: true, args: ["--site-per-process", "--host-resolver-rules=MAP *.redirect.test 127.0.0.1"] };
export const browser: Browser | null = await import("playwright").then(({ chromium }) =>
  chromium.launch(LAUNCH).catch(() => chromium.launch({ ...LAUNCH, channel: "chrome" }))).catch(() => null);

export const SHOP = "https://shop.test/step";
const PRESSED = `<script>window.pressed = [];
  addEventListener("click", (e) => { const b = e.composedPath().find((n) => n.matches && n.matches("button,[role],input[type=submit],a,.gpay-button")); if (b) pressed.push(b.id || b.textContent.trim()); }, true);
  addEventListener("submit", (e) => { e.preventDefault(); pressed.push("submitted"); }, true);</script>`;
export const frame = (src: string, css = "width:300px;height:60px") => `<iframe src="${src}" style="${css}"></iframe>`;
export const CARD = `<input autocomplete="section-a billing cc-number" aria-label="Kartennummer">`;
export const STRIPE_CARD = frame("https://js.stripe.com/v3/elements-inner-card-1a2b.html");
export const PAYPAL_BUTTONS = frame("https://www.paypal.com/smart/buttons?x=1");

/** The page now showing; a frame loads what `frames` has for its address. */
let html = "";
export const frames = new Map<string, string>();
export let page: Page;
export let session = "";
let turn = 0;
/** Tabs the page opened. In a real Chrome one left in front slows the page
 *  behind it down for every test after, so a new session starts without them. */
const opened = new Set<Page>();
let tidied: Promise<unknown> = Promise.resolve();

class ChromeOnPage extends BrowserManager {
  override async getPage(): Promise<Page> {
    (this as unknown as { page: Page }).page = page;
    return super.getPage();
  }
  override getCurrentUrl(): string { return page.url(); }
}

export const BACKENDS: Array<[string, (session: string) => BrowserBackend]> = [
  ["external Chrome", (id) => new ChromeOnPage(id) as unknown as BrowserBackend],
  ["in-app view", (id) => new ElectronInAppBackend(id, `view-${id}-main`)],
];

export async function openPage(): Promise<void> {
  page = await browser!.newPage();
  page.setDefaultTimeout(5_000);
  seam.page = page;
  installDialogHandler(page);
  page.on("popup", (tab) => { opened.add(tab); });
  await page.route("**/*", async (route) => {
    // A frame served "slow" is asked for and never comes.
    if (frames.get(route.request().url()) === "slow") return;
    const top = route.request().frame() === page.mainFrame();
    return route.fulfill({ contentType: "text/html; charset=utf-8", body: top ? html : frames.get(route.request().url()) ?? "<p>frame</p>" });
  });
}

/** A new session on this backend, nobody asked yet, everyone answering no. */
export function startSession(make: (session: string) => BrowserBackend): void {
  session = `money-press-${++turn}`;
  seam.manager = make(session);
  seam.asked.length = 0;
  seam.readable = true;
  seam.settles = false;
  seam.oldApp = false;
  seam.answer = async () => false;
  frames.clear();
  tidied = Promise.all([...opened].map((tab) => tab.close()));
  opened.clear();
  _resetPressGuardForTest(); _resetMoneyPressGateForTest(); _resetPurchaseGuardForTest();
  resetProgress(session);
}

export const run = (args: Record<string, unknown>) => createBrowserTools(() => session)[0].execute({ _sessionId: session, _onEvent: () => {}, _callContext: "local", ...args });
export const pressed = () => page.evaluate("window.pressed") as Promise<string[]>;
export const labels = () => seam.asked.map((card) => (card.args as { button?: string }).button);

/** What a page of this body is served as, for one that is navigated to. */
export function serve(body: string, doctype = "<!doctype html>"): void {
  html = `${doctype}<title>Step</title><body>${PRESSED}${body}</body>`;
}
/** The page as it is served, for a test that serves it itself. */
export const served = (): string => html;
export async function show(body: string, url = SHOP): Promise<void> {
  serve(body);
  await tidied;
  await page.goto(url);
  // As after a navigate of the tool's own: the backend knows where it is.
  await (seam.manager as BrowserBackend).snapshot();
}
export async function refOf(name: string): Promise<number> {
  const ref = (await (seam.manager as BrowserBackend).observe()).currentRefs.find((r) => r.name.includes(name));
  if (!ref) throw new Error(`no ref named ${name}`);
  return ref.id;
}
