/**
 * "browser-freeze-page": the page the Browser pane shows, as one document the
 * user can change by hand (public/js/page-copy.js starts it, the server saves
 * the copy as a mockup, src/routes/apps-hand-copy.ts).
 *
 * The page copies itself: public/js/page-freeze.js, the same file the Preview's
 * frame bridge runs, is evaluated in an isolated world of the view, so the
 * page's own scripts can neither change it nor hand it a function. Nothing in
 * the request chooses what runs. Only the main window may ask, and only for a
 * page this computer serves (contract/loopback-app-url.ts): that is what an app
 * being worked on looks like here, and a page from the internet is not the
 * user's to send edits about.
 *
 * What comes back is still the page's word for itself. The server cleans it
 * and serves the copy with scripts off.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { currentViewId } from "./browser-chat-views";
import type { InspectDebugger } from "./browser-inspect";
import { isTrustedBrowserSender } from "./browser-page-controls";
import { getBrowserView } from "./browser-views";
import { PROJECT_ROOT } from "./config";
import { isLoopbackAppUrl } from "./contract/loopback-app-url";

const FREEZE_WORLD = "lax-freeze";
const ANSWER_MS = 20_000;
/** A mockup's limit (src/app-runtime/mockup-document.ts MOCKUP_BYTES_MAX), which the server enforces. */
const COPY_BYTES_MAX = 6 * 1024 * 1024;

export type PageCopy = { html: string; url: string; title: string } | { error: string };

interface EvaluateReply {
	result?: { value?: unknown };
	exceptionDetails?: unknown;
}

const NOT_LOCAL = "Only a page this computer serves (http://localhost or http://127.0.0.1) can be edited by hand.";

function timeout(ms: number): Promise<never> {
	return new Promise((_resolve, reject) => { setTimeout(() => reject(new Error("The page did not answer in time.")), ms).unref(); });
}

/**
 * Run `script` (page-freeze.js) in the view and read its answer. `urlNow` is
 * asked before and after: a view that went somewhere else meanwhile is not the
 * page the user pressed the button on.
 */
export async function freezePageInView(dbg: InspectDebugger, script: string, urlNow: () => string, answerMs = ANSWER_MS): Promise<PageCopy> {
	const url = urlNow();
	if (!isLoopbackAppUrl(url)) return { error: NOT_LOCAL };
	try {
		if (!dbg.isAttached()) dbg.attach("1.3");
		const { frameTree } = (await dbg.sendCommand("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
		const { executionContextId } = (await dbg.sendCommand("Page.createIsolatedWorld", {
			frameId: frameTree.frame.id, worldName: FREEZE_WORLD,
		})) as { executionContextId: number };
		const reply = (await Promise.race([
			dbg.sendCommand("Runtime.evaluate", {
				expression: `${script}\n;__laxFreezePage()`, contextId: executionContextId, awaitPromise: true, returnByValue: true,
			}),
			timeout(answerMs),
		])) as EvaluateReply;
		const copy = reply.result?.value as { html?: unknown; title?: unknown } | undefined;
		if (reply.exceptionDetails || !copy || typeof copy.html !== "string" || !copy.html) return { error: "The page could not be copied." };
		if (urlNow() !== url) return { error: "The page changed while it was being copied. Try again." };
		if (Buffer.byteLength(copy.html) > COPY_BYTES_MAX) return { error: `This page is over ${COPY_BYTES_MAX / (1024 * 1024)} MB as one file, so it was not copied.` };
		return { html: copy.html, url, title: typeof copy.title === "string" ? copy.title.slice(0, 200) : "" };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** page-freeze.js as shipped with this install, read at each press so an update needs no restart of its own. */
function freezeScript(): string | null {
	if (!PROJECT_ROOT) return null;
	try { return readFileSync(join(PROJECT_ROOT, "public", "js", "page-freeze.js"), "utf-8"); }
	catch { return null; }
}

export function setupBrowserFreezePage(): void {
	ipcMain.handle("browser-freeze-page", async (event: IpcMainInvokeEvent): Promise<PageCopy> => {
		if (!isTrustedBrowserSender(event.sender)) return { error: "Not allowed from this window." };
		const view = getBrowserView(currentViewId());
		const script = freezeScript();
		if (!view || view.webContents.isDestroyed()) return { error: "There is no page showing." };
		if (!script) return { error: "This install is missing the file that copies a page." };
		const wc = view.webContents;
		return freezePageInView(wc.debugger, script, () => (wc.isDestroyed() ? "" : wc.getURL()));
	});
}
