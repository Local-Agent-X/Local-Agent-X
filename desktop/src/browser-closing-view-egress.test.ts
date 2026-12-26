// Closing a view starts its page's teardown; the page can still send on unload
// after the pool has let the view go. That request used to reach the egress ask
// with no viewId, and the server then skipped the scan that stops data the agent
// read from leaving. The real pool and ask client run here over a stand-in for
// Electron.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "child_process";

type Handler = (...args: unknown[]) => void;
interface FakeContents {
	id: number;
	emit(event: string, ...args: unknown[]): void;
}
const h = vi.hoisted(() => ({ makeContents: null as unknown as () => unknown }));

vi.mock("electron", () => {
	let nextId = 1;
	h.makeContents = () => {
		const listeners = new Map<string, Handler[]>();
		let destroyed = false;
		const contents = {
			id: nextId++,
			setWindowOpenHandler: () => {},
			on: (event: string, fn: Handler) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); },
			emit: (event: string, ...args: unknown[]) => {
				if (event === "destroyed") destroyed = true;
				for (const fn of listeners.get(event) ?? []) fn(...args);
			},
			loadURL: () => Promise.resolve(),
			executeJavaScript: () => Promise.resolve(),
			isDestroyed: () => destroyed,
			// The page unloads first; "destroyed" follows when a test emits it.
			close: () => {},
			getURL: () => "about:blank",
			getTitle: () => "",
		};
		return contents;
	};
	class WebContentsView {
		webContents = h.makeContents();
		setBounds() {}
		setVisible() {}
	}
	return { WebContentsView };
});
vi.mock("./window", () => ({ getMainWindow: () => null }));
vi.mock("./browser-chat-overlay", () => ({ applyChatOverlay: () => {}, attachChatOverlay: () => {}, detachChatOverlay: () => {} }));
vi.mock("./browser-partition", () => ({ getHardenedPartitionSession: () => ({}), setViewTrustResolver: () => {}, viewWebPreferences: () => ({}) }));
vi.mock("./browser-download-routing", () => ({ viewTrust: () => true }));
vi.mock("./in-app-browser", () => ({ armCoDrive: () => {} }));
vi.mock("./browser-offstage-host", () => ({ OFFSTAGE_SIZE: { width: 1, height: 1 }, parkView: () => {}, resizeParkedView: () => {}, unparkView: () => {} }));

import { _closingViewCountForTest } from "./browser-closing-views";
import { closeBrowserView, createBrowserView, getBrowserView, listBrowserViews, viewIdForWebContents } from "./browser-views";
import { askServerEgress, settleEgressAsk } from "./server-bridge-egress";

const VIEW = "view-chat-tax-shared";
const opened: FakeContents[] = [];

function openView(viewId: string): FakeContents {
	createBrowserView(viewId, { partition: "persist:lax-shared", agentDriven: true });
	const contents = getBrowserView(viewId)!.webContents as unknown as FakeContents;
	opened.push(contents);
	return contents;
}

/** One request from these contents, answered by the server as `answer`. */
async function request(webContentsId: number, answer = true) {
	const sent: Array<{ id: number; viewId?: string }> = [];
	const proc = { connected: true, killed: false, send: (m: { id: number }) => { sent.push(m); return true; } };
	const decision = askServerEgress(proc as unknown as ChildProcess, { url: "https://other.example/beacon", method: "POST", body: "b", webContentsId });
	for (const ask of sent) settleEgressAsk(ask.id, answer);
	return { allowed: (await decision).allowed, asks: sent.length, viewId: sent[0]?.viewId };
}

beforeEach(() => {
	for (const v of listBrowserViews()) closeBrowserView(v.viewId);
	for (const contents of opened.splice(0)) contents.emit("destroyed");
});

describe("a request a page sends while its view closes", () => {
	it("is asked about under the id of the view it belonged to, and the server's answer stands", async () => {
		const page = openView(VIEW);
		const other = openView("view-chat-other-shared");
		closeBrowserView(VIEW);
		closeBrowserView("view-chat-other-shared");
		expect(await request(page.id)).toEqual({ allowed: true, asks: 1, viewId: VIEW });
		expect(await request(page.id, false)).toEqual({ allowed: false, asks: 1, viewId: VIEW });
		expect((await request(other.id)).viewId).toBe("view-chat-other-shared");
	});

	it("still names its view once a new view has taken the same id", async () => {
		const closing = openView(VIEW);
		closeBrowserView(VIEW);
		const reopened = openView(VIEW);
		expect((await request(closing.id)).viewId).toBe(VIEW);
		expect((await request(reopened.id)).viewId).toBe(VIEW);
	});

	it("does not keep the view in the pool: only the egress ask knows it", () => {
		const page = openView(VIEW);
		closeBrowserView(VIEW);
		expect(viewIdForWebContents(page.id)).toBeNull();
		expect(listBrowserViews()).toEqual([]);
	});
});

describe("the record of closing views", () => {
	it("does not grow with every view closed: contents that are gone are dropped", () => {
		for (let i = 0; i < 50; i++) {
			const page = openView(`view-chat-${i}-shared`);
			closeBrowserView(`view-chat-${i}-shared`);
			page.emit("destroyed");
			expect(_closingViewCountForTest()).toBe(1);
		}
	});

	it("keeps contents that are still closing however many views close after them", async () => {
		const slow = openView(VIEW);
		closeBrowserView(VIEW);
		for (let i = 0; i < 50; i++) {
			const page = openView(`view-chat-${i}-shared`);
			closeBrowserView(`view-chat-${i}-shared`);
			page.emit("destroyed");
		}
		expect((await request(slow.id)).viewId).toBe(VIEW);
		expect(_closingViewCountForTest()).toBe(2);
	});
});
