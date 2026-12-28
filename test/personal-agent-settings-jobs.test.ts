// @vitest-environment happy-dom
//
// Saving an agent's settings never deletes a job by leaving it out. The real
// settings card is opened, changed and saved; the server (parseJobs,
// src/agents/personal.ts) replaces the agent's jobs with the list it is sent
// and refuses a job with no purpose.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const scripts = join(__dirname, "../public/js");
const w = window as unknown as Record<string, any>;
const SCRIPTS: Array<[file: string, name: string]> = [
  ["ask-texts.js", "laxAskTexts"],
  ["personal-agents.js", "laxPersonalAgents"],
  ["personal-agent-triggers.js", "laxAgentTriggers"],
  ["personal-agent-permissions.js", "laxAgentPermissions"],
  ["personal-agent-jobs.js", "laxAgentJobs"],
  ["personal-agent-settings.js", "laxAgentSettings"],
];
const A = { id: "job-0000000a", name: "Email", purpose: "Keep up with mail", schedule: "0 8 * * *" };
const B = { id: "job-0000000b", name: "Travel", purpose: "", schedule: "30m" };

let sent: any[];
const answer = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body });
async function settle() { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); }

beforeEach(() => {
  vi.spyOn(globalThis, "setInterval").mockReturnValue(0 as never);
  sent = [];
  document.body.innerHTML = "";
  w.apiFetch = async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PATCH") {
      const body = JSON.parse(init.body!);
      sent.push(body);
      if (body.jobs.length === 0) return answer({ error: "an agent needs at least one job" }, 400);
      if (body.jobs.some((j: any) => !j.purpose)) return answer({ error: "a job's purpose is required" }, 400);
      return answer({ agent: {} });
    }
    return path.endsWith("/connectors") ? answer({ connectors: [] }) : answer({}, 404);
  };
  for (const [file, name] of SCRIPTS) {
    w[name] = new Function(`${readFileSync(join(scripts, file), "utf8")}\nreturn ${name};`)();
  }
});
afterEach(() => { vi.restoreAllMocks(); });

const card = () => document.getElementById("agent-card")!;
const row = (i: number) => card().querySelectorAll<HTMLElement>(".agent-job")[i]!;
const box = (i: number, name: string) => row(i).querySelector<HTMLInputElement>(`.agent-job-${name}`)!;
const press = async (label: string) => { [...card().querySelectorAll("button")].find((b) => b.textContent === label)!.click(); await settle(); };
async function open(jobs: unknown[]) {
  w.laxAgentSettings.openCard({ id: "tpl-1", name: "Steve", instructions: "", jobs, connectors: [] });
  await settle();
}
function expectStopped(i: number, named: string) {
  expect(sent).toEqual([]);
  expect(card().querySelector(".collab-card-error")!.textContent).toContain(named);
  expect(document.activeElement).toBe(box(i, "purpose"));
}

describe("an agent's jobs, saved from its settings", () => {
  it("a job with no description stops the save, naming it", async () => {
    await open([A, B]);
    await press("Save");
    expectStopped(1, '"Travel"');
    expect(box(1, "schedule").value).toBe("30m");
  });

  it("clearing a job's description stops the save, and filling it in lets it through", async () => {
    await open([A]);
    box(0, "purpose").value = "";
    await press("Save");
    expectStopped(0, '"Email"');
    box(0, "purpose").value = "Mail";
    await press("Save");
    expect(sent.map((p) => p.jobs)).toEqual([[{ ...A, purpose: "Mail", freed: { actions: [] } }]]);
  });

  it("a saved job with every field cleared is reported, not deleted", async () => {
    await open([A, { ...B, purpose: "Trips" }]);
    for (const name of ["name", "purpose", "schedule"]) box(1, name).value = "";
    await press("Save");
    expectStopped(1, '"Travel"');
  });

  it.each([["name", "Ideas", '"Ideas"'], ["schedule", "1h", "no name"]])("a new job with only a %s is reported", async (name, value, told) => {
    await open([A]);
    await press("+ Add a job");
    box(1, name).value = value;
    await press("Save");
    expectStopped(1, told);
  });

  it("the message says where to go when Save is pressed with the Jobs section hidden", async () => {
    await open([A, B]);
    card().querySelector<HTMLElement>('[data-tab="jobs"]')!.hidden = true;
    // A browser does not focus a field in a hidden section; it does not throw either.
    const focus = vi.spyOn(box(1, "purpose"), "focus").mockImplementation(() => {});
    await press("Save");
    expect(sent).toEqual([]);
    expect(focus).toHaveBeenCalledOnce();
    const error = card().querySelector<HTMLElement>(".collab-card-error")!;
    expect(error.textContent).toBe('The job "Travel" needs a description. Under Jobs, say what it covers or remove it.');
    expect(error.closest("[hidden]")).toBeNull();
  });

  it("an added row left blank is not a job", async () => {
    await open([A]);
    await press("+ Add a job");
    await press("Save");
    expect(sent.map((p) => p.jobs)).toEqual([[{ ...A, freed: { actions: [] } }]]);
  });

  it("a job removed with its own button goes", async () => {
    await open([A, B]);
    row(1).querySelector<HTMLButtonElement>('[aria-label="Remove this job"]')!.click();
    await press("Save");
    expect(sent.map((p) => p.jobs)).toEqual([[{ ...A, freed: { actions: [] } }]]);
  });

  it("filled-in jobs are sent as they are", async () => {
    await open([A, { ...B, purpose: "Trips", paused: true }]);
    await press("Save");
    expect(sent).toEqual([{
      name: "Steve", icon: "", instructions: "",
      jobs: [{ ...A, freed: { actions: [] } }, { ...B, purpose: "Trips", paused: true, freed: { actions: [] } }],
      connectors: [], freed: { actions: [] }, notesAskFirst: false, inCommand: false,
    }]);
  });
});
