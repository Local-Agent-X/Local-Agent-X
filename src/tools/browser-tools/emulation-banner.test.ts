/**
 * F3(b) — "the op ends emulated" has to have an answer.
 *
 * The profile is a process-lifetime Map and nothing in the chat/session
 * lifecycle clears it, so a 76-turn operation that ends while emulating leaves
 * the chat emulated and the user's next message drives the headless phone
 * context while their visible window does nothing. The route line is logger
 * output; the model never sees it. So the model is told at the moment of use,
 * on every browser action.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { emulationBanner, withEmulationNotice } from "./emulation-banner.js";
import { blocked } from "../result-helpers.js";
import { capWithSpill } from "../result-spill.js";
import { DEFAULT_MAX_RESULT_CHARS, MIN_RESULT_CAP_CHARS } from "../../context-manager/tool-result-cap.js";
import {
	EMULATION_PRESETS,
	setSessionEmulation,
	_resetSessionEmulationForTest,
} from "../../browser/emulation.js";

const SESSION = "chat-banner";

beforeEach(() => { _resetSessionEmulationForTest(); });
afterEach(() => { _resetSessionEmulationForTest(); });

describe("emulationBanner", () => {
	it("says nothing when the session is not emulating", () => {
		expect(emulationBanner(SESSION, "snapshot")).toBeNull();
	});

	it("tells the model it is not reading the user's window, and how to go back", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const banner = emulationBanner(SESSION, "snapshot");
		expect(banner).toContain("not the browser window the user is looking at");
		// No viewport numbers: it rides above layout_report's measured geometry.
		expect(banner).not.toMatch(/390x844|isMobile|hasTouch|User-Agent/);
		expect(banner).toContain("does not list the user's tabs");
		expect(banner).toContain('device:"desktop"');
	});

	it("fires on EVERY action, so a stale turn-start notice cannot be relied on", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.android);
		for (const action of ["navigate", "screenshot", "layout_report", "tabs", "evaluate"]) {
			expect(emulationBanner(SESSION, action)).not.toBeNull();
		}
	});

	it("is silent for `emulate` itself — its own result already says all of it", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		expect(emulationBanner(SESSION, "emulate")).toBeNull();
	});
});

// Twelve of the 33 browser errors in the 2026-12-11 scoreboard run opened with
// the banner, so the repeat-failure check counted three different errors as
// one and quoted the banner back to the model as "the failure".
describe("withEmulationNotice", () => {
	const err = (content: string) => ({ content, isError: true });

	it("leads a reading with the banner", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const banner = emulationBanner(SESSION, "snapshot")!;
		expect(withEmulationNotice(SESSION, "snapshot", { content: "[1] button Shake" }).content).toBe(`${banner}\n\n[1] button Shake`);
	});

	it("keeps a failure's own first line first, then the banner", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const banner = emulationBanner(SESSION, "evaluate")!;
		const out = withEmulationNotice(SESSION, "evaluate", err("Browser error: page.evaluate: ReferenceError: cup is not defined"));
		expect(out.isError).toBe(true);
		expect(out.content).toBe(`Browser error: page.evaluate: ReferenceError: cup is not defined\n\n${banner}`);
		const refused = withEmulationNotice(SESSION, "click", blocked("Ref [13] not found", { recovery: "take a fresh observation", layer: "unknown" }));
		expect(refused.content.startsWith("Ref [13] not found")).toBe(true);
		expect(refused.content).toContain(banner);
	});

	it("two different failures no longer open with the same text", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const head = (c: string) => withEmulationNotice(SESSION, "evaluate", err(c)).content.slice(0, 200);
		expect(head("Blocked: script contains restricted pattern (\\beval\\s*\\()")).not.toBe(head("Browser error: evaluate exceeded 12000ms"));
	});

	it("a page reading under an error still has the banner above it", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const banner = emulationBanner(SESSION, "click")!;
		const out = withEmulationNotice(SESSION, "click", err("Browser timeout (page may still be loading). Current page state:\n\n[1] link Home")).content;
		expect(out).toBe(`Browser timeout (page may still be loading). Current page state:\n\n${banner}\n\n[1] link Home`);
	});

	it("changes nothing when the session is not emulating, or for emulate itself", () => {
		const failed = err("Browser error: x");
		expect(withEmulationNotice(SESSION, "evaluate", failed)).toBe(failed);
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		expect(withEmulationNotice(SESSION, "emulate", failed)).toBe(failed);
	});

	// A failure whose first line was longer than the size budget went out with
	// no banner at all: the banner sat behind that line and was cut off with it.
	it("a failure with a first line longer than the size budget still carries the banner", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const banner = emulationBanner(SESSION, "evaluate")!;
		for (const line of [`Browser error: ${"a".repeat(60_000)}`, `Browser error: ${"token ".repeat(12_000)}`]) {
			const out = withEmulationNotice(SESSION, "evaluate", err(line)).content;
			expect(capWithSpill(out, MIN_RESULT_CAP_CHARS)).toContain(banner);
			expect(capWithSpill(out, DEFAULT_MAX_RESULT_CHARS)).toContain(banner);
			// The failure's own text is all there, in one piece.
			expect(out).toContain(line);
		}
	});

	it("moves no page reading and no later line ahead of the banner", () => {
		setSessionEmulation(SESSION, EMULATION_PRESETS.iphone);
		const banner = emulationBanner(SESSION, "click")!;
		const out = withEmulationNotice(SESSION, "click", err("Browser timeout. Current page state:\n[1] textbox Card number 4111\n[2] link Home")).content;
		expect(out.slice(0, out.indexOf(banner))).toBe("Browser timeout. Current page state:\n\n");
		expect(out.indexOf(banner)).toBeLessThan(out.indexOf("[1] textbox"));
	});
});
