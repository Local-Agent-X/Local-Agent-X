/**
 * Old screenshots leave the model's view, several at a time.
 *
 * A screenshot is the screen as it was when it was taken, and it is read again
 * on every step after. The model still needs more than the newest: it compares
 * two pages, a page before and after a change, the desktop and the phone. So
 * the newest KEPT pictures of each screen stay. A web address (in its tab, at
 * its size) is a screen of its own, and the newest KEPT pages stay, each with
 * its newest KEPT addresses: a page whose query or hash changes at every step
 * does not push out the page it is compared with. Two monitors or two phones
 * never replace each other. A part of a screen seen up close makes older parts
 * of it old, never the whole; a newer whole makes both old. Where a page is
 * scrolled to is not told apart: those are pictures of the one address.
 * Only what an earlier step was sent can go: of two taken in one step the
 * model has seen neither yet.
 *
 * Taking a picture out changes an earlier row, and everything after it is read
 * again. So the old ones wait and go together:
 *
 *  - On Claude, whatever the model, they go when the history is rewritten
 *    anyway: a prune batch, a new summary, a view cut to fit. Its cache is read
 *    only at the rows a request marked, so a change behind those pays for the
 *    whole task again, and its newer models read their earlier thinking only
 *    behind the exact rows it was written after.
 *  - Everywhere else, BATCH at a time. Dropping one on every step reads the
 *    kept ones again on every step; never dropping reads them all forever.
 *    Counted over 60 steps in thousands of full-price tokens, cached reads at
 *    0.1x and the rest at 1.25x, never / one a step / six at a time:
 *      a screenshot every step, little text   566 /  543 /  388
 *      a new page every step                  667 /  697 /  518
 *      every second step, 1k of text          606 /  756 /  603
 *      every third step, 2k of text           796 / 1080 /  912
 *      every sixth step, 3k of text           986 / 1407 / 1145
 *    The cheaper a cached read, the less dropping saves. At 0.025x, the rest
 *    at 1x, the first is 225 / 351 / 207 and the last 398 / 769 / 539; with no
 *    cache at all (some local runtimes) the first is 4274 / 1828 / 2037. These
 *    are pictures of 1,500 tokens; at 500, a browser's, the first is 314 / 325
 *    / 266. So six costs up to a third more than never where screenshots are
 *    rare, and saves up to half where they fill the task: one number for all.
 *
 * Both also go at half of what the provider takes in one request
 * (image-repair/limits.ts): past the whole, it refuses the request, and
 * repairing that would change an early row on every step.
 *
 * What has gone is worked out from the rows alone, in their order, and a row
 * added later never brings a picture back: a step repeats the last one between
 * batches, and a restart sends the same bytes. Only a rewrite is not in the
 * rows; its place is remembered per op, and read back after a restart from the
 * shape the last turn was saved with (ProviderStateEnvelope.viewShape).
 *
 * The row keeps its text and says that its picture is gone and how to see it
 * again. Per-turn view only; op_messages keep every image.
 */
import type { Op } from "../../ops/types.js";
import type { CanonicalMessage } from "../contract-types.js";
import { PROVIDERS } from "../../providers/registry.js";
import { screenshotOf } from "../../tool-registry.js";
import type { ScreenShown } from "../../types.js";
import { IMAGE_LIMITS, imageWireForBaseURL, type WireImageLimits } from "../adapters/image-repair/limits.js";
import { extractToolResultText, toolResultImages } from "./content-extract.js";
import { repeatsOf } from "./repeated-steps.js";
import { providerRunning } from "./unreachable-provider.js";

/** The newest pictures of a screen that stay, pages, and addresses of a page. */
const KEPT = 3;
/** How many old ones go together where the history is not rewritten for it. */
const BATCH = 6;

/** How many old pictures may wait before they go. */
export interface ScreenshotBatch { pictures: number; bytes: number }

/** This op's batch. An op that names no provider waits like Claude: its
 *  pictures only stay longer. */
export function screenshotBatch(op: Op): ScreenshotBatch {
  const provider = providerRunning(op);
  const meta = provider ? PROVIDERS[provider] : null;
  const claude = !meta || meta.transport === "anthropic";
  const limits: WireImageLimits = IMAGE_LIMITS[claude ? "anthropic" : imageWireForBaseURL(typeof meta.baseURL === "string" ? meta.baseURL : undefined)];
  const half = { pictures: (limits.maxCount ?? Infinity) / 2, bytes: (limits.maxTotalBytes ?? Infinity) / 2 };
  return claude ? half : { ...half, pictures: Math.min(BATCH, half.pictures) };
}

export interface ScreenshotsLeftOut {
  /** Rows whose picture is not sent, each with the row it went at. */
  leftOut: ReadonlyMap<string, number>;
  /** Rows whose picture is old, was sent, and still is. */
  waiting: ReadonlySet<string>;
  /** The row the op's last rewrite took old pictures up to, if there was one. */
  rewrittenThrough?: string;
}

interface Shot {
  id: string;
  screen: string;
  /** The page a web address is on. */
  page: string | undefined;
  part: boolean;
  /** The assistant row whose call took it. */
  step: number;
  /** How many newer pictures of its screen there are: of the whole, and for a
   *  part also of parts. */
  newer: number;
  /** No longer among the newest. Never undone, not by going back to its page:
   *  a picture that went would come back. */
  old: boolean;
  pictures: number;
  bytes: number;
}

function noteToolNames(m: CanonicalMessage, names: Map<string, string>): void {
  const calls = (m.content as { toolCalls?: unknown } | null | undefined)?.toolCalls;
  if (!Array.isArray(calls)) return;
  for (const c of calls as { id?: unknown; name?: unknown }[]) if (typeof c.id === "string" && typeof c.name === "string") names.set(c.id, c.name);
}

const screenShown = (m: CanonicalMessage): Partial<ScreenShown> =>
  (m.content as { metadata?: { screen?: Partial<ScreenShown> } } | null | undefined)?.metadata?.screen ?? {};

/** The screenshots still sent, and the web addresses seen, as the rows go by. */
class ShotsInView {
  private shots: Shot[] = [];
  /** The newest picture of each web address, newest first. */
  private addresses: Shot[] = [];

  add(shot: Shot): void {
    for (const s of this.shots) if (s.screen === shot.screen && (s.part || !shot.part)) s.newer++;
    if (shot.page !== undefined) this.addresses = [shot, ...this.addresses.filter((a) => a.screen !== shot.screen)];
    this.shots.push(shot);
    const pages = [...new Set(this.addresses.map((a) => a.page))].slice(0, KEPT);
    const recent = new Set(pages.flatMap((page) => this.addresses.filter((a) => a.page === page).slice(0, KEPT)).map((a) => a.screen));
    for (const s of this.shots) if (s.newer >= KEPT || (s.page !== undefined && !recent.has(s.screen))) s.old = true;
  }

  /** The old ones whose step is before `step`: the request `step` answered
   *  carried them. */
  sentAndOld(step: number): Shot[] {
    return this.shots.filter((s) => s.old && s.step < step);
  }

  remove(gone: Shot[]): void {
    this.shots = this.shots.filter((s) => !gone.includes(s));
  }
}

const MAX_TRACKED_OPS = 500;
/** opId → the last tool row there was when the op's history was last rewritten. */
const rewrittenThrough = new Map<string, string>();

function pinRewrite(opId: string, messageId: string): void {
  rewrittenThrough.delete(opId);
  rewrittenThrough.set(opId, messageId);
  if (rewrittenThrough.size > MAX_TRACKED_OPS) rewrittenThrough.delete(rewrittenThrough.keys().next().value as string);
}

/** The op's view was rewritten this step (a prune batch, a new summary, a cut):
 *  every screenshot that is old by now goes with it, for good. Pinned to a tool
 *  row: a person's row can be merged into the next one, and its id be gone.
 *  Never one of a copied reply's, which leave the view if it becomes a loop
 *  (repeated-steps.ts): the pin gone, the pictures would come back. */
export function dropWithRewrite(opId: string, messages: CanonicalMessage[]): void {
  let copied = false;
  let last: string | undefined;
  for (const m of messages) {
    if (m.role === "assistant") copied = repeatsOf(m.content) > 0;
    else if (m.role === "tool_result" && !copied) last = m.messageId;
  }
  if (last !== undefined) pinRewrite(opId, last);
}

const MARK = "~shots:";

/** The view's shape, naming the rewrite its screenshots went with. */
export function shapeWithScreenshots(shape: string, through: string | undefined): string {
  return through === undefined ? shape : `${shape}${MARK}${through}`;
}

/** After a restart: the rewrite the op's last saved turn names. */
export function recallScreenshotRewrite(opId: string, savedShape: string | undefined): void {
  const at = savedShape?.lastIndexOf(MARK) ?? -1;
  if (at >= 0 && !rewrittenThrough.has(opId)) pinRewrite(opId, (savedShape as string).slice(at + MARK.length));
}

/** Which of the op's screenshots this step's request leaves out. `messages` are
 *  the op's rows as stored. */
export function screenshotsLeftOut(messages: CanonicalMessage[], batch: ScreenshotBatch, opId: string): ScreenshotsLeftOut {
  const through = rewrittenThrough.get(opId);
  const names = new Map<string, string>();
  const inView = new ShotsInView();
  const leftOut = new Map<string, number>();
  let step = -1;
  messages.forEach((m, at) => {
    if (m.role === "assistant") { step = at; noteToolNames(m, names); }
    if (m.role !== "tool_result") return;
    const pictures = toolResultImages(m.content);
    const kind = pictures.length > 0 ? screenshotOf(names.get(String((m.content as { toolCallId?: unknown }).toolCallId ?? "")) ?? "") : undefined;
    if (kind) {
      const { id = "", part, page } = screenShown(m);
      inView.add({
        id: m.messageId, screen: `${kind}|${id}`, page: page?.id, part: part === true, step, newer: 0, old: false,
        pictures: pictures.length, bytes: pictures.reduce((n, p) => n + p.b64.length, 0),
      });
    }
    if (!kind && m.messageId !== through) return;
    const old = inView.sentAndOld(step);
    const full = old.reduce((n, s) => n + s.pictures, 0) >= batch.pictures || old.reduce((n, s) => n + s.bytes, 0) >= batch.bytes;
    if (!full && m.messageId !== through) return;
    for (const s of old) leftOut.set(s.id, at);
    inView.remove(old);
  });
  return { leftOut, waiting: new Set(inView.sentAndOld(step).map((s) => s.id)), ...(through !== undefined ? { rewrittenThrough: through } : {}) };
}

/** What a row says once its picture is gone. */
export function leftOutNote(path: string | undefined): string {
  return path
    ? `[Screenshot left out: newer ones came after it. view_image on ${path} shows it again.]`
    : "[Screenshot left out: newer ones came after it, and it was not saved. A new one shows the screen as it is now.]";
}

function withoutPicture(m: CanonicalMessage): CanonicalMessage {
  const { text: _text, result: _result, ...rest } = m.content as Record<string, unknown>;
  const text = extractToolResultText(m.content);
  const note = leftOutNote(screenShown(m).path);
  return { ...m, content: { ...rest, result: text ? `${text}\n${note}` : note } };
}

/** The view without the pictures `leftOut` names. A row that no longer holds
 *  one (stubbed, cut) stays as it is. The same array when none does. */
export function withoutScreenshots(view: CanonicalMessage[], leftOut: ScreenshotsLeftOut["leftOut"]): CanonicalMessage[] {
  const drops = (m: CanonicalMessage) => leftOut.has(m.messageId) && toolResultImages(m.content).length > 0;
  return view.some(drops) ? view.map((m) => (drops(m) ? withoutPicture(m) : m)) : view;
}

/** Test-only: forget every op's rewrites, as a restart does. */
export function _resetScreenshotPins(): void {
  rewrittenThrough.clear();
}
