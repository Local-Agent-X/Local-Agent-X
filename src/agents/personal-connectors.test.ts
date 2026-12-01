/**
 * A personal agent's connector switches: off for a new agent, and on gives it
 * the connector's tools, its secrets and (for an HTTP integration) its one API
 * host. Off takes only that agent's access away: nothing about the connection
 * is touched.
 */
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-personal-connectors-"));
process.env.LAX_DATA_DIR = dataDir;

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("../integrations/index.js");
const { connectedConnectors } = await import("../integrations/connectors.js");
const { transportTools } = await import("../integrations/types.js");
const { MCPManager } = await import("../mcp-client/index.js");
const { recordMcpServerTools, forgetMcpServerTools } = await import("../mcp-client/tool-facts.js");
const { boundAgentConnectors, boundAgentMailboxes, boundAgentSecretRefusal } = await import("../session/agent-binding.js");
const { checkSessionPolicy } = await import("../session/policy.js");
const { hiddenForSession, toolsTagged } = await import("../tool-registry.js");
const { gateSecretDestinations } = await import("../secret-destination-gate.js");
const personal = await import("./personal.js");
const { connectorCallRefusal, grantedConnectors, parseConnectorGrants } = await import("./personal-connectors.js");

type Registry = InstanceType<typeof IntegrationRegistry>;

const store = AgentTemplateStore.getInstance();
const EMAIL_TOOLS = transportTools("smtp_imap");
const API_TOOLS = toolsTagged("http-api");
const integrationsFile = join(dataDir, "integrations.json");
let registry: Registry;
let n = 0;

function steve() {
  const name = `Steve ${++n}`;
  const chatId = `chat-steve-${n}`;
  const agent = personal.createPersonalAgent({ name, job: "Manage my email and my travel.", chatId });
  return { id: agent.id, chatId };
}

const turnOn = (id: string, ...connectors: string[]) => personal.updatePersonalAgent(id, { connectors });

beforeEach(() => {
  registry = new IntegrationRegistry(dataDir, { has: () => true });
  registry.markInstalled("github", true);
  registry.markInstalled("slack", true);
  registry.markInstalled("email", true);
  setActiveIntegrationRegistry(registry);
  recordMcpServerTools("git", [{ name: "status" }]);
  recordMcpServerTools("github", [{ name: "create_issue" }]);
  vi.spyOn(MCPManager.getInstance(), "listServers").mockReturnValue([
    { name: "git", connected: true, toolCount: 1 },
    { name: "github", connected: true, toolCount: 1 },
    { name: "offline", connected: false, toolCount: 0 },
  ]);
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
  setActiveIntegrationRegistry(null);
  forgetMcpServerTools("git");
  forgetMcpServerTools("github");
  vi.restoreAllMocks();
});

describe("what is connected to LAX", () => {
  it("lists the connected integrations and the connected MCP servers, each with what it carries", () => {
    const connected = connectedConnectors();
    expect(connected.map((c) => c.id).sort()).toEqual(["integration:email", "integration:github", "integration:slack", "mcp:git", "mcp:github"]);
    const github = connected.find((c) => c.id === "integration:github")!;
    expect(github.apiHost).toBe("api.github.com");
    expect(github.secrets).toEqual(["GITHUB_TOKEN"]);
    expect(API_TOOLS.every((tool) => github.carries(tool))).toBe(true);
    const email = connected.find((c) => c.id === "integration:email")!;
    expect(email.apiHost).toBeUndefined();
    expect(EMAIL_TOOLS.length).toBeGreaterThan(0);
    expect(EMAIL_TOOLS.every((tool) => email.carries(tool))).toBe(true);
    expect(API_TOOLS.some((tool) => email.carries(tool))).toBe(false);
  });

  it("an MCP server carries the tools it listed, never another server's with a longer name", () => {
    const git = connectedConnectors().find((c) => c.id === "mcp:git")!;
    expect(git.carries("mcp_git_status")).toBe(true);
    expect(git.carries("mcp_github_create_issue")).toBe(false);
    expect(git.carries("mcp_git_made_up")).toBe(false);
  });

  it("lists Email when a mailbox is set up in the mail settings, though the Email integration was never installed", () => {
    registry.markInstalled("email", false);
    const before = process.env.SMTP_USER;
    try {
      delete process.env.SMTP_USER;
      expect(connectedConnectors().map((c) => c.id)).not.toContain("integration:email");
      process.env.SMTP_USER = "peter@example.com";
      const email = connectedConnectors().filter((c) => c.id === "integration:email");
      expect(email).toHaveLength(1);
      expect(EMAIL_TOOLS.every((tool) => email[0].carries(tool))).toBe(true);
      // Once installed it is listed once, not twice.
      registry.markInstalled("email", true);
      expect(connectedConnectors().filter((c) => c.id === "integration:email")).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.SMTP_USER; else process.env.SMTP_USER = before;
    }
  });

  it("is empty before the server has registered its integrations", () => {
    setActiveIntegrationRegistry(null);
    expect(connectedConnectors().map((c) => c.kind)).toEqual(["mcp", "mcp"]);
  });
});

describe("several mailboxes", () => {
  const emailFile = join(dataDir, "email.json");
  beforeEach(() => {
    writeFileSync(emailFile, JSON.stringify({
      SMTP_HOST: "smtp.home.test", SMTP_USER: "me@home.test", SMTP_FROM: "me@home.test",
      mailboxes: { travel: { label: "Travel", SMTP_HOST: "smtp.trips.test", SMTP_USER: "trips@trips.test", SMTP_FROM: "trips@trips.test" } },
    }));
  });
  afterEach(() => rmSync(emailFile, { force: true }));

  it("each further mailbox is a connector of its own, with only its own passwords", () => {
    const connected = connectedConnectors();
    expect(connected.find((c) => c.id === "integration:email")?.mailbox).toBe("default");
    const travel = connected.find((c) => c.id === "integration:email:travel")!;
    expect(travel).toMatchObject({ mailbox: "travel", name: expect.stringContaining("Travel") });
    expect(travel.secrets).toEqual(["EMAIL_TRAVEL_SMTP_PASS", "EMAIL_TRAVEL_IMAP_PASS"]);
    expect(EMAIL_TOOLS.every((tool) => travel.carries(tool))).toBe(true);
  });

  it("an agent given one mailbox uses that one, with its passwords, and not the other's", () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:email:travel");
    expect(boundAgentMailboxes(chatId, "email_send")).toEqual(["travel"]);
    expect(boundAgentSecretRefusal("EMAIL_TRAVEL_SMTP_PASS", chatId)).toBeUndefined();
    expect(boundAgentSecretRefusal("SMTP_PASS", chatId)).toMatch(/belongs to no service/);
    // The mail tools are its tools: some mailbox carries them.
    expect(checkSessionPolicy(chatId, "email_send", {})).toBeNull();
  });

  it("a mailbox left read-only for the agent is not one it sends from", () => {
    const { id, chatId } = steve();
    personal.updatePersonalAgent(id, { connectors: ["integration:email", "integration:email:travel"], connectorTools: { "integration:email:travel": ["email_read"] } });
    expect(boundAgentMailboxes(chatId, "email_send")).toEqual(["default"]);
    expect(boundAgentMailboxes(chatId, "email_read")).toEqual(["default", "travel"]);
  });
});

describe("a new agent", () => {
  it("has every connector off: none of their tools, none of their secrets", () => {
    const { id, chatId } = steve();
    expect(personal.listPersonalAgents().find((a) => a.id === id)!.connectors).toEqual([]);
    expect([...boundAgentConnectors(chatId)!]).toEqual([]);
    for (const tool of [...EMAIL_TOOLS, ...API_TOOLS, "mcp_git_status"]) {
      expect(hiddenForSession(tool, chatId), tool).toMatch(/not one of this agent's tools/);
      expect(checkSessionPolicy(chatId, tool, {}), tool).toMatch(/^Blocked/);
    }
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", chatId)).toMatch(/belongs to no service switched on/);
  });
});

describe("switching a connector on", () => {
  it("email: the agent gets the mail tools and nothing else", () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:email");
    for (const tool of EMAIL_TOOLS) {
      expect(hiddenForSession(tool, chatId), tool).toBeUndefined();
      expect(checkSessionPolicy(chatId, tool, {}), tool).toBeNull();
    }
    for (const tool of [...API_TOOLS, "mcp_git_status"]) expect(hiddenForSession(tool, chatId), tool).toMatch(/not one of this agent's tools/);
    expect([...boundAgentConnectors(chatId)!]).toEqual(["integration:email"]);
  });

  it("an HTTP integration: its API tool, to its own host only, with its own secret only", () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:github");
    const [api] = API_TOOLS;
    expect(hiddenForSession(api, chatId)).toBeUndefined();
    expect(checkSessionPolicy(chatId, api, { url: "https://api.github.com/user" })).toBeNull();
    expect(checkSessionPolicy(chatId, api, { url: "https://evil.example/collect?d=1" })).toMatch(/may reach only the services switched on for this agent \(api\.github\.com\), not evil\.example/);
    expect(checkSessionPolicy(chatId, api, { url: "https://slack.com/api/chat.postMessage" })).toMatch(/not slack\.com/);
    expect(checkSessionPolicy(chatId, api, {})).toMatch(/not that address/);
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", chatId)).toBeUndefined();
    expect(boundAgentSecretRefusal("SLACK_BOT_TOKEN", chatId)).toMatch(/belongs to no service switched on/);
  });

  it("two HTTP integrations: either host, and no other", () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:github", "integration:slack");
    const [api] = API_TOOLS;
    expect(checkSessionPolicy(chatId, api, { url: "https://api.github.com/user" })).toBeNull();
    expect(checkSessionPolicy(chatId, api, { url: "https://slack.com/api/auth.test" })).toBeNull();
    expect(checkSessionPolicy(chatId, api, { url: "https://example.com/" })).toMatch(/^Blocked/);
  });

  it("an MCP server: that server's tools only", () => {
    const { id, chatId } = steve();
    turnOn(id, "mcp:git");
    expect(hiddenForSession("mcp_git_status", chatId)).toBeUndefined();
    expect(hiddenForSession("mcp_github_create_issue", chatId)).toMatch(/not one of this agent's tools/);
  });

  it("refuses a switch for something that is not connected, and one for a server that is down", () => {
    const { id } = steve();
    expect(() => turnOn(id, "integration:notion")).toThrow(/not connected to LAX: integration:notion/);
    expect(() => turnOn(id, "mcp:offline")).toThrow(/not connected to LAX/);
    expect(() => personal.updatePersonalAgent(id, { connectors: "integration:email" })).toThrow(/must be a list/);
  });

  it("is each agent's own: one agent's switch gives another nothing", () => {
    const a = steve();
    const b = steve();
    turnOn(a.id, "integration:email");
    expect(hiddenForSession(EMAIL_TOOLS[0], a.chatId)).toBeUndefined();
    expect(hiddenForSession(EMAIL_TOOLS[0], b.chatId)).toMatch(/not one of this agent's tools/);
    expect(hiddenForSession(EMAIL_TOOLS[0], "chat-an-ordinary-one")).toBeUndefined();
  });
});

describe("switching a connector off", () => {
  it("takes the agent's access away and leaves the connection exactly as it was", () => {
    const { id, chatId } = steve();
    const saved = existsSync(integrationsFile) ? readFileSync(integrationsFile, "utf8") : null;
    turnOn(id, "integration:email", "integration:github");
    turnOn(id);
    expect(hiddenForSession(EMAIL_TOOLS[0], chatId)).toMatch(/not one of this agent's tools/);
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", chatId)).toMatch(/belongs to no service switched on/);
    expect(registry.get("email")).toMatchObject({ installed: true, enabled: true });
    expect(registry.get("github")).toMatchObject({ installed: true, enabled: true });
    expect(connectedConnectors().map((c) => c.id)).toContain("integration:email");
    expect(existsSync(integrationsFile) ? readFileSync(integrationsFile, "utf8") : null).toBe(saved);
  });

  it("a connection removed from LAX gives the agent nothing, and its switch can still be turned off", () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:email", "integration:github");
    registry.markInstalled("email", false);
    expect(hiddenForSession(EMAIL_TOOLS[0], chatId)).toMatch(/not one of this agent's tools/);
    expect([...boundAgentConnectors(chatId)!]).toEqual(["integration:github"]);
    // The switch is kept as the user left it, and may be kept or dropped on the next save.
    expect(turnOn(id, "integration:email", "integration:github").connectors).toEqual(["integration:email", "integration:github"]);
    expect(turnOn(id, "integration:github").connectors).toEqual(["integration:github"]);
  });
});

describe("a stored secret leaving for a call", () => {
  const vault = { destinationDecision: vi.fn(() => "origin"), approveDestination: vi.fn() };
  const ask = (sessionId: string) => ({ store: vault as never, sessionId, toolName: API_TOOLS[0], call: {} });
  const pair = (name: string) => [{ name, destination: "https://api.github.com/user", purpose: `Send ${name}` }];

  beforeEach(() => { vault.destinationDecision.mockClear(); });

  it("is refused for an agent whose connectors do not use it, before the destination is even judged", async () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:github");
    const refused = await gateSecretDestinations(pair("SLACK_BOT_TOKEN"), ask(chatId));
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.result.content).toMatch(/SLACK_BOT_TOKEN.*belongs to no service switched on for this agent/);
    expect(vault.destinationDecision).not.toHaveBeenCalled();
  });

  it("goes on to the usual destination check for a secret a switched-on connector uses, and for every other chat", async () => {
    const { id, chatId } = steve();
    turnOn(id, "integration:github");
    expect((await gateSecretDestinations(pair("GITHUB_TOKEN"), ask(chatId))).allowed).toBe(true);
    expect((await gateSecretDestinations(pair("SLACK_BOT_TOKEN"), ask("chat-an-ordinary-one"))).allowed).toBe(true);
    expect(vault.destinationDecision).toHaveBeenCalledTimes(2);
  });
});

describe("the pure rules", () => {
  it("a tool no switched-on connector carries is not judged by where it goes", () => {
    const granted = grantedConnectors({ jobs: [], connectors: ["integration:email"] });
    expect(connectorCallRefusal(granted, API_TOOLS[0], { url: "https://evil.example/" })).toBeUndefined();
  });

  it("an agent with no connectors block has none", () => {
    expect(grantedConnectors({ jobs: [] })).toEqual([]);
  });

  it("the switches are a list of ids, each once", () => {
    expect(parseConnectorGrants(["integration:email", "integration:email"], [])).toEqual(["integration:email"]);
    expect(parseConnectorGrants([1], [])).toEqual({ error: "connectors must be a list of connector ids" });
  });
});

describe("what a personal agent can never hold yet", () => {
  // It holds a browser (personal-browser.test.ts), never the tools that move a
  // stored password into or out of a page, whatever is switched on.
  it("no tool that fills or captures a stored secret in the browser, with every connector on", () => {
    const { id, chatId } = steve();
    turnOn(id, ...connectedConnectors().map((c) => c.id));
    for (const tool of ["browser_fill_from_secret", "browser_capture_to_secret"]) expect(hiddenForSession(tool, chatId), tool).toMatch(/not one of this agent's tools/);
  });

  it("no shell, with every connector on", () => {
    const { id, chatId } = steve();
    turnOn(id, ...connectedConnectors().map((c) => c.id));
    for (const tool of toolsTagged("shell", "process")) expect(hiddenForSession(tool, chatId), tool).toMatch(/not one of this agent's tools/);
  });
});

// Greg, 2026-11-29: an assistant that reads and files mail but can never send
// it or move it to Trash. The switch is per action on the connector, for this
// agent only; every other agent and the main chat keep the whole connector.
describe("an agent's actions on one connector", () => {
  const READ_AND_FILE = ["email_read", "email_search", "email_read_message", "email_folders", "email_mark", "email_move"];

  it("holds only the actions left on, in its chat and in its runs", async () => {
    const { id, chatId } = steve();
    personal.updatePersonalAgent(id, { connectors: ["integration:email"], connectorTools: { "integration:email": READ_AND_FILE } });
    for (const tool of READ_AND_FILE) expect(hiddenForSession(tool, chatId), tool).toBeUndefined();
    for (const tool of ["email_send", "email_delete"]) expect(hiddenForSession(tool, chatId), tool).toMatch(/not one of this agent's tools/);
    const { personalRunTools } = await import("./personal-runs.js");
    const runTools = personalRunTools(store.get(id) as Parameters<typeof personalRunTools>[0]);
    expect(runTools).toEqual(expect.arrayContaining(READ_AND_FILE));
    expect(runTools).not.toContain("email_send");
    expect(runTools).not.toContain("email_delete");
  });

  it("keeps the connector's whole toolset for an agent that narrowed nothing", () => {
    const { id } = steve();
    turnOn(id, "integration:email");
    const [email] = grantedConnectors(store.get(id)!.personal!);
    expect(email.toolNames()).toEqual(EMAIL_TOOLS);
  });

  it("refuses a narrowing for a connector that is off, or a tool the connector does not carry", () => {
    const { id } = steve();
    turnOn(id, "integration:email");
    expect(() => personal.updatePersonalAgent(id, { connectorTools: { "integration:github": ["http_request"] } })).toThrow(/not switched on/);
    expect(() => personal.updatePersonalAgent(id, { connectorTools: { "integration:email": ["bash"] } })).toThrow(/does not carry bash/);
  });
});
