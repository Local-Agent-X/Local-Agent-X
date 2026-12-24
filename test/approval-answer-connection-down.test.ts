// @vitest-environment happy-dom
//
// Approve or Deny clicked while the chat socket is down. The frame never left,
// yet the card printed "Approved", disabled its buttons and the store settled
// the ask; reconnect-time rediscovery skips an ask the store already holds, so
// the agent kept waiting on a card nobody could answer. The card may only
// claim an answer that was sent, and must take one once the socket is back.
//
// Drives the REAL page scripts: the stream store, chat-tool-cards.js,
// chat-approval-rediscovery.js and chat-ws.js, over a fake WebSocket.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");
const g = globalThis as unknown as Record<string, unknown>;

interface Store {
	applyEvent(sessionId: string, event: Record<string, unknown>): void;
	get(sessionId: string): { approvals: unknown[] } | null;
	findApproval(approvalId: string): { approval: { status: string } } | null;
}

class FakeWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSED = 3;
	static all: FakeWebSocket[] = [];
	readyState = FakeWebSocket.CONNECTING;
	sent: string[] = [];
	failSend = false;
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: string }) => void) | null = null;
	onclose: ((e: { code: number }) => void) | null = null;
	onerror: (() => void) | null = null;
	constructor() { FakeWebSocket.all.push(this); }
	send(s: string) {
		if (this.failSend) throw new Error("send failed");
		this.sent.push(s);
	}
	close() { this.readyState = FakeWebSocket.CLOSED; }
	open() { this.readyState = FakeWebSocket.OPEN; this.onopen!(); }
	drop() { this.readyState = FakeWebSocket.CLOSED; this.onclose!({ code: 1006 }); }
	answers() { return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "approval_response"); }
}

const SESSION = "sess-down";
let store: Store;
let connectChatWs: () => void;
let makeApprovalCard: (id: string, tool: string, context: string, args: string) => HTMLElement;
let pending: Record<string, unknown>[];
let askCount = 0;
let askId: string;
let socket: FakeWebSocket;
let card: HTMLElement;

const button = (name: "approve" | "deny") => card.querySelector<HTMLButtonElement>(`.btn-${name}`)!;
const statusLine = () => card.querySelector(".approval-status")!.textContent;

// Once per file: chat-ws.js defines window.chatWs, which can't be redefined.
beforeAll(() => {
	vi.useFakeTimers();
	g.WebSocket = FakeWebSocket;
	g.AUTH_TOKEN = "test-token";
	g.API = "";
	g.esc = (s: string) => s;
	g.handleChatWsMessage = () => {};
	g.activeChat = { id: SESSION, messages: [] };
	g.apiFetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve(pending) });
	for (const file of [
		"agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js",
		"chat-stream-store.js", "chat-stream-finalize.js", "chat-stream-store-approvals.js",
	]) new Function(src(file))();
	store = (g.window as { ChatStreamStore: Store }).ChatStreamStore;
	g.ChatStreamStore = store;
	({ makeApprovalCard } = new Function(src("chat-tool-cards.js") + "\nreturn { makeApprovalCard };")());
	Object.assign(g, new Function(
		src("chat-approval-rediscovery.js") + "\nreturn { rediscoverPendingApprovals, handleDurableApprovalReply };",
	)());
	({ connectChatWs } = new Function(src("chat-ws.js") + "\nreturn { connectChatWs };")());
});

beforeEach(() => {
	const expiresAt = Date.now() + 300_000;
	askId = `ap-${++askCount}`;
	connectChatWs();
	socket = FakeWebSocket.all.at(-1)!;
	socket.open();
	store.applyEvent(SESSION, {
		type: "approval_requested", approvalId: askId, toolName: "bash", context: "shell", argsPreview: "{}", opId: "op-1", expiresAt,
	});
	pending = [{ approvalId: askId, sessionId: SESSION, toolName: "bash", context: "shell", argsPreview: "{}", opId: "op-1", expiresAt }];
	card = makeApprovalCard(askId, "bash", "shell", "{}");
	document.body.replaceChildren(card);
});

afterEach(() => {
	const current = FakeWebSocket.all.at(-1)!;
	if (current.readyState === FakeWebSocket.OPEN) current.drop();
	vi.advanceTimersByTime(3_000); // the page reconnects: the next test's socket
});

afterAll(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
});

function expectStillAnswerable() {
	expect(statusLine()).toMatch(/not sent/i);
	expect(card.classList.contains("approved")).toBe(false);
	expect(card.classList.contains("denied")).toBe(false);
	expect(button("approve").disabled).toBe(false);
	expect(button("deny").disabled).toBe(false);
	expect(store.findApproval(askId)!.approval.status).toBe("pending");
}

describe("an approval answered while the connection is down", () => {
	it.each(["approve", "deny"] as const)("%s: says it was not sent and leaves the ask open", (name) => {
		socket.drop();
		button(name).click();
		expect(socket.answers()).toHaveLength(0);
		expectStillAnswerable();
	});

	it("a send that throws is not an answer either", () => {
		socket.failSend = true;
		button("approve").click();
		expectStillAnswerable();
	});

	it("the same card takes the answer once the connection is back", async () => {
		socket.drop();
		button("approve").click();

		await vi.advanceTimersByTimeAsync(3_000); // the page's own reconnect
		const back = FakeWebSocket.all.at(-1)!;
		expect(back).not.toBe(socket);
		back.open();
		await vi.advanceTimersByTimeAsync(0); // rediscovery's fetch
		expect(store.get(SESSION)!.approvals.filter((a) => (a as { id: string }).id === askId)).toHaveLength(1);
		expect(back.answers()).toHaveLength(0); // nothing is answered on the user's behalf

		button("approve").click();
		expect(back.answers()).toEqual([
			{ type: "approval_response", approvalId: askId, approved: true, rememberForSession: false, opId: "op-1" },
		]);
		expect(statusLine()).toBe("Approved");
		expect(button("approve").disabled).toBe(true);
		expect(store.findApproval(askId)!.approval.status).toBe("approved");
	});
});

describe("an approval answered while connected", () => {
	it.each([["approve", "Approved", "approved"], ["deny", "Denied", "denied"]] as const)(
		"%s: is sent once and settles the card", (name, text, status) => {
			button(name).click();
			expect(socket.answers()).toHaveLength(1);
			expect(statusLine()).toBe(text);
			expect(card.classList.contains(status)).toBe(true);
			expect(button(name).disabled).toBe(true);
			expect(store.findApproval(askId)!.approval.status).toBe(status);
		},
	);
});
