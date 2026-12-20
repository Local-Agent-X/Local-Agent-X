// @vitest-environment happy-dom
//
// The Voice control in a personal agent's settings (personal-agent-voice.js):
// it offers the user's clones and the Kokoro voices, shows the saved one, and
// sends nothing until its list has loaded, so a list that never came cannot
// clear the agent's voice.
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");
const w = window as unknown as Record<string, any>;

type Voice = { picker: (agent: { voice?: string }) => HTMLSelectElement; read: (s: HTMLSelectElement) => string | undefined; ofChat: (chatId: string) => string };

function load(routes: Record<string, unknown>): Voice {
	w.apiFetch = vi.fn(async (path: string) => (path in routes ? { ok: true, json: async () => routes[path] } : { ok: false, json: async () => ({}) }));
	return new Function(src("personal-agent-voice.js") + "\nreturn laxAgentVoice;")() as Voice;
}

async function settle() { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); }

const ROUTES = {
	"/api/voice/tier4/voices": { default: "am_michael", voices: [{ id: "jf_alpha", name: "alpha", language: "ja", gender: "female" }, { id: "bf_emma", name: "emma", language: "en-GB", gender: "female" }] },
	"/api/voices/voxcpm": { clones: [{ id: "optimus", name: "Optimus" }] },
};

describe("an agent's Voice control", () => {
	it("offers the user's voice, their clones, then Kokoro voices English first, with the saved one chosen", async () => {
		const voice = load(ROUTES);
		const select = voice.picker({ voice: "bf_emma" });
		expect(voice.read(select)).toBeUndefined();
		await settle();
		expect([...select.options].map((o) => o.value)).toEqual(["", "vx:optimus", "bf_emma", "jf_alpha"]);
		expect(select.value).toBe("bf_emma");
		expect(voice.read(select)).toBe("bf_emma");
		select.value = "";
		expect(voice.read(select)).toBe("");
	});

	it("keeps a saved voice no longer offered, marked, until the user changes it", async () => {
		const voice = load(ROUTES);
		const select = voice.picker({ voice: "vx:gone" });
		await settle();
		expect(select.value).toBe("vx:gone");
		expect(select.selectedOptions[0]!.textContent).toContain("not available now");
	});

	it("still loads with no clone sidecar running", async () => {
		const voice = load({ "/api/voice/tier4/voices": ROUTES["/api/voice/tier4/voices"] });
		const select = voice.picker({});
		await settle();
		expect([...select.options].map((o) => o.value)).toEqual(["", "bf_emma", "jf_alpha"]);
		expect(voice.read(select)).toBe("");
	});

	it("gives a call in an agent's chat that agent's voice, and any other chat none", () => {
		const voice = load(ROUTES);
		w.laxPersonalAgents = { ofChat: (id: string) => (id === "chat-invo" ? { voice: "bf_emma" } : id === "chat-steve" ? {} : null) };
		expect(voice.ofChat("chat-invo")).toBe("bf_emma");
		expect(voice.ofChat("chat-steve")).toBe("");
		expect(voice.ofChat("chat-main")).toBe("");
	});
});
