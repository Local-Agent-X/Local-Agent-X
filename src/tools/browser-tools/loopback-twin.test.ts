// A page refused at 127.0.0.1 whose server listens on ::1 says so in the
// browser's error (net/loopback-twin.ts): a skeptic's preview bound IPv6 only,
// its two navigations were refused, and its report blamed the sandbox
// (habit-tracker, 2026-12-15). The browser is scripted; the listener is real.
import { createServer, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({ manager: {} as Record<string, unknown> }));
vi.mock("../../browser/index.js", () => ({
	getBrowserManager: () => seam.manager,
	closeBrowser: vi.fn(async () => {}),
	withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
	resetWedgedBrowser: vi.fn(async () => "recovered-in-place"),
	BrowserWedgeError: class BrowserWedgeError extends Error {},
}));

import { createBrowserTools } from "./index.js";

describe("browser: a refused loopback page", () => {
	let server: Server | undefined;
	let port = 0;
	beforeAll(() => new Promise<void>((resolve) => {
		const s = createServer();
		s.once("error", () => resolve()); // no IPv6 loopback on this host: nothing to show
		s.listen(0, "::1", () => { server = s; port = (s.address() as { port: number }).port; resolve(); });
	}));
	afterAll(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

	it("names the IPv6 address that answers on the same port", async () => {
		if (!server) return;
		const url = `http://127.0.0.1:${port}/`;
		seam.manager.getCurrentUrl = () => "about:blank";
		seam.manager.navigate = vi.fn(async () => { throw new Error(`browser navigate failed (viewId=v1): ERR_CONNECTION_REFUSED (${url})`); });
		const [browser] = createBrowserTools(() => "twin-session");
		const result = await browser.execute({ action: "navigate", url, _sessionId: "twin-session" });
		expect(result.content).toContain("ERR_CONNECTION_REFUSED");
		expect(result.content).toContain(`[::1]:${port} answers`);
		expect(result.content).toContain(`http://localhost:${port}/`);
	});
});
