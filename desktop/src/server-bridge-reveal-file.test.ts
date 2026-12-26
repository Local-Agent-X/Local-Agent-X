/**
 * The server's "lax:reveal-file" shows a file in its folder and is answered.
 *
 * "Open file location" on a chat picture or an Artifacts row goes page to
 * server to here: the server resolves which file (src/routes/artifact-location.ts)
 * and main shows it, including a file in the uploads folder under the data
 * directory, where a link from the page is never taken. A file that has gone
 * is answered not-ok, so the page can say so.
 */
import { EventEmitter } from "events";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ChildProcess } from "child_process";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const showItemInFolder = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ BrowserWindow: class {}, shell: { showItemInFolder } }));
vi.mock("./server-bridge-browser", () => ({
	handleBrowserBridgeMessage: vi.fn(),
	isBrowserBridgeMessage: () => false,
	wireBrowserEgressEvaluator: () => {},
}));
vi.mock("./screen-capture-native", () => ({ captureScreenInMain: vi.fn() }));
vi.mock("./android-view", () => ({ handleAndroidFrameMessage: vi.fn() }));

import { attachServerBridge } from "./server-bridge";

// A data directory as the app has it: hidden, outside every folder a link opens.
const dataDir = mkdtempSync(join(tmpdir(), ".lax-reveal-"));
const upload = join(dataDir, "abc123.png");
writeFileSync(upload, "x");
afterAll(() => { rmSync(dataDir, { recursive: true, force: true }); });

function bridge(): { ask: (message: unknown) => Promise<unknown[]> } {
	const sent: unknown[] = [];
	const proc = Object.assign(new EventEmitter(), { send: (m: unknown) => { sent.push(m); return true; } }) as unknown as ChildProcess;
	attachServerBridge(proc, { onRestartServer: () => {}, onRelaunchApp: () => {} });
	return {
		ask: async (message) => {
			proc.emit("message", message);
			await new Promise((r) => setImmediate(r));
			return sent;
		},
	};
}

beforeEach(() => { showItemInFolder.mockClear(); });

describe("lax:reveal-file", () => {
	it("shows the file the server named and answers ok", async () => {
		expect(await bridge().ask({ type: "lax:reveal-file", id: 7, path: upload })).toEqual([{ type: "lax:reveal-file-result", id: 7, ok: true }]);
		expect(showItemInFolder).toHaveBeenCalledWith(upload);
	});

	it("answers not-ok for a file that is gone, and for anything that is not a full path", async () => {
		for (const path of [join(dataDir, "gone.png"), "abc123.png", "", 42, undefined]) {
			expect(await bridge().ask({ type: "lax:reveal-file", id: 8, path })).toEqual([{ type: "lax:reveal-file-result", id: 8, ok: false }]);
		}
		expect(showItemInFolder).not.toHaveBeenCalled();
	});
});
