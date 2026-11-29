/**
 * The pane's back, forward, reload and stop buttons, for the view on screen.
 *
 * Back, forward and reload are the user's own page loads: each one is noted
 * (browser-user-navigation.ts), so the page it loads may be a local server
 * even in a tab an agent has been driving.
 */
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";

import { isTrustedBrowserSender } from "./browser-page-controls";
import { getBrowserView } from "./browser-views";
import { currentViewId } from "./browser-chat-views";
import { noteUserNavigation } from "./browser-user-navigation";

function currentWebContents(): WebContents | undefined {
	return getBrowserView(currentViewId())?.webContents;
}

/** The page a back (-1) or forward (1) step loads is the user's. */
function noteUserHistoryStep(wc: WebContents, step: -1 | 1): void {
	const entry = wc.navigationHistory.getEntryAtIndex(wc.navigationHistory.getActiveIndex() + step);
	if (entry?.url) noteUserNavigation(wc.id, entry.url);
}

export function setupBrowserNavButtons(): void {
	ipcMain.handle("browser-go-back", (event: IpcMainInvokeEvent) => {
		if (!isTrustedBrowserSender(event.sender)) return;
		const wc = currentWebContents();
		if (!wc || !wc.navigationHistory.canGoBack()) return;
		noteUserHistoryStep(wc, -1);
		wc.navigationHistory.goBack();
	});

	ipcMain.handle("browser-go-forward", (event: IpcMainInvokeEvent) => {
		if (!isTrustedBrowserSender(event.sender)) return;
		const wc = currentWebContents();
		if (!wc || !wc.navigationHistory.canGoForward()) return;
		noteUserHistoryStep(wc, 1);
		wc.navigationHistory.goForward();
	});

	ipcMain.handle("browser-reload", (event: IpcMainInvokeEvent) => {
		if (!isTrustedBrowserSender(event.sender)) return;
		const wc = currentWebContents();
		if (!wc) return;
		noteUserNavigation(wc.id, wc.getURL());
		wc.reload();
	});

	// Stop the current view's in-flight load — the renderer's ↻ becomes ✕ while
	// the selected view is loading.
	ipcMain.handle("browser-stop", (event: IpcMainInvokeEvent) => {
		if (!isTrustedBrowserSender(event.sender)) return;
		currentWebContents()?.stop();
	});
}
