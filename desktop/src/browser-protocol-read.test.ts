/**
 * The protocol read over a fake DevTools session: only the contract's reads are
 * passed on and a script never without its isolated world; a frame of another
 * site is attached to once and asked in its own session, and again once that
 * session is gone.
 */
import { describe, expect, it } from "vitest";
import { readByProtocol, type ProtocolDebugger } from "./browser-protocol-read";
import type { BrowserReadMethod } from "./contract/browser-bridge";

class FakeDebugger implements ProtocolDebugger {
	attached = false;
	calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
	private listeners: Array<{ event: string; listener: (...args: never[]) => void }> = [];
	private sessions = 0;
	refuses = false;
	private listed = false;

	isAttached(): boolean { return this.attached; }
	attach(): void { this.attached = true; }
	async sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
		this.calls.push({ method, params, sessionId });
		if (method === "Target.getTargets") this.listed = true;
		if (method !== "Target.attachToTarget") return { from: sessionId ?? "page" };
		// As Electron 43 answers for a frame nobody has listed.
		if (this.refuses || !this.listed) throw new Error("No target with given id found");
		return { sessionId: `s${++this.sessions}` };
	}
	on(event: string, listener: (...args: never[]) => void): void { this.listeners.push({ event, listener }); }
	emit(event: string, ...args: unknown[]): void { for (const l of this.listeners) if (l.event === event) (l.listener as (...a: unknown[]) => void)(...args); }
	attaches() { return this.calls.filter((c) => c.method === "Target.attachToTarget"); }
}

const TREE = { method: "Page.getFrameTree" as const, params: {} };

describe("readByProtocol", () => {
	it("asks the page itself, attaching when nothing has", async () => {
		const dbg = new FakeDebugger();
		expect(await readByProtocol(dbg, TREE)).toEqual({ from: "page" });
		expect(dbg.attached).toBe(true);
		expect(dbg.attaches()).toEqual([]);
	});

	it("asks a frame of another site in its own session, attached to once", async () => {
		const dbg = new FakeDebugger();
		const [a, b] = await Promise.all([readByProtocol(dbg, { ...TREE, frameId: "F" }), readByProtocol(dbg, { ...TREE, frameId: "F" })]);
		expect([a, b]).toEqual([{ from: "s1" }, { from: "s1" }]);
		expect(dbg.attaches().map((c) => c.params)).toEqual([{ targetId: "F", flatten: true }]);
	});

	it("attaches again once the frame's session, or the view's, is gone", async () => {
		const dbg = new FakeDebugger();
		await readByProtocol(dbg, { ...TREE, frameId: "F" });
		dbg.emit("message", {}, "Target.detachedFromTarget", { sessionId: "s1" });
		await Promise.resolve();
		expect(await readByProtocol(dbg, { ...TREE, frameId: "F" })).toEqual({ from: "s2" });
		dbg.emit("detach");
		expect(await readByProtocol(dbg, { ...TREE, frameId: "F" })).toEqual({ from: "s3" });
	});

	it("does not remember a frame that could not be attached to", async () => {
		const dbg = new FakeDebugger();
		dbg.refuses = true;
		await expect(readByProtocol(dbg, { ...TREE, frameId: "F" })).rejects.toThrow("No target");
		dbg.refuses = false;
		expect(await readByProtocol(dbg, { ...TREE, frameId: "F" })).toEqual({ from: "s1" });
	});

	it("passes on nothing that is not a read, and no script without its world", async () => {
		const dbg = new FakeDebugger();
		await expect(readByProtocol(dbg, { method: "Page.navigate" as BrowserReadMethod, params: { url: "https://x.test" } })).rejects.toThrow("not one of");
		await expect(readByProtocol(dbg, { method: "Runtime.evaluate", params: { expression: "1" } })).rejects.toThrow("isolated world");
		expect(dbg.calls).toEqual([]);
	});
});
