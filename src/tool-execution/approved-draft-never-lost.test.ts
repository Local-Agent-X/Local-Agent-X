// An approval never closes on a call that neither ran nor waits. A chat turn
// nobody watched parks its call and ends; what the call still asks when the
// owner approves it goes back to their inbox, naming only what is new, and the
// next yes runs it. Drafts saved before a draft kept its reasons run on the
// sentence the owner read.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchApprovedCall, type ApprovedCallDeps } from "./approved-call.js";
import { deferUnattendedCall } from "./deferred-call.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";
import { executeToolCalls } from "./execute-tool.js";
import { needsUser, blocked } from "../tools/result-helpers.js";
import { bodyFromFile } from "../tools/http-body-file.js";
import { unattendedCall, userGrantOf } from "./internal-args.js";
import { FLOOR_LINES, isFloor, EVERY_KIND, type AskKind } from "./owner-yes.js";
import { inboxStore } from "../inbox/index.js";
import { approveInboxItem } from "../inbox/approvals.js";
import { activeChats, type ActiveChat } from "../chat-ws/state.js";
import { clearSessionProfile, getSessionProfile, saveProfileName, setSessionProfile } from "../autonomy/profile-store.js";
import { PROFILE_NAMES, tighterProfile, type ProfileName } from "../autonomy/profiles.js";
import { agentBindings } from "../session/agent-binding.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { SecurityLayer } from "../security/index.js";
import type { CallContext } from "./context.js";
import type { ServerEvent, ToolDefinition } from "../types.js";

let n = 0;
/** A session of its own for each test: a tool has only so many calls a minute. */
let CHAT = "";
const URL_ = "https://api.example.test/v1/reports";
const prev = process.env.LAX_DATA_DIR;
let dir: string;
let ran: unknown[];
/** What the tool itself asks for before it runs, and the reason a rule finds. */
let toolAsks: AskKind | null;
let ruleAsks: string | null;

const http = {
  name: "http_request", description: "stub", parameters: { type: "object", properties: {} },
  confirmWithUser: async () => ruleAsks ?? undefined,
  execute: async (args: Record<string, unknown>) => {
    const asks = toolAsks ? [{ kind: toolAsks }] : [];
    // A gate in the tool shows a card unless it is told nobody can answer one.
    if (toolAsks && userGrantOf(args, asks) === undefined && !unattendedCall(args)) throw new Error("a card nobody would see");
    if (toolAsks && userGrantOf(args, asks) === undefined) return needsUser(blocked("BLOCKED: nobody to ask.", { layer: "approval", recovery: "Wait." }), "WHAT IS NEW.", asks);
    ran.push(args.url);
    return { content: "sent" };
  },
} as unknown as ToolDefinition;

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-never-lost-"));
  mkdirSync(join(dir, "workspace"));
  process.env.LAX_DATA_DIR = dir;
  saveProfileName("Normal");
  CHAT = `chat-never-lost-${++n}`;
  ran = []; toolAsks = null; ruleAsks = null;
});
afterEach(() => {
  activeChats.delete(CHAT);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const security = () => new SecurityLayer(join(dir, "workspace"), "workspace");
const waiting = () => inboxStore().list().filter((i) => i.kind === "approval" && i.needsYou && i.resolvedAt === undefined);
const dispatch = (session: string, context: CallContext, op: string, url = URL_) => executeToolCalls(
  [{ id: `c-${op}`, name: "http_request", arguments: JSON.stringify({ url, method: "POST", body: "{}" }) }],
  new Map([["http_request", http]]), security(), undefined, undefined, undefined, undefined, session, undefined, undefined, undefined, undefined, op, context);
const approve = (id: string, over: Partial<ApprovedCallDeps> = {}) => approveInboxItem(id, {
  hasTool: () => true, run: (call, itemId, shown) => dispatchApprovedCall(call, itemId, shown, { tools: [http], security: security(), ...over }),
});

/** A turn of the chat that nobody watches parks its call, and is over. */
async function parkedByChat(): Promise<string> {
  activeChats.set(CHAT, { sessionId: CHAT, done: false } as unknown as ActiveChat);
  await dispatch(CHAT, "local", "op_chat");
  activeChats.delete(CHAT);
  expect(waiting()).toHaveLength(1);
  return waiting()[0].id;
}

describe("a chat's draft, approved once its turn is over", () => {
  it("runs", async () => {
    expect(await approve(await parkedByChat())).toMatchObject({ ok: true, outcome: "ok" });
    expect(ran).toEqual([URL_]);
    expect(waiting()).toEqual([]);
  });

  // Every kind there is, found only now: by a gate inside the tool, or a rule.
  it.each(EVERY_KIND.filter((kind) => kind !== "profile"))("asks again for what is new (%s), and the next yes runs it", async (kind) => {
    const first = await parkedByChat();
    toolAsks = kind;
    expect(await approve(first)).toMatchObject({ ok: true, waits: true, resultId: waiting()[0]?.id });
    expect(ran).toEqual([]);
    const [again] = waiting();
    expect(again.body).toContain("You approved this once, and it has not run: there is a reason to ask that you were not shown then. WHAT IS NEW.");
    expect(again.body).not.toContain("Your Normal setting");
    if (isFloor(kind)) expect(again.body).toContain(FLOOR_LINES[kind]);
    expect(await approve(first)).toEqual({ ok: false, refused: "answered" });
    expect(await approve(again.id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([URL_]);
    expect(waiting()).toEqual([]);
  });

  it("asks again in the inbox though the chat has someone at it by now, never on a card there", async () => {
    const first = await parkedByChat();
    ruleAsks = "This writes to a list others read.";
    const events: ServerEvent[] = [];
    await approve(first, { onEvent: (e) => events.push(e) });
    expect(events.filter((e) => e.type === "approval_requested")).toEqual([]);
    expect(waiting()[0].body).toContain(ruleAsks);
    expect(waiting()[0].body).not.toContain("Your Normal setting");
    toolAsks = "vault-secret";
    await approve(waiting()[0].id, { onEvent: (e) => events.push(e) });
    expect(events.filter((e) => e.type === "approval_requested")).toEqual([]);
    // The third question is for the third reason only; its yes answers all three.
    expect(waiting()[0].body).not.toContain(ruleAsks);
    await approve(waiting()[0].id);
    expect(ran).toEqual([URL_]);
  });

  it("is put back when the call was refused for want of a yes and waits nowhere", async () => {
    const id = await parkedByChat();
    const result = await approveInboxItem(id, { hasTool: () => true, run: async () => ({ status: "blocked", text: "no", stillAsks: "This needs you." }) });
    expect(result).toMatchObject({ ok: true, waits: true });
    expect(waiting()[0]).toMatchObject({ id: (result as { resultId: string }).resultId });
    expect(waiting()[0].body).toContain("This needs you.");
  });

  it("closes, and says why, when a rule refuses it", async () => {
    const id = await parkedByChat();
    const denied = await approveInboxItem(id, { hasTool: () => true, run: async () => ({ status: "blocked", text: "Shell access is off." }) });
    expect(denied).not.toHaveProperty("waits");
    expect(waiting()).toEqual([]);
    expect(inboxStore().list()[0]).toMatchObject({ kind: "job", needsYou: true });
  });
});

describe("a payment whose body is in a file", () => {
  const sent: unknown[] = [];
  const pay = { ...http, execute: async (args: Record<string, unknown>) => { sent.push(bodyFromFile(args, CHAT)); return { content: "sent" }; } } as ToolDefinition;
  const file = () => join(dir, "workspace", "refund.txt");
  const run = (id: string) => approveInboxItem(id, { hasTool: () => true, run: (call, itemId, shown) => dispatchApprovedCall(call, itemId, shown, { tools: [pay], security: security() }) });

  it("is sent as the owner read it, and asked about again once the file says something else", async () => {
    sent.length = 0;
    writeFileSync(file(), "charge=ch_1&amount=5000");
    const args = { url: "https://api.stripe.com/v1/refunds", method: "POST", body_file: file() };
    await executeToolCalls([{ id: "c-pay", name: "http_request", arguments: JSON.stringify(args) }], new Map([["http_request", pay]]),
      security(), undefined, undefined, undefined, undefined, CHAT, undefined, undefined, undefined, undefined, "op_pay", "cron");
    const [first] = waiting();
    expect(first.body).toContain('holds now: "charge=ch_1&amount=5000"');
    writeFileSync(file(), "charge=ch_1&amount=900000");
    expect(await run(first.id)).toMatchObject({ waits: true });
    expect(sent).toEqual([]);
    const [again] = waiting();
    expect(again.body).toContain("amount=900000");
    expect(again.body).not.toContain("amount=5000");
    expect(await run(again.id)).toMatchObject({ outcome: "ok" });
    expect(sent).toEqual([{ body: "charge=ch_1&amount=900000" }]);
  });
});

describe("an inbox file from before drafts kept their reasons", () => {
  beforeEach(() => copyFileSync(join(__dirname, "../../test/fixtures/inbox-before-asks.json"), join(dir, "inbox.json")));

  it("a draft the profile asked about runs on its yes", async () => {
    expect(await approve("inb_old_1")).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([URL_]);
  });

  it("so does one a rule asked about, when the item said the rule's reason", async () => {
    ruleAsks = "This sends what a private file says to a site you did not name.";
    expect(await approve("inb_old_2")).toMatchObject({ outcome: "ok" });
    expect(ran).toHaveLength(1);
  });

  it("what it said stays answered when something new is asked", async () => {
    toolAsks = "vault-secret";
    await approve("inb_old_1");
    const again = waiting().find((i) => i.body.includes("WHAT IS NEW."))!;
    expect(await approve(again.id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([URL_]);
  });

  it("a reason the item did not say is asked, once", async () => {
    ruleAsks = "This would be the agent's first message to bo@example.test.";
    toolAsks = "vault-secret";
    expect(await approve("inb_old_2")).toMatchObject({ waits: true });
    expect(waiting().filter((i) => i.body.includes(ruleAsks!))).toHaveLength(1);
    expect(ran).toEqual([]);
  });

  it("money is never taken for said: it is asked with its own sentence, and that yes runs it", async () => {
    expect(await approve("inb_old_3")).toMatchObject({ waits: true });
    expect(ran).toEqual([]);
    const again = waiting().find((i) => i.body.includes(FLOOR_LINES.money))!;
    expect(await approve(again.id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual(["https://api.stripe.com/v1/refunds"]);
  });
});

describe("a job with a profile of its own", () => {
  const RUN = "cron-numbers-1700000000000";
  async function parkedByJob(profile: ProfileName): Promise<string> {
    setSessionProfile(RUN, profile, "numbers");
    toolAsks = "vault-secret";
    await dispatch(RUN, "cron", "op_job");
    clearSessionProfile(RUN);
    expect(waiting()).toHaveLength(1);
    return waiting()[0].id;
  }

  it("needs one yes: its call is judged under the job's profile, not the general one", async () => {
    const id = await parkedByJob("Power");
    expect(await approve(id, { jobProfile: () => "Power" })).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([URL_]);
    expect(getSessionProfile(RUN)).toBeUndefined();
  });

  it.each<[string, ProfileName | undefined]>([["tightened", "Normal"], ["removed, or its profile taken away", undefined]])("asks under the tighter rule once the job was %s, and names it", async (_what, now) => {
    const id = await parkedByJob("Power");
    expect(await approve(id, { jobProfile: () => now })).toMatchObject({ waits: true });
    expect(waiting()[0].body).toContain("Your Normal setting asks before");
    expect(ran).toEqual([]);
  });

  it("the tighter of two profiles, whichever came first", () => {
    PROFILE_NAMES.forEach((a, i) => PROFILE_NAMES.forEach((b, j) => expect(tighterProfile(a, b)).toBe(PROFILE_NAMES[Math.min(i, j)])));
  });
});

describe("the same call from a later run of a personal agent's job", () => {
  it("is the item already waiting, though the run, its folder and its task's name are new", async () => {
    const ids: Array<string | null> = [];
    const sessions = ["agent-run-1", "agent-run-2"];
    try {
      for (const session of sessions) {
        agentBindings().setRun(session, "tpl-rita", "job-0000000a");
        setSessionWorkRoot(session, join(dir, session));
        const args = { url: URL_, method: "POST" };
        ids.push(deferUnattendedCall({ tc: { id: session, name: "http_request", arguments: "" }, args, sessionId: session, callContext: "delegated", operationId: `op_${session}` } as never, "Why.", [{ kind: "vault-secret" }]));
      }
    } finally { sessions.forEach((s) => { agentBindings().unbind(s); clearSessionWorkRoot(s); }); }
    expect(waiting()).toHaveLength(1);
    expect(ids[1]).toBe(ids[0]);
    expect(waiting()[0].deferredCall).toMatchObject({ sessionId: "agent-run-2", workRoot: join(dir, "agent-run-2") });
  });
});
