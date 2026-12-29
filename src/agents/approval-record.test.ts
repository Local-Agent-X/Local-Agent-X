// The app's record of what the user answered to each agent's drafts, and the
// one thing it leads to: after a clean run of approvals for a kind of action,
// a suggestion to let the agent do that without asking. The suggestion changes
// nothing, is never made for deleting (or anything else that is not a kind of
// action the user can tick), and is not repeated until a new clean run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Only the session is known. */
const NO_WORK = { operationId: undefined, callContext: undefined };

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-approval-record-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const personal = await import("./personal.js");
const { inboxStore, listInbox } = await import("../inbox/index.js");
const { declineInboxItem, editApprovalDraft, inboxApprovalRequest } = await import("../inbox/approvals.js");
const { approvalRecordOf, CLEAN_APPROVALS_TO_SUGGEST, noteDraftAnswer, recordDraftAnswer } = await import("./approval-record.js");
const { getToolDecision } = await import("../approval-decision.js");

const store = AgentTemplateStore.getInstance();
const CHAT = "chat-steve-record";
const RUN = "agent-run-steve-record";
let agentId = "";
let jobId = "";
let n = 0;

beforeEach(() => {
  const agent = personal.createPersonalAgent({ name: `Steve${n++}`, job: "Manage my email.", chatId: CHAT });
  const updated = personal.updatePersonalAgent(agent.id, { jobs: [{ id: agent.jobs[0].id, name: "Email", purpose: "Manage my email." }] });
  agentId = updated.id;
  jobId = updated.jobs[0].id;
  agentBindings().setRun(RUN, agentId, jobId);
});

afterEach(() => {
  for (const item of inboxStore().list()) inboxStore().dismiss(item.id);
  for (const template of store.list()) if (template.personal) personal.deletePersonalAgent(template.id);
});

/** A draft the run parked, answered the way the inbox route answers it. */
function answer(how: "approved" | "edited" | "declined", toolName = "email_send", sessionId = RUN): void {
  const parked = inboxApprovalRequest({
    toolName, args: { to: "supplier@example.com", subject: `Re: order ${n++}`, body: "Confirmed." },
    callContext: "delegated", reason: "Needs your yes.", jobLabel: "Background task", sessionId,
  })!;
  const edited = how === "edited" ? editApprovalDraft(parked.id, { body: "Confirmed, thanks." }) : undefined;
  const id = edited?.ok ? edited.item.id : parked.id;
  const item = inboxStore().get(id)!;
  declineInboxItem(id); // closes the item; the answer counted is `how`
  noteDraftAnswer(item, how === "declined" ? "declined" : "approved");
}

const suggestions = () => listInbox().items.filter((item) => item.title.includes("without asking?"));

describe("the record", () => {
  it("counts each answer per job and kind of action: as written, after a change, declined", () => {
    answer("approved"); answer("approved"); answer("edited"); answer("declined"); answer("approved");
    expect(approvalRecordOf(agentId)).toEqual([{ jobId, action: "external-comms", approved: 3, edited: 1, declined: 1, streak: 1 }]);
  });

  it("keeps the agent's chat apart from its jobs", () => {
    answer("approved", "email_send", CHAT);
    answer("approved");
    expect(approvalRecordOf(agentId).map((row) => [row.jobId, row.approved])).toEqual([[undefined, 1], [jobId, 1]]);
  });

  it("counts nothing for a parked call that is no personal agent's", () => {
    answer("approved", "email_send", "agent-some-other-run");
    expect(approvalRecordOf(agentId)).toEqual([]);
  });

  it("is forgotten with the agent", () => {
    answer("approved");
    personal.deletePersonalAgent(agentId);
    expect(approvalRecordOf(agentId)).toEqual([]);
  });
});

describe("the suggestion", () => {
  it(`comes after ${CLEAN_APPROVALS_TO_SUGGEST} approvals as written in a row, from the agent, and changes nothing`, () => {
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST - 1; i++) answer("approved");
    expect(suggestions()).toEqual([]);
    answer("approved");
    const [item] = suggestions();
    expect(item.title).toMatch(/^Steve\d+ · Email: let it send messages without asking\?$/);
    expect(item.body).toContain(`last ${CLEAN_APPROVALS_TO_SUGGEST} messages`);
    expect(item.body).toContain("Nothing changes until you do");
    expect(item.from).toMatchObject({ agentId, job: "Email" });
    expect(item.link).toEqual({ sessionId: CHAT });
    expect(item.needsYou).toBe(false);
    expect(item.actions).toBeUndefined();
    // Nothing was freed by it.
    expect(getToolDecision("email_send", RUN, NO_WORK)).toBe("ask");
    expect(store.get(agentId)!.personal!.freed).toBeUndefined();
  });

  it("starts over after a change or a decline", () => {
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST - 1; i++) answer("approved");
    answer("edited");
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST - 1; i++) answer("approved");
    expect(suggestions()).toEqual([]);
    answer("approved");
    expect(suggestions()).toHaveLength(1);
  });

  it("is made once for a clean run, and again only after a new one", () => {
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST + 5; i++) answer("approved");
    expect(recordDraftAnswer({ agentId, jobId, action: "external-comms", answer: "approved" })).toBeNull();
    answer("declined");
    let earned = null;
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST; i++) earned = recordDraftAnswer({ agentId, jobId, action: "external-comms", answer: "approved" });
    expect(earned).toEqual({ agentId, jobId, action: "external-comms", streak: CLEAN_APPROVALS_TO_SUGGEST });
  });

  it("is never made for deleting, shell, secrets or paying, however long the run", () => {
    for (const action of ["destructive", "shell", "secrets", "money"] as const) {
      for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST * 3; i++) {
        expect(recordDraftAnswer({ agentId, jobId, action, answer: "approved" }), action).toBeNull();
      }
    }
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST * 2; i++) answer("approved", "delete_file");
    expect(suggestions()).toEqual([]);
  });

  it("is not made for an agent already free to do that (its draft waited for another reason)", () => {
    personal.updatePersonalAgent(agentId, { freed: { actions: ["external-comms"] } });
    for (let i = 0; i < CLEAN_APPROVALS_TO_SUGGEST; i++) answer("approved");
    expect(suggestions()).toEqual([]);
  });
});
