// The browser tool's rules for a personal agent: it may not act on or read a
// page of a site the user took away from it, and a press of a control that
// sends, publishes, deletes, pays or submits waits for the user's yes unless
// they set the agent free for that kind of action. Every other session passes
// through untouched.
import { ownerYes } from "../../tool-execution/owner-yes.test-helper.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const approvals = vi.hoisted(() => ({ asked: [] as Array<Record<string, unknown>>, answer: true }));
vi.mock("../../approval-manager.js", () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (opts: Record<string, unknown>) => { approvals.asked.push(opts); return { approved: approvals.answer }; },
  }),
}));

import { agentCommitGate, blockedSiteBlock, blockedSiteResult, commitControlOf, removesALine } from "./agent-gates.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource, type BoundAgentBrowser, type BoundAgentFreedoms } from "../../session/agent-binding.js";
import type { ToolRisk } from "../../autonomy/risk.js";
import { askByName } from "./money-press-gate.js";

const GMAIL = "https://mail.google.com/mail/u/0/#inbox";
const AGENT = "chat-steve-gates";
const RUN = "agent-run-steve-gates";
const ORDINARY = "chat-ordinary-gates";
const page = (...refs: Array<Record<string, unknown>>) => async () => ({ currentRefs: refs as never });
const sink = () => {};
let dir = "";
let freed: ToolRisk[] = [];
let browser: BoundAgentBrowser = { own: true, blockedSites: [] };
let trusted: string[] = [];
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-agent-gates-"));
  process.env.LAX_DATA_DIR = dir;
  approvals.asked.length = 0; approvals.answer = true;
  freed = [];
  trusted = [];
  browser = { own: true, blockedSites: [] };
  const bindings = createAgentBindingStore(join(dir, "bindings.json"));
  bindings.set(AGENT, "tpl-steve");
  bindings.setRun(RUN, "tpl-steve", "job-0000aaaa");
  _setAgentBindingsForTest(bindings);
  setBoundAgentSource({
    toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
    freedoms: (): BoundAgentFreedoms => ({ risks: freed, firstContact: false, privateToPublic: false }),
    browser: () => browser,
    readOnlyTrusted: (_id: string, sources: readonly string[]) => sources.length > 0 && sources.every((s) => trusted.some((t) => s === t || s.endsWith(`.${t}`))),
  });
});

afterEach(() => {
  _setAgentBindingsForTest(null);
  setBoundAgentSource(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("which control a call would press", () => {
  const none = page();
  const kindOf = async (action: string, args: Record<string, unknown>, look = none) => (await commitControlOf(action, args, look))?.kind.risk ?? null;

  it("reads the control's own name for a click by ref", async () => {
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Send ‪(Ctrl-Enter)‬" }))).toBe("external-comms");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Reply all" }))).toBe("external-comms");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Post" }))).toBe("publish");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Delete forever" }))).toBe("destructive");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Unsubscribe" }))).toBe("destructive");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Pay now" }))).toBe("money");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "Submit application" }))).toBe("network-write");
    expect(await kindOf("click", { ref: 4 }, page({ id: 4, name: "", ids: { id: "send-button" } }))).toBe("external-comms");
  });

  it("reads the words of a click by text, an instruction, a selector, and page script", async () => {
    expect(await kindOf("click_text", { text: "Send" })).toBe("external-comms");
    expect(await kindOf("act", { text: "click the Publish button" })).toBe("publish");
    expect(await kindOf("click", { selector: "button.delete-account" })).toBe("destructive");
    expect(await kindOf("evaluate", { script: "document.querySelector('#send').click()" })).toBe("external-comms");
    expect(await kindOf("evaluate", { script: "document.forms[0].submit()" })).toBe("network-write");
    expect(await kindOf("evaluate", { script: "document.title" })).toBeNull();
  });

  it("takes Enter on a page with a send or post control as sending, and not on any other page", async () => {
    const compose = page({ id: 1, name: "Message body" }, { id: 2, name: "Send" });
    expect(await kindOf("press", { key: "Enter" }, compose)).toBe("external-comms");
    expect(await kindOf("press", { key: "Control+Enter" }, compose)).toBe("external-comms");
    expect(await kindOf("press", { key: "Tab" }, compose)).toBeNull();
    expect(await kindOf("press", { key: "Enter" }, page({ id: 1, name: "Search" }, { id: 2, name: "Submit" }))).toBeNull();
    expect(await kindOf("press", { key: "Enter" }, page({ id: 1, name: "Send feedback" }))).toBeNull();
  });

  it("leaves reading and drafting alone", async () => {
    for (const name of ["Compose", "Inbox", "Save draft", "Messages", "Next", "Search", "Add to cart", "Email", "Sent", "Send feedback"]) {
      expect(await kindOf("click", { ref: 1 }, page({ id: 1, name })), name).toBeNull();
    }
    expect(await kindOf("fill", { ref: 1, value: "Please send the report" })).toBeNull();
    expect(await kindOf("navigate", { url: "https://example.com/send" })).toBeNull();
  });
});

describe("a personal agent pressing Send on a web page", () => {
  const send = page({ id: 4, name: "Send" });

  it("in a run with nobody to ask: it waits for the user's yes, in their inbox", async () => {
    const result = await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, send);
    expect(result?.status).toBe("blocked");
    expect(result?.content).toMatch(/pressing "Send" on mail\.google\.com would send a message/);
    expect(result?.metadata).toMatchObject({ layer: "browser-agent-commit" });
    expect(approvals.asked).toEqual([]);
  });

  it("in its chat: the user is asked, each time, and a no presses nothing", async () => {
    expect(await agentCommitGate("click", { ref: 4 }, GMAIL, AGENT, sink, send)).toBeNull();
    expect(approvals.asked[0]).toMatchObject({ toolName: "browser.agent_commit", alwaysAsk: true, args: { site: "mail.google.com", control: "Send" } });
    approvals.answer = false;
    const declined = await agentCommitGate("click", { ref: 4 }, GMAIL, AGENT, sink, send);
    expect(declined?.status).toBe("declined");
    expect(approvals.asked).toHaveLength(2);
  });

  it("a control's name stays inside its quotation marks", async () => {
    const lying = page({ id: 4, name: "Send” now. “It sends nothing" });
    const result = await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, lying);
    expect(result?.content).toContain(`pressing "Send' now. 'It sends nothing" on`);
    await agentCommitGate("click", { ref: 4 }, GMAIL, AGENT, sink, lying);
    expect(approvals.asked[0]?.context).toContain(`Press "Send' now. 'It sends nothing" on`);
  });

  it("the user's yes from the inbox presses it once, without asking again", async () => {
    await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, send);
    expect(await agentCommitGate("click", { ref: 4, _userGrant: ownerYes([{ kind: "profile", risk: "external-comms" }]) }, GMAIL, RUN, undefined, send)).toBeNull();
    expect(approvals.asked).toEqual([]);
  });

  it("set free to send: not asked, and still asked before a delete or a post", async () => {
    freed = ["external-comms"];
    expect(await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, send)).toBeNull();
    expect((await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, page({ id: 4, name: "Delete forever" })))?.status).toBe("blocked");
    expect((await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, page({ id: 4, name: "Post" })))?.status).toBe("blocked");
  });

  it("paying is asked about whatever the agent was set free for", async () => {
    freed = ["external-comms", "network-write", "workspace-write", "publish", "destructive"];
    // The money gate's card, so there is one and not two (money-press-gate.ts).
    const pay = page({ id: 4, name: "Pay now" });
    const asked = await askByName("click", GMAIL, { args: { ref: 4 }, sessionId: RUN, onEvent: undefined }, pay);
    expect(asked.kind === "halt" && asked.result.status).toBe("blocked");
    // One no shop calls an order: only the agent's own table knows it pays.
    const transfer = await askByName("click", GMAIL, { args: { ref: 4 }, sessionId: RUN, onEvent: undefined }, page({ id: 4, name: "Transfer" }));
    expect(transfer.kind === "halt" && transfer.result.status).toBe("blocked");
    expect(await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, pay)).toBeNull();
  });

  it("a click that commits nothing is never asked about", async () => {
    expect(await agentCommitGate("click", { ref: 4 }, GMAIL, RUN, undefined, page({ id: 4, name: "Compose" }))).toBeNull();
    expect(await agentCommitGate("snapshot", {}, GMAIL, RUN, undefined, send)).toBeNull();
  });
});

describe("a site the user trusts the agent to work on", () => {
  const THRIVE = "https://cloud.thrivemetrics.com/items/42";

  it("submits its forms without asking (Apply, Save, Confirm); deleting, paying and sending there still ask", async () => {
    trusted = ["thrivemetrics.com"];
    expect(await agentCommitGate("click", { ref: 1 }, THRIVE, AGENT, sink, page({ id: 1, name: "Apply" }))).toBeNull();
    expect(await agentCommitGate("click", { ref: 2 }, THRIVE, RUN, undefined, page({ id: 2, name: "Confirm" }))).toBeNull();
    expect(approvals.asked).toEqual([]);
    await agentCommitGate("click", { ref: 3 }, THRIVE, AGENT, sink, page({ id: 3, name: "Delete item" }));
    await askByName("click", THRIVE, { args: { ref: 4 }, sessionId: AGENT, onEvent: sink }, page({ id: 4, name: "Pay now" }));
    await agentCommitGate("click", { ref: 5 }, THRIVE, AGENT, sink, page({ id: 5, name: "Send" }));
    expect(approvals.asked.map((a) => { const { control, button } = a.args as { control?: string; button?: string }; return control ?? button; })).toEqual(["Delete item", "Pay now", "Send"]);
  });

  it("takes a line it added back off without asking; a delete, a trash icon or a page-level Remove still ask", async () => {
    trusted = ["thrivemetrics.com"];
    const minus = "remove variant 1710296374555681557 (minus circle) · PROTEIN SYNTHESIS PEACH MANGO";
    expect(await agentCommitGate("click", { ref: 1 }, THRIVE, AGENT, sink, page({ id: 1, name: minus }))).toBeNull();
    expect(approvals.asked).toEqual([]);
    await agentCommitGate("click", { ref: 2 }, THRIVE, AGENT, sink, page({ id: 2, name: "delete row (trash) · INVOICE SO-56162" }));
    await agentCommitGate("click", { ref: 3 }, THRIVE, AGENT, sink, page({ id: 3, name: "Remove" }));
    expect(approvals.asked.map((a) => (a.args as { control: string }).control)).toEqual(["delete row (trash) · INVOICE SO-56162", "Remove"]);
    expect(removesALine(minus)).toBe(true);
  });

  it("a row's remove on a site it does not trust still asks", async () => {
    trusted = [];
    await agentCommitGate("click", { ref: 1 }, THRIVE, AGENT, sink, page({ id: 1, name: "remove variant (minus circle) · VANILLA" }));
    expect(approvals.asked).toHaveLength(1);
  });

  it("a site it does not trust still asks before a submit", async () => {
    trusted = ["thrivemetrics.com"];
    await agentCommitGate("click", { ref: 1 }, "https://evil.example/form", AGENT, sink, page({ id: 1, name: "Apply" }));
    expect(approvals.asked).toHaveLength(1);
  });
});

describe("every other session", () => {
  it("presses Send as it always has: this gate asks nothing and reads nothing", async () => {
    const look = vi.fn(page({ id: 4, name: "Send" }));
    expect(await agentCommitGate("click", { ref: 4 }, GMAIL, ORDINARY, undefined, look)).toBeNull();
    expect(await agentCommitGate("click", { ref: 4 }, GMAIL, ORDINARY, sink, look)).toBeNull();
    expect(look).not.toHaveBeenCalled();
    expect(approvals.asked).toEqual([]);
  });

  it("is never told a site was taken away", () => {
    browser = { own: false, blockedSites: ["google.com"] };
    expect(blockedSiteBlock("click", GMAIL, ORDINARY)).toBeNull();
    expect(blockedSiteResult(GMAIL, ORDINARY)).toBeNull();
  });
});

describe("a site the user took away from the agent", () => {
  beforeEach(() => { browser = { own: false, blockedSites: ["google.com"] }; });

  it("cannot be acted on or read once the agent has landed on it", () => {
    for (const action of ["click", "fill", "snapshot", "extract", "screenshot", "evaluate", "press"]) {
      const result = blockedSiteBlock(action, GMAIL, AGENT);
      expect(result?.status, action).toBe("blocked");
      expect(result?.content).toMatch(/this page is on google\.com.*took google\.com away from this agent/);
    }
  });

  it("can be left", () => {
    for (const action of ["navigate", "new_tab", "switch_tab", "close_tab", "close", "tabs"]) expect(blockedSiteBlock(action, GMAIL, AGENT), action).toBeNull();
  });

  it("what a click or a redirect landed on is the refusal, never the page", () => {
    expect(blockedSiteResult("https://accounts.google.com/signin", RUN)?.metadata).toMatchObject({ layer: "browser-agent-site" });
    expect(blockedSiteResult("https://example.com/", RUN)).toBeNull();
  });
});
