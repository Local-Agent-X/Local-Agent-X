/**
 * A mouse press in external Chrome, in the order that leaves nothing between
 * the look and the press: wait until the element can be pressed, put the mouse
 * on it, judge what is at that point (press-guard.ts), press there.
 *
 * Playwright's own click waits for a disabled or covered element after it is
 * called, so a page judged before it can be another page by the time it
 * presses: a card form that arrives while the button is greyed out, or when
 * the mouse comes near. Here all of that has happened by the time it is read.
 *
 * Once the button of the mouse is down the press is made. Nothing that goes
 * wrong after that is reported as a failure, because the caller's answer to a
 * failure is another way to press the same thing.
 */
import type { ElementHandle, Locator, Page, Request } from "playwright";
import { guardPagePress, pressesAreJudged, PressStopped } from "./press-guard.js";
import { pressAtPoint } from "./payment-page-script.js";
import { dialogOpened } from "./dialog-handler.js";

/** How long after a press a navigation it starts may take to begin. */
const NAVIGATION_BEGINS_MS = 60;

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });

/** The middle of the element's first line on screen, in the main page's own
 *  coordinates: the point Playwright's click takes. The page can falsify it,
 *  and then only moves the press, which is judged where it lands. */
async function pointOf(el: ElementHandle<unknown>): Promise<{ x: number; y: number }> {
  const box = await el.boundingBox();
  if (!box) throw new Error("Element is not visible");
  const at = await el.evaluate(MIDDLE_OF_FIRST_LINE) as { x: number; y: number };
  const within = (part: number): number => (part >= 0 && part <= 1 ? part : 0.5);
  return { x: box.x + box.width * within(at.x), y: box.y + box.height * within(at.y) };
}

/** `(el) => ({ x, y })`: that point as a part of the element's whole box. */
const MIDDLE_OF_FIRST_LINE = new Function("el", `
  const all = el.getBoundingClientRect(), win = el.ownerDocument.defaultView;
  for (const r of el.getClientRects()) {
    const left = Math.max(r.left, 0), top = Math.max(r.top, 0), right = Math.min(r.right, win.innerWidth), bottom = Math.min(r.bottom, win.innerHeight);
    if (right - left > 0.99 && bottom - top > 0.99) return { x: ((left + right) / 2 - all.left) / all.width, y: ((top + bottom) / 2 - all.top) / all.height };
  }
  return { x: 0.5, y: 0.5 };
`) as (el: unknown) => unknown;

/** Press and let go where the mouse is, and wait for a page it leads to. */
async function pressHere(page: Page, timeout: number): Promise<void> {
  let left: () => void = () => {};
  let leaving = false;
  const settled = new Promise<void>((resolve) => { left = resolve; });
  const main = page.mainFrame();
  const starts = (r: Request) => { if (r.isNavigationRequest() && r.frame() === main) leaving = true; };
  const ends = (r: Request) => { if (r.isNavigationRequest() && r.frame() === main) left(); };
  const arrives = (frame: unknown) => { if (frame === main) left(); };
  page.on("request", starts).on("requestfailed", ends).on("framenavigated", arrives);
  // A dialog the press opens holds the page, and the press, until it is answered.
  const dialog = dialogOpened(page);
  const over = Promise.race([dialog.opened, wait(timeout)]);
  try {
    await Promise.race([page.mouse.down().then(() => page.mouse.up()).catch(() => { /* the press closed its page */ }), over]);
    await Promise.race([wait(NAVIGATION_BEGINS_MS), over]);
    if (leaving) await Promise.race([settled, over]);
  } finally {
    dialog.stop();
    page.off("request", starts).off("requestfailed", ends).off("framenavigated", arrives);
  }
}

/** Click a Playwright element. One the page replaced before it was pressed is
 *  looked up once more. */
export async function clickGuarded(loc: Locator, timeout: number): Promise<void> {
  if (!pressesAreJudged()) { await loc.click({ timeout }); return; }
  const page = loc.page();
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  for (let attempt = 0; ; attempt++) {
    const el = await loc.elementHandle({ timeout: remaining() }) as ElementHandle<unknown>;
    try {
      await el.waitForElementState("enabled", { timeout: remaining() });
      // Scrolls to it, waits until it holds still and nothing covers it.
      await el.hover({ timeout: remaining() });
      const { x, y } = await pointOf(el);
      await page.mouse.move(x, y);
      await guardPagePress(page, pressAtPoint(x, y));
    } catch (e) {
      const replaced = !(e instanceof PressStopped) && /not attached|detached/i.test((e as Error).message);
      if (!replaced || attempt > 0) throw e;
      continue;
    } finally { await el.dispose().catch(() => { /* gone with its page */ }); }
    await pressHere(page, timeout);
    return;
  }
}

/** Click a point of the page: where an element was, when it can't be found. */
export async function clickPointGuarded(page: Page, x: number, y: number, timeout: number): Promise<void> {
  if (!pressesAreJudged()) { await page.mouse.click(x, y); return; }
  await page.mouse.move(x, y);
  await guardPagePress(page, pressAtPoint(x, y));
  await pressHere(page, timeout);
}
