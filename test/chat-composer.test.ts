// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * The chat box's per-chat drafts and confirmed-only history
 * (public/js/chat-input-history/composer.js), against a stand-in for the app:
 * its open chat, its chats, the waiting files, the slash menu and the toasts.
 * Sending is driven the way chat-send.js drives it: capture before any wait,
 * stillCurrent after, consume, begin, then the server's word (accepted) or
 * the end of the send (settle).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createComposer } from "../public/js/chat-input-history/composer.js";

type File = { name: string; url?: string | null; localPath?: string | null; isImage?: boolean; _uploadPromise?: Promise<void> | null };
type Row = { role: string; content: string; attachments?: File[]; timestamp?: number; _noRecall?: boolean; _clientMessageId?: string };
type Chat = { id: string; messages: Row[] };

let ta: HTMLTextAreaElement;
let chats: Chat[];
let open: Chat | null;
let pending: File[];
let account: string;
let menuOpen: boolean;
let notes: string[];
let resized: number;
let closedMenus: number;
let inputEvents: number;
let composer: ReturnType<typeof createComposer>;

function env() {
  return {
    textarea: ta,
    activeChatId: () => (open ? open.id : null),
    chatExists: (id: string) => chats.some((c) => c.id === id),
    chatMessages: (id: string) => chats.find((c) => c.id === id)?.messages ?? null,
    accountId: () => account,
    getPending: () => pending,
    setPending: (l: File[]) => { pending = l; },
    typed: (c: string) => String(c).replace(/^Attached files:\n[\s\S]*?\n\n/, "").trim(),
    rowAttachments: (r: Row) => r.attachments,
    isMenuOpen: () => menuOpen,
    closeMenus: () => { closedMenus += 1; },
    resize: () => { resized += 1; },
    notify: (t: string) => { notes.push(t); },
  };
}

function chat(id: string, sent: Array<string | Row> = []): Chat {
  const c: Chat = { id, messages: [] };
  for (const s of sent) {
    c.messages.push(typeof s === "string" ? { role: "user", content: s } : s);
    c.messages.push({ role: "assistant", content: "ok" });
  }
  chats.push(c);
  return c;
}

/** Opens a chat the way the app does: the open chat changes, then the lifecycle hook runs. */
function select(c: Chat | null) { open = c; composer.syncScope(); }

function type(text: string, caret = text.length) {
  ta.value = text;
  ta.setSelectionRange(caret, caret);
}

function press(key: string, init: KeyboardEventInit = {}): boolean {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  ta.dispatchEvent(e);
  return e.defaultPrevented;
}

let seq = 0;
/** One send as chat-send.js makes it, up to handing the message to the transport. */
function send(opts: { fromApp?: boolean; kind?: "chat" | "inject" } = {}) {
  const origin = composer.capture({ fromApp: opts.fromApp });
  if (!origin || !composer.stillCurrent(origin)) return null;
  const text = origin.value.trim();
  const files = origin.attachments.slice();
  composer.consume(origin);
  const id = `msg-${++seq}`;
  const row: Row = { role: "user", content: text, attachments: files, timestamp: Date.now() + seq, _clientMessageId: id };
  const target = chats.find((c) => c.id === origin.chatId)!;
  if (opts.kind !== "inject") target.messages.push(row);
  // An inject carries its files but has no row of its own (chat-send.js _sendInject).
  const inject = opts.kind === "inject";
  composer.begin(origin, { id, kind: opts.kind ?? "chat", chatId: origin.chatId, text, attachments: files, row: inject ? undefined : row, at: row.timestamp });
  return { id, row, chatId: origin.chatId as string, origin };
}

beforeEach(() => {
  document.body.innerHTML = '<textarea id="msg-input"></textarea>';
  ta = document.getElementById("msg-input") as HTMLTextAreaElement;
  ta.addEventListener("input", () => { inputEvents += 1; });
  chats = []; open = null; pending = []; account = "operator#0"; menuOpen = false;
  notes = []; resized = 0; closedMenus = 0; inputEvents = 0;
  composer = createComposer(env());
});

afterEach(() => { composer.dispose(); vi.useRealTimers(); });

describe("one box, one draft per chat", () => {
  it("A → B → A: text, caret and files stay with their chat", () => {
    const a = chat("a"); const b = chat("b");
    select(a);
    type("draft for A", 5);
    const fileA = { name: "a.txt", url: "/uploads/a.txt" };
    pending.push(fileA);
    select(b);
    expect(ta.value).toBe("");
    expect(pending).toEqual([]);
    type("draft for B");
    select(a);
    expect(ta.value).toBe("draft for A");
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([5, 5]);
    expect(pending).toEqual([fileA]);
    expect(pending[0]).toBe(fileA);
    select(b);
    expect(ta.value).toBe("draft for B");
    expect(pending).toEqual([]);
    // Restoring a draft is not typing: no input event, so no menu opens on it.
    expect(inputEvents).toBe(0);
    expect(closedMenus).toBeGreaterThan(0);
  });

  it("a recalled message never follows you into another chat; the real draft does stay", () => {
    const a = chat("a", ["sent in A"]); const b = chat("b");
    select(a);
    type("typed in A");
    press("ArrowUp");
    expect(ta.value).toBe("sent in A");
    select(b);
    expect(ta.value).toBe("");
    select(a);
    expect(ta.value).toBe("typed in A");
  });

  it("new chat, archive (open chat closes) and selecting no chat each get their own box", () => {
    const a = chat("a");
    select(a);
    type("A's");
    select(null);
    expect(ta.value).toBe("");
    type("no chat");
    const n = chat("new");
    select(n);
    expect(ta.value).toBe("");
    select(null);
    expect(ta.value).toBe("no chat");
    select(a);
    expect(ta.value).toBe("A's");
  });

  it("a deleted chat's draft, files and history are gone, and none of it shows next", () => {
    const a = chat("a", ["old"]);
    select(a);
    type("unsent");
    pending.push({ name: "x.txt", url: "/uploads/x" });
    chats = chats.filter((c) => c !== a);
    open = null;
    composer.forgetChat("a");
    expect(ta.value).toBe("");
    expect(pending).toEqual([]);
    // Same id again (a recreated chat) starts empty.
    const again = chat("a");
    select(again);
    expect(ta.value).toBe("");
    expect(press("ArrowUp")).toBe(false);
  });

  it("a chat removed elsewhere (sync drops it) takes its put-away draft with it", () => {
    const a = chat("a"); const b = chat("b");
    select(a); type("A's draft");
    select(b);
    chats = chats.filter((c) => c !== a);
    composer.syncScope();
    chats.push(a);
    select(a);
    expect(ta.value).toBe("");
  });

  it("a chat removed elsewhere while open takes its recalled injects and its late answers with it", () => {
    const a = chat("a");
    select(a);
    type("inject"); const s1 = send({ kind: "inject" })!;
    composer.accepted("a", s1.id, {});
    type("waiting"); const s2 = send()!;
    // The server's list drops the chat; the app closes it.
    chats = [];
    select(null);
    expect(composer.accepted("a", s2.id, {})).toBe(false);
    const again = chat("a");
    select(again);
    expect(press("ArrowUp")).toBe(false);
  });

  it("a different account starts with nothing: no draft, file or history carries over", () => {
    const a = chat("a", ["mine"]);
    select(a); type("secret draft"); pending.push({ name: "f", url: "/u/f" });
    account = "operator#1";
    composer.syncScope();
    expect(ta.value).toBe("");
    expect(pending).toEqual([]);
    expect(press("ArrowUp")).toBe(true); // the chat's own rows are still its history
    account = "operator#0";
    composer.syncScope();
    expect(ta.value).toBe("");
  });

  it("the box that has not caught up with the open chat sends nothing", () => {
    const a = chat("a"); const b = chat("b");
    select(a); type("for A");
    open = b; // the open chat changed without the lifecycle hook
    expect(composer.capture()).toBeNull();
    expect(ta.value).toBe("");
    select(a);
    expect(ta.value).toBe("for A");
  });
});

describe("sending", () => {
  it("a switch during the upload wait neither redirects the message nor empties a newer draft", () => {
    const a = chat("a"); const b = chat("b");
    select(a);
    type("with a file");
    const f: File = { name: "big.bin", _uploadPromise: new Promise(() => {}) };
    pending.push(f);
    const origin = composer.capture()!;
    select(b); type("B typed during the wait");
    expect(composer.stillCurrent(origin)).toBe(false);
    // Nothing sent, nothing emptied: B keeps its text, A keeps its draft.
    expect(ta.value).toBe("B typed during the wait");
    select(a);
    expect(ta.value).toBe("with a file");
    expect(pending).toEqual([f]);
  });

  it("A → B → A during the wait still counts as overtaken", () => {
    const a = chat("a"); const b = chat("b");
    select(a); type("x");
    const origin = composer.capture()!;
    select(b); select(a);
    expect(composer.stillCurrent(origin)).toBe(false);
  });

  it("text typed and files added during the wait stay in the box", () => {
    const a = chat("a");
    select(a); type("first");
    const sent: File = { name: "s", url: "/u/s" };
    pending.push(sent);
    const origin = composer.capture()!;
    type("first and more");
    const added: File = { name: "later", url: "/u/l" };
    pending.push(added);
    composer.consume(origin);
    expect(ta.value).toBe("first and more");
    expect(pending).toEqual([added]);
  });

  it("only the server's word makes a message recallable, once, by its id", () => {
    const a = chat("a");
    select(a); type("hello");
    const s = send()!;
    expect(ta.value).toBe("");
    expect(s.row._noRecall).toBe(true);
    // Before the acknowledgment: the bubble is there, the history is not.
    expect(press("ArrowUp")).toBe(false);
    expect(composer.accepted("a", s.id, { replay: true })).toBe(false);
    expect(composer.accepted("other-chat", s.id, {})).toBe(false);
    expect(composer.accepted("a", s.id, {})).toBe(true);
    expect(composer.accepted("a", s.id, {})).toBe(false);
    expect(s.row._noRecall).toBeUndefined();
    expect(press("ArrowUp")).toBe(true);
    expect(ta.value).toBe("hello");
    expect(press("ArrowUp")).toBe(false);
  });

  it("a refused or lost send goes back to its box and stays out of history", () => {
    const a = chat("a");
    select(a); type("refused");
    const f: File = { name: "r.txt", url: "/u/r" };
    pending.push(f);
    const s = send()!;
    expect(composer.settle(s.id)).toBe(true);
    expect(ta.value).toBe("refused");
    expect(pending.map((p) => p.name)).toEqual(["r.txt"]);
    expect(notes.at(-1)).toMatch(/wasn't sent/);
    expect(s.row._noRecall).toBe(true);
    pending = []; type("");
    expect(press("ArrowUp")).toBe(false);
    // A late acknowledgment after the failure is not taken.
    expect(composer.accepted("a", s.id, {})).toBe(false);
  });

  it("a failed send never overwrites a newer draft; in another chat it waits in that chat's box", () => {
    const a = chat("a"); const b = chat("b");
    select(a); type("one");
    const s1 = send()!;
    type("newer");
    composer.settle(s1.id);
    expect(ta.value).toBe("newer");
    expect(notes.at(-1)).toMatch(/newer draft/);
    type("");
    const s2 = (type("two"), send())!;
    select(b);
    composer.settle(s2.id);
    expect(ta.value).toBe("");
    select(a);
    expect(ta.value).toBe("two");
  });

  it("an acknowledgment after the chat was deleted, or the account changed, records nothing", () => {
    const a = chat("a"); const b = chat("b");
    select(a); type("gone");
    const s = send()!;
    chats = chats.filter((c) => c !== a);
    select(b);
    composer.forgetChat("a");
    expect(composer.accepted("a", s.id, {})).toBe(false);
    select(b); type("acct");
    const s2 = send()!;
    account = "operator#9";
    composer.syncScope();
    expect(composer.accepted("b", s2.id, {})).toBe(false);
    account = "operator#0"; composer.syncScope();
    expect(press("ArrowUp")).toBe(false);
  });

  it("a late acknowledgment does not reset a browse that began after the send", () => {
    const a = chat("a", ["older"]);
    select(a);
    type("slow");
    const s = send()!;
    type("drafting");
    expect(press("ArrowUp")).toBe(true);
    expect(ta.value).toBe("older");
    composer.accepted("a", s.id, {});
    // Still browsing the snapshot it started with: Down restores the draft.
    expect(press("ArrowDown")).toBe(true);
    expect(ta.value).toBe("drafting");
    // The next browse sees the newly confirmed message.
    expect(press("ArrowUp")).toBe(true);
    expect(ta.value).toBe("slow");
  });

  it("rapid sends are each recorded once, in order, whatever order the answers come in", () => {
    const a = chat("a");
    select(a);
    type("one"); const s1 = send()!;
    type("two"); const s2 = send()!;
    type("three"); const s3 = send()!;
    composer.accepted("a", s3.id, {});
    composer.accepted("a", s1.id, {});
    composer.accepted("a", s2.id, {});
    composer.accepted("a", s2.id, {});
    const seen: string[] = [];
    while (press("ArrowUp")) seen.push(ta.value);
    expect(seen).toEqual(["three", "two", "one"]);
  });

  it("an inject the server took is recallable; one it never answered goes back to the box", () => {
    vi.useFakeTimers();
    const a = chat("a");
    select(a);
    type("mid-turn");
    const photo: File = { name: "photo.png", url: "/u/p" };
    pending.push(photo);
    const s = send({ kind: "inject" })!;
    expect(pending).toEqual([]); // the photo went with it
    composer.accepted("a", s.id, {});
    expect(press("ArrowUp")).toBe(true);
    expect(ta.value).toBe("mid-turn");
    type("");
    pending = [];
    type("lost inject");
    pending.push(photo);
    send({ kind: "inject" });
    vi.advanceTimersByTime(15_001);
    expect(ta.value).toBe("lost inject");
    expect(pending.map((f) => f.name)).toEqual(["photo.png"]); // back in the box with it
    expect(notes.at(-1)).toMatch(/wasn't sent/);
  });

  it("a message the app wrote is sent but never recalled as the user's", () => {
    const a = chat("a");
    select(a); type("I allowed the host. Retry.");
    const s = send({ fromApp: true })!;
    composer.accepted("a", s.id, {});
    expect(press("ArrowUp")).toBe(false);
    type("app text 2");
    const s2 = send({ fromApp: true })!;
    composer.settle(s2.id);
    expect(ta.value).toBe(""); // not the user's draft: not restored
  });

  it("sending a recalled message brings back the draft it stood in for", () => {
    const a = chat("a", ["again"]);
    select(a); type("half-written");
    press("ArrowUp");
    send();
    expect(ta.value).toBe("half-written");
  });

  it("keys never send anything", () => {
    const a = chat("a", ["x"]);
    select(a);
    for (const k of ["ArrowUp", "ArrowDown", "ArrowUp", "Enter", "ArrowDown"]) press(k);
    expect(a.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
});

describe("history after a reload", () => {
  it("is the chat's own sent rows, files included, file-only messages too", () => {
    const a = chat("a", [
      { role: "user", content: "Attached files:\n- r.pdf (3 bytes)\n\nread this", attachments: [{ name: "r.pdf", url: "/uploads/r.pdf" }] },
      { role: "user", content: "", attachments: [{ name: "pic.png", url: "/uploads/pic.png", isImage: true }] },
      { role: "user", content: "refused", _noRecall: true },
      { role: "user", content: "gone file", attachments: [{ name: "lost.txt" }] },
    ]);
    select(a);
    press("ArrowUp");
    expect(ta.value).toBe("gone file");
    expect(pending).toEqual([]); // a file the server no longer has is not offered
    press("ArrowUp");
    expect(ta.value).toBe("");
    expect(pending.map((f) => f.name)).toEqual(["pic.png"]);
    press("ArrowUp");
    expect(ta.value).toBe("read this");
    expect(pending.map((f) => f.name)).toEqual(["r.pdf"]);
    expect(press("ArrowUp")).toBe(false);
    press("ArrowDown"); press("ArrowDown"); press("ArrowDown");
    expect(ta.value).toBe("");
    expect(pending).toEqual([]);
  });

  it("files waiting with a draft are never paired with a recalled message", () => {
    const a = chat("a", ["no files here"]);
    select(a);
    type("caption");
    const mine: File = { name: "mine.png", url: "/u/m" };
    pending.push(mine);
    press("ArrowUp");
    expect(ta.value).toBe("no files here");
    expect(pending).toEqual([]);
    press("ArrowDown");
    expect(ta.value).toBe("caption");
    expect(pending).toEqual([mine]);
  });
});

describe("keys", () => {
  it("an open slash or mention menu keeps the arrows", () => {
    const a = chat("a", ["/app-build x"]);
    select(a);
    menuOpen = true;
    expect(press("ArrowUp")).toBe(false);
    menuOpen = false;
    expect(press("ArrowUp")).toBe(true);
    // A recalled "/command" is not typing: no input event, so the menu stays shut.
    expect(ta.value).toBe("/app-build x");
    expect(inputEvents).toBe(0);
    expect(resized).toBeGreaterThan(0);
  });

  it("IME composition, modifiers, a selection and other handlers keep their arrows", () => {
    const a = chat("a", ["x"]);
    select(a);
    type("ab");
    expect(press("ArrowUp", { isComposing: true })).toBe(false);
    expect(press("ArrowUp", { shiftKey: true })).toBe(false);
    expect(press("ArrowUp", { altKey: true })).toBe(false);
    ta.setSelectionRange(0, 2);
    expect(press("ArrowUp")).toBe(false);
    ta.setSelectionRange(2, 2);
    const handled = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    handled.preventDefault();
    ta.dispatchEvent(handled);
    expect(ta.value).toBe("ab");
  });

  it("mounting twice is one handler", () => {
    const a = chat("a", ["one", "two"]);
    select(a);
    expect(() => createComposer(env())).toThrow(/already bound/);
    press("ArrowUp");
    expect(ta.value).toBe("two");
  });
});
