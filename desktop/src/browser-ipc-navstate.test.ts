// The [browser.navstate] log lines: they say which view went where and how it
// ended, and never carry the query, fragment or userinfo of the address. The
// renderer still gets the whole address.
import { EventEmitter } from "node:events";
import { format } from "node:util";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ sent: [] as Array<{ url: string; loadError: { url: string } | null }> }));

vi.mock("./window", () => ({
	getMainWindow: () => ({
		isDestroyed: () => false,
		webContents: { send: (_channel: string, state: (typeof h.sent)[number]) => { h.sent.push(state); } },
	}),
}));
vi.mock("./config", () => ({ getLAXConfig: () => ({ port: 7007 }) }));
vi.mock("./browser-cert-proceed", () => ({ canProceedPastCertificate: () => false }));

import { wireNavPushes } from "./browser-ipc-navstate";

const METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
let lines: string[] = [];

beforeEach(() => {
	lines = [];
	h.sent.length = 0;
	for (const method of METHODS) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(format(...args)); });
	}
});
afterEach(() => { vi.restoreAllMocks(); });

function wiredView(viewId: string, url: string): EventEmitter {
	const wc = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		getURL: () => url,
		getTitle: () => "",
		isLoading: () => false,
		navigationHistory: { canGoBack: () => false, canGoForward: () => false },
	});
	wireNavPushes(viewId, wc as unknown as WebContents);
	return wc;
}

const CASES = [
	{ name: "the app's own page", url: "http://127.0.0.1:7007/settings?token=SECRET#frag", where: "app/settings" },
	{ name: "an outside page", url: "https://example.com/callback?code=abc#frag", where: "example.com" },
	{ name: "an address with userinfo", url: "https://alice:hunter2@example.com:8443/x", where: "example.com:8443" },
	{ name: "an inline document", url: "data:text/html,SECRET", where: "data" },
];
const PRIVATE = /SECRET|token|abc|frag|alice|hunter2|[?#@]/;

describe("navigation log lines", () => {
	it.each(CASES)("did-navigate to $name", ({ url, where }) => {
		wiredView("v1", url).emit("did-navigate", {}, url, 404, "Not Found");

		expect(lines).toEqual([`[browser.navstate] did-navigate view=v1 status=404 Not Found url=${where}`]);
		expect(lines.join("\n")).not.toMatch(PRIVATE);
		expect(h.sent.at(-1)?.url).toBe(url);
	});

	it.each(CASES)("did-fail-load of $name", ({ url, where }) => {
		wiredView("v2", url).emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, true);

		expect(lines).toEqual([`[browser.navstate] did-fail-load view=v2 code=-102 error=ERR_CONNECTION_REFUSED url=${where}`]);
		expect(lines.join("\n")).not.toMatch(PRIVATE);
		expect(h.sent.at(-1)?.loadError?.url).toBe(url);
	});

	it("logs nothing for the other navigation events", () => {
		const url = CASES[0].url;
		const wc = wiredView("v3", url);
		wc.emit("did-start-loading");
		wc.emit("did-navigate-in-page", {}, url, true);
		wc.emit("page-title-updated", {}, "t");
		wc.emit("did-stop-loading");
		wc.emit("did-fail-load", {}, -3, "ERR_ABORTED", url, true);
		wc.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, false);

		expect(lines).toEqual([]);
	});
});
