// A chat's live approval card copied to the inbox for the phone
// (live-approval.ts): the copy answers the card itself, one answer wins, and
// the copy closes when the card settles any other way. Driven through the real
// approval manager and the real act route, so the seam between them is tested.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerContext } from "../server-context.js";
import { getApprovalManager, onApprovalSettled } from "../approval-manager.js";
import { actOnInbox } from "../routes/inbox.js";
import { inboxStore, listInbox } from "./index.js";
import { previewShellCommand } from "../approval-preview.js";
import { inboxLiveApproval, settleLiveApproval, type LiveCard } from "./live-approval.js";
import { MAX_INBOX_BODY } from "./store.js";

let dir: string;
let unlisten: () => void;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-live-approval-"));
  process.env.LAX_DATA_DIR = dir;
  // As server/index.ts wires it at boot.
  unlisten = onApprovalSettled((id) => { settleLiveApproval(id); });
});
afterEach(() => {
  unlisten();
  getApprovalManager().clearSession("chat-live");
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const ctx = { broadcastAll: vi.fn() } as unknown as ServerContext;
const CONTEXT = "Sending key.json (it contains GCP Service Account) to expo.dev needs your approval.";

/** A live card, as a chat turn raises it, and its copy in the inbox. */
async function liveCard(args: Record<string, unknown> = { action: "upload", ref: 3 }) {
  const events: Array<{ type: string }> = [];
  const outcome = getApprovalManager().requestApprovalDetailed({ asks: [{ kind: "tool-card" }],
    toolName: "browser", toolCallId: "t1", sessionId: "chat-live", context: CONTEXT, args, alwaysAsk: true,
    emit: (e) => { events.push(e as { type: string }); },
  });
  await vi.waitFor(() => expect(events.some((e) => e.type === "approval_requested")).toBe(true));
  const approvalId = (events.find((e) => e.type === "approval_requested") as unknown as { approvalId: string }).approvalId;
  const card = getApprovalManager().pendingCard(approvalId);
  expect(card).toEqual({ sessionId: "chat-live", toolName: "browser", context: CONTEXT, args });
  const item = inboxLiveApproval({ approvalId, ...card! });
  return { outcome, approvalId, item: item!, events };
}

describe("a live approval card's inbox copy", () => {
  it("carries the card's sentence and Approve/Decline, and never shows the card id to a client", async () => {
    const { item } = await liveCard();
    expect(item.kind).toBe("approval");
    expect(item.body).toContain(CONTEXT);
    expect(item.actions?.map((a) => a.id)).toEqual(["approve", "decline"]);
    expect(item.link).toEqual({ sessionId: "chat-live" });
    expect(JSON.stringify(listInbox())).not.toContain("liveApprovalId");
  });

  it("Approve on the phone approves the chat card, once", async () => {
    const { outcome, item, events } = await liveCard();
    const answer = await actOnInbox(ctx, item.id, "approve");
    expect(answer).toEqual({ ok: true, resolution: "approved" });
    expect((await outcome).approved).toBe(true);
    expect(events.some((e) => e.type === "approval_resolved")).toBe(true);
    // A second answer (another device, a double tap) is refused.
    expect(await actOnInbox(ctx, item.id, "decline")).toEqual({ ok: false, refused: "answered" });
  });

  it("a yes to a copy that leaves out a reason is refused as that, uses nothing up, and the card and the copy still wait", async () => {
    // The card says it is about money; the copy, as an older build wrote it, does not.
    const events: Array<{ type: string; approvalId?: string }> = [];
    const outcome = getApprovalManager().requestApprovalDetailed({ asks: [{ kind: "money" }], toolName: "browser", toolCallId: "t9", sessionId: "chat-live", context: "Press Pay.", args: { ref: 9 }, emit: (e) => { events.push(e as { type: string }); } });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const approvalId = events[0].approvalId!;
    const item = inboxLiveApproval({ approvalId, sessionId: "chat-live", toolName: "browser", context: "Press Pay.", args: { ref: 9 } })!;
    vi.mocked(ctx.broadcastAll).mockClear();
    expect(await actOnInbox(ctx, item.id, "approve")).toEqual({ ok: false, refused: "not-shown" });
    expect(ctx.broadcastAll).not.toHaveBeenCalled();
    expect(inboxStore().get(item.id)).toMatchObject({ needsYou: true });
    expect(inboxStore().get(item.id)?.resolvedAt).toBeUndefined();
    expect(getApprovalManager().pendingCard(approvalId)).toBeDefined();
    expect(await actOnInbox(ctx, item.id, "decline")).toEqual({ ok: true, resolution: "declined" });
    expect(await outcome).toMatchObject({ approved: false, reason: "declined" });
  });

  it("Decline on the phone declines the chat card", async () => {
    const { outcome, item } = await liveCard({ action: "upload", ref: 4 });
    expect(await actOnInbox(ctx, item.id, "decline")).toEqual({ ok: true, resolution: "declined" });
    expect(await outcome).toMatchObject({ approved: false, reason: "declined" });
  });

  it("a click at the desk closes the copy, so the phone stops asking", async () => {
    const { approvalId, item } = await liveCard({ action: "upload", ref: 5 });
    expect(getApprovalManager().resolveApproval(approvalId, true)).toBe(true);
    expect(inboxStore().get(item.id)?.resolvedAt).toBeTypeOf("number");
  });

  it("a card that ended some other way closes its copy, and a late answer changes nothing", async () => {
    const { item } = await liveCard({ action: "upload", ref: 6 });
    getApprovalManager().denyPendingForSession("chat-live"); // the user replied in chat instead
    expect(inboxStore().get(item.id)?.resolvedAt).toBeTypeOf("number");
    expect(await actOnInbox(ctx, item.id, "approve")).toEqual({ ok: false, refused: "answered" });
  });
});

describe("what the copy says will run", () => {
  const CLOSING = "Approve or Decline answers the card in the chat; the agent is waiting on it.";
  const FAKE_KEY = "sk-" + "FAKEfake0123".repeat(3);
  const bodyOf = (card: Partial<LiveCard>): string =>
    inboxLiveApproval({ approvalId: "apr-body", sessionId: "chat-live", toolName: "bash", context: "Your security profile asks.", args: {}, ...card })!.body;

  it("reaches it from the approval manager: the preview, and the args without the dispatcher's keys", async () => {
    const preview = previewShellCommand("npm test", "C:/work");
    void getApprovalManager().requestApprovalDetailed({ asks: [{ kind: "tool-card" }],
      toolName: "bash", toolCallId: "t2", sessionId: "chat-live", context: "Asks.", args: { command: "npm test", _cwd: "C:/work" }, preview,
      emit: () => {},
    });
    const id = getApprovalManager().soleCardForSession("chat-live")!;
    expect(getApprovalManager().pendingCard(id)).toEqual({ sessionId: "chat-live", toolName: "bash", context: "Asks.", preview, args: { command: "npm test" } });
  });

  it("a shell card: the whole command, line breaks kept, and its folder", () => {
    const cmd = "cd app\n  npm ci\nrm -rf dist";
    expect(bodyOf({ preview: previewShellCommand(cmd, "C:/work/app") }))
      .toBe(`Your security profile asks.\n\n${cmd}\nRuns in C:/work/app\n\n${CLOSING}`);
  });

  it("masks a credential in the command, the sentence, the arguments and a review", () => {
    const review = { kind: "publish-review" as const, status: "RED" as const, command: `deploy ${FAKE_KEY}`, summary: FAKE_KEY, findings: [] };
    for (const card of [
      { preview: previewShellCommand(`curl -H "x: ${FAKE_KEY}" https://a.dev`, "C:/w") },
      { context: `Send ${FAKE_KEY}?` },
      { args: { note: FAKE_KEY } },
      { preview: review },
    ]) {
      const body = bodyOf(card);
      expect(body).not.toContain("FAKEfake");
      expect(body).toContain("[REDACTED:");
    }
  });

  it("masks before it cuts, wherever the credential falls", () => {
    for (let pad = 1700; pad < 2000; pad += 9) {
      expect(bodyOf({ preview: previewShellCommand(`${"a ".repeat(pad / 2)}${FAKE_KEY}${" b".repeat(3000)}`, "") })).not.toContain("FAKEfake");
    }
    for (let pad = 240; pad < 300; pad += 5) {
      expect(bodyOf({ args: { note: `${"a ".repeat(pad / 2)}${FAKE_KEY}` } })).not.toContain("FAKEfake");
    }
  });

  it("a command over the cap keeps its start and end and counts what is missing", () => {
    const cmd = `echo start\n${"x".repeat(9000)}\nrm -rf /important`;
    const body = bodyOf({ context: "why ".repeat(2000), preview: previewShellCommand(cmd, "C:/work") });
    expect(body.length).toBeLessThanOrEqual(MAX_INBOX_BODY);
    expect(body).toContain("echo start\nxxx");
    expect(body).toContain("xxx\nrm -rf /important\nRuns in C:/work");
    expect(body.endsWith(CLOSING)).toBe(true);
    const missing = Number(/x\n\[… (\d+) characters not shown …\]\nx/.exec(body)?.[1]);
    expect(missing).toBe(9000 - (body.match(/x/g) ?? []).length);
  });

  it("a card with no preview shows its arguments", () => {
    const body = bodyOf({ toolName: "email_send", args: { to: "a@example.com", subject: "Hi", body: "Line one\nLine two" } });
    expect(body).toContain("To: a@example.com\nSubject: Hi\n\nMessage:\nLine one\nLine two");
  });

  it("a long sentence keeps its line breaks and is not cut", () => {
    const context = `Let \`deploy\` use PROD_LOGIN?\n\n${"step --flag\n".repeat(200)}\nThe value goes into this command's environment only.`;
    const body = bodyOf({ toolName: "use_secret", context, args: { program: "deploy", secrets: ["PROD_LOGIN"] } });
    expect(body.startsWith(context)).toBe(true);
    expect(body).toContain('"program":"deploy"');
  });

  it("a publish card: its command, verdict and findings, the command whole beside a long review", () => {
    const finding = { severity: "red" as const, location: "src/a.ts:3", problem: "Drops the table.", why: "Data is lost.", fix: "Keep it." };
    const preview = { kind: "publish-review" as const, status: "RED" as const, command: "git push origin main", summary: "2 commits to main", findings: [finding], unknown: [{ label: "tags", reason: "unreadable" }] };
    expect(bodyOf({ preview })).toContain([
      "Pre-publish review: RED", "git push origin main", "2 commits to main",
      "- [red] src/a.ts:3: Drops the table. Data is lost. Fix: Keep it.", "Not reviewed: tags — unreadable",
    ].join("\n"));
    const long = bodyOf({ context: "why ".repeat(2000), preview: { ...preview, findings: Array(60).fill(finding) } });
    expect(long).toContain("\ngit push origin main\n");
    expect(long.length).toBeLessThanOrEqual(MAX_INBOX_BODY);
    expect(long.endsWith(CLOSING)).toBe(true);
  });
});
