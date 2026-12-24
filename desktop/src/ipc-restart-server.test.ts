// The renderer's Restart Server reloads the window with the operator token in
// the address, and the console lines it writes land in desktop-stdio.log or the
// session journal: the token reaches the window and never the output.
import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "operator-secret-token";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	loadURL: vi.fn(),
	restartServer: vi.fn(),
}));

vi.mock("electron", () => ({
	ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { mocks.handlers.set(channel, fn); } },
}));
vi.mock("./config", () => ({ LAX_DIR: "" }));
vi.mock("./window", () => ({ getMainWindow: () => ({ loadURL: mocks.loadURL }) }));
vi.mock("./server-process", () => ({ restartServer: mocks.restartServer }));
vi.mock("./mac-permissions", () => ({}));
vi.mock("./open-workspace-file", () => ({}));
vi.mock("./settings", () => ({}));
vi.mock("./theme", () => ({}));
vi.mock("./hotkey-notifications", () => ({}));
vi.mock("./app-menu", () => ({}));
vi.mock("./autostart", () => ({}));
vi.mock("./native-speech", () => ({}));
vi.mock("./approval-presence-ipc", () => ({ setupApprovalPresenceIPC: () => undefined }));
vi.mock("./notification-sound-ipc", () => ({ setupNotificationSoundIPC: () => undefined }));
vi.mock("./browser-ipc", () => ({ setupBrowserIPC: () => undefined }));
vi.mock("./terminal-pty", () => ({ setupTerminalIPC: () => undefined }));
vi.mock("./native-updater", () => ({ setupNativeUpdaterIPC: () => undefined }));

import { setupIPC } from "./ipc";

let output: string[];

beforeEach(() => {
	output = [];
	for (const level of ["log", "info", "warn", "error", "debug"] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { output.push(format(...args)); });
	}
	mocks.handlers.clear();
	mocks.loadURL.mockClear();
	setupIPC();
});
afterEach(() => { vi.restoreAllMocks(); });

const restart = () => mocks.handlers.get("restart-server")!({});

describe("restart-server", () => {
	it("reloads the window with the token and logs the reload without it", async () => {
		mocks.restartServer.mockResolvedValue({ ready: true, cfg: { port: 4321, authToken: TOKEN } });
		expect(await restart()).toBe(true);
		expect(mocks.loadURL.mock.calls).toEqual([[`http://127.0.0.1:4321/?token=${TOKEN}`]]);
		expect(output.join("\n")).toContain("4321");
		expect(output.join("\n")).not.toContain(TOKEN);
	});

	it("leaves the window alone when the server does not come back", async () => {
		mocks.restartServer.mockResolvedValue({ ready: false, cfg: { port: 4321, authToken: TOKEN } });
		expect(await restart()).toBe(false);
		expect(mocks.loadURL).not.toHaveBeenCalled();
		expect(output.join("\n")).not.toContain(TOKEN);
	});
});
