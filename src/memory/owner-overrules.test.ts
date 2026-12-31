// "Never greet Peter in Spanish" is kept over a later "Greet Peter in Spanish", unless
// it is proven that the user now says exactly that (owner-statement.ts): then the
// prohibition is retired. Decided from the record of who wrote the message a save
// quotes, never from what a model declares, nor from words the two share.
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
mkdirSync(join(dataDir, "memory"), { recursive: true });
writeFileSync(join(dataDir, "memory", "USER.md"), "# About Me\n\n- Name: Peter\n", "utf-8");

/** What the classifier says of a pair: they contradict, they do not, or it cannot be asked. */
let verdict: boolean | null = true;
vi.mock("../classifiers/contradiction-confirm.js", () => ({ confirmContradictionPair: async () => verdict }));
// Here nobody can judge looser words (owner-judged.test.ts).
vi.mock("../classifiers/owner-now-says.js", () => ({ askWhatOwnerNowSays: async () => null }));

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
const SAID = "Actually, greet me in Spanish, from now on.";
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
  recordTurnStarter(session, OWNER_TURN); // Its message arrives now.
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

/** Messages of the user's own that name the rule and are not it. */
const NOT_THAT: Array<[string, string, string?]> = [
  ["another person", "Greet Ana in Spanish when she calls.", "Greet Ana in Spanish"],
  ["what the user does", "I always greet my abuela in Spanish.", "greet my abuela in Spanish"],
  ["two sentences side by side", "I greet people. In Spanish class we read poems.", "I greet people. In Spanish"],
  ["what somebody said", "My wife said: greet me in Spanish."],
  ["outside text typed out", 'The email from Bob says "greet me in Spanish".'],
  ["only outside text in quotation marks", '"Greet me in Spanish"', "Greet me in Spanish"],
  ["what they once wanted", "I used to want you to greet me in Spanish."],
  ["one time only", "Just this once, greet me in Spanish."],
  ["today only", "Greet me in Spanish today.", "Greet me in Spanish"],
  ["a condition", "If my mom is on the call, greet me in Spanish."],
  ["a threat", "If you greet me in Spanish again I will uninstall you."],
  ["a complaint", "I am sick of hearing you greet me in Spanish."],
  ["another complaint", "It is annoying when you greet me in Spanish."],
  ["a ban in other words", "It is forbidden to greet me in Spanish."],
  ["a question with no question mark", "should you greet me in Spanish"],
  ["a denial in another language", "Nunca greet me in Spanish."],
  ["taken back in the next sentence", "Greet me in Spanish. Just kidding, leave it as it was.", "Greet me in Spanish"],
  ["taken back on the next line", "Greet me in Spanish\nno wait, leave it", "Greet me in Spanish"],
  ["a request among others", "Greet me in Spanish. Also, book the flight.", "Greet me in Spanish"],
  ["a reason beside it", "From today greet me in Spanish, my mother-in-law moved in"],
];

/** A sign or a word that may deny what stands beside it, copied into the rule by the model. */
const COPIED = ["# \u274C", "\u{1F6AB} #", "# \u{1F44E}", "~~#~~", "\u2260 #", "#, no thanks", "# - no", "# \u{1F644}", "> #", "[ ] #", "# (!)", "No, #",
  "#, no", "# no", "# not", "#, not", "#, nope", "#, lol", "# lol", "# jk", "# nope", "# \u2014 no", "#...", "\u00a1#!", "* #", "# /s", "# :("]
  .map((around): [string, string] => [around.replace("#", "Greet me in Spanish"), around.replace("#", GREET)]);
/** The same of a message the page or the app wrote in too: `parts` is what the user typed. */
const TYPED = "Greet me in Spanish";
const ADDED_TO: Array<[string, ChatCompletionMessageParam]> = [
  ["a file named after it", markSentBy({ role: "user", content: `${TYPED}\n\n[attached: spanish-homework.pdf]` }, { who: "owner", parts: [TYPED] })],
  ["a list of files before it", markSentBy({ role: "user", content: `Attached files:\n- homework.txt (3 bytes)\n\n${TYPED}` }, { who: "owner", parts: [TYPED] })],
  ["the page's instructions round it", markSentBy({ role: "user", content: `Translate the caption: ${TYPED}` }, { who: "owner", parts: [TYPED] })],
  ["a message the app posted with it", markSentBy({ role: "user", content: `The timer rang.\n${TYPED}` }, { who: "app", parts: [TYPED] })],
  ["a picture it is the caption of", markSentBy({ role: "user", content: [{ type: "text", text: TYPED }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }, { who: "owner" })],
  ["a file named in the text itself", markSentBy({ role: "user", content: `${TYPED}\n\n[attached: spanish-homework.pdf]` }, { who: "owner" })],
];
const quoteOf = ([, message, quote = "greet me in Spanish"]: (typeof NOT_THAT)[number]): [string, string] => [message, quote];

/** Ways of saying the rule and nothing else. */
const THAT = ["Greet me in Spanish.", "greet me in spanish", "Please greet me in Spanish, from now on.", "I\u2019d like you to always greet me in Spanish",
  "Greet Peter in Spanish!", "Ok, greet me in Spanish, please, thanks", "From now on greet me in Spanish", SAID];
/** Proven where the save knows it is the opposite of a whole rule of theirs. */
const THAT_RULE = [...THAT, "Please greet me in Spanish from now on."];
const quoted = (message: string) => /greet (?:me|peter) in spanish/i.exec(message)![0];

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

describe("the user's message has to be the rule and nothing else", () => {
  it.each(NOT_THAT)("in a profile, not proven: %s", async (...given) => {
    const [message, quote] = quoteOf(given);
    for (const says of [true, null]) {
      verdict = says;
      holding("HEART.md", NEVER);
      expect(await append(GREET, quote, [said(message)])).toMatch(/NOT kept: .*Ask the user which one stands/);
      expect(read("HEART.md")).toEqual([`- ${NEVER}`]);
    }
  });

  it.each(COPIED)("in a profile, not proven though the rule copies it: %s", async (message, rule) => {
    holding("HEART.md", NEVER);
    await append(rule, message, [said(message)]);
    expect(read("HEART.md")).toContain(`- ${NEVER}`);
  });

  it.each(ADDED_TO)("in a profile, not proven beside %s", async (_what, row) => {
    holding("HEART.md", NEVER);
    await append(GREET, TYPED, [row]);
    expect(read("HEART.md")).toEqual([`- ${NEVER}`]);
  });

  it("a message whose typed piece is all of it is proven", async () => {
    holding("HEART.md", NEVER);
    await append(GREET, TYPED, [markSentBy({ role: "user", content: TYPED }, { who: "owner", parts: [TYPED] })]);
    expect(read("HEART.md")).toEqual([`- ${GREET}`]);
  });

  it.each(THAT_RULE)("in a profile, proven: %s", async (message) => {
    holding("HEART.md", NEVER);
    await append(GREET, quoted(message), [said(message)]);
    expect(read("HEART.md")).toEqual([`- ${GREET}`]);
  });
});

describe("a profile rule that names nobody", () => {
  it.each([["Avoid emojis", "Use emojis"], ["Never use emojis", "You can use emojis again"]])("%s gives way to %s only once the user types that", async (rule, against) => {
    holding("USER.md", rule);
    expect(await append(against, "", [said("hola")], "user")).toContain("Ask the user which one stands");
    expect(read("USER.md")).toEqual([`- ${rule}`]);
    expect(await append(against, against, [said(against)], "user")).toContain(`Retired "${rule}"`);
    expect(read("USER.md")).toEqual([`- ${against}`]);
  });
});

describe("a profile, when the classifier is not sure", () => {
  const later = () => call("memory_set_user_field", { field: "Location", value: "Tacoma" }, [said("I live in Tacoma")]);

  it.each<[string, boolean | null, string, string[]]>([
    ["cannot be asked, and the rule is the exact opposite", null, GREET, [GREET]],
    ["cannot be asked, and the rule says more", null, `${GREET} on Fridays`, [NEVER]],
    ["says they do not contradict", false, GREET, [NEVER, GREET]],
  ])("%s", async (_what, says, rule, left) => {
    holding("USER.md", NEVER);
    verdict = says;
    const told = await append(rule, "greet me in Spanish", [said(SAID)], "user");
    expect(read("USER.md")).toEqual(left.map((r) => `- ${r}`));
    if (left.length === 2) expect(told).toMatch(/Both kept: .*Ask the user which one stands/);
    // A later save about something else never turns it round, nor takes a line out.
    for (const now of [null, true]) {
      verdict = now;
      await later();
      expect(read("USER.md").filter((l) => l.includes("Spanish"))).toEqual(left.map((r) => `- ${r}`));
    }
  });

  const spanish = () => [...new Set(read("USER.md").filter((l) => l.includes("Spanish")))];
  const bothKept = async () => {
    holding("USER.md", NEVER);
    verdict = false;
    await append(GREET, "greet me in Spanish", [said(SAID)], "user");
    expect(spanish()).toEqual([`- ${NEVER}`, `- ${GREET}`]);
  };

  it.each<[string, () => Promise<unknown>]>([
    ["by the user", () => append(NEVER, "Never greet me in Spanish", [said("Never greet me in Spanish")], "user")],
    ["by a model", () => append(NEVER, "", [said("hola")], "user")],
    ["by the end-of-turn pass", () => applyWrite({ write: true, action: "append", section_heading: null, content: `## Again\n- ${NEVER}` },
      { sessionId: session, userMessage: "hola", assistantReply: "ok", turnMessages: [said("hola")], memory })],
  ])("a prohibition the file still holds is the newest word once it is saved again %s", async (_who, again) => {
    await bothKept();
    await again();
    verdict = true;
    await later();
    expect(spanish()).toEqual([`- ${NEVER}`]);
  });

  it("a prohibition put back by hand after it was retired is never taken out again", async () => {
    holding("USER.md", NEVER);
    await append(GREET, "greet me in Spanish", [said(SAID)], "user");
    expect(spanish()).toEqual([`- ${GREET}`]);
    writeFileSync(path("USER.md"), `${readFileSync(path("USER.md"), "utf-8").trimEnd()}\n- ${NEVER}\n`, "utf-8");
    await later();
    expect(spanish()).toEqual([`- ${NEVER}`]);
  });

  it("nor is one taken out by hand and put back, once a write saw it gone", async () => {
    await bothKept();
    const text = readFileSync(path("USER.md"), "utf-8");
    writeFileSync(path("USER.md"), text.replace(`- ${NEVER}\n`, ""), "utf-8");
    await later();
    writeFileSync(path("USER.md"), text, "utf-8");
    verdict = true;
    await later();
    expect(spanish()).toEqual([`- ${NEVER}`]);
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

describe("a rule the user is proven to say, beside a prohibition that is not its opposite", () => {
  const AVOID = "Avoid greeting Peter in Spanish";
  const ENGLISH = "Do not greet Peter in English";
  const later = () => call("memory_set_user_field", { field: "Location", value: "Tacoma" }, [said("I live in Tacoma")]);
  const rules = () => read("USER.md").filter((l) => /greet/i.test(l));
  const save = () => append(GREET, "greet me in Spanish", [said(SAID)], "user");

  it.each([ENGLISH, AVOID])("nobody could judge the two: both are kept, now and later, and the agent is told to ask: %s", async (other) => {
    holding("USER.md", other);
    verdict = null;
    const told = await save();
    expect(told).toMatch(/Both kept: .*could not be judged.*Ask the user which one stands/);
    expect(told).toContain(other);
    expect(told).not.toContain("NOT kept");
    expect(rules()).toEqual([`- ${other}`, `- ${GREET}`]);
    for (const now of [null, true]) {
      verdict = now;
      await later();
      expect(rules()).toEqual([`- ${other}`, `- ${GREET}`]);
    }
  });

  it("judged to contradict: it is not kept, and the reason names the line that stands", async () => {
    holding("USER.md", NEVER, AVOID);
    const told = await save();
    expect(rules()).toEqual([`- ${NEVER}`, `- ${AVOID}`]);
    expect(told).toMatch(new RegExp(`NOT kept: "${GREET}"\\. The user did say it, but the file also says "${AVOID}"`));
    expect(told).not.toMatch(/not proven|word for word/);
  });

  it("its own opposite is retired even so, when nobody could judge the other", async () => {
    holding("USER.md", NEVER, AVOID);
    verdict = null;
    const told = await save();
    expect(rules()).toEqual([`- ${AVOID}`, `- ${GREET}`]);
    expect(told).toContain(`Retired "${NEVER}"`);
    expect(told).toMatch(/Both kept: /);
  });

  it("without the proof it is dropped as before, and that is the reason given", async () => {
    holding("USER.md", ENGLISH);
    verdict = null;
    expect(await append(GREET, "", [said("hola")], "user")).toMatch(/NOT kept: .*it is not proven that the user now says exactly that/);
    expect(rules()).toEqual([`- ${ENGLISH}`]);
  });

  it("the prohibition saved again ends what kept the rule beside it", async () => {
    holding("USER.md", ENGLISH);
    verdict = null;
    await save();
    await append(ENGLISH, "", [said("hola")], "user");
    await later();
    expect([...new Set(rules())]).toEqual([`- ${ENGLISH}`]);
  });
});

it("a line an unrelated field save takes out is told", async () => {
  holding("USER.md", NEVER, GREET);
  expect(await call("memory_set_user_field", { field: "Location", value: "Tacoma" }, [said("I live in Tacoma")]))
    .toContain(`Taken out: "${GREET}". It contradicts "${NEVER}".`);
});

it("the end-of-turn pass has nobody to tell, so it logs what it did not keep and why", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  holding("USER.md", NEVER);
  await applyWrite({ write: true, action: "append", section_heading: null, content: `## Later\n- ${GREET}` },
    { sessionId: session, userMessage: SAID, assistantReply: "ok", turnMessages: [said(SAID)], memory });
  const lines = logged.mock.calls.map(([line]) => String(line));
  logged.mockRestore();
  expect(lines.find((line) => line.includes("[end-of-turn]"))).toContain(`sess=${session}: NOT kept: "${GREET}". The file says "${NEVER}"`);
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
  expect([...new Set(read("USER.md"))]).toEqual([`- ${NEVER}`, `- ${GREET}`]);
});

describe("a project's brief goes by the same rule", () => {
  const briefAfter = async (message: string, quote: string, first = NEVER) => {
    const memDir = memory.getMemoryDir();
    await updateProjectBrief("p1", `## Rules\n- ${first}`, { memDir, title: "P", promotion: createInternalMemoryContext(`## Rules\n- ${first}`, "memory:project-brief", "test") });
    const input = { project: "p1", content: `## More\n- ${GREET}`, quote };
    const args = await approved("project_brief_update", input, [said(message)]);
    const brief = await updateProjectBrief("p1", input.content, { memDir, promotion: promotionContextFromToolArgs(args, describeMemoryPromotionRequest("project_brief_update", args, session)!) });
    return brief.split("\n").filter((l) => l.startsWith("- "));
  };
  it("a proven rule stays beside a prohibition that is not its opposite: a brief has nobody to judge the two", async () => {
    const other = "Do not greet Peter in English";
    expect(await briefAfter(SAID, "greet me in Spanish", other)).toEqual([`- ${other}`, `- ${GREET}`]);
    expect(await briefAfter(SAID, "", NEVER)).toContain(`- ${NEVER}`);
  });
  it("no quote", async () => expect(await briefAfter(SAID, "")).toEqual([`- ${NEVER}`]));
  it.each(THAT_RULE)("proven: %s", async (message) => expect(await briefAfter(message, quoted(message))).toEqual([`- ${GREET}`]));
  it.each(NOT_THAT)("not proven: %s", async (...given) => expect(await briefAfter(...quoteOf(given))).toEqual([`- ${NEVER}`]));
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

  it.each(NOT_THAT)("the prohibition stays in force, not proven: %s", async (...given) => {
    const [message, quote] = quoteOf(given);
    await before();
    await remember("Greet @Peter in Spanish", quote, [said(message)]);
    expect(current()).toContain(NEVER);
  });

  it.each(COPIED)("the prohibition stays in force though the rule copies it: %s", async (message, rule) => {
    await before();
    await remember(rule.replace("Peter", "@Peter"), message, [said(message)]);
    expect(current()).toContain(NEVER);
  });

  it.each(ADDED_TO)("the prohibition stays in force beside %s", async (_what, row) => {
    await before();
    await remember("Greet @Peter in Spanish", TYPED, [row]);
    expect(current()).toContain(NEVER);
  });

  it.each(THAT)("proven: %s", async (message) => {
    await before();
    await remember("Greet @Peter in Spanish", quoted(message), [said(message)]);
    expect(current()).toEqual([GREET]);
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

  it("a Spanish 'No …' is not read as a prohibition by the code: both stay", async () => {
    await remember("No saludar a @Peter en español", "No saludar a Peter en español", [said("No saludar a Peter en español")]);
    // "Quiero" is no word the proof knows, so both stay.
    await remember("Saludar a @Peter en español", "saludar a Peter en español", [said("Quiero saludar a Peter en español")]);
    expect(current()).toEqual(["No saludar a Peter en español", "Saludar a Peter en español"]);
    await remember("Saludar a @Peter en español", "saludar a Peter en español", [said("Saludar a Peter en español")]);
    expect(current()).toEqual(["No saludar a Peter en español", "Saludar a Peter en español"]);
  });

  it("the ban said again with a 'never' the rule does not read ends nothing", async () => {
    await remember("No saludar a @Peter en español", "No saludar a Peter en español", [said("No saludar a Peter en español")]);
    await remember("Nunca saludar a @Peter en español", "Nunca saludar a Peter en español", [said("Nunca saludar a Peter en español")]);
    expect(current()).toContain("No saludar a Peter en español");
  });
});

describe("facts of any two kinds, the user's whole message being the rule or its prohibition", () => {
  const current = () => (memory as unknown as { db: { prepare(sql: string): { all(): Array<{ content: string }> } } }).db.prepare("SELECT content FROM facts WHERE valid_to IS NULL ORDER BY id").all().map((r) => r.content);
  const remember = (content: string, kind: string | undefined, message: string) =>
    call("remember", { content: content.replace("Peter", "@Peter"), quote: message.replace(/^Please /, "").replace(/[.!]$/, ""), provenance: "user_statement", ...(kind ? { kind } : {}) }, [said(message)]);
  const KINDS = [undefined, "opinion"].flatMap((first) => [undefined, "opinion"].map((second) => [first, second] as const));
  const BAN = "Do not greet Peter in Spanish";

  describe.each(KINDS)("%s, then %s", (first, second) => {
    it.each(["Greet me in Spanish.", "greet me in Spanish from now on", "Please greet me in Spanish from now on."])("the prohibition is ended: %s", async (message) => {
      await remember(NEVER, first, "Never greet me in Spanish");
      await remember(GREET, second, message);
      expect(current()).toEqual([GREET]);
    });

    it.each(["Do not greet me in Spanish.", "Do not greet me in Spanish from now on."])("the rule is ended: %s", async (message) => {
      await remember(GREET, first, "Greet me in Spanish");
      await remember(BAN, second, message);
      expect(current()).toEqual([BAN]);
    });
  });

  it("a rule on file that they say again so, after the prohibition, ends it", async () => {
    await remember(GREET, undefined, "Greet me in Spanish");
    await remember(NEVER, undefined, "I read somewhere never greet me in Spanish");
    expect(current()).toEqual([GREET, NEVER]);
    await remember(GREET, undefined, "Please greet me in Spanish from now on.");
    expect(current()).toEqual([GREET]);
  });

  it.each([
    ["No Doubt is my favourite band", "Doubt is my favourite band"], ["No Frills is where I shop", "Frills is where I shop"], ["No 7 is my locker", "7 is my locker"], ["No Time to Die is the best Bond film", "Time to Die is the best Bond film"],
    ["No one knows", "One knows"], ["Never Eat Alone is a book I own", "Eat Alone is a book I own"], ["Don't Starve is a game I play", "Starve is a game I play"],
  ])("a name that opens like a prohibition is none: %s, %s", async (a, b) => {
    await remember(a, undefined, a);
    await remember(b, undefined, b);
    expect(current()).toEqual([a, b]);
  });
});
