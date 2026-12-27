// A page in an AGENT view that asks for a new tab (a target=_blank link, a
// window.open with no size) opens as another agent view of the same chat, in
// the pane, not as a popup window. The agent followed "Tax returns and
// documents" on TurboTax and the page opened in a small separate window over
// the app (2026-12-02): the 2026-11-19 fix had turned only USER views' tab
// opens into pane tabs and left agent views on popup windows.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Deps = { tabOpener?: () => ((options: unknown) => unknown) | null };
const h = vi.hoisted(() => ({ depsByWc: new Map<number, Deps>(), nextWcId: 1 }));

vi.mock("electron", () => {
	class WebContentsView {
		readonly options: unknown;
		webContents = {
			id: h.nextWcId++,
			loadURL: () => Promise.resolve(),
			executeJavaScript: () => Promise.resolve(),
			on: () => {},
			isDestroyed: () => false,
			close: () => {},
			getURL: () => "about:blank",
			getTitle: () => "",
		};
		constructor(options: unknown) { this.options = options; }
		setBounds() {}
		setVisible() {}
	}
	return { WebContentsView };
});
vi.mock("./window", () => ({ getMainWindow: () => null }));
vi.mock("./browser-chat-overlay", () => ({ applyChatOverlay: () => {}, attachChatOverlay: () => {}, detachChatOverlay: () => {} }));
vi.mock("./browser-partition", () => ({ getHardenedPartitionSession: () => ({}), setViewTrustResolver: () => {}, viewWebPreferences: () => ({}) }));
vi.mock("./browser-download-routing", () => ({ viewTrust: () => true }));
vi.mock("./browser-view-popups", () => ({
	managePopups: (wc: { id: number }, deps: Deps) => { h.depsByWc.set(wc.id, deps); return { closeAll: () => {} }; },
}));
vi.mock("./in-app-browser", () => ({ armCoDrive: () => {} }));
vi.mock("./browser-offstage-host", () => ({ OFFSTAGE_SIZE: { width: 1, height: 1 }, parkView: () => {}, resizeParkedView: () => {}, unparkView: () => {} }));

import {
	closeBrowserView,
	createBrowserView,
	getBrowserView,
	listBrowserViews,
	setAgentTabOpenedNotifier,
	setPaneTabOpener,
} from "./browser-views";

/** The tab opener the pool hands a view's popup discipline, asked at open time. */
function tabOpenerOf(viewId: string) {
	const wc = getBrowserView(viewId)!.webContents as unknown as { id: number };
	return h.depsByWc.get(wc.id)!.tabOpener!();
}

const OPENED_BY = { webPreferences: { partition: "persist:lax-shared" }, webContents: { opener: true } };
let notified: Array<[string, string]>;

beforeEach(() => {
	for (const v of listBrowserViews()) closeBrowserView(v.viewId);
	notified = [];
	setAgentTabOpenedNotifier((viewId, openerViewId) => notified.push([viewId, openerViewId]));
	setPaneTabOpener(null);
});

describe("a tab opened from an agent view", () => {
	it("becomes an agent view of the same chat, on the opener's partition, and the pane is told", () => {
		createBrowserView("view-chat-tax-shared", { partition: "persist:lax-shared", agentDriven: true });
		const open = tabOpenerOf("view-chat-tax-shared");
		expect(open).not.toBeNull();
		const contents = open!(OPENED_BY);

		const opened = listBrowserViews().find((v) => v.viewId !== "view-chat-tax-shared")!;
		expect(opened.viewId).toMatch(/^view-chat-tax-shared-p\d+$/);
		expect(opened.agentDriven).toBe(true);
		expect(opened.partition).toBe("persist:lax-shared");
		// Hosted on the options Electron handed createWindow, so the opener keeps its reference.
		expect((getBrowserView(opened.viewId) as unknown as { options: unknown }).options).toBe(OPENED_BY);
		expect(contents).toBe(getBrowserView(opened.viewId)!.webContents);
		expect(notified).toEqual([[opened.viewId, "view-chat-tax-shared"]]);
	});

	it("from a later agent tab still names the chat's first view as its base", () => {
		createBrowserView("view-chat-tax-shared-t3", { partition: "persist:lax-shared", agentDriven: true });
		tabOpenerOf("view-chat-tax-shared-t3")!(OPENED_BY);
		expect(notified[0][0]).toMatch(/^view-chat-tax-shared-p\d+$/);
	});

	it("never takes the same id twice", () => {
		createBrowserView("view-chat-tax-shared", { partition: "persist:lax-shared", agentDriven: true });
		tabOpenerOf("view-chat-tax-shared")!(OPENED_BY);
		tabOpenerOf("view-chat-tax-shared")!(OPENED_BY);
		expect(new Set(notified.map(([id]) => id)).size).toBe(2);
	});

	it("stays a managed popup window when the agent view's id names no chat", () => {
		createBrowserView("job-1", { partition: "p", agentDriven: true });
		expect(tabOpenerOf("job-1")).toBeNull();
	});
});

describe("a tab opened from a user view", () => {
	it("still goes to the pane's own tab opener", () => {
		const paneTab = vi.fn(() => ({ id: -1 }));
		setPaneTabOpener(paneTab as never);
		createBrowserView("user-1", { partition: "persist:lax-shared", agentDriven: false });
		tabOpenerOf("user-1")!(OPENED_BY);
		expect(paneTab).toHaveBeenCalledWith("user-1", OPENED_BY);
		expect(notified).toEqual([]);
	});
});
