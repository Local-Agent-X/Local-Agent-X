/**
 * A tab a page opened from one of the agent's in-app views (the desktop hosts
 * it as agent view `view-<session>-shared-pN`, browser-views.ts) joins that
 * session's tabs: the push adds it, and a `tabs` listing adds one whose push
 * never arrived. Before, such an open was a popup window over the app that the
 * agent could not list or drive (TurboTax, 2026-12-02).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./bridge-client.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./bridge-client.js")>();
	return { ...actual, browserLifecycle: vi.fn() };
});

import { browserLifecycle, type BrowserViewInfo } from "./bridge-client.js";
import { handleAgentTabOpened, setAgentTabOpenedHandler } from "./bridge-perception.js";
import { openerOf } from "./payment-memory.js";
import { mergeTabs } from "./in-app-tab-merge.js";
import { TabList } from "./in-app-tabs.js";
import { agentBaseViewId, sessionIdFromViewId } from "../desktop-contract/browser-view-ids.js";

const FIRST = "view-chat-tax-shared";

function agentView(viewId: string): BrowserViewInfo {
	return { viewId, partition: "persist:lax-shared", url: "https://tax.example/docs", title: "Docs", attached: true, agentDriven: true };
}

describe("view ids of site-opened agent tabs", () => {
	it("name their session and base like the server's own -tN tabs", () => {
		for (const id of [FIRST, `${FIRST}-t2`, `${FIRST}-p1`, `${FIRST}-p17`]) {
			expect(sessionIdFromViewId(id)).toBe("chat-tax");
			expect(agentBaseViewId(id)).toBe(FIRST);
		}
	});

	it("name nothing for a user view or a malformed id", () => {
		for (const id of ["user-3", "home-chat-tax", "view--shared", "view-chat-tax-shared-x1", 42]) {
			expect(sessionIdFromViewId(id)).toBeUndefined();
		}
	});
});

describe("TabList.adoptSiteOpened", () => {
	let list: TabList;
	beforeEach(() => {
		list = new TabList(FIRST);
		list.active.created = true;
	});

	it("tracks the tab as owned and live, and makes it active when the active tab opened it", () => {
		const tab = list.adoptSiteOpened(`${FIRST}-p1`, FIRST)!;
		expect(tab).toMatchObject({ viewId: `${FIRST}-p1`, owned: true, created: true });
		expect(list.active).toBe(tab);
	});

	it("leaves the agent where it is when a background tab opened it", () => {
		const second = list.openOwned();
		list.setActive(list.all()[0]);
		list.adoptSiteOpened(`${FIRST}-p1`, second.viewId);
		expect(list.active.viewId).toBe(FIRST);
		expect(list.has(`${FIRST}-p1`)).toBe(true);
	});

	it("ignores another session's tab, its own first view, and a repeat", () => {
		expect(list.adoptSiteOpened("view-chat-other-shared-p1", FIRST)).toBeNull();
		expect(list.adoptSiteOpened(FIRST, FIRST)).toBeNull();
		list.adoptSiteOpened(`${FIRST}-p1`, FIRST);
		expect(list.adoptSiteOpened(`${FIRST}-p1`, FIRST)).toBeNull();
		expect(list.all()).toHaveLength(2);
	});
});

describe("a `tabs` listing whose push never arrived", () => {
	afterEach(() => vi.clearAllMocks());

	it("adds the session's site-opened tab, without moving the agent off its tab", async () => {
		const list = new TabList(FIRST);
		list.active.created = true;
		vi.mocked(browserLifecycle).mockResolvedValue({ views: [agentView(FIRST), agentView(`${FIRST}-p4`), agentView("view-chat-other-shared-p1")] });
		const merged = await mergeTabs(list, "chat-tax");
		expect(merged.map((m) => (m.kind === "own" ? m.tab.viewId : m.view.viewId))).toEqual([FIRST, `${FIRST}-p4`]);
		expect(list.active.viewId).toBe(FIRST);
	});
});

describe("the desktop push", () => {
	afterEach(() => setAgentTabOpenedHandler(null));

	it("reaches the handler with both ids, and a malformed one does not", () => {
		const seen: Array<[string, string]> = [];
		setAgentTabOpenedHandler((viewId, opener) => seen.push([viewId, opener]));
		handleAgentTabOpened({ viewId: `${FIRST}-p1`, openerViewId: FIRST });
		handleAgentTabOpened({ viewId: "", openerViewId: FIRST });
		handleAgentTabOpened({ viewId: `${FIRST}-p2` });
		expect(seen).toEqual([[`${FIRST}-p1`, FIRST]]);
		// What the payment check follows back to the shop that opened it.
		expect([openerOf(`${FIRST}-p1`), openerOf(`${FIRST}-p2`)]).toEqual([FIRST, undefined]);
	});
});
