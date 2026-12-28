/**
 * The bridge's "lax:browser-protocol" body: one DevTools protocol call that
 * reads a view's page. A frame of another site runs in a process of its own,
 * where a script in the page can't look and the page's protocol session doesn't
 * answer for it; its frame id is its target id, so it is attached to by that
 * and asked itself. The server decides what to ask and makes sense of the
 * answers (src/browser/page-documents.ts).
 */

import { BROWSER_READ_METHODS, type BrowserProtocolRequest } from "./contract/browser-bridge.js";

type MessageListener = (event: unknown, method: string, params: { sessionId?: string }) => void;

/** The slice of webContents.debugger this module drives; tests supply a fake. */
export interface ProtocolDebugger {
	isAttached(): boolean;
	attach(protocolVersion: string): void;
	sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
	on(event: "message", listener: MessageListener): unknown;
	on(event: "detach", listener: () => void): unknown;
}

/** Frame id → the session it is asked in, per view. */
const framesOf = new WeakMap<ProtocolDebugger, Map<string, Promise<string>>>();

function sessionsOf(dbg: ProtocolDebugger): Map<string, Promise<string>> {
	const known = framesOf.get(dbg);
	if (known) return known;
	const sessions = new Map<string, Promise<string>>();
	framesOf.set(dbg, sessions);
	dbg.on("detach", () => sessions.clear());
	dbg.on("message", (_event, method, params) => {
		if (method !== "Target.detachedFromTarget") return;
		for (const [frameId, session] of sessions) {
			void session.then((id) => { if (id === params.sessionId && sessions.get(frameId) === session) sessions.delete(frameId); }, () => { /* never attached */ });
		}
	});
	return sessions;
}

function sessionOf(dbg: ProtocolDebugger, frameId: string): Promise<string> {
	const sessions = sessionsOf(dbg);
	const open = sessions.get(frameId);
	if (open) return open;
	// Chromium makes a frame a target when targets are listed, and finds none by
	// id before that.
	const session = dbg.sendCommand("Target.getTargets")
		.then(() => dbg.sendCommand("Target.attachToTarget", { targetId: frameId, flatten: true }))
		.then((reply) => (reply as { sessionId: string }).sessionId);
	sessions.set(frameId, session);
	session.catch(() => sessions.delete(frameId));
	return session;
}

export async function readByProtocol(dbg: ProtocolDebugger, req: Pick<BrowserProtocolRequest, "method" | "params" | "frameId">): Promise<unknown> {
	if (!BROWSER_READ_METHODS.includes(req.method)) throw new Error(`"${req.method}" is not one of the protocol's reads`);
	if (req.method === "Runtime.evaluate" && typeof req.params.contextId !== "number") throw new Error("a script runs in an isolated world, and this names none");
	// The debugger stays attached afterwards: the Chrome-identity override rides
	// the same session (embedded-chrome-identity.ts).
	if (!dbg.isAttached()) dbg.attach("1.3");
	return req.frameId
		? dbg.sendCommand(req.method, req.params, await sessionOf(dbg, req.frameId))
		: dbg.sendCommand(req.method, req.params);
}
