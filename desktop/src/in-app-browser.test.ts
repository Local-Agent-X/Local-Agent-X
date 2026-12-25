/**
 * The co-drive observer hands the app menu's shortcuts back to the user.
 *
 * The agent's typing sets a view's menu shortcuts aside (browser-agent-input.ts)
 * so its unhandled chords cannot act on the user's chat. The user's own next
 * deliberate input in the view must get them back — on macOS that is their
 * Cmd+C / Cmd+V in the page — while the agent's own input echoes must not.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import {
	AGENT_INPUT_ATTRIBUTION_MS,
	armCoDrive,
	humanActedLast,
	isUserActive,
	markAgentAction,
	markAgentInput,
	markHumanNavigation,
	USER_ACTIVE_HOLD_MS,
} from "./in-app-browser";

function fakeView() {
	const handlers = new Map<string, (...args: unknown[]) => void>();
	const menu: boolean[] = [];
	const wc = {
		on: (ev: string, fn: (...args: unknown[]) => void) => { handlers.set(ev, fn); },
		once: () => {},
		isDestroyed: () => false,
		setIgnoreMenuShortcuts: (v: boolean) => { menu.push(v); },
	} as unknown as WebContents;
	const input = (type: string) => handlers.get("input-event")!({}, { type });
	return { wc, menu, input };
}

describe("menu shortcuts after agent typing", () => {
	it("the agent's own input echo keeps them set aside", () => {
		const { wc, menu, input } = fakeView();
		armCoDrive("v-agent-echo", wc);
		markAgentInput("v-agent-echo");
		input("keyDown");
		expect(menu).toEqual([]);
	});

	it("the user's key or click in the view hands them back", () => {
		const { wc, menu, input } = fakeView();
		armCoDrive("v-user-key", wc);
		input("rawKeyDown");
		input("mouseDown");
		expect(menu).toEqual([false, false]);
	});

	it("a hover crossing the view is not the user taking over", () => {
		const { wc, menu, input } = fakeView();
		armCoDrive("v-hover", wc);
		input("mouseMove");
		expect(menu).toEqual([]);
	});
});

/** A page whose events, `destroyed` included, fire when the test says so. */
function fakePage() {
	const wc = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		setIgnoreMenuShortcuts: () => {},
	});
	return {
		wc: wc as unknown as WebContents,
		input: (type: string) => wc.emit("input-event", {}, { type }),
		programmaticNavigation: () => wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, initiator: null }),
		destroyed: () => wc.emit("destroyed"),
	};
}

/** Closing a chat's home tab makes a new view under the same id at once; the
 *  closed page's `destroyed` can arrive after the new one is armed. */
describe("a view closed and made again under the same id", () => {
	beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
	afterEach(() => { vi.useRealTimers(); });

	it("starts with nothing the closed page recorded", () => {
		const a = fakePage();
		armCoDrive("home-fresh", a.wc);
		a.input("mouseDown");
		expect(isUserActive("home-fresh")).toBe(true);
		expect(humanActedLast("home-fresh")).toBe(true);

		armCoDrive("home-fresh", fakePage().wc);
		expect(isUserActive("home-fresh")).toBe(false);
		expect(humanActedLast("home-fresh")).toBe(false);
	});

	it("does not take over the closed page's agent tokens or address-bar mark", () => {
		const a = fakePage();
		armCoDrive("home-marks", a.wc);
		markHumanNavigation("home-marks");
		markAgentInput("home-marks");

		const b = fakePage();
		armCoDrive("home-marks", b.wc);
		b.input("mouseDown"); // no agent input was sent to B: this is the user
		expect(isUserActive("home-marks")).toBe(true);
		vi.advanceTimersByTime(1);
		b.programmaticNavigation(); // nobody typed an address in B: this is the agent
		expect(humanActedLast("home-marks")).toBe(false);
	});

	it("still tells the user from the agent after the closed page's destroyed arrives", () => {
		const a = fakePage();
		const b = fakePage();
		armCoDrive("home-late", a.wc);
		a.input("mouseDown");
		armCoDrive("home-late", b.wc);
		b.input("mouseDown");
		a.destroyed();
		expect(isUserActive("home-late")).toBe(true); // B's state outlived A's teardown
		expect(humanActedLast("home-late")).toBe(true);

		vi.advanceTimersByTime(USER_ACTIVE_HOLD_MS);
		markAgentInput("home-late");
		b.input("mouseDown"); // the agent's own echo
		expect(isUserActive("home-late")).toBe(false);
		expect(humanActedLast("home-late")).toBe(false);

		vi.advanceTimersByTime(AGENT_INPUT_ATTRIBUTION_MS);
		b.input("mouseDown");
		expect(isUserActive("home-late")).toBe(true);
		expect(humanActedLast("home-late")).toBe(true);
	});

	it("is not changed by a late event of the closed page", () => {
		const a = fakePage();
		const b = fakePage();
		armCoDrive("home-stray", a.wc);
		armCoDrive("home-stray", b.wc);
		a.input("mouseDown");
		expect(isUserActive("home-stray")).toBe(false);
		expect(humanActedLast("home-stray")).toBe(false);
	});

	it("works when the closed page's destroyed arrives before the new view is armed", () => {
		const a = fakePage();
		armCoDrive("home-early", a.wc);
		a.input("mouseDown");
		a.destroyed();
		expect(humanActedLast("home-early")).toBe(false);

		const b = fakePage();
		armCoDrive("home-early", b.wc);
		b.input("mouseDown");
		expect(humanActedLast("home-early")).toBe(true);
		vi.advanceTimersByTime(1);
		markAgentAction("home-early");
		expect(humanActedLast("home-early")).toBe(false);
	});

	it("drops its own state when it is destroyed", () => {
		const a = fakePage();
		const b = fakePage();
		armCoDrive("home-gone", a.wc);
		armCoDrive("home-gone", b.wc);
		a.destroyed();
		b.input("mouseDown");
		expect(humanActedLast("home-gone")).toBe(true);
		b.destroyed();
		expect(isUserActive("home-gone")).toBe(false);
		expect(humanActedLast("home-gone")).toBe(false);
	});
});
