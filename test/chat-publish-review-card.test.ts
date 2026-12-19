// @vitest-environment happy-dom
//
// A publish ask (git push / deploy / package publish / release) carries the
// fresh-context review of what would ship as a typed preview
// (src/tool-execution/publish-review-text.ts reviewPreview →
// approval_requested.preview). The card must show it — verdict chip, what was
// reviewed, every finding — and on RED the approve button must say what it
// does ("Push anyway"). Model-written finding text is rendered as text, never
// HTML. Drives the REAL client sources through happy-dom with the same
// `new Function` harness as chat-approval-card-lifecycle.test.ts.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");

type RenderApproval = (ap: Record<string, unknown>) => HTMLElement;
interface Store {
	startTurn(sessionId: string, anchorIdx?: number): unknown;
	applyEvent(sessionId: string, event: Record<string, unknown>): void;
	get(sessionId: string): { approvals: Array<Record<string, unknown>> } | null;
}

type PreserveOpenState = (oldNode: HTMLElement, fresh: HTMLElement) => void;
let renderApproval: RenderApproval;
let preserveOpenState: PreserveOpenState;
let store: Store;

function load() {
	const g = globalThis as unknown as Record<string, unknown>;
	g.esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
	g.makeApprovalCard = (new Function(src("chat-tool-cards.js") + "\nreturn { makeApprovalCard };")() as Record<string, unknown>).makeApprovalCard;
	const review = new Function(src("chat-render-publish-review.js") + "\nreturn { applyPublishReview, appendPublishReviewDetails };")() as Record<string, unknown>;
	g.applyPublishReview = review.applyPublishReview;
	g.appendPublishReviewDetails = review.appendPublishReviewDetails;
	preserveOpenState = (new Function(src("chat-render-open-state.js") + "\nreturn { preserveOpenState };")() as { preserveOpenState: PreserveOpenState }).preserveOpenState;
	renderApproval = (new Function(src("chat-render-approvals.js") + "\nreturn { renderApproval };")() as { renderApproval: RenderApproval }).renderApproval;
	for (const f of ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"]) new Function(src(f))();
	store = (g.window as { ChatStreamStore: Store }).ChatStreamStore;
	g.ChatStreamStore = store;
}

const RED_PREVIEW = {
	kind: "publish-review",
	status: "RED",
	command: "git push origin feature",
	summary: "3 commits, 4 files — git push origin feature from /repo",
	findings: [
		{ severity: "red", location: "supabase/migrations/0042_email_rls.sql:12", problem: "policy lets any member read every recipient email", why: "0031 fixed the same hole for sms_*", fix: "scope to auth.uid()" },
		{ severity: "amber", location: "src/dedupe.ts:40", problem: "<img src=x onerror=alert(1)> racy 24h check", why: "double sends", fix: "unique constraint" },
	],
	overrideLabel: "Push anyway",
};

function live(preview: Record<string, unknown> | null) {
	return { id: `ap-${Math.random()}`, toolName: "bash", context: "⛔ review", argsPreview: '{"command":"git push"}', status: "pending", rememberable: false, preview };
}

// A rendered card starts the page's approval countdown (1 Hz) and its
// arrival flash; on real timers they outlived the test file's DOM and failed
// CI with "document is not defined" after every test had passed (2026-11-03).
beforeEach(() => {
	vi.useFakeTimers();
	document.body.innerHTML = "";
	load();
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
});

describe("publish review on the approval card", () => {
	it("RED: verdict chip, every finding, and the override wording on the approve button", () => {
		const card = renderApproval(live(RED_PREVIEW));
		expect(card.querySelector(".publish-review-chip")?.textContent).toBe("RED — do not ship");
		expect(card.querySelector(".publish-review-command")?.textContent).toBe("git push origin feature");
		const findings = [...card.querySelectorAll(".publish-review-finding")];
		expect(findings).toHaveLength(2);
		expect(findings[0].querySelector(".publish-review-loc")?.textContent).toBe("supabase/migrations/0042_email_rls.sql:12");
		expect(findings[0].querySelector(".publish-review-fix")?.textContent).toBe("Fix: scope to auth.uid()");
		const approve = card.querySelector(".btn-approve");
		expect(approve?.textContent).toBe("Push anyway");
		expect(approve?.classList.contains("override")).toBe(true);
		// The review sits above the decision, and it adds no controls of its own.
		const actions = card.querySelector(".approval-actions")!;
		expect(card.querySelector(".publish-review")!.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(card.querySelectorAll("button")).toHaveLength(2);
	});

	it("renders model-written finding text as text, never HTML", () => {
		const card = renderApproval(live(RED_PREVIEW));
		expect(card.querySelector("img")).toBeNull();
		expect(card.querySelectorAll(".publish-review-problem")[1].textContent).toContain("<img src=x");
	});

	it("FAILED says it was not reviewed and the approve button says what approving means", () => {
		const card = renderApproval(live({ kind: "publish-review", status: "FAILED", command: "vercel --prod", summary: "", findings: [], reason: "the review ran past its 4-minute deadline", overrideLabel: "Deploy unreviewed" }));
		expect(card.querySelector(".publish-review-chip")?.textContent).toBe("FAILED — not reviewed");
		expect(card.querySelector(".publish-review-reason")?.textContent).toContain("deadline");
		expect(card.querySelector(".btn-approve")?.textContent).toBe("Deploy unreviewed");
	});

	it("an ask without a publish review is the ordinary card", () => {
		const card = renderApproval(live(null));
		expect(card.querySelector(".publish-review")).toBeNull();
		expect(card.querySelector(".btn-approve")?.textContent).toBe("Approve");
	});

	it("the stream store keeps the ask's preview so a re-render still shows the review", () => {
		store.startTurn("s-pr");
		store.applyEvent("s-pr", { type: "approval_requested", approvalId: "apr-9", toolName: "bash", context: "c", argsPreview: "{}", preview: RED_PREVIEW });
		expect(store.get("s-pr")?.approvals[0].preview).toEqual(RED_PREVIEW);
	});
});

// Once answered, or once the turn ends, the card becomes a one-line record.
// The review's findings must not go with its buttons: the reader saw them
// while the card was live and has to be able to open them again (2026-12-18).
describe("publish review on the settled record", () => {
	const AMBER_PREVIEW = { ...RED_PREVIEW, status: "AMBER", overrideLabel: undefined };

	it("keeps the review behind a collapsed expander whose line says the verdict", () => {
		const rec = renderApproval({ ...live(AMBER_PREVIEW), status: "approved", resolvedAt: 1 });
		expect(rec.classList.contains("approval-record")).toBe(true);
		expect(rec.querySelectorAll("button")).toHaveLength(0);
		const details = rec.querySelector("details.approval-record-review") as HTMLDetailsElement;
		expect(details.open).toBe(false);
		expect(details.querySelector("summary")?.textContent).toBe("AMBERPre-publish review · 2 findings");
		expect(details.querySelectorAll(".publish-review-finding")).toHaveLength(2);
		expect(details.querySelector(".publish-review-fix")?.textContent).toBe("Fix: scope to auth.uid()");
	});

	it("a finalized turn's record still has it", () => {
		const rec = renderApproval({ ...live(RED_PREVIEW), historical: true });
		expect(rec.querySelectorAll("details.approval-record-review .publish-review-finding")).toHaveLength(2);
		expect(rec.querySelector("img")).toBeNull();
	});

	it("a record without a publish review has no expander", () => {
		const rec = renderApproval({ ...live(null), status: "denied" });
		expect(rec.querySelector("details")).toBeNull();
	});

	it("stays open across a live re-render once the reader opened it", () => {
		const ap = { ...live(AMBER_PREVIEW), status: "approved" };
		const oldNode = document.createElement("div");
		oldNode.appendChild(renderApproval(ap));
		const opened = oldNode.querySelector("details") as HTMLDetailsElement;
		opened.open = true;
		opened.dispatchEvent(new Event("toggle"));
		const fresh = document.createElement("div");
		fresh.appendChild(renderApproval(ap));
		preserveOpenState(oldNode, fresh);
		expect((fresh.querySelector("details") as HTMLDetailsElement).open).toBe(true);
	});
});
