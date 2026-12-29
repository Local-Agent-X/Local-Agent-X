/**
 * A mouse press in external Chrome, in the order that leaves nothing between
 * the look and the press: wait until the control can be pressed, put the mouse
 * on it, judge what is at that point (press-guard.ts: whether it is still the
 * control that was meant, and whether it can pay), press there.
 *
 * Which control it is was settled before (ref-control.ts, text-match.ts), and
 * what is known of the press afterwards is single-press.ts's to say.
 *
 * Playwright's own click waits for a disabled or covered element after it is
 * called, so a page judged before it can be another page by the time it
 * presses: a card form that arrives while the button is greyed out, or when
 * the mouse comes near. Here all of that has happened by the time it is read.
 *
 * Until the button of the mouse is down nothing was pressed, and a press that
 * was stopped is no press. Once it is down the press is made, and no other way
 * to press the same thing is tried.
 */
import type { ElementHandle, Page } from "playwright";
import { guardPagePress } from "./press-guard.js";
import { pressesAreJudged } from "./press-watch.js";
import { pressAtPoint } from "./payment-page-script.js";
import { pressPointOf } from "./press-point.js";
import type { Control } from "./ref-control.js";
import { elementGone, inTurns, pressBlind, pressByClick, pressMouse, timeForAnotherTry, timeToPress, type PressReach } from "./single-press.js";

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

/** Press and let go where the mouse is. A page it opens is met by the wait for
 *  the page to settle that follows every click (stability.ts). */
const pressHere = async (page: Page): Promise<void> => { await page.mouse.down(); await page.mouse.up(); };

/** Press this control, once, waiting up to `most` ms for it to be ready. Throws
 *  when nothing was pressed. `click`: the engine's own, where no press is judged. */
export async function pressControl(page: Page, control: Control, most: number, click: (timeout: number) => Promise<void> = (timeout) => control.click({ timeout })): Promise<PressReach> {
  if (!pressesAreJudged()) return pressByClick(page, most, click);
  const { x, y } = await inTurns(page, most, async (turn) => {
    const until = Date.now() + turn, left = () => Math.max(1, until - Date.now());
    await control.waitForElementState("enabled", { timeout: left() });
    // Scrolls to it, waits until it holds still and nothing covers it.
    await control.hover({ timeout: left() });
    const at = await pointOf(control);
    await page.mouse.move(at.x, at.y);
    return at;
  });
  await guardPagePress(page, pressAtPoint(x, y));
  return pressMouse(page, () => pressHere(page));
}

/** Press the first element a selector finds. One the page replaced before it was
 *  pressed is looked up again while there is time. */
export async function pressSelector(page: Page, selector: string, most: number): Promise<PressReach> {
  const click = (timeout: number) => page.click(selector, { timeout });
  if (!pressesAreJudged()) return pressByClick(page, most, click);
  const until = Date.now() + most;
  for (;;) {
    const left = until - Date.now();
    const control = await page.locator(selector).first().elementHandle({ timeout: Math.max(1, left) }) as unknown as Control;
    try { return await pressControl(page, control, left, click); } catch (e) {
      if (!elementGone(e) || !timeForAnotherTry() || until - Date.now() <= 0) throw e;
    }
  }
}

/** How long a press at a point may be got ready for. */
const POINT_MS = 8_000;

/** Press the control at its own middle, where nothing else may lie; what does,
 *  when something does by the time the mouse is there. */
export async function pressControlAt(page: Page, control: Control, { x, y }: { x: number; y: number }): Promise<PressReach | { by: string; gone?: boolean }> {
  if (!pressesAreJudged()) return pressBlind(page, () => page.mouse.click(x, y), { atPoint: true });
  timeToPress(POINT_MS, page);
  await page.mouse.move(x, y);
  // The page may answer the mouse coming near by putting something else there.
  const now = await pressPointOf(control);
  if (now && "by" in now) return now;
  const at = now ?? { x, y };
  if (at.x !== x || at.y !== y) await page.mouse.move(at.x, at.y);
  await guardPagePress(page, pressAtPoint(at.x, at.y));
  return pressBlind(page, () => pressHere(page), { atPoint: true });
}
