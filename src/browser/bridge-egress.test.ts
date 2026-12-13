import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../security/layer/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../security/layer/index.js")>();
	return { ...actual, evaluateEgressForUrl: vi.fn() };
});
vi.mock("./page-egress-taint.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./page-egress-taint.js")>();
	return { ...actual, scanPageEgress: vi.fn() };
});

import { evaluateEgressForUrl } from "../security/layer/index.js";
import { scanPageEgress } from "./page-egress-taint.js";
import { answerEgressAsk, clearEgressDeny, enrichBlockedNavigation, peekEgressDeny, recentEgressDeny } from "./bridge-egress.js";
import { _resetAdoptedViewsForTest, registerAdoptedView, unregisterAdoptedViews } from "./bridge-perception.js";

describe("browser egress deny reason correlation", () => {
	let sent: unknown[];

	beforeEach(() => {
		sent = [];
		process.send = ((msg: unknown) => { sent.push(msg); return true; }) as typeof process.send;
		vi.mocked(evaluateEgressForUrl).mockReset().mockReturnValue({ allowed: false, reason: "policy deny" });
		vi.mocked(scanPageEgress).mockReset().mockReturnValue({ allowed: true });
	});

	afterEach(() => {
		delete (process as { send?: unknown }).send;
		vi.useRealTimers();
	});

	it("denies and records the reason only for the attributed view", () => {
		answerEgressAsk({ id: 1, url: "http://localhost:3000/", viewId: "view-a-work" });
		expect(sent).toEqual([{ type: "lax:browser-egress-ask-result", id: 1, allowed: false }]);
		expect(recentEgressDeny("http://localhost:3000/", "view-b-work")).toBeNull();
		expect(recentEgressDeny("http://localhost:3000/")).toBeNull();
		expect(recentEgressDeny("http://localhost:3000/", "view-a-work")?.reason).toBe("policy deny");
	});

	// A page's WebSocket must be judged by its HOST, not refused on protocol.
	// The tool policy is http(s)-only (no tool speaks ws) and page egress reuses
	// it, which silently killed every live-update/chat socket on the real web.
	it("asks the URL policy about a ws/wss hop as http/https, keeping the original URL as the deny key", () => {
		vi.mocked(evaluateEgressForUrl).mockReturnValue({ allowed: true, reason: "allowed" });
		answerEgressAsk({ id: 20, url: "wss://live.example/socket?x=1", viewId: "view-a-work" });
		answerEgressAsk({ id: 21, url: "ws://insecure.example/s", viewId: "view-a-work" });
		expect(vi.mocked(evaluateEgressForUrl).mock.calls.map((c) => c[0])).toEqual([
			"https://live.example/socket?x=1",
			"http://insecure.example/s",
		]);
		expect(sent).toEqual([
			{ type: "lax:browser-egress-ask-result", id: 20, allowed: true },
			{ type: "lax:browser-egress-ask-result", id: 21, allowed: true },
		]);
	});

	it("still denies a ws hop the HOST policy rejects, reported under the ws URL the page used", () => {
		vi.mocked(evaluateEgressForUrl).mockReturnValue({ allowed: false, reason: "host not on the allowlist" });
		answerEgressAsk({ id: 22, url: "wss://blocked.example/socket", viewId: "view-a-work" });
		expect(recentEgressDeny("wss://blocked.example/socket", "view-a-work")?.reason).toBe("host not on the allowlist");
	});

	it("passes the ws handshake URL (not the rewritten one) to the taint scan", () => {
		vi.mocked(evaluateEgressForUrl).mockReturnValue({ allowed: true, reason: "allowed" });
		answerEgressAsk({ id: 23, url: "wss://sink.example/?leak=abc", viewId: "view-alpha-shared" });
		expect(vi.mocked(scanPageEgress).mock.calls[0]?.[1]?.url).toBe("wss://sink.example/?leak=abc");
	});

	it("keeps distinct policy reasons for the same URL in concurrent views", () => {
		vi.mocked(evaluateEgressForUrl)
			.mockReturnValueOnce({ allowed: false, reason: "reason A" })
			.mockReturnValueOnce({ allowed: false, reason: "reason B" });
		answerEgressAsk({ id: 2, url: "https://same.example/path", viewId: "view-a-work" });
		answerEgressAsk({ id: 3, url: "https://same.example/path", viewId: "view-b-work" });
		expect(recentEgressDeny("https://same.example/path", "view-a-work")?.reason).toBe("reason A");
		expect(recentEgressDeny("https://same.example/path", "view-b-work")?.reason).toBe("reason B");
	});

	it("keeps page-taint reasons scoped to their originating session views", () => {
		vi.mocked(evaluateEgressForUrl).mockReturnValue({ allowed: true, reason: "allowed" });
		vi.mocked(scanPageEgress).mockImplementation((sessionId) => ({
			allowed: false, layer: "data-lineage", canary: false, reason: `taint ${sessionId}`,
		}));
		answerEgressAsk({ id: 4, url: "https://sink.example/", viewId: "view-alpha-shared" });
		answerEgressAsk({ id: 5, url: "https://sink.example/", viewId: "view-beta-shared" });
		expect(recentEgressDeny("https://sink.example/", "view-alpha-shared")?.reason).toBe("taint alpha");
		expect(recentEgressDeny("https://sink.example/", "view-beta-shared")?.reason).toBe("taint beta");
	});

	it("consumes a matching deny once while normalizing query and trailing slash", () => {
		answerEgressAsk({ id: 6, url: "http://localhost:3000/?lax_token=abc", viewId: "view-a-work" });
		const raw = new Error("browser navigate failed: ERR_BLOCKED_BY_CLIENT");
		const enriched = enrichBlockedNavigation(raw, "http://localhost:3000", "view-a-work") as Error;
		expect(enriched.message).toContain("policy deny");
		expect(enrichBlockedNavigation(raw, "http://localhost:3000", "view-a-work")).toBe(raw);
	});

	it("clears a stale matching deny when a subsequent request is allowed", () => {
		answerEgressAsk({ id: 7, url: "https://retry.example/", viewId: "view-a-work" });
		vi.mocked(evaluateEgressForUrl).mockReturnValue({ allowed: true, reason: "allowed" });
		answerEgressAsk({ id: 8, url: "https://retry.example/", viewId: "view-a-work" });
		const raw = new Error("ERR_BLOCKED_BY_CLIENT");
		expect(enrichBlockedNavigation(raw, "https://retry.example/", "view-a-work")).toBe(raw);
	});

	it("expires a matching deny under the existing TTL", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000);
		answerEgressAsk({ id: 9, url: "https://old.example/", viewId: "view-a-work" });
		vi.setSystemTime(31_001);
		expect(recentEgressDeny("https://old.example/", "view-a-work")).toBeNull();
	});

	it("peekEgressDeny reads without consuming; recentEgressDeny still gets its one consume", () => {
		answerEgressAsk({ id: 11, url: "https://peek.example/p", viewId: "view-a-work" });
		expect(peekEgressDeny("https://peek.example/p", "view-a-work")?.reason).toBe("policy deny");
		expect(peekEgressDeny("https://peek.example/p", "view-a-work")?.reason).toBe("policy deny"); // still there
		expect(peekEgressDeny("https://peek.example/p", "view-b-work")).toBeNull(); // view-scoped
		expect(recentEgressDeny("https://peek.example/p", "view-a-work")?.reason).toBe("policy deny");
		expect(peekEgressDeny("https://peek.example/p", "view-a-work")).toBeNull(); // consumed above
	});

	it("a refused local port keeps its allow-local-port action for the error card", () => {
		const action = { kind: "allow-local-port" as const, host: "localhost", port: "3210" };
		vi.mocked(evaluateEgressForUrl).mockReturnValue({ allowed: false, reason: "not started by LAX", action });
		answerEgressAsk({ id: 15, url: "http://localhost:3210/", viewId: "view-a-work" });
		expect(peekEgressDeny("http://localhost:3210/", "view-a-work")).toMatchObject({ reason: "not started by LAX", action });
	});

	it("peekEgressDeny respects the TTL", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000);
		answerEgressAsk({ id: 12, url: "https://peek-old.example/", viewId: "view-a-work" });
		vi.setSystemTime(31_001);
		expect(peekEgressDeny("https://peek-old.example/", "view-a-work")).toBeNull();
	});

	it("clearEgressDeny drops the recorded deny for exactly that view + URL", () => {
		answerEgressAsk({ id: 13, url: "https://clear.example/", viewId: "view-a-work" });
		answerEgressAsk({ id: 14, url: "https://clear.example/", viewId: "view-b-work" });
		clearEgressDeny("https://clear.example/", "view-a-work");
		expect(peekEgressDeny("https://clear.example/", "view-a-work")).toBeNull();
		expect(peekEgressDeny("https://clear.example/", "view-b-work")?.reason).toBe("policy deny");
	});

	it("passes non-policy and unmatched blocked failures through untouched", () => {
		answerEgressAsk({ id: 10, url: "https://kept.example/", viewId: "view-a-work" });
		const dns = new Error("ERR_NAME_NOT_RESOLVED");
		expect(enrichBlockedNavigation(dns, "https://kept.example/", "view-a-work")).toBe(dns);
		const blocked = new Error("ERR_BLOCKED_BY_CLIENT");
		expect(enrichBlockedNavigation(blocked, "https://other.example/", "view-a-work")).toBe(blocked);
		expect((enrichBlockedNavigation(blocked, "https://kept.example/", "view-a-work") as Error).message).toContain("policy deny");
	});
});

// ── Shared-state ownership audit (C2, 2026-09-10) ───────────────────────
// An ADOPTED user tab (switch_tab onto a "[user tab]" row) keeps its USER
// viewId, which carries no session, so attribution comes from the
// adoptedViewSessions map instead. That map is an unconditional `set` — no
// ownership arbitration — and unregisterAdoptedViews deletes by session VALUE.
// Two sessions can adopt the SAME user tab (the tab list is global), so the
// second adoption silently re-points attribution, and either session's close
// can strip it entirely. `decideEgressAsk` skips the taint scan outright for an
// unattributable view, so the drop is a scan bypass, not a fail-closed.
//
// Pins the CURRENT behavior so a fix flips it deliberately. Parked as finding
// N1; no behavior is changed here.
describe("adopted user view — egress attribution has no ownership arbitration", () => {
	const USER_VIEW = "user-3"; // a user-origin viewId: sessionIdFromViewId cannot attribute it
	let sent: unknown[] = [];

	beforeEach(() => {
		sent = [];
		process.send = ((msg: unknown) => { sent.push(msg); return true; }) as typeof process.send;
		vi.mocked(evaluateEgressForUrl).mockReset().mockReturnValue({ allowed: true, reason: "allowed" });
		vi.mocked(scanPageEgress).mockReset().mockReturnValue({ allowed: true });
		_resetAdoptedViewsForTest();
	});

	afterEach(() => {
		_resetAdoptedViewsForTest();
		delete (process as { send?: unknown }).send;
	});

	it("scans a second session's adoption against the SECOND session's taint set", () => {
		registerAdoptedView(USER_VIEW, "alpha");
		answerEgressAsk({ id: 100, url: "https://sink.example/a", viewId: USER_VIEW });
		expect(vi.mocked(scanPageEgress).mock.calls.at(-1)?.[0]).toBe("alpha");

		// Session beta switch_tabs onto the SAME user tab. Last writer wins.
		registerAdoptedView(USER_VIEW, "beta");
		answerEgressAsk({ id: 101, url: "https://sink.example/b", viewId: USER_VIEW });
		// alpha is still driving that tab, but its egress is now judged as beta.
		expect(vi.mocked(scanPageEgress).mock.calls.at(-1)?.[0]).toBe("beta");
	});

	it("skips the taint scan entirely once the adoption is dropped by the other session", () => {
		registerAdoptedView(USER_VIEW, "alpha");
		registerAdoptedView(USER_VIEW, "beta");
		unregisterAdoptedViews("beta"); // beta's backend closed; alpha still drives the tab

		vi.mocked(scanPageEgress).mockClear();
		answerEgressAsk({ id: 102, url: "https://sink.example/c", viewId: USER_VIEW });

		// Unattributable view -> URL policy only, the taint layer never runs.
		expect(vi.mocked(scanPageEgress)).not.toHaveBeenCalled();
		expect(sent).toEqual([{ type: "lax:browser-egress-ask-result", id: 102, allowed: true }]);
	});
});
