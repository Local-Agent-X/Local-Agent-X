/**
 * External Chrome's search for a ref's control: each way to find it, with the
 * engine's own locators, in the frame the ref was listed in. Which of the
 * elements found is the ref's is FITTING_SRC's to say (ref-fit.ts).
 *
 * The answer is the element itself, not a way to look it up again: while a click
 * waits for its control, the page may put another where it was.
 */
import type { ElementHandle, Locator, Page } from "playwright";
import type { ControlFacts } from "./control-facts.js";
import type { DurableRef } from "./observation-types.js";
import { FITTING_SRC, refFacts, tagSelector, whyNone, type Fit, type FitWay, type RefFacts } from "./ref-fit.js";
import { rootOfRef } from "./ref-frame.js";
import { approvedAsNamedOnly } from "./single-press.js";
import { createLogger } from "../logger.js";

const logger = createLogger("browser.ref-control");

/** The driver hands elements only to a function; this one's source is the text it names. */
const fitting = new Function("els", "of", `return (${FITTING_SRC})(els, of.p, of.way, of.hiddenToo);`) as (els: unknown, of: { p: RefFacts; way: FitWay; hiddenToo: boolean }) => Fit;

/** What is read of an element in the page; the server build has no DOM types. */
interface PageElement { tagName: string; type?: string; isContentEditable?: boolean }

const HANDLE_TIMEOUT_MS = 2_000;
/** A pathological page must not turn one shared key into hundreds of round-trips. */
const SHARED_KEY_CAP = 12;

export type Control = ElementHandle<PageElement>;
interface FoundControl {
  control: Control;
  via: "exact" | "role" | "text" | "xpath";
  /** The key that matched, for `via: "exact"`. */
  key?: string;
  now?: string;
  /** The control as it is now, when it is called something else. */
  is?: ControlFacts;
  inFrame: boolean;
}

/** The ref's control, or why there is none. `hiddenToo`: a file input is handed its files unseen. */
export async function controlOfRef(page: Page, ref: DurableRef, hiddenToo = false): Promise<FoundControl | { why: string; unclear?: boolean }> {
  const root = await rootOfRef(page, ref);
  if (!root) return { why: whyNone({ frameGone: true }) };
  const p = refFacts(ref);
  const role = () => root.getByRole(ref.role as Parameters<Page["getByRole"]>[0]);
  const tag = tagSelector(ref.tag);
  const keys = (changed: boolean) => p.exact.map((k) => ({ way: { by: "key", sole: k.sole, changed } as const, via: "exact" as const, key: k.key, find: () => root.locator(k.sel) }));
  const address = (changed: boolean) => (ref.xpath ? { way: { by: "address", changed } as const, via: "xpath" as const, find: () => root.locator(`xpath=${ref.xpath}`) } : null);
  const ways: Array<{ way: FitWay; via: FoundControl["via"]; key?: string; find: () => Locator } | null> = [
    ...keys(false),
    ref.name && ref.role ? { way: { by: "role", sameTag: true }, via: "role", find: role } : null,
    ref.name && tag ? { way: { by: "tag" }, via: "text", find: () => root.locator(tag) } : null,
    ref.name && ref.role ? { way: { by: "role", sameTag: false }, via: "role", find: role } : null,
    address(false),
    // Called something else by now.
    ...(approvedAsNamedOnly() ? [] : [...keys(true), address(true), ref.name && ref.role ? { way: { by: "begins" } as const, via: "role" as const, find: role } : null]),
  ];
  for (const each of ways) {
    if (!each) continue;
    try {
      const found = each.find();
      if ((await found.count()) === 0) continue;
      const fit = await found.evaluateAll(fitting, { p, way: each.way, hiddenToo });
      if (fit.unclear) return { why: whyNone(fit), unclear: true };
      if (fit.at.length === 0) continue;
      const control = await (await nearest(found, fit.at, ref)).elementHandle({ timeout: HANDLE_TIMEOUT_MS });
      if (control) return { control: control as unknown as Control, via: each.via, key: each.key, now: fit.now, is: fit.is, inFrame: root !== page };
    } catch (e) {
      // A role or an address the engine does not read, or the page is moving on: the next way.
      logger.info(`ref ${ref.id}: not looked for by ${each.way.by}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return { why: "" };
}

/** Of several controls sharing one key (a radio group's `name`, a placeholder
 *  repeated down a table) the one nearest to where the ref's was drawn: the
 *  point is from the same snapshot, and DOM order says nothing. */
async function nearest(found: Locator, at: number[], ref: DurableRef): Promise<Locator> {
  let best = at[0];
  let bestDist = Number.MAX_VALUE;
  if (at.length > 1) for (const i of at.slice(0, SHARED_KEY_CAP)) {
    const box = await found.nth(i).boundingBox().catch(() => null);
    if (!box) continue;
    const dist = (box.x + box.width / 2 - ref.rect.x) ** 2 + (box.y + box.height / 2 - ref.rect.y) ** 2;
    if (dist < bestDist) { bestDist = dist; best = i; }
  }
  return found.nth(best);
}
