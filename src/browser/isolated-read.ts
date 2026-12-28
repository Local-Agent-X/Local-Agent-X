/**
 * Reads external Chrome's page from beside the page's own scripts: over the
 * DevTools protocol, in an isolated world, where the document is the same and
 * every built-in function is the browser's own. The in-app view's scripts run
 * in such a world already (desktop/src/server-bridge-browser.ts).
 *
 * The protocol also sees where a script can't, so two more things are read
 * here: the frame of another site the press lands in, from inside that frame,
 * and what a closed shadow root holds.
 *
 * Firefox and WebKit have no such protocol: there the read runs among the
 * page's scripts, which can falsify it, and a frame of another site is unread.
 */
import type { CDPSession, Page } from "playwright";
import { asExpression, pressAtPoint, SURFACE_OF_ROOT, type PressRead } from "./payment-page-script.js";
import { asPressFacts, asSurface, joinSurfaces, type CardSurface, type PressFacts } from "./payment-page.js";
import { moneyHostOfUrl } from "../net/payment-companies.js";

const WORLD = "lax-press";
/** Where a read leaves the elements to look into next; only this world sees it. */
const KEPT = "__laxPress";
/** Frames of other sites one inside the next. */
const MOST_FRAMES_DEEP = 5;

const sessions = new WeakMap<Page, CDPSession>();

async function sessionOf(page: Page): Promise<CDPSession | null> {
  const open = sessions.get(page);
  if (open) return open;
  try {
    const session = await page.context().newCDPSession(page);
    sessions.set(page, session);
    return session;
  } catch (e) {
    if (/only .*Chromium/i.test((e as Error).message)) return null;
    throw e;
  }
}

/** Run a read in the page and return its facts. Throws when it can't be run. */
export async function readPage(page: Page, read: PressRead): Promise<PressFacts | null> {
  const session = await sessionOf(page);
  if (!session) return asPressFacts(await page.evaluate(asExpression(read)));
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    return await readFrame(page, session, frameTree.frame.id, read, 0);
  } catch (e) {
    sessions.delete(page);
    void session.detach().catch(() => { /* gone with its page */ });
    throw e;
  }
}

/** The text of a value read in a frame's isolated world, or an object there. */
async function evaluate(session: CDPSession, contextId: number, expression: string, returnByValue: boolean) {
  const { result, exceptionDetails } = await session.send("Runtime.evaluate", { contextId, expression, returnByValue });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result;
}

async function readFrame(page: Page, session: CDPSession, frameId: string, read: PressRead, depth: number): Promise<PressFacts | null> {
  const { executionContextId: world } = await session.send("Page.createIsolatedWorld", { frameId, worldName: WORLD });
  const raw = (await evaluate(session, world, `(${read})(globalThis.${KEPT} = {})`, true)).value as { sealed?: number; at?: { x: number; y: number } | null } | null;
  let facts = asPressFacts(raw);
  if (!facts) return null;
  const sealed = Number(raw?.sealed) || 0;
  if (sealed > 0) facts = { ...facts, ...joinSurfaces(facts, await behindSealedRoots(session, world, sealed)), sealedCard: false };
  // A payment company's own frame is answered by whose it is.
  if (!facts.inFrame || moneyHostOfUrl(facts.pressedFrame) || depth >= MOST_FRAMES_DEEP) return facts;
  const inside = await readPressedFrame(page, session, world, raw?.at ? pressAtPoint(raw.at.x, raw.at.y) : read, depth).catch(() => null);
  if (!inside) return facts;
  return {
    ...inside, ...joinSurfaces(facts, inside),
    url: facts.url, wallet: facts.wallet || inside.wallet, sealedCard: facts.sealedCard || inside.sealedCard,
    inFrame: true, frameRead: inside.frameRead || !inside.inFrame,
    pressedFrame: [inside.pressedFrame, inside.url].find((url) => moneyHostOfUrl(url)) ?? facts.pressedFrame,
  };
}

/** What the press lands on, read from inside the frame the press lands in. */
async function readPressedFrame(page: Page, session: CDPSession, world: number, read: PressRead, depth: number): Promise<PressFacts | null> {
  const { objectId } = await evaluate(session, world, `${KEPT}.frame`, false);
  if (!objectId) return null;
  const { node } = await session.send("DOM.describeNode", { objectId });
  if (!node.frameId) return null;
  const own = await sessionOfFrame(page, node.frameId);
  try {
    return await readFrame(page, own ?? session, node.frameId, read, depth + 1);
  } finally { await own?.detach().catch(() => { /* gone with its frame */ }); }
}

/** A frame that runs in a process of its own has a session of its own; null
 *  for one that shares its page's. */
async function sessionOfFrame(page: Page, frameId: string): Promise<CDPSession | null> {
  for (const frame of page.frames()) {
    if (!frame.parentFrame()) continue;
    const own = await page.context().newCDPSession(frame).catch(() => null);
    if (!own) continue;
    const id = await own.send("Target.getTargetInfo").then(({ targetInfo }) => targetInfo.targetId, () => "");
    if (id === frameId) return own;
    await own.detach().catch(() => { /* gone with its frame */ });
  }
  return null;
}

/** The card fields and frames in the closed shadow roots among the elements
 *  the read found drawing nothing of their own. */
async function behindSealedRoots(session: CDPSession, world: number, count: number): Promise<CardSurface> {
  const found = await Promise.all(Array.from({ length: count }, async (_, i) => {
    const { objectId } = await evaluate(session, world, `${KEPT}.closed[${i}]`, false);
    if (!objectId) return null;
    const { node } = await session.send("DOM.describeNode", { objectId, pierce: true });
    const root = node.shadowRoots?.find((r) => r.shadowRootType === "closed");
    if (!root) return null;
    const { object } = await session.send("DOM.resolveNode", { backendNodeId: root.backendNodeId, executionContextId: world });
    const { result } = await session.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: SURFACE_OF_ROOT, returnByValue: true });
    return asSurface(result.value ?? {});
  }));
  return found.filter((s): s is CardSurface => s !== null).reduce(joinSurfaces, asSurface({}));
}
