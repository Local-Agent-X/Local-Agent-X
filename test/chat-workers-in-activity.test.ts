// @vitest-environment happy-dom
//
// A reply that started workers shows them as lines in its activity group and
// nowhere else on the row. The Agents panel is where a worker is watched and
// stopped. A card per worker on the reply (2026-12-11) repeated the panel and
// showed the first line of the worker's instructions as what it was doing: a
// spawner that opens every brief with the same paragraph filled the chat with
// that paragraph (scan campaign, 2026-12-24).
import { describe, it, expect, beforeEach } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;
const load = <T>(file: string, ret: string): T => {
	const src = readFileSync(join(here, "../public/js/" + file), "utf8");
	return new Function(`${src}; return ${ret};`)() as T;
};

type ToolEvent = { type: "start" | "end"; name: string; toolCallId: string; args?: Record<string, string>; status?: string; result?: string };
type Artifacts = { _renderAssistantToolArtifacts: (body: HTMLElement, data: { toolEvents: ToolEvent[]; notices: unknown[] }) => void };
let artifacts: Artifacts;

beforeEach(() => {
	document.body.innerHTML = "";
	g.esc = (s: unknown) => String(s ?? "");
	console.error = (...a: unknown[]) => { throw new Error("render error: " + a.map(String).join(" ")); };
	Object.assign(g, load<object>("chat-tool-cards.js", "{ makeToolCard, appendToolChip, updateToolProgress, attachMediaPreview, toolSummary }"));
	Object.assign(g, load<object>("chat-activity-group.js", "{ activityCallsOf, drawActivityGroups, drawDeferred, setDrawnOpen, toggleActivityGroup }"));
	Object.assign(g, load<object>("chat-declassify-action.js", "{ isKernelBlockNotice, renderKernelBlockNotice, standingBlockEnd }"));
	Object.assign(g, load<object>("chat-file-changes.js", "{ fileChangesOf, renderFileChangesCard, changesNoticeCovers }"));
	Object.assign(g, load<object>("chat-cards.js", "{ cardsOf, renderChatCards }"));
	Object.assign(g, load<object>("chat-progress.js", "{ isProgressTool, planOf, wrapUpOf, renderPlanList, renderWrapUp, sessionOffersOf, renderSessionOffer, renderReplyClose }"));
	Object.assign(g, load<object>("chat-render-notices.js", "{ renderDeleteNotice, renderLearningNotice, renderReviewNotice }"));
	Object.assign(g, load<object>("chat-turn-flow.js", "{ isSegmentBreak, toolSegmentsOf, renderTurnNow, activitySummaryOf, turnTokenEstimate, placeTurnNow, formatElapsed }"));
	artifacts = load<Artifacts>("chat-render-artifacts.js", "{ _renderAssistantToolArtifacts, _updateActivityOutcome, toolOutcomeOf }");
	Object.assign(g, artifacts);
});

const BRIEF = "How this harness works (not part of the problem): your harness work folder is an empty scratch folder.";
const spawn = (id: string, run: string): ToolEvent[] => [
	{ type: "start", name: "agent_spawn", toolCallId: id, args: { name: "worker " + run, task: BRIEF } },
	{ type: "end", name: "agent_spawn", toolCallId: id, status: "ok", result: `Agent spawned: ${run}\nName: worker ${run}` },
];

describe("a reply that started workers", () => {
	it("shows each as a line in the activity group and draws nothing else for it on the row", () => {
		const body = document.createElement("div");
		artifacts._renderAssistantToolArtifacts(body, { toolEvents: [...spawn("s1", "run-a1"), ...spawn("s2", "run-b2")], notices: [] });
		const group = body.querySelector(".activity-group");
		expect(group).not.toBeNull();
		const outside = [...body.children].filter((el) => el !== group && !group!.contains(el));
		expect(outside.map((el) => el.className)).toEqual([]);
	});

	it("puts no worker control or worker brief on the row outside the folded group", () => {
		const body = document.createElement("div");
		artifacts._renderAssistantToolArtifacts(body, { toolEvents: spawn("s1", "run-a1"), notices: [] });
		expect(body.querySelector('[data-agent-action="cancel"]')).toBeNull();
		const shown = [...body.children].filter((el) => !el.classList.contains("activity-group")).map((el) => el.textContent ?? "").join(" ");
		expect(shown).not.toContain("How this harness works");
	});

	it("loads no script that draws one", () => {
		expect(existsSync(join(here, "../public/js/chat-subagent-cards.js"))).toBe(false);
		expect(readFileSync(join(here, "../public/app.html"), "utf8")).not.toContain("chat-subagent-cards");
	});
});
