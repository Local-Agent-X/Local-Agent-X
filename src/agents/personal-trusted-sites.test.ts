// The sites a personal agent may learn from without asking
// (personal-trusted-sites.ts): only when everything it read is on the list.
// The list is also asked for as the gates ask, by session, through the answers
// personal.ts registers when it loads and a stored agent's saved list.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentTemplateStore } from "../agent-store/index.js";
import { getApprovalManager } from "../approval-manager.js";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { agentBindings, boundAgentReadOnlyTrusted, boundAgentTrustOffer } from "../session/agent-binding.js";
import type { ToolCallContext } from "../tool-execution/context.js";
import { requireApprovalPhase } from "../tool-execution/require-approval.js";
import { createPersonalAgent, updatePersonalAgent } from "./personal.js";
import { parseTrustedSites, readOnlyTrustedSites } from "./personal-trusted-sites.js";

describe("the trusted-sites list", () => {
  it("keeps each entry as its site, once, and refuses what is not a site", () => {
    expect(parseTrustedSites(["https://cloud.thrivemetrics.com/x", "thrivemetrics.com", " ", "www.Clover.com"])).toEqual(["thrivemetrics.com", "clover.com"]);
    expect(parseTrustedSites(["email_read"])).toEqual({ error: '"email_read" is not a site' });
    expect(parseTrustedSites(["localhost"])).toHaveProperty("error");
    expect(parseTrustedSites("thrivemetrics.com")).toHaveProperty("error");
  });
});

describe("did the session read only trusted sites", () => {
  const trusted = ["thrivemetrics.com"];

  it("yes when every source is on a trusted site, subdomains included", () => {
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com"])).toBe(true);
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com", "thrivemetrics.com"])).toBe(true);
  });

  it("no when anything else was read: another site, an email, a read that named no site", () => {
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com", "evil.example"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com", "email_read"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, ["browser"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, ["thrivemetrics.com.evil.example"])).toBe(false);
  });

  it("no when nothing is trusted or nothing was read", () => {
    expect(readOnlyTrustedSites([], ["cloud.thrivemetrics.com"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, [])).toBe(false);
  });
});

describe("what a gate is told about a stored agent's session", () => {
  const CHAT = "chat-invo-trust";
  const OTHER_CHAT = "chat-not-invo-trust";
  const store = AgentTemplateStore.getInstance();
  let agentId = "";
  let made: string[] = [];

  beforeEach(() => {
    agentId = createPersonalAgent({ name: "Invo", job: "Enter invoices.", chatId: CHAT }).id;
    made = [agentId];
  });
  afterEach(() => {
    for (const id of made) store.delete(id);
    agentBindings().clearAgent("tpl-gone");
    clearExternalIngestion(CHAT);
  });

  it("no site is trusted until the user saves one", () => {
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.com"])).toBe(false);
    expect(boundAgentReadOnlyTrusted(CHAT, ["evil.example"])).toBe(false);
  });

  it("only what was read from the saved site alone is trusted", () => {
    updatePersonalAgent(agentId, { trustedSites: ["example.com"] });
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.com", "shop.example.com"])).toBe(true);
    expect(boundAgentReadOnlyTrusted(CHAT, ["evil.example"])).toBe(false);
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.com", "evil.example"])).toBe(false);
    expect(boundAgentReadOnlyTrusted(CHAT, [])).toBe(false);
  });

  it("a site taken off the list is no longer trusted", () => {
    updatePersonalAgent(agentId, { trustedSites: ["example.com", "example.org"] });
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.com"])).toBe(true);
    updatePersonalAgent(agentId, { trustedSites: ["example.org"] });
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.com"])).toBe(false);
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.org"])).toBe(true);
    updatePersonalAgent(agentId, { trustedSites: [] });
    expect(boundAgentReadOnlyTrusted(CHAT, ["example.org"])).toBe(false);
  });

  it("another personal agent, an agent that is not personal, one that is gone and an unbound chat are never trusted", () => {
    updatePersonalAgent(agentId, { trustedSites: ["example.com"] });
    made.push(createPersonalAgent({ name: "Rita", job: "Read the news.", chatId: OTHER_CHAT }).id);
    expect(boundAgentReadOnlyTrusted(OTHER_CHAT, ["example.com"])).toBe(false);

    const plain = store.create({ name: "Plain", role: "plain", description: "", systemPrompt: "", allowedTools: [] });
    made.push(plain.id);
    for (const id of [plain.id, "tpl-gone"]) {
      agentBindings().set(OTHER_CHAT, id);
      expect(boundAgentReadOnlyTrusted(OTHER_CHAT, ["example.com"]), id).toBe(false);
    }
    expect(boundAgentReadOnlyTrusted("chat-nobody-trust", ["example.com"])).toBe(false);
  });

  it("a save card offers the sites that were read, and nothing when a source is not a site", () => {
    expect(boundAgentTrustOffer(CHAT, ["shop.example.com", "example.com"])?.label).toBe("Always trust example.com for Invo's saves");
    expect(boundAgentTrustOffer(CHAT, ["example.com", "email_read"])).toBeUndefined();
  });

  it("saving a note asks the user when the page read is not on the list, and does not when it is", async () => {
    // Notes otherwise save unasked; with this on, only the trust list can spare the card.
    updatePersonalAgent(agentId, { notesAskFirst: true });
    recordExternalIngestion(CHAT, "x".repeat(400), "browser https://shop.example.com/catalog");
    let asked = 0;
    const save = () => requireApprovalPhase({
      tc: { id: "tc-invo-note", name: "agent_note", arguments: "{}" },
      sessionId: CHAT,
      callContext: "local",
      args: { note: "## Adding a product\n1. Catalog, Products, Create Product." },
      priorMessages: [{ role: "user", content: "type that in and hit update" }],
      approvalContext: "",
      riskLevel: "low",
      allowed: true,
      msgs: [],
      onEvent: (event: { type: string; approvalId?: string }) => {
        if (event.type !== "approval_requested") return;
        asked++;
        getApprovalManager().resolveApproval(event.approvalId!, false);
      },
    } as unknown as ToolCallContext);

    expect((await save()).kind).toBe("halt");
    expect(asked).toBe(1);

    updatePersonalAgent(agentId, { trustedSites: ["example.com"] });
    expect((await save()).kind).toBe("continue");
    expect(asked).toBe(1);
  });
});
