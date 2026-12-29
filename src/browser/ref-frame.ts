/**
 * Which document of a page a listed control is in. Two frames may hold a link of
 * the same name, and share an address or have none (srcdoc), so a frame is known
 * by its address and its place among the page's frames. When neither says which
 * one it is any more, there is no frame to look in: never "some other frame".
 *
 * In-page source, evaluated here too: both browsers go by the one rule.
 */
import type { ElementHandle, Frame, Page } from "playwright";
import type { DurableRef } from "./observation-types.js";

/** "page": the page itself. Else the frame's place: `nth` of the `like` frames
 *  with its address, and `index` of all `count` frames. */
export type FramePlace = "page" | { nth: number; like: number; index: number; count: number };

/** `(srcs, index)` → the place of the frame at `index`; `srcs` is every frame's address. */
export const FRAME_PLACE_SRC = `(srcs, index) => {
	const like = srcs.map((src, i) => i).filter((i) => srcs[i] === srcs[index]);
	return { nth: like.indexOf(index), like: like.length, index, count: srcs.length };
}`;

/** `(srcs, url, place)` → the index of the frame a ref is in, or -1. */
export const FRAME_OF_SRC = `(srcs, url, place) => {
	const was = place && place !== "page" ? place : { nth: 0, like: 1, index: 0, count: 1 };
	const like = srcs.map((src, i) => i).filter((i) => srcs[i] === url);
	if (like.length > 0) return like.length === was.like ? like[was.nth] : -1;
	// No frame has the address: the same frame, sent elsewhere, when none came or went.
	return srcs.length === was.count ? was.index : -1;
}`;

export const frameIndexOf = new Function(`return (${FRAME_OF_SRC})`)() as (srcs: string[], url: string, place?: FramePlace) => number;

/** Where external Chrome looks for a ref; null when its frame is gone. */
export async function rootOfRef(page: Page, ref: DurableRef): Promise<Page | Frame | null> {
  if (ref.frameUrl === undefined) return page;
  const frames = page.locator("iframe, frame");
  const index = frameIndexOf(await frames.evaluateAll((all) => all.map((f) => f.getAttribute("src") || "")), ref.frameUrl, ref.frame);
  if (index < 0) return null;
  const element: ElementHandle | null = await frames.nth(index).elementHandle({ timeout: 2_000 }).catch(() => null);
  return (await element?.contentFrame()) ?? null;
}
