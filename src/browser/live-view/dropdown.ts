/**
 * A page's open <select>. Chrome draws its list in a window of its own, which
 * no picture of the page holds, so the panel draws the list and sends back the
 * choice.
 */
import type { Page } from "playwright";

export interface Dropdown { options: Array<{ label: string; disabled: boolean }>; selected: number }
export interface OpenDropdown { view: Dropdown; choose(index: number): Promise<void>; dismiss(): Promise<void> }

const MAX_OPTIONS = 500;

/** What this reads of a <select>; the engine is compiled without DOM types. */
interface SelectElement {
  tagName: string; multiple: boolean; size: number; disabled: boolean; selectedIndex: number;
  options: Iterable<{ label: string; text: string; disabled: boolean }>;
}

/** The dropdown the owner's click at `at` (CSS pixels) just opened, if it did.
 *  By position: while its list is open the element does not count as hovered. */
export async function openDropdown(page: Page, at: { x: number; y: number }): Promise<OpenDropdown | null> {
  for (const frame of page.frames()) {
    const active = await frame.evaluateHandle("document.activeElement").catch(() => null);
    const element = active?.asElement();
    const view = await element?.evaluate((node, max) => {
      const el = node as unknown as SelectElement;
      if (el.tagName !== "SELECT" || el.multiple || el.size > 1 || el.disabled) return null;
      return {
        options: [...el.options].slice(0, max).map((o) => ({ label: o.label || o.text, disabled: o.disabled })),
        selected: el.selectedIndex,
      };
    }, MAX_OPTIONS).catch(() => null);
    if (!element || !view) continue;
    const box = await element.boundingBox().catch(() => null);
    if (!box || at.x < box.x || at.x > box.x + box.width || at.y < box.y || at.y > box.y + box.height) continue;
    const dismiss = async () => { await page.keyboard.press("Escape"); };
    return {
      view, dismiss,
      choose: async (index) => {
        await dismiss();
        if (view.options[index] && !view.options[index].disabled) await element.selectOption({ index });
      },
    };
  }
  return null;
}
