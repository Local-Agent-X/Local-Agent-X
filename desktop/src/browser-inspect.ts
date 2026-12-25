/**
 * The bridge's "lax:browser-inspect" body: run one expression in a view with
 * side effects refused by Chromium (Runtime.evaluate, throwOnSideEffect), so a
 * script the model wrote can read the page and not change it. The refusal is
 * fixed here: no field of the request can turn it off. It runs in an isolated
 * world of its own, so page JS can neither tamper with it nor lend it a
 * function. The server wraps the script and reads the reply
 * (src/browser/inspect-script.ts).
 */

import type { InspectionReply } from "./contract/browser-bridge.js";

const INSPECT_WORLD = "lax-inspect";

/** The slice of webContents.debugger this module drives; tests supply a fake. */
export interface InspectDebugger {
	isAttached(): boolean;
	attach(protocolVersion: string): void;
	sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export async function inspectInView(dbg: InspectDebugger, expression: string, timeoutMs: number): Promise<InspectionReply> {
	// The debugger stays attached afterwards: the Chrome-identity override rides
	// the same session (embedded-chrome-identity.ts).
	if (!dbg.isAttached()) dbg.attach("1.3");
	const { frameTree } = (await dbg.sendCommand("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
	// The same world for every call on a document; a navigation makes a new one.
	const { executionContextId } = (await dbg.sendCommand("Page.createIsolatedWorld", {
		frameId: frameTree.frame.id, worldName: INSPECT_WORLD,
	})) as { executionContextId: number };
	return (await dbg.sendCommand("Runtime.evaluate", {
		expression, contextId: executionContextId, throwOnSideEffect: true, returnByValue: true, timeout: timeoutMs,
	})) as InspectionReply;
}
