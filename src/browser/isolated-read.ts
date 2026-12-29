/**
 * Reads what a press lands on, and every document on screen around it: the
 * page's own and each frame's, whosever site it is from, as the browser has
 * them (page-documents.ts). A frame is judged by the address it is at and the
 * fields it shows, not by what the page wrote on it.
 *
 * The frames are read side by side within FRAMES_MS. One that hasn't answered
 * by then is unread: that is a reason to ask when a person could type or press
 * in it, and none when it is an ad's pixel.
 *
 * The page goes on living while its frames are waited for, so the frames come
 * first and the document the press lands in is read once more when they are in,
 * after every wait. That last read decides: which element is under the press,
 * the card fields, the frames there are. One that is new since is looked at and
 * the document read again. What is left between the last read and the press is
 * the time its answer and the press take to travel; a press that lands inside a
 * frame has that frame's own answer to wait for too, FRESH_MS at most.
 */
import type { Page } from "playwright";
import { pressAtPoint, READ_SURFACE, type PressRead } from "./payment-page-script.js";
import { asPressFacts, asSurface, joinSurfaces, type CardSurface, type PressFacts } from "./payment-page.js";
import { playwrightDocument, withChromiumPage, type PageDocument } from "./page-documents.js";
import { forgetPage, pageProtocol, viewProtocol, type PageProtocol } from "./page-protocol.js";
import { moneyHostOfUrl } from "../net/payment-companies.js";

/** For all the frames of a page together. One on screen answers in a few
 *  milliseconds; one whose page is stuck would hold every press up. */
const FRAMES_MS = 1_500;
/** What a frame said may be this old when the press is made. */
const FRESH_MS = 100;
/** How often a frame that is new is looked at before it counts as unread. */
const LOOKS = 3;
/** A frame inside a frame has this much less, so the outer one still answers. */
const NESTED_MS = 150;
/** Between two tries at a frame that was replaced while it was read. */
const FRAME_AGAIN_MS = 50;
/** The browser's own word on where a page is needs nothing of the page. */
const ADDRESS_MS = 1_000;

/** Run a read in external Chrome's page and return its facts. Throws when it
 *  can't be run. */
export async function readPage(page: Page, read: PressRead): Promise<PressFacts | null> {
  const protocol = await pageProtocol(page);
  if (!protocol) {
    const document = playwrightDocument(page.mainFrame());
    return readInOrder(async () => document, read);
  }
  try {
    return await readByProtocol(protocol, read);
  } catch (e) {
    forgetPage(page);
    throw e;
  }
}

/** The same in the in-app view. */
export const readView = (viewId: string, read: PressRead): Promise<PressFacts | null> => readByProtocol(viewProtocol(viewId), read);

const readByProtocol = (protocol: PageProtocol, read: PressRead): Promise<PressFacts | null> =>
  withChromiumPage(protocol, (open) => readInOrder(open, read));

/** What an expression gives in external Chrome's page, run beside the page's own
 *  scripts. The in-app view runs every script of ours so. */
export async function runApart(page: Page, expression: string): Promise<unknown> {
  const protocol = await pageProtocol(page), read = `() => (${expression})`;
  if (!protocol) return playwrightDocument(page.mainFrame()).run(read);
  return withChromiumPage(protocol, async (open) => (await open()).run(read));
}

/** Where the browser itself has the page, or "" when it won't say. */
export async function tabAddress(tab: Page | string): Promise<string> {
  const asked = async (): Promise<string> => {
    const protocol = typeof tab === "string" ? viewProtocol(tab) : await pageProtocol(tab);
    if (!protocol) return (tab as Page).url();
    return (await protocol.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", {})).targetInfo.url;
  };
  return answerWithin(asked(), Date.now() + ADDRESS_MS).catch(() => "");
}

/** One place a tab has been. */
export interface TabStep {
  /** The browser's number for it. */
  id: number;
  url: string;
  /** The page before led here: a link, a form or a script, not an address
   *  someone gave the browser. */
  led: boolean;
  /** Where the tab is. */
  now: boolean;
}

/** Where a tab has been, oldest first, as the browser lists it; empty when it
 *  won't say. */
export async function tabSteps(tab: Page | string): Promise<TabStep[]> {
  const asked = async (): Promise<TabStep[]> => {
    const protocol = typeof tab === "string" ? viewProtocol(tab) : await pageProtocol(tab);
    if (!protocol) return [];
    const { currentIndex, entries } = await protocol.send<{ currentIndex: number; entries: Array<{ id: number; url: string; transitionType: string }> }>("Page.getNavigationHistory", {});
    return entries.map(({ id, url, transitionType }, n) => ({ id, url, led: transitionType === "link" || transitionType === "form_submit", now: n === currentIndex }));
  };
  return answerWithin(asked(), Date.now() + ADDRESS_MS).catch(() => []);
}

/** A frame shows an empty page until the one it was sent to is there. */
const isComing = (url: string, src: string): boolean => url === "about:blank" && /^https?:/i.test(src);

interface FrameOnScreen { id: string; src: string; holder: string[]; takesInput: boolean }

/** What a frame on screen said: null when it holds no document, undefined when
 *  it did not answer. */
type FrameAnswer = DocumentSurface | null | undefined;

/** One read of the page. */
interface Look {
  /** What each frame has said so far, by the frame and the address the page
   *  gives it. */
  answers: Map<string, FrameAnswer>;
  /** The frame the press lands in was given its time and said nothing. */
  silent: { pressed?: boolean };
  /** The read that decides: waits for no frame around the press. */
  last: boolean;
  /** It came to a frame, or to one that has not been looked at. */
  frames?: boolean;
  unknown?: boolean;
}

/** Frames first, the document the press lands in last. */
async function readInOrder(open: () => Promise<PageDocument>, read: PressRead): Promise<PressFacts | null> {
  const answers: Look["answers"] = new Map(), silent: Look["silent"] = {};
  const gather = async (): Promise<{ facts: PressFacts | null; look: Look; took: number }> => {
    const from = Date.now(), look: Look = { answers, silent, last: false };
    return { facts: await readPress(await open(), read, from + FRAMES_MS, look), look, took: Date.now() - from };
  };
  for (let n = 1; ; n++) {
    const { facts, look, took } = await gather();
    // Nothing was waited for after the document was read.
    if (!facts || !look.frames) return facts;
    // One slow frame has made the others' answers old.
    if (took > FRESH_MS) await gather();
    const last: Look = { answers, silent, last: true };
    const decided = await readPress(await open(), read, Infinity, last);
    if (!decided || !last.unknown || n === LOOKS) return decided;
  }
}

/** The document the press lands in, and the frames on screen in it. */
async function readPress(document: PageDocument, read: PressRead, by: number, look: Look): Promise<PressFacts | null> {
  const raw = await document.run(read) as { at?: { x: number; y: number } | null; frames?: FrameOnScreen[] } | null;
  const facts = asPressFacts(raw);
  if (!facts) return null;
  if (facts.inFrame) look.frames = true;
  const pressed = facts.inFrame
    ? inFrame(document, "pressed", look.last || look.silent.pressed ? Math.min(by, Date.now() + FRESH_MS) : by, (inner) => readPress(inner, raw?.at ? pressAtPoint(raw.at.x, raw.at.y) : read, by - NESTED_MS, look)).catch(() => undefined)
    : Promise.resolve(null);
  const surface = await withFrames(document, raw?.frames ?? [], facts, by, look);
  const inside = await pressed;
  if (facts.inFrame && inside === undefined) {
    if (look.last) look.unknown ||= !look.silent.pressed; else look.silent.pressed = true;
  }
  // An element that could hold a document and holds a picture.
  if (inside === null) return { ...facts, ...surface, inFrame: false };
  if (!inside) return { ...facts, ...surface };
  const coming = isComing(inside.url, facts.pressedFrame);
  return {
    ...inside, ...joinSurfaces(surface, inside),
    url: facts.url, wallet: facts.wallet || inside.wallet,
    ...(facts.stated === undefined ? {} : { stated: facts.stated }),
    inFrame: true, frameRead: !coming && (inside.frameRead || !inside.inFrame),
    pressedFrame: coming ? facts.pressedFrame : [inside.pressedFrame, inside.url].find((url) => moneyHostOfUrl(url)) ?? inside.url,
  };
}

interface DocumentSurface extends CardSurface { url: string }

async function readSurface(document: PageDocument, by: number): Promise<DocumentSurface> {
  const look: Look = { answers: new Map(), silent: {}, last: false };
  const raw = await document.run(READ_SURFACE) as { url?: unknown; frames?: FrameOnScreen[] } | null;
  if (typeof raw?.url !== "string") throw new Error("the frame gave no facts");
  return { url: raw.url, ...await withFrames(document, raw.frames ?? [], asSurface(raw), by, look) };
}

/** A document's own fields with those of every frame on screen in it. */
async function withFrames(document: PageDocument, frames: FrameOnScreen[], own: CardSurface, by: number, look: Look): Promise<CardSurface> {
  if (frames.length > 0) look.frames = true;
  const read = await Promise.all(frames.map(async (frame, i): Promise<CardSurface> => {
    const { src, holder, takesInput } = frame;
    const inside = await answerOf(document, i, `${frame.id} ${src}`, by, look);
    if (inside === null) return asSurface({});
    // What the page says the frame is still counts while the frame itself has
    // not come, or won't say.
    if (inside === undefined) return { ...asSurface({}), frames: [{ src, holder }], unread: takesInput ? [src] : [] };
    const coming = isComing(inside.url, src);
    return joinSurfaces(inside, { ...asSurface({}), frames: [{ src: inside.url, holder }, ...(coming ? [{ src, holder }] : [])] });
  }));
  return read.reduce(joinSurfaces, { card: own.card, frames: [], unread: [] });
}

/** What the nth frame says. One that has been looked at is asked again only for
 *  as long as an answer may be old, and is taken at its last word after that. */
async function answerOf(document: PageDocument, which: number, key: string, by: number, look: Look): Promise<FrameAnswer> {
  const { answers } = look, known = answers.has(key), before = answers.get(key);
  if (look.last) { if (!known) look.unknown = true; return before; }
  const answer = await inFrame(document, which, known ? Math.min(by, Date.now() + FRESH_MS) : by, (inner) => readSurface(inner, by - NESTED_MS)).catch(() => before);
  answers.set(key, answer);
  return answer;
}

/** Look inside one of a document's frames; null when the element holds none.
 *  Tried again when the frame was replaced under the look. */
async function inFrame<T>(document: PageDocument, which: "pressed" | number, by: number, look: (inner: PageDocument) => Promise<T>): Promise<T | null> {
  const once = async (): Promise<T | null> => {
    const inner = await document.frame(which);
    return inner && look(inner);
  };
  return answerWithin(once().catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, FRAME_AGAIN_MS));
    return once();
  }), by);
}

/** The answer, or a failure once `by` has passed. */
export async function answerWithin<T>(work: Promise<T>, by: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), Math.max(0, by - Date.now())); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}
