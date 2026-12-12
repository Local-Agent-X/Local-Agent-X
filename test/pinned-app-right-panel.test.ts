// @vitest-environment happy-dom
//
// A pinned app opens beside the right panel (#agent-feeds), not over it. The
// panel lives in #page-chat, so the pin frame is in #page-chat too, and on a pin
// route the chat page hosts it (pin-host) in place of the chat, without becoming
// the active page: code that asks "is the chat showing" still hears no.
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
		"renderSidebar", "checkAuth", "syncChatsFromServer", "migrateLegacyLocalStorageProjects", "syncProjectsFromServer",
		"renderChatList", "apiFetch", "esc", "setTimeout", "setInterval",
		`${read("js/app.js")}\nreturn { navigate, setPins: (p) => { _sidebarPins = p; } };`,
	)(
		"token", () => new Promise(noop), () => Promise.resolve(null),
		noop, noop, () => Promise.resolve(), () => Promise.resolve(), noop,
		noop, () => Promise.reject(new Error("offline")), (s: string) => s, noop, noop,
	) as { navigate: (route: string) => void; setPins: (p: unknown) => void };
	api.setPins(pins);
	return api;
}

const el = (id: string) => document.getElementById(id)!;

describe("a pinned app keeps the right panel beside it", () => {
	it("the pin frame sits in the chat page, ahead of the right panel", () => {
		mountShell();
		const pin = el("page-pin");
		expect(pin.parentElement?.id).toBe("page-chat");
		expect(pin.nextElementSibling?.id).toBe("agent-feeds");
		expect(pin.contains(el("pin-iframe"))).toBe(true);
		expect(pin.classList.contains("page")).toBe(false);
	});

	it("a pin route shows the frame in the chat page's place; leaving it gives the page back", () => {
		mountShell();
		const api = loadAppJs([{ name: "Demo", url: "/apps/demo/" }]);
		const chat = el("page-chat");
		const pin = el("page-pin");

		api.navigate("pin:Demo");
		expect(chat.classList.contains("pin-host")).toBe(true);
		expect(chat.classList.contains("active")).toBe(false);
		expect(pin.classList.contains("active")).toBe(true);

		api.navigate("apps");
		expect(chat.classList.contains("pin-host")).toBe(false);
		expect(pin.classList.contains("active")).toBe(false);
		expect(el("page-apps").classList.contains("active")).toBe(true);

		api.navigate("pin:Demo");
		api.navigate("chat");
		expect(chat.classList.contains("pin-host")).toBe(false);
		expect(chat.classList.contains("active")).toBe(true);
	});

	it("an unknown pin leaves the chat page as it was", () => {
		mountShell();
		const api = loadAppJs([]);
		api.navigate("pin:Gone");
		expect(el("page-chat").classList.contains("pin-host")).toBe(false);
	});

	it("the stylesheet shows the hosting chat page and hides only its chat", () => {
		const css = read("css/app.css");
		expect(css).toContain("#page-chat.pin-host{display:flex}");
		expect(css).toContain("#page-chat.pin-host > #chat-tiles{display:none}");
		expect(css).toContain("#page-chat.pin-host > #page-pin.active{display:flex}");
	});
});
