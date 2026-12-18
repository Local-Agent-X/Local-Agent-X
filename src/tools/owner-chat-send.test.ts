// Whom a send may name: in the owner's own chat turn, anyone they name; in
// every other run, only the owner and the Allowed list. Being on the Allowed
// list lets someone command the agent, so it must not be the price of being
// written to (owner-chat-send.ts ownersOwnTurn).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WhoAsked } from "../tool-execution/who-asked.js";

const asked = vi.hoisted(() => ({ kind: "you-clean" as WhoAsked["kind"], calls: [] as unknown[] }));
vi.mock("../tool-execution/who-asked.js", async (orig) => ({
  ...(await orig<typeof import("../tool-execution/who-asked.js")>()),
  whoAsked: (ctx: unknown) => {
    asked.calls.push(ctx);
    return asked.kind === "you-read-outside" ? { kind: asked.kind, sources: ["web"] }
      : asked.kind === "someone-else" ? { kind: asked.kind, by: "a WhatsApp contact" }
      : asked.kind === "no-one" ? { kind: asked.kind, run: "a scheduled job" }
      : { kind: asked.kind };
  },
}));

import { ownerChatSendTool, type OwnerChat } from "./owner-chat-send.js";

const sent: string[] = [];
const chat: OwnerChat = {
  state: "connected", owners: ["15551234567"], authorized: ["15551234567", "16505550199"],
  send: async (target) => { sent.push(target); return true; },
  sendImage: async (target) => { sent.push(target); return true; },
  sendVideo: async (target) => { sent.push(target); return true; },
};
const tool = ownerChatSendTool({
  tool: "whatsapp_send", app: "WhatsApp", format: "whatsapp", description: "d", textHint: "t",
  target: { arg: "phone", noun: "number", description: "Optional. A phone number to send to.", scope: "the owner's own number or an allowed number" },
  notSetUp: "n", connectHint: "c", noOwner: "o", maxVideoMb: 16, normalize: (s) => s.replace(/\D/g, ""), open: () => chat,
});
const send = (callContext: string, phone: string) =>
  tool.execute({ text: `hi ${callContext} ${asked.kind} ${phone}`, phone, _callContext: callContext, _sessionId: "chat-1" });

afterEach(() => { sent.length = 0; asked.calls.length = 0; asked.kind = "you-clean"; });

describe("a send to someone not on the Allowed list", () => {
  it("goes out in the owner's own chat turn, read from the call's own session", async () => {
    const r = await send("local", "+1 (212) 555-0142");
    expect(r.isError).toBeFalsy();
    expect(sent).toEqual(["+1 (212) 555-0142"]);
    expect(asked.calls).toEqual([{ callContext: "local", sessionId: "chat-1" }]);
  });

  it("goes out after the owner's turn read outside content (the profile and private-content gates still judge it)", async () => {
    asked.kind = "you-read-outside";
    expect((await send("local", "12125550142")).isError).toBeFalsy();
  });

  it.each(["cron", "delegated", "api"])("is refused for a %s run", async (callContext) => {
    const r = await send(callContext, "12125550142");
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not an authorized number.*Outside the owner's own chat/);
    expect(sent).toEqual([]);
  });

  it.each(["someone-else", "no-one", "unrecorded"] as const)("is refused in a chat turn %s started", async (kind) => {
    asked.kind = kind;
    expect((await send("local", "12125550142")).isError).toBe(true);
    expect(sent).toEqual([]);
  });

  it("is refused when the call carries no context at all", async () => {
    const r = await tool.execute({ text: "hi", phone: "12125550142" });
    expect(r.isError).toBe(true);
    expect(sent).toEqual([]);
  });

  it("refuses a target with no digits in it, in the owner's turn too", async () => {
    const r = await send("local", "my brother");
    expect(r.isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("what does not change", () => {
  it("an Allowed number and the owner's own chat go out from a scheduled job as before", async () => {
    expect((await send("cron", "+1 650 555 0199")).isError).toBeFalsy();
    expect((await tool.execute({ text: "reminder", _callContext: "cron" })).isError).toBeFalsy();
    expect(sent).toEqual(["+1 650 555 0199", "15551234567"]);
  });

  it("the tool tells the model who it may name, here and elsewhere", () => {
    const params = tool.parameters as { properties: { phone: { description: string } } };
    expect(params.properties.phone.description).toMatch(/In the owner's own chat, any number they name; anywhere else, only the owner's own number or an allowed number/);
  });
});
