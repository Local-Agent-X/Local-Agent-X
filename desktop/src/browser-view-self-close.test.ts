// A page can end by itself: a sign-in tab calls window.close() when it is done.
// Electron then destroys its webContents and the view's `webContents` property
// becomes undefined (Electron 43). The pool kept that dead view, so the
// once-a-minute rest check threw every minute, each time an error dialog over
// the desktop (2026-12-27). The real pool, chat ownership, rest check and pane
// IPC run here over a stand-in for Electron that ends pages the same way.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Fn = (...args: unknown[]) => unknown;
type OpenTab = (options: unknown) => unknown;
interface FakeContents { id: number; url: string; end(): void }

const h = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	children: [] as unknown[],
	winGone: false,
	openers: new Map<number, () => ((options: unknown) => unknown) | null>(),
	win: null as unknown as { webContents: unknown },
	agentClosed: [] as string[],
}));

vi.mock("electron", () => {
	let nextId = 1;
	class WebContentsView {
		webContents: unknown;
		constructor() {
			const listeners = new Map<string, Fn[]>();
			const on = (event: string, fn: Fn) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); };
			let destroyed = false;
			const contents = {
				id: nextId++, url: "https://site.example/",
				on, once: on,
				loadURL: () => Promise.resolve(),
				executeJavaScript: () => Promise.resolve(),
				isDestroyed: () => destroyed,
				isCurrentlyAudible: () => false,
				isLoading: () => false,
				navigationHistory: { canGoBack: () => false, canGoForward: () => false },
				getURL: () => contents.url,
				getTitle: () => "",
				close: () => {}, // "destroyed" follows later, when a test ends the page
				end: () => {
					destroyed = true;
					this.webContents = undefined;
					for (const fn of listeners.get("destroyed") ?? []) fn();
				},
			};
			this.webContents = contents;
		}
		setBounds() {}
		setVisible() {}
	}
	return { WebContentsView, ipcMain: { handle: (channel: string, fn: Fn) => { h.handlers.set(channel, fn); } } };
});
vi.mock("./window", () => {
	h.win = Object.assign({
		isDestroyed: () => h.winGone,
		webContents: { send: () => {}, getZoomFactor: () => 1 },
		contentView: {
			addChildView: (v: unknown) => { h.children.push(v); },
			removeChildView: (v: unknown) => { h.children = h.children.filter((c) => c !== v); },
		},
	});
	return { getMainWindow: () => h.win };
});
vi.mock("./config", () => ({ getLAXConfig: () => ({ port: 4321 }) }));
vi.mock("./browser-chat-overlay", () => ({ applyChatOverlay: () => {}, attachChatOverlay: () => {}, detachChatOverlay: () => {} }));
vi.mock("./browser-partition", () => ({
	SHARED_BROWSER_PARTITION: "persist:lax-shared",
	getHardenedPartitionSession: () => ({}), setViewTrustResolver: () => {}, viewWebPreferences: () => ({}),
}));
vi.mock("./browser-download-routing", () => ({ viewTrust: () => true }));
vi.mock("./browser-view-popups", () => ({
	managePopups: (wc: { id: number }, deps: { tabOpener: () => OpenTab | null }) => {
		h.openers.set(wc.id, deps.tabOpener);
		return { closeAll: () => {} };
	},
}));
vi.mock("./in-app-browser", () => ({ armCoDrive: () => {}, markHumanNavigation: () => {} }));
vi.mock("./browser-offstage-host", () => ({ OFFSTAGE_SIZE: { width: 1, height: 1 }, parkView: () => {}, resizeParkedView: () => {}, unparkView: () => {} }));
vi.mock("./browser-perception", () => ({ emitAgentTabOpened: () => {}, emitAgentViewClosed: (id: string) => { h.agentClosed.push(id); } }));
vi.mock("./browser-page-controls", () => ({ isTrustedBrowserSender: () => true, setupBrowserPageControls: () => {}, wirePageControlsForPool: () => {} }));
vi.mock("./browser-nav-buttons", () => ({ setupBrowserNavButtons: () => {} }));
vi.mock("./browser-cert-proceed", () => ({ noteTypedNavigation: () => {}, setupBrowserCertProceed: () => {}, canProceedPastCertificate: () => false }));
vi.mock("./browser-downloads-ipc", () => ({ setupBrowserDownloadsIPC: () => {} }));
vi.mock("./browser-permission-bar-ipc", () => ({ setupBrowserPermissionBarIPC: () => {} }));
vi.mock("./embedded-chrome-identity", () => ({ prepareEmbeddedChromeIdentityForNavigation: () => Promise.resolve() }));

import { setupBrowserIPC } from "./browser-ipc";
import { restIdlePages } from "./browser-chat-pages";
import { _resetBrowserChatViewsForTest, currentViewId, homeViewId, setBoundChat, setCurrentViewId } from "./browser-chat-views";
import { closeBrowserView, createBrowserView, getAttachedViewId, getBrowserView, listBrowserViews } from "./browser-views";

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({ sender: {} }, ...args);
const contentsOf = (viewId: string) => getBrowserView(viewId)!.webContents as unknown as FakeContents;
const ids = () => listBrowserViews().map((v) => v.viewId);

/** The page in `viewId` opens a tab; its view id. */
function openTabFrom(viewId: string): string {
	const before = new Set(ids());
	h.openers.get(contentsOf(viewId).id)!()!({});
	return ids().find((id) => !before.has(id))!;
}

setupBrowserIPC();

beforeEach(() => {
	h.winGone = false;
	for (const id of ids()) closeBrowserView(id);
	_resetBrowserChatViewsForTest();
	h.children = [];
	h.agentClosed = [];
	setBoundChat("chat-a");
	call("browser-set-visible", true); // the chat's home view, on screen
});

describe("a page that closes itself", () => {
	it("leaves the pool, and the rest check runs on without it", () => {
		const tab = openTabFrom(homeViewId());
		contentsOf(tab).end();
		expect(ids()).toEqual([homeViewId()]);
		expect(() => restIdlePages()).not.toThrow();
	});

	it("puts the pane back on the page that opened it", async () => {
		await call("browser-new-tab", "https://site.example/");
		const site = currentViewId();
		const signIn = openTabFrom(site);
		expect(getAttachedViewId()).toBe(signIn);
		contentsOf(signIn).end();
		expect(currentViewId()).toBe(site);
		expect(getAttachedViewId()).toBe(site);
		expect(h.children).toEqual([getBrowserView(site)]);
	});

	it("puts the pane on the chat's home view when its opener is gone too", async () => {
		await call("browser-new-tab", "https://site.example/");
		const site = currentViewId();
		const signIn = openTabFrom(site);
		call("browser-close-view", site);
		contentsOf(signIn).end();
		expect(getAttachedViewId()).toBe(homeViewId());
	});

	it("attaches nothing while the pane is closed", () => {
		const tab = openTabFrom(homeViewId());
		call("browser-set-visible", false);
		contentsOf(tab).end();
		expect(getAttachedViewId()).toBeNull();
		expect(currentViewId()).toBe(homeViewId());
	});

	it("in an agent's view tells the server, and leaves the user's page alone", () => {
		createBrowserView("view-chat-a-shared", { partition: "p", agentDriven: true });
		contentsOf("view-chat-a-shared").end();
		expect(h.agentClosed).toEqual(["view-chat-a-shared"]);
		expect(getAttachedViewId()).toBe(homeViewId());
	});
});

describe("a page that ends after the app let go of it", () => {
	it("does not take down a new view under the same id", () => {
		createBrowserView("view-chat-a-shared", { partition: "p", agentDriven: true });
		const closed = contentsOf("view-chat-a-shared");
		closeBrowserView("view-chat-a-shared");
		createBrowserView("view-chat-a-shared", { partition: "p", agentDriven: true });
		closed.end();
		expect(ids()).toContain("view-chat-a-shared");
		expect(h.agentClosed).toEqual([]);
	});

	it("makes no new view when the window has gone", () => {
		setCurrentViewId(homeViewId());
		const home = contentsOf(homeViewId());
		h.winGone = true;
		home.end();
		expect(ids()).toEqual([]);
	});
});
