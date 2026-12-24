// @vitest-environment happy-dom
//
// The App IDE Revert menu lists the files each turn touched. A file name is
// whatever the agent wrote to disk, and on macOS and Linux it may hold markup,
// so the menu must draw it as text. The row's click handler carries the turn
// and timestamp from the same reply, so those may only reach it as numbers.
//
// Runs the real shared-escape.js and apps-ide-snapshots.js against a stubbed
// snapshots reply, through the same ideRefreshSnapshots the menu opens with.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const source = ["shared-escape.js", "apps-ide-snapshots.js"].map((f) => readFileSync(join(jsDir, f), "utf8")).join("\n");

const MARKUP_NAME = "<img src=x onerror=window.__planted=1>.html";
const PLANTED_ARG = '0);window.__planted=1;("><img src=x onerror=window.__planted=1>';

type Page = Window & { ideRefreshSnapshots: () => Promise<void>; ideRevertSnapshot: unknown; __planted?: number };
const page = window as unknown as Page;

async function drawMenu(snapshots: unknown[]): Promise<HTMLElement> {
	vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => snapshots })));
	new Function("API", "AUTH_TOKEN", "_ideAppId", source)("", "token", "demo");
	await page.ideRefreshSnapshots();
	return document.getElementById("ide-revert-menu") as HTMLElement;
}

// Runs the row's own inline handler the way a click does: its attribute, after
// the HTML parser decoded it, is the handler's script.
function clickRow(row: Element): void {
	new Function(row.getAttribute("onclick") ?? "throw new Error('the row has no click handler')")();
}

describe("the App IDE Revert menu", () => {
	beforeEach(() => {
		delete page.__planted;
		document.body.innerHTML = '<div id="ide-revert-menu"></div>';
	});
	afterEach(() => vi.unstubAllGlobals());

	it("draws a file name that holds markup as text", async () => {
		const menu = await drawMenu([{ turnIdx: 2, ts: 1000, files: [MARKUP_NAME, "a&lt;b.css"] }]);
		expect(menu.querySelectorAll("img, script")).toHaveLength(0);
		expect(menu.querySelector(".ide-revert-item-files")?.textContent).toBe(`edited ${MARKUP_NAME}, a&lt;b.css`);
	});

	it("lets no script or element in through the turn or the timestamp", async () => {
		const menu = await drawMenu([
			{ turnIdx: PLANTED_ARG, ts: 1000, files: ["index.html"] },
			{ turnIdx: 1, ts: PLANTED_ARG, files: ["index.html"] },
		]);
		const revert = vi.fn();
		page.ideRevertSnapshot = revert;
		const rows = [...menu.querySelectorAll(".ide-revert-item")];
		expect(rows).toHaveLength(2);
		expect(menu.querySelectorAll("img, script")).toHaveLength(0);
		rows.forEach(clickRow);
		expect(page.__planted).toBeUndefined();
		expect(revert.mock.calls.flat().every((arg) => typeof arg === "number")).toBe(true);
	});

	it("reverts to the clicked row's turn and timestamp, turn 0 included", async () => {
		const menu = await drawMenu([
			{ turnIdx: 7, ts: 1766500000123, files: [MARKUP_NAME] },
			{ turnIdx: 0, ts: 1766400000456, files: ["a", "b", "c", "d"] },
		]);
		const revert = vi.fn();
		page.ideRevertSnapshot = revert;
		const rows = [...menu.querySelectorAll(".ide-revert-item")];
		expect(rows[1].textContent).toContain("Turn 0 ");
		expect(rows[1].textContent).toContain("edited a, b, c +1");
		rows.forEach(clickRow);
		expect(revert.mock.calls).toEqual([[7, 1766500000123], [0, 1766400000456]]);
	});
});
