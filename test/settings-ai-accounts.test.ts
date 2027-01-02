// @vitest-environment happy-dom
//
// The Claude, ChatGPT and Grok sign-ins are on Settings → AI & Models, where
// the user looks for them (2027-01-02: they were on Account, and the owner
// found no way to connect or disconnect one). The real markup from app.html and
// the real scripts; only the server's answers are made up.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { settingsTabsIn } from "../src/manifest-generator/app-page.js";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (path: string): string => readFileSync(join(publicDir, path), "utf8");
const appHtml = read("app.html");

const ACCOUNTS = [
  { name: "Claude", status: "/api/auth/anthropic/status", badge: "anthropic-auth-status", signIn: "btn-anthropic-cli-login", disconnect: "btn-anthropic-disconnect", others: ["anthropic-cli-login-status", "anthropic-setup-token", "btn-anthropic-save-token", "btn-anthropic-cli-login-cancel"], offersAgain: true },
  { name: "ChatGPT", status: "/api/auth/status", badge: "auth-status", signIn: "btn-login", disconnect: "btn-disconnect", others: ["openai-sign-in-paste"], offersAgain: false },
  { name: "Grok", status: "/api/auth/xai/status", badge: "xai-auth-status", signIn: "btn-xai-login", disconnect: "btn-xai-disconnect", others: ["xai-open-fallback", "xai-manual-code", "xai-manual-status"], offersAgain: false },
] as const;

const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const isShown = (id: string): boolean => {
  for (let at: HTMLElement | null = el(id); at; at = at.parentElement) if (at.style.display === "none") return false;
  return true;
};

let answer: Record<string, unknown>;
const asked = vi.fn(async (path: string) => (ACCOUNTS.some((a) => a.status === path) ? answer : {}));

const posted = vi.fn(async (_path: string, _body: unknown): Promise<Record<string, unknown>> => ({ ok: true }));
const confirmed = vi.fn((_words: string) => true);

interface Page { doAnthropicDisconnect(): Promise<void>; doDisconnect(): Promise<void>; doXaiDisconnect(): Promise<void>; switchTab(id: string): void; applyLocalOnlyUi(on: boolean): void }

/** The page's scripts in one scope; what they call from other files does nothing. */
function load(): Page {
  const page: Record<string, unknown> = { apiJson: asked, apiPost: posted, confirm: confirmed, esc: (s: unknown) => String(s ?? "") };
  const elsewhere = new Proxy(page, {
    has: (_, name) => typeof name === "string" && (name in page || !(name in globalThis)),
    get: (_, name) => (name === Symbol.unscopables ? undefined : name in page ? page[name as string] : () => new Promise(() => {})),
  });
  const source = ["settings-anthropic.js", "settings-xai.js", "settings-tool-policy.js", "settings.js"].map((file) => read(`js/${file}`)).join("\n");
  return new Function("elsewhere", `with (elsewhere) {\n${source}\nreturn { switchTab, applyLocalOnlyUi, doAnthropicDisconnect, doDisconnect, doXaiDisconnect };\n}`)(elsewhere) as Page;
}

const openAiTab = async (): Promise<Page> => {
  const page = load();
  page.switchTab("ai");
  await new Promise((done) => setTimeout(done, 0));
  return page;
};

beforeEach(() => {
  asked.mockClear();
  posted.mockClear();
  confirmed.mockClear();
  answer = { authenticated: false, method: "none" };
  const from = appHtml.indexOf('<div id="settings-modal-overlay"');
  document.body.innerHTML = appHtml.slice(from, appHtml.indexOf('<div id="stab-usage"', from));
});

describe("where the sign-in cards are", () => {
  it.each(ACCOUNTS)("$name is on AI & Models once, and not on Account", ({ badge, signIn, disconnect, others }) => {
    for (const id of [badge, signIn, disconnect, ...others]) {
      expect(appHtml.split(`id="${id}"`).length - 1, id).toBe(1);
      expect(el("stab-ai").querySelector(`#${id}`), id).not.toBeNull();
      expect(el("stab-general").querySelector(`#${id}`), id).toBeNull();
    }
  });

  it("is one group at the top, above the provider and model", () => {
    const first = el("stab-ai").firstElementChild as HTMLElement;
    expect(first.querySelectorAll(".ai-account")).toHaveLength(ACCOUNTS.length);
    for (const { signIn } of ACCOUNTS) expect(el(signIn).closest(".section-card")).toBe(first);
    expect(first.querySelector("#cfg-provider")).toBeNull();
  });

  it("names each card plainly, and folds where the sign-in is stored away", () => {
    const cards = [...document.querySelectorAll(".ai-account")];
    expect(cards.map((card) => card.querySelector(".section-title")?.textContent)).toEqual(ACCOUNTS.map((a) => a.name));
    for (const card of cards) {
      const stored = [...card.querySelectorAll("code")].filter((code) => code.textContent?.startsWith("~/.lax/"));
      expect(stored).toHaveLength(1);
      expect(stored[0].closest("details")?.querySelector("summary")?.textContent).toBe("Details");
    }
  });

  it("keeps in sight what a sign-in costs and when it does not work", () => {
    const inSight = (id: string) => el(id).closest(".ai-account")?.querySelector(".section-desc")?.textContent ?? "";
    expect(inSight("btn-anthropic-cli-login")).toMatch(/billed as extra/);
    expect(el("btn-anthropic-cli-login").closest(".ai-account")?.querySelector(".section-desc a")?.getAttribute("href")).toBe("https://claude.ai/settings/usage");
    expect(el("ai-accounts").textContent).not.toMatch(/\$\d/);
    expect(inSight("btn-xai-login")).toMatch(/refused \(error 403\): those need an API key/);
  });

  it("is what the tabs say they hold", () => {
    const about = (id: string) => settingsTabsIn(appHtml).find((tab) => tab.id === id)?.description ?? "";
    for (const { name } of ACCOUNTS) {
      expect(about("stab-ai")).toContain(name);
      expect(about("stab-general")).not.toContain(name);
    }
  });

  it("leaves a button on Account that opens AI & Models", () => {
    const button = [...el("stab-general").querySelectorAll("button")].find((b) => b.textContent === "Open AI & Models");
    expect(button?.getAttribute("onclick")).toBe("switchTab('ai')");
    load().switchTab("ai");
    expect(el("stab-ai").classList.contains("active")).toBe(true);
    expect(el("stab-general").classList.contains("active")).toBe(false);
  });
});

describe("what a card says", () => {
  it("asks how all three stand each time the tab opens", async () => {
    const page = await openAiTab();
    asked.mockClear();
    page.switchTab("general");
    for (const { status } of ACCOUNTS) expect(asked).not.toHaveBeenCalledWith(status);
    page.switchTab("ai");
    for (const { status } of ACCOUNTS) expect(asked).toHaveBeenCalledWith(status);
  });

  it.each(ACCOUNTS)("$name connected: Connected and Disconnect", async ({ badge, signIn, disconnect, offersAgain }) => {
    answer = { authenticated: true, method: "oauth", hasOAuth: true };
    await openAiTab();
    expect(el(badge).textContent).toMatch(/^\s*Connected/);
    expect(isShown(disconnect)).toBe(true);
    // Claude's can be renewed by hand before it runs out; the others had a dead button here.
    expect(isShown(signIn)).toBe(offersAgain);
    if (offersAgain) expect([el(signIn).textContent, el(signIn).classList.contains("primary")]).toEqual(["Re-sign in", false]);
  });

  it.each(ACCOUNTS)("$name disconnected after being connected: its sign-in button again", async ({ badge, signIn, disconnect }) => {
    const label = el(signIn).textContent;
    answer = { authenticated: true, method: "oauth", hasOAuth: true };
    await openAiTab();
    answer = { authenticated: false, method: "none" };
    await openAiTab();
    expect(el(badge).textContent).toContain("Not connected");
    expect(isShown(disconnect)).toBe(false);
    expect([isShown(signIn), el(signIn).textContent, (el(signIn) as HTMLButtonElement).disabled]).toEqual([true, label, false]);
    expect(el(signIn).classList.contains("primary")).toBe(true);
  });

  it.each(ACCOUNTS)("$name signed out: says to sign in again, with the button", async ({ badge, signIn, disconnect }) => {
    answer = { authenticated: false, method: "none", signInAgain: true };
    await openAiTab();
    expect(el(badge).textContent).toContain("Sign in again");
    expect([isShown(signIn), isShown(disconnect)]).toEqual([true, false]);
  });

  it("Grok on a saved API key still offers the subscription sign-in", async () => {
    answer = { authenticated: true, method: "api_key", hasOAuth: false };
    await openAiTab();
    expect([isShown("btn-xai-login"), isShown("btn-xai-disconnect")]).toEqual([true, false]);
  });
});

describe("Disconnect", () => {
  const PRESS = {
    Claude: { press: (page: Page) => page.doAnthropicDisconnect(), path: "/api/auth/anthropic/logout", said: "anthropic-disconnect-said" },
    ChatGPT: { press: (page: Page) => page.doDisconnect(), path: "/api/auth/logout", said: "openai-disconnect-said" },
    Grok: { press: (page: Page) => page.doXaiDisconnect(), path: "/api/auth/xai/logout", said: "xai-disconnect-said" },
  };
  const connected = async (): Promise<Page> => {
    answer = { authenticated: true, method: "oauth", hasOAuth: true };
    return openAiTab();
  };

  it.each(ACCOUNTS)("$name asks, signs out with one request and reads the card again", async ({ name, badge, disconnect }) => {
    const page = await connected();
    posted.mockImplementationOnce(async () => { answer = { authenticated: false, method: "none" }; return { ok: true }; });
    await PRESS[name].press(page);
    expect(confirmed.mock.calls[0]?.[0]).toMatch(new RegExp(`^Disconnect ${name}\\?.*won't run until you connect it again.*already running on it, such as an app build, may finish first`));
    expect(posted.mock.calls).toEqual([[PRESS[name].path, {}]]);
    expect(el(badge).textContent).toContain("Not connected");
    expect([isShown(disconnect), el(PRESS[name].said).textContent]).toEqual([false, ""]);
  });

  it.each(ACCOUNTS)("$name shows why it is still connected, as the server says it", async ({ name, badge, disconnect }) => {
    const page = await connected();
    posted.mockResolvedValueOnce({ error: "It is still connected through <b>something else</b>." });
    await PRESS[name].press(page);
    expect(el(PRESS[name].said).textContent).toBe("It is still connected through <b>something else</b>.");
    expect(el(badge).textContent).toContain("Connected");
    expect((el(disconnect) as HTMLButtonElement).disabled).toBe(false);
  });

  it("does nothing when the question is answered no", async () => {
    const page = await connected();
    confirmed.mockReturnValueOnce(false);
    await page.doAnthropicDisconnect();
    expect(posted).not.toHaveBeenCalled();
  });

  it("says Grok goes on with a saved API key", async () => {
    const page = await connected();
    posted.mockImplementationOnce(async () => { answer = { authenticated: true, method: "api_key", hasOAuth: false }; return { ok: true }; });
    await page.doXaiDisconnect();
    expect(confirmed.mock.calls[0]?.[0]).toContain("With a saved API key Grok goes on, billed per use");
    expect(el("xai-auth-status").textContent).toContain("API key, billed per use");
    expect(el("xai-disconnect-said").textContent).toContain("still connected with the saved API key");
  });

  it("says Claude Code is signed out too, beside the button and in the question", async () => {
    expect(isShown("anthropic-disconnect-note")).toBe(false);
    const page = await connected();
    expect(isShown("anthropic-disconnect-note")).toBe(true);
    expect(el("anthropic-disconnect-note").textContent).toContain("signs Claude Code out");
    await page.doAnthropicDisconnect();
    expect(confirmed.mock.calls[0]?.[0]).toContain("signs Claude Code out");
  });
});

it("strict local-only mode hides the sign-ins and the way to them, and nothing else there", () => {
  const page = load();
  page.applyLocalOnlyUi(true);
  for (const { signIn } of ACCOUNTS) expect(isShown(signIn)).toBe(false);
  expect(isShown("cfg-provider")).toBe(true);
  expect(isShown("cfg-port")).toBe(true);
  expect((el("stab-general").firstElementChild as HTMLElement).style.display).toBe("none");
  page.applyLocalOnlyUi(false);
  for (const { signIn } of ACCOUNTS) expect(isShown(signIn)).toBe(true);
});
