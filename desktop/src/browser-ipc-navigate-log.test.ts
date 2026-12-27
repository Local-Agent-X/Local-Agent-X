// What the address bar's navigation writes to the desktop log. The lines land in
// desktop-stdio.log, so an address may appear there only without its query,
// fragment and userinfo. Runs the real browser-navigate handler; Electron and
// the view pool are fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Fn = (...args: unknown[]) => unknown;

const h = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	mainWin: { isDestroyed: () => false, webContents: { send: () => {}, getZoomFactor: () => 1 } },
	view: null as unknown,
}));

vi.mock("electron", () => ({
	ipcMain: { handle: (channel: string, fn: Fn) => { h.handlers.set(channel, fn); } },
	webContents: {},
}));
vi.mock("./config", () => ({ getLAXConfig: () => ({ port: 4321, authToken: "operator-token" }) }));
vi.mock("./window", () => ({ getMainWindow: () => h.mainWin }));
vi.mock("./browser-views", () => ({
	getBrowserView: () => h.view,
	setPoolChangedListener: () => {},
	setAgentViewEvictedNotifier: () => {},
	setPaneTabOpener: () => {},
	setAgentTabOpenedNotifier: () => {},
	setViewEndedNotifier: () => {},
}));
vi.mock("./browser-partition", () => ({ SHARED_BROWSER_PARTITION: "persist:test" }));
vi.mock("./browser-perception", () => ({ emitAgentTabOpened: () => {}, emitAgentViewClosed: () => {} }));
vi.mock("./browser-page-controls", () => ({
	isTrustedBrowserSender: (sender: unknown) => sender === h.mainWin.webContents,
	setupBrowserPageControls: () => {},
	wirePageControlsForPool: () => {},
}));
vi.mock("./browser-nav-buttons", () => ({ setupBrowserNavButtons: () => {} }));
vi.mock("./browser-cert-proceed", () => ({
	noteTypedNavigation: () => {}, setupBrowserCertProceed: () => {}, canProceedPastCertificate: () => false,
}));
vi.mock("./browser-downloads-ipc", () => ({ setupBrowserDownloadsIPC: () => {} }));
vi.mock("./browser-permission-bar-ipc", () => ({ setupBrowserPermissionBarIPC: () => {} }));
vi.mock("./browser-chat-pages", () => ({
	closeChatViews: () => {}, restIdlePages: () => {}, startPageRestTimer: () => {}, wakeRestedPage: () => undefined,
}));
vi.mock("./embedded-chrome-identity", () => ({ prepareEmbeddedChromeIdentityForNavigation: () => Promise.resolve() }));
vi.mock("./in-app-browser", () => ({ markHumanNavigation: () => {} }));

import { setupBrowserIPC } from "./browser-ipc";

const ADDRESSES = [
	{ what: "the app's own origin", url: "http://127.0.0.1:4321/settings?token=SECRET#frag", shown: "app/settings" },
	{ what: "an outside site", url: "https://alice:hunter2@auth.example/cb?code=abc123#frag", shown: "auth.example" },
];
const PRIVATE = ["SECRET", "token=", "abc123", "code=", "frag", "alice", "hunter2"];

const METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
let lines: string[];
let loads: string[];
let loadURL: (url: string) => Promise<void>;

/** Text of a console argument as Node prints it: an Error shows its message,
 *  stack and own properties. */
function printed(arg: unknown): string {
	return arg instanceof Error ? `${arg.stack} ${arg.message} ${JSON.stringify(arg)}` : typeof arg === "string" ? arg : JSON.stringify(arg);
}

async function navigate(url: string, sender: unknown = h.mainWin.webContents): Promise<string> {
	await h.handlers.get("browser-navigate")!({ sender }, url, true);
	const all = lines.join("\n");
	for (const secret of PRIVATE) expect(all).not.toContain(secret);
	return all;
}

beforeEach(() => {
	lines = [];
	loads = [];
	loadURL = async () => {};
	for (const method of METHODS) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(printed).join(" ")); });
	}
	h.handlers.clear();
	h.view = {
		webContents: {
			id: 7, isDestroyed: () => false, on: () => {}, focus: () => {},
			loadURL: (url: string) => { loads.push(url); return loadURL(url); },
		},
	};
	setupBrowserIPC();
});
afterEach(() => { vi.restoreAllMocks(); });

describe.each(ADDRESSES)("the log of a navigation to $what", ({ url, shown }) => {
	it("names the address without its private parts when the sender is not trusted", async () => {
		const all = await navigate(url, {});
		expect(loads).toEqual([]);
		expect(all).toContain("rejected manual navigate from untrusted sender");
		expect(all).toContain(shown);
	});

	it("names the view and the address without its private parts, and loads the full address", async () => {
		const all = await navigate(url);
		expect(loads).toEqual([url]);
		expect(all).toMatch(/manual navigate view=foreground\S* url=/);
		expect(all).toContain(`url=${shown}`);
	});

	it.each([
		["with Electron's code on the error", { code: "ERR_CONNECTION_REFUSED", errno: -102 }],
		["with only the message", {}],
	])("names the failure of a refused load, %s", async (_name, fields) => {
		loadURL = async (target) => {
			throw Object.assign(new Error(`ERR_CONNECTION_REFUSED (-102) loading '${target}'`), fields, { url: target });
		};
		await navigate(url);
		const failure = lines.find((line) => line.includes("manual navigate rejected"));
		expect(failure).toMatch(/view=foreground/);
		expect(failure).toContain(`url=${shown}`);
		expect(failure).toContain("ERR_CONNECTION_REFUSED");
	});

	it("falls back to the error's name when it carries no load code", async () => {
		loadURL = async (target) => { throw new TypeError(`cannot load ${target}`); };
		await navigate(url);
		expect(lines.find((line) => line.includes("manual navigate rejected"))).toContain("TypeError");
	});

	it("an aborted load is still not reported", async () => {
		loadURL = async (target) => { throw new Error(`ERR_ABORTED (-3) loading '${target}'`); };
		expect(await navigate(url)).not.toContain("manual navigate rejected");
	});
});
