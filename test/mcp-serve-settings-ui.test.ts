// Settings → Tools & Integrations: "This machine as an MCP server" and "Add
// another Agent X", as the page draws them: the real tab markup from
// app.html and the real scripts, with GET /api/mcp-serve and its posts faked
// in the shapes src/routes/mcp-serve.ts answers. What a caller chose or sent
// is escaped, Allow carries the code the screen showed, an app's card carries
// the warning that what LAX sends it leaves its protections, and every
// change goes to the route that owns it.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { localAppCard } from "../src/mcp-serve/app-requests.js";

const html = readFileSync(join(process.cwd(), "public", "app.html"), "utf-8");
const tab = html.slice(html.indexOf('<div id="stab-integrations"'), html.indexOf("<!-- Agent Sync -->"));
const script = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8");

const PEER_ID = "peer_1";
const XSS = '<img src=x onerror="window.__pwned=1">';

function baseStatus(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    serving: { enabled: true, port: 7017, homeNetwork: true, lanPort: 7018, listening: { loopback: 7017, homeNetwork: 7018 } },
    thisMachine: "Den PC",
    systemPrompt: "Windows may ask whether to allow Local Agent X on your networks.",
    pin: "AB:CD",
    peers: [{ id: PEER_ID, kind: "machine", name: `Office ${XSS}`, createdAt: "2026-12-01T00:00:00.000Z", turnsPerDay: 200, turnsToday: 0, threads: 3, threadLimit: 50, refusals: { rate_limited: 2 } }],
    pairing: { open: false },
    appRequests: [],
    machines: [],
    machinePairings: [],
    ...over,
  };
}

async function setup(status: Record<string, unknown>, threads: unknown[] = [], answers: Record<string, unknown> = {}) {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = tab;
  const runtime = window as unknown as Record<string, unknown>;
  const state = { status };
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  runtime.apiJson = vi.fn(async (path: string) => {
    if (path === "/api/mcp-serve") return JSON.parse(JSON.stringify(state.status));
    if (path === "/api/mcp-serve/activity") return { threads };
    return {};
  });
  runtime.apiPost = vi.fn(async (path: string, body: Record<string, unknown>) => {
    posted.push({ path, body });
    return answers[path] ?? { ok: true };
  });
  runtime.esc = (value: unknown) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  runtime.confirm = vi.fn(() => true);
  runtime.chats = [];
  runtime.selectChat = vi.fn();
  runtime.closeSettings = vi.fn();
  for (const name of ["settings-mcp-serve.js", "settings-mcp-peer.js"]) window.eval(script(name));
  await (window.eval("loadMcpServe()") as Promise<void>);
  const doc = window.document;
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
  const click = async (el: Element | null) => {
    expect(el).not.toBeNull();
    (el as unknown as HTMLElement).click();
    await settle();
  };
  const panel = doc.getElementById("mcp-serve-panel") as unknown as HTMLElement;
  const add = doc.getElementById("mcp-peer-add-body") as unknown as HTMLElement;
  return { window, doc, panel, add, posted, state, click, settle, runtime };
}

describe("This machine as an MCP server", () => {
  it("shows serving, the home network with what the system may ask, this machine's name and each caller, every caller's word escaped", async () => {
    const { panel, window } = await setup(baseStatus());
    expect(panel.textContent).toContain("127.0.0.1:7017");
    expect(panel.textContent).toContain("Windows may ask");
    expect(panel.textContent).toContain("Den PC");
    expect(panel.querySelector("img")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    const caller = panel.querySelector(`[data-serve-peer="${PEER_ID}"]`)!;
    expect(caller.querySelector("strong")!.textContent).toBe(`Office ${XSS}`);
    expect(caller.textContent).toContain("Another Agent X");
    expect(caller.textContent).toContain("Turns today: 0 of 200");
    expect(caller.textContent).toContain("3 of 50");
    expect(caller.textContent).toContain("rate limited 2");
  });

  it("serving and the home network are switched by the owner's route; a refusal is shown and the switch redrawn from the status", async () => {
    const { panel, posted, settle, doc } = await setup(baseStatus(), [], { "/api/mcp-serve/owner/serving": { error: "Port 7017 is one Local Agent X itself uses; pick another" } });
    const home = panel.querySelector('[data-serve-switch="homeNetwork"]') as unknown as HTMLInputElement;
    home.checked = false;
    home.dispatchEvent(new (doc.defaultView as unknown as typeof globalThis).Event("change", { bubbles: true }));
    await settle();
    expect(posted).toEqual([{ path: "/api/mcp-serve/owner/serving", body: { homeNetwork: false } }]);
    expect(doc.getElementById("mcp-serve-msg")!.textContent).toContain("pick another");
    expect((doc.querySelector('[data-serve-switch="homeNetwork"]') as unknown as HTMLInputElement).checked).toBe(true);
  });

  it("Pair opens the window; with the code showing, Allow carries the name and the code the screen showed, Deny closes it", async () => {
    const closed = await setup(baseStatus());
    await closed.click(closed.panel.querySelector('[data-serve-act="pair"]'));
    expect(closed.posted[0]).toEqual({ path: "/api/mcp-serve/pairing/open", body: {} });

    const { panel, posted, click } = await setup(baseStatus({ pairing: { open: false, attempt: { callerName: `Lap ${XSS}`, state: "compare-codes", code: "123 456", deadline: 1 } } }));
    expect(panel.querySelector(".mcp-serve-code")!.textContent).toBe("123 456");
    expect(panel.querySelector("img")).toBeNull();
    (panel.querySelector("#mcp-serve-pair-name") as unknown as HTMLInputElement).value = "Laptop";
    await click(panel.querySelector('[data-serve-act="allow"]'));
    expect(posted[0]).toEqual({ path: "/api/mcp-serve/owner/pairing/allow", body: { name: "Laptop", code: "123 456" } });
    await click(panel.querySelector('[data-serve-act="deny"]'));
    expect(posted[1]).toEqual({ path: "/api/mcp-serve/pairing/close", body: {} });
  });

  it("Pair waits for serving and the home network", async () => {
    const { panel } = await setup(baseStatus({ serving: { enabled: true, port: 7017, homeNetwork: false, lanPort: 7018, listening: { loopback: 7017, homeNetwork: null } } }));
    expect((panel.querySelector('[data-serve-act="pair"]') as unknown as HTMLButtonElement).disabled).toBe(true);
  });

  it("an app on this computer asking to connect shows its card, which says what LAX sends it leaves LAX's protections, with Approve and Decline", async () => {
    const card = localAppCard(`Hub ${XSS}`);
    const { panel, posted, click } = await setup(baseStatus({ appRequests: [{ id: "req1", name: `Hub ${XSS}`, requestedAt: 1, expiresAt: 2, card }] }));
    const row = panel.querySelector('[data-serve-app="req1"]')!;
    expect(row.querySelector("p")!.textContent).toBe(card);
    expect(row.textContent).toContain("leaves Agent X's protections");
    expect(panel.querySelector("img")).toBeNull();
    (row.querySelector("[data-serve-app-name]") as unknown as HTMLInputElement).value = "Staff Hub";
    await click(row.querySelector('[data-serve-act="approve"]'));
    expect(posted[0]).toEqual({ path: "/api/mcp-serve/owner/apps/approve", body: { id: "req1", name: "Staff Hub" } });
    await click(panel.querySelector('[data-serve-app="req1"] [data-serve-act="decline"]'));
    expect(posted[1]).toEqual({ path: "/api/mcp-serve/apps/decline", body: { id: "req1" } });
  });

  it("an app that only watches says so, with no turns to set, and its request shows the watch card", async () => {
    const card = localAppCard("Agent City", "watch");
    const { panel } = await setup(baseStatus({
      peers: [
        { id: "p_ask", kind: "local-app", name: "Staff Hub", turnsPerDay: 200, turnsToday: 1, threads: 1, threadLimit: 50, refusals: {} },
        { id: "p_watch", kind: "local-app", name: "Wall screen", access: "watch", turnsPerDay: 200, turnsToday: 0, threads: 0, threadLimit: 50, refusals: {} },
      ],
      appRequests: [{ id: "req2", name: "Agent City", access: "watch", requestedAt: 1, expiresAt: 2, card }],
    }));
    const asks = panel.querySelector('[data-serve-peer="p_ask"]')!;
    const watches = panel.querySelector('[data-serve-peer="p_watch"]')!;
    expect(asks.textContent).toContain("Can ask your agent to do things");
    expect(watches.textContent).toContain("Only watches");
    expect(watches.textContent).not.toContain("Turns");
    expect(watches.querySelector("[data-serve-limit]")).toBeNull();
    expect(watches.querySelector('[data-serve-act="revoke"]')).not.toBeNull();
    expect(panel.querySelector('[data-serve-app="req2"] p')!.textContent).toBe(card);
  });

  it("a caller's turns a day are changed and it is revoked from its row, after the owner confirms", async () => {
    const { panel, posted, click, runtime } = await setup(baseStatus());
    (panel.querySelector("[data-serve-limit]") as unknown as HTMLInputElement).value = "40";
    await click(panel.querySelector('[data-serve-act="limit"]'));
    expect(posted[0]).toEqual({ path: "/api/mcp-serve/owner/peers/limit", body: { id: PEER_ID, turnsPerDay: 40 } });
    (runtime.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    await click(panel.querySelector('[data-serve-act="revoke"]'));
    expect(posted).toHaveLength(1);
    await click(panel.querySelector('[data-serve-act="revoke"]'));
    expect(posted[1]).toEqual({ path: "/api/mcp-serve/peers/revoke", body: { id: PEER_ID } });
  });

  it("the activity lists each thread with who used it, and Open opens it by id, also one off the chat list", async () => {
    const threads = [
      { peerId: PEER_ID, thread: `inv ${XSS}`, sessionId: "peer-aaaaaaaaaaaa-inv", turns: 3, lastAt: "2026-12-02T10:00:00.000Z", lastOutcome: "done", listed: false },
      { peerId: "gone", thread: "old", sessionId: "peer-bbbbbbbbbbbb-old", turns: 1, lastAt: "2026-12-01T10:00:00.000Z", listed: true },
    ];
    const { panel, click, runtime } = await setup(baseStatus(), threads);
    const rows = [...panel.querySelectorAll(".mcp-serve-thread")];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(".mcp-serve-thread-name")!.textContent).toBe(`inv ${XSS}`);
    expect(rows[0].textContent).toContain("off your chat list");
    expect(rows[1].textContent).toContain("a removed caller");
    expect(panel.querySelector("img")).toBeNull();
    await click(rows[0].querySelector("[data-serve-open]"));
    expect(runtime.selectChat).toHaveBeenCalledWith("peer-aaaaaaaaaaaa-inv");
    expect((runtime.chats as Array<Record<string, unknown>>)[0]).toMatchObject({ id: "peer-aaaaaaaaaaaa-inv", title: `Office ${XSS}: inv ${XSS}`, _needsHydrate: true });
  });
});

describe("Add another Agent X", () => {
  it("pairs by address, shows the code to compare, confirms it, and keeps what was typed across a redraw", async () => {
    const { add, posted, click } = await setup(baseStatus());
    expect((add.querySelector("#mcp-peer-myname") as unknown as HTMLInputElement).value).toBe("Den PC");
    (add.querySelector("#mcp-peer-address") as unknown as HTMLInputElement).value = "192.168.1.20";
    (add.querySelector("#mcp-peer-name") as unknown as HTMLInputElement).value = "office-pc";
    await click(add.querySelector('[data-peer-act="pair"]'));
    expect(posted[0]).toEqual({ path: "/api/mcp-serve/owner/machines/pair", body: { address: "192.168.1.20", name: "office-pc", myName: "Den PC" } });
    expect((add.querySelector("#mcp-peer-address") as unknown as HTMLInputElement).value).toBe("192.168.1.20");
  });

  it("with a pairing to confirm it shows the code and confirms or cancels it; a refusal shows in its own line", async () => {
    const pairing = { id: "pp1", serverName: "office-pc", url: "https://192.168.1.20:7018/mcp", pin: "AB", code: "654 321", state: "confirm", deadline: 1 };
    const { add, posted, click, doc } = await setup(baseStatus({ machinePairings: [pairing] }), [], { "/api/mcp-serve/owner/machines/confirm": { error: "No pairing with that id is waiting for you to confirm" } });
    expect(add.querySelector(".mcp-serve-code")!.textContent).toBe("654 321");
    await click(add.querySelector('[data-peer-act="confirm"]'));
    expect(posted[0]).toEqual({ path: "/api/mcp-serve/owner/machines/confirm", body: { id: "pp1" } });
    expect(doc.getElementById("mcp-peer-msg")!.textContent).toContain("No pairing with that id");
    expect(doc.getElementById("mcp-serve-msg")!.textContent).toBe("");
    await click(add.querySelector('[data-peer-act="cancel"]'));
    expect(posted[1]).toEqual({ path: "/api/mcp-serve/machines/cancel", body: { id: "pp1" } });
  });

  it("a paired machine takes a new address and can be forgotten", async () => {
    const { add, posted, click } = await setup(baseStatus({ machines: [{ server: "office-pc", url: "https://192.168.1.20:7018/mcp", tlsPin: "AB", connected: true }] }));
    const card = add.querySelector('[data-peer-machine="office-pc"]')!;
    (card.querySelector("[data-peer-address]") as unknown as HTMLInputElement).value = "192.168.1.21";
    await click(card.querySelector('[data-peer-act="move"]'));
    expect(posted[0]).toEqual({ path: "/api/mcp-serve/owner/machines/address", body: { server: "office-pc", address: "192.168.1.21" } });
    await click(add.querySelector('[data-peer-machine="office-pc"] [data-peer-act="forget"]'));
    expect(posted[1]).toEqual({ path: "/api/mcp-serve/machines/forget", body: { server: "office-pc" } });
  });
});
