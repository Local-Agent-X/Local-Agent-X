// F11 takes the main window into full screen and back out, on every platform.
// A window in full screen has no native title bar and no window buttons, so a
// build without this key had no way out of full screen on Windows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Item = { label?: string; role?: string; accelerator?: string; visible?: boolean; click?: () => void; submenu?: Item[] };

const mocks = vi.hoisted(() => ({ templates: [] as unknown[] }));

vi.mock("electron", () => ({
	app: { name: "Local Agent X", showAboutPanel: () => undefined },
	BrowserWindow: class {},
	Menu: {
		buildFromTemplate: (template: unknown) => { mocks.templates.push(template); return {}; },
		setApplicationMenu: () => undefined,
	},
	clipboard: { writeText: () => undefined },
	shell: { openExternal: async () => undefined },
}));
vi.mock("./server-process", () => ({ restartServer: async () => ({ ready: false, cfg: { port: 1, authToken: "t" } }) }));
vi.mock("./config", () => ({ getLAXConfig: () => ({ port: 4321, authToken: "tok" }) }));
vi.mock("./drive-orb", () => ({ DRIVE_HOTKEY: "Control+Alt+H", toggleDriveMode: () => undefined }));

import { setupApplicationMenu, toggleFullScreen } from "./app-menu";

/** A window that remembers whether it is in full screen. */
function fakeWindow() {
	let full = false;
	const setFullScreen = vi.fn((next: boolean) => { full = next; });
	return { win: { isFullScreen: () => full, setFullScreen } as never, setFullScreen, isFull: () => full };
}

const realPlatform = process.platform;
function onPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
}
/** Every item of the menu the app installed, submenus flattened. */
function menuItems(): Item[] {
	const template = mocks.templates.at(-1) as Item[];
	return template.flatMap((menu) => menu.submenu ?? []);
}

beforeEach(() => { mocks.templates.length = 0; });
afterEach(() => { onPlatform(realPlatform); });

describe("toggleFullScreen", () => {
	it("enters full screen, then leaves it", () => {
		const { win, setFullScreen, isFull } = fakeWindow();
		toggleFullScreen(win);
		expect(isFull()).toBe(true);
		toggleFullScreen(win);
		expect(isFull()).toBe(false);
		expect(setFullScreen.mock.calls).toEqual([[true], [false]]);
	});

	it("does nothing when there is no window", () => {
		expect(() => toggleFullScreen(null)).not.toThrow();
	});
});

describe("F11 in the application menu", () => {
	for (const platform of ["win32", "linux", "darwin"] as const) {
		it(`toggles the main window's full screen on ${platform}`, () => {
			onPlatform(platform);
			const { win, isFull } = fakeWindow();
			setupApplicationMenu(() => win);
			const f11 = menuItems().filter((item) => item.accelerator === "F11");
			expect(f11).toHaveLength(1);
			f11[0].click?.();
			expect(isFull()).toBe(true);
			f11[0].click?.();
			expect(isFull()).toBe(false);
		});
	}

	it("on macOS also offers the system's own full-screen item", () => {
		onPlatform("darwin");
		setupApplicationMenu(() => null);
		expect(menuItems().some((item) => item.role === "togglefullscreen")).toBe(true);
	});

	it("leaves the keys that were already bound on Windows as they were", () => {
		onPlatform("win32");
		setupApplicationMenu(() => null);
		const keys = menuItems().map((item) => item.accelerator).filter(Boolean);
		expect(keys).toEqual(["CmdOrCtrl+R", "CmdOrCtrl+Shift+R", "CmdOrCtrl+Shift+A", "CmdOrCtrl+Shift+I", "CmdOrCtrl+Shift+B", "CmdOrCtrl+Shift+L", "F11"]);
	});
});
