// node-pty is the desktop app's one native module. A pty.node built against a
// newer glibc than the machine's threw at import, from ipc.ts (main.ts →
// ipc.ts → terminal-pty.ts), and the app died before its first window on
// Ubuntu 24.04 (run 46554703410). It now loads when a terminal first starts:
// the app and every other channel come up without it, and a terminal start
// gets an error that says why.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock("node-pty", () => {
	throw new Error("Failed to load native module: pty.node, checked: build/Release, build/Debug, prebuilds/linux-x64\nRequire stack:\n- dist/terminal-pty.js");
});
vi.mock("electron", () => ({
	BrowserWindow: { fromWebContents: () => null },
	dialog: { showMessageBox: vi.fn() },
	ipcMain: {
		handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
			mocks.handlers.set(channel, handler);
		},
	},
	shell: { openPath: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));
vi.mock("./config", () => ({
	getProjectRoot: () => "",
	getLAXConfig: () => ({ port: 4321, authToken: "tok" }),
	reloadLAXConfig: () => undefined,
	LAX_DIR: "",
	ICON_PATH: "",
}));
vi.mock("./window", () => ({}));
vi.mock("./browser-ipc", () => ({ setupBrowserIPC: () => undefined }));
vi.mock("./native-updater", () => ({ setupNativeUpdaterIPC: () => undefined }));
vi.mock("./approval-presence-ipc", () => ({ setupApprovalPresenceIPC: () => undefined }));
vi.mock("./settings", () => ({}));
vi.mock("./theme", () => ({}));
vi.mock("./server-process", () => ({}));
vi.mock("./hotkey-notifications", () => ({}));
vi.mock("./autostart", () => ({}));
vi.mock("./native-speech", () => ({}));
vi.mock("./window-injections", () => ({}));
vi.mock("./app-window-guards", () => ({}));

// The real ipc.ts and terminal-pty.ts, with a node-pty that cannot load.
import { setupIPC } from "./ipc";
import { compiledPtyLoadError } from "./terminal-pty";

const LOAD_ERROR = /^The terminal's native module \(node-pty\) could not be loaded on this system: \S/;

function startTerminal(): Promise<unknown> {
	const handler = mocks.handlers.get("terminal-create");
	if (!handler) throw new Error("terminal-create is not registered");
	return Promise.resolve().then(() => handler({ sender: { id: 1 } }, 80, 24, "chat-a", null));
}

afterEach(() => vi.restoreAllMocks());

describe("node-pty loads only when a terminal starts", () => {
	it("leaves the IPC module importable and every channel registered when node-pty cannot load", () => {
		setupIPC();
		for (const channel of ["terminal-create", "terminal-write", "terminal-resize", "terminal-dispose", "get-server-status", "get-settings"]) {
			expect(mocks.handlers.has(channel), channel).toBe(true);
		}
	});

	it("rejects every terminal start with the reason, and logs the cause once", async () => {
		setupIPC();
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await expect(startTerminal()).rejects.toThrow(LOAD_ERROR);
		await expect(startTerminal()).rejects.toThrow(LOAD_ERROR);
		expect(logged).toHaveBeenCalledOnce();
		expect(String(logged.mock.calls[0][0])).toContain("[terminal] node-pty could not be loaded");
		// One line of reason for the panel: the native error's require stack stays in the log.
		const error = (await startTerminal().catch((caught: unknown) => caught)) as Error;
		expect(error.message).not.toContain("\n");
		// The other terminal channels answer with no shell to act on.
		await expect(Promise.resolve(mocks.handlers.get("terminal-write")!({ sender: { id: 1 } }, "ls", "chat-a"))).resolves.toBeUndefined();
	});

	// node-pty's own error names only the last folder it tried (a prebuild
	// folder Linux does not have); the reason is in the pty.node it compiled.
	it("gives the compiled pty.node's own load error, when there is one", () => {
		const root = mkdtempSync(join(tmpdir(), "pty-compiled-"));
		try {
			expect(compiledPtyLoadError(() => root)).toBeUndefined();
			expect(compiledPtyLoadError(() => { throw new Error("Cannot find module 'node-pty/package.json'"); })).toBeUndefined();
			mkdirSync(join(root, "build", "Release"), { recursive: true });
			writeFileSync(join(root, "build", "Release", "pty.node"), "not a shared object");
			const reason = compiledPtyLoadError(() => root);
			expect(reason).toMatch(/\S/);
			expect(reason).not.toMatch(/require is not defined|Cannot find module/);
			expect(reason).not.toContain("\n");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("is imported by nothing at module load: only terminal-pty.ts names it, as a type and a dynamic import", () => {
		const offenders: string[] = [];
		const files = readdirSync(__dirname, { recursive: true, encoding: "utf8" });
		for (const file of files.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
			const source = readFileSync(join(__dirname, file), "utf8");
			for (const line of source.split(/\r?\n/)) {
				if (!/["']node-pty["']/.test(line)) continue;
				const lazy = file === "terminal-pty.ts" && (/^import type \* as NodePty from "node-pty";$/.test(line) || /\bimport\("node-pty"\)/.test(line));
				if (!lazy) offenders.push(`${file}: ${line.trim()}`);
			}
		}
		expect(offenders).toEqual([]);
	});
});
