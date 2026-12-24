/**
 * The hidden window that checks a built app stays on loopback pages.
 *
 * Only the first address was checked: the page could then send the window to
 * any website or LAN address, and window.open there showed a visible window.
 * These run the real probeApp through the bridge, with a fake Electron window
 * whose page navigates while it loads.
 */
import { EventEmitter } from "events";
import type { ChildProcess } from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProbeAppReply } from "./contract/ipc.js";

const APP_URL = "http://127.0.0.1:7007/apps/x/index.html";

const fake = vi.hoisted(() => ({
	/** What the page does while it loads. */
	page: (_wc: FakeContents): void => {},
	destroyed: 0,
}));

interface FakeContents extends EventEmitter {
	openHandler: ((details: { url: string }) => { action: string }) | null;
}

vi.mock("electron", async () => {
	const { EventEmitter: Emitter } = await import("events");
	class Contents extends Emitter {
		openHandler: FakeContents["openHandler"] = null;
		setWindowOpenHandler(handler: FakeContents["openHandler"]): void { this.openHandler = handler; }
		isDestroyed(): boolean { return false; }
		async loadURL(): Promise<void> {
			fake.page(this);
			this.emit("did-finish-load");
		}
		async executeJavaScript(): Promise<unknown> { return { textLen: 10, els: 10, hasVisual: false }; }
	}
	class BrowserWindow {
		webContents = new Contents();
		isDestroyed(): boolean { return false; }
		destroy(): void { fake.destroyed++; }
	}
	return { BrowserWindow, shell: {} };
});
vi.mock("./server-bridge-browser", () => ({
	handleBrowserBridgeMessage: vi.fn(),
	isBrowserBridgeMessage: () => false,
	wireBrowserEgressEvaluator: () => {},
}));
vi.mock("./screen-capture-native", () => ({ captureScreenInMain: vi.fn() }));
vi.mock("./screen-watch", () => ({
	captureLive: vi.fn(), startScreenWatch: vi.fn(), stopAllScreenWatches: vi.fn(), stopScreenWatch: vi.fn(),
}));
vi.mock("./control-glow", () => ({ setControlGlow: vi.fn() }));
vi.mock("./android-view", () => ({ handleAndroidFrameMessage: vi.fn() }));
vi.mock("./open-workspace-file", () => ({ setWorkspaceRoot: vi.fn() }));

import { attachServerBridge } from "./server-bridge";

async function probe(page: (wc: FakeContents) => void): Promise<ProbeAppReply> {
	fake.page = page;
	const send = vi.fn();
	const proc = Object.assign(new EventEmitter(), { send }) as unknown as ChildProcess;
	attachServerBridge(proc, { onRestartServer: () => {}, onRelaunchApp: () => {} });
	proc.emit("message", { type: "lax:probe-app", id: 1, url: APP_URL });
	await vi.runAllTimersAsync();
	expect(send).toHaveBeenCalledTimes(1);
	return send.mock.calls[0][0] as ProbeAppReply;
}

/** The page starts a navigation; true when the window refused it. */
function navigate(wc: FakeContents, event: "will-navigate" | "will-redirect", url: string, isMainFrame = true): boolean {
	const preventDefault = vi.fn();
	wc.emit(event, { url, isMainFrame, isSameDocument: false, preventDefault }, url, false, isMainFrame);
	return preventDefault.mock.calls.length > 0;
}

describe("the app probe window", () => {
	beforeEach(() => { vi.useFakeTimers(); fake.destroyed = 0; });
	afterEach(() => { vi.useRealTimers(); });

	const refused = [
		"https://evil.example/?d=1",
		"http://192.168.1.1/admin",
		"http://127.0.0.1:7007@evil.example/",
		"file:///C:/Users/me/secret.txt",
	];
	for (const event of ["will-navigate", "will-redirect"] as const) {
		it.each(refused)(`refuses and reports a ${event} to %s`, async (url) => {
			let prevented = false;
			const reply = await probe((wc) => { prevented = navigate(wc, event, url); });
			expect(prevented).toBe(true);
			expect(reply.errors).toEqual([{ kind: "error", message: expect.stringContaining(url) }]);
			expect(reply.ok).toBe(true);
			expect(fake.destroyed).toBe(1);
		});

		it.each([
			"http://127.0.0.1:7007/apps/x/about.html",
			"http://localhost:4173/",
		])(`allows a ${event} to the loopback page %s`, async (url) => {
			let prevented = true;
			const reply = await probe((wc) => { prevented = navigate(wc, event, url); });
			expect(prevented).toBe(false);
			expect(reply).toMatchObject({ ok: true, booted: true, errors: [] });
		});
	}

	it("leaves a subframe's redirect alone", async () => {
		let prevented = true;
		const reply = await probe((wc) => {
			prevented = navigate(wc, "will-redirect", "https://www.youtube.com/embed/x", false);
		});
		expect(prevented).toBe(false);
		expect(reply.errors).toEqual([]);
	});

	it.each(["https://evil.example/", APP_URL, "about:blank"])("denies a popup to %s", async (url) => {
		let action: string | undefined;
		await probe((wc) => { action = wc.openHandler?.({ url }).action; });
		expect(action).toBe("deny");
	});
});
