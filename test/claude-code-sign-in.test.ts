// @vitest-environment happy-dom
//
// Signing in to Claude by pasting a code, from Settings and from onboarding.
// apiPost does not throw on a 400: it resolves with the body, { error }. Both
// places used to ignore that and say "Signed in" for a refused code. These draw
// the real box from each page script and press its keys and buttons.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const g = globalThis as unknown as Record<string, unknown>;
const js = (file: string): string => readFileSync(join(import.meta.dirname, "../public/js", file), "utf8");
const SUBMIT = "/api/auth/anthropic/cli-login-submit";
const RED = "var(--err,#c33)";

type Page = { doClaudeCliLogin: () => Promise<void>; onboardOAuth: (type: string) => Promise<void> };
let page: Page;
let answer: () => Promise<unknown>;
let clipboard: () => Promise<string>;
let sent: unknown[];

const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

beforeEach(() => {
  document.body.innerHTML = `
    <button id="btn-anthropic-cli-login"></button>
    <button id="btn-anthropic-cli-login-cancel" style="display:none"></button>
    <div id="anthropic-cli-login-status"></div>
    <div id="ob-connect-desc"></div><div id="ob-connect-content"></div><p id="ob-connect-status"></p>`;
  sent = [];
  answer = async () => ({ ok: true });
  clipboard = async () => "";
  g.apiPost = async (path: string, body: unknown) => {
    if (path !== SUBMIT) return { authUrl: "https://example.test/authorize" };
    sent.push(body);
    return answer();
  };
  g.apiJson = vi.fn(async () => ({ authenticated: true }));
  g.esc = (s: unknown) => String(s ?? "");
  g.checkAuth = vi.fn();
  g._onboardProvider = null;
  window.open = vi.fn() as unknown as typeof window.open;
  (window as unknown as Record<string, unknown>).refreshProviderPicker = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: () => clipboard() } });
  const src = ["sign-in-paste.js", "settings-onboarding-oauth.js", "settings-anthropic.js"].map(js).join("\n");
  // eslint-disable-next-line no-new-func
  page = new Function(`${src}; return { doClaudeCliLogin, onboardOAuth };`)() as Page;
});

const places = [
  {
    name: "Settings",
    open: () => page.doClaudeCliLogin(),
    input: "anthropic-cli-code",
    box: "anthropic-cli-login-status",
    message: "anthropic-cli-code-msg",
    success: "✓ Signed in. Chat streams live Thinking from Claude's API; builds run through the Claude CLI.",
    fallback: "Code exchange failed. Try signing in again.",
    hintColor: RED,
  },
  {
    name: "onboarding",
    open: () => page.onboardOAuth("anthropic"),
    input: "ob-anthropic-code",
    box: "ob-connect-content",
    message: "ob-connect-status",
    success: "Signed in with Claude",
    fallback: "Code exchange failed. Click Sign In with Claude and try again.",
    hintColor: "",
  },
];

describe.each(places)("pasting the Claude code in $name", (place) => {
  const enter = async (code: string): Promise<void> => {
    const input = el(place.input) as HTMLInputElement;
    input.value = code;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle();
  };
  const press = async (label: string): Promise<void> => {
    const button = [...el(place.box).querySelectorAll("button")].find((b) => b.textContent === label);
    button!.click();
    await settle();
  };
  // The DOM may respace a var() it is given.
  const messageColor = (): string => el(place.message).style.color.replace(/\s/g, "");
  const expectNotSignedIn = (): void => {
    expect(document.body.textContent).not.toContain("Signed in");
    expect(el(place.input)).not.toBeNull();
    expect(g._onboardProvider).toBeNull();
    expect(g.checkAuth).not.toHaveBeenCalled();
    expect(window.refreshProviderPicker).not.toHaveBeenCalled();
  };

  beforeEach(() => place.open());

  it("shows the server's reason, and no success, when the code is refused", async () => {
    answer = async () => ({ error: "Sign-in expired (10 min). Start again." });
    await enter("wrong");
    expect(sent).toEqual([{ code: "wrong" }]);
    expect(el(place.message).textContent).toBe("Sign-in expired (10 min). Start again.");
    expect(messageColor()).toBe(RED);
    expectNotSignedIn();
  });

  it("shows a thrown error the same way, or its own words when there are none", async () => {
    answer = async () => { throw new Error("Failed to fetch"); };
    await enter("abc");
    expect(el(place.message).textContent).toBe("Failed to fetch");
    answer = async () => { throw new Error(""); };
    await enter("abc");
    expect(el(place.message).textContent).toBe(place.fallback);
    expectNotSignedIn();
  });

  it("takes another code after a refusal, with the Finish button", async () => {
    answer = async () => ({ error: "no" });
    await enter("wrong");
    answer = async () => ({ ok: true });
    (el(place.input) as HTMLInputElement).value = " right ";
    await press("Finish sign-in");
    expect(sent).toEqual([{ code: "wrong" }, { code: "right" }]);
    expect(el(place.box).textContent).toContain(place.success);
  });

  it("asks for a code instead of sending an empty one", async () => {
    await enter("  ");
    expect(sent).toEqual([]);
    expect(el(place.message).textContent).toBe("Paste the code first.");
    expect(messageColor()).toBe(place.hintColor);
  });

  it("fills the field from the clipboard and signs in with Paste", async () => {
    clipboard = async () => " from-clipboard ";
    await press("Paste");
    expect(sent).toEqual([{ code: "from-clipboard" }]);
    expect(el(place.box).textContent).toContain(place.success);
  });

  it("says so when the clipboard is empty or can't be read", async () => {
    await press("Paste");
    expect(el(place.message).textContent).toBe("Clipboard is empty — copy the code on the Anthropic page first.");
    expect(messageColor()).toBe(place.hintColor);
    clipboard = async () => { throw new Error("denied"); };
    await press("Paste");
    expect(el(place.message).textContent).toBe("Couldn’t read the clipboard. Paste manually (⌘V) and click Finish sign-in.");
    expect(messageColor()).toBe(RED);
    expect(sent).toEqual([]);
  });

  it("sends the code once when submitted again during the exchange", async () => {
    let finish: (r: unknown) => void = () => {};
    answer = () => new Promise((resolve) => { finish = resolve; });
    await enter("abc");
    expect(el(place.message).textContent).toBe("Exchanging code…");
    await enter("abc");
    expect(sent).toHaveLength(1);
    finish({ ok: true });
    await settle();
    expect(el(place.box).textContent).toContain(place.success);
  });
});

describe("what each place does once signed in", () => {
  const submit = async (id: string): Promise<void> => {
    (el(id) as HTMLInputElement).value = "abc";
    el(id).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle();
  };

  it("Settings puts its buttons back, rechecks the sign-in and refreshes the picker", async () => {
    await page.doClaudeCliLogin();
    await submit("anthropic-cli-code");
    const button = el("btn-anthropic-cli-login") as HTMLButtonElement;
    expect([button.textContent, button.disabled, button.style.display]).toEqual(["Re-sign in", false, ""]);
    expect(el("btn-anthropic-cli-login-cancel").style.display).toBe("none");
    expect(g.apiJson).toHaveBeenCalledWith("/api/auth/anthropic/status");
    expect(window.refreshProviderPicker).toHaveBeenCalledOnce();
  });

  it("Settings holds its Finish button during the exchange and frees it on a refusal", async () => {
    let finish: (r: unknown) => void = () => {};
    answer = () => new Promise((resolve) => { finish = resolve; });
    await page.doClaudeCliLogin();
    await submit("anthropic-cli-code");
    const button = el("btn-anthropic-cli-submit") as HTMLButtonElement;
    expect([button.textContent, button.disabled]).toEqual(["Finishing…", true]);
    finish({ error: "no" });
    await settle();
    expect([button.textContent, button.disabled]).toEqual(["Finish sign-in", false]);
  });

  it("onboarding picks Claude, refreshes the sidebar and clears its status line", async () => {
    await page.onboardOAuth("anthropic");
    await submit("ob-anthropic-code");
    expect(g._onboardProvider).toBe("anthropic");
    expect(g.checkAuth).toHaveBeenCalledOnce();
    expect(el("ob-connect-status").textContent).toBe("");
    expect(el("ob-connect-desc").textContent).toBe("You're connected.");
  });
});
