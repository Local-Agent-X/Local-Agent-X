// @vitest-environment happy-dom
//
// The right panel (#agent-feeds) is the window's, not the chat's: it sits in
// #page-row beside every page, so Missions, Agents, Apps and a pinned app keep
// it as the chat does. It used to live inside #page-chat, and opening any
// other page hid it with the chat (2026-12-12). A pinned app is a page in the
// row too, and on a pin route no built-in page is active.
// app.js is evaluated verbatim against app.html's own markup.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, "../public", file), "utf8");

// app.html's body, parsed inert (a template runs no script and loads nothing),
// then moved into the document with every iframe's src left unset.
function mountShell(): void {
	const body = read("app.html").match(/<body[^>]*>([\s\S]*)<\/body>/)?.[1] ?? "";
	const template = document.createElement("template");
	template.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, "");
	document.body.replaceChildren(template.content);
}

function loadAppJs(pins: Array<{ name: string; url: string }>) {
	const noop = () => {};
	const api = new Function(
		"AUTH_TOKEN", "fetch", "agentFrameTargetFor",
		"renderSidebar", "startSidebarOrder", "checkAuth", "syncChatsFromServer", "migrateLegacyLocalStorageProjects", "syncProjectsFromServer",
		"renderChatList", "apiFetch", "esc", "setTimeout", "setInterval",
		`${read("js/app.js")}\nreturn { navigate, setPins: (p) => { _sidebarPins = p; } };`,
	)(
		"token", () => new Promise(noop), () => Promise.resolve(null),
		noop, noop, noop, () => Promise.resolve(), () => Promise.resolve(), noop,
		noop, () => Promise.reject(new Error("offline")), (s: string) => s, noop, noop,
	) as { navigate: (route: string) => void; setPins: (p: unknown) => void };
	api.setPins(pins);
	return api;
}

const el = (id: string) => document.getElementById(id)!;
const PAGES = ["page-chat", "page-missions", "page-apps", "page-agents", "page-projects", "page-pin"];

/** Hidden by markup: an ancestor that is a page, and not the active one. */
function hiddenByAPage(node: HTMLElement): boolean {
	for (let at = node.parentElement; at; at = at.parentElement) {
		if (at.classList.contains("page") && !at.classList.contains("active")) return true;
	}
	return false;
}

describe("the right panel stays beside every page", () => {
	it("every page and the panel are children of #page-row, the panel last", () => {
		mountShell();
		const row = el("page-row");
		for (const id of PAGES) expect(el(id).parentElement).toBe(row);
		expect(el("agent-feeds").parentElement).toBe(row);
		expect(row.lastElementChild?.id).toBe("agent-feeds");
		expect(row.parentElement?.id).toBe("main");
		expect(el("page-pin").contains(el("pin-iframe"))).toBe(true);
	});

	it("each route shows its page alone, and never hides the panel", () => {
		mountShell();
		const api = loadAppJs([{ name: "Demo", url: "/apps/demo/" }]);
		for (const route of ["missions", "agents", "apps", "pin:Demo", "chat"]) {
			api.navigate(route);
			const shown = route.startsWith("pin:") ? "page-pin" : `page-${route}`;
			for (const id of PAGES) expect(el(id).classList.contains("active"), `${route}: ${id}`).toBe(id === shown);
			expect(hiddenByAPage(el("agent-feeds")), route).toBe(false);
		}
	});

	it("an unknown pin shows no pin page", () => {
		mountShell();
		const api = loadAppJs([]);
		api.navigate("pin:Gone");
		expect(el("page-pin").classList.contains("active")).toBe(false);
	});

	it("the stylesheet lays the row out and flips it, and shows an active pin", () => {
		const css = read("css/app.css");
		expect(css).toContain("#page-row{flex:1;display:flex;flex-direction:row;min-width:0;min-height:0}");
		expect(css).toContain("body.sidebar-right #page-row{flex-direction:row-reverse}");
		expect(css).toContain("#page-pin.active{display:flex}");
		expect(css).not.toContain("pin-host");
	});

	it("the browser overlay still shows only the chat page", () => {
		const css = read("css/browser-workspace.css");
		expect(css).toContain("body.browser-chat-overlay-renderer #main > :not(#page-row),");
		expect(css).toContain("body.browser-chat-overlay-renderer #page-row > :not(#page-chat){display:none!important}");
	});
});
