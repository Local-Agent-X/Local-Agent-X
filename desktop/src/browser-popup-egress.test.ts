// A popup window a page opens is not a pool view, so a request from it used to
// reach the egress ask with no viewId, and the server then skipped the scan that
// stops data the agent read from leaving. The real pool, popup discipline and ask
// client run here over a stand-in for Electron.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "child_process";

type Handler = (...args: unknown[]) => void;
interface FakeContents {
	id: number;
	requestOpen(url: string, disposition: string): { action: string; createWindow?: (options: unknown) => { id: number } };
	emit(event: string, ...args: unknown[]): void;
}
const h = vi.hoisted(() => ({ makeContents: null as unknown as () => unknown }));

vi.mock("electron", () => {
	let nextId = 1;
	h.makeContents = () => {
		const listeners = new Map<string, Handler[]>();
		let openHandler: ((d: unknown) => unknown) | null = null;
		let destroyed = false;
		return {
			id: nextId++,
			setWindowOpenHandler: (fn: (d: unknown) => unknown) => { openHandler = fn; },
			on: (event: string, fn: Handler) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); },
			requestOpen: (url: string, disposition: string) => openHandler!({ url, disposition }),
			emit: (event: string, ...args: unknown[]) => { for (const fn of listeners.get(event) ?? []) fn(...args); },
			loadURL: () => Promise.resolve(),
			executeJavaScript: () => Promise.resolve(),
			isDestroyed: () => destroyed,
			close: () => { destroyed = true; },
			getURL: () => "about:blank",
			getTitle: () => "",
		};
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

import { closeBrowserView, createBrowserView, getBrowserView, listBrowserViews, viewIdForWebContents } from "./browser-views";
import { askServerEgress, settleEgressAsk } from "./server-bridge-egress";

const VIEW = "view-chat-tax-shared";
const POPUP_URL = "https://accounts.example/signin";

function openView(viewId: string): FakeContents {
	createBrowserView(viewId, { partition: "persist:lax-shared", agentDriven: true });
	return getBrowserView(viewId)!.webContents as unknown as FakeContents;
}

/** Open a popup window as Electron does: the handler allows it, then the child is
 *  announced. Its close() does nothing, as a page's beforeunload can make it. */
function openPopup(opener: FakeContents, disposition = "new-window"): FakeContents {
	const verdict = opener.requestOpen(POPUP_URL, disposition);
	expect(verdict.action).toBe("allow");
	expect(verdict.createWindow).toBeUndefined();
	const contents = h.makeContents() as FakeContents;
	opener.emit("did-create-window", { webContents: contents, once: () => {}, isDestroyed: () => false, close: () => {} });
	return contents;
}

/** One request from these contents, answered "allow" by the server if it is asked. */
async function request(webContentsId: number) {
	const sent: Array<{ id: number; viewId?: string }> = [];
	const proc = { connected: true, killed: false, send: (m: { id: number }) => { sent.push(m); return true; } };
	const decision = askServerEgress(proc as unknown as ChildProcess, { url: "https://other.example/?q=1", webContentsId });
	for (const ask of sent) settleEgressAsk(ask.id, true);
	return { allowed: (await decision).allowed, asks: sent.length, viewId: sent[0]?.viewId };
}

const warned: string[] = [];
beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation((line: unknown) => { warned.push(String(line)); });
	for (const v of listBrowserViews()) closeBrowserView(v.viewId);
	warned.length = 0;
});

describe("a request from a popup is judged as its opener's view", () => {
	it("a sized popup's ask carries the id of the view that opened it, not another's", async () => {
		const popup = openPopup(openView(VIEW));
		const otherPopup = openPopup(openView("view-chat-other-shared"));
		expect(await request(popup.id)).toEqual({ allowed: true, asks: 1, viewId: VIEW });
		expect(await request(otherPopup.id)).toEqual({ allowed: true, asks: 1, viewId: "view-chat-other-shared" });
	});

	it("so does a popup of a popup, also once the popup between them has closed", async () => {
		const popup = openPopup(openView(VIEW));
		const sized = openPopup(popup);
		const tabStyle = openPopup(popup, "foreground-tab");
		popup.emit("destroyed");
		expect((await request(sized.id)).viewId).toBe(VIEW);
		expect((await request(tabStyle.id)).viewId).toBe(VIEW);
	});

	it("a popup does not become a view: only the egress ask reads the opener", () => {
		const popup = openPopup(openView(VIEW));
		expect(viewIdForWebContents(popup.id)).toBeNull();
	});

	it("a tab-style open is still a view of its own, asked about under its own id", async () => {
		const tab = openView(VIEW).requestOpen(POPUP_URL, "foreground-tab").createWindow!({});
		expect((await request(tab.id)).viewId).toMatch(/^view-chat-tax-shared-p\d+$/);
	});
});

describe("a popup whose opener's view has gone", () => {
	it("is refused without asking the server, and the log says so by host only", async () => {
		const popup = openPopup(openView(VIEW));
		closeBrowserView(VIEW);
		expect(await request(popup.id)).toEqual({ allowed: false, asks: 0, viewId: undefined });
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain("other.example");
		expect(warned[0]).not.toContain("q=1");
	});

	it("is refused too when a popup that outlived the view opened it", async () => {
		const popup = openPopup(openView(VIEW));
		closeBrowserView(VIEW);
		expect((await request(openPopup(popup).id)).allowed).toBe(false);
	});
});

it("contents that are neither a view nor a popup are asked about with no view, as before", async () => {
	expect(await request(987_654)).toEqual({ allowed: true, asks: 1, viewId: undefined });
});
