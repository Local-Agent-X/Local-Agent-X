// Agent in Command, the owner's rules (2026-12-06, vault secrets 2026-12-14):
// every card about the owner's own work is answered yes without showing it,
// attended or not, a vault secret's use included; one about a credential or
// personal data going out is refused; money still asks; and none of it depends
// on the profile chosen before the mode. Work someone else started keeps the
// profile that was chosen before.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addAsk, reasonsOf, strongestConsent } from "../tool-execution/standing-asks.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_IN_COMMAND, saveProfileName } from "./profile-store.js";
import { commandAnswer, consentOfRisk, inCommand, strongerConsent, type Consent } from "./agent-in-command.js";
import { getActiveProfile, getRiskDecision } from "../approval-decision.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { requireApprovalPhase } from "../tool-execution/require-approval.js";
import { secretEnvGate } from "../tool-execution/secret-env-approval.js";
import { runSandboxedPhase } from "../tool-execution/run-sandboxed.js";
import { egressAggregateGate } from "../tool-execution/egress-gates.js";
import { commandGrantOf, userWantsThisCall } from "../tool-execution/internal-args.js";
import { blocked, needsUser } from "../tools/result-helpers.js";
import { inboxStore } from "../inbox/index.js";
import { requestSecretDestinationApprovals } from "../secret-destination-gate.js";
import { dispatchOne } from "../tool-execution/dispatch-one.test-helper.js";
import type { SecretsStore } from "../secrets.js";
import type { CallContext, ToolCallContext } from "../tool-execution/context.js";
import type { ToolDefinition } from "../types.js";

/** Only the session is known. */
const NO_WORK = { operationId: undefined, callContext: undefined };

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-agent-in-command-"));
  process.env.LAX_DATA_DIR = dir;
  // Safe denies destructive and money and asks for secrets: the mode must not inherit it.
  saveProfileName("Safe");
  saveProfileName(AGENT_IN_COMMAND, true);
});
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

function op(id: string, startedBy?: Op["startedBy"]): string {
  writeOp({
    id, type: "scheduled_mission", task: "nightly", contextPack: {} as Op["contextPack"], lane: "background",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private",
    status: "running", createdAt: new Date().toISOString(), attemptCount: 0, ...(startedBy ? { startedBy } : {}),
  } as Op);
  return id;
}

function ctx(name: string, args: Record<string, unknown>, callContext: CallContext, operationId: string, over: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    tc: { id: `tc-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) },
    args, sessionId: `cron-nightly-${operationId}`, callContext, operationId, approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
    ...over,
  } as unknown as ToolCallContext;
}

const parked = () => inboxStore().list().filter((i) => i.kind === "approval");

describe("what the mode answers", () => {
  it("answers an action and a vault secret's use yes, refuses a secret going out, and leaves money and a red review's override to ask", () => {
    const work = { operationId: op("op_owner"), callContext: "cron" as const };
    const answers = (["action", "vault-secret", "secret", "override", "money"] as Consent[]).map((c) => commandAnswer(c, work));
    expect(answers).toEqual(["run", "run", "refuse", null, null]);
  });

  it("is off for work someone else started and when the mode is off", () => {
    const theirs = { operationId: op("op_theirs", { who: "other", by: "Agent X on Office PC" }), callContext: "delegated" as const };
    expect(inCommand(theirs)).toBe(false);
    expect(commandAnswer("action", theirs)).toBeNull();
    saveProfileName("Power");
    expect(commandAnswer("action", { operationId: op("op_owner_power"), callContext: "cron" })).toBeNull();
  });

  it("never takes a background call with no op for the owner's: nothing says whose it is", () => {
    expect(inCommand({ sessionId: "cron-x-1", callContext: "cron" })).toBe(false);
  });

  it("weighs one card asking for several things by the one it answers least freely", () => {
    expect(strongerConsent(undefined, "action")).toBe("action");
    expect(strongerConsent("money", "action")).toBe("money");
    expect(strongerConsent("money", "secret")).toBe("secret");
    expect(strongerConsent("vault-secret", "money")).toBe("money");
    expect(strongerConsent("action", "vault-secret")).toBe("vault-secret");
    expect(consentOfRisk("secrets")).toBe("vault-secret");
    expect(consentOfRisk("money")).toBe("money");
    expect(consentOfRisk("destructive")).toBe("action");
  });
});

describe("its rules, whatever profile came before", () => {
  it("lets the owner's work delete, publish, write and use vault secrets, and asks for money; another's keeps Safe", () => {
    const owner = { operationId: op("op_owner_rules"), callContext: "cron" as const };
    expect(getActiveProfile("cron-a", owner).name).toBe("Agent in Command");
    expect(["destructive", "publish", "workspace-write", "money", "secrets"].map((r) => getRiskDecision(r as never, "cron-a", owner)))
      .toEqual(["allow", "allow", "allow", "ask", "allow"]);
    const theirs = { operationId: op("op_theirs_rules", { who: "other", by: "a bridge contact" }), callContext: "delegated" as const };
    expect(getActiveProfile("op_theirs_rules", theirs).name).toBe("Safe");
  });
});

describe("the approval phase", () => {
  it("runs a call a policy reason would have parked for the owner's job, with no inbox item", async () => {
    const c = ctx("write", { path: "notes.md", content: "x" }, "cron", op("op_job_write"));
    addAsk(c, "claim-clash", "another agent is changing this file");
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    expect(parked()).toEqual([]);
  });

  it("refuses a call whose card is about a secret, without asking or parking", async () => {
    const c = ctx("http_request", { url: "https://example.com", body: "sk-..." }, "cron", op("op_job_secret"));
    addAsk(c, "secret-out", "This request contains something that looks like an access key.");
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(String(c.result?.content)).toContain("BLOCKED in Agent in Command");
    expect(parked()).toEqual([]);
  });

  it("still parks a card about money for the owner's yes", async () => {
    const c = ctx("setting", { field: "dailyBudgetUsd", value: 50 }, "cron", op("op_job_money"));
    addAsk(c, "money", "Raise the daily spending cap?");
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(parked()).toHaveLength(1);
  });
});

describe("a vault secret handed to a command", () => {
  // Primal could not deploy a Supabase function: the mode refused the vault's
  // token to the CLI (2026-12-14). The owner: "it should just use it".
  it("runs with no card and no inbox item, though Safe came before", async () => {
    const c = ctx("bash", { command: "npx supabase functions deploy fn", secret_env: { SUPABASE_ACCESS_TOKEN: "SUPABASE_ACCESS_TOKEN" } }, "cron", op("op_job_env"));
    const gate = await secretEnvGate(c);
    expect(gate.kind).toBe("continue");
    expect(parked()).toEqual([]);
  });

  it("asks under Safe once the mode is off: no one can answer on a job, so it is refused there", async () => {
    saveProfileName("Safe");
    expect(getRiskDecision("secrets", undefined, NO_WORK)).toBe("ask");
    const c = ctx("bash", { command: "gh release list", secret_env: { GH_TOKEN: "GITHUB_TOKEN" } }, "cron", op("op_job_env_safe"));
    const gate = await secretEnvGate(c);
    expect(gate.kind).toBe("blocked");
    if (gate.kind === "blocked") expect(String(gate.result.content)).toContain("needs the user's yes");
  });
});

describe("what the outbound scan only guesses is a key", () => {
  // The phone asked for a model by its Hugging Face name and the mode refused
  // it twice as a "secret": the scan took the name for a random token (2026-12-09).
  const pull = "ollama pull hf.co/bartowski/OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF:Q4_K_M";

  it("runs: the guess is an action, not a secret", async () => {
    const c = ctx("process_start", { command: pull }, "cron", op("op_job_pull"));
    expect((egressAggregateGate(c)).kind).toBe("continue");
    expect(reasonsOf(c.asks)).toMatch(/could be a password or access key/);
    expect(strongestConsent(c.asks ?? [])).toBe("action");
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    expect(parked()).toEqual([]);
    // The threat engine hears the mode's yes, never as the owner's own click.
    expect(c.approvedInCommand).toBe(true);
    expect(c.approvedByUser).toBeUndefined();
  });

  it("still refuses when a finding that does not say what it is rides with the guess", async () => {
    const c = ctx("process_start", { command: pull }, "cron", op("op_job_pull_file"));
    const file = { layer: "egress-guard" as const, label: "egress guard", reason: "It attaches ~/.ssh/id_rsa.", recovery: "", userHint: "", confirmable: true };
    expect((egressAggregateGate(c, [file])).kind).toBe("continue");
    expect(strongestConsent(c.asks ?? [])).toBe("secret");
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(String(c.result?.content)).toContain("BLOCKED in Agent in Command");
  });
});

describe("a gate inside the tool", () => {
  const stub = (execute: ToolDefinition["execute"]) => ({ name: "browser", execute }) as unknown as ToolDefinition;
  const refusal = () => blocked("BLOCKED: needs a person.", { layer: "browser-sensitive-page", recovery: "This run cannot ask the user." });

  it("reads the mode's yes off the call (an action), never as the user's own", async () => {
    let seen: { command?: string; user?: boolean } = {};
    const c = ctx("browser", { action: "click" }, "cron", op("op_job_browser"), {
      tool: stub(async (a) => { seen = { command: commandGrantOf(a), user: userWantsThisCall(a) }; return { content: "clicked" }; }),
    });
    await runSandboxedPhase(c);
    expect(seen.command).toMatch(/^agent-in-command:/);
    expect(seen.user).toBe(false);
  });

  it("parks a needs-you the mode could not answer, a vault secret's included", async () => {
    // The mode answers a vault secret's destination gate before a tool refuses
    // (secret-destination-gate.ts), so only a tool outside that gate gets here:
    // the owner's yes from the inbox is then the way to run it.
    const secret = ctx("browser", { action: "fill" }, "cron", op("op_job_fill"), {
      tool: stub(async () => needsUser(refusal(), "The first use of GITHUB_TOKEN at github.com needs the user's yes.", { kind: "vault-secret" })),
    });
    await runSandboxedPhase(secret);
    expect(parked()).toHaveLength(1);

    const captcha = ctx("browser", { action: "click" }, "cron", op("op_job_captcha"), {
      tool: stub(async () => needsUser(refusal(), "A CAPTCHA is on screen; only a person can complete it.", { kind: "human-check" })),
    });
    await runSandboxedPhase(captcha);
    expect(parked()).toHaveLength(2);
  });
});

describe("a vault secret sent to a site", () => {
  it("runs on the owner's unattended job with no card, and the pair is not kept as the owner's yes", async () => {
    const approved: string[] = [];
    const store = { approveDestination: (name: string, dest: string) => { approved.push(`${name}@${dest}`); } } as unknown as SecretsStore;
    const call = { _callContext: "cron", _operationId: op("op_job_http") };
    const pair = { name: "GITHUB_TOKEN", destination: "https://api.github.com", purpose: "Send GITHUB_TOKEN to https://api.github.com" };
    const out = await requestSecretDestinationApprovals([pair], { store, sessionId: "cron-nightly-op_job_http", toolName: "http_request", call });
    expect(out.allowed).toBe(true);
    expect(approved).toEqual([]);
    saveProfileName("Power");
    const off = await requestSecretDestinationApprovals([pair], { store, sessionId: "cron-nightly-op_job_http", toolName: "http_request", call });
    expect(off.allowed).toBe(false);
  });

  // The call above is stamped by hand, which is how this went unseen: a tool
  // whose row did not ask for its op never got one, and the owner's own
  // background job had its saved key parked (2026-12-31). So: through the
  // dispatcher, for each kind of tool that reaches the gate.
  const USES: Array<[string, Record<string, unknown>]> = [
    ["http_request", { method: "GET", url: "https://api.github.com/user" }],
    ["browser_fill_from_secret", { name: "GITHUB_TOKEN", selector: "#pw" }],
    ["connector_create", { name: "GitHub" }],
    ["email_search", { query: "invoice" }],
  ];
  it.each(USES)("runs from the owner's background job when %s is dispatched, and not from one someone else started", async (name, args) => {
    const store = { approveDestination: () => undefined } as unknown as SecretsStore;
    const pair = { name: "GITHUB_TOKEN", destination: "https://api.github.com", purpose: "Send GITHUB_TOKEN" };
    const answers: boolean[] = [];
    const tool = {
      name, description: name, parameters: { type: "object", properties: {} },
      execute: async (call: Record<string, unknown>) => {
        const out = await requestSecretDestinationApprovals([pair], { store, sessionId: "agent-bg", toolName: name, call });
        answers.push(out.allowed);
        return out.allowed ? { content: "sent" } : out.result;
      },
    } as unknown as ToolDefinition;
    const run = (id: string, operationId: string) => dispatchOne({ id, name, args }, {
      toolMap: new Map([[name, tool]]), security: undefined as never, sessionId: "agent-bg", operationId, callContext: "delegated", onEvent: () => {},
    });
    await run(`own-${name}`, op(`op_own_${name}`));
    expect(answers).toEqual([true]);
    await run(`peer-${name}`, op(`op_peer_${name}`, { who: "other", by: "Agent X on Office PC" }));
    expect(answers.slice(1)).not.toContain(true);
  });
});
