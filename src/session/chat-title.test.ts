import { describe, expect, it, vi } from "vitest";

import { markHarnessRow, type HarnessRowKind } from "../harness-rows.js";
import type { Session } from "../types.js";
import { cleanModelTitle, nameChatAfterReply, titleFromFirstMessage } from "./chat-title.js";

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
