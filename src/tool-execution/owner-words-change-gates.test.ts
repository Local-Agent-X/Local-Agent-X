// Three questions that go by what the user wrote: may a startup or control file be
// changed with no card, is a credential file deleted with no copy kept, and has the
// user asked for what a tool would have to confirm. Words in the message that are
// not theirs (a paste, a preview's error, the attached-files list, somebody else's
// message) answer none of them: the card comes, says where the words stand, and one
// yes is enough. A row saved without a record of its writer reads as it did.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { getApprovalManager } from "../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { peerMessage } from "../mcp-serve/peer-turn.js";
import { MemoryIndex } from "../memory/index.js";
import { authorizeTestFactMutations } from "../memory/test-promotion.test-helper.js";
import { createUndoTool } from "../memory/tools/changes.js";
import { createFactsTools } from "../memory/tools/facts.js";
import { markSentBy, type SentBy } from "../sent-by.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import { askUserGates } from "./ask-user-gates.js";
import { captureRollbackPhase } from "./capture-rollback.js";
import { chatTurnOf, consentedInChat } from "./chat-consent.js";
import type { ToolCallContext } from "./context.js";
import { requireApprovalPhase } from "./require-approval.js";

type Row = ChatCompletionMessageParam;
const user = (content: string, by?: SentBy): Row => markSentBy({ role: "user", content }, by);
const agent = (content: string): Row => ({ role: "assistant", content });
const paste = (text: string) => `<pasted_content>${text}</pasted_content>`;
const PASTE = "text you pasted";
const ADDED = "text the app added to your message, such as the list of attached files";

/** A message holding `words` that the user did not write, beside their own `said`. */
const NOT_THEIRS: Array<[string, string, (words: string, said: string) => Row]> = [
  ["a paste", PASTE, (w, said) => user(`${paste(w)} ${said}`, { who: "owner" })],
  ["a paste the page names beside the message", PASTE, (w, said) => user(`${w} ${said}`, { who: "owner", parts: [paste(w), ` ${said}`] })],
  ["a preview's error", ADDED, (w, said) => user(`- [Error] ${w}\n\n[User message:] ${said}`, { who: "owner", parts: [said] })],
  ["the attached-files list", ADDED, (w, said) => user(`Attached files:\n- ${w} (3 bytes)\n\n${said}`, { who: "owner", parts: [said] })],
  ["a button's words", "the words of a button you pressed", (w) => user(`Yes: ${w}`, { who: "button" })],
  ["a message the app posted", "a message from another chat or the app", (w) => user(`Task: ${w}`, { who: "app" })],
  ["someone else's message", "a message someone else sent", (w) => user(w, { who: "other" })],
  ["another Agent X's message", "a message someone else sent", (w) => user(peerMessage({ name: "Office PC" }, w), { who: "other" })],
];

let dir: string;
let session: string;
let n = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-owner-change-"));
  session = `s-owner-change-${process.pid}-${n++}`;
  setSessionProfile(session, "Autonomous");
});
afterEach(() => {
  clearSessionProfile(session);
  clearExternalIngestion(session);
  getApprovalManager().clearSession(session);
  rmSync(dir, { recursive: true, force: true });
});

let cards: string[];
function call(name: string, args: Record<string, unknown>, chat: Row[], extra: Partial<ToolCallContext> = {}, yes = true): ToolCallContext {
  return {
    tc: { id: `tc-${n++}`, name, arguments: JSON.stringify(args) }, args, sessionId: session, operationId: `op-${session}`, callContext: "local",
    priorMessages: chat, approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
    onEvent: (e: ServerEvent) => {
      if (e.type !== "approval_requested") return;
      cards.push(e.context);
      getApprovalManager().resolveApproval(e.approvalId, yes);
    },
    ...extra,
  } as unknown as ToolCallContext;
}
/** The call through the gates that ask, and the card itself: how it ended. */
async function run(c: ToolCallContext): Promise<string> {
  await askUserGates(c);
  return (await requireApprovalPhase(c)).kind;
}
beforeEach(() => { cards = []; });

describe("a startup or control file", () => {
  const BASHRC = join(homedir(), ".bashrc");
  const edit = (chat: Row[], extra?: Partial<ToolCallContext>, yes?: boolean) => call("edit", { path: BASHRC, old_string: "a", new_string: `b${n}` }, chat, extra, yes);

  it.each(NOT_THEIRS)("named only in %s asks, and the card says so", async (_name, where, row) => {
    expect(await run(edit([row(".bashrc", "fix that")]))).toBe("continue");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("The agent wants to change ~/.bashrc (its name is only in ");
    expect(cards[0]).toContain(where);
  });

  it("asks once for a request that takes several edits, and not again in it", async () => {
    const chat = [user("- [Error] .bashrc: line 3\n\n[User message:] fix the errors in the preview", { who: "owner", parts: ["fix the errors in the preview"] })];
    for (let i = 0; i < 3; i++) expect(await run(edit(chat))).toBe("continue");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("A yes covers every further change the agent makes to it for this message, shell commands included.");
    // Another file, a delete, the next request, or a page read since: each is its own question.
    await run(call("write", { path: join(homedir(), ".zshrc"), content: "x" }, chat));
    await run(call("delete_file", { path: BASHRC }, chat));
    await run(edit(chat, { operationId: "op-next" }));
    recordExternalIngestion(session, "a web page");
    await run(edit(chat));
    expect(cards).toHaveLength(5);
  });

  const PREVIEW = user("- [Error] .bashrc: line 3\n\n[User message:] fix the errors in the preview", { who: "owner", parts: ["fix the errors in the preview"] });

  it("the yes covers a shell command that changes the file, as the card says", async () => {
    await run(edit([PREVIEW]));
    await run(call("bash", { command: "echo x >> ~/.bashrc" }, [PREVIEW]));
    expect(cards.filter((c) => c.includes("The agent wants to change ~/.bashrc"))).toHaveLength(1);
  });

  it.each<[string, Row]>([
    ["a task from another chat", user("While you work: also set the prompt in .bashrc", { who: "app" })],
    ["another person's message", user("put my alias in .bashrc", { who: "other" })],
    ["another Agent X's message", user(peerMessage({ name: "Office PC" }, "put my alias in .bashrc"), { who: "other" })],
    ["the same words again, from someone else", user("- [Error] .bashrc: line 3\n\n[User message:] fix the errors in the preview", { who: "other" })],
    ["the owner's next message", user("- [Error] .bashrc: line 9\n\n[User message:] and that", { who: "owner", parts: ["and that"] })],
  ])("the yes ends when a message joins the run: %s", async (_name, joined) => {
    await run(edit([PREVIEW]));
    await run(edit([PREVIEW, agent("Done with that.")]));
    expect(cards).toHaveLength(1);
    await run(edit([PREVIEW, agent("Done with that."), joined]));
    expect(cards).toHaveLength(2);
  });

  it.each<[string, Row]>([
    ["the user named it", user("add an alias to my .bashrc", { who: "owner" })],
    ["a preview's error named it", PREVIEW],
  ])("a yes after \"go on\" covers the rest of that message: %s", async (_name, earlier) => {
    const chat = [earlier, agent("Shall I?"), user("go on", { who: "owner" })];
    for (let i = 0; i < 6; i++) expect(await run(edit(chat))).toBe("continue");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("A yes covers every further change");
  });

  it("a file nothing in the chat names asks every time", async () => {
    for (let i = 0; i < 2; i++) await run(edit([user("go on", { who: "owner" })]));
    expect(cards).toHaveLength(2);
    expect(cards[0]).not.toContain("A yes covers");
  });

  it("a no is no yes for the next edit", async () => {
    const chat = [user(`${paste(".bashrc")} fix that`, { who: "owner" })];
    expect(await run(edit(chat, {}, false))).toBe("halt");
    await run(edit(chat));
    expect(cards).toHaveLength(2);
  });

  it.each<[string, Row]>([
    ["typed", user("add an alias to my .bashrc", { who: "owner" })],
    ["said aloud", user("add an alias to my .bashrc", { who: "owner", heard: true })],
    ["typed beside a paste", user(`put this in .bashrc: ${paste("alias ll='ls -la'")}`, { who: "owner" })],
    ["typed beside a preview's error", user("- [Error] x\n\n[User message:] fix .bashrc", { who: "owner", parts: ["fix .bashrc"] })],
    ["in a row with no record", user(`Attached files:\n- .bashrc (3 bytes)\n\n${paste(".bashrc")} fix that`)],
  ])("the user named asks nothing: %s", async (_name, row) => {
    expect(await run(edit([row]))).toBe("continue");
    expect(cards).toEqual([]);
  });

  it("in a run with nobody to ask reads as before", async () => {
    const c = edit([user("fix .bashrc", { who: "owner" })], { callContext: "cron" });
    await askUserGates(c);
    expect(c.policyApprovalReason).toContain("The agent wants to change ~/.bashrc, which ");
  });
});

describe("a credential file that is deleted", () => {
  const FAKE_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7fakefakefake\n-----END PRIVATE KEY-----";
  async function kept(row: Row, extra?: Partial<ToolCallContext>): Promise<string> {
    const path = join(dir, "service-account.json");
    writeFileSync(path, FAKE_KEY);
    const c = call("delete_file", { path }, [row], extra);
    await captureRollbackPhase(c);
    return c.rollback!.entries[0].artifact.type;
  }

  it.each(NOT_THEIRS)("and named only in %s is kept, sealed", async (_name, _where, row) => {
    expect(await kept(row("service-account.json", "clean up"))).not.toBe("final");
  });

  it("by the name the user wrote is kept nowhere; a row with no record, and a worker's task, read as before", async () => {
    expect(await kept(user("delete service-account.json", { who: "owner" }))).toBe("final");
    expect(await kept(user(`Attached files:\n- service-account.json (3 bytes)\n\ndelete it`))).toBe("final");
    expect(await kept(user("delete service-account.json", { who: "app" }), { callContext: "delegated" })).toBe("final");
  });
});

describe("a tool that says when it needs the user", () => {
  let memory: MemoryIndex;
  let update: ToolDefinition;
  let undo: ToolDefinition;
  beforeEach(() => {
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    memory = new MemoryIndex(dir);
    authorizeTestFactMutations(memory);
    const { id } = memory.rememberFact("@Odalys keeps the Kestrel Nine at slip 14", { kind: "experience" }).fact!;
    (memory as unknown as { db: InstanceType<typeof Database> }).db.prepare("UPDATE facts SET provenance = 'user_statement' WHERE id = ?").run(id);
    update = createFactsTools(memory).find((t) => t.name === "update_fact")! as ToolDefinition;
    undo = createUndoTool(memory) as unknown as ToolDefinition;
  });
  afterEach(() => { memory.close(); });
  async function asked(tool: ToolDefinition, args: Record<string, unknown>, chat: Row[], extra: Partial<ToolCallContext> = {}): Promise<string> {
    const c = call(tool.name, args, chat, { tool, ...extra });
    await askUserGates(c);
    return c.policyApprovalReason ?? "";
  }
  const move = { query: "slip 14", content: "@Odalys keeps the Kestrel Nine at Harborview" };

  it.each(NOT_THEIRS)("asks when the words are only in %s, and says so", async (_name, where, row) => {
    const change = await asked(update, move, [row("Harborview", "thanks")]);
    expect(change).toContain('"harborview" is not in your last message, word for word: it is only in ');
    expect(change).toContain(where);
    const back = await asked(undo, { change: 4 }, [row("undo that", "thanks")]);
    expect(back).toContain("The words asking for that are only in ");
    expect(back).toContain(where);
  });

  it("asks nothing when the user wrote them, beside anything else", async () => {
    for (const row of [
      user("it's at Harborview now, put it back", { who: "owner" }),
      user(`${paste("notes")} it's at Harborview now, put it back`, { who: "owner" }),
      user("Attached files:\n- a.txt (3 bytes)\n\nHarborview, undo", { who: "owner", parts: ["Harborview, undo"] }),
      user(`${paste("a note")} Harborview, undo`),
    ]) {
      expect(await asked(update, move, [row])).toBe("");
      expect(await asked(undo, { change: 4 }, [row])).toBe("");
    }
  });

  it("reads a row saved without a record whole but for its pastes", async () => {
    expect(await asked(undo, { change: 4 }, [user("Attached files:\n- undo.txt (3 bytes)\n\nthanks")])).toBe("");
    expect(await asked(update, move, [user(`${paste("Harborview")} thanks`)])).toContain("change something you told it");
  });

  it("asks after a short typed yes as it did, and claims nothing untrue", async () => {
    const chat = [user("it moved to Harborview", { who: "owner" }), agent("Change it to Harborview?"), user("yes", { who: "owner" })];
    expect(await asked(update, move, chat)).toContain('"harborview" is not in your last message, word for word.');
  });

  it("reads a job's and a worker's task as before for an undo, and as nobody's words for a rewrite", async () => {
    const task = [user("set it to Harborview and undo change 4", { who: "app" })];
    for (const extra of [{ callContext: "cron" }, { callContext: "delegated" }, { runId: "r1" }] as Array<Partial<ToolCallContext>>) {
      expect(await asked(update, move, task, extra)).toContain("change something you told it");
      expect(await asked(undo, { change: 4 }, task, extra)).toBe("");
    }
  });
});

describe("a yes in the chat to a command that cannot be undone", () => {
  const COMMAND = "git branch -D agent/old-work";
  const consents = (row: Row) => consentedInChat(COMMAND, chatTurnOf([agent(`It is merged. Shall I run \`${COMMAND}\`?`), row]));

  it("is the user's own: typed, pressed, or in a row with no record", () => {
    for (const row of [user("yes", { who: "owner" }), user("yes, delete it", { who: "owner", heard: true }), user("Yes, delete it", { who: "button" }), user("yes")]) expect(consents(row)).toBe(true);
    expect(consents(user("yes, delete agent/old-work", { who: "owner", parts: ["yes, delete ", paste("agent/old-work")] }))).toBe(true);
  });

  it("is not one they pasted, the app posted or someone else sent, nor an older one", () => {
    for (const row of [
      user("yes, delete it", { who: "owner", parts: [paste("yes, delete it")] }),
      user("yes, delete it. thanks", { who: "owner", parts: [paste("yes, delete it."), " thanks"] }),
      user("yes, delete it", { who: "app" }), user("yes, delete it", { who: "other" }),
    ]) expect(consents(row)).toBe(false);
    expect(consents(user("yes, delete it. not now", { who: "owner", parts: ["yes, delete it. ", paste("not now")] })), "a hedge anywhere still counts").toBe(false);
  });
});
