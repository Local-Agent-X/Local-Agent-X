// A personal agent's browser. Every agent holds one. It carries the agent's
// own sign-ins unless the user gave that agent theirs; on theirs, a site can
// be taken away from the agent. Asked through the real seams: the tool fence
// (tool-registry / session policy), the profile a session's browser opens on
// (browser/session-owner-registry.ts), and a background run's tool list.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-browser-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings, boundAgentBrowser, boundAgentToolRefusal } = await import("../session/agent-binding.js");
const { checkSessionPolicy } = await import("../session/policy.js");
const { hiddenForSession, toolsTagged } = await import("../tool-registry.js");
const registry = await import("../browser/session-owner-registry.js");
const personal = await import("./personal.js");
const { personalAgentIdentity } = await import("./personal-identity.js");
const { personalRunTools } = await import("./personal-runs.js");
const { blockedSiteOf, browserOf, otherDoors, parseBlockedSites, registrableSiteOf } = await import("./personal-browser.js");

const store = AgentTemplateStore.getInstance();
const CHAT = "chat-steve-browser";
const RUN = "agent-run-steve-browser";
let agentId = "";

beforeEach(() => {
  const agent = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: CHAT });
  agentId = agent.id;
  agentBindings().setRun(RUN, agentId, agent.jobs[0].id);
});

afterEach(() => {
  registry._resetSessionOwnerRegistry();
  for (const template of store.list()) if (template.personal) store.delete(template.id);
});

const template = () => store.get(agentId) as Parameters<typeof personalRunTools>[0];

describe("every personal agent holds a browser", () => {
  it("in its chat and in its runs, with nothing switched on", () => {
    for (const tool of toolsTagged("web-browse")) {
      expect(hiddenForSession(tool, CHAT), tool).toBeUndefined();
      expect(checkSessionPolicy(CHAT, tool), tool).toBeNull();
      expect(hiddenForSession(tool, RUN), tool).toBeUndefined();
      expect(personalRunTools(template())).toContain(tool);
    }
  });

  it("but never the tools that put a stored password into a page, or take one out", () => {
    for (const tool of ["browser_fill_from_secret", "browser_capture_to_secret"]) {
      expect(hiddenForSession(tool, CHAT), tool).toMatch(/not one of this agent's tools/);
      expect(personalRunTools(template())).not.toContain(tool);
    }
  });

  it("is told what its browser carries", () => {
    expect(personalAgentIdentity(template())).toMatch(/sign-ins of its own, separate from the user's/);
    personal.updatePersonalAgent(agentId, { browser: "shared" });
    expect(personalAgentIdentity(template())).toMatch(/carries the user's own sign-ins/);
  });
});

describe("whose sign-ins its browser carries", () => {
  it("its own by default: the chat and every run of it open on the agent's profile, never the user's", () => {
    expect(personal.listPersonalAgents().find((a) => a.id === agentId)!.browser).toBe("own");
    expect(registry.resolveBrowserProfile(CHAT)).toEqual({ kind: "agent", agentId });
    expect(registry.resolveBrowserProfile(RUN)).toEqual({ kind: "agent", agentId });
  });

  it("a run that browses as the chat's child stays on the agent's profile", () => {
    registry.registerChildSessionOwner("agent-child-of-steve", CHAT, { agentId });
    expect(registry.resolveBrowserSessionId("agent-child-of-steve")).toBe(CHAT);
    expect(registry.resolveBrowserProfile("agent-child-of-steve")).toEqual({ kind: "agent", agentId });
  });

  it("the user's when they gave it theirs, and its own again when they take them back", () => {
    personal.updatePersonalAgent(agentId, { browser: "shared" });
    expect(registry.resolveBrowserProfile(CHAT)).toEqual({ kind: "signed-in" });
    expect(registry.resolveBrowserProfile(RUN)).toEqual({ kind: "signed-in" });
    personal.updatePersonalAgent(agentId, { browser: "own" });
    expect(registry.resolveBrowserProfile(CHAT)).toEqual({ kind: "agent", agentId });
  });

  it("each agent's profile is its own: a partition and a folder named for it, apart from a job's of the same id", () => {
    expect(registry.agentBrowserPartition("tpl-a")).not.toBe(registry.agentBrowserPartition("tpl-b"));
    expect(registry.agentBrowserPartition("x")).not.toBe(registry.jobBrowserPartition("x"));
    expect(registry.agentBrowserProfileDir("x")).not.toBe(registry.jobBrowserProfileDir("x"));
    expect(registry.ownBrowserProfileKey({ kind: "agent", agentId: "x" })).not.toBe(registry.ownBrowserProfileKey({ kind: "job", jobId: "x" }));
  });

  it("an agent that was deleted, or a chat whose agent cannot be read, never falls back to the user's sign-ins", () => {
    personal.updatePersonalAgent(agentId, { browser: "shared" });
    agentBindings().set("chat-orphan-browser", "tpl-gone");
    expect(boundAgentBrowser("chat-orphan-browser")).toEqual({ agentId: "tpl-gone", own: true, blockedSites: [] });
    expect(registry.resolveBrowserProfile("chat-orphan-browser")).toEqual({ kind: "agent", agentId: "tpl-gone" });
  });

  it("every other chat browses on the user's sign-ins as before", () => {
    expect(boundAgentBrowser("chat-an-ordinary-one")).toBeUndefined();
    expect(registry.resolveBrowserProfile("chat-an-ordinary-one")).toEqual({ kind: "signed-in" });
  });

  it("only own or shared is accepted", () => {
    expect(() => personal.updatePersonalAgent(agentId, { browser: "everyone's" })).toThrow(/"own".*"shared"/);
  });
});

describe("a site taken away from an agent on the user's sign-ins", () => {
  beforeEach(() => { personal.updatePersonalAgent(agentId, { browser: "shared", blockedSites: ["https://mail.google.com/mail/u/0", "github.com"] }); });

  it("is kept as the site, whatever page of it was named", () => {
    expect(store.get(agentId)!.personal!.blockedSites).toEqual(["google.com", "github.com"]);
  });

  it("cannot be opened by that agent, on any host of it, in its chat or a run", () => {
    for (const sid of [CHAT, RUN]) {
      for (const url of ["https://mail.google.com/", "https://accounts.google.com/x", "http://GITHUB.com/settings", "gist.github.com"]) {
        expect(boundAgentToolRefusal("browser", sid, { action: "navigate", url }), `${sid} ${url}`).toMatch(/took (google|github)\.com away from this agent/);
        expect(checkSessionPolicy(sid, "browser", { action: "new_tab", url }), url).toMatch(/^Blocked/);
      }
      expect(boundAgentToolRefusal("browser", sid, { action: "navigate", url: "https://example.com/" })).toBeUndefined();
      expect(boundAgentToolRefusal("browser", sid, { action: "click", ref: 3 })).toBeUndefined();
    }
  });

  it("a site that only ends with the same letters is another site", () => {
    expect(boundAgentToolRefusal("browser", CHAT, { action: "navigate", url: "https://notgoogle.com/" })).toBeUndefined();
    expect(boundAgentToolRefusal("browser", CHAT, { action: "navigate", url: "https://google.com.evil.example/" })).toBeUndefined();
  });

  it("is kept but applies to nothing while the agent is on its own sign-ins", () => {
    personal.updatePersonalAgent(agentId, { browser: "own" });
    expect(store.get(agentId)!.personal!.blockedSites).toEqual(["google.com", "github.com"]);
    expect(browserOf(store.get(agentId)!.personal!)).toEqual({ own: true, blockedSites: [] });
    expect(boundAgentToolRefusal("browser", CHAT, { action: "navigate", url: "https://mail.google.com/" })).toBeUndefined();
  });

  it("takes nothing away from any other chat", () => {
    expect(boundAgentToolRefusal("browser", "chat-an-ordinary-one", { action: "navigate", url: "https://mail.google.com/" })).toBeUndefined();
  });

  it("the list is sites only", () => {
    expect(parseBlockedSites(["Mail.Google.com", "google.com", "https://x.example/a?b"])).toEqual(["google.com", "x.example"]);
    expect(parseBlockedSites(["   "])).toEqual({ error: '"   " is not a site' });
    expect(parseBlockedSites("google.com")).toEqual({ error: "blockedSites is a list of sites" });
    expect(registrableSiteOf("localhost:3000")).toBe("localhost");
    expect(blockedSiteOf({ own: false, blockedSites: ["google.com"] }, 7)).toBeUndefined();
  });
});

describe("a service still reached although its connector is off", () => {
  const off = [
    { id: "integration:email", name: "Email", signInSites: ["google.com"] },
    { id: "integration:github", name: "GitHub", signInSites: ["github.com"] },
    { id: "mcp:files", name: "files", signInSites: [] },
  ];

  it("is named when the agent's browser is signed in to that service's site", () => {
    expect(otherDoors(off, ["google.com", "example.com"])).toEqual([{ connectorId: "integration:email", name: "Email", site: "google.com" }]);
  });

  it("is not named when its browser is signed in to none of them", () => {
    expect(otherDoors(off, ["example.com"])).toEqual([]);
    expect(otherDoors(off, [])).toEqual([]);
  });
});
