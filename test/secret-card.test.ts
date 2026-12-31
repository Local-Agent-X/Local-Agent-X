// The secret card (public/js/secret-modal.js), in a real DOM.
// - Save or Cancel is the user's answer to the agent, so it reaches the agent
//   as their message (names only, never a value) and the agent carries on,
//   instead of a client-only receipt the agent never saw.
// - The eye button shows what was typed; every card starts hidden.
// - While the card is open the newest reply gives up its reserved screen of
//   room, or the card is pushed out of sight when a render re-pins the reply.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const script = readFileSync(join(process.cwd(), "public", "js", "secret-modal.js"), "utf-8");
const css = readFileSync(join(process.cwd(), "public", "css", "app.css"), "utf-8");
const workspaceCss = readFileSync(join(process.cwd(), "public", "css", "browser-workspace.css"), "utf-8");
const VALUE = "hunter2-correct-horse";

function setup(draft = "") {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = `<div id="messages"><div class="msg assistant pin-bottom">Enter your login</div></div><textarea id="msg-input"></textarea>`;
  const input = window.document.getElementById("msg-input") as unknown as { value: string };
  input.value = draft;
  const sent: string[] = [];
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiPost = vi.fn(async () => ({ ok: true }));
  runtime.sendMessage = vi.fn(async () => { sent.push(input.value); input.value = ""; });
  window.eval(script);
  window.eval(`showMultiSecretModal([
    { name: "TWILIO_LOGIN_EMAIL", service: "Twilio", reason: "Sign-in email", url: "https://www.twilio.com/login" },
    { name: "TWILIO_LOGIN_PASSWORD", service: "Twilio", reason: "Sign-in password", url: "https://www.twilio.com/login" },
  ])`);
  const doc = window.document;
  const fields = [...doc.querySelectorAll(".secret-input-field")] as unknown as Array<{ value: string; type: string }>;
  return { window, doc, input, sent, fields, apiPost: runtime.apiPost as ReturnType<typeof vi.fn> };
}

// The card belongs to the chat that asked. It used to follow the user into
// whatever chat they opened, and its Save sent "I saved… Go ahead." there.
describe("the secret card stays with the chat that asked", () => {
  it("leaves the list when the user switches chats, keeps what was typed, and comes back with them", async () => {
    const window = new Window({ url: "http://127.0.0.1" });
    window.document.body.innerHTML = `<div id="messages"><div class="msg assistant">Enter your login</div></div><textarea id="msg-input"></textarea>`;
    const runtime = window as unknown as Record<string, unknown>;
    runtime.activeChat = { id: "chat-A", messages: [] };
    runtime.apiPost = vi.fn(async () => ({ ok: true }));
    runtime.sendMessage = vi.fn(async () => {});
    window.eval(script);
    window.eval(`showMultiSecretModal([{ name: "TWILIO_LOGIN_PASSWORD", service: "Twilio", reason: "Sign-in password" }], "chat-A")`);
    const doc = window.document;
    const messages = doc.getElementById("messages")!;
    (doc.querySelector(".secret-input-field") as unknown as { value: string }).value = "typed-before-switch";
    const settle = () => new Promise((r) => setTimeout(r, 0));

    runtime.activeChat = { id: "chat-B", messages: [] };
    messages.innerHTML = '<div class="msg assistant">another chat</div>';
    await settle();
    expect(messages.querySelector("#secret-modal-overlay")).toBeNull();

    runtime.activeChat = { id: "chat-A", messages: [] };
    messages.innerHTML = '<div class="msg assistant">Enter your login</div>';
    await settle();
    const card = messages.querySelector("#secret-modal-overlay");
    expect(card).not.toBeNull();
    expect((card!.querySelector(".secret-input-field") as unknown as { value: string }).value).toBe("typed-before-switch");
  });

  it("a request from another chat waits for its own card instead of joining this one", () => {
    const window = new Window({ url: "http://127.0.0.1" });
    window.document.body.innerHTML = `<div id="messages"></div><textarea id="msg-input"></textarea>`;
    const runtime = window as unknown as Record<string, unknown>;
    runtime.activeChat = { id: "chat-A", messages: [] };
    window.eval(script);
    window.eval(`showMultiSecretModal([{ name: "A_KEY", reason: "a" }], "chat-A")`);
    window.eval(`showMultiSecretModal([{ name: "B_KEY", reason: "b" }], "chat-B")`);
    const names = [...window.document.querySelectorAll(".secret-input-field")].map((i) => i.getAttribute("data-secret-name"));
    expect(names).toEqual(["A_KEY"]);
  });
});

describe("the secret card", () => {
  it("Save tells the agent which names were saved, never a value, and keeps the user's draft", async () => {
    const { window, sent, fields, input, apiPost } = setup("half-typed question");
    fields[0].value = "me@example.com";
    fields[1].value = VALUE;
    await window.eval("submitSecret()");
    const paths = apiPost.mock.calls.map((c: unknown[]) => c[0]);
    expect(paths.filter((p: string) => p === "/api/secrets")).toHaveLength(2);
    // Saving a site login in the card is the user's yes to filling it there.
    expect(apiPost).toHaveBeenCalledWith("/api/secrets/TWILIO_LOGIN_PASSWORD/approve-origin", { origin: "https://www.twilio.com/login", sessionId: null });
    expect(sent).toEqual(["I saved TWILIO_LOGIN_EMAIL and TWILIO_LOGIN_PASSWORD in the secrets vault. Go ahead."]);
    expect(sent.join(" ")).not.toContain(VALUE);
    expect(input.value).toBe("half-typed question");
  });

  it("Cancel tells the agent it was cancelled", async () => {
    const { window, sent } = setup();
    await window.eval("cancelSecret()");
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual(["I cancelled the request for TWILIO_LOGIN_EMAIL and TWILIO_LOGIN_PASSWORD; I didn't save them."]);
  });

  it("a value that didn't save is reported as not saved", async () => {
    const { window, sent, fields, apiPost } = setup();
    apiPost.mockImplementation(async (path: string, body: { name?: string }) =>
      path === "/api/secrets" && body.name === "TWILIO_LOGIN_PASSWORD" ? { ok: false, error: "vault locked" } : { ok: true });
    fields[0].value = "me@example.com";
    fields[1].value = VALUE;
    await window.eval("submitSecret()");
    expect(sent[0]).toMatch(/^I saved TWILIO_LOGIN_EMAIL in the secrets vault\. TWILIO_LOGIN_PASSWORD \(vault locked\) didn't save\./);
  });

  it("the eye button shows and hides what was typed; a card starts hidden", () => {
    const { doc, fields } = setup();
    const eye = doc.querySelectorAll(".secret-reveal")[1] as unknown as { click(): void; getAttribute(n: string): string };
    expect(fields[1].type).toBe("password");
    eye.click();
    expect(fields[1].type).toBe("text");
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    eye.click();
    expect(fields[1].type).toBe("password");
    expect(fields[0].type).toBe("password");
  });

  // A new user takes the agent's ask at face value: the card for a
  // model-provider key says the agent needs none for its own work.
  it("a model-provider key's card tells the user the agent needs no such key for its own work", () => {
    const card = (show: string) => {
      const window = new Window({ url: "http://127.0.0.1" });
      window.document.body.innerHTML = `<div id="messages"><div class="msg assistant">Enter your key</div></div><textarea id="msg-input"></textarea>`;
      window.eval(script);
      window.eval(show);
      return window.document;
    };
    const tagged = card(`showMultiSecretModal([{ name: "ANTHROPIC_API_KEY", service: "Anthropic", reason: "Generate recipes", modelProvider: "Anthropic" }])`);
    const note = tagged.querySelector(".secret-model-provider-note");
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain("never needs a key for Anthropic");
    expect(note!.textContent).toContain("your own app or project");
    const plain = card(`showSecretModal("RESEND_API_KEY", "Resend", "Send mail")`);
    expect(plain.querySelector(".secret-input-field")).not.toBeNull();
    expect(plain.querySelector(".secret-model-provider-note")).toBeNull();
  });

  it("an open card cancels the reply's reserved room, and stays visible in the browser workspace's latest-turn view", () => {
    const { doc } = setup();
    expect(doc.querySelector("#messages > #secret-modal-overlay.visible")).not.toBeNull();
    expect(doc.querySelector("#secret-modal-overlay")!.classList.contains("chat-inline-card")).toBe(true);
    expect(css).toMatch(/#messages \.msg\.assistant\.pin-bottom:has\(~ \.msg, ~ \.chat-inline-card\)\{\s*min-height:0;/);
    expect(workspaceCss).toContain("#messages > .chat-inline-card.visible{display:block!important}");
  });
});

// A service's sign-in button (sign-in-card.js) shares the card's place, chat
// and queue; the user presses it, and how it went is their message.
describe("the sign-in card", () => {
  const files = ["secret-modal.js", "sign-in-card.js", "settings-signin.js"].map((name) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8"));

  function signInSetup(started: Record<string, unknown>) {
    const window = new Window({ url: "http://127.0.0.1" });
    window.document.body.innerHTML = '<div id="messages"></div><textarea id="msg-input"></textarea>';
    const input = window.document.getElementById("msg-input") as unknown as { value: string };
    const sent: string[] = [];
    const runtime = window as unknown as Record<string, unknown>;
    runtime.apiPost = vi.fn(async () => started);
    runtime.apiJson = vi.fn(async () => ({ status: "done", account: "shop@example.com" }));
    runtime.open = vi.fn();
    runtime.setTimeout = (fn: () => void) => { queueMicrotask(fn); return 0; };
    runtime.sendMessage = vi.fn(async () => { sent.push(input.value); input.value = ""; });
    for (const file of files) window.eval(file);
    window.eval(`showSignInRequest({ id: "google-workspace", name: "Google", reason: "Read the <b>shop's</b> mail", accounts: ["home@example.com"],
      options: [{ id: "mailbox", label: "Use its Gmail", checked: false }, { id: "calendar-write", label: "Add events", checked: true }] }, null)`);
    return { window, doc: window.document, sent, runtime };
  }

  it("starts the sign-in only when pressed, with what is ticked, and tells the agent who signed in", async () => {
    const { doc, sent, runtime } = signInSetup({ authUrl: "https://accounts.google.com/x", note: "If Google says Access blocked: add a tester." });
    expect(runtime.apiPost).not.toHaveBeenCalled();
    expect(doc.querySelector("#secret-modal b")).toBeNull();
    expect(doc.getElementById("secret-modal")!.textContent).toContain("Signed in now: home@example.com");
    (doc.querySelector("[data-card-go]") as unknown as HTMLElement).click();
    await vi.waitFor(() => expect(sent).toEqual(["I signed in to Google as shop@example.com. Go ahead."]));
    expect(runtime.apiPost).toHaveBeenCalledWith("/api/integrations/signin", { id: "google-workspace", options: ["calendar-write"] });
    expect(runtime.open).toHaveBeenCalledWith("https://accounts.google.com/x", "_blank", "noopener");
    expect(doc.getElementById("secret-modal")).toBeNull();
  });

  it("keeps the card with the reason when it could not start, and Cancel tells the agent", async () => {
    const { doc, sent } = signInSetup({ error: "LAX's own Google app isn't set up yet." });
    (doc.querySelector("[data-card-go]") as unknown as HTMLElement).click();
    await vi.waitFor(() => expect(doc.querySelector("[data-card-result]")!.textContent).toContain("isn't set up yet"));
    (doc.querySelector("[data-card-cancel]") as unknown as HTMLElement).click();
    await vi.waitFor(() => expect(sent).toEqual(["I cancelled the sign-in to Google."]));
  });

  it("waits its turn behind an open secret card, on a card of its own", async () => {
    const { window, doc } = signInSetup({});
    window.eval('showMultiSecretModal([{ name: "A_KEY", reason: "a" }], null)');
    expect(doc.querySelectorAll(".secret-input-field")).toHaveLength(0);
    (doc.querySelector("[data-card-cancel]") as unknown as HTMLElement).click();
    await vi.waitFor(() => expect(doc.querySelectorAll(".secret-input-field")).toHaveLength(1));
    expect(doc.querySelector("[data-card-go]")).toBeNull();
  });
});
