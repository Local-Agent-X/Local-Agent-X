import type { IncomingMessage, ServerResponse } from "node:http";

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { describe, it, expect, beforeEach, vi } from "vitest";

import type { ServerContext } from "../../server-context.js";
import type { Session } from "../../types.js";
import { recordMessageProvenance } from "../../memory/session-message-provenance.js";
import type { SentMessageIds } from "../../broker-transport/vendor/message-ids.js";

// ── mocks (real: retractLastTurn helper + validateBody/zod schema) ──
const hasActiveTurn = vi.fn((_id: string): boolean => false);
vi.mock("../../session/turn-lock.js", () => ({
	hasActiveTurn: (id: string) => hasActiveTurn(id),
}));

const broadcastAll = vi.fn();
vi.mock("../../chat-ws/broadcast.js", () => ({
	broadcastAll: (...args: unknown[]) => broadcastAll(...args),
}));

let body: unknown;
const jsonResponse = vi.fn();
vi.mock("../../server-utils.js", () => ({
	safeParseBody: vi.fn(async () => body),
	jsonResponse: (...args: unknown[]) => jsonResponse(...args),
}));

const { handleRetractRoute } = await import("./retract-route.js");

const user = (c: string): ChatCompletionMessageParam => ({ role: "user", content: c });
const asst = (c: string): ChatCompletionMessageParam => ({ role: "assistant", content: c });

const req = {} as IncomingMessage;
const res = {} as ServerResponse;

/** status + JSON body of the single jsonResponse(res, status, data, req) call. */
function lastReply(): { status: number; data: Record<string, unknown> } {
	const call = jsonResponse.mock.calls.at(-1)!;
	return { status: call[1] as number, data: call[2] as Record<string, unknown> };
}

let session: Session;
const save = vi.fn();
const flushSession = vi.fn(async () => {});
let ctx: ServerContext;

beforeEach(() => {
	vi.clearAllMocks();
	hasActiveTurn.mockReturnValue(false);
	session = {
		id: "s1",
		title: "t",
		messages: [user("hi"), asst("hello"), user("do X"), asst("did X")],
		createdAt: 1,
		updatedAt: 1,
	};
	ctx = {
		getOrCreateSession: () => session,
		flushSession,
		sessionStore: { save } as unknown as ServerContext["sessionStore"],
	} as unknown as ServerContext;
});

describe("handleRetractRoute", () => {
	it("ignores non-matching method/path", async () => {
		const handled = await handleRetractRoute("GET", new URL("http://x/api/retract"), req, res, ctx);
		expect(handled).toBe(false);
		expect(jsonResponse).not.toHaveBeenCalled();
	});

	it("happy path (turn mode): truncates, persists, broadcasts, acks", async () => {
		body = { sessionId: "s1", mode: "turn" };
		const handled = await handleRetractRoute("POST", new URL("http://x/api/retract"), req, res, ctx);
		expect(handled).toBe(true);
		expect(flushSession).toHaveBeenCalledWith("s1");
		expect(session.messages).toEqual([user("hi"), asst("hello")]);
		expect(save).toHaveBeenCalledWith(session);
		expect(broadcastAll).toHaveBeenCalledWith({ type: "history_changed", sessionId: "s1" });
		const { status, data } = lastReply();
		expect(status).toBe(200);
		expect(data).toMatchObject({ ok: true, mode: "turn", removed: 2, messageCount: 2 });
	});

	it("response mode keeps the last user row", async () => {
		body = { sessionId: "s1", mode: "response" };
		await handleRetractRoute("POST", new URL("http://x/api/retract"), req, res, ctx);
		expect(session.messages).toEqual([user("hi"), asst("hello"), user("do X")]);
		expect(lastReply().data).toMatchObject({ ok: true, mode: "response", removed: 1 });
	});

	it("REFUSES with 409 while a turn is active — no mutation, no broadcast (but still flushes first)", async () => {
		hasActiveTurn.mockReturnValue(true);
		body = { sessionId: "s1", mode: "turn" };
		const before = [...session.messages];
		await handleRetractRoute("POST", new URL("http://x/api/retract"), req, res, ctx);
		expect(flushSession).toHaveBeenCalledWith("s1");
		expect(session.messages).toEqual(before);
		expect(save).not.toHaveBeenCalled();
		expect(broadcastAll).not.toHaveBeenCalled();
		const { status, data } = lastReply();
		expect(status).toBe(409);
		expect(data).toMatchObject({ ok: false });
	});

	it("acks ok:false and does not broadcast when there is nothing to retract", async () => {
		session.messages = [asst("orphan")];
		body = { sessionId: "s1", mode: "turn" };
		await handleRetractRoute("POST", new URL("http://x/api/retract"), req, res, ctx);
		expect(save).not.toHaveBeenCalled();
		expect(broadcastAll).not.toHaveBeenCalled();
		expect(lastReply().data).toMatchObject({ ok: false, removed: 0 });
	});
});

// The phone's Retry / Edit says which turn it was pressed on. A request that
// arrives late, or twice, must never take back another turn.
describe("a take-back that names its turn", () => {
	const sent = (c: string, sentIds: SentMessageIds) => { const m = user(c); recordMessageProvenance(m, { sentIds }); return m; };
	const retract = async (over: Record<string, unknown>) => {
		body = { sessionId: "s1", mode: "turn", ...over };
		await handleRetractRoute("POST", new URL("http://x/api/retract"), req, res, ctx);
		return lastReply();
	};
	const expectUntouched = (before: ChatCompletionMessageParam[]) => {
		expect(session.messages).toEqual(before);
		expect(save).not.toHaveBeenCalled();
		expect(broadcastAll).not.toHaveBeenCalled();
	};

	beforeEach(() => {
		session.messages = [sent("first", { clientMessageId: "cid-1" }), asst("one"), sent("second", { clientMessageId: "cid-2" }), asst("two")];
	});

	it("takes it back when it is the last turn", async () => {
		expect(await retract({ turnMessageId: "cid-2" })).toEqual({ status: 200, data: { ok: true, mode: "turn", removed: 2, messageCount: 2 } });
		expect(session.messages.map((m) => m.content)).toEqual(["first", "one"]);
		expect(save).toHaveBeenCalledWith(session);
	});

	it("is refused as not_last_turn when another turn is last", async () => {
		const before = [...session.messages];
		expect(await retract({ turnMessageId: "cid-1" })).toEqual({ status: 409, data: { ok: false, code: "not_last_turn", reason: expect.any(String), removed: 0 } });
		expectUntouched(before);
	});

	it("is refused as not_last_turn when the last turn's message has no id", async () => {
		session.messages.push(user("typed on the desktop"), asst("three"));
		const before = [...session.messages];
		expect((await retract({ turnMessageId: "cid-2" })).data.code).toBe("not_last_turn");
		expectUntouched(before);
	});

	it("sent again after it worked, is refused as turn_not_found and leaves the turn before", async () => {
		await retract({ turnMessageId: "cid-2" });
		save.mockClear();
		broadcastAll.mockClear();
		const before = [...session.messages];
		expect(await retract({ turnMessageId: "cid-2" })).toEqual({ status: 409, data: { ok: false, code: "turn_not_found", reason: expect.any(String), removed: 0 } });
		expectUntouched(before);
	});

	it("is refused as turn_not_found in a chat with no messages", async () => {
		session.messages = [];
		expect((await retract({ turnMessageId: "cid-2" })).data.code).toBe("turn_not_found");
	});

	it.each([["cid-3"], ["inj-4"]])("a message made of several is named by any of theirs (%s), and a mid-turn one by its injectId", async (turnMessageId) => {
		const joined = sent("three\n\nfour", { joinedMessageIds: ["cid-3", "inj-4"] });
		session.messages.push(joined, asst("ok"));
		expect(await retract({ turnMessageId })).toMatchObject({ status: 200, data: { ok: true, removed: 2 } });
		expect(session.messages).not.toContain(joined);
		session.messages.push(sent("and blue", { injectId: "inj-5" }), asst("blue"));
		expect(await retract({ turnMessageId: "inj-5" })).toMatchObject({ status: 200, data: { ok: true, removed: 2 } });
	});

	it("mode response: drops the named turn's answer once; again, there is nothing to drop", async () => {
		expect((await retract({ mode: "response", turnMessageId: "cid-2" })).data).toMatchObject({ ok: true, removed: 1 });
		expect(await retract({ mode: "response", turnMessageId: "cid-2" })).toMatchObject({ status: 200, data: { ok: false, removed: 0 } });
		expect(session.messages.map((m) => m.content)).toEqual(["first", "one", "second"]);
	});

	it.each([[""], ["not an id!"], ["x".repeat(101)], [7], [null], [["cid-2"]]])("a malformed id is a 400: %j", async (turnMessageId) => {
		const before = [...session.messages];
		const { status, data } = await retract({ turnMessageId });
		expect(status).toBe(400);
		expect(data.error).toContain("turnMessageId");
		expectUntouched(before);
	});

	it("while a turn is active, gets the same refusal as ever, with no code", async () => {
		hasActiveTurn.mockReturnValue(true);
		const before = [...session.messages];
		expect(await retract({ turnMessageId: "cid-2" })).toEqual({ status: 409, data: { ok: false, reason: "A turn is active for this session; cancel it before retracting." } });
		expectUntouched(before);
	});

	it("unnamed, takes back whichever turn is last, as before", async () => {
		expect(await retract({})).toEqual({ status: 200, data: { ok: true, mode: "turn", removed: 2, messageCount: 2 } });
	});
});
