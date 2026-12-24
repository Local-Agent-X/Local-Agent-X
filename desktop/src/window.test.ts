// The main window is the one window that carries the preload bridge
// (window.desktop: terminal PTY, open-file, settings IPC). It therefore may
// only ever show the app shell; a navigation that would put an agent page, a
// local file or an external site under that bridge is cancelled and routed the
// way window.open routes it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	type Handler = (...args: unknown[]) => unknown;
	class FakeWindow {
		static created: FakeWindow[] = [];
		readonly handlers = new Map<string, Handler>();
		readonly loadURL = vi.fn(async (_url: string) => undefined);
		readonly maximize = vi.fn();
		readonly setParentWindow = vi.fn();
		readonly setTitleBarOverlay = vi.fn();
		readonly isDestroyed = () => false;
		readonly on = vi.fn();
		readonly once = vi.fn();
		readonly webContents = {
			on: (event: string, handler: Handler) => { this.handlers.set(event, handler); },
			setWindowOpenHandler: vi.fn(),
			getURL: vi.fn(() => ""),
			setZoomFactor: vi.fn(),
		};
		constructor(readonly options: Record<string, unknown>) { FakeWindow.created.push(this); }
	}
	return {
		FakeWindow,
		openExternal: vi.fn(async (_url: string) => undefined),
		openLinkedFile: vi.fn(async (_path: string) => ""),
	};
});

vi.mock("electron", () => ({
	BrowserWindow: mocks.FakeWindow,
	Menu: class {},
	MenuItem: class {},
	shell: { openExternal: mocks.openExternal },
}));
vi.mock("./config", () => ({
	ICON_PATH: "",
	getLAXConfig: () => ({ port: 4321, authToken: "tok" }),
	reloadLAXConfig: () => ({ port: 4321, authToken: "tok" }),
}));
vi.mock("./settings", () => ({
	getSetting: (key: string) => (key === "windowBounds" ? { width: 1200, height: 800 } : key === "theme" ? "light" : false),
	setSetting: () => undefined,
}));
vi.mock("./theme", () => ({
	bgForTheme: () => "#ffffff",
	overlayForTheme: () => ({ color: "#ffffff", symbolColor: "#000000" }),
}));
vi.mock("./splash", () => ({ buildSplashDataUrl: () => "data:text/html,splash" }));
vi.mock("./server-process", () => ({
	isServerRunning: () => new Promise<boolean>(() => {}),
	isQuittingFlag: () => false,
}));
vi.mock("./open-workspace-file", () => ({ openLinkedFile: mocks.openLinkedFile }));
vi.mock("./window-injections", () => ({ buildAppDragStripJs: () => "" }));
vi.mock("./native-view-log", async (importOriginal) => ({
	...(await importOriginal<typeof import("./native-view-log")>()),
	startNativeViewLog: () => {},
}));

import { createWindow } from "./window";

const ORIGIN = "http://127.0.0.1:4321";
const BRIDGELESS = { contextIsolation: true, nodeIntegration: false, sandbox: true };
const created = mocks.FakeWindow.created;

function navigateMainWindow(url: string): ReturnType<typeof vi.fn> {
	const preventDefault = vi.fn();
	created[0].handlers.get("will-navigate")?.({ preventDefault }, url);
	return preventDefault;
}

beforeEach(() => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	created.length = 0;
	mocks.openExternal.mockClear();
	mocks.openLinkedFile.mockClear();
	createWindow();
});
afterEach(() => { vi.restoreAllMocks(); });

describe("the main window", () => {
	it("is the window that carries the preload, sandboxed and isolated", () => {
		expect(created).toHaveLength(1);
		expect(created[0].options.webPreferences).toMatchObject({
			preload: expect.stringMatching(/preload\.js$/),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		});
	});

	it("navigates to the app shell", () => {
		expect(navigateMainWindow(`${ORIGIN}/?token=tok`)).not.toHaveBeenCalled();
	});

	it.each([
		`${ORIGIN}/files/report.html?token=tok`,
		`${ORIGIN}/apps/game/`,
		`${ORIGIN}/account.html`,
		"http://127.0.0.1:43210/",
		`${ORIGIN}@evil.example/`,
		"https://evil.example/",
		"file:///C:/Users/me/dropped.html",
	])("never shows %s under the bridge", (url) => {
		expect(navigateMainWindow(url)).toHaveBeenCalled();
		for (const w of created.slice(1)) expect(w.options.webPreferences).toEqual(BRIDGELESS);
	});

	it("opens a /files/ page it was sent to in a window without the bridge", () => {
		const page = `${ORIGIN}/files/report.html?token=tok`;
		navigateMainWindow(page);
		expect(created).toHaveLength(2);
		expect(created[1].options.webPreferences).toEqual(BRIDGELESS);
		expect(created[1].loadURL).toHaveBeenCalledWith(page);
	});

	// The artifacts panel opens served media with ?token=; the system browser
	// would keep the operator token in its history.
	it.each(["images/chart.png", "videos/clip.mp4", "uploads/photo.jpg"])("opens served media (%s) in a window without the bridge, never the system browser", (path) => {
		const page = `${ORIGIN}/${path}?token=tok`;
		navigateMainWindow(page);
		expect(created).toHaveLength(2);
		expect(created[1].options.webPreferences).toEqual(BRIDGELESS);
		expect(created[1].loadURL).toHaveBeenCalledWith(page);
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});

	// did-fail-load fires for subframes too. A pinned app whose folder is gone
	// fails inside #pin-iframe; reloading the window for it blanked the whole
	// shell and dropped the user back on the home screen.
	describe("when a load fails", () => {
		const failLoad = (url: string, isMainFrame: boolean) =>
			created[0].handlers.get("did-fail-load")?.({}, -27, "ERR_BLOCKED_BY_RESPONSE", url, isMainFrame);

		beforeEach(() => { vi.useFakeTimers(); });
		afterEach(() => { vi.useRealTimers(); });

		it("leaves the shell alone when a frame inside it fails", () => {
			created[0].loadURL.mockClear();
			failLoad(`${ORIGIN}/apps/dino-todo/?_t=1`, false);
			vi.advanceTimersByTime(5_000);
			expect(created[0].loadURL).not.toHaveBeenCalled();
		});

		it("reloads the shell when the window's own document fails", () => {
			created[0].loadURL.mockClear();
			failLoad(`${ORIGIN}/?token=tok`, true);
			vi.advanceTimersByTime(1_000);
			expect(created[0].loadURL).toHaveBeenCalledWith(expect.stringContaining(ORIGIN));
		});

		describe("each spell of failed loads", () => {
			const SHELL = `${ORIGIN}/?token=tok`;
			const emit = (event: string, ...args: unknown[]) => created[0].handlers.get(event)?.({}, ...args);
			// Electron's order. A load the server answered: did-navigate, then
			// did-finish-load. A failed one: did-fail-load and no did-navigate, then
			// did-finish-load for Chromium's error page, with getURL() still
			// answering the address that failed.
			const shellLoads = () => {
				created[0].webContents.getURL.mockReturnValue(SHELL);
				emit("did-navigate", SHELL, 200, "OK");
				emit("did-finish-load");
			};
			const shellFails = () => {
				created[0].webContents.getURL.mockReturnValue(SHELL);
				failLoad(SHELL, true);
				emit("did-finish-load");
			};
			const loads = () => created[0].loadURL.mock.calls.length;
			let gaveUp: ReturnType<typeof vi.spyOn>;

			/** The server stays down: every retry fails, until the window gives up. */
			const failUntilGaveUp = (): number => {
				const startedAt = Date.now();
				shellFails();
				for (let i = 0; i < 200 && gaveUp.mock.calls.length === 0; i++) {
					const before = loads();
					vi.advanceTimersByTime(1_000);
					expect(loads()).toBe(before + 1);
					shellFails();
				}
				return Date.now() - startedAt;
			};

			beforeEach(() => {
				gaveUp = vi.spyOn(console, "error").mockImplementation(() => {});
				created[0].loadURL.mockClear();
			});

			it("retries again when a load fails long after an earlier spell recovered", () => {
				shellFails();
				vi.advanceTimersByTime(1_000);
				expect(loads()).toBe(1);
				shellLoads();

				vi.advanceTimersByTime(10 * 60_000);
				shellFails();
				vi.advanceTimersByTime(1_000);
				expect(loads()).toBe(2);
				expect(gaveUp).not.toHaveBeenCalled();
			});

			it("gives up once 90 seconds have passed, though the error page itself finishes loading every time", () => {
				expect(failUntilGaveUp()).toBe(91_000);
				expect(gaveUp).toHaveBeenCalledTimes(1);
				expect(gaveUp).toHaveBeenCalledWith(expect.stringContaining("Gave up loading"));
				const atGiveUp = loads();
				vi.advanceTimersByTime(10 * 60_000);
				expect(loads()).toBe(atGiveUp);
			});

			it("retries a reload the user asks for after the window gave up", () => {
				failUntilGaveUp();
				const atGiveUp = loads();
				vi.advanceTimersByTime(60_000);
				shellFails();
				vi.advanceTimersByTime(1_000);
				expect(loads()).toBe(atGiveUp + 1);
				expect(gaveUp).toHaveBeenCalledTimes(1);
			});

			it("drops the pending retry when the shell loads first", () => {
				shellFails();
				vi.advanceTimersByTime(500);
				shellLoads();
				vi.advanceTimersByTime(60_000);
				expect(loads()).toBe(0);
			});

			it("keeps the pending retry when a frame navigates or a page that is not the shell finishes", () => {
				shellFails();
				emit("did-frame-finish-load", false);
				created[0].webContents.getURL.mockReturnValue("data:text/html,splash");
				emit("did-navigate", "data:text/html,splash", -1, "");
				emit("did-finish-load");
				vi.advanceTimersByTime(1_000);
				expect(loads()).toBe(1);
			});

			it("drops the pending retry when the window closes, for a window opened after it too", () => {
				shellFails();
				const closed = created[0].on.mock.calls.find(([event]) => event === "closed")?.[1] as () => void;
				created[0].loadURL.mockImplementation(() => { throw new Error("Object has been destroyed"); });
				closed();
				createWindow();
				created[1].loadURL.mockClear();
				expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
				expect(loads()).toBe(0);
				expect(created[1].loadURL).not.toHaveBeenCalled();
			});
		});
	});

	it("hands an external site to the system browser", () => {
		navigateMainWindow("https://evil.example/");
		expect(mocks.openExternal).toHaveBeenCalledWith("https://evil.example/");
	});

	// A page can navigate or window.open with no click, so a document it names
	// renders in the bridgeless window; only the shell's desktop.openFile hands
	// a file to its native app (GHSA-9mv6).
	it("opens a linked document in a window without the bridge, never in its native app", async () => {
		expect(navigateMainWindow(`${ORIGIN}/files/report.pdf`)).toHaveBeenCalled();
		expect(created).toHaveLength(2);
		expect(created[1].options.webPreferences).toEqual(BRIDGELESS);
		await new Promise((r) => setTimeout(r, 20));
		expect(mocks.openLinkedFile).not.toHaveBeenCalled();
	});
});
