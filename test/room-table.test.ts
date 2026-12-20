// @vitest-environment happy-dom
//
// A room's chat shows everyone in it, as at a meeting: each of the user's
// agents by its picture (agent-face.js) and name, each helper by a face made
// from its name, left of the messages and small in the room's strip. Loaded
// as app.html loads them: room-table.js, then rooms.js, which paints it for
// the open chat.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");
const w = window as unknown as Record<string, any>;

const AGENTS = [
	{ id: "a1", name: "Invo", icon: "🧾", avatar: "v3", chatId: "chat-invo", working: true },
	{ id: "a2", name: "Steve", icon: "🛠️", chatId: "chat-steve" },
	{ id: "a3", name: "Away", icon: "🌴", chatId: "chat-away" },
];
const ROOM = {
	id: "r1", chatId: "chat-room", title: "Shop week", goal: "Ready for Saturday", members: ["a1", "a2"],
	helpers: [{ id: "h1", name: "Label designer", roleId: "designer", job: "Shelf labels", addedAt: 1, runs: 0 }],
	hopLimit: 3, dailyTokenCap: 1000000,
};

function load() {
	document.body.innerHTML = '<aside id="room-table" hidden></aside><div><div id="input-wrapper"></div></div><textarea id="msg-input"></textarea><div id="rooms-list"></div>';
	w.chats = [];
	w.saveChats = vi.fn();
	w.activeChat = { id: "chat-room" };
	w.apiFetch = vi.fn(async () => ({ ok: true, json: async () => ({ rooms: [ROOM] }) }));
	const painted: Array<{ id: string; el: HTMLElement }> = [];
	w.laxAgentFace = { paint: vi.fn((el: HTMLElement, agent: { id: string }) => { painted.push({ id: agent.id, el }); el.classList.add("has-picture"); }) };
	w.laxAgentSettings = { openCard: vi.fn() };
	w.laxPersonalAgents = { list: () => AGENTS, ui: { el: (tag: string, cls?: string, text?: string) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; } } };
	w.laxRoomTable = new Function(src("room-table.js") + "\nreturn laxRoomTable;")();
	w.laxRooms = new Function(src("rooms.js") + "\nreturn laxRooms;")();
	return painted;
}

async function settle() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

describe("a room's chat as a meeting", () => {
	beforeEach(() => vi.restoreAllMocks());

	it("seats every agent in the room by its own face, and every helper by its initials", async () => {
		const painted = load();
		await settle();
		w.laxRooms.renderSection();
		const table = document.getElementById("room-table")!;
		expect(table.hidden).toBe(false);
		const seats = [...table.querySelectorAll(".room-seat")];
		expect(seats.map((s) => s.querySelector(".room-seat-name")!.textContent)).toEqual(["Invo", "Steve", "Label designer"]);
		// Both members drawn by the face painter, the one not in the room never.
		const inTable = painted.filter((p) => table.contains(p.el)).map((p) => p.id);
		expect(inTable).toEqual(["a1", "a2"]);
		const helperFace = seats[2]!.querySelector(".room-seat-face")!;
		expect(helperFace.textContent).toBe("LD");
		expect(helperFace.classList.contains("room-face-initials")).toBe(true);
	});

	it("marks who is working, and an agent's seat opens its settings", async () => {
		load();
		await settle();
		w.laxRooms.renderSection();
		const seats = [...document.querySelectorAll<HTMLElement>("#room-table .room-seat")];
		expect(seats[0]!.classList.contains("working")).toBe(true);
		expect(seats[0]!.querySelector(".room-seat-role")!.textContent).toBe("Working…");
		expect(seats[1]!.classList.contains("working")).toBe(false);
		seats[1]!.click();
		expect(w.laxAgentSettings.openCard).toHaveBeenCalledWith(AGENTS[1]);
		expect(seats[2]!.tagName).toBe("DIV");
	});

	it("shows the same faces small in the room's strip", async () => {
		const painted = load();
		await settle();
		w.laxRooms.renderSection();
		const strip = document.querySelector("#room-strip .room-strip-faces")!;
		expect(strip.querySelectorAll(".room-strip-face")).toHaveLength(3);
		expect(painted.filter((p) => strip.contains(p.el)).map((p) => p.id)).toEqual(["a1", "a2"]);
	});

	it("empties and hides the seats in a chat that is not a room", async () => {
		load();
		await settle();
		w.laxRooms.renderSection();
		w.activeChat = { id: "chat-invo" };
		w.laxRooms.renderSection();
		const table = document.getElementById("room-table")!;
		expect(table.hidden).toBe(true);
		expect(table.children).toHaveLength(0);
	});

	it("makes a helper's initials from its name", () => {
		load();
		expect(w.laxRoomTable.initials("Researcher")).toBe("RE");
		expect(w.laxRoomTable.initials("label designer")).toBe("LD");
	});
});
