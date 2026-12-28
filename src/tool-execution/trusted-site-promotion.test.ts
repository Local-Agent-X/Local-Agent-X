// A personal agent saves to its notes without a card when its chat read only
// sites the user trusts it to learn from (agents/personal-trusted-sites.ts),
// and asks as before once it read anything else. Every other session is
// untouched.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireApprovalPhase } from "./require-approval.js";
import type { ToolCallContext } from "./context.js";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource, type BoundAgentSource } from "../session/agent-binding.js";
import { readOnlyTrustedSites } from "../agents/personal-trusted-sites.js";

/** Only the session is known. */
const NO_WORK = { operationId: undefined, callContext: undefined };

const PAGE = "x".repeat(400);
let n = 0;

function noteCall(sessionId: string): ToolCallContext {
  return {
    tc: { id: `tc-${++n}`, name: "agent_note", arguments: "{}" },
    sessionId,
    callContext: "local",
    args: { note: "## Adding a product\n1. Catalog → Products → Create Product." },
    // No event sink: a call that would need a card is refused, so "continue" proves no card was needed.
    priorMessages: [{ role: "user", content: "type that in and hit update" }],
    approvalContext: "",
    riskLevel: "low",
    allowed: true,
    msgs: [],
  } as unknown as ToolCallContext;
}

describe("saving after reading only trusted sites", () => {
  const sessions: string[] = [];
  beforeEach(() => {
    const bindings = createAgentBindingStore(join(mkdtempSync(join(tmpdir(), "lax-trusted-")), "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-invo", "tpl-invo");
    setBoundAgentSource({
      readOnlyTrusted: (agentId: string, sources: readonly string[]) => agentId === "tpl-invo" && readOnlyTrustedSites(["thrivemetrics.com"], sources),
      toolRefusal: () => undefined,
      secretRefusal: () => undefined,
      connectors: () => [],
      identity: () => "Invo",
      label: () => ({ name: "Invo" }),
      freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }),
    } as BoundAgentSource);
  });
  afterEach(() => {
    for (const s of sessions.splice(0)) clearExternalIngestion(s);
    _setAgentBindingsForTest(null);
    setBoundAgentSource(null);
  });
  const read = (sessionId: string, ...targets: string[]) => {
    sessions.push(sessionId);
    targets.forEach((target, i) => recordExternalIngestion(sessionId, `${PAGE}${i}${target}`, target));
  };

  it("an agent that read only its trusted site saves its note without a card", async () => {
    read("chat-invo", "browser https://cloud.thrivemetrics.com/catalog");
    const ctx = noteCall("chat-invo");
    expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  });

  it("one read of anything else, and it asks as before", async () => {
    read("chat-invo", "browser https://cloud.thrivemetrics.com/catalog", "browser https://evil.example/page");
    const ctx = noteCall("chat-invo");
    expect((await requireApprovalPhase(ctx)).kind).toBe("halt");
    expect(String(ctx.result?.content)).toContain("no approval channel");
  });

  it("a chat that is no agent's asks, whatever it read", async () => {
    read("chat-main", "browser https://cloud.thrivemetrics.com/catalog");
    const ctx = noteCall("chat-main");
    expect((await requireApprovalPhase(ctx)).kind).toBe("halt");
  });
});

describe("a personal agent's notes ask once per chat", () => {
  beforeEach(() => {
    const bindings = createAgentBindingStore(join(mkdtempSync(join(tmpdir(), "lax-note-once-")), "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-bob", "tpl-bob");
    bindings.set("chat-bob-2", "tpl-bob");
    setBoundAgentSource({
      readOnlyTrusted: () => false, toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [],
      identity: () => "Bob", label: () => ({ name: "Bob" }), freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }),
    } as BoundAgentSource);
    for (const s of ["chat-bob", "chat-bob-2"]) recordExternalIngestion(s, `${PAGE}vendor`, "browser https://vendor.example/po");
  });
  afterEach(async () => {
    const { _resetAgentNoteChatGrantsForTest } = await import("../memory/agent-note-chat-grant.js");
    _resetAgentNoteChatGrantsForTest();
    for (const s of ["chat-bob", "chat-bob-2"]) clearExternalIngestion(s);
    _setAgentBindingsForTest(null);
    setBoundAgentSource(null);
  });

  it("the first note asks and says yes covers the chat; later notes in it save without a card; another chat asks again", async () => {
    const { getApprovalManager } = await import("../approval-manager.js");
    const contexts: string[] = [];
    const first = {
      ...noteCall("chat-bob"),
      onEvent: (e: { type: string; approvalId?: string; context?: string }) => {
        if (e.type !== "approval_requested") return;
        contexts.push(String(e.context));
        getApprovalManager().resolveApproval(e.approvalId!, true);
      },
    } as unknown as ToolCallContext;
    expect((await requireApprovalPhase(first)).kind).toBe("continue");
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toContain("Yes also lets this agent save its other notes in this chat without asking again.");

    // No event sink: "continue" proves no card was needed.
    expect((await requireApprovalPhase(noteCall("chat-bob"))).kind).toBe("continue");
    expect((await requireApprovalPhase(noteCall("chat-bob-2"))).kind).toBe("halt");
  });

  it("a yes to a note covers notes only, never another memory save", async () => {
    const { grantAgentNotesForChat } = await import("../memory/agent-note-chat-grant.js");
    grantAgentNotesForChat("chat-bob", "memory:agent-notes", "grant-1");
    // A profile write (facts-DB saves have their own tainted-provenance path).
    const profile = { ...noteCall("chat-bob"), tc: { id: `tc-${++n}`, name: "memory_update_profile", arguments: "{}" }, args: { file: "user", content: "Prefers POs sent to po@vendor.example" } } as unknown as ToolCallContext;
    expect((await requireApprovalPhase(profile)).kind).toBe("halt");
  });
});

describe("the save card's offer to trust what the chat read", () => {
  afterEach(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); });

  it("offers the sites, named, for the agent, and taking it adds them; anything not a site gets no offer", async () => {
    const { boundAgentTrustOffer } = await import("../session/agent-binding.js");
    const { sitesOfSources } = await import("../agents/personal-trusted-sites.js");
    const bindings = createAgentBindingStore(join(mkdtempSync(join(tmpdir(), "lax-trust-offer-")), "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-invo", "tpl-invo");
    const trusted: string[] = [];
    setBoundAgentSource({
      toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => "Invo",
      label: () => ({ name: "Invo" }), freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }),
      trustableSites: (_id: string, sources: readonly string[]) => sitesOfSources(sources),
      trustSites: (_id: string, sites: readonly string[]) => { trusted.push(...sites); },
    } as BoundAgentSource);
    const offer = boundAgentTrustOffer("chat-invo", ["cloud.thrivemetrics.com", "thrivemetrics.com"])!;
    expect(offer.label).toBe("Always trust thrivemetrics.com for Invo's saves");
    offer.take();
    expect(trusted).toEqual(["thrivemetrics.com"]);
    expect(boundAgentTrustOffer("chat-invo", ["cloud.thrivemetrics.com", "email_read"])).toBeUndefined();
    expect(boundAgentTrustOffer("chat-main", ["cloud.thrivemetrics.com"])).toBeUndefined();
  });
});

describe("a personal agent's calls that write nothing ask nothing", () => {
  afterEach(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); });

  it("reading a PDF or updating its step list runs; creating a PDF still asks; another chat keeps the tool's tier", async () => {
    const { getCallDecision } = await import("../approval-decision.js");
    const bindings = createAgentBindingStore(join(mkdtempSync(join(tmpdir(), "lax-agent-reads-")), "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-invo", "tpl-invo");
    setBoundAgentSource({
      toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => "Invo",
      label: () => ({ name: "Invo" }), freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }),
    } as BoundAgentSource);
    expect(getCallDecision("pdf", { action: "read", file_path: "invoice.pdf" }, "chat-invo", NO_WORK)).toBe("allow");
    expect(getCallDecision("update_plan", { items: [] }, "chat-invo", NO_WORK)).toBe("allow");
    expect(getCallDecision("update_plan", { title: "x" }, "chat-invo", NO_WORK)).toBe("allow");
    expect(getCallDecision("wrap_up", { recap: "Done." }, "chat-invo", NO_WORK)).toBe("allow");
    // Word and Excel reads too: the rule is "writes nothing", not a list of tools.
    expect(getCallDecision("document", { action: "read", file_path: "po.docx" }, "chat-invo", NO_WORK)).toBe("allow");
    expect(getCallDecision("spreadsheet", { action: "read", file_path: "items.xlsx" }, "chat-invo", NO_WORK)).toBe("allow");
    expect(getCallDecision("read", { path: "notes.txt" }, "chat-invo", NO_WORK)).toBe("allow");
    expect(getCallDecision("pdf", { action: "create", file_path: "out.pdf" }, "chat-invo", NO_WORK)).toBe("ask");
    expect(getCallDecision("document", { action: "create", file_path: "po.docx" }, "chat-invo", NO_WORK)).toBe("ask");
    expect(getCallDecision("write", { path: "a.txt", content: "x" }, "chat-invo", NO_WORK)).toBe("ask");
  });
});
