// @vitest-environment happy-dom
//
// A model may write a question and keep working past it (the parts that need
// no answer). The text reads as the finished reply while only the stop button
// says otherwise, and an approval card that arrives under it can expire
// unseen. So: once the text has stopped arriving and the turn goes on, a
// caption sits right under the last text; it is gone from the finished row.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;
const load = <T>(file: string, ret: string): T => {
	const src = readFileSync(join(here, "../public/js/" + file), "utf8");
	return new Function(`${src}; return ${ret};`)() as T;
};

type Note = { id: string; kind: string; status: string; text: string };
type Store = { content: string; blocks: Array<{ type: string; text: string; id: string }>; lastContentMs?: number; toolEvents: unknown[]; notices?: Note[] };
type Artifacts = { _buildLiveAssistantInto: (parent: HTMLElement, store: Store) => HTMLElement };
let artifacts: Artifacts;

beforeEach(() => {
	document.body.innerHTML = "";
	g.esc = (s: unknown) => String(s ?? "");
	g.md = (s: string) => `<p>${s}</p>`;
	g.mdPreviewMode = true;
	g.thinkingHTML = () => '<div class="thinking">…</div>';
	Object.assign(g, load<object>("chat-tool-cards.js", "{ makeToolCard, appendToolChip, updateToolProgress, attachMediaPreview, toolSummary }"));
	Object.assign(g, load<object>("chat-activity-group.js", "{ activityCallsOf, drawActivityGroups, drawDeferred, setDrawnOpen, toggleActivityGroup }"));
	Object.assign(g, load<object>("chat-declassify-action.js", "{ isKernelBlockNotice, renderKernelBlockNotice, standingBlockEnd }"));
	Object.assign(g, load<object>("chat-file-changes.js", "{ fileChangesOf, renderFileChangesCard, changesNoticeCovers }"));
	Object.assign(g, load<object>("chat-progress.js", "{ isProgressTool, renderReplyClose }"));
	Object.assign(g, load<object>("chat-turn-flow.js", "{ isSegmentBreak, toolSegmentsOf, renderTurnNow, activitySummaryOf, turnTokenEstimate, placeTurnNow, formatElapsed }"));
	Object.assign(g, load<object>("chat-still-working.js", "{ heldByFiguresCheck, placeStillWorking }"));
	artifacts = load<Artifacts>("chat-render-artifacts.js", "{ _buildLiveAssistantInto, _updateActivityOutcome, toolOutcomeOf }");
	Object.assign(g, artifacts);
});

const question = { type: "text", text: "Ready to start the database tables?", id: "t1" };

describe("the live bubble while the model works past its own text", () => {
	it("captions the text as not final once it has stopped arriving and the turn goes on", () => {
		const row = artifacts._buildLiveAssistantInto(document.body, {
			content: question.text, blocks: [question], lastContentMs: Date.now() - 60_000, toolEvents: [],
		});
		const text = row.querySelector(".block-text") as HTMLElement;
		const next = text.nextElementSibling as HTMLElement;
		expect(next.className).toBe("still-working");
		expect(next.textContent).toContain("final answer yet");
	});

	it("shows no caption while the text is still arriving", () => {
		const row = artifacts._buildLiveAssistantInto(document.body, {
			content: question.text, blocks: [question], lastContentMs: Date.now(), toolEvents: [],
		});
		expect(row.querySelector(".still-working")).toBeNull();
	});

	// The reply said it had written and verified the brief while the turn sat
	// on its figures check, whose note was further up the bubble (2026-12-04).
	it("a figures check holding the turn is said under the reply at once, and drawn only there", () => {
		const done = { type: "text", text: "I wrote and verified the handoff brief.", id: "t2" };
		const checking: Note = { id: "figures-1", kind: "figures", status: "checking", text: "Checking the figures in brief.md against their sources…" };
		g.renderFigureNotice = (n: Note) => { const el = document.createElement("div"); el.className = "figure-notice"; el.textContent = n.text; return el; };
		const row = artifacts._buildLiveAssistantInto(document.body, {
			content: done.text, blocks: [done], lastContentMs: Date.now(), toolEvents: [], notices: [checking],
		});
		const next = (row.querySelector(".block-text") as HTMLElement).nextElementSibling as HTMLElement;
		expect(next.classList.contains("figure-notice-checking")).toBe(true);
		expect(next.textContent).toBe("Not done yet: checking the figures in brief.md against their sources…");
		expect(row.querySelectorAll(".figure-notice")).toHaveLength(1);
	});

	it("a settled figures note is not a hold: it stays with the turn's notices", () => {
		const done = { type: "text", text: "Done.", id: "t3" };
		const confirmed: Note = { id: "figures-2", kind: "figures", status: "confirmed", text: "Checked all 4 figures: they match." };
		g.renderFigureNotice = (n: Note) => { const el = document.createElement("div"); el.className = "figure-notice"; el.textContent = n.text; return el; };
		const row = artifacts._buildLiveAssistantInto(document.body, {
			content: done.text, blocks: [done], lastContentMs: Date.now(), toolEvents: [], notices: [confirmed],
		});
		expect(row.querySelector(".still-working")).toBeNull();
		expect(row.querySelector(".figure-notice")!.textContent).toBe("Checked all 4 figures: they match.");
	});

	it("the finished row carries no caption", () => {
		// The finalize path builds the terminal paint from a store with no
		// content clock, which _buildLiveAssistantInto never treats as idle.
		const row = artifacts._buildLiveAssistantInto(document.body, { content: question.text, blocks: [question], toolEvents: [] });
		expect(row.querySelector(".still-working")).toBeNull();
	});
});
