// A load the user started in a tab, even one an agent is driving, may open a
// local server; the agent's own loads in that tab may not (Peter, 2026-11-29:
// "my clicks pass", after typing his app's address into the build's tab).
import { beforeEach, describe, expect, it } from "vitest";
import { isUserNavigation, noteUserNavigation, _resetUserNavigationForTest } from "./browser-user-navigation";
import { shouldAllowLocalLoopback, type ViewTrust } from "./browser-loopback-policy";

const AGENT_WC = 2;
const resolve = (id: number): ViewTrust | null => (id === AGENT_WC ? "agent" : null);
const T0 = 1_000_000;

beforeEach(() => _resetUserNavigationForTest());

describe("isUserNavigation", () => {
	it("is the one load the user asked for, in that tab, and its redirect hops", () => {
		noteUserNavigation(AGENT_WC, "http://127.0.0.1:5173/demo/", T0);
		expect(isUserNavigation({ webContentsId: AGENT_WC, url: "http://127.0.0.1:5173/demo/", requestId: 7 }, T0 + 50)).toBe(true);
		// A redirect hop keeps the request id.
		expect(isUserNavigation({ webContentsId: AGENT_WC, url: "http://127.0.0.1:62419/handler", requestId: 7 }, T0 + 60)).toBe(true);
		// The press is used up: the agent's next load in the tab is its own.
		expect(isUserNavigation({ webContentsId: AGENT_WC, url: "http://127.0.0.1:5173/demo/", requestId: 8 }, T0 + 70)).toBe(false);
	});

	it("is not another tab's load, another site's, or a late one", () => {
		noteUserNavigation(AGENT_WC, "http://127.0.0.1:5173/", T0);
		expect(isUserNavigation({ webContentsId: 3, url: "http://127.0.0.1:5173/", requestId: 1 }, T0)).toBe(false);
		expect(isUserNavigation({ webContentsId: AGENT_WC, url: "http://127.0.0.1:8188/", requestId: 2 }, T0)).toBe(false);
		expect(isUserNavigation({ webContentsId: AGENT_WC, url: "http://127.0.0.1:5173/", requestId: 3 }, T0 + 60_000)).toBe(false);
	});
});

describe("the loopback carve-out in an agent's tab", () => {
	const load = (userNavigation: boolean) => shouldAllowLocalLoopback(
		{ url: "http://127.0.0.1:5173/", resourceType: "mainFrame", webContentsId: AGENT_WC, userNavigation }, resolve);

	it("opens a local server the user typed, reloaded or stepped back to", () => {
		expect(load(true)).toBe(true);
	});

	it("keeps the agent's own navigation there strict", () => {
		expect(load(false)).toBe(false);
	});

	it("never opens a reserved port, even for the user", () => {
		expect(shouldAllowLocalLoopback(
			{ url: "http://127.0.0.1:9222/json", resourceType: "mainFrame", webContentsId: AGENT_WC, userNavigation: true },
			resolve, new Set(["9222"]))).toBe(false);
	});
});
