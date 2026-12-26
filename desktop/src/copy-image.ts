// "Copy image" for a picture in the page (public/js/chat-image-menu.js): the
// picture itself goes on the clipboard, as the browser's own Copy image does,
// whatever origin it was loaded from. The page cannot do this for itself: a
// workspace picture comes from another origin, which a canvas refuses to read.
//
// The page says where the pointer was, in its own (CSS) pixels. The renderer
// takes window pixels, which differ by the page's zoom.

import type { WebContents } from "electron";

/** Copy the image under a point of `sender`'s page. False for a point that is
 *  not a place on a page; a point with no image under it copies nothing. */
export function copyImageAt(sender: Pick<WebContents, "copyImageAt" | "getZoomFactor">, x: unknown, y: unknown): boolean {
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return false;
  const zoom = sender.getZoomFactor();
  sender.copyImageAt(Math.round(x * zoom), Math.round(y * zoom));
  return true;
}
