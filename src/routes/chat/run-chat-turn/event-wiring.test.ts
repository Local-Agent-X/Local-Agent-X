/**
 * Delivery hygiene at the wrappedOnEvent seam (chunk of the model-output
 * sanitizer rollout — providers/output-sanitize.ts).
 *
 * Policy under test (E2): live assistant STREAM DELTAS get only the cheap
 * stateless special-token strip; the FULL delivery pass runs at the two
 * final-text boundaries — adapter `replace` events, and the `done` intercept,
 * which repairs the client's accumulated text with ONE synthetic replace
 * emitted before done, ONLY when the pass changed something. The client
 * (public/js/chat-stream-reducer.js) renders accumulated deltas and gets no
 * other final-text event, so the intercept's mirror must reproduce the
 * reducer's own content edits byte-exactly: the "\n\n" paragraph break it
 * inserts after tool events and the "\n\nError: …" it appends on error
 * events. Everything that is not assistant answer text — reasoning lane,
 * tool lifecycle, approvals, stopped, heartbeats — must pass through by
 * REFERENCE (blast-radius: wrappedOnEvent forwards every event type).
 *
 * Sibling test so the vi.mock specifiers match event-wiring.ts's own
 * import paths.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChannelKind } from "../../../agent-request/types.js";
import type { ServerEvent } from "../../../types.js";

const { checkOutputMock } = vi.hoisted(() => ({
	checkOutputMock: vi.fn((_text: string): unknown => null),
}));

// ThreatEngine's real constructor opens the shared audit trail on dataDir;
// the canary behavior itself is pinned here through checkOutputMock.
vi.mock("../../../threat/threat-engine.js", () => ({
	ThreatEngine: class {
		checkOutput(text: string) { return checkOutputMock(text); }
		markUserConsentFlow() {}
	},
}));
vi.mock("../../../threat/consent-store.js", () => ({
	grantConsent: vi.fn(),
	getActiveConsent: vi.fn(() => null),
}));
vi.mock("../system-prompt-augmentations.js", () => ({
	augmentSystemPrompt: vi.fn(async () => {}),
}));

import { installEventWiring, userMessageEvent } from "./event-wiring.js";
import { acceptanceOnce } from "./acceptance.js";
import { acquireTurn, releaseTurn } from "../../../session/turn-lock.js";
import { OWNER_TURN, turnBridgeOf, turnStarterOf, type TurnStarter } from "../../../session/turn-starter.js";
import { clearExternalIngestion, hasExternalIngestion } from "../../../data-lineage/external.js";
import { whoAsked } from "../../../tool-execution/who-asked.js";

async function makeWiring(startedBy?: TurnStarter, sessionId = "sess-wiring-test", channel?: ChannelKind) {
	const sse: ServerEvent[] = [];
	const ws: ServerEvent[] = [];
	const abortController = new AbortController();
	const ctx = {
		chatWs: {
			startChat: vi.fn(() => ({
				abort: new AbortController(),
				onEvent: (ev: ServerEvent) => ws.push(ev),
			})),
		},
		setActiveOnEvent: vi.fn(),
		setActiveBrowserSessionId: vi.fn(),
		setActiveRuntime: vi.fn(),
		dataDir: "unused-threat-engine-mocked",
	};
	const wiring = await installEventWiring({
		sessionId,
		message: "hello",
		typed: "hello",
		attachments: [],
		prepared: { provider: "xai", model: "grok", tools: [], images: [] } as never,
		ctx: ctx as never,
		emitSse: (ev) => sse.push(ev),
		abortController,
		onChatRegistered: () => {},
		startedBy,
		channel,
	});
	// The user's row goes out as the turn registers; the cases below start after it.
	const echoed = ws.splice(0);
	return { wiring, sse, ws, abortController, echoed };
}

describe("who started the turn", () => {
	const SESSION = "sess-wiring-test";
	it("is on record once the turn is wired: the app's own message unless the caller says who sent it", async () => {
		acquireTurn(SESSION, new AbortController());
		try {
			await makeWiring();
			expect(turnStarterOf(SESSION)).toEqual({ who: "app" });
			const sam: TurnStarter = { who: "other", by: "a WhatsApp message from Sam (15559990000)" };
			await makeWiring(sam);
			expect(turnStarterOf(SESSION)).toEqual(sam);
		} finally {
			releaseTurn(SESSION);
		}
		expect(turnStarterOf(SESSION)).toBeNull();
	});

	it("so is the messaging channel it came in on, until it ends or the next turn comes in on none", async () => {
		acquireTurn(SESSION, new AbortController());
		try {
			await makeWiring(OWNER_TURN, SESSION, "telegram");
			expect(turnBridgeOf(SESSION)).toBe("telegram");
			await makeWiring(OWNER_TURN, SESSION, "mobile");
			expect(turnBridgeOf(SESSION)).toBeNull();
			await makeWiring(OWNER_TURN, SESSION, "whatsapp");
		} finally {
			releaseTurn(SESSION);
		}
		expect(turnBridgeOf(SESSION)).toBeNull();
	});
});

// The outside-content mark lives in memory only. A thread an approved caller
// wrote into (a paired machine's `peer-`, an app's `appchat-`) is marked on
// every turn, whoever starts it: the owner's first turn there after a restart
// reads the caller's rows too, so it must not read as a clean chat.
describe("a thread a caller wrote into", () => {
	it.each(["peer-0123456789ab-weekly", "appchat-0123456789ab-front-desk"])("%s holds outside content on the owner's own turn, as if the server had just started", async (session) => {
		clearExternalIngestion(session);
		acquireTurn(session, new AbortController());
		try {
			await makeWiring(OWNER_TURN, session);
			expect(hasExternalIngestion(session)).toBe(true);
			expect(whoAsked({ callContext: "local", sessionId: session }).kind).toBe("you-read-outside");
		} finally {
			releaseTurn(session);
			clearExternalIngestion(session);
		}
	});

	it("the owner's own chat stays clean", async () => {
		const session = "chat-wiring-clean";
		acquireTurn(session, new AbortController());
		try {
			await makeWiring(OWNER_TURN, session);
			expect(hasExternalIngestion(session)).toBe(false);
			expect(whoAsked({ callContext: "local", sessionId: session }).kind).toBe("you-clean");
		} finally {
			releaseTurn(session);
		}
	});
});

describe("the user's message", () => {
	it("goes to the chat socket as the turn registers, never to the SSE caller", async () => {
		const { echoed, sse } = await makeWiring();
		expect(echoed).toEqual([{ type: "user_message", text: "hello" }]);
		expect(sse).toEqual([]);
	});

	it("carries the turn's pictures by name and stored path", () => {
		expect(userMessageEvent("look", [{ name: "a.jpg", url: "/uploads/att-1.jpg", filePath: "/x" } as never])).toEqual({
			type: "user_message", text: "look", images: [{ name: "a.jpg", url: "/uploads/att-1.jpg" }],
		});
	});
});

describe("the page's message id", () => {
	async function wireWithId(clientMessageId?: string, joinedMessageIds?: string[]) {
		const order: string[] = [];
		const buffered: ServerEvent[] = [];
		const broadcast: ServerEvent[] = [];
		const sse: ServerEvent[] = [];
		const ctx = {
			chatWs: {
				startChat: vi.fn(() => ({ abort: new AbortController(), onEvent: (ev: ServerEvent) => { order.push(`buffered:${ev.type}`); buffered.push(ev); } })),
				emit: (_id: string, ev: ServerEvent) => { order.push(`broadcast:${ev.type}`); broadcast.push(ev); },
			},
			setActiveOnEvent: vi.fn(), setActiveBrowserSessionId: vi.fn(), setActiveRuntime: vi.fn(),
			dataDir: "unused-threat-engine-mocked",
		};
		await installEventWiring({
			sessionId: "sess-ack", message: "hi", typed: "hi", clientMessageId, joinedMessageIds, attachments: [],
			prepared: { provider: "xai", model: "grok", tools: [], images: [] } as never,
			ctx: ctx as never, emitSse: (ev) => { order.push(`sse:${ev.type}`); sse.push(ev); },
			abortController: new AbortController(), onChatRegistered: () => {},
		});
		return { order, broadcast, sse, buffered };
	}

	it("is acknowledged once the turn holds its slot, on the SSE sink and the chat socket, never into the replay buffer", async () => {
		const { order, broadcast, sse } = await wireWithId("msg-1");
		expect(order).toEqual(["buffered:user_message", "sse:message_accepted", "broadcast:message_accepted"]);
		expect(broadcast).toEqual([{ type: "message_accepted", clientMessageId: "msg-1" }]);
		expect(sse).toEqual(broadcast);
	});

	it("goes out on the user's message, and a message sent without one has no such field", async () => {
		expect((await wireWithId("msg-1")).buffered[0]).toEqual({ type: "user_message", text: "hi", clientMessageId: "msg-1" });
		expect((await wireWithId(undefined)).buffered[0]).toEqual({ type: "user_message", text: "hi" });
	});

	it("a message made of several goes out with theirs, and none of them is acknowledged again", async () => {
		const { buffered, order } = await wireWithId(undefined, ["cid-1", "inj-2"]);
		expect(buffered[0]).toEqual({ type: "user_message", text: "hi", joinedMessageIds: ["cid-1", "inj-2"] });
		expect(order).toEqual(["buffered:user_message"]);
	});

	it("without one, nothing is acknowledged", async () => {
		const { order } = await wireWithId(undefined);
		expect(order).toEqual(["buffered:user_message"]);
	});

	it("acceptanceOnce sends to every sink the first time only", () => {
		const a: ServerEvent[] = [];
		const b: ServerEvent[] = [];
		const accept = acceptanceOnce("x-1", [(e) => a.push(e), null, (e) => b.push(e)]);
		accept(); accept();
		expect(a).toEqual([{ type: "message_accepted", clientMessageId: "x-1" }]);
		expect(b).toEqual(a);
		const none: ServerEvent[] = [];
		acceptanceOnce(undefined, [(e) => none.push(e)])();
		expect(none).toEqual([]);
	});
});

const DONE: ServerEvent = { type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };

beforeEach(() => {
	checkOutputMock.mockReset();
	checkOutputMock.mockReturnValue(null);
});

describe("wrappedOnEvent — live delta strip (streaming profile)", () => {
	it("strips a leaked special token from an answer delta; the original event is not mutated", async () => {
		const { wiring, ws } = await makeWiring();
		const ev: ServerEvent = { type: "stream", delta: "Hello<|im_end|>" };
		wiring.wrappedOnEvent(ev);
		expect(ws).toHaveLength(1);
		expect(ws[0]).toEqual({ type: "stream", delta: "Hello" });
		expect(ws[0]).not.toBe(ev); // forwarded as a new object…
		expect(ev.delta).toBe("Hello<|im_end|>"); // …the original stays intact
		// The accumulator keeps RAW text — the canary and the persist-side pass
		// both see what the model actually said.
		expect(wiring.getFullResponseText()).toBe("Hello<|im_end|>");
	});

	it("holds the words shown since the last step was saved", async () => {
		const { wiring } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "One." });
		expect(wiring.openStep.words()).toBe("One.");
		wiring.openStep.saved();
		wiring.wrappedOnEvent({ type: "stream", delta: "Tw" });
		wiring.wrappedOnEvent({ type: "stream", replace: true, text: "" });
		wiring.wrappedOnEvent({ type: "stream", delta: "Two" });
		expect(wiring.openStep.words()).toBe("Two");
		expect(wiring.getFullResponseText()).toBe("One.Two");
	});

	it("shows the app's own line and leaves it out of the model's words", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "Two" });
		wiring.wrappedOnEvent({ type: "stream", delta: "\n\nI stopped here.", fromApp: true });
		expect(ws).toHaveLength(2);
		expect(wiring.openStep.words()).toBe("Two");
		expect(wiring.getFullResponseText()).toBe("Two");
	});

	it("cleans the reply before a stop's line, and holds that line for every reader but the page", async () => {
		const { wiring, ws } = await makeWiring();
		const line: ServerEvent = { type: "stream", delta: "\n\nI stopped here.", fromApp: true, stopLine: true };
		wiring.wrappedOnEvent({ type: "stream", delta: "One <think>x</think>two." });
		wiring.openStep.saved();
		wiring.wrappedOnEvent(line);
		wiring.wrappedOnEvent({ type: "stopped", reason: "Stopped." });
		expect(ws.slice(1)).toEqual([{ type: "stream", replace: true, text: "One two.", repair: true }, line, { type: "stopped", reason: "Stopped." }]);
		wiring.wrappedOnEvent({ type: "stream", replace: true, text: "" });
		expect(ws.at(-1)).toMatchObject({ text: "One two.\n\nI stopped here.\n\n", shown: "One two." });
	});

	it("a step taken back leaves the saved ones and the app's line after them, for the page with its error lines", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "One." });
		wiring.wrappedOnEvent({ type: "error", message: "dropped" });
		wiring.wrappedOnEvent({ type: "tool_start", toolName: "read", args: {} });
		wiring.openStep.saved();
		wiring.wrappedOnEvent({ type: "stream", delta: "\n\nCheckpoint.\n\n", fromApp: true });
		wiring.wrappedOnEvent({ type: "stream", delta: "Tw" });
		wiring.wrappedOnEvent({ type: "stream", replace: true, text: "" });
		expect(ws.at(-1)).toEqual({ type: "stream", replace: true, text: "One.\n\nCheckpoint.\n\n", shown: "One.\n\nError: dropped\n\nCheckpoint.\n\n", sinceError: "\n\nCheckpoint.\n\n" });
	});

	it("forwards clean deltas by reference (no-change fast path)", async () => {
		const { wiring, ws } = await makeWiring();
		const ev: ServerEvent = { type: "stream", delta: "plain text" };
		wiring.wrappedOnEvent(ev);
		expect(ws[0]).toBe(ev);
	});

	it("drops a junk-only delta instead of forwarding empty text", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "<|im_end|>" });
		expect(ws).toHaveLength(0);
		wiring.wrappedOnEvent({ type: "stream", delta: "Hi" });
		wiring.wrappedOnEvent(DONE);
		// "Hi" is clean → no repair replace either.
		expect(ws.map((e) => e.type)).toEqual(["stream", "done"]);
	});

	it("reasoning deltas are NOT sanitized — same reference through", async () => {
		const { wiring, ws } = await makeWiring();
		const ev: ServerEvent = { type: "reasoning", delta: "<|im_end|><think>raw chain-of-thought" };
		wiring.wrappedOnEvent(ev);
		expect(ws[0]).toBe(ev);
	});
});

describe("wrappedOnEvent — replace events get the full delivery pass", () => {
	it("sanitizes an adapter replace wholesale", async () => {
		const { wiring, ws } = await makeWiring();
		const ev: ServerEvent = { type: "stream", replace: true, text: "<think>internal</think>The answer is 4." };
		wiring.wrappedOnEvent(ev);
		expect(ws[0]).toEqual({ type: "stream", replace: true, text: "The answer is 4." });
		expect((ev as { text: string }).text).toBe("<think>internal</think>The answer is 4.");
	});

	it("clean replace passes through by reference and needs no repair at done", async () => {
		const { wiring, ws } = await makeWiring();
		const ev: ServerEvent = { type: "stream", replace: true, text: "All good." };
		wiring.wrappedOnEvent(ev);
		wiring.wrappedOnEvent(DONE);
		expect(ws[0]).toBe(ev);
		expect(ws.map((e) => e.type)).toEqual(["stream", "done"]);
	});
});

describe("wrappedOnEvent — final-text repair at done", () => {
	it("a token split across deltas is repaired by ONE replace emitted before done", async () => {
		const { wiring, ws, sse } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "<|im_en" }); // stateless strip can't see it
		wiring.wrappedOnEvent({ type: "stream", delta: "d|>Hi." });
		wiring.wrappedOnEvent(DONE);
		expect(ws.map((e) => e.type)).toEqual(["stream", "stream", "stream", "done"]);
		expect(ws[2]).toEqual({ type: "stream", replace: true, text: "Hi.", repair: true });
		// Both channels carry the identical sequence (onEvent = emitSse + ws).
		expect(sse).toEqual(ws);
	});

	it("clean turn fast path: no synthetic replace, done forwarded by reference", async () => {
		const { wiring, ws } = await makeWiring();
		const d1: ServerEvent = { type: "stream", delta: "Hello " };
		const d2: ServerEvent = { type: "stream", delta: "world" };
		wiring.wrappedOnEvent(d1);
		wiring.wrappedOnEvent(d2);
		wiring.wrappedOnEvent(DONE);
		expect(ws).toHaveLength(3);
		expect(ws[0]).toBe(d1);
		expect(ws[1]).toBe(d2);
		expect(ws[2]).toBe(DONE);
	});

	it("the repair mirror reproduces the reducer's tool-boundary paragraph break", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "Step one." });
		wiring.wrappedOnEvent({ type: "tool_start", toolName: "bash", toolCallId: "t1", args: {} });
		wiring.wrappedOnEvent({ type: "tool_end", toolName: "bash", toolCallId: "t1", result: "ok", allowed: true });
		wiring.wrappedOnEvent({ type: "stream", delta: "Step two.<think>hmm" });
		wiring.wrappedOnEvent(DONE);
		// The client holds "Step one.\n\nStep two.<think>hmm" (its reducer
		// inserted the break) — the repair must keep that break, not the raw
		// server-side concatenation.
		const replace = ws.find((e) => e.type === "stream" && "replace" in e) as { text: string };
		expect(replace.text).toBe("Step one.\n\nStep two.");
	});

	it("cleans each part of a reply an error divides, and keeps the error line for the page alone", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "Hi<|im_en" });
		wiring.wrappedOnEvent({ type: "stream", delta: "d|>." });
		const err: ServerEvent = { type: "error", message: "boom" };
		wiring.wrappedOnEvent(err);
		wiring.wrappedOnEvent({ type: "stream", delta: "Bye.<think>hmm" });
		wiring.wrappedOnEvent(DONE);
		// A phone ends its reply at the error, so what it holds is cleaned first.
		expect(ws[2]).toEqual({ type: "stream", replace: true, text: "Hi.", repair: true });
		expect(ws[3]).toBe(err); // error itself passes through by reference
		expect(ws[5]).toEqual({ type: "stream", replace: true, text: "Hi.\n\nBye.", shown: "Hi.\n\nError: boom\n\nBye.", sinceError: "Bye.", repair: true });
		expect(ws[6]).toBe(DONE);
	});

	it("sends no repair when nothing was said since the error", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.wrappedOnEvent({ type: "stream", delta: "Hi." });
		wiring.wrappedOnEvent({ type: "error", message: "element <think> closed by </parameter>" });
		wiring.wrappedOnEvent(DONE);
		expect(ws.filter((e) => e.type === "stream" && "replace" in e)).toEqual([]);
	});
});

describe("wrappedOnEvent — pass-through for everything else (blast-radius)", () => {
	it("forwards every non-answer-text event type by reference, in order", async () => {
		const { wiring, ws } = await makeWiring();
		const events: ServerEvent[] = [
			{ type: "chat_op_started", opId: "op-1" } as unknown as ServerEvent,
			{ type: "reasoning", delta: "thinking…" },
			{ type: "reasoning", replace: true, text: "coalesced thinking" },
			{ type: "tool_start", toolName: "bash", args: { cmd: "ls" }, riskLevel: "low" },
			{ type: "tool_progress", toolName: "bash", message: "running" },
			{ type: "tool_end", toolName: "bash", result: "<|im_end|> looks like junk but is tool output", allowed: true },
			{ type: "approval_requested", approvalId: "a1", toolName: "bash", context: "c", argsPreview: "p" },
			{ type: "approval_resolved", approvalId: "a1", toolName: "bash", approved: true },
			{ type: "stopped", reason: "Paused." },
			{ type: "context_status", percentage: 10, level: "ok", usedTokens: 1, maxTokens: 10, compacted: false },
			{ type: "op_heartbeat" } as unknown as ServerEvent,
		];
		for (const ev of events) wiring.wrappedOnEvent(ev);
		expect(ws).toHaveLength(events.length);
		events.forEach((ev, i) => expect(ws[i]).toBe(ev));
	});
});

describe("wrappedOnEvent — canary sibling behavior is preserved", () => {
	it("a canary trip still suppresses the delta and aborts the turn", async () => {
		const { wiring, ws, sse, abortController } = await makeWiring();
		checkOutputMock.mockReturnValueOnce({ tripped: true });
		wiring.wrappedOnEvent({ type: "stream", delta: "exfil attempt" });
		expect(ws).toHaveLength(0); // never forwarded
		expect(sse).toHaveLength(1);
		expect(sse[0]).toMatchObject({ type: "error", message: expect.stringContaining("prompt injection") });
		expect(abortController.signal.aborted).toBe(true);
	});
});

describe("primaryEventProxy — composes with the hygiene wrapper", () => {
	it("swallows done (fallback decision pending) but strips deltas it forwards", async () => {
		const { wiring, ws } = await makeWiring();
		wiring.primaryEventProxy(DONE);
		expect(ws).toHaveLength(0);
		wiring.primaryEventProxy({ type: "stream", delta: "Done.<|eot_id|>" });
		expect(ws[0]).toEqual({ type: "stream", delta: "Done." });
	});
});
