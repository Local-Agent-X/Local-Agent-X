// Every way a person's yes arrives, against every reason only a person shown
// it may answer. Each surface is driven through its own code: it asks twice,
// once showing the reason (the yes counts) and once with the reason missing
// from what it showed (it does not). The scan at the end lists who may take or
// carry a yes, so a new surface fails here until it is in the table.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerContext } from "../server-context.js";
import type { ToolDefinition } from "../types.js";
import { callDigestOf, getApprovalManager } from "../approval-manager.js";
import { actOnInbox } from "../routes/inbox.js";
import { inboxStore } from "../inbox/index.js";
import { inboxLiveApproval } from "../inbox/live-approval.js";
import { inboxApprovalRequest } from "../inbox/approvals.js";
import { ANSWER_IN_APP, createSpokenApprovals } from "../server/voice-spoken-approval.js";
import { writeOp, readOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { dispatchApprovedCall } from "./approved-call.js";
import { cardWords, SPOKEN_CHARS } from "./card-words.js";
import { userGrantOf } from "./internal-args.js";
import { deleteCardSettles } from "./standing-asks.js";
import { EVERY_KIND, FLOOR_LINES, isFloor, yesCovers, yesForCall, type AskRecord, type FloorKind, type OwnerYes } from "./owner-yes.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { handleInject } from "../chat-ws/inject-router.js";

vi.mock("../drive-mode/turn-surface.js", async (original) => ({ ...(await original<object>()), isDriveSession: (id: string) => id === "chat-orb" }));

const floors = EVERY_KIND.filter(isFloor);
const PADDING = `{"name":"notes","command":"node","args":["${"x".repeat(4_000)}"]}`;
let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-yes-surfaces-")); process.env.LAX_DATA_DIR = dir; setAriRequired(false); });
afterEach(() => {
  setAriRequired(true);
  for (const id of ["chat-s", "chat-orb", "chat-op_less", "chat-op_unsaid", "chat-op_other"]) getApprovalManager().clearSession(id);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** A card as a gate raises it. */
function raise(asks: AskRecord[], over: Record<string, unknown> = {}) {
  const events: Array<Record<string, unknown>> = [];
  const args = { step: ++n };
  const outcome = getApprovalManager().requestApprovalDetailed({
    toolName: "browser", toolCallId: "t1", sessionId: "chat-s", context: "Press Next on example.com.", args, asks,
    emit: (e) => { events.push(e as unknown as Record<string, unknown>); }, ...over,
  });
  const asked = () => events.filter((e) => e.type === "approval_requested") as unknown as Array<{ approvalId: string; context: string; toolName: string; spoken?: string; rememberable?: boolean }>;
  return { outcome, asked, args };
}
const ctx = { broadcastAll: vi.fn() } as unknown as ServerContext;
const covers = (yes: OwnerYes | undefined, floor: FloorKind) => yesCovers(yes, [{ kind: floor }], "t1");

describe.each(floors)("%s", (floor) => {
  const asks: AskRecord[] = [{ kind: "tool-card" }, { kind: floor }];

  it("desktop card: says the reason first, and the yes answers it", async () => {
    const card = raise(asks);
    expect(card.asked()[0].context.startsWith(FLOOR_LINES[floor])).toBe(true);
    getApprovalManager().resolveApproval(card.asked()[0].approvalId, true);
    expect(covers((await card.outcome).yes, floor)).toBe(true);
  });

  it("is never offered for the session, or remembered", async () => {
    const card = raise(asks, { alwaysAsk: false });
    expect(card.asked()[0].rememberable).toBe(false);
    getApprovalManager().resolveApproval(card.asked()[0].approvalId, true, true);
    await card.outcome;
    const again = raise(asks, { alwaysAsk: false, args: card.args });
    expect(again.asked()).toHaveLength(1);
  });

  it("remembered for a plain reason: asks once this one stands too", async () => {
    const plain = raise([{ kind: "tool-card" }], { alwaysAsk: false });
    getApprovalManager().resolveApproval(plain.asked()[0].approvalId, true, true);
    await plain.outcome;
    const same = await raise([{ kind: "tool-card" }], { alwaysAsk: false, args: plain.args }).outcome;
    expect(same.approved).toBe(true);
    expect(raise(asks, { alwaysAsk: false, args: plain.args }).asked()).toHaveLength(1);
  });

  it("an identical call riding a card that did not say it asks for itself", async () => {
    const plain = raise([{ kind: "tool-card" }]);
    const rider = raise(asks, { args: plain.args, toolCallId: "t2" });
    const twin = raise([{ kind: "tool-card" }], { args: plain.args, toolCallId: "t3" });
    getApprovalManager().resolveApproval(plain.asked()[0].approvalId, true);
    expect((await plain.outcome).approved).toBe(true);
    expect((await twin.outcome).yes?.call).toBe("t3");
    expect(twin.asked()).toHaveLength(0);
    await vi.waitFor(() => expect(rider.asked()).toHaveLength(1));
    expect(rider.asked()[0].context).toContain(FLOOR_LINES[floor]);
  });

  it("the card's copy in the inbox (the phone): counts, however long the call; a copy without the sentence does not", async () => {
    const card = raise(asks, { context: `Run it: ${PADDING}` });
    const id = card.asked()[0].approvalId;
    const item = inboxLiveApproval({ approvalId: id, ...getApprovalManager().pendingCard(id)! })!;
    expect(inboxStore().get(item.id)!.body).toContain(FLOOR_LINES[floor]);
    expect(getApprovalManager().resolveApproval(id, true, false, "Waiting for your approval: browser")).toBe(false);
    expect(await actOnInbox(ctx, item.id, "approve")).toMatchObject({ ok: true });
    expect(covers((await card.outcome).yes, floor)).toBe(true);
  });

  it("a waiting draft (inbox and phone): padded arguments never hide it, and only what the item said is answered", async () => {
    const seen: Array<string | undefined> = [];
    const tool = { name: "browser", description: "stub", parameters: { type: "object", properties: {} }, execute: async (a: Record<string, unknown>) => { seen.push(userGrantOf(a, [{ kind: floor }])); return { content: "done" }; } } as unknown as ToolDefinition;
    const call = { toolName: "browser", args: { action: "click", pad: PADDING }, callContext: "cron" as const, reason: "y".repeat(3_000), jobLabel: "Job", sessionId: "cron-s-1", asks };
    const item = inboxApprovalRequest(call)!;
    const body = inboxStore().get(item.id)!.body;
    expect(body).toContain(FLOOR_LINES[floor]);
    const deps = { tools: [tool], security: undefined as never };
    await dispatchApprovedCall(call, item.id, body, deps);
    await dispatchApprovedCall(call, item.id, body.replace(FLOOR_LINES[floor], ""), deps);
    await dispatchApprovedCall({ ...call, asks: [{ kind: "tool-card" }] }, item.id, body, deps);
    expect(seen.map(Boolean)).toEqual([true, false, false]);
  });

  it("spoken: the reason and the whole action are said; what does not fit is left to the card", async () => {
    const card = raise(asks, { context: `Because of this: ${"z".repeat(SPOKEN_CHARS)}`, action: "Delete C:/work/contract.md." });
    const said: string[] = [];
    const voice = createSpokenApprovals({ speak: (line) => said.push(line), awaitAnswer: async () => "yes", turnSignal: new AbortController().signal, log: () => {} });
    voice.requested(card.asked()[0]);
    expect(covers((await card.outcome).yes, floor)).toBe(true);
    expect(said[0]).toContain(FLOOR_LINES[floor]);
    expect(said[0]).toContain("Delete C:/work/contract.md.");

    const long = raise(asks, { context: PADDING });
    voice.requested(long.asked()[0]);
    expect(said.at(-1)).toBe(ANSWER_IN_APP);
    expect(getApprovalManager().pendingCard(long.asked()[0].approvalId)).toBeDefined();
    // A question cut short, as it was before: its yes is not one.
    expect(getApprovalManager().resolveApproval(long.asked()[0].approvalId, true, false, PADDING.slice(0, 160))).toBe(false);
  });

  it("on the orb: a spoken yes answers only a question the orb could show whole", async () => {
    const short = raise(asks, { sessionId: "chat-orb" });
    handleInject("chat-orb", "yes");
    expect(covers((await short.outcome).yes, floor)).toBe(true);
    const long = raise(asks, { sessionId: "chat-orb", context: PADDING });
    handleInject("chat-orb", "yes");
    getApprovalManager().clearSession("chat-orb");
    expect((await long.outcome).approved).toBe(false);
  });

  it("the turn's delete card answers it only when that card said it", () => {
    const standing = [{ kind: floor, reason: "why", buildRuns: false }];
    const given = async (cardAsks: AskRecord[]) => {
      const card = raise(cardAsks);
      getApprovalManager().resolveApproval(card.asked()[0].approvalId, true);
      return yesForCall((await card.outcome).yes!, "d2");
    };
    return Promise.all([given([{ kind: "irreversible" }, { kind: floor }]), given([{ kind: "irreversible" }])]).then(([shown, silent]) => {
      expect(deleteCardSettles(standing, shown, "d2")).not.toBeNull();
      expect(deleteCardSettles(standing, silent, "d2")).toBeNull();
    });
  });

  it("answered after a restart: applied to the same call with the same reasons, asked again for one more or another call", async () => {
    const args = { command: `${"p".repeat(600)} safe` };
    const record = (opId: string, over: Record<string, unknown> = {}) => writeOp({
      id: opId, type: "freeform", task: "t", contextPack: {}, lane: "interactive", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
      ownerId: "u", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
      canonical: { flagValue: true, state: "running", pendingApproval: {
        approvalId: "apr-dead", toolName: "browser", toolCallId: "t0", argsPreview: JSON.stringify(args).slice(0, 500), requestedAt: Date.now(),
        context: `${FLOOR_LINES[floor]} Press it.`, asks, callDigest: callDigestOf("browser", args), resolution: { approved: true, resolvedAt: Date.now() }, ...over,
      } },
    } as unknown as Op);
    const reask = async (opId: string, call: Record<string, unknown>) => {
      const card = raise(asks, { opId, args: call, sessionId: `chat-${opId}` });
      await vi.waitFor(async () => expect(card.asked().length > 0 || readOp(opId)?.canonical?.pendingApproval === null).toBe(true));
      return card;
    };
    record("op_same");
    const same = await reask("op_same", args);
    expect(covers((await same.outcome).yes, floor)).toBe(true);
    expect(same.asked()).toHaveLength(0);
    record("op_less", { asks: [{ kind: "tool-card" }], context: "Press it." });
    expect((await reask("op_less", args)).asked()).toHaveLength(1);
    record("op_unsaid", { context: "Press it." });
    expect((await reask("op_unsaid", args)).asked()).toHaveLength(1);
    // Alike for its first 500 characters, and not the call they answered.
    record("op_other");
    expect((await reask("op_other", { command: `${"p".repeat(600)} other` })).asked()).toHaveLength(1);
  });
});

describe("a yes kept for the session", () => {
  it("answers the reason it was given to, and a stored secret's use is another", async () => {
    const plain = raise([{ kind: "tool-card" }], { alwaysAsk: false });
    getApprovalManager().resolveApproval(plain.asked()[0].approvalId, true, true);
    await plain.outcome;
    expect(raise([{ kind: "vault-secret" }], { alwaysAsk: false, args: plain.args }).asked()).toHaveLength(1);
  });
});

describe("the card's words", () => {
  it("lead with each floor once, whatever the gate wrote, and leave a plain card alone", () => {
    expect(cardWords({ asks: [{ kind: "profile", risk: "shell" }], context: "Run ls." })).toEqual({ context: "Run ls." });
    const both = cardWords({ asks: [{ kind: "money" }, { kind: "planted-text" }, { kind: "money", risk: "money" }], context: "Pay.", asker: "Bo asked." });
    expect(both.context).toBe(`Bo asked. ${FLOOR_LINES.money} ${FLOOR_LINES["planted-text"]} Pay.`);
    expect(both.spoken).toBe(both.context);
  });
});

it("nobody else takes a yes or carries one to another call", () => {
  const src = join(import.meta.dirname, "..");
  const users = (pattern: RegExp) => readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.includes(".test") && pattern.test(readFileSync(join(src, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")))
    .map((f) => f.replace(/\\/g, "/")).sort();
  // Card (desktop and phone frames), its relay to and from a worker process,
  // the inbox, the orb, a voice call: the surfaces above.
  expect(users(/\.resolveApproval\(/)).toEqual([
    "canonical-loop/control-api-approvals.ts", "canonical-loop/process-control-relay.ts", "chat-ws/inject-router.ts",
    "chat-ws/message-router.ts", "routes/inbox.ts", "server/voice-spoken-approval.ts",
  ]);
  // A yes is made from what was shown in two places: a card (live, or read
  // back after a restart) and a waiting draft.
  expect(users(/\byesTo\(/)).toEqual(["approval-manager.ts", "tool-execution/approved-call.ts", "tool-execution/owner-yes.ts"]);
  // And moved to another call that is the same question in these.
  expect(users(/\byesForCall\(|\byesForCall =/)).toEqual(["approval-call-grants.ts", "approval-manager.ts", "tool-execution/owner-yes.ts", "tool-execution/unnamed-delete-preauth.ts"]);
});
