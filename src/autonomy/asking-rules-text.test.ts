// What the settings and an agent's instructions say about asking, held to what
// the gates do. Each claim is read out of the text the user sees, and the call
// it is about is put through the approval phase (or the draft closer, or the
// profile's own decision): a text that says "asks" of something that runs, or
// leaves out something that asks, fails here.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-asking-text-"));
vi.mock("../cron/agent-jobs.js", () => ({ syncAgentJobSchedules: async () => {} }));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const { inboxStore } = await import("../inbox/index.js");
const { inboxApprovalRequest } = await import("../inbox/approvals.js");
const personal = await import("../agents/personal.js");
const { savePersonalAgentChange } = await import("../agents/personal-agent-save.js");
const { closeFreedDrafts } = await import("../agents/freed-drafts.js");
const { personalRunPrompt } = await import("../agents/personal-runs.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { writeOp } = await import("../ops/op-store.js");
const { getRiskDecision } = await import("../approval-decision.js");
const { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile } = await import("./profile-store.js");
const { PROFILE_NAMES } = await import("./profiles.js");
const { askingTexts } = await import("./asking-rules-text.js");
const { DEEDS, riskOfDeed } = await import("./deeds.js");
const { COMMIT_KINDS } = await import("../tools/browser-tools/commit-names.js");
const { ACTION_TEXTS, ASK_TEXTS, whyAsked } = await import("../tool-execution/ask-texts.js");
const { EVERY_KIND, FLOOR_LINES, isFloor } = await import("../tool-execution/owner-yes.js");
type AskKind = import("../tool-execution/owner-yes.js").AskKind;
type ToolRisk = import("../tool-registry.js").ToolRisk;
type ToolCallContext = import("../tool-execution/context.js").ToolCallContext;
type Op = import("../ops/types.js").Op;

const OP = "op_asking_text";
const RUN = "agent-run-asking-1";
let rita = "";

beforeEach(() => {
  writeOp({
    id: OP, type: "agent_spawn", task: "nightly", contextPack: {} as Op["contextPack"], lane: "background", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
    ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
  } as Op);
  const made = personal.createPersonalAgent({ name: "Rita", job: "Run the experiments.", chatId: "chat-rita" });
  rita = made.id;
  agentBindings().setRun(RUN, rita, made.jobs[0].id);
  saveProfileName("Safe");
});
afterEach(() => {
  for (const template of AgentTemplateStore.getInstance().list()) if (template.personal) AgentTemplateStore.getInstance().delete(template.id);
  for (const item of inboxStore().list()) inboxStore().dismiss(item.id);
});

const save = (patch: Record<string, unknown>) => savePersonalAgentChange({ cron: {} as never, broadcast: () => {}, fromPhone: false }, rita, patch);
const runPrompt = () => personalRunPrompt(AgentTemplateStore.getInstance().get(rita) as never);

/** What a call that only this kind of reason stands on really does, unwatched. */
let calls = 0;
async function really(kind: AskKind, sessionId: string): Promise<"runs" | "asks" | "refused"> {
  const ctx = {
    tc: { id: `t${++calls}`, name: "read", arguments: "{}" }, args: { path: `f${calls}.md` }, sessionId, operationId: OP, callContext: "delegated",
    approvalContext: "", riskLevel: "low", allowed: true, msgs: [], asks: [{ kind, reason: "Because.", buildRuns: false }],
  } as unknown as ToolCallContext;
  if ((await requireApprovalPhase(ctx)).kind === "continue") return "runs";
  return ctx.result?.metadata?.deferredTo ? "asks" : "refused";
}

/** The part of a text after `lead`, up to its full stop. */
const after = (text: string, lead: string): string => {
  const at = text.indexOf(lead);
  expect(at, `"${lead}" in: ${text}`).toBeGreaterThanOrEqual(0);
  return text.slice(at + lead.length).split(/\.(?:\s|$)/)[0];
};
const NAMED_TOO: readonly AskKind[] = ["vault-secret", "private-content", "first-contact", "control-file"];
/** The floors but the one whose words are the owner's chat's own, and the named others. */
const SAID_OF_AN_AGENT = EVERY_KIND.filter((kind) => isFloor(kind) || NAMED_TOO.includes(kind));
const SAID_OF_THE_OWNER = SAID_OF_AN_AGENT.filter((kind) => kind !== "planted-text" && kind !== "first-contact");
/** An agent is told the same in words that face it. */
const facing = (text: string): string => text.replace("your vault", "the user's vault").replace("you did not", "the user did not").replace("it reads", "you read").replace("it recognises", "you recognise").replace("it has not", "you have not");

describe("every kind has its words", () => {
  it("each kind of reason and of action, in plain ones", () => {
    const texts = [...EVERY_KIND.map((kind) => ASK_TEXTS[kind]), ...Object.values(ACTION_TEXTS).flatMap((t) => [t.label, t.doing, t.before, t.drafts]), ...EVERY_KIND.filter(isFloor).map((kind) => FLOOR_LINES[kind])];
    for (const text of texts) {
      expect(text?.trim(), String(text)).toBeTruthy();
      expect(text).not.toMatch(/\b(?:profile|policy|gate|kernel|consent|tier|autonomy|sink|floor|waiv\w*)\b|[_`{}]/i);
    }
  });

  it("a card with no reason of its own says who asks, and before what; a floor keeps its fixed sentence", () => {
    for (const kind of EVERY_KIND) {
      const text = whyAsked({ kind }, "Rita");
      expect(text).toBe(isFloor(kind) ? FLOOR_LINES[kind] : `Rita asks before ${ASK_TEXTS[kind]}.`);
    }
    expect(whyAsked({ kind: "profile", risk: "shell" }, "Your Safe setting")).toBe("Your Safe setting asks before running commands on this computer.");
  });
});

describe("in command", () => {
  it.each(SAID_OF_AN_AGENT)("an agent: %s", async (kind) => {
    await save({ inCommand: true });
    const does = await really(kind, RUN);
    const { note } = askingTexts().agent.command;
    const told = runPrompt();
    const said = { asks: after(note, "It still asks before: "), refused: after(note, "Refused, without asking: "), runs: after(note, "It also does these without asking: ") };
    for (const outcome of ["runs", "asks", "refused"] as const) expect(said[outcome].includes(ASK_TEXTS[kind]), `${kind} said as ${outcome}`).toBe(does === outcome);
    expect(after(told, "What still waits for the user's approval: ").includes(facing(ASK_TEXTS[kind]))).toBe(does === "asks");
    expect(after(told, "Refused, with nobody asked: ").includes(facing(ASK_TEXTS[kind]))).toBe(does === "refused");
  });

  it.each(SAID_OF_THE_OWNER)("the owner's own work: %s", async (kind) => {
    saveProfileName(AGENT_IN_COMMAND, true);
    const does = await really(kind, "cron-nightly-1");
    const { status, confirm } = askingTexts().profiles[AGENT_IN_COMMAND];
    for (const text of [status, confirm!]) {
      expect(after(text, "It still asks before: ").includes(ASK_TEXTS[kind])).toBe(does === "asks");
      expect(after(text, "Refused, without asking: ").includes(ASK_TEXTS[kind])).toBe(does === "refused");
    }
  });

  it("says that planted text does not make the owner's own mode ask, which it doesn't", async () => {
    saveProfileName(AGENT_IN_COMMAND, true);
    expect(await really("planted-text-in-chat", "cron-nightly-1")).toBe("runs");
    expect(askingTexts().profiles[AGENT_IN_COMMAND].confirm).toContain("Text that looks like planted orders does not make it ask.");
  });
});

describe("an agent set not to ask", () => {
  const EVERYTHING = { actions: ["external-comms", "network-write", "workspace-write", "shell", "publish"], delete: true, firstContact: true, privateToPublic: true };

  it.each(SAID_OF_AN_AGENT)("with every box ticked: %s", async (kind) => {
    const draft = inboxApprovalRequest({ toolName: "read", args: { n: ++calls }, callContext: "cron", reason: "r", jobLabel: "job", sessionId: RUN, opId: OP, asks: [{ kind }] })!.id;
    await save({ freed: EVERYTHING });
    closeFreedDrafts(rita);
    const settled = !!inboxStore().get(draft)?.resolvedAt;
    expect(after(askingTexts().agent.permissions.still, "it still asks before: ").includes(ASK_TEXTS[kind])).toBe(!settled);
    expect(after(runPrompt(), "What waits for the user's approval: ").includes(facing(ASK_TEXTS[kind]))).toBe(!settled);
  });

  it("a run is told each thing its tools do as its rules decide it", async () => {
    await save({ freed: { actions: ["shell"], delete: true } });
    const told = runPrompt().replace(/the user connected/g, "you connected").replace(/of your own/g, "of its own");
    for (const deed of DEEDS) {
      const runs = getRiskDecision(riskOfDeed(deed), RUN, { operationId: OP, callContext: "delegated" }) === "allow";
      expect(after(told, "so do them yourself: ").split("; ").includes(deed.doing), deed.doing).toBe(runs);
      expect(after(told, "What waits for the user's approval: ").split("; ").includes(deed.before), deed.before).toBe(!runs);
    }
  });

  it("trust in a site is said to leave every floor and every other kind of press asking", () => {
    const { trusted } = askingTexts().agent;
    for (const kind of EVERY_KIND.filter(isFloor)) expect(after(trusted, "it still asks before: ")).toContain(ASK_TEXTS[kind]);
    for (const kind of COMMIT_KINDS.filter((one) => one.risk !== "money")) expect(after(trusted, "Trust changes nothing else: ").includes(`pressing ${kind.called.join(" or ")}`), kind.risk).toBe(kind.risk !== "network-write");
  });
});

describe("a profile's choice", () => {
  it.each(PROFILE_NAMES)("%s says what it asks before, and what it never allows", (name) => {
    setSessionProfile("chat-p", name);
    try {
      const { summary, status } = askingTexts().profiles[name];
      const [asks, never = ""] = summary.split(". It never allows ");
      const [alsoAsks, alsoNever] = ["It also asks before: ", "It never allows these either: "].map((lead) => (status.includes(lead) ? after(status, lead) : ""));
      const decides = (risk: ToolRisk) => getRiskDecision(risk, "chat-p", { operationId: undefined, callContext: undefined });
      for (const deed of DEEDS.filter((one) => !one.agentOnly)) {
        expect(`${asks}; ${alsoAsks}`.includes(deed.before), `${deed.before} asks`).toBe(decides(riskOfDeed(deed)) === "ask");
        expect(`${never}; ${alsoNever}`.includes(deed.before), `${deed.before} never`).toBe(decides(riskOfDeed(deed)) === "deny");
      }
      expect(asks.includes(ASK_TEXTS["vault-secret"])).toBe(decides("secrets") === "ask");
      // Paying asks whatever the table says of it (payment-call-gate.ts, money-press-gate.ts).
      expect(asks).toContain(ASK_TEXTS.money);
      for (const kind of SAID_OF_THE_OWNER.filter(isFloor)) expect(after(status, "it always asks before: ")).toContain(ASK_TEXTS[kind]);
    } finally { clearSessionProfile("chat-p"); }
  });

  it("no profile settles a floor or a changed control file", async () => {
    for (const name of PROFILE_NAMES) {
      saveProfileName(name);
      for (const kind of SAID_OF_THE_OWNER.filter((k) => k !== "vault-secret")) expect(await really(kind, "cron-nightly-1"), `${name} ${kind}`).toBe("asks");
    }
  });
});

describe("the settings pages", () => {
  // A sentence of a page's own about what asks is a second copy of the rules.
  const CLAIM = /without asking|(?:still|always|never|it|agent) asks?\b|asks? (?:before|first|you)\b|waits? for your (?:yes|approval)/i;
  it.each(["personal-agent-permissions", "personal-agent-trusted", "personal-agent-settings", "settings-file-access", "ask-texts", "personal-agent-jobs", "rooms"])("%s.js makes no claim of its own", (file) => {
    const code = readFileSync(join(import.meta.dirname, `../../public/js/${file}.js`), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code.split("\n").filter((line) => CLAIM.test(line))).toEqual([]);
  });

  it("the profile lists hold names only; the server fills in the rest", () => {
    const html = readFileSync(join(import.meta.dirname, "../../public/app.html"), "utf8");
    const lists = [...html.matchAll(/<fieldset[^>]*data-autonomy-profiles[^>]*>([\s\S]*?)<\/fieldset>/g)].map((m) => m[1]);
    expect(lists).toHaveLength(2);
    const rows = [...lists.join("").matchAll(/value="([^"]+)"[^>]*><span><span class="profile-name">([^<]*)<\/span><span class="profile-says"><\/span>/g)];
    expect(rows).toHaveLength(9);
    for (const [, value, text] of rows) expect(text).toBe(value);
    expect(Object.keys(askingTexts().profiles)).toEqual([...PROFILE_NAMES, AGENT_IN_COMMAND]);
  });
});
