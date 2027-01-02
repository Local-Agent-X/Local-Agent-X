// @vitest-environment happy-dom
//
// The message box's permission chip (public/js/chat-permission.js): what the
// chat on screen is under, in the server's words, and the menu that changes it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(here, "../public/js", name), "utf8");
const flush = () => new Promise((r) => setTimeout(r, 0));

type View = { sessionId: string; applies: boolean; choice: string | null; effective: string; app: string; compared: string; plan: boolean; note: string | null; unreadable: boolean; options: Array<{ id: string; summary: string }> };
const view = (over: Partial<View> = {}): View => ({
  sessionId: "chat-1", applies: true, choice: null, effective: "Power", app: "Power", compared: "same", plan: false, note: null, unreadable: false,
  options: ["Plan", "Safe", "Normal", "Developer", "Power", "Autonomous"].map((id) => ({ id, summary: `what ${id} asks <first>` })), ...over,
});

interface Answer { status: number; body: unknown }
let shown: string;
let answers: Record<string, View | null>;
let posts: Array<Record<string, unknown>>;
let toPost: Answer[];
let asked: string[];
let yes: boolean;
let alerts: string[];
let page: { changed: (c?: { sessionId: string }) => void };
const chip = () => document.getElementById("permission-chip");
const rows = () => [...document.querySelectorAll<HTMLButtonElement>("#scope-menu .mm-row")];
const openMenu = () => { chip()!.click(); return rows(); };

beforeEach(async () => {
  document.body.innerHTML = '<span id="composer-chips"></span><div id="scope-menu" style="display:none"></div>';
  shown = "chat-1"; answers = { "chat-1": view() }; posts = []; toPost = []; asked = []; alerts = []; yes = true;
  const respond = ({ status, body }: Answer) => ({ ok: status === 200, status, json: async () => body });
  const closeMenu = () => { document.getElementById("scope-menu")!.style.display = "none"; };
  Object.assign(window, {
    laxChatId: () => shown,
    esc: new Function(`${read("shared-escape.js")}\nreturn esc;`)(),
    apiFetch: vi.fn(async (path: string, init?: { body: string }) => {
      if (init) { posts.push(JSON.parse(init.body)); return respond(toPost.shift()!); }
      const found = answers[decodeURIComponent(path.split("session=")[1])];
      return found ? respond({ status: 200, body: found }) : respond({ status: 404, body: { error: "Not found" } });
    }),
    closeScopeMenu: closeMenu, closeModelMenu: () => {}, closeVoicePop: () => {}, composerPopAbove: () => {},
    confirm: (text: string) => { asked.push(text); return yes; },
    alert: (text: string) => { alerts.push(text); },
  });
  const mod = new Function(`${read("chat-permission.js")}\nreturn { html: laxPermissionChipHtml, toggle: togglePermissionMenu, changed: laxOnPermissionChanged };`)();
  Object.assign(window, { togglePermissionMenu: mod.toggle });
  (window as unknown as { updateStatusBar: () => void }).updateStatusBar = () => {
    document.getElementById("composer-chips")!.innerHTML = mod.html();
    chip()?.addEventListener("click", (e) => mod.toggle(e));
    chip()?.removeAttribute("onclick");
  };
  page = mod;
  await render();
});
async function render() { (window as unknown as { updateStatusBar: () => void }).updateStatusBar(); await flush(); await flush(); }

describe("the chip", () => {
  it("is a plain shield while the chat follows the app's setting", () => {
    expect(chip()!.textContent).toBe("");
    expect(chip()!.className).toBe("perm-chip");
    expect(chip()!.getAttribute("aria-label")).toContain("Power, the same as your settings");
  });

  it("is colored and named when the chat is looser, stricter or in plan mode", async () => {
    for (const [over, kind, name] of [
      [{ choice: "Autonomous", effective: "Autonomous", compared: "looser" }, "looser", "Autonomous"],
      [{ choice: "Safe", effective: "Safe", compared: "stricter" }, "stricter", "Safe"],
      [{ choice: "Autonomous", effective: "Autonomous", app: "Agent in Command", compared: "different" }, "different", "Autonomous"],
      [{ plan: true }, "stricter", "Plan"],
    ] as const) {
      answers["chat-1"] = view(over);
      page.changed({ sessionId: "chat-1" });
      await flush(); await flush();
      expect([chip()!.className, chip()!.textContent]).toEqual([`perm-chip ${kind}`, name]);
      if (kind === "different") expect(chip()!.title).toContain("(different from your settings: Agent in Command)");
    }
  });

  it("is not there for a chat with rules of its own, a server without it, or no chat", async () => {
    answers["agent-chat"] = view({ sessionId: "agent-chat", applies: false });
    for (const id of ["agent-chat", "unknown", ""]) { shown = id; await render(); expect(chip(), id).toBeNull(); }
  });

  it("follows a change made on the phone, and the app's own setting", async () => {
    answers["chat-1"] = view({ choice: "Autonomous", effective: "Autonomous", compared: "looser" });
    page.changed({ sessionId: "chat-2" }); // another chat's
    await flush(); await flush();
    expect(chip()!.textContent).toBe("");
    page.changed();
    await flush(); await flush();
    expect(chip()!.textContent).toBe("Autonomous");
  });
});

describe("the menu", () => {
  it("offers following the settings first, then the server's own options in its words, the present one checked", () => {
    const shownRows = openMenu();
    expect(shownRows.map((r) => r.dataset.id)).toEqual(["", "Plan", "Safe", "Normal", "Developer", "Power", "Autonomous"]);
    expect(shownRows[0].textContent).toContain("Same as your settings (Power)");
    expect(shownRows[6].textContent).toContain("what Autonomous asks <first>");
    expect(shownRows.filter((r) => r.getAttribute("aria-checked") === "true").map((r) => r.dataset.id)).toEqual([""]);
  });

  it("says what picking one ends, before the pick", async () => {
    answers["chat-1"] = view({ plan: true, note: "Picking a setting ends <plan mode>." });
    page.changed();
    await flush(); await flush();
    openMenu();
    expect(document.querySelector("#scope-menu .pm-note")!.textContent).toBe("Picking a setting ends <plan mode>.");
  });

  it("with settings that can't be read, offers plan mode and starting over, and that only on a yes", async () => {
    answers["chat-1"] = view({ effective: "Safe", choice: "Safe", compared: "stricter", note: "They can't be read.", unreadable: true });
    page.changed();
    await flush(); await flush();
    expect(openMenu().filter((r) => !r.disabled).map((r) => r.dataset.id)).toEqual(["startOver", "Plan"]);
    toPost = [{ status: 409, body: { error: "needs a yes", confirm: { title: "Start over?", words: "All follow your settings.", yes: "Start over", token: "t-over" } } }, { status: 200, body: view() }];
    rows()[0].click();
    await flush(); await flush(); await flush();
    expect(asked).toEqual(["Start over?\n\nAll follow your settings."]);
    expect(posts).toEqual([{ sessionId: "chat-1", startOver: true }, { sessionId: "chat-1", startOver: true, confirmed: "t-over" }]);
  });

  it("sets a choice and shows it", async () => {
    toPost = [{ status: 200, body: view({ choice: "Safe", effective: "Safe", compared: "stricter" }) }];
    openMenu()[2].click();
    await flush(); await flush();
    expect(posts).toEqual([{ sessionId: "chat-1", profile: "Safe" }]);
    expect(asked).toEqual([]);
    expect(chip()!.textContent).toBe("Safe");
  });

  it("asks in the server's words first when it says to, and sends nothing more on a no", async () => {
    const question = { status: 409, body: { error: "needs a yes", confirm: { title: "Use it?", words: "It stops asking before X.", yes: "Use it", token: "t-1" } } };
    yes = false;
    toPost = [question];
    openMenu()[6].click();
    await flush(); await flush();
    expect(asked[0]).toBe("Use it?\n\nIt stops asking before X.");
    expect(posts).toHaveLength(1);
    yes = true;
    toPost = [question, { status: 200, body: view({ choice: "Autonomous", effective: "Autonomous", compared: "looser" }) }];
    openMenu()[6].click();
    await flush(); await flush(); await flush();
    expect(posts.at(-1)).toEqual({ sessionId: "chat-1", profile: "Autonomous", confirmed: "t-1" });
    expect(chip()!.className).toContain("looser");
  });

  it("says so when the change was refused", async () => {
    toPost = [{ status: 409, body: { error: "This chat has rules of its own" } }];
    openMenu()[2].click();
    await flush(); await flush();
    expect(alerts[0]).toContain("This chat has rules of its own");
    expect(chip()!.textContent).toBe("");
  });
});
