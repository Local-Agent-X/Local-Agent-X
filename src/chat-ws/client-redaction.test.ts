import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { ServerResponse } from "node:http";
import type { ServerEvent } from "../types.js";
import { clients } from "./state.js";
import { broadcastAll, broadcastToSession } from "./broadcast.js";
import { sendFrame } from "./frames.js";
import { sendProcessRelayDelivery } from "./process-relay-delivery.js";
import { sseWrite } from "../server-utils.js";
import { redactCredentials, redactEventCredentials } from "../security/index.js";
import { handleReconnectOp } from "./reconnect-op.js";
import { appendCanonicalEvent, appendOpMessage, emitCanonicalEvent, type OpMessageRow } from "../canonical-loop/index.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { workspaceRoot } from "../config.js";

// One credential, and every chat transport that carries an event to a client.
// The SSE path masked tool results and stream deltas while the chat socket
// (and the phone relay riding it) masked nothing; this pins them together.
const KEY = "ghp_" + "a".repeat(40);
const SESSION = "s-redaction";

function socket() {
	const sent: string[] = [];
	const ws = { readyState: 1, bufferedAmount: 0, send: (p: string) => sent.push(p) } as unknown as WebSocket;
	return { ws, sent };
}
afterEach(() => clients.clear());

const carriers: ServerEvent[] = [
	{ type: "tool_end", toolName: "bash", result: `token=${KEY}`, allowed: true },
	{ type: "tool_start", toolName: "http_request", args: { headers: { Authorization: `Bearer ${KEY}` }, n: 1 } },
	{ type: "tool_progress", toolName: "bash", message: `using ${KEY}` },
	{ type: "stream", delta: `here: ${KEY}` },
	{ type: "stream", replace: true, text: `here: ${KEY}` },
	{ type: "reasoning", delta: `the key is ${KEY}` },
	{ type: "error", message: `provider refused: Authorization: Bearer ${KEY}` },
];

describe("credentials never reach a chat client", () => {
	it.each(carriers.map((e) => [e.type, e] as const))("redactEventCredentials masks %s", (_t, event) => {
		const out = JSON.stringify(redactEventCredentials(event));
		expect(out).not.toContain(KEY);
	});

	it("keeps tool args' shape while masking their strings", () => {
		const out = redactEventCredentials(carriers[1]) as Extract<ServerEvent, { type: "tool_start" }>;
		expect(out.args).toMatchObject({ headers: { Authorization: expect.any(String) }, n: 1 });
	});

	it("sseWrite masks the text an app's page is sent, and passes its other events through", () => {
		const wire = (event: Parameters<typeof sseWrite>[1]) => {
			const written: string[] = [];
			sseWrite({ write: (s: string) => written.push(s) } as unknown as ServerResponse, event);
			return written.join("");
		};
		const masked = redactCredentials(`here: ${KEY}`);
		expect(masked).not.toContain(KEY);
		for (const type of ["delta", "replace"] as const) {
			expect(wire({ type, text: `here: ${KEY}` })).toBe(`data: ${JSON.stringify({ type, text: masked })}\n\n`);
		}
		expect(wire({ type: "error", message: `here: ${KEY}` })).toBe(`data: ${JSON.stringify({ type: "error", message: masked })}\n\n`);
		for (const event of [{ type: "needs_approval" }, { type: "agent", id: "a1", name: "Mya", icon: "x" }, { type: "done" }] as const) {
			expect(wire(event)).toBe(`data: ${JSON.stringify(event)}\n\n`);
		}
	});

	it("SSE, socket broadcast, broadcastAll, sendFrame and the worker relay all mask the same result", () => {
		const event = carriers[0];
		const written: string[] = [];
		sseWrite({ write: (s: string) => written.push(s) } as unknown as ServerResponse, event);

		const a = socket();
		clients.set(a.ws, new Set([SESSION]));
		broadcastToSession(SESSION, event);
		broadcastAll({ type: "event", sessionId: SESSION, event });
		sendFrame(a.ws, { type: "event", sessionId: SESSION, event });
		sendProcessRelayDelivery({
			type: "process_relay_delivery", deliveryId: "d1", sessionId: SESSION, scope: "session", ackRequired: false,
			events: [event], eventIds: ["e1"],
		} as unknown as Parameters<typeof sendProcessRelayDelivery>[0]);

		const all = [...written, ...a.sent];
		expect(a.sent).toHaveLength(4);
		for (const payload of all) {
			expect(payload).not.toContain(KEY);
			expect(payload).toContain("token=");
		}
	});

	it("a reconnect replay's frames are masked like live ones, with their op fields kept", () => {
		// reconnect-op.ts used to write these with JSON.stringify of its own: the
		// error it rebuilt from the op's log went out as stored.
		const a = socket();
		sendFrame(a.ws, { type: "event", sessionId: SESSION, event: carriers.at(-1)!, _opId: "op_1", _seq: 7 });
		sendFrame(a.ws, { type: "event", sessionId: SESSION, event: carriers[4], _opId: "op_1", _replay: true });
		for (const payload of a.sent) expect(payload).not.toContain(KEY);
		expect(JSON.parse(a.sent[0])).toMatchObject({ _opId: "op_1", _seq: 7, event: { type: "error" } });
		expect(JSON.parse(a.sent[1])).toMatchObject({ _opId: "op_1", _replay: true, event: { replace: true } });
	});
});

describe("a tab that reconnects mid-op is sent the op's stored text masked", () => {
	// The real handler over a real op in this file's own data folder; only the
	// socket is a stand-in, so what is read here is what would go on the wire.
	const MASK = /ghp_[^"\s]*REDACTED/;
	type Frame = { type: string; sessionId: string; _opId?: string; _seq?: number; _replay?: true; event: Record<string, unknown> };

	let opNo = 0;
	function storedOp(): string {
		const id = `op_reconnect_redaction_${++opNo}`;
		writeOp({
			id, type: "chat_turn", task: "t", lane: "interactive", ownerId: "local", visibility: "private",
			status: "running", createdAt: new Date().toISOString(), attemptCount: 1, contextPack: {}, retryPolicy: {},
		} as unknown as Op);
		return id;
	}
	function storeRows(opId: string, rows: Array<[OpMessageRow["role"], unknown]>): void {
		rows.forEach(([role, content], i) =>
			appendOpMessage({ messageId: `m-${opId}-${i}`, opId, turnIdx: 0, seqInTurn: i, role, content, createdAt: new Date().toISOString() }));
	}
	async function reconnect(opId: string, sinceSeq = -1) {
		const sent: string[] = [];
		const closers: Array<() => void> = [];
		const ws = {
			send: (p: string) => sent.push(p),
			on: (name: string, fn: () => void) => { if (name === "close") closers.push(fn); },
		} as unknown as WebSocket;
		await handleReconnectOp(ws, SESSION, opId, sinceSeq);
		return { sent, frames: () => sent.map((p) => JSON.parse(p) as Frame), close: () => closers.forEach((fn) => fn()) };
	}

	it("masks a key an op's error quoted, and keeps the frame's place in the op", async () => {
		const opId = storedOp();
		const { seq } = appendCanonicalEvent(opId, "error", { code: "provider_error", message: `refused: Authorization: Bearer ${KEY} (401)` });

		const tab = await reconnect(opId);
		tab.close();

		expect(tab.sent).toHaveLength(1);
		expect(tab.sent[0]).not.toContain(KEY);
		expect(tab.frames()[0]).toMatchObject({ type: "event", sessionId: SESSION, _opId: opId, _seq: seq, event: { type: "error" } });
		expect(tab.frames()[0].event.message).toMatch(/^provider_error: refused: .*REDACTED.* \(401\)$/);
	});

	it("shows an error in the words written for a person, as the live chat did", async () => {
		const opId = storedOp();
		appendCanonicalEvent(opId, "error", { code: "transport_error", message: "Connection error.", userMessage: "Couldn't reach Ollama. Start it." });
		const tab = await reconnect(opId);
		tab.close();
		expect(tab.frames()[0].event).toEqual({ type: "error", message: "Couldn't reach Ollama. Start it.", code: "transport_error" });
	});

	it("masks a key in the reply's text, and sends nothing of the tool calls and results that held one", async () => {
		const opId = storedOp();
		storeRows(opId, [
			["user", { text: `use ${KEY}` }],
			["assistant", { text: `Trying ${KEY} now.`, toolCalls: [{ id: "c1", name: "http_request", arguments: JSON.stringify({ token: KEY }) }] }],
			["tool_result", { toolCallId: "c1", result: `bad token ${KEY}`, status: "ok" }],
			["assistant", { text: `The call to https://api.example.com/v1?access=${KEY} failed.` }],
		]);

		const tab = await reconnect(opId);
		tab.close();

		expect(tab.sent).toHaveLength(1);
		expect(tab.sent[0]).not.toContain(KEY);
		expect(tab.frames()[0]).toMatchObject({ type: "event", sessionId: SESSION, _opId: opId, _replay: true, event: { type: "stream", replace: true } });
		const [first, second, ...rest] = String(tab.frames()[0].event.text).split("\n\n");
		expect(rest).toEqual([]);
		expect(first).toMatch(/^Trying .* now\.$/);
		expect(first).toMatch(MASK);
		expect(second).toMatch(/^The call to https:\/\/api\.example\.com.* failed\.$/);
		expect(second).toContain("REDACTED");
	});

	it("masks an error that arrives on the live tail after the replay", async () => {
		const opId = storedOp();
		const tab = await reconnect(opId);
		expect(tab.sent).toEqual([]);

		const { seq } = emitCanonicalEvent(opId, "error", { code: "tool_failed", message: `git said: bad credentials for ${KEY}`, othersMessage: "It had trouble." });
		tab.close();

		expect(tab.sent).toHaveLength(1);
		expect(tab.sent[0]).not.toContain(KEY);
		expect(tab.sent[0]).toMatch(MASK);
		expect(tab.frames()[0]).toMatchObject({ _opId: opId, _seq: seq, event: { type: "error" } });
	});

	it("sends text with no credential in it exactly as stored: the error, the done's files and the reply", async () => {
		mkdirSync(workspaceRoot(), { recursive: true });
		writeFileSync(join(workspaceRoot(), "report.pdf"), "x");
		const opId = storedOp();
		const reply = "Saved `workspace/report.pdf`, 3 pages.";
		storeRows(opId, [["assistant", { text: reply }]]);
		const seen = appendCanonicalEvent(opId, "error", { code: "seen", message: "the tab already has this one" });
		const error = appendCanonicalEvent(opId, "error", { code: "timeout", message: "the provider took 60 s" });
		const done = appendCanonicalEvent(opId, "state_changed", { from: "running", to: "failed" });

		const tab = await reconnect(opId, seen.seq);
		tab.close();

		expect(tab.frames()).toMatchObject([
			{ _opId: opId, _seq: error.seq, event: { type: "error", message: "timeout: the provider took 60 s" } },
			{ _opId: opId, _seq: done.seq, event: { type: "done", files: [{ path: "/files/report.pdf", name: "report.pdf", kind: "file" }] } },
			{ _opId: opId, _replay: true, event: { type: "stream", text: reply, replace: true } },
		]);
	});
});

describe("a worker relay's batch reaches the tabs its events are for", () => {
	const batch = (sessionId: string, scope: "session" | "mixed" | "global", events: ServerEvent[]) => ({
		type: "process_relay_delivery", opId: "op_1", generationId: "g1", cursor: 1, deliveryId: "d1",
		sessionId, scope, events, eventIds: events.map((_e, i) => `d1:${i}`),
	}) as Parameters<typeof sendProcessRelayDelivery>[0];
	const text: ServerEvent = { type: "stream", delta: "working" };
	const queued = { type: "bg_op_queued", opId: "op_1" } as unknown as ServerEvent;

	it("a session batch goes to the session's tabs only; a mixed one gives the rest its global events", () => {
		const viewer = socket();
		const other = socket();
		clients.set(viewer.ws, new Set([SESSION]));
		clients.set(other.ws, new Set(["s-other"]));

		expect(sendProcessRelayDelivery(batch(SESSION, "session", [text]))).toBe(1);
		expect(other.sent).toEqual([]);

		expect(sendProcessRelayDelivery(batch(SESSION, "mixed", [text, queued]))).toBe(2);
		expect(JSON.parse(viewer.sent[1]).events).toHaveLength(2);
		expect(JSON.parse(other.sent[0])).toMatchObject({ scope: "global", ackRequired: false, events: [{ type: "bg_op_queued" }], eventIds: ["d1:1"] });
	});

	it("a headless session's own events reach no tab, even one subscribed to it", () => {
		// broadcastToSession refuses these sessions; the relay's own loop did not.
		const headless = "skill-review-abc";
		const tab = socket();
		clients.set(tab.ws, new Set([headless]));

		expect(sendProcessRelayDelivery(batch(headless, "session", [text]))).toBe(0);
		expect(sendProcessRelayDelivery(batch(headless, "mixed", [text, queued]))).toBe(1);
		expect(tab.sent).toHaveLength(1);
		expect(JSON.parse(tab.sent[0])).toMatchObject({ scope: "global", events: [{ type: "bg_op_queued" }] });
	});
});
