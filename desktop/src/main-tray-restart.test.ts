// The tray's Restart Server, run through the real main.ts ready handler: the
// window is reloaded with the operator token in its address, and no console
// line of the boot or the restart (desktop-stdio.log, a session journal)
// carries it.
import { format } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const TOKEN = "operator-secret-token";

const mocks = vi.hoisted(() => ({
	appHandlers: new Map<string, (...args: unknown[]) => unknown>(),
	tray: null as null | { onRestartServer: () => Promise<void> },
	loadURL: vi.fn(),
	startServer: vi.fn(async () => undefined),
	stopServer: vi.fn(async () => undefined),
	cfg: { port: 4321, authToken: "" },
}));

vi.mock("electron", () => ({
	app: { on: (event: string, fn: (...args: unknown[]) => unknown) => { mocks.appHandlers.set(event, fn); } },
	globalShortcut: {},
	shell: {},
}));
vi.mock("./config", () => ({
	loadLAXConfig: () => mocks.cfg,
	reloadLAXConfig: () => mocks.cfg,
	getLAXConfig: () => mocks.cfg,
	getProjectRoot: () => "C:/repo",
	ICON_PATH: "",
	PROJECT_ROOT: "C:/repo",
	PROJECT_ROOT_ERROR: null,
}));
vi.mock("./server-process", () => ({
	reclaimOrphanServer: async () => false,
	isServerRunning: async () => true,
	startServer: mocks.startServer,
	stopServer: mocks.stopServer,
	stopServerSync: () => undefined,
	waitForServer: async () => true,
	setQuitting: () => undefined,
	setRestarting: () => undefined,
}));
vi.mock("./window", () => ({
	createWindow: () => undefined,
	getMainWindow: () => ({ loadURL: mocks.loadURL }),
	showWindow: () => undefined,
	toggleWindow: () => undefined,
	openAccountWindow: () => undefined,
}));
vi.mock("./tray", () => ({
	createTray: (config: { onRestartServer: () => Promise<void> }) => { mocks.tray = config; },
	destroyTray: () => undefined,
}));
vi.mock("./settings", () => ({ getSetting: () => false }));
vi.mock("./reconcile", () => ({
	runReconcile: async () => ({ needsRelaunch: false, ranSteps: [], warnings: [] }),
	killReconcileStepsSync: () => undefined,
}));
vi.mock("./single-instance", () => ({ acquireSingleInstance: async () => true }));
vi.mock("./crash-recovery", () => ({ exitIfNothingToRecover: () => false, registerCrashRecovery: () => undefined }));
vi.mock("./crash-report", () => ({ noteRunStart: () => null, startCrashDumps: () => undefined, watchChildProcesses: () => undefined }));
vi.mock("./linux-sandbox-check", () => ({ refuseUnsandboxedLinuxStart: () => false }));
vi.mock("./cdp-endpoint", () => ({ resolveLoopbackCdpPort: async () => null }));
vi.mock("./splash-recovery", () => ({
	setSplashStatus: () => undefined,
	setSplashHint: () => undefined,
	showSplashRecovery: () => undefined,
	setupSplashRecoveryIntercept: () => undefined,
}));
vi.mock("./hotkey-notifications", () => ({ registerGlobalHotkeys: () => undefined, showNotification: () => undefined }));
vi.mock("./project-root-resolver", () => ({}));
vi.mock("./theme", () => ({ applyNativeTheme: () => undefined }));
vi.mock("./chromium-flags", () => ({ applyChromiumLaunchFlags: () => undefined }));
vi.mock("./app-menu", () => ({ setupApplicationMenu: () => undefined }));
vi.mock("./ipc", () => ({ setupIPC: () => undefined }));
vi.mock("./boot-progress-watch", () => ({ watchBootProgress: () => undefined }));
vi.mock("./terminal-pty", () => ({}));
vi.mock("./autostart", () => ({}));
vi.mock("./reconcile-surface", () => ({}));
vi.mock("./uninstall-heal", () => ({ healUninstallRegistration: () => undefined }));
vi.mock("./native-speech", () => ({}));
vi.mock("./session-permissions", () => ({ setupSessionPermissions: () => undefined }));
vi.mock("./native-updater", () => ({ initializeNativeUpdater: () => undefined }));

import "./main";

let output: string[];

beforeEach(() => {
	mocks.cfg.authToken = TOKEN;
	output = [];
	for (const level of ["log", "info", "warn", "error", "debug"] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { output.push(format(...args)); });
	}
});
afterEach(() => { vi.restoreAllMocks(); });

it("the tray's restart reloads the window with the token and never logs it", async () => {
	await mocks.appHandlers.get("ready")!();
	expect(mocks.tray).not.toBeNull();
	await mocks.tray!.onRestartServer();

	expect(mocks.stopServer).toHaveBeenCalledTimes(1);
	expect(mocks.startServer).toHaveBeenCalledTimes(1);
	expect(mocks.loadURL.mock.calls).toEqual([[`http://127.0.0.1:4321/?token=${TOKEN}`]]);
	expect(output.join("\n")).toContain("Reloading window");
	expect(output.join("\n")).not.toContain(TOKEN);
});
