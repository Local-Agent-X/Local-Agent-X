/** open_mockup_editor marks the page, asks the desktop to open it, and ends the turn on its message; or refuses and opens nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const seam = vi.hoisted(() => ({ workspace: "" }));
vi.mock("../../config.js", async (original) => ({ ...(await original<typeof import("../../config.js")>()), workspaceRoot: () => seam.workspace }));

import { collectAskedQuestions } from "../../canonical-loop/turn-loop/ask-user-terminal.js";
import { _resetEnforcedPlanMode, setEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import type { ServerEvent } from "../../types.js";
import { allowedInPlanMode } from "../plan-tools.js";
import { openMockupEditor } from "./mockup-editor-tool.js";

const PAGE = "<!doctype html>\n<html><head><title>Shop</title></head><body><p>Hi</p></body></html>";
let events: ServerEvent[];
const write = (app: string, html: string) => { mkdirSync(join(seam.workspace, "apps", app), { recursive: true }); writeFileSync(join(seam.workspace, "apps", app, "index.html"), html); };
const run = (args: Record<string, unknown> = {}) => openMockupEditor.execute({ app: "shop", message: "Have a look.", _sessionId: "s1", _toolCallId: "tc-1", _callContext: "local", _onEvent: (e: ServerEvent) => events.push(e), ...args });

beforeEach(() => { seam.workspace = mkdtempSync(join(tmpdir(), "lax-mockup-tool-")); events = []; write("shop", PAGE); });
afterEach(() => { _resetEnforcedPlanMode(); rmSync(seam.workspace, { recursive: true, force: true }); });

describe("open_mockup_editor", () => {
	it("marks the page as a mockup once and opens it on the chat", async () => {
		expect((await run()).isError).toBeFalsy();
		expect((await run()).isError).toBeFalsy();
		const saved = readFileSync(join(seam.workspace, "apps", "shop", "index.html"), "utf8");
		expect(saved.match(/name="lax-mockup"/g)).toHaveLength(1);
		expect(saved.replace(/\n<meta name="lax-mockup"[^>]*>/, "")).toBe(PAGE);
		expect(events).toEqual([{ type: "mockup_edit_request", toolCallId: "tc-1", app: "shop" }, { type: "mockup_edit_request", toolCallId: "tc-1", app: "shop" }]);
	});

	it("ends the turn on its message, only when it opened", () => {
		const call = { tool: "open_mockup_editor", args: { app: "shop", message: "Have a look." } } as never;
		const ran = (resultStatus: string) => [{ tool: "open_mockup_editor", resultStatus }] as never;
		expect(collectAskedQuestions([call], ran("ok"))).toEqual([{ text: "Have a look.", drawnByClient: false }]);
		expect(collectAskedQuestions([call], ran("error"))).toEqual([]);
	});

	it.each([
		["a name that is a path", { app: "../shop" }, /not an app name/],
		["no page yet", { app: "nothing" }, /Write the mockup there first/],
		["no message", { message: " " }, /message/],
		["nobody at the screen", { _callContext: "cron" }, /Nobody is at the app/],
		["no chat to open it in", { _onEvent: undefined }, /Nobody is at the app/],
	])("refuses %s", async (_name, args, why) => {
		const r = await run(args);
		expect(r.isError).toBe(true);
		expect(r.content).toMatch(why);
		expect(events).toEqual([]);
	});

	it("refuses a page with a script, and leaves it as it was", async () => {
		write("shop", PAGE.replace("<p>", "<script>1</script><p>"));
		const r = await run();
		expect(r.content).toContain("<script>");
		expect(readFileSync(join(seam.workspace, "apps", "shop", "index.html"), "utf8")).not.toContain("lax-mockup");
		write("shop", PAGE.replace("<p>", "<!-- no <script> here --><p>"));
		expect((await run()).isError).toBeFalsy();
	});

	it("refuses in plan mode, by the mode's own gate and by itself", async () => {
		expect(allowedInPlanMode("open_mockup_editor", { app: "shop" })).toBe(false);
		setEnforcedPlanMode("s1", true);
		expect((await run()).content).toContain("Plan mode");
		expect(events).toEqual([]);
	});
});
