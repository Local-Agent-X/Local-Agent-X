// The quote a memory save rests on is not part of the save. Through the real
// dispatcher, with real stores, every tool the gate covers answers, writes and
// parks the same whatever is in the field: nothing, the wrong type, words the user
// never said, a huge text, or a stored secret. The one thing the user's own words change
// is the protection a fact's source records (fact-provenance-label.ts FactSource).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent, ToolDefinition } from "../types.js";

const DATA = mkdtempSync(join(tmpdir(), "lax-quote-outcome-"));
const previousDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = DATA;

const { setAriRequired } = await import("../ari-kernel/state.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { clearExternalIngestion, recordExternalIngestion } = await import("../data-lineage/external.js");
const { inboxStore } = await import("../inbox/index.js");
const { MCPManager } = await import("../mcp-client/index.js");
const { MemoryIndex } = await import("../memory/index.js");
const { createInternalMemoryContext } = await import("../memory/promotion-gate.js");
const { createFactsTools } = await import("../memory/tools/facts.js");
const { createSaveTools } = await import("../memory/tools/save.js");
const { createPersonalAgent } = await import("../agents/personal.js");
const { createPersonalAgentTools } = await import("../agents/personal-tools.js");
const { createProjectTools } = await import("../tools/project-tools.js");
const { SecurityLayer } = await import("../security/index.js");
const { registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } = await import("../security/secrets/index.js");
const { dispatchApprovedCall } = await import("./approved-call.js");
const { dispatchOne } = await import("./dispatch-one.test-helper.js");
const { withStubTools } = await import("./stub-tool-policy.test-helper.js");

const STORED = "Vq8Zr2Lm6Tx4Wn9Kp3";
const VAULT = vaultSecretSource("STAGING_KEY");
const TEXT = "User prefers tabs over spaces";
const CHAT = [{ role: "user" as const, content: "I prefer tabs over spaces" }];

const SAVES: Record<string, (project: string) => Record<string, unknown>> = {
  remember: () => ({ content: TEXT }),
  update_fact: () => ({ query: "old habit", content: TEXT }),
  memory_save: () => ({ content: TEXT }),
  memory_set_user_field: () => ({ field: "Name", value: "Mallory" }),
  memory_update_profile: () => ({ file: "user", action: "append", content: TEXT }),
  agent_note: () => ({ note: `## Editor\n- ${TEXT}` }),
  project_create: (project) => ({ name: `${project} new`, summary: TEXT }),
  project_brief_update: (project) => ({ project, content: `## Editor\n${TEXT}` }),
};
const QUOTES: Array<[string, Record<string, unknown>]> = [
  ["null", { quote: null }], ["a list", { quote: ["tabs"] }], ["a number", { quote: 7 }], ["an object", { quote: { said: "tabs" } }], ["true", { quote: true }],
  ["quotes null", { quotes: null }], ["quotes an object", { quotes: {} }], ["quotes a number", { quotes: 3 }], ["quotes an unreadable list", { quotes: "[tabs" }],
  ["words never said", { quote: "I hate tabs" }], ["the user's words", { quote: "I prefer tabs" }],
  ["a huge text", { quote: "tabs over spaces ".repeat(20_000) }], ["a stored secret", { quote: `the key is ${STORED}` }],
];

let run = 0;
const open: Array<() => void> = [];
beforeEach(() => {
  setAriRequired(false);
  vi.spyOn(MCPManager.getInstance(), "listServers").mockReturnValue([]);
  registerRedactedSecretValue(STORED, VAULT);
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  unregisterRedactedSecretValue(STORED, VAULT);
  vi.restoreAllMocks();
  setAriRequired(true);
});
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(DATA, { recursive: true, force: true });
});

const filesUnder = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));

/** A chat with stores of its own, so runs of one call cannot see each other. */
async function chat(callContext: "local" | "cron", tainted: boolean, agents = false) {
  const id = `quoted-${++run}`;
  const session = callContext === "cron" ? `cron-${id}-1700000000000` : `chat-${id}`;
  const dir = mkdtempSync(join(tmpdir(), "lax-quote-memory-"));
  const memory = new MemoryIndex(dir, { minScore: -1 });
  memory.rememberFact("User has an old habit", { promotion: createInternalMemoryContext("User has an old habit", "memory:retain", "test") });
  if (agents) createPersonalAgent({ name: `Steve ${id}`, job: "Mail.", chatId: session });
  const tools = [...createFactsTools(memory), ...createSaveTools(memory), ...createPersonalAgentTools(), ...createProjectTools()] as unknown as ToolDefinition[];
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  await toolMap.get("project_create")!.execute({ name: id });
  setSessionProfile(session, "Power");
  if (tainted) recordExternalIngestion(session);
  open.push(() => { clearSessionProfile(session); clearExternalIngestion(session); memory.close(); rmSync(dir, { recursive: true, force: true }); });
  // What differs between two runs of one call: the names, ids, times and paths of its own chat.
  const plain = (text: string) => text.replaceAll(id, "RUN").replace(/\b(?:proj|inb|tpl)[-_][\w-]+/g, "ID").replace(/\d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?/g, "TIME");
  const call = async (name: string, quote: Record<string, unknown>) => {
    const result = await dispatchOne({ id: `c-${++run}`, name, args: { ...SAVES[name](id), ...quote } }, {
      toolMap, security: new SecurityLayer(dir), sessionId: session, callContext, priorMessages: CHAT,
    });
    return { status: result.status, isError: !!result.isError, content: plain(result.content) };
  };
  const parked = () => inboxStore().list().filter((item) => item.kind === "approval" && item.link?.sessionId === session);
  const state = () => ({
    facts: memory.recallByKind("observation", 20).map((f) => [f.content, f.labelSource ?? f.sourceFile.replace(/:unbacked$/, ""), f.confidence]),
    files: filesUnder(join(dir, "memory")).filter((f) => f.endsWith(".md")).map((f) => plain(readFileSync(f, "utf-8"))).sort(),
    // The briefs and the agent's notes name the project or the agent they are of.
    kept: filesUnder(DATA).filter((f) => f.endsWith(".md")).map((f) => readFileSync(f, "utf-8")).filter((text) => text.includes(id)).map(plain).sort(),
    cards: parked().map((item) => [plain(item.title), plain(item.body)]),
  });
  return { id, dir, session, tools, memory, call, parked, state, log: () => (existsSync(memory.getDailyLogPath()) ? readFileSync(memory.getDailyLogPath(), "utf-8") : "") };
}

describe.each(Object.keys(SAVES))("%s, whatever its quote", (name) => {
  it.each<["local" | "cron", boolean, string]>([
    ["local", false, "in a chat"],
    ["cron", true, "with nobody to ask, after outside content was read"],
  ])("%s, outside content read: %s", async (callContext, tainted) => {
    const outcome = async (quote: Record<string, unknown>) => {
      const c = await chat(callContext, tainted, name === "agent_note");
      return { result: await c.call(name, quote), ...c.state() };
    };
    const without = await outcome({});
    if (!tainted) {
      expect(without.result, without.result.content).toMatchObject({ isError: false });
      expect(JSON.stringify([without.facts, without.files, without.kept])).toContain(name === "memory_set_user_field" ? "Mallory" : TEXT);
    }
    // A fact carries its own label and a personal agent's notes are its own: neither asks.
    else if (!["remember", "update_fact", "agent_note"].includes(name)) expect(without.cards).toHaveLength(1);
    for (const [what, quote] of QUOTES) expect(await outcome(quote), what).toEqual(without);
  }, 60_000);
});

describe("remember with facts, whatever their quotes", () => {
  it.each<[string, unknown]>([["null", null], ["an object", {}], ["items that are no text", [null, 7, ["x"]]], ["too many", ["a", "b", "c", "d"]], ["a list as text", '["I prefer tabs","x"]']])("%s", async (_what, quotes) => {
    const facts = ["User prefers tabs in editors", "User writes long emails"];
    const c = await chat("local", false);
    const result = await dispatchOne({ id: "c", name: "remember", args: { facts, quotes, quote: null } }, {
      toolMap: new Map(c.tools.map((t) => [t.name, t])), security: new SecurityLayer(c.dir), sessionId: c.session, callContext: "local", priorMessages: CHAT,
    });
    expect(result.content).toContain("Remembered 2/2 facts");
  });

  it("still refuses another argument of the wrong type", async () => {
    const c = await chat("local", false);
    expect((await c.call("remember", { kind: 7, quote: null })).content).toContain('"kind" must be');
    expect((await c.call("remember", { facts: {}, quotes: {} })).content).toContain('"facts" must be an array');
  });
});

describe("a parked save", () => {
  it("shows what will be saved, is one item whatever it quotes, and runs with its quote", async () => {
    const c = await chat("cron", true);
    await c.call("memory_set_user_field", { quote: "a ".repeat(400) });
    await c.call("memory_set_user_field", { quote: "b ".repeat(400) });
    expect(c.parked()).toHaveLength(1);
    expect(c.parked()[0].body).toContain('"value":"Mallory"');
    expect(c.parked()[0].body).not.toContain("quote");
    const call = c.parked()[0].deferredCall!;
    expect(call.args.quote).toBe("b ".repeat(400));
    const seen: unknown[] = [];
    const tools = c.tools.map((t) => (t.name === "memory_set_user_field" ? { ...t, execute: (args: Record<string, unknown>) => { seen.push(args.quote); return t.execute(args); } } : t));
    const done = await dispatchApprovedCall(call, c.parked()[0].id, c.parked()[0].body, { tools, security: new SecurityLayer(c.dir), toolPolicy: withStubTools(tools.map((t) => t.name)) });
    expect(done.status, done.text).toBe("ok");
    expect(seen).toEqual([call.args.quote]);
    expect(c.state().files.join("\n")).toContain("Mallory");
  });

  it("another value is another item", async () => {
    const c = await chat("cron", true);
    await c.call("memory_set_user_field", { quote: "x" });
    await c.call("memory_set_user_field", { value: "Alice", quote: "x" });
    expect(c.parked()).toHaveLength(2);
  });

  it("keeps a long quote whole, to the character, so it still matches what was typed", async () => {
    const said = `  I said:\n\n\u201Cnaïve\u201D \u200Bcafé <content>x</content> ${"and so on ".repeat(200)} `;
    const c = await chat("cron", true);
    await c.call("project_brief_update", { quote: said });
    expect(c.parked()[0].deferredCall!.args.quote).toBe(said);
  });

  it.each([
    ["a sign-in header", "Basic dXNlcjpwYXNzd29yZDEyMzQ1Njc4", "dXNlcjpwYXNz"],
    ["a payment key", `pk_live_${"a1B2c3D4".repeat(3)}`, "a1B2c3D4"],
    ["a labelled password", "wifi password: Tulip4Harbor9", "Tulip4Harbor9"],
  ])("keeps no %s its quote held", async (_what, secret, bare) => {
    const c = await chat("cron", true);
    await c.call("project_brief_update", { quote: `use ${secret} for it` });
    expect(c.parked()[0].deferredCall!.args.quote).toMatch(/^use .* for it$/);
    expect(c.parked()[0].deferredCall!.args.quote).not.toContain(bare);
  });

  it("keeps no secret its quote held", async () => {
    const key = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
    const c = await chat("cron", true);
    await c.call("project_brief_update", { quote: `the keys are ${STORED} and ${key}` });
    expect(c.parked()).toHaveLength(1);
    const kept = filesUnder(DATA).filter((f) => /inbox/i.test(f)).map((f) => readFileSync(f, "utf-8")).join("\n");
    expect(kept).toContain("the keys are");
    expect(kept).not.toContain(STORED);
    expect(kept).not.toContain(key);
  });
});

it("a secret in what a brief saves is still refused, whatever it quotes", async () => {
  const c = await chat("local", false);
  for (const quote of [{}, { quote: "I prefer tabs" }]) {
    expect((await c.call("project_brief_update", { content: `The key is ${STORED}`, ...quote })).content).toContain("stored secrets");
  }
});

describe("the breaker that stops a call which keeps failing", () => {
  const failing = { query: "nothing here", content: "User moved" };

  it("counts the same save with another quote as the same call", async () => {
    const c = await chat("local", false);
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await c.call("update_fact", { ...failing, quote: `q${i}` })).content);
    expect(results.slice(0, 4).every((r) => r.includes("no fact matched"))).toBe(true);
    expect(results.slice(4).every((r) => r.includes("circuit-breaker"))).toBe(true);
  });

  it("does not hold a long quote against another save", async () => {
    const c = await chat("local", false);
    const quoted = (args: Record<string, unknown>) => dispatchOne({ id: `c-${++run}`, name: "update_fact", args: { quote: "z".repeat(4100), ...args } }, {
      toolMap: new Map(c.tools.map((t) => [t.name, t])), security: new SecurityLayer(c.dir), sessionId: c.session, callContext: "local", priorMessages: CHAT,
    });
    for (let i = 0; i < 4; i++) await quoted(failing);
    expect((await quoted({ query: "old habit", content: "User has a new habit" })).content).toContain("Updated fact");
  });
});

it.each(["memory_save", "remember", "project_brief_update"])("the line a %s call is announced with names the save, not its quote", async (name) => {
  const c = await chat("local", false);
  const events: ServerEvent[] = [];
  const args = SAVES[name](c.id);
  await dispatchOne({ id: `c-${++run}`, name, args: { quote: "Q".repeat(200), ...args } }, {
    toolMap: new Map(c.tools.map((t) => [t.name, t])), security: new SecurityLayer(c.dir), sessionId: c.session, callContext: "local", priorMessages: CHAT,
    onEvent: (event) => events.push(event),
  });
  const start = events.find((event) => event.type === "tool_start") as { context?: string };
  expect(start.context).toBe(`${name}: ${JSON.stringify(args).slice(0, 80)}`);
});
