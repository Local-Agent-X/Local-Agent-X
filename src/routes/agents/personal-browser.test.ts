/**
 * The routes for a personal agent's browser: only the user reads or changes
 * it; signing an agent out names only that agent's own profile; an agent on
 * the user's sign-ins is never signed out; a change of whose sign-ins it
 * carries closes what its chat has open; a deleted agent's sign-ins go with it.
 * The live browser is mocked at its three doors.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-browser-routes-"));

const live = vi.hoisted(() => ({
  sites: [] as Array<{ site: string; hosts: string[] }> | null,
  listed: [] as unknown[], signedOut: [] as unknown[], cleared: [] as unknown[], closed: [] as string[],
}));
vi.mock("../../browser/profile-sign-ins.js", () => ({
  signedInSites: vi.fn(async (profile: unknown) => { live.listed.push(profile); return live.sites; }),
  signOutOfSite: vi.fn(async (profile: unknown, site: string) => { live.signedOut.push([profile, site]); return live.sites === null ? null : [site]; }),
}));
vi.mock("../../browser/job-browser-profile.js", () => ({
  clearOwnBrowserProfile: vi.fn(async (profile: unknown) => { live.cleared.push(profile); }),
}));
vi.mock("../../browser/index.js", () => ({
  closeBrowser: vi.fn(async (sessionId: string) => { live.closed.push(sessionId); }),
}));

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("../../integrations/index.js");
const { CronService } = await import("../../cron/cron-service.js");
const personal = await import("../../agents/personal.js");
const { PERSONAL_AGENTS_CHANGED_FRAME } = await import("../../agents/personal-agent-save.js");
const { handleAgentRoutes } = await import("./handlers.js");

type Args = Parameters<typeof handleAgentRoutes>;
const store = AgentTemplateStore.getInstance();
const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-agent-browser-routes-cron-")));
cron.updateSettings({ enabled: false });
const broadcastAll = vi.fn();
const CHAT = "chat-steve-browser-routes";
let agentId = "";

async function call(method: string, path: string, body: Record<string, unknown> | undefined, role: Role = "operator") {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { status: 0, body: "", writeHead(status: number) { res.status = status; return res; }, end(chunk?: string) { if (chunk) res.body = chunk; return res; } };
  const ctx = { agentTemplateStore: store, broadcastAll, saveSession: vi.fn(), cronService: cron } as unknown as ServerContext;
  const handled = await handleAgentRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return { handled, status: res.status, body: (res.body ? JSON.parse(res.body) : {}) as Record<string, unknown> };
}

const base = () => `/api/personal-agents/${agentId}`;
const OWN = () => ({ kind: "agent", agentId });

beforeEach(() => {
  const registry = new IntegrationRegistry(process.env.LAX_DATA_DIR!, { has: () => true });
  registry.markInstalled("github", true);
  setActiveIntegrationRegistry(registry);
  agentId = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: CHAT }).id;
  live.sites = [{ site: "github.com", hosts: ["github.com"] }, { site: "example.com", hosts: ["example.com"] }];
  live.listed = []; live.signedOut = []; live.cleared = []; live.closed = [];
  broadcastAll.mockClear();
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
});

describe("who may see or change an agent's browser", () => {
  it("not an agent: nothing is read, signed out or told", async () => {
    for (const [method, path] of [["GET", "/browser"], ["POST", "/browser/sign-out"], ["POST", "/browser/sign-out-all"]] as const) {
      expect((await call(method, `${base()}${path}`, method === "POST" ? { site: "github.com" } : undefined, "agent")).status, path).toBe(403);
    }
    expect(live.listed).toEqual([]);
    expect(live.signedOut).toEqual([]);
    expect(live.cleared).toEqual([]);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("an agent cannot give itself the user's sign-ins", async () => {
    expect((await call("PATCH", base(), { browser: "shared" }, "agent")).status).toBe(403);
    expect(store.get(agentId)!.personal!.browser).toBeUndefined();
  });
});

describe("GET /browser", () => {
  it("on its own sign-ins: what its own profile is signed in to, and the services it still reaches with their connector off", async () => {
    const r = await call("GET", `${base()}/browser`, undefined);
    expect(r.status).toBe(200);
    expect(live.listed).toEqual([OWN()]);
    expect(r.body).toMatchObject({ mode: "own", listed: true, sites: live.sites, blockedSites: [] });
    expect(r.body.otherDoors).toEqual([{ connectorId: "integration:github", name: "GitHub", site: "github.com" }]);
  });

  it("names no other door for a connector that is on, or a site it is not signed in to", async () => {
    personal.updatePersonalAgent(agentId, { connectors: ["integration:github"] });
    expect((await call("GET", `${base()}/browser`, undefined)).body.otherDoors).toEqual([]);
    personal.updatePersonalAgent(agentId, { connectors: [] });
    live.sites = [{ site: "example.com", hosts: ["example.com"] }];
    expect((await call("GET", `${base()}/browser`, undefined)).body.otherDoors).toEqual([]);
  });

  it("on the user's sign-ins: the user's sites, and a site taken away is no longer a door", async () => {
    personal.updatePersonalAgent(agentId, { browser: "shared", blockedSites: ["github.com"] });
    const r = await call("GET", `${base()}/browser`, undefined);
    expect(live.listed).toEqual([{ kind: "signed-in" }]);
    expect(r.body).toMatchObject({ mode: "shared", blockedSites: ["github.com"], otherDoors: [] });
  });

  it("says when there is no desktop app to list sites", async () => {
    live.sites = null;
    expect((await call("GET", `${base()}/browser`, undefined)).body).toMatchObject({ listed: false, sites: [], otherDoors: [] });
  });

  it("404 for an agent that does not exist or is not a personal agent", async () => {
    expect((await call("GET", "/api/personal-agents/tpl-nope/browser", undefined)).status).toBe(404);
  });
});

describe("signing an agent out", () => {
  it("of one site: its own profile, that site, and what its chat has open closes", async () => {
    const r = await call("POST", `${base()}/browser/sign-out`, { site: "https://GitHub.com/settings" });
    expect(r.status).toBe(200);
    expect(live.signedOut).toEqual([[OWN(), "github.com"]]);
    expect(live.closed).toEqual([CHAT]);
    expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
  });

  it("of everything: its own profile is cleared, and nothing else is named", async () => {
    expect((await call("POST", `${base()}/browser/sign-out-all`, {})).status).toBe(200);
    expect(live.cleared).toEqual([OWN()]);
  });

  it("is refused for an agent on the user's sign-ins: those are never signed out from here", async () => {
    personal.updatePersonalAgent(agentId, { browser: "shared" });
    for (const path of ["sign-out", "sign-out-all"]) {
      const r = await call("POST", `${base()}/browser/${path}`, { site: "github.com" });
      expect(r.status, path).toBe(409);
      expect(String(r.body.error)).toMatch(/uses your sign-ins/);
    }
    expect(live.signedOut).toEqual([]);
    expect(live.cleared).toEqual([]);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("needs a site, and says so when one site cannot be signed out without the desktop app", async () => {
    expect((await call("POST", `${base()}/browser/sign-out`, {})).status).toBe(400);
    live.sites = null;
    expect((await call("POST", `${base()}/browser/sign-out`, { site: "github.com" })).status).toBe(409);
  });
});

describe("changing whose sign-ins it carries", () => {
  it("is saved with the agent, closes what its chat has open, and tells the tabs", async () => {
    const r = await call("PATCH", base(), { browser: "shared", blockedSites: ["mail.google.com"] });
    expect(r.status).toBe(200);
    expect(r.body.agent).toMatchObject({ browser: "shared", blockedSites: ["google.com"] });
    expect(live.closed).toEqual([CHAT]);
    expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
  });

  it("a save that does not touch the browser closes nothing", async () => {
    await call("PATCH", base(), { icon: "📬" });
    expect(live.closed).toEqual([]);
  });

  it("a deleted agent's own sign-ins go with it", async () => {
    expect((await call("DELETE", base(), undefined)).status).toBe(200);
    expect(live.cleared).toEqual([OWN()]);
  });
});
