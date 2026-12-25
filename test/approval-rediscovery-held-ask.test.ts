// @vitest-environment happy-dom
//
// An approval card that arrived live has no opId (the live approval_requested
// event carries none). After a server restart the answer can only be recorded
// through the op, so reconnect rediscovery must give the ask the page already
// holds the opId from GET /api/approvals/pending. Runs the real page scripts
// over a fake socket and a fake fetch.
import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const pageScript = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");
const g = globalThis as unknown as Record<string, unknown>;

interface Approval {
	id: string;
	status: string;
	opId: string | null;
	context?: string | null;
	argsPreview?: string;
	preview: unknown;
	expiresAt: number | null;
	delivery?: string;
}
interface Store {
	get(sessionId: string): { approvals: Approval[]; status: string } | null;
	applyEvent(sessionId: string, event: Record<string, unknown>): void;
	resolveApprovalLocal(approvalId: string, approved: boolean): void;
	resolveApprovalRecorded(approvalId: string, approved: boolean): void;
}

class FakeSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	readyState = 1;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: string }) => void) | null = null;
	onclose: ((e?: unknown) => void) | null = null;
	onerror: (() => void) | null = null;
	constructor() { sockets.push(this); }
	send(frame: string) { this.sent.push(frame); }
	close() { this.readyState = 3; }
}

const SESSION = "sess-1";
const sockets: FakeSocket[] = [];
let pending: Record<string, unknown>[] = [];
let fetches = 0;
let store: Store;
let renderMessages: ReturnType<typeof vi.fn>;
let connectChatWs: () => void;
let rediscover: () => Promise<void>;
let renderApproval: (ap: Approval) => HTMLElement;

const inAMinute = () => Date.now() + 60_000;

/** The ask as the server emits it live: no opId. */
function askLive(over: Record<string, unknown> = {}, sessionId = SESSION) {
	store.applyEvent(sessionId, {
		type: "approval_requested", approvalId: "ap-1", toolName: "bash",
		context: "high-risk shell", argsPreview: "{}", expiresAt: inAMinute(), ...over,
	});
}

/** The same ask as GET /api/approvals/pending lists it. */
function serverEntry(over: Record<string, unknown> = {}) {
	return {
		opId: "op-1", sessionId: SESSION, approvalId: "ap-1", toolName: "bash",
		context: "high-risk shell", argsPreview: "{}", requestedAt: Date.now(), expiresAt: inAMinute(), ...over,
	};
}

const held = () => store.get(SESSION)!.approvals;

// The page scripts start timers of their own: a card with a deadline starts a
// countdown that ticks once a second and reads `document`. This file can finish
// inside that second, and a tick after the DOM is gone throws "document is not
// defined" into the run. So every timer started here is stopped with the file.
const started: Array<ReturnType<typeof setTimeout>> = [];

beforeAll(() => {
	for (const name of ["setTimeout", "setInterval"] as const) {
		const real = globalThis[name];
		vi.spyOn(globalThis, name).mockImplementation(((...args: Parameters<typeof setTimeout>) => {
			const id = real(...args);
			started.push(id);
			return id;
		}) as typeof setTimeout);
	}
	g.WebSocket = FakeSocket;
	g.AUTH_TOKEN = "test-token";
	g.API = "";
	g.stopSpeaking = () => {};
	g.esc = (s: string) => s;
	g.handleChatWsMessage = () => {};
	g.apiFetch = async (path: string) => {
		if (path !== "/api/approvals/pending") return { ok: false, json: async () => null };
		fetches++;
		return { ok: true, json: async () => pending };
	};
	const cards = new Function(
		pageScript("chat-tool-cards.js") + "\nreturn { makeApprovalCard, applyApprovalRecordedState };",
	)();
	Object.assign(g, cards);
	({ renderApproval } = new Function(pageScript("chat-render-approvals.js") + "\nreturn { renderApproval };")());
	// Once per file: it defines window.chatWs, which cannot be redefined.
	({ connectChatWs } = new Function(pageScript("chat-ws.js") + "\nreturn { connectChatWs };")());
});

afterAll(() => {
	// One call stops either kind: Node keeps timeouts and intervals in one table.
	for (const id of started) clearTimeout(id);
	vi.restoreAllMocks();
});

beforeEach(() => {
	pending = [];
	fetches = 0;
	g.activeChat = { id: SESSION, messages: [] };
	renderMessages = vi.fn();
	g.renderMessages = renderMessages;
	for (const file of [
		"agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js",
		"chat-stream-store.js", "chat-stream-finalize.js", "chat-stream-store-approvals.js",
	]) new Function(pageScript(file))();
	store = (window as unknown as { ChatStreamStore: Store }).ChatStreamStore;
	g.ChatStreamStore = store;
	const mod = new Function(
		pageScript("chat-approval-rediscovery.js") + "\nreturn { rediscoverPendingApprovals, handleDurableApprovalReply };",
	)();
	Object.assign(g, mod);
	rediscover = mod.rediscoverPendingApprovals;
	document.body.innerHTML = "";
});

describe("rediscovery of an ask the page already holds", () => {
	it("a card that arrived live is answered with its opId after the connection drops and returns", async () => {
		connectChatWs();
		const first = sockets[sockets.length - 1];
		first.onopen!();
		await vi.waitFor(() => expect(fetches).toBe(1));

		askLive();
		expect(held()[0].opId).toBeNull();
		const card = renderApproval(held()[0]);
		document.body.appendChild(card);

		pending = [serverEntry()];
		first.readyState = 3;
		first.onclose!({ code: 1006 });
		connectChatWs();
		const second = sockets[sockets.length - 1];
		expect(second).not.toBe(first);
		second.onopen!();
		await vi.waitFor(() => expect(fetches).toBe(2));
		await new Promise((r) => setTimeout(r, 0)); // the reply is read and applied

		// The very card that was on screen, not a rebuilt one.
		(card.querySelector(".btn-approve") as HTMLButtonElement).click();
		const answers = second.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "approval_response");
		expect(answers).toEqual([
			{ type: "approval_response", approvalId: "ap-1", approved: true, rememberForSession: false, opId: "op-1" },
		]);
	});

	it("gives the held ask its opId in place: one card, still pending, no repaint, turn untouched", async () => {
		askLive();
		const ask = held()[0];
		const before = { ...ask };
		const status = store.get(SESSION)!.status;
		pending = [serverEntry()];
		await rediscover();
		await rediscover();
		expect(held()).toHaveLength(1);
		expect(held()[0]).toBe(ask);
		expect(ask).toEqual({ ...before, opId: "op-1" });
		expect(store.get(SESSION)!.status).toBe(status);
		expect(renderMessages).not.toHaveBeenCalled();
	});

	it("fills only what the held ask lacks, and a filled deadline expires the card", async () => {
		vi.useFakeTimers();
		try {
			askLive({ expiresAt: undefined, argsPreview: undefined, context: "as asked" });
			const preview = { kind: "shell", cmd: "rm -rf build", cwd: "/repo" };
			const expiresAt = Date.now() + 5_000;
			pending = [serverEntry({ context: "other words", argsPreview: '{"command":"x"}', preview, expiresAt })];
			await rediscover();
			expect(held()[0]).toMatchObject({
				opId: "op-1", context: "as asked", argsPreview: '{"command":"x"}', preview, expiresAt, status: "pending",
			});
			vi.advanceTimersByTime(5_300);
			expect(held()[0].status).toBe("timeout");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["answered here", () => store.resolveApprovalLocal("ap-1", true)],
		["recorded by the server", () => store.resolveApprovalRecorded("ap-1", false)],
		["timed out", () => store.applyEvent(SESSION, { type: "approval_timeout", approvalId: "ap-1" })],
	])("leaves an ask already %s exactly as it is", async (_name, settle) => {
		askLive();
		settle();
		const before = { ...held()[0] };
		pending = [serverEntry()];
		await rediscover();
		expect(held()).toEqual([before]);
	});

	it.each([
		["belongs to another session", { sessionId: "someone-else" }],
		["has expired", { expiresAt: Date.now() - 1 }],
		["has no opId", { opId: undefined }],
	])("leaves the held ask as it is when the server's entry %s", async (_name, over) => {
		askLive();
		const before = { ...held()[0] };
		pending = [serverEntry(over)];
		await rediscover();
		expect(held()).toEqual([before]);
		expect(store.get("someone-else")).toBeNull();
	});

	it("still adds an ask the page does not hold, once", async () => {
		pending = [serverEntry()];
		await rediscover();
		await rediscover();
		expect(held()).toHaveLength(1);
		expect(held()[0]).toMatchObject({ id: "ap-1", opId: "op-1", status: "pending" });
		expect(renderMessages).toHaveBeenCalledTimes(1);
	});
});
