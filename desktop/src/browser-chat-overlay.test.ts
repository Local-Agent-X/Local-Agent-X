// The floating chat over the full-page Browser carries the preload bridge
// (window.desktop: terminal PTY, open-file, settings IPC), so like the main
// window it may only ever show the app shell. A same-origin /apps/<name>/ link
// is not enough of a check: the server redirects it to the agent origin, which
// would put a built app under that bridge.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	type Handler = (...args: unknown[]) => unknown;
	class FakeView {
		static created: FakeView[] = [];
		readonly handlers = new Map<string, Handler>();
		readonly setBounds = vi.fn();
		readonly setBackgroundColor = vi.fn();
		readonly setBorderRadius = vi.fn();
		readonly webContents = {
			on: (event: string, handler: Handler) => { this.handlers.set(event, handler); },
			setWindowOpenHandler: vi.fn(),
			isDestroyed: () => false,
			close: vi.fn(),
			send: vi.fn(),
			loadURL: vi.fn(async (_url: string) => undefined),
		};
		constructor(readonly options: { webPreferences: Record<string, unknown> }) { FakeView.created.push(this); }
	}
	class FakeWindow {
		static created: FakeWindow[] = [];
		readonly loadURL = vi.fn(async (_url: string) => undefined);
		readonly setParentWindow = vi.fn();
		readonly webContents = { on: vi.fn(), setWindowOpenHandler: vi.fn() };
		constructor(readonly options: { webPreferences: Record<string, unknown> }) { FakeWindow.created.push(this); }
	}
	return {
		FakeView,
		FakeWindow,
		addChildView: vi.fn(),
		openExternal: vi.fn(async (_url: string) => undefined),
	};
});

vi.mock("electron", () => ({
	BrowserWindow: mocks.FakeWindow,
	WebContentsView: mocks.FakeView,
	session: {},
	shell: { openExternal: mocks.openExternal },
}));
vi.mock("./config", () => ({ ICON_PATH: "", getLAXConfig: () => ({ port: 4321, authToken: "tok" }) }));
vi.mock("./settings", () => ({ getSetting: () => "light" }));
vi.mock("./theme", () => ({ bgForTheme: () => "#ffffff", overlayForTheme: () => ({}) }));
vi.mock("./window", () => ({
	getMainWindow: () => ({
		isDestroyed: () => false,
		contentView: { addChildView: mocks.addChildView, removeChildView: vi.fn() },
	}),
}));

const ORIGIN = "http://127.0.0.1:4321";
const AGENT_ORIGIN = "http://127.0.0.1:50123";
const OVERLAY_URL = `${ORIGIN}/?token=tok&browserChatOverlay=1#chat`;

let view: InstanceType<typeof mocks.FakeView>;

/** Fire a navigation event at the overlay; true when it was cancelled. */
function cancelled(event: "will-navigate" | "will-redirect", url: string, isMainFrame = true): boolean {
	const preventDefault = vi.fn();
	view.handlers.get(event)?.({ url, isMainFrame, preventDefault }, url, false, isMainFrame);
	return preventDefault.mock.calls.length > 0;
}

beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.clearAllMocks();
	vi.resetModules();
	mocks.FakeView.created.length = 0;
	mocks.FakeWindow.created.length = 0;
	const { applyChatOverlay } = await import("./browser-chat-overlay");
	applyChatOverlay(
		{ x: 0, y: 0, width: 400, height: 300 },
		{ sessionId: "chat-1", collapsed: false, latestOpen: true },
		OVERLAY_URL,
		"view-1",
	);
	view = mocks.FakeView.created[0];
});
afterEach(() => { vi.restoreAllMocks(); });

describe("the chat overlay view", () => {
	it("carries the preload and loads the shell it was given", () => {
		expect(mocks.FakeView.created).toHaveLength(1);
		expect(view.options.webPreferences.preload).toMatch(/preload\.js$/);
		expect(view.webContents.loadURL).toHaveBeenCalledWith(OVERLAY_URL);
		expect(mocks.addChildView).toHaveBeenCalledWith(view);
	});

	it.each([OVERLAY_URL, `${ORIGIN}/?token=tok&browserChatOverlay=1#settings`])("stays on the shell: %s", (url) => {
		expect(cancelled("will-navigate", url)).toBe(false);
		expect(cancelled("will-redirect", url)).toBe(false);
	});

	it.each([
		`${ORIGIN}/apps/x/`,
		`${ORIGIN}/files/report.html?token=tok`,
		`${ORIGIN}/account.html`,
		`${AGENT_ORIGIN}/apps/x/`,
		`${ORIGIN}@evil.example/`,
		"https://evil.example/",
		"file:///C:/Users/me/dropped.html",
	])("never shows %s, by navigation or by redirect", (url) => {
		expect(cancelled("will-navigate", url)).toBe(true);
		expect(cancelled("will-redirect", url)).toBe(true);
	});

	it("leaves a redirect of a frame inside the shell alone", () => {
		expect(cancelled("will-redirect", `${AGENT_ORIGIN}/apps/x/`, false)).toBe(false);
	});

	it("opens a clicked app link where the main window opens it: the system browser, without the token", () => {
		cancelled("will-navigate", `${ORIGIN}/apps/x/?token=tok`);
		expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/apps/x/`);
	});

	it("opens a /files/ page it was sent to in a window without the bridge", () => {
		cancelled("will-navigate", `${ORIGIN}/files/report.html`);
		expect(mocks.FakeWindow.created).toHaveLength(1);
		expect(mocks.FakeWindow.created[0].options.webPreferences).not.toHaveProperty("preload");
	});

	it("opens nothing for a redirect it cancels", () => {
		cancelled("will-redirect", "https://evil.example/");
		expect(mocks.openExternal).not.toHaveBeenCalled();
		expect(mocks.FakeWindow.created).toHaveLength(0);
	});
});
