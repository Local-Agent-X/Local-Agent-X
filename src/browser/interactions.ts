/**
 * Ref/text interaction, scroll, and fingerprint operations extracted from
 * BrowserManager. Free functions that take an explicit Page +
 * ObservationRegistry. The BrowserBackend methods on
 * BrowserManager remain the public surface; they delegate here.
 */
import type { Page } from "playwright";
import { ObservationRegistry } from "./observation.js";
import { clickRef, fillRef, uploadRef, clickByText as clickByTextAction } from "./actions.js";
import { basename } from "node:path";
import { unlessDialog } from "./dialog-handler.js";
import { waitForStability } from "./stability.js";
import type { InteractionResult, ScrollOptions } from "./backend.js";

// Cheap progress fingerprint: URL + title + text length + a hash of the page
// text + element count + scroll position + checked-input count +
// input/textarea value-length sum + select selected-index sum + aria-expanded
// count + pressed/selected/checked count. The text hash is what sees an
// in-page change that keeps the length: a cart line going from 1 to 2, a
// total from $12.00 to $24.00. With the length alone, six such clicks in a
// row read as an agent spinning (2026-11-30). Deliberately bypasses the
// observation registry so reading it never disturbs the diff state the agent's
// own observe() calls depend on. A click that toggles a seat (changing the
// "selected / total" text) or loads new DOM moves one of the first four; a
// fill / native-select / scroll / disclosure-toggle that leaves href, title,
// and the DOM identical still moves scrollY, the checked/selected state, the
// value-length sum, or the aria-expanded count — so those legitimate edits
// register as progress, not a stall, which is what makes them safe to TRACK.
// Only lengths and counts cross the boundary for fields — never a field's
// value — so no form contents can leak through the fingerprint; the page text
// crosses only as a 32-bit hash.
// Returns "" if the page can't be read (mid-navigation) — the caller treats
// that as "unknown", not "no progress". See progress-tracker.ts.
const FINGERPRINT_SCRIPT = `(() => {
  const text = document.body && document.body.textContent ? document.body.textContent : "";
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return [
    location.href, document.title, text.length, (hash >>> 0).toString(36),
    document.querySelectorAll('*').length, window.scrollY,
    document.querySelectorAll('input:checked').length,
    [...document.querySelectorAll('input,textarea')].reduce((n, e) => n + (e.value ? e.value.length : 0), 0),
    [...document.querySelectorAll('select')].reduce((n, e) => n + e.selectedIndex, 0),
    document.querySelectorAll('[aria-expanded=true]').length,
    document.querySelectorAll('[aria-pressed=true],[aria-selected=true],[aria-checked=true]').length,
  ].join('|');
})()`;

export async function fingerprintPage(page: Page): Promise<string> {
  try {
    const sig = await unlessDialog(page, () => page.evaluate(FINGERPRINT_SCRIPT), "");
    return typeof sig === "string" ? sig : "";
  } catch {
    return "";
  }
}

export async function scrollPage(page: Page, registry: ObservationRegistry, opts: ScrollOptions): Promise<string> {
  if (opts.refId !== undefined) {
    const ref = registry.recoverStaleRef(opts.refId);
    if (!ref) return `Ref [${opts.refId}] not found — re-observe first`;
    try {
      const loc = page.locator(`xpath=${ref.xpath}`);
      await loc.first().scrollIntoViewIfNeeded({ timeout: 3000 });
      await waitForStability(page, { maxWait: 1500 });
      return `Scrolled ref [${opts.refId}] into view`;
    } catch (e) {
      return `Could not scroll ref [${opts.refId}]: ${(e as Error).message}`;
    }
  }
  const amount = opts.amount ?? 600;
  const dir = opts.direction ?? "down";
  if (dir === "top") {
    await page.evaluate("window.scrollTo(0, 0)");
  } else if (dir === "bottom") {
    await page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
  } else {
    const delta = dir === "up" ? -amount : amount;
    await page.evaluate(`window.scrollBy(0, ${delta})`);
  }
  await waitForStability(page, { maxWait: 1500 });
  return `Scrolled ${dir}${opts.refId ? "" : ` (${amount}px)`}`;
}

export async function clickRefOn(page: Page, registry: ObservationRegistry, ref: number): Promise<InteractionResult> {
  let result = await clickRef(page, registry, ref);
  if (!result.ok) {
    await registry.observe(page);
    result = await clickRef(page, registry, ref);
  }
  if (!result.ok) {
    const refreshed = ObservationRegistry.format(await registry.observe(page));
    return { ok: false, text: `${result.message}\n\nCurrent page:\n\n${refreshed}` };
  }
  await waitForStability(page, { maxWait: 2500 });
  const after = ObservationRegistry.format(await registry.observe(page));
  return { ok: true, text: `${result.message}\nPage: ${page.url()}\n\n${after}` };
}

export async function fillRefOn(page: Page, registry: ObservationRegistry, ref: number, value: string): Promise<InteractionResult> {
  return writeRefOn(page, registry, ref, value, `${value.length} chars`);
}

/** Ref-addressed select. Shares fillRef's chain — the element decides whether
 *  the value is typed or chosen — so `select` accepts a snapshot ref the same
 *  way `click` and `fill` do. */
export async function selectRefOn(page: Page, registry: ObservationRegistry, ref: number, value: string): Promise<InteractionResult> {
  return writeRefOn(page, registry, ref, value, `"${value}"`);
}

async function writeRefOn(
  page: Page,
  registry: ObservationRegistry,
  ref: number,
  value: string,
  wrote: string,
): Promise<InteractionResult> {
  let result = await fillRef(page, registry, ref, value);
  if (!result.ok) {
    await registry.observe(page);
    result = await fillRef(page, registry, ref, value);
  }
  if (!result.ok) {
    const refreshed = ObservationRegistry.format(await registry.observe(page));
    return { ok: false, text: `${result.message}\n\nCurrent page:\n\n${refreshed}` };
  }
  return { ok: true, text: `${result.message} — ${wrote}` };
}

/** Ref-addressed upload (actions.ts uploadRef): clickRefOn's retry and
 *  snapshot shape, naming the files that went in. */
export async function uploadRefOn(page: Page, registry: ObservationRegistry, ref: number, files: string[]): Promise<InteractionResult> {
  let result = await uploadRef(page, registry, ref, files);
  if (!result.ok) {
    await registry.observe(page);
    result = await uploadRef(page, registry, ref, files);
  }
  if (!result.ok) {
    const refreshed = ObservationRegistry.format(await registry.observe(page));
    return { ok: false, text: `${result.message}\n\nCurrent page:\n\n${refreshed}` };
  }
  await waitForStability(page, { maxWait: 2500 });
  const after = ObservationRegistry.format(await registry.observe(page));
  const listed = files.map((f) => basename(f)).join(", ");
  return { ok: true, text: `${result.message} — ${files.length} file${files.length === 1 ? "" : "s"}: ${listed}\nPage: ${page.url()}\n\n${after}` };
}

export async function clickTextOn(page: Page, registry: ObservationRegistry, text: string): Promise<InteractionResult> {
  const result = await clickByTextAction(page, text);
  if (!result.ok) return { ok: false, text: result.message };
  await waitForStability(page, { maxWait: 2500 });
  const after = ObservationRegistry.format(await registry.observe(page));
  return { ok: true, text: `${result.message}\nPage: ${page.url()}\n\n${after}` };
}
