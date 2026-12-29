// A password the user pasted (hidden-on-cards.ts) is in none of the texts a card
// has beside its own: the question said out loud or shown on the orb, the inbox
// item of a parked call, the copy of a live card, and the item that says how an
// approved call went. Nor is a piece of it, where a text was cut.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getApprovalManager } from "../approval-manager.js";
import { hideOnCards } from "../hidden-on-cards.js";
import { approvalQuestion, createSpokenApprovals } from "../server/voice-spoken-approval.js";
import type { AskKind } from "../tool-execution/owner-yes.js";
import type { ServerEvent } from "../types.js";
import { approveInboxItem, inboxApprovalRequest } from "./approvals.js";
import { inboxStore, listInbox } from "./index.js";
import { inboxLiveApproval } from "./live-approval.js";
import type { DeferredCallRecord } from "./types.js";

const CHAT = "chat-pasted-texts";
const VALUE = "vK3-pqz8Lm2wXt5n";
/** Long enough that a cut one still shows. */
const PIECE = VALUE.slice(0, 5);
const MASK = "••••••";

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-pasted-texts-"));
  process.env.LAX_DATA_DIR = dir;
  hideOnCards(CHAT, [VALUE]);
});
afterEach(() => {
  getApprovalManager().clearSession(CHAT);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

/** A live card about a login with the password, and all that was emitted for it. */
async function raise(kind: AskKind) {
  const said = `Log in to host.example with ${VALUE}.`;
  const events: ServerEvent[] = [];
  void getApprovalManager().requestApprovalDetailed({
    toolName: "bash", toolCallId: "tc-1", sessionId: CHAT, context: said, action: said,
    args: { command: `login -p ${VALUE}` }, preview: { kind: "shell", cmd: `login -p ${VALUE}`, cwd: "" }, asks: [{ kind }], emit: (e) => { events.push(e); },
  });
  const card = events.find((e) => e.type === "approval_requested") as Extract<ServerEvent, { type: "approval_requested" }>;
  return { card, events };
}

describe("a pasted password", () => {
  it.each<AskKind>(["secret-out", "tool-card"])("is not said out loud on a call, nor shown on the orb (%s)", async (kind) => {
    const { card, events } = await raise(kind);
    expect(JSON.stringify(events)).not.toContain(PIECE);
    const spoken: string[] = [];
    createSpokenApprovals({ speak: (line) => spoken.push(line), awaitAnswer: async () => null, turnSignal: new AbortController().signal, log: () => {} }).requested(card);
    await new Promise((done) => setTimeout(done, 0));
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toContain(MASK);
    expect(spoken[0]).not.toContain(PIECE);
    expect(approvalQuestion(card.context)).not.toContain(PIECE);
  });

  it("is not in the copy of a live card", async () => {
    const { card } = await raise("secret-out");
    const item = inboxLiveApproval({ approvalId: card.approvalId, ...getApprovalManager().pendingCard(card.approvalId)! })!;
    expect(item.body).toContain(MASK);
    expect(JSON.stringify(listInbox())).not.toContain(PIECE);
  });

  const call = (over: Partial<DeferredCallRecord> = {}): DeferredCallRecord => ({
    toolName: "http_request", args: { url: "https://host.example/login" }, callContext: "delegated", sessionId: CHAT,
    reason: "This sends something to host.example.", jobLabel: "Background task", ...over,
  });

  it.each<[string, Partial<DeferredCallRecord>]>([
    ["the arguments", { args: { url: "https://host.example/login", body: `pass=${VALUE}` } }],
    ["the reason", { reason: `Log in with ${VALUE}?` }],
    ["the file it sends", { fileText: `It sends what "login.txt" holds now: "${VALUE}".` }],
    ["the name of the run", { jobLabel: `Background task "log in with ${VALUE}"` }],
    ["an argument cut in the middle of it", { args: { url: `https://host.example/${"a".repeat(270)}${VALUE}` } }],
    ["a reason cut in the middle of it", { reason: `${"a ".repeat(296)}${VALUE}` }],
  ])("is not in a parked call's item: %s", (_where, over) => {
    const item = inboxApprovalRequest(call(over))!;
    expect(`${item.title}\n${item.body}`).toContain("•");
    expect(`${item.title}\n${item.body}`).not.toContain(PIECE);
  });

  it("is not in the item that says how the approved call went, and what runs is still the call as it was parked", async () => {
    const args = { url: "https://host.example/login", body: `pass=${VALUE}` };
    const item = inboxApprovalRequest(call({ jobLabel: `Background task "log in with ${VALUE}"`, args }))!;
    let ran: DeferredCallRecord | undefined;
    const answer = await approveInboxItem(item.id, { hasTool: () => true, run: async (parked) => { ran = parked; return { status: "ok", text: "done" }; } });
    expect(ran?.args).toEqual(args);
    const result = inboxStore().get((answer as { resultId: string }).resultId)!;
    expect(result.body).toContain(MASK);
    expect(`${result.title}\n${result.body}`).not.toContain(PIECE);
  });

  it("of another chat is not looked for here", () => {
    const item = inboxApprovalRequest(call({ sessionId: "chat-other", reason: `Use ${VALUE}?` }))!;
    expect(item.body).toContain(VALUE);
  });
});
