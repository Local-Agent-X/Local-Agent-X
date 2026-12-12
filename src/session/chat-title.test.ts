import { describe, expect, it, vi } from "vitest";

import type { Session } from "../types.js";
import { cleanModelTitle, nameChatFromFirstExchange, titleFromFirstMessage } from "./chat-title.js";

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

describe("nameChatFromFirstExchange", () => {
  it("replaces the first-message title with the model's name and saves the chat", async () => {
    const session = chat();
    const save = vi.fn();
    const name = vi.fn(async () => "Invoice total off by $40");
    await nameChatFromFirstExchange({ session, reply: "The shipping line is counted twice.", save, name });
    expect(name).toHaveBeenCalledWith({ userMessage: first, reply: "The shipping line is counted twice." });
    expect(session.title).toBe("Invoice total off by $40");
    expect(save).toHaveBeenCalledWith(session);
  });

  it("leaves a chat the user renamed, or one the app named, alone", async () => {
    const session = chat({ title: "Shop invoices" });
    const name = vi.fn(async () => "Invoice total");
    const save = vi.fn();
    await nameChatFromFirstExchange({ session, reply: "ok", save, name });
    expect(name).not.toHaveBeenCalled();
    expect(session.title).toBe("Shop invoices");
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps a rename made while the naming call ran", async () => {
    const session = chat();
    const save = vi.fn();
    const name = vi.fn(async () => { session.title = "Mine"; return "Invoice total"; });
    await nameChatFromFirstExchange({ session, reply: "ok", save, name });
    expect(session.title).toBe("Mine");
    expect(save).not.toHaveBeenCalled();
  });

  it("names only after the first exchange", async () => {
    const session = chat();
    session.messages.push({ role: "user", content: "and the tax?" }, { role: "assistant", content: "Fine." });
    const name = vi.fn(async () => "Invoice total");
    await nameChatFromFirstExchange({ session, reply: "Fine.", save: vi.fn(), name });
    expect(name).not.toHaveBeenCalled();
  });

  it("keeps the first-message title when the model gives no name or the call throws", async () => {
    for (const name of [vi.fn(async () => null), vi.fn(async () => { throw new Error("offline"); })]) {
      const session = chat();
      const save = vi.fn();
      await nameChatFromFirstExchange({ session, reply: "ok", save, name });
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
