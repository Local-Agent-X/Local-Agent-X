import { describe, expect, it, vi } from "vitest";

import { markHarnessRow, type HarnessRowKind } from "../harness-rows.js";
import type { Session } from "../types.js";
import { cleanModelTitle, hasNameOfItsOwn, nameChatAfterReply, nameChatAtFirstMessage, titleFromFirstMessage } from "./chat-title.js";

const first = "hey can you take a look at this, the invoice total looks off by about forty dollars";

function chat(overrides: Partial<Session> = {}): Session {
  return {
    id: "c1",
    title: titleFromFirstMessage(first),
    messages: [
      { role: "user", content: first },
      { role: "assistant", content: "The shipping line is counted twice." },
    ],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as Session;
}

describe("hasNameOfItsOwn", () => {
  it("is false while the title is the start of what the user typed, and where that cannot be told", () => {
    expect(hasNameOfItsOwn(chat())).toBe(false);
    expect(hasNameOfItsOwn(chat({ messages: [] }), first)).toBe(false);
    expect(hasNameOfItsOwn(chat({ title: "Invoice total", messages: [] }))).toBe(false);
    expect(hasNameOfItsOwn(chat({ title: "" }))).toBe(false);
  });

  it("is true once a model or the user named it", () => {
    expect(hasNameOfItsOwn(chat({ title: "Invoice total off by $40" }))).toBe(true);
    expect(hasNameOfItsOwn(chat({ title: "Invoice total", messages: [] }), first)).toBe(true);
  });
});

describe("nameChatAfterReply", () => {
  it("replaces the first-message title with the model's name and saves the chat", async () => {
    const session = chat();
    const save = vi.fn();
    const name = vi.fn(async () => "Invoice total off by $40");
    await nameChatAfterReply({ session, reply: "The shipping line is counted twice.", save, name });
    expect(name).toHaveBeenCalledWith({ userMessage: first, reply: "The shipping line is counted twice." });
    expect(session.title).toBe("Invoice total off by $40");
    expect(save).toHaveBeenCalledWith(session);
  });

  it("leaves a chat the user renamed, or one the app named, alone", async () => {
    const session = chat({ title: "Shop invoices" });
    const name = vi.fn(async () => "Invoice total");
    const save = vi.fn();
    await nameChatAfterReply({ session, reply: "ok", save, name });
    expect(name).not.toHaveBeenCalled();
    expect(session.title).toBe("Shop invoices");
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps a rename made while the naming call ran", async () => {
    const session = chat();
    const save = vi.fn();
    const name = vi.fn(async () => { session.title = "Mine"; return "Invoice total"; });
    await nameChatAfterReply({ session, reply: "ok", save, name });
    expect(session.title).toBe("Mine");
    expect(save).not.toHaveBeenCalled();
  });

  // Live 2026-12-21: the digest row every chat now saves made the count of
  // user rows two, and no new chat was named.
  it.each<HarnessRowKind>(["digest", "recall", "completion", "nudge", "context"])(
    "does not take a saved %s row for something the user typed",
    async (kind) => {
      const row = () => markHarnessRow({ role: "user", content: "written by the harness" }, kind);
      for (const at of [0, 1]) {
        const session = chat();
        session.messages.splice(at, 0, row());
        const name = vi.fn(async () => "Invoice total");
        await nameChatAfterReply({ session, reply: "ok", save: vi.fn(), name });
        expect(name).toHaveBeenCalledWith({ userMessage: first, reply: "ok" });
        expect(session.title).toBe("Invoice total");
      }
    },
  );

  it("names a chat still without a name after a later reply, and only until it has one", async () => {
    const session = chat();
    const name = vi.fn(async (): Promise<string | null> => null);
    await nameChatAfterReply({ session, reply: "Hi!", save: vi.fn(), name });
    expect(session.title).toBe(titleFromFirstMessage(first));

    session.messages.push({ role: "user", content: "and the tax?" }, { role: "assistant", content: "Fine." });
    name.mockResolvedValue("Invoice tax");
    await nameChatAfterReply({ session, reply: "Fine.", save: vi.fn(), name });
    expect(name).toHaveBeenLastCalledWith({ userMessage: first, latestMessage: "and the tax?", reply: "Fine." });
    expect(session.title).toBe("Invoice tax");

    await nameChatAfterReply({ session, reply: "Fine.", save: vi.fn(), name });
    expect(name).toHaveBeenCalledTimes(2);
  });

  it("keeps the first-message title when the model gives no name or the call throws", async () => {
    for (const name of [vi.fn(async () => null), vi.fn(async () => { throw new Error("offline"); })]) {
      const session = chat();
      const save = vi.fn();
      await nameChatAfterReply({ session, reply: "ok", save, name });
      expect(session.title).toBe(titleFromFirstMessage(first));
      expect(save).not.toHaveBeenCalled();
    }
  });
});

// The owner never wants to read the first words of a message as the chat's
// name (2026-12-22): the name is written while the reply is, and every tab is
// told it is coming, then what it is.
describe("nameChatAtFirstMessage", () => {
  const fresh = () => chat({ messages: [] });
  /** The call returns at once; the name lands a few ticks later. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("says a name is being written, then names the chat from the message alone and says the name", async () => {
    const session = fresh();
    const save = vi.fn();
    const announce = vi.fn();
    const name = vi.fn(async () => "Invoice total off by $40");
    nameChatAtFirstMessage({ session, message: first, save, announce, name });
    expect(announce.mock.calls).toEqual([[null]]);
    expect(session.title).toBe(titleFromFirstMessage(first));
    await settled();
    expect(name).toHaveBeenCalledWith({ userMessage: first });
    expect(session.title).toBe("Invoice total off by $40");
    expect(save).toHaveBeenCalledWith(session);
    expect(announce.mock.calls).toEqual([[null], ["Invoice total off by $40"]]);
  });

  it("names a slash command's chat from what the user typed", async () => {
    const { expandSlashCommand } = await import("../slash-commands.js");
    const expanded = expandSlashCommand("/greenfield Label Check: scan a supplement label")!.agentMessage;
    const session = fresh();
    session.title = titleFromFirstMessage(expanded);
    const name = vi.fn(async () => "Label Check app");
    nameChatAtFirstMessage({ session, message: expanded, save: vi.fn(), announce: vi.fn(), name });
    await settled();
    expect(name).toHaveBeenCalledWith({ userMessage: "/greenfield Label Check: scan a supplement label" });
    expect(session.title).toBe("Label Check app");
  });

  it("tells the tabs the title it keeps when the model gives no name or the call throws", async () => {
    for (const name of [vi.fn(async () => null), vi.fn(async () => { throw new Error("offline"); }), vi.fn(() => { throw new Error("no client"); })]) {
      const session = fresh();
      const save = vi.fn();
      const announce = vi.fn();
      nameChatAtFirstMessage({ session, message: first, save, announce, name });
      await settled();
      expect(session.title).toBe(titleFromFirstMessage(first));
      expect(save).not.toHaveBeenCalled();
      expect(announce.mock.calls).toEqual([[null], [titleFromFirstMessage(first)]]);
    }
  });

  it("asks no model for a chat the app named or a message with nothing typed, and says its title at once", () => {
    for (const [title, message] of [["Agent X on Office PC: weekly", first], ["", ""]]) {
      const session = fresh();
      session.title = title;
      const name = vi.fn(async () => "Invoice total");
      const announce = vi.fn();
      nameChatAtFirstMessage({ session, message, save: vi.fn(), announce, name });
      expect(name).not.toHaveBeenCalled();
      expect(announce.mock.calls).toEqual([[title]]);
    }
  });

  it("keeps a rename made while the naming call ran, and says that name", async () => {
    const session = fresh();
    const save = vi.fn();
    const announce = vi.fn();
    const name = vi.fn(async () => { session.title = "Mine"; return "Invoice total"; });
    nameChatAtFirstMessage({ session, message: first, save, announce, name });
    await settled();
    expect(session.title).toBe("Mine");
    expect(save).not.toHaveBeenCalled();
    expect(announce).toHaveBeenLastCalledWith("Mine");
  });

  // A reply that ends before the first-message name is in must not start a
  // second naming call for the same chat.
  it("a reply waits for the name still being written instead of asking again", async () => {
    const session = fresh();
    let finish!: (title: string | null) => void;
    const atSend = vi.fn(() => new Promise<string | null>((resolve) => { finish = resolve; }));
    nameChatAtFirstMessage({ session, message: first, save: vi.fn(), announce: vi.fn(), name: atSend });
    await settled();
    session.messages.push({ role: "user", content: first }, { role: "assistant", content: "Counted twice." });
    const afterReply = vi.fn(async () => "A second name");
    const done = nameChatAfterReply({ session, reply: "Counted twice.", save: vi.fn(), name: afterReply });
    finish("Invoice total off by $40");
    await done;
    expect(afterReply).not.toHaveBeenCalled();
    expect(session.title).toBe("Invoice total off by $40");
  });

  it("a reply names the chat, and says so, when its first message gave no name", async () => {
    const session = fresh();
    nameChatAtFirstMessage({ session, message: first, save: vi.fn(), announce: vi.fn(), name: async () => null });
    await settled();
    session.messages.push({ role: "user", content: first }, { role: "assistant", content: "Counted twice." });
    const announce = vi.fn();
    await nameChatAfterReply({ session, reply: "Counted twice.", save: vi.fn(), announce, name: async () => "Invoice total" });
    expect(session.title).toBe("Invoice total");
    expect(announce.mock.calls).toEqual([["Invoice total"]]);
  });
});

describe("cleanModelTitle", () => {
  it("strips quotes, a trailing period and line breaks", () => {
    expect(cleanModelTitle('"Invoice total off."')).toBe("Invoice total off");
    expect(cleanModelTitle("Invoice\ntotal")).toBe("Invoice total");
  });

  it("refuses an empty, non-text or overlong title", () => {
    expect(cleanModelTitle("")).toBeNull();
    expect(cleanModelTitle(42)).toBeNull();
    expect(cleanModelTitle("x".repeat(61))).toBeNull();
  });
});
