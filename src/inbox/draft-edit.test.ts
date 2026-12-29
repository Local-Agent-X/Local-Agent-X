// A personal agent's draft can be changed before it is approved. Only what the
// call already carries can change, each argument keeping its kind; the stored
// call is what runs, edited here on the server; what the agent first wrote is
// kept and never leaves the server. Any other parked call cannot be edited.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-inbox-draft-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const personal = await import("../agents/personal.js");
const { inboxStore, listInbox, toInboxView } = await import("./index.js");
const { declineInboxItem, draftOf, editApprovalDraft, inboxApprovalRequest } = await import("./approvals.js");

const store = AgentTemplateStore.getInstance();
const RUN = "agent-run-steve-draft";

beforeEach(() => {
  const agent = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: "chat-steve-draft" });
  agentBindings().setRun(RUN, agent.id, agent.jobs[0].id);
});

afterEach(() => {
  for (const item of inboxStore().list()) { declineInboxItem(item.id); inboxStore().dismiss(item.id); }
  for (const template of store.list()) if (template.personal) store.delete(template.id);
});

const ARGS = { to: ["supplier@example.com"], subject: "Re: order", body: "Confirmed for Tuesday.", html: false };
const park = (sessionId = RUN, args: Record<string, unknown> = ARGS) => inboxApprovalRequest({
  toolName: "email_send", args, callContext: "delegated", reason: "Sending mail needs your yes.", jobLabel: "Background task", sessionId,
})!;

describe("reading a draft", () => {
  it("gives the tool and the arguments the call would run with", () => {
    const item = park();
    const draft = draftOf(item.id);
    expect(draft).toMatchObject({ ok: true, toolName: "email_send", args: ARGS, edited: false });
  });

  it("is refused for a parked call that is no personal agent's, and for an item that is not a parked call", () => {
    const other = park("agent-some-other-run");
    expect(draftOf(other.id)).toMatchObject({ ok: false, status: 404 });
    expect(editApprovalDraft(other.id, { body: "x" })).toMatchObject({ ok: false, status: 404 });
    expect(draftOf("inb_nope")).toMatchObject({ ok: false, status: 404 });
  });
});

describe("changing a draft", () => {
  it("replaces the arguments the call runs with, and the item reads as the edited call", () => {
    const item = park();
    const edited = editApprovalDraft(item.id, { body: "Confirmed for Wednesday.", to: ["supplier@example.com", "ops@example.com"] });
    expect(edited).toMatchObject({ ok: true, edited: true, args: { ...ARGS, body: "Confirmed for Wednesday.", to: ["supplier@example.com", "ops@example.com"] } });
    if (!edited.ok) throw new Error(edited.error);
    const stored = inboxStore().get(edited.item.id)!;
    expect(stored.deferredCall!.args.body).toBe("Confirmed for Wednesday.");
    expect(stored.body).toContain("To: supplier@example.com, ops@example.com");
    expect(stored.body).toContain("You changed this draft");
    expect(stored.needsYou && stored.resolvedAt === undefined).toBe(true);
    expect(stored.createdAt).toBe(item.createdAt);
  });

  it("an answer from a screen still showing the old words runs nothing", () => {
    const item = park();
    const edited = editApprovalDraft(item.id, { body: "Edited." });
    expect(edited.ok && edited.item.id).not.toBe(item.id);
    expect(declineInboxItem(item.id)).toEqual({ ok: false, refused: "changed" });
    expect(listInbox().items.map((i) => i.id)).toEqual([edited.ok && edited.item.id]);
  });

  it("keeps what the agent first wrote, once, and never sends it to a client", () => {
    const item = park();
    const second = editApprovalDraft(item.id, { body: "Second version." });
    const third = second.ok && editApprovalDraft(second.item.id, { body: "Third version." });
    if (!third || !third.ok) throw new Error("not edited");
    const stored = inboxStore().get(third.item.id)!;
    expect(stored.editedFrom).toEqual(ARGS);
    expect(toInboxView(stored)).not.toHaveProperty("editedFrom");
    expect(JSON.stringify(listInbox().items)).not.toContain("editedFrom");
    // What the user reads back is the draft as it is now, not the first version.
    expect(JSON.stringify(draftOf(third.item.id))).not.toContain("Confirmed for Tuesday");
  });

  it("is a new draft to a later run: the same call parked again is its own item", () => {
    const item = park();
    const edited = editApprovalDraft(item.id, { body: "Edited." });
    if (!edited.ok) throw new Error(edited.error);
    const again = park();
    expect(again.id).not.toBe(edited.item.id);
    expect(inboxStore().get(edited.item.id)!.deferredCall!.args.body).toBe("Edited.");
  });
});

describe("what an edit may not do", () => {
  it.each([
    ["add an argument the call did not carry", { attachments: ["C:/secrets.txt"] }, /not one of this draft's arguments/],
    ["write a dispatcher key", { _sessionId: "chat-someone-else" }, /not one of this draft's arguments/],
    ["turn text into a list", { body: ["a", "b"] }, /must stay that/],
    ["turn a list of text into text", { to: "x@example.com" }, /must stay that/],
    ["turn a list of text into a list of something else", { to: [{ address: "x@example.com" }] }, /must stay that/],
    ["turn a switch into text", { html: "yes" }, /must stay that/],
  ])("%s", (_what, edit, error) => {
    const item = park();
    const result = editApprovalDraft(item.id, edit);
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(!result.ok && result.error).toMatch(error);
    const stored = inboxStore().get(item.id)!;
    expect(stored.deferredCall!.args).toEqual(ARGS);
    expect(stored.editedFrom).toBeUndefined();
  });

  it("a list may be emptied and keeps its kind", () => {
    const item = park();
    expect(editApprovalDraft(item.id, { to: [] })).toMatchObject({ ok: true, args: { to: [] } });
  });

  it("an edit that is not a set of arguments is refused", () => {
    const item = park();
    for (const bad of [null, "body", ["body"], 7]) expect(editApprovalDraft(item.id, bad)).toMatchObject({ ok: false, status: 400 });
  });

  it("a draft already answered cannot be changed", () => {
    const item = park();
    declineInboxItem(item.id);
    expect(editApprovalDraft(item.id, { body: "too late" })).toMatchObject({ ok: false, status: 404 });
    expect(inboxStore().get(item.id)!.deferredCall!.args).toEqual(ARGS);
  });
});
