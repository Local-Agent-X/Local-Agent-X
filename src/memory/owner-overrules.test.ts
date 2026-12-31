// "Never greet Peter in Spanish" is kept over a later "Greet Peter in Spanish", unless
// the later one is the user's own words: then the prohibition is retired. Decided from
// the record of who wrote the message a save quotes, never from what a model declares.
// The approval phase, the tools, the gate and the stores are the real ones.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { SecurityLayer } from "../security/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "lax-owner-overrules-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;

/** What the classifier says of a pair: they contradict, they do not, or it cannot be asked. */
let verdict: boolean | null = true;
vi.mock("../classifiers/contradiction-confirm.js", () => ({ confirmContradictionPair: async () => verdict }));

const { createContext } = await import("../tool-execution/context.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { getTurnRegistry, releaseTurn } = await import("../session/turn-lock.js");
const { OWNER_TURN, recordTurnStarter } = await import("../session/turn-starter.js");
const { markSentBy } = await import("../sent-by.js");
const { MemoryIndex } = await import("./index.js");
const { applyWrite } = await import("./end-of-turn-write.js");
const { updateProjectBrief } = await import("./project-brief.js");
const { describeMemoryPromotionRequest, promotionContextFromToolArgs, createInternalMemoryContext } = await import("./promotion-gate.js");
const { createFactsTools } = await import("./tools/facts.js");
const { createSaveTools } = await import("./tools/save.js");
const { createChangesTool } = await import("./tools/changes.js");

const NEVER = "Never greet Peter in Spanish";
const GREET = "Greet Peter in Spanish";
const SAID = "Actually, greet me in Spanish from now on.";
const FILES = [["user", "USER.md"], ["heart", "HEART.md"], ["identity", "IDENTITY.md"]] as const;

let root: string;
let memory: InstanceType<typeof MemoryIndex>;
let session: string;
let seq = 0;
/** A repeated heading replaces its section, so each save has its own. */
let headings = 0;

beforeEach(() => {
  verdict = true;
  root = mkdtempSync(join(tmpdir(), "lax-owner-overrules-memory-"));
  memory = new MemoryIndex(root, { minScore: -1 });
  mkdirSync(memory.getMemoryDir(), { recursive: true });
  session = `owner-overrules-${seq++}`;
  setSessionProfile(session, "Power");
  expect(getTurnRegistry().acquireTurn(session, new AbortController(), "chat")).toBe(true);
  recordTurnStarter(session, OWNER_TURN);
});
afterEach(() => {
  releaseTurn(session);
  clearSessionProfile(session);
  memory.close();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const said = (content: string): ChatCompletionMessageParam => markSentBy({ role: "user", content }, { who: "owner" });
const other = (content: string): ChatCompletionMessageParam => markSentBy({ role: "user", content }, { who: "other" });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });

/** The arguments of a call as the real approval phase leaves them. */
async function approved(name: string, input: Record<string, unknown>, rows: ChatCompletionMessageParam[], callContext = "local"): Promise<Record<string, unknown>> {
  const args: Record<string, unknown> = { ...input, _sessionId: session };
  const ctx = createContext({
    tc: { id: `tc-${session}`, name, arguments: JSON.stringify(args) }, toolMap: new Map(), security: {} as SecurityLayer,
    sessionId: session, callContext: callContext as "local", operationId: `op-${session}`, priorMessages: rows,
  });
  ctx.args = args;
  expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  return args;
}
async function call(name: string, input: Record<string, unknown>, rows: ChatCompletionMessageParam[], callContext?: string) {
  const args = await approved(name, input, rows, callContext);
  const tool = [...createFactsTools(memory), ...createSaveTools(memory)].find((t) => t.name === name)!;
  const result = await (tool.execute as (a: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>)(args);
  expect(result.isError, result.content).toBeFalsy();
  return result.content;
}

const path = (file: string) => join(memory.getMemoryDir(), file);
const read = (file: string) => readFileSync(path(file), "utf-8").split(/\r?\n/).filter((l) => l.startsWith("- "));
const holding = (file: string, ...rules: string[]) => writeFileSync(path(file), `# Profile\n\n## Rules\n${rules.map((r) => `- ${r}`).join("\n")}\n`, "utf-8");
const append = (rule: string, quote: string, rows: ChatCompletionMessageParam[], file = "heart", callContext?: string) =>
  call("memory_update_profile", { file, action: "append", content: `## Greeting ${headings++}\n- ${rule}`, quote }, rows, callContext);

/** Every way a newer line is not the user's own word for the opposite. */
const NOT_THEIRS: Array<[string, string, ChatCompletionMessageParam[], string?]> = [
  ["inferred, with no quote", "", [said("Hola! Qué tal?")]],
  ["with no quote, though they said it", "", [said(SAID)]],
  ["with a quote they never typed", "greet me in Spanish", [said("hello there")]],
  ["resting on a bare yes", "yes", [agent("Shall I greet you in Spanish?"), said("yes")]],
  ["resting on other words of theirs", "Spanish", [said("I am learning Spanish")]],
  ["quoted out of a denial", "greet me in Spanish", [said("Please don't greet me in Spanish")]],
  ["quoted out of a denial with a curly apostrophe", "greet me in Spanish", [said("Please don’t greet me in Spanish")]],
  ["quoted out of another denial", "greet me in Spanish", [said("You shouldn't greet me in Spanish")]],
  ["quoted from a list of what they do not want", "greet me in Spanish", [said("What I don't want:\n- use emojis\n- greet me in Spanish")]],
  ["quoted from a question", "greet me in Spanish", [said("Did I ask you to greet me in Spanish?")]],
  ["said once and denied once", "greet me in Spanish", [said("I said greet me in Spanish. Now I say never greet me in Spanish.")]],
  ["quoted from an earlier message", "greet me in Spanish", [said(SAID), agent("ok"), said("save it")]],
  ["written by another agent or person", "greet me in Spanish", [other(SAID)]],
  ["pasted, not typed", "greet me in Spanish", [said(`see <pasted_content id="1">${SAID}</pasted_content>`)]],
  ["asked for by a scheduled job", "greet me in Spanish", [said(SAID)], "cron"],
];

describe.each(FILES)("%s profile", (key, file) => {
  it("the user's own newer words retire the prohibition, and the record keeps it", async () => {
    holding(file, NEVER, "Keep answers short");
    expect(await append(GREET, "greet me in Spanish", [said(SAID)], key)).toContain(`Retired "${NEVER}"`);
    expect(read(file)).toEqual(["- Keep answers short", `- ${GREET}`]);
    const history = join(memory.getMemoryDir(), ".history");
    expect(readdirSync(history).some((f) => f.startsWith(file) && readFileSync(join(history, f), "utf-8").includes(NEVER))).toBe(true);
    const { content } = await createChangesTool(memory).execute({ query: NEVER });
    expect(content).toContain(`the user said it against "${NEVER}", which was retired`);
  });

  // A scheduled job's profile write asks on a card first, so it is judged in the fact tests.
  it.each(NOT_THEIRS.filter(([, , , callContext]) => !callContext))("the prohibition stays, and the agent is told to ask: %s", async (_what, quote, rows) => {
    holding(file, NEVER);
    expect(await append(GREET, quote, rows, key)).toMatch(/NOT kept: .*Ask the user which one stands/);
    expect(read(file)).toEqual([`- ${NEVER}`]);
  });
});

describe("a profile, when the classifier is not sure", () => {
  const later = () => call("memory_set_user_field", { field: "Location", value: "Tacoma" }, [said("I live in Tacoma")]);

  it.each<[string, boolean | null, string, string[]]>([
    ["cannot be asked, and the rule is the exact opposite", null, GREET, [GREET]],
    ["cannot be asked, and the rule says more", null, `${GREET} on Fridays`, [NEVER, `${GREET} on Fridays`]],
    ["says they do not contradict", false, GREET, [NEVER, GREET]],
  ])("%s", async (_what, says, rule, left) => {
    holding("USER.md", NEVER);
    verdict = says;
    const told = await append(rule, "greet me in Spanish", [said(SAID)], "user");
    expect(read("USER.md")).toEqual(left.map((r) => `- ${r}`));
    if (left.length === 2) expect(told).toMatch(/Both kept: .*Ask the user which one stands/);
    // A later save about something else never turns it round.
    verdict = null;
    await later();
    expect(read("USER.md")).toContain(`- ${rule}`);
    verdict = true;
    await later();
    expect(read("USER.md").filter((l) => l.includes("Spanish"))).toEqual([`- ${rule}`]);
  });

  it("two lines nobody has a record of are settled as before", async () => {
    holding("USER.md", NEVER, GREET);
    await later();
    expect(read("USER.md").filter((l) => l.includes("Spanish"))).toEqual([`- ${NEVER}`]);
  });

  it("a prohibition the user goes back to wins again, and an inference cannot undo that", async () => {
    holding("HEART.md", NEVER);
    await append(GREET, "greet me in Spanish", [said(SAID)]);
    await append(NEVER, "Never greet me in Spanish", [said("Never greet me in Spanish")]);
    expect(read("HEART.md")).toEqual([`- ${NEVER}`]);
    await append(GREET, "", [said("hola")]);
    expect(read("HEART.md")).toEqual([`- ${NEVER}`]);
  });

  it("a rule that another prohibition also rules out retires neither", async () => {
    const wider = "Never greet Peter in Spanish or French at work meetings or dinners";
    holding("HEART.md", NEVER, wider);
    await append(GREET, "greet me in Spanish", [said(SAID)]);
    expect(read("HEART.md")).toEqual([`- ${NEVER}`, `- ${wider}`]);
  });

  it.each([[`Always ${GREET.toLowerCase()}`, NEVER], ["Use emojis in replies", "Don't use emojis in replies"]])("a newer prohibition still ends an older rule: %s", async (rule, never) => {
    holding("HEART.md", rule);
    await append(never, never, [said(never)]);
    expect(read("HEART.md")).toEqual([`- ${never}`]);
  });
});

it("the end-of-turn pass, whose text is a model's, overrules nothing and undoes nothing the user settled", async () => {
  const write = () => applyWrite({ write: true, action: "append", section_heading: null, content: `## Later\n- ${GREET}` },
    { sessionId: session, userMessage: SAID, assistantReply: "ok", turnMessages: [said(SAID)], memory });
  holding("USER.md", NEVER);
  expect(await write()).toEqual({ ok: true });
  expect(read("USER.md")).toEqual([`- ${NEVER}`]);
  verdict = false;
  await append(GREET, "greet me in Spanish", [said(SAID)], "user");
  verdict = true;
  expect(await write()).toEqual({ ok: true });
  expect([...new Set(read("USER.md"))]).toEqual([`- ${GREET}`]);
});

it.each<[string, string, string[]]>([["the user's words", "greet me in Spanish", [GREET]], ["no quote", "", [NEVER]]])("a project's brief goes by the same rule: %s", async (_what, quote, left) => {
  const memDir = memory.getMemoryDir();
  await updateProjectBrief("p1", `## Rules\n- ${NEVER}`, { memDir, title: "P", promotion: createInternalMemoryContext(`## Rules\n- ${NEVER}`, "memory:project-brief", "test") });
  const input = { project: "p1", content: `## More\n- ${GREET}`, quote };
  const args = await approved("project_brief_update", input, [said(SAID)]);
  const brief = await updateProjectBrief("p1", input.content, { memDir, promotion: promotionContextFromToolArgs(args, describeMemoryPromotionRequest("project_brief_update", args, session)!) });
  expect(brief.split("\n").filter((l) => l.startsWith("- "))).toEqual(left.map((r) => `- ${r}`));
});

describe("facts", () => {
  type Row = { content: string; valid_to: number | null; invalidated_by: number | null };
  const rows = () => (memory as unknown as { db: { prepare(sql: string): { all(): Row[] } } }).db.prepare("SELECT content, valid_to, invalidated_by FROM facts ORDER BY id").all();
  const current = () => rows().filter((r) => r.valid_to === null).map((r) => r.content);
  const remember = (content: string, quote: string, chat: ChatCompletionMessageParam[], callContext?: string) =>
    call("remember", { content, quote, kind: "opinion", provenance: "user_statement" }, chat, callContext);
  const before = () => remember(`${NEVER.replace("Peter", "@Peter")}`, "Never greet me in Spanish", [said("Never greet me in Spanish")]);

  it("the user's own newer words end the prohibition, which stays as history", async () => {
    await before();
    await remember("Greet @Peter in Spanish", "greet me in Spanish", [said(SAID)]);
    expect(current()).toEqual([GREET]);
    expect(rows()[0]).toMatchObject({ content: NEVER, invalidated_by: expect.any(Number) });
  });

  it.each(NOT_THEIRS)("the prohibition stays in force: %s", async (_what, quote, chat, callContext) => {
    await before();
    await remember("Greet @Peter in Spanish", quote, chat, callContext);
    expect(current()).toContain(NEVER);
  });

  it("and is ended when they say so of a rule a model had saved beside it", async () => {
    await before();
    await remember("Greet @Peter in Spanish", "", [said("hola")]);
    expect(current()).toEqual([NEVER, GREET]);
    await remember("Greet @Peter in Spanish", "greet me in Spanish", [said(SAID)]);
    expect(current()).toEqual([GREET]);
  });

  it("in one call of several facts, only by the quote of its own fact", async () => {
    await before();
    const facts = ["Greet @Peter in Spanish", "@Peter likes jazz"];
    await call("remember", { facts, quotes: ["", SAID], kind: "opinion" }, [said(SAID)]);
    expect(current()).toContain(NEVER);
  });

  it("a rule that is not the exact opposite leaves it: nobody can check that one", async () => {
    await before();
    await remember("Greet @Peter in Spanish on Fridays", "greet me in Spanish on Fridays", [said("greet me in Spanish on Fridays")]);
    expect(current()).toContain(NEVER);
  });

  it("in another language whose 'no' the rule reads", async () => {
    await remember("No saludar a @Peter en español", "No saludar a Peter en español", [said("No saludar a Peter en español")]);
    await remember("Saludar a @Peter en español", "saludar a Peter en español", [said("Quiero saludar a Peter en español")]);
    expect(current()).toEqual(["Saludar a Peter en español"]);
  });
});
