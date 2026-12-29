// @vitest-environment happy-dom
//
// Saving an agent's settings never widens what the agent or one of its jobs
// may use. The real settings card is opened (personal-agent-settings.js with
// the scripts it draws with), changed, and saved; what is checked is the PATCH
// it sends. A connector's limits are lost to the server when they are left out
// (no entry means every tool of the connector; no list on a job means every
// connector of the agent), so what the card could not show has to be sent as
// it was.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const w = window as unknown as Record<string, any>;

interface Shown { id: string; name: string; tools: string[] }
interface Job { id: string; name: string; purpose: string; connectors?: string[] }
interface Patch { name: string; jobs: Job[]; connectors?: string[]; connectorTools?: Record<string, string[]> }

const MAIL: Shown = { id: "mail", name: "Mail", tools: ["read", "send", "delete"] };
const CALENDAR: Shown = { id: "calendar", name: "Calendar", tools: ["list", "add"] };
const FILES: Shown = { id: "files", name: "Files", tools: ["open", "save"] };

const SCRIPTS: Array<[file: string, name: string]> = [
  ["ask-texts.js", "laxAskTexts"],
  ["personal-agents.js", "laxPersonalAgents"],
  ["personal-agent-connector-tools.js", "laxAgentConnectorTools"],
  ["personal-agent-permissions.js", "laxAgentPermissions"],
  ["personal-agent-jobs.js", "laxAgentJobs"],
  ["personal-agent-settings.js", "laxAgentSettings"],
];

let patches: Patch[];
/** What GET /connectors answers: a list, a refusal, an answer with no list in it, or no answer at all. */
let connectorsRead: Shown[] | "refused" | "malformed" | "unreachable";

const answer = (body: unknown, ok = true) => ({ ok, json: async () => body });

async function settle() { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); }

beforeEach(() => {
  vi.spyOn(globalThis, "setInterval").mockReturnValue(0 as never);
  patches = [];
  document.body.innerHTML = "";
  w.apiFetch = async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PATCH") { patches.push(JSON.parse(init.body!) as Patch); return answer({}); }
    if (path !== "/api/personal-agents/connectors") return answer({}, false);
    if (connectorsRead === "unreachable") throw new Error("offline");
    if (connectorsRead === "refused") return answer({ error: "no" }, false);
    if (connectorsRead === "malformed") return answer({});
    return answer({ connectors: connectorsRead });
  };
  for (const [file, name] of SCRIPTS) {
    w[name] = new Function(`${readFileSync(join(here, "../public/js", file), "utf8")}\nreturn typeof ${name} === "undefined" ? window.${name} : ${name};`)();
  }
});

afterEach(() => { vi.restoreAllMocks(); });

const job = (connectors?: string[]): Job => ({ id: "job-00000001", name: "Email", purpose: "Keep up with mail", ...(connectors ? { connectors } : {}) });

async function open(read: typeof connectorsRead, agent: Record<string, unknown> = {}) {
  connectorsRead = read;
  w.laxAgentSettings.openCard({
    id: "tpl-1", name: "Steve", instructions: "", jobs: [job()],
    connectors: ["mail", "calendar"], connectorTools: { mail: ["read"] }, ...agent,
  });
  await settle();
}

const card = () => document.getElementById("agent-card")!;
const tick = (selector: string, id: string, on: boolean) => {
  const box = [...card().querySelectorAll<HTMLInputElement>(`${selector} input[type=checkbox]`)].find((b) => b.value === id);
  if (!box) throw new Error(`no switch for ${id}`);
  box.checked = on;
};
const connector = (id: string, on: boolean) => tick(".agent-connector-row", id, on);
const jobUses = (id: string, on: boolean) => tick(".agent-job-use", id, on);

async function rename(): Promise<Patch> {
  card().querySelector<HTMLInputElement>(".agent-card-field input")!.value = "Stephen";
  return save();
}

async function save(): Promise<Patch> {
  [...card().querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
  await settle();
  expect(patches).toHaveLength(1);
  return patches[0]!;
}

describe("the limits on an agent's connectors, saved from its settings", () => {
  it("are sent as they are while every connector is connected", async () => {
    await open([MAIL, CALENDAR]);
    const patch = await rename();
    expect(patch.name).toBe("Stephen");
    expect(patch.connectors).toEqual(["mail", "calendar"]);
    expect(patch.connectorTools).toEqual({ mail: ["read"] });
  });

  it("stay on a connector that is not connected right now", async () => {
    await open([CALENDAR]);
    const patch = await rename();
    expect(patch.name).toBe("Stephen");
    expect([...patch.connectors!].sort()).toEqual(["calendar", "mail"]);
    expect(patch.connectorTools).toEqual({ mail: ["read"] });
  });

  it("stay when nothing is connected, a connector with every tool off included", async () => {
    await open([], { connectorTools: { mail: ["read"], calendar: [] } });
    expect((await rename()).connectorTools).toEqual({ mail: ["read"], calendar: [] });
  });

  it("stay on a connected connector drawn without switches, as far as it carries those tools now", async () => {
    await open([{ ...MAIL, tools: ["send"] }, { ...CALENDAR, tools: ["list"] }], { connectorTools: { mail: ["read"], calendar: ["list"] } });
    // The server refuses a tool a connected connector does not carry.
    expect((await rename()).connectorTools).toEqual({ mail: [], calendar: ["list"] });
  });

  it.each(["refused", "malformed", "unreachable"] as const)("are not sent at all when the connectors could not be read (%s)", async (read) => {
    await open(read, { jobs: [job(["mail"])] });
    expect(card().querySelector(".agent-connectors")!.textContent).toContain("Could not load the connectors");
    const patch = await rename();
    expect(patch.name).toBe("Stephen");
    expect(patch).not.toHaveProperty("connectors");
    expect(patch).not.toHaveProperty("connectorTools");
    expect(patch.jobs[0]!.connectors).toEqual(["mail"]);
  });

  it("go when the user switches the connector off, connected or not", async () => {
    await open([MAIL, CALENDAR]);
    connector("mail", false);
    let patch = await save();
    expect(patch.connectors).toEqual(["calendar"]);
    expect(patch.connectorTools).toEqual({});

    patches = [];
    await open([CALENDAR]);
    connector("mail", false);
    patch = await save();
    expect(patch.connectors).toEqual(["calendar"]);
    expect(patch.connectorTools).toEqual({});
  });

  it("go when the user switches every action back on", async () => {
    await open([MAIL, CALENDAR]);
    card().querySelectorAll<HTMLInputElement>("[data-connector=mail] input").forEach((box) => { box.checked = true; });
    expect((await save()).connectorTools).toEqual({});
  });
});

describe("a job's own connectors, saved from its agent's settings", () => {
  const jobConnectors = async () => (await save()).jobs[0]!.connectors;

  it("stay when the one it is limited to is not connected", async () => {
    await open([CALENDAR], { jobs: [job(["mail"])] });
    expect(await jobConnectors()).toEqual(["mail"]);
  });

  it("stay when none of the agent's connectors is connected", async () => {
    await open([], { jobs: [job(["mail"])] });
    expect(await jobConnectors()).toEqual(["mail"]);
  });

  it("do not take in a disconnected connector the job was kept from", async () => {
    await open([CALENDAR], { jobs: [job(["calendar"])] });
    expect(await jobConnectors()).toEqual(["calendar"]);
  });

  it("keep the disconnected one beside what the user ticks", async () => {
    await open([CALENDAR, FILES], { connectors: ["mail", "calendar", "files"], jobs: [job(["mail", "calendar"])] });
    jobUses("calendar", false);
    jobUses("files", true);
    expect(await jobConnectors()).toEqual(["files", "mail"]);
  });

  it("keep a disconnected connector for an unlimited job the user narrows", async () => {
    await open([CALENDAR, FILES], { connectors: ["mail", "calendar", "files"] });
    jobUses("calendar", false);
    expect(await jobConnectors()).toEqual(["files", "mail"]);
  });

  it("are still not sent for a job that uses whatever the agent has", async () => {
    await open([CALENDAR]);
    expect(await jobConnectors()).toBeUndefined();
  });

  it("are emptied when the user unticks them all with everything shown", async () => {
    await open([MAIL, CALENDAR], { jobs: [job(["mail"])] });
    jobUses("mail", false);
    expect(await jobConnectors()).toEqual([]);
  });

  it("are lifted when the user ticks them all with everything shown", async () => {
    await open([MAIL, CALENDAR], { jobs: [job(["mail"])] });
    jobUses("calendar", true);
    expect(await jobConnectors()).toBeUndefined();
  });
});
