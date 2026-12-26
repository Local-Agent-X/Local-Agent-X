/**
 * What the paired phone may change on a personal agent (owner's calls,
 * 2026-11-30 and 2026-12-26). Two halves: every field and trigger kind the
 * record accepts is classed, read from the source so a new one fails here until
 * someone decides; and the route holds a marked request to it.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-phone-changes-"));
const { AgentTemplateStore } = await import("../agent-store/index.js");
const { CronService } = await import("../cron/cron-service.js");
const { handlePersonalAgentRoutes } = await import("../routes/agents/personal.js");
const { isDeviceAllowedRequest } = await import("../broker-transport/device-paths.js");
const { PHONE_RULE_BY_FIELD, PHONE_RULE_BY_JOB_FIELD, PHONE_RULE_BY_TRIGGER_KIND } = await import("./phone-changes.js");
const { createPersonalAgent, updatePersonalAgent } = await import("./personal.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), "utf8");
const typesSource = ts.createSourceFile("types.ts", read("types.ts"), ts.ScriptTarget.Latest, true);
const namesOf = (members: ts.NodeArray<ts.TypeElement>) => members.flatMap((member) => (member.name ? [member.name.getText(typesSource)] : []));

function fieldsOf(name: string): string[] {
  const found = typesSource.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === name);
  if (!found) throw new Error(`no interface ${name} in types.ts`);
  return namesOf(found.members).sort();
}

function triggerKinds(): string[] {
  const found = typesSource.statements.find((node): node is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(node) && node.name.text === "JobTrigger");
  if (!found || !ts.isUnionTypeNode(found.type)) throw new Error("JobTrigger is no longer a union in types.ts");
  return found.type.types.map((one) => /kind: "(\w+)"/.exec(one.getText(typesSource))![1]).sort();
}

describe("every part of an agent the phone could send is decided", () => {
  it("each field a change accepts, by the type and by what the validator reads", () => {
    const classed = Object.keys(PHONE_RULE_BY_FIELD).sort();
    expect(classed).toEqual(fieldsOf("PersonalAgentChange"));
    const readByName = [...read("personal.ts").matchAll(/\bpatch\.(\w+)/g)].map((match) => match[1]);
    expect(readByName.length).toBeGreaterThan(10);
    expect([...new Set(readByName)].filter((field) => !classed.includes(field))).toEqual([]);
  });

  it("each field of a job, and each kind of trigger", () => {
    expect(Object.keys(PHONE_RULE_BY_JOB_FIELD).sort()).toEqual(fieldsOf("PersonalAgentJob"));
    expect(Object.keys(PHONE_RULE_BY_TRIGGER_KIND).sort()).toEqual(triggerKinds());
    const parsed = [...read("job-trigger-parse.ts").matchAll(/case "(\w+)":/g)].map((match) => match[1]).sort();
    expect(parsed).toEqual(triggerKinds());
  });

  it("with a reason, and what is desktop-only is what runs or reads here", () => {
    const tables = { ...PHONE_RULE_BY_FIELD, ...PHONE_RULE_BY_JOB_FIELD, ...PHONE_RULE_BY_TRIGGER_KIND };
    for (const [name, rule] of Object.entries(tables)) expect(rule.why, name).not.toBe("");
    const desktopOnly = (table: Record<string, { phone: string }>) => Object.keys(table).filter((name) => table[name].phone === "desktop-only");
    expect(desktopOnly(PHONE_RULE_BY_FIELD)).toEqual(["helpers"]);
    expect(desktopOnly(PHONE_RULE_BY_TRIGGER_KIND)).toEqual(["folder"]);
  });

  // A phone cannot make an agent. If that is ever opened, what POST reads is
  // here, and none of it is a helper or a trigger.
  it("each field making an agent reads, which the phone may not send at all", () => {
    expect(isDeviceAllowedRequest("POST", "/api/personal-agents")).toBe(false);
    const route = read("../routes/agents/personal.ts");
    const creation = route.slice(route.indexOf("const adopted = adoptedChat(body"));
    const fields = [...new Set([...creation.matchAll(/\bbody\.(\w+)/g)].map((match) => match[1]))].sort();
    expect(fields).toEqual(["capabilities", "chatId", "fromAgent", "icon", "instructions", "job", "name"]);
  });
});

const store = AgentTemplateStore.getInstance();
const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-phone-changes-cron-")));
cron.updateSettings({ enabled: false });
const mine = mkdtempSync(join(tmpdir(), "lax-phone-changes-mine-"));
const PHONE = { "x-lax-tunnel": "1" };

interface Agent { id: string; name: string; version: string; jobs: Array<Record<string, unknown>>; helpers: Array<Record<string, unknown>> }

async function request(method: string, path: string, body: unknown, headers: Record<string, string>) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers });
  const res = { status: 0, body: "", writeHead(status: number) { res.status = status; return res; }, end(chunk?: string) { if (chunk) res.body = chunk; return res; } };
  const ctx = { agentTemplateStore: store, broadcastAll: vi.fn(), saveSession: vi.fn(async () => {}), cronService: cron, sessionStore: { load: () => null } } as unknown as ServerContext;
  type Args = Parameters<typeof handlePersonalAgentRoutes>;
  await handlePersonalAgentRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  return { status: res.status, body: JSON.parse(res.body) as { error?: string; code?: string; agent?: Agent } };
}

function script(name: string, text = "console.log(1)"): string {
  const path = join(mine, name);
  writeFileSync(path, text);
  return path;
}

let n = 0;
let agent: Agent;
const patch = (body: unknown, headers: Record<string, string>) => request("PATCH", `/api/personal-agents/${agent.id}`, body, headers);
/** What is on record, as JSON: a refusal leaves it byte for byte. */
const record = () => JSON.stringify(store.get(agent.id));
/** The agent as the phone reads it and sends parts of it back. */
const overTheWire = (): Agent => JSON.parse(JSON.stringify(agent)) as Agent;

async function refused(body: unknown): Promise<string> {
  const before = record();
  const answer = await patch(body, PHONE);
  expect(answer).toMatchObject({ status: 403, body: { code: "desktop_only", error: expect.stringMatching(/set on your desktop, so nothing was saved\.$/) } });
  expect(record()).toBe(before);
  return answer.body.error!;
}

beforeEach(() => {
  const made = createPersonalAgent({ name: `Mya ${++n}`, job: "Keep the calendars.", chatId: `chat-phone-${n}` });
  agent = updatePersonalAgent(made.id, {
    helpers: [{ name: "calendar", description: "Reads the calendars", path: script("calendar.mjs"), secrets: [] }],
    jobs: [
      { ...made.jobs[0], schedule: "1h", triggers: [{ kind: "folder", path: mine }, { kind: "webhook" }] },
      { name: "Mail", purpose: "Watch the mail." },
    ],
  }) as unknown as Agent;
});
afterEach(() => { store.delete(agent.id); });

describe("a change to an agent's helpers", () => {
  const added = () => [...overTheWire().helpers, { name: "more", description: "Does more", path: script("more.mjs") }];
  const changed = () => overTheWire().helpers.map((helper) => ({ ...helper, path: script("other.mjs") }));

  it("is refused from the phone, added, changed, removed or not a list, with nothing saved", async () => {
    for (const helpers of [added(), changed(), overTheWire().helpers.map((helper) => ({ ...helper, changes: true })), [], null, "x"]) await refused({ helpers });
    // The rest of the change is not saved without it.
    await refused({ name: "Renamed", helpers: added() });
  });

  it("is saved from the desktop", async () => {
    expect((await patch({ helpers: added() }, {})).body.agent!.helpers).toHaveLength(2);
    expect((await patch({ helpers: [] }, {})).body.agent!.helpers).toEqual([]);
  });

  it("answers the phone before looking at the script or the vault", async () => {
    const wrong = (path: string, secrets: string[]) => refused({ helpers: [{ name: "x", description: "x", path, secrets }] });
    expect(await wrong(join(mine, "none.mjs"), [])).toBe(await wrong(script("there.mjs"), ["NOT_IN_VAULT"]));
  });

  it("sent back as it was passes, and approves nothing: a script edited since stays unapproved", async () => {
    const approved = agent.helpers[0].sha256;
    script("calendar.mjs", "console.log('edited since')");
    const saved = await patch({ name: "Renamed", helpers: overTheWire().helpers }, PHONE);
    expect(saved.status).toBe(200);
    expect(saved.body.agent!.name).toBe("Renamed");
    expect(saved.body.agent!.helpers[0].sha256).toBe(approved);
  });
});

describe("a change to an agent's jobs from the phone", () => {
  it("saves with the folder trigger sent back unchanged, as the phone's job editor does", async () => {
    const jobs = overTheWire().jobs.map((job, i) => (i === 0 ? { ...job, name: "Calendars", paused: true } : job));
    const saved = await patch({ jobs, baseVersion: agent.version }, PHONE);
    expect(saved.status).toBe(200);
    expect(saved.body.agent!.jobs[0]).toMatchObject({ name: "Calendars", paused: true, triggers: agent.jobs[0].triggers });
  });

  it("is refused with a new or changed folder, or one moved to another job", async () => {
    const elsewhere = join(mine, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const [first, second] = overTheWire().jobs;
    const [folder, webhook] = first.triggers as Array<Record<string, unknown>>;
    const cases = [
      [{ ...first, triggers: [{ ...folder, path: elsewhere }, webhook] }, second],
      [{ ...first, triggers: [folder, webhook, { kind: "folder", path: elsewhere }] }, second],
      [first, { ...second, triggers: [folder] }],
      [first, second, { name: "New", purpose: "New.", triggers: [{ kind: "folder", path: elsewhere }] }],
      [{ ...first, triggers: [{ ...folder, deep: true }, webhook] }, second],
    ];
    for (const jobs of cases) await refused({ jobs });
    for (const jobs of cases) expect((await patch({ jobs }, {})).status).toBe(200); // the desktop may
  });

  it("may add and change the triggers that name nothing on this computer, and drop a folder", async () => {
    const [first, second] = overTheWire().jobs;
    const triggers = [{ kind: "page", url: "https://example.com/news" }, { kind: "mail", from: "someone@example.com" }, { kind: "webhook" }];
    const saved = await patch({ jobs: [{ ...first, triggers }, second] }, PHONE);
    expect(saved.status).toBe(200);
    expect((saved.body.agent!.jobs[0].triggers as Array<{ kind: string }>).map((trigger) => trigger.kind)).toEqual(["page", "mail", "webhook"]);
  });

  it("built on an older state is told so first, with the agent as it is now", async () => {
    const jobs = overTheWire().jobs;
    const { version } = agent;
    await patch({ jobs: [{ ...jobs[1] }] }, {});
    const stale = await patch({ jobs, baseVersion: version }, PHONE);
    expect(stale.status).toBe(409);
    expect(stale.body.agent!.id).toBe(agent.id);
  });
});

it("the phone still changes the agent's freedoms and tools", async () => {
  const saved = await patch({ freed: { actions: ["shell"], delete: true }, inCommand: true, browser: "shared" }, PHONE);
  expect(saved.status).toBe(200);
  expect(saved.body.agent).toMatchObject({ freed: { actions: ["shell"], delete: true }, inCommand: true, browser: "shared" });
});

it("making an agent never takes a helper or a trigger from the request", async () => {
  const helpers = [{ name: "x", description: "x", path: script("x.mjs") }];
  const made = await request("POST", "/api/personal-agents", { name: `Extra ${n}`, job: "Anything.", helpers, jobs: [{ purpose: "x", triggers: [{ kind: "folder", path: mine }] }] }, PHONE);
  expect(made.status).toBe(200);
  expect(made.body.agent!.helpers).toEqual([]);
  expect(made.body.agent!.jobs.some((job) => job.triggers !== undefined)).toBe(false);
  store.delete(made.body.agent!.id);
});
