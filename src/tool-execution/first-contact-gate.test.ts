// A personal agent's first message to someone it has not written to before is
// put to the user, even when the agent is free to send. A recipient becomes
// known when a send to them goes out; the user can free first contact by its
// own switch. Driven through the real ask-user gates and the real audit phase.
import { mkdtempSync, rmSync } from "node:fs";
import { reasonsOf } from "./standing-asks.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createContext, type ToolCallContext } from "./context.js";
import type { SecurityLayer } from "../security/index.js";
import { auditPhase } from "./audit-tool-call.js";
import { askUserGates } from "./ask-user-gates.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource, type AgentBindingStore, type BoundAgentFreedoms } from "../session/agent-binding.js";
import { forgetContacts, knownContacts } from "../session/agent-contacts.js";

let dir = "";
let bindings: AgentBindingStore;
let freedoms: BoundAgentFreedoms;
let n = 0;
const prevDataDir = process.env.LAX_DATA_DIR;
const sessions: string[] = [];
const FREE_TO_SEND: BoundAgentFreedoms = { risks: ["external-comms"], firstContact: false, privateToPublic: false };

function session(agentId?: string): string {
  const id = `chat-first-contact-${process.pid}-${n++}`;
  if (agentId) bindings.set(id, agentId);
  setSessionWorkRoot(id, dir);
  sessions.push(id);
  return id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-first-contact-"));
  process.env.LAX_DATA_DIR = dir;
  bindings = createAgentBindingStore(join(dir, "bindings.json"));
  _setAgentBindingsForTest(bindings);
  freedoms = FREE_TO_SEND;
  setBoundAgentSource({ toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], freedoms: () => freedoms, label: () => undefined, identity: () => undefined });
});

afterEach(() => {
  for (const id of sessions.splice(0)) clearSessionWorkRoot(id);
  _setAgentBindingsForTest(null);
  setBoundAgentSource(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

function call(sid: string, name: string, args: Record<string, unknown>): ToolCallContext {
  const c = createContext({
    tc: { id: `tc-${n++}`, name, arguments: JSON.stringify(args) },
    toolMap: new Map(),
    security: {} as SecurityLayer,
    sessionId: sid,
    callContext: "local",
    priorMessages: [{ role: "user", content: "deal with my inbox" }],
    onEvent: () => {},
  });
  c.args = args;
  return c;
}

async function asks(sid: string, to: string): Promise<string | undefined> {
  const c = call(sid, "email_send", { to, subject: "Re: order", body: "Confirmed." });
  await askUserGates(c);
  return reasonsOf(c.asks);
}

/** The send went out (or did not): the audit phase sees its result. */
async function sent(sid: string, to: string, result: { content: string; isError?: boolean } = { content: "Sent." }, allowed = true): Promise<void> {
  const c = call(sid, "email_send", { to, subject: "Re: order", body: "Confirmed." });
  c.allowed = allowed;
  c.result = result;
  await auditPhase(c);
}

describe("an agent that is free to send", () => {
  it("still asks before its first message to someone, and names them", async () => {
    const sid = session("tpl-steve");
    const reason = await asks(sid, "Supplier@Example.com");
    expect(reason).toMatch(/first message to supplier@example\.com/);
    expect(reason).toMatch(/A yes lets it write to them again/);
  });

  it("does not ask again once a send to them went out, however the address is written", async () => {
    const sid = session("tpl-steve");
    await sent(sid, "supplier@example.com");
    expect([...knownContacts("tpl-steve")]).toEqual(["supplier@example.com"]);
    expect(await asks(sid, "Supplier@Example.com")).toBeUndefined();
    expect(await asks(session("tpl-steve"), "supplier@example.com")).toBeUndefined(); // the agent's, not one chat's
  });

  it("asks about the strangers among several recipients, and only them", async () => {
    const sid = session("tpl-steve");
    await sent(sid, "supplier@example.com");
    const reason = await asks(sid, "supplier@example.com, New Person <new@elsewhere.example>");
    expect(reason).toMatch(/first message to new@elsewhere\.example/);
    expect(reason).not.toContain("supplier@example.com");
  });

  it("asks about a recipient it cannot read, rather than passing it as familiar", async () => {
    const sid = session("tpl-steve");
    await sent(sid, "supplier@example.com");
    expect(await asks(sid, "supplier@example.com, someone@")).toMatch(/first message to someone whose address the check could not read/);
  });

  it("a send that failed or was not allowed makes nobody known", async () => {
    const sid = session("tpl-steve");
    await sent(sid, "a@example.com", { content: "SMTP refused the message", isError: true });
    await sent(sid, "b@example.com", { content: "Declined." }, false);
    expect(knownContacts("tpl-steve").size).toBe(0);
    expect(await asks(sid, "a@example.com")).toMatch(/first message/);
  });
});

describe("whose contacts they are", () => {
  it("one agent's contacts are not another's", async () => {
    await sent(session("tpl-steve"), "supplier@example.com");
    expect(await asks(session("tpl-dotty"), "supplier@example.com")).toMatch(/first message/);
  });

  it("a deleted agent's contacts are forgotten", async () => {
    await sent(session("tpl-steve"), "supplier@example.com");
    forgetContacts("tpl-steve");
    expect(knownContacts("tpl-steve").size).toBe(0);
  });
});

describe("the switch", () => {
  it("first contact set free: no question", async () => {
    freedoms = { ...FREE_TO_SEND, firstContact: true };
    expect(await asks(session("tpl-steve"), "stranger@example.com")).toBeUndefined();
  });

  it("free to send, publish, change and delete, but not first contact: still asked", async () => {
    freedoms = { risks: ["external-comms", "network-write", "workspace-write", "publish", "destructive"], firstContact: false, privateToPublic: true };
    expect(await asks(session("tpl-steve"), "stranger@example.com")).toMatch(/first message/);
  });
});

describe("every other session", () => {
  it("is never asked about first contact, and nothing is recorded for it", async () => {
    const sid = session();
    expect(await asks(sid, "stranger@example.com")).toBeUndefined();
    await sent(sid, "stranger@example.com");
    expect(knownContacts("tpl-steve").size).toBe(0);
  });
});
