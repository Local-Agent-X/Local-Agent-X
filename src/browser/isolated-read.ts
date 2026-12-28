/**
 * Reads what a press lands on, and every document on screen around it: the
 * page's own and each frame's, whosever site it is from, as the browser has
 * them (page-documents.ts). A frame is judged by the address it is at and the
 * fields it shows, not by what the page wrote on it.
 *
 * The frames are read side by side within FRAMES_MS. One that hasn't answered
 * by then is unread: that is a reason to ask when a person could type or press
 * in it, and none when it is an ad's pixel.
 */
import type { Page } from "playwright";
import { pressAtPoint, READ_SURFACE, type PressRead } from "./payment-page-script.js";
import { asPressFacts, asSurface, joinSurfaces, type CardSurface, type PressFacts } from "./payment-page.js";
import { playwrightDocument, withChromiumDocument, type PageDocument } from "./page-documents.js";
import { forgetPage, pageProtocol, viewProtocol, type PageProtocol } from "./page-protocol.js";
import { moneyHostOfUrl } from "../net/payment-companies.js";

/** For all the frames of a page together. One on screen answers in a few
 *  milliseconds; one whose page is stuck would hold every press up. */
const FRAMES_MS = 1_500;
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
  if (!protocol) return readPress(playwrightDocument(page.mainFrame()), read, Date.now() + FRAMES_MS);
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
  withChromiumDocument(protocol, (document) => readPress(document, read, Date.now() + FRAMES_MS));

/** Where the browser itself has the page, or "" when it won't say. */
export async function tabAddress(tab: Page | string): Promise<string> {
  const asked = async (): Promise<string> => {
    const protocol = typeof tab === "string" ? viewProtocol(tab) : await pageProtocol(tab);
    if (!protocol) return (tab as Page).url();
    return (await protocol.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", {})).targetInfo.url;
  };
  return within(asked(), Date.now() + ADDRESS_MS).catch(() => "");
}

/** A frame shows an empty page until the one it was sent to is there. */
const isComing = (url: string, src: string): boolean => url === "about:blank" && /^https?:/i.test(src);

interface FrameOnScreen { src: string; holder: string[]; takesInput: boolean }

/** The document the press lands in, and the frames on screen in it. */
async function readPress(document: PageDocument, read: PressRead, by: number): Promise<PressFacts | null> {
  const raw = await document.run(read) as { at?: { x: number; y: number } | null; frames?: FrameOnScreen[] } | null;
  const facts = asPressFacts(raw);
  if (!facts) return null;
  const pressed = facts.inFrame
    ? inFrame(document, "pressed", by, (inner) => readPress(inner, raw?.at ? pressAtPoint(raw.at.x, raw.at.y) : read, by - NESTED_MS)).catch(() => undefined)
    : Promise.resolve(null);
  const surface = await withFrames(document, raw?.frames ?? [], facts, by);
  const inside = await pressed;
  // An element that could hold a document and holds a picture.
  if (inside === null) return { ...facts, ...surface, inFrame: false };
  if (!inside) return { ...facts, ...surface };
  const coming = isComing(inside.url, facts.pressedFrame);
  return {
    ...inside, ...joinSurfaces(surface, inside),
    url: facts.url, wallet: facts.wallet || inside.wallet,
    inFrame: true, frameRead: !coming && (inside.frameRead || !inside.inFrame),
    pressedFrame: coming ? facts.pressedFrame : [inside.pressedFrame, inside.url].find((url) => moneyHostOfUrl(url)) ?? inside.url,
  };
}

interface DocumentSurface extends CardSurface { url: string }

async function readSurface(document: PageDocument, by: number): Promise<DocumentSurface> {
  const raw = await document.run(READ_SURFACE) as { url?: unknown; frames?: FrameOnScreen[] } | null;
  if (typeof raw?.url !== "string") throw new Error("the frame gave no facts");
  return { url: raw.url, ...await withFrames(document, raw.frames ?? [], asSurface(raw), by) };
}

/** A document's own fields with those of every frame on screen in it. */
async function withFrames(document: PageDocument, frames: FrameOnScreen[], own: CardSurface, by: number): Promise<CardSurface> {
  const read = await Promise.all(frames.map(async (frame, i): Promise<CardSurface> => {
    const { src, holder, takesInput } = frame;
    const inside = await inFrame(document, i, by, (inner) => readSurface(inner, by - NESTED_MS)).catch(() => undefined);
    if (inside === null) return asSurface({});
    // What the page says the frame is still counts while the frame itself has
    // not come, or won't say.
    if (inside === undefined) return { ...asSurface({}), frames: [{ src, holder }], unread: takesInput ? [src] : [] };
    const coming = isComing(inside.url, src);
    return joinSurfaces(inside, { ...asSurface({}), frames: [{ src: inside.url, holder }, ...(coming ? [{ src, holder }] : [])] });
  }));
  return read.reduce(joinSurfaces, { card: own.card, frames: [], unread: [] });
}

/** Look inside one of a document's frames; null when the element holds none.
 *  Tried again when the frame was replaced under the look. */
async function inFrame<T>(document: PageDocument, which: "pressed" | number, by: number, look: (inner: PageDocument) => Promise<T>): Promise<T | null> {
  const once = async (): Promise<T | null> => {
    const inner = await document.frame(which);
    return inner && look(inner);
  };
  return within(once().catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, FRAME_AGAIN_MS));
    return once();
  }), by);
}

async function within<T>(work: Promise<T>, by: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), Math.max(0, by - Date.now())); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}
