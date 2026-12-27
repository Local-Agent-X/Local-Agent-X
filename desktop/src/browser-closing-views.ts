/**
 * Which view closing webContents belonged to.
 *
 * Closing a view takes it out of the pool at once, but its page unloads after
 * that and can still send (an unload handler, a beacon). The egress ask names
 * the view from here, so such a request is scanned like any other of that view.
 * Nothing else may read it: to the rest of the app the view is gone.
 */

import type { WebContents } from "electron";

const closing = new Map<number, { viewId: string; contents: WebContents }>();

/** Record a view's contents as it closes. Contents destroyed since the last
 *  close are dropped here, so the record never outgrows the views still closing
 *  plus those closed since. */
export function rememberClosingView(viewId: string, webContentsId: number, contents: WebContents): void {
	for (const [id, entry] of closing) {
		if (entry.contents.isDestroyed()) closing.delete(id);
	}
	closing.set(webContentsId, { viewId, contents });
}

/** The view these contents belonged to when it was closed, or null. */
export function closingViewIdForWebContents(webContentsId: number): string | null {
	return closing.get(webContentsId)?.viewId ?? null;
}

export function _closingViewCountForTest(): number {
	return closing.size;
}
