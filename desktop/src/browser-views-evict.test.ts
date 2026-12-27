// The cap on hidden agent views never closes the page a chat's pane is set to
// show. With the window hidden (minimised, covered, screen locked) every view
// is detached, so a personal agent's page was the oldest one the moment a job
// or another chat opened a few views, and the user came back to a blank tab
// (2026-11-29).
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ children: [] as unknown[] }));

vi.mock("electron", () => {
	class WebContentsView {
		bounds: unknown = null;
		webContents = {
			id: Math.floor(Math.random() * 1e9),
			loadURL: () => Promise.resolve(),
			executeJavaScript: () => Promise.resolve(),
			on: () => {},
			isDestroyed: () => false,
			close: () => {},
			getURL: () => "about:blank",
			getTitle: () => "",
		};
		setBounds(b: unknown) { this.bounds = b; }
		setVisible() {}
	}
	return { WebContentsView };
});
vi.mock("./window", () => ({
	getMainWindow: () => ({
		isDestroyed: () => false,
		contentView: {
			get children() { return h.children; },
			addChildView: (v: unknown) => { h.children.push(v); },
			removeChildView: (v: unknown) => { h.children = h.children.filter((c) => c !== v); },
		},
	}),
}));
vi.mock("./browser-chat-overlay", () => ({ applyChatOverlay: () => {}, attachChatOverlay: () => {}, detachChatOverlay: () => {} }));
vi.mock("./browser-partition", () => ({ getHardenedPartitionSession: () => ({}), setViewTrustResolver: () => {}, viewWebPreferences: () => ({}) }));
vi.mock("./browser-download-routing", () => ({ viewTrust: () => true }));
vi.mock("./browser-view-popups", () => ({ managePopups: () => ({ closeAll: () => {} }) }));
vi.mock("./in-app-browser", () => ({ armCoDrive: () => {} }));
vi.mock("./browser-offstage-host", () => ({ OFFSTAGE_SIZE: { width: 1, height: 1 }, parkView: () => {}, resizeParkedView: () => {}, unparkView: () => {} }));


import { closeBrowserView, createBrowserView, hideAttachedBrowserView, listBrowserViews } from "./browser-views";
import { _resetBrowserChatViewsForTest, setCurrentViewId } from "./browser-chat-views";

const ids = () => listBrowserViews().map((v) => v.viewId).sort();

beforeEach(() => {
	hideAttachedBrowserView();
	for (const v of listBrowserViews()) closeBrowserView(v.viewId);
	h.children = [];
	_resetBrowserChatViewsForTest();
});

describe("the cap on hidden agent views", () => {
	it("closes the oldest agent views over the cap", () => {
		for (const id of ["a1", "a2", "a3", "a4", "a5"]) createBrowserView(id, { partition: "p", agentDriven: true });
		expect(ids()).toEqual(["a2", "a3", "a4", "a5"]);
	});

	it("never closes the page a chat's pane shows, even the oldest, while the window is hidden", () => {
		createBrowserView("view-chat-invo-shared", { partition: "persist:lax-agent-invo", agentDriven: true });
		setCurrentViewId("view-chat-invo-shared", "chat-invo");
		for (const id of ["job-1", "job-2", "job-3", "job-4", "job-5"]) createBrowserView(id, { partition: "p", agentDriven: true });
		expect(ids()).toContain("view-chat-invo-shared");
		// The others still go oldest first, and the cap holds for them: the page
		// a pane shows does not count against it.
		expect(ids()).toEqual(["job-2", "job-3", "job-4", "job-5", "view-chat-invo-shared"]);
	});
});
