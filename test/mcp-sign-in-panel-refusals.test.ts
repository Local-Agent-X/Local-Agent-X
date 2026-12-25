// Settings → MCP servers, the sign-in panel: what it does with the server's
// answer. The page's own scripts run in happy-dom over a faked fetch and a
// faked clock, so a reply can be held back while the user does something else.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const script = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8");
const SCRIPTS = ["shared-escape.js", "shared-api.js", "settings-mcp.js", "settings-mcp-signin.js"];

const START = "/api/mcp/servers/sign-in";
const PASTE = "/api/mcp/servers/sign-in/paste";
const SIGN_OUT = "/api/mcp/servers/sign-out";
const STATUS = "/api/mcp/servers/sign-in/status";
const LIST = "/api/mcp/servers";
const PASTED = "http://127.0.0.1:4100/callback?code=c&state=s";
const FINISH = "Finish with this address";

interface Call {
  path: string;
  body: Record<string, unknown> | null;
  reply: (status: number, data: unknown) => Promise<void>;
  fail: (message: string) => Promise<void>;
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

function setup() {
  const window = new Window({ url: "http://127.0.0.1" });
  const doc = window.document;
  doc.body.innerHTML = '<div id="mcp-servers-list"></div>';
  const page = window as unknown as Record<string, unknown>;
  const calls: Call[] = [];
  page.API = "";
  page.AUTH_TOKEN = "test";
  // Starting and listing answer at once; paste, sign-out and status wait for the test.
  page.fetch = (url: string, opts: { body?: string } = {}) => new Promise((resolve, reject) => {
    const call: Call = {
      path: url,
      body: opts.body ? JSON.parse(opts.body) : null,
      reply: (status, data) => { resolve({ ok: status < 400, status, json: async () => data }); return settle(); },
      fail: (message) => { reject(new Error(message)); return settle(); },
    };
    calls.push(call);
    if (url === START) void call.reply(200, { authUrl: "https://auth.example.com/authorize", mode: "browser" });
    if (url === LIST) void call.reply(200, { servers: [] });
  });
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  page.setTimeout = (fn: () => void) => { timers.set(nextTimer, fn); return nextTimer++; };
  page.clearTimeout = (id: number) => { timers.delete(id); };
  page.open = vi.fn();
  const alert = vi.fn();
  page.alert = alert;
  page.confirm = () => true;
  for (const name of SCRIPTS) window.eval(script(name));

  const run = (code: string) => window.eval(code) as Promise<void>;
  const el = <T = HTMLElement>(id: string) => doc.getElementById(id) as unknown as T | null;
  const to = (path: string) => calls.filter((c) => c.path.split("?")[0] === path);
  return {
    alert, run, to,
    /** How many polls are waiting for their next turn. */
    waits: () => timers.size,
    /** Runs the poll that is due; its status request is then held. */
    tick: () => { const [[id, fn]] = [...timers]; timers.delete(id); fn(); return to(STATUS).at(-1)!; },
    open: async (name: string) => { await run(`signInMcpServer('${name}')`); expect(el("mcp-signin-modal")).not.toBeNull(); },
    /** Pastes an address and presses Finish, leaving the reply held. */
    finish: (name: string, address = PASTED) => {
      el<HTMLInputElement>("mcp-signin-paste")!.value = address;
      void run(`pasteMcpSignInAddress('${name}')`);
      return to(PASTE).at(-1)!;
    },
    close: () => run("closeMcpSignInPanel()"),
    panel: () => {
      if (!el("mcp-signin-modal")) return null;
      const state = el("mcp-signin-state")!;
      const button = [...doc.querySelectorAll("#mcp-signin-modal button")].at(-1) as unknown as HTMLButtonElement;
      return {
        title: el("mcp-signin-modal")!.textContent!.match(/Sign in to (\w+)/)![1],
        state: state.textContent,
        bad: state.style.color === "var(--danger)",
        pasted: el<HTMLInputElement>("mcp-signin-paste")!.value,
        finish: button.textContent,
        disabled: button.disabled,
      };
    },
  };
}

const FRESH_B = { title: "beta", state: "Waiting for you to approve…", bad: false, pasted: "", finish: FINISH, disabled: false };

describe("finishing a sign-in with a pasted address", () => {
  it.each([
    ["the server's reason", { error: "That address is not from this sign-in" }, "That address is not from this sign-in"],
    ["a plain sentence when the server gives no reason", {}, "The sign-in could not be finished with that address."],
  ])("a refusal keeps the panel, the pasted text and the wait, and shows %s", async (_what, body, shown) => {
    const p = setup();
    await p.open("alpha");
    await p.finish("alpha").reply(400, body);
    expect(p.panel()).toEqual({ title: "alpha", state: shown, bad: true, pasted: PASTED, finish: FINISH, disabled: false });
    expect(p.waits()).toBe(1);
    expect(p.to(LIST)).toHaveLength(0);
  });

  it("a finished sign-in closes the panel, stops the wait and redraws the list", async () => {
    const p = setup();
    await p.open("alpha");
    const paste = p.finish("alpha");
    expect(paste.body).toEqual({ name: "alpha", url: PASTED });
    await paste.reply(200, { ok: true });
    expect(p.panel()).toBeNull();
    expect(p.waits()).toBe(0);
    expect(p.to(LIST)).toHaveLength(1);
  });

  it("asks for the address when none was pasted", async () => {
    const p = setup();
    await p.open("alpha");
    p.finish("alpha", "  ");
    await settle();
    expect(p.panel()).toMatchObject({ state: "Paste the address first.", bad: true, disabled: false });
    expect(p.to(PASTE)).toHaveLength(0);
  });

  it("shows why the request itself failed, and lets the user try again", async () => {
    const p = setup();
    await p.open("alpha");
    await p.finish("alpha").fail("Failed to fetch");
    expect(p.panel()).toMatchObject({ state: "Failed to fetch", bad: true, pasted: PASTED, finish: FINISH, disabled: false });
    expect(p.waits()).toBe(1);
    await p.finish("alpha").reply(200, { ok: true });
    expect(p.panel()).toBeNull();
  });

  it("a second click while the first is running sends nothing and changes nothing", async () => {
    const p = setup();
    await p.open("alpha");
    const first = p.finish("alpha");
    const working = { title: "alpha", state: "Finishing the sign-in…", bad: false, pasted: PASTED, finish: "Finishing…", disabled: true };
    expect(p.panel()).toEqual(working);
    p.finish("alpha");
    await settle();
    expect(p.to(PASTE)).toHaveLength(1);
    expect(p.panel()).toEqual(working);
    await first.reply(400, { error: "nope" });
    expect(p.panel()).toMatchObject({ state: "nope", finish: FINISH, disabled: false });
    p.finish("alpha");
    expect(p.to(PASTE)).toHaveLength(2);
  });
});

describe("a reply that arrives after its panel is gone", () => {
  it.each([
    ["another server's", "beta", 400, 0],
    ["another server's", "beta", 200, 1],
    ["the same server's newer", "alpha", 400, 0],
    ["the same server's newer", "alpha", 200, 1],
  ])("leaves %s panel (%s) alone on a %i", async (_whose, next, status, redraws) => {
    const p = setup();
    await p.open("alpha");
    const late = p.finish("alpha");
    await p.close();
    await p.open(next);
    await late.reply(status, status === 200 ? { ok: true } : { error: "alpha was refused" });
    expect(p.panel()).toEqual({ ...FRESH_B, title: next });
    expect(p.waits()).toBe(1);
    expect(p.to(LIST)).toHaveLength(redraws);
    expect(p.alert).not.toHaveBeenCalled();
  });

  it("does not free the Finish button of a paste running in the newer panel", async () => {
    const p = setup();
    await p.open("alpha");
    const late = p.finish("alpha");
    await p.close();
    await p.open("beta");
    const running = p.finish("beta");
    await late.reply(400, { error: "alpha was refused" });
    expect(p.panel()).toMatchObject({ title: "beta", state: "Finishing the sign-in…", disabled: true });
    await running.reply(200, { ok: true });
    expect(p.panel()).toBeNull();
  });

  it("with no panel open, a success redraws the list and a refusal shows nothing", async () => {
    const p = setup();
    await p.open("alpha");
    const refused = p.finish("alpha");
    await p.close();
    await refused.reply(400, { error: "alpha was refused" });
    expect(p.to(LIST)).toHaveLength(0);
    await p.open("alpha");
    const done = p.finish("alpha");
    await p.close();
    await done.reply(200, { ok: true });
    expect(p.to(LIST)).toHaveLength(1);
    expect(p.panel()).toBeNull();
    expect(p.alert).not.toHaveBeenCalled();
  });
});

describe("waiting for the browser to finish the sign-in", () => {
  it("closes its own panel when the sign-in is done, and says why when it failed", async () => {
    const p = setup();
    await p.open("alpha");
    await p.tick().reply(200, { status: "waiting" });
    expect(p.waits()).toBe(1);
    await p.tick().reply(200, { status: "done" });
    expect(p.panel()).toBeNull();
    expect(p.to(LIST)).toHaveLength(1);
    await p.open("beta");
    await p.tick().reply(200, { status: "failed", error: "not approved" });
    expect(p.panel()).toMatchObject({ title: "beta", state: "The sign-in did not finish: not approved", bad: true });
    expect(p.waits()).toBe(0);
  });

  it.each([
    ["done", 1],
    ["failed", 0],
    ["waiting", 0],
  ])("a check that answers '%s' after another panel opened leaves that panel and its wait alone", async (status, redraws) => {
    const p = setup();
    await p.open("alpha");
    const late = p.tick();
    await p.open("beta");
    await late.reply(200, { status });
    expect(p.panel()).toEqual(FRESH_B);
    // Only beta's own wait is left, and it asks about beta.
    expect(p.waits()).toBe(1);
    expect(p.tick().path).toBe(`${STATUS}?name=beta`);
    expect(p.to(LIST)).toHaveLength(redraws);
  });

  it("opening another panel ends the older wait", async () => {
    const p = setup();
    await p.open("alpha");
    await p.open("beta");
    expect(p.waits()).toBe(1);
    expect(p.tick().path).toBe(`${STATUS}?name=beta`);
  });
});

describe("signing out", () => {
  it.each([
    ["says why the server refused", 404, { error: 'No remote server named "alpha"' }, ['Failed to sign out: No remote server named "alpha"']],
    ["says so when the refusal has no reason", 400, {}, ["Failed to sign out: no reason given"]],
    ["says nothing when it worked", 200, { ok: true, name: "alpha" }, []],
  ])("%s, and redraws the list", async (_what, status, body, alerts) => {
    const p = setup();
    void p.run("signOutOfMcpServer('alpha')");
    await p.to(SIGN_OUT)[0].reply(status, body);
    expect(p.alert.mock.calls.map(([text]) => text)).toEqual(alerts);
    expect(p.to(LIST)).toHaveLength(1);
  });
});
