// @vitest-environment happy-dom
//
// How a turn ended rides the stream store onto the saved row (`_turnEnd`), so
// the reply's step list can draw the step it was on as stopped and say how to
// pick up (chat-progress.js). An error marks it 'error', a stop (the server
// sends one in place of an error, never after it) 'stopped', and a turn that
// finished carries nothing. Drives the real
// stream-store scripts, as chat-delete-notice.test.ts does.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");
type Store = Record<string, (...a: unknown[]) => unknown>;
let store: Store;

beforeEach(() => {
	for (const f of ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"]) {
		new Function(src(f))();
	}
	store = (globalThis as unknown as { window: { ChatStreamStore: Store } }).window.ChatStreamStore;
});

function turn(sid: string, events: Record<string, unknown>[]): { _turnEnd?: string } {
	store.startTurn(sid, 0);
	store.applyEvent(sid, { type: "stream", delta: "Checking the streak next." });
	for (const ev of events) store.applyEvent(sid, ev);
	store.applyEvent(sid, { type: "done" });
	return store.promoteLiveToMessages(sid, { messages: [] }) as { _turnEnd?: string };
}

describe("how a turn ended, on its saved row", () => {
	it("is 'error' after an error", () => {
		expect(turn("s-err", [{ type: "error", message: "Anthropic 400" }])._turnEnd).toBe("error");
	});

	it("is 'stopped' after a stop, from the server or from the stop button", () => {
		expect(turn("s-stop", [{ type: "stopped", reason: "Stopped by you." }])._turnEnd).toBe("stopped");
		store.startTurn("s-local", 0);
		store.applyEvent("s-local", { type: "stream", delta: "Working." });
		store.endTurn("s-local", "Stopped by user");
		expect((store.promoteLiveToMessages("s-local", { messages: [] }) as { _turnEnd?: string })._turnEnd).toBe("stopped");
	});

	it("is absent for a turn that finished, and the next turn starts clean", () => {
		turn("s-next", [{ type: "error", message: "Anthropic 400" }]);
		expect(turn("s-next", [])).not.toHaveProperty("_turnEnd");
		expect(turn("s-done", [])).not.toHaveProperty("_turnEnd");
	});
});
