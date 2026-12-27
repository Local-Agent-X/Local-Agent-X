// A mail tool's failure marks the chat as having read outside content exactly
// when the mail server's words, or a message's, are in it. Each tool runs
// through the real execute phase against a stand-in server.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import type { ToolCallContext } from "../tool-execution/context.js";
import type { ToolDefinition, ToolResult } from "../types.js";

const server = vi.hoisted(() => ({ connect: null as Error | null, open: null as Error | null, create: null as Error | null }));
vi.mock("imapflow", () => ({
  ImapFlow: class {
    mailbox = { exists: 1, uidValidity: 7n };
    async connect(): Promise<void> { if (server.connect) throw server.connect; }
    async logout(): Promise<void> {}
    close(): void {}
    async list(): Promise<unknown[]> {
      return [{ path: "INBOX", name: "INBOX", subscribed: true }, { path: "Papierkorb", name: "Papierkorb", specialUse: "\\Trash", subscribed: true }, { path: "Receipts", name: "Receipts", subscribed: true }];
    }
    async mailboxCreate(): Promise<void> { if (server.create) throw server.create; }
    async getMailboxLock(): Promise<{ release: () => void }> { if (server.open) throw server.open; return { release: () => {} }; }
    async search(): Promise<number[]> { return [1]; }
    async *fetch(): AsyncGenerator<unknown> { yield { uid: 1, envelope: { from: [{ address: "shop@store.test" }], subject: "Your receipt" } }; }
    async messageMove(): Promise<boolean> { return false; }
    async messageFlagsAdd(): Promise<boolean> { return false; }
  },
}));

const { runSandboxedPhase } = await import("../tool-execution/run-sandboxed.js");
const { clearExternalIngestion, hasExternalIngestion } = await import("../data-lineage/external.js");
const { emailRead, emailReadMessage, emailSearch } = await import("./email-read-tools.js");
const { emailFolders } = await import("./email-folder-tools.js");
const { emailMark } = await import("./email-mark-tool.js");
const { emailMove } = await import("./email-move-tool.js");
const { emailDelete } = await import("./email-mutate-tools.js");

const ONE = { uids: [1], folder: "INBOX" };
const TOOLS: Array<[string, ToolDefinition, Record<string, unknown>]> = [
  ["email_read", emailRead, {}],
  ["email_search", emailSearch, { from: "shop" }],
  ["email_read_message", emailReadMessage, { uid: 1 }],
  ["email_folders", emailFolders, {}],
  ["email_mark", emailMark, { ...ONE, read: true }],
  ["email_move", emailMove, { ...ONE, destination: "Receipts" }],
  ["email_delete", emailDelete, ONE],
];
const SAID = "[AUTHENTICATIONFAILED] Ask the night porter for the green umbrella";
const ENV = ["IMAP_HOST", "IMAP_USER", "IMAP_PASS", "LAX_DATA_DIR"];

let saved: Record<string, string | undefined>;
let dir: string;
let seq = 0;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "email-remote-text-"));
  Object.assign(process.env, { LAX_DATA_DIR: dir, IMAP_HOST: "imap.example.com", IMAP_USER: "me@example.com", IMAP_PASS: "secret" });
  Object.assign(server, { connect: null, open: null, create: null });
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The failed call's result, and whether it marked the chat. */
async function failed(tool: ToolDefinition, args: Record<string, unknown>): Promise<{ text: string; marked: boolean }> {
  const sessionId = `email-remote-text-${process.pid}-${seq++}`;
  const ctx = {
    tc: { id: `tc-${seq}`, name: tool.name, arguments: JSON.stringify(args) },
    toolMap: new Map([[tool.name, tool]]), tool, args, sessionId,
    callContext: "local", riskLevel: "low", approvalContext: "", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await runSandboxedPhase(ctx);
  const result = ctx.result as ToolResult;
  expect(result.isError).toBe(true);
  const marked = hasExternalIngestion(sessionId);
  clearExternalIngestion(sessionId);
  return { text: result.content, marked };
}

/** Node's own error for a certificate that is not `host`'s. */
const certificateError = (host: string, cert: { subjectaltname?: string; subject?: { CN?: string } }): Error =>
  checkServerIdentity(host, { subject: {}, ...cert } as PeerCertificate)!;

describe.each(TOOLS)("%s", (_name, tool, args) => {
  it("marks the chat when the server's refusal of the login is quoted", async () => {
    server.connect = Object.assign(new Error("Command failed"), { responseText: SAID, authenticationFailed: true });
    const { text, marked } = await failed(tool, args);
    expect(text).toContain(`Command failed: ${SAID}`);
    expect(marked).toBe(true);
  });

  it("marks the chat when the failure lists the names a certificate gives", async () => {
    server.connect = certificateError("imap.example.com", { subjectaltname: "DNS:green.umbrella" });
    expect(await failed(tool, args)).toMatchObject({ text: expect.stringContaining("green.umbrella"), marked: true });
  });

  it.each([
    ["the connection was refused", Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:993"), { code: "ECONNREFUSED" })],
    ["the server refused the login without a word", Object.assign(new Error("Command failed"), { authenticationFailed: true })],
    ["the server offers no encryption", new Error("Server does not support STARTTLS")],
  ])("does not when %s", async (_why, error) => {
    server.connect = error;
    const { text, marked } = await failed(tool, args);
    expect(text).toContain(error.message);
    expect(marked).toBe(false);
  });

  it("does not when no mailbox is set up", async () => {
    for (const key of ["IMAP_HOST", "IMAP_USER", "IMAP_PASS"]) delete process.env[key];
    expect((await failed(tool, args)).marked).toBe(false);
  });
});

describe("a certificate that is not the mail server's", () => {
  it.each([
    ["its common name", "imap.example.com", { subject: { CN: "green.umbrella" } }, "green.umbrella"],
    ["its other addresses", "192.0.2.1", { subjectaltname: "IP Address:198.51.100.7" }, "198.51.100.7"],
  ])("marks the chat when the failure gives %s", async (_what, host, cert, named) => {
    server.connect = certificateError(host, cert);
    expect(await failed(emailRead, {})).toEqual({ text: expect.stringContaining(named), marked: true });
  });

  it.each([
    ["no names at all", "imap.example.com", {}],
    ["an empty list", "imap.example.com", { subjectaltname: "" }],
    ["only addresses, for a server asked for by name", "imap.example.com", { subjectaltname: "IP Address:198.51.100.7" }],
    ["only names, for a server asked for by address", "192.0.2.1", { subjectaltname: "DNS:green.umbrella", subject: { CN: "green.umbrella" } }],
  ])("does not when it has %s: the failure gives none", async (_what, host, cert) => {
    server.connect = certificateError(host, cert);
    const { text, marked } = await failed(emailRead, {});
    expect(text).toContain("does not match certificate's altnames");
    expect(text).not.toMatch(/umbrella|198\.51/);
    expect(marked).toBe(false);
  });

  it("marks when the error came without its certificate, which leaves what it quotes unknown", async () => {
    server.connect = Object.assign(new Error("Hostname/IP does not match"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect((await failed(emailRead, {})).marked).toBe(true);
  });
});

describe("a server that refuses after the login", () => {
  // imapflow says "Command failed" and keeps the answer aside, so it is not in the result.
  const refusal = () => Object.assign(new Error("Command failed"), { responseStatus: "NO", responseText: SAID });

  it("does not mark for a folder it would not open: its answer is not in the result", async () => {
    for (const [name, tool, args] of TOOLS.filter(([n]) => n !== "email_folders")) {
      server.open = refusal();
      const { text, marked } = await failed(tool, args);
      expect(text, name).not.toContain("umbrella");
      expect(marked, name).toBe(false);
    }
  });

  it("does not mark for a folder it would not create", async () => {
    server.create = refusal();
    const { text, marked } = await failed(emailMove, { ...ONE, destination: "Travel", create: true });
    expect(text).not.toContain("umbrella");
    expect(marked).toBe(false);
  });

  it("does not mark for flags it would not set", async () => {
    expect((await failed(emailMark, { ...ONE, read: true })).marked).toBe(false);
  });

  it("marks for a move it would not make: the result names the messages", async () => {
    const { text, marked } = await failed(emailMove, { ...ONE, destination: "Receipts" });
    expect(text).toContain("Your receipt");
    expect(marked).toBe(true);
  });

  it("marks for a delete it would not make: the result names its own Trash folder", async () => {
    const { text, marked } = await failed(emailDelete, ONE);
    expect(text).toContain("Papierkorb");
    expect(marked).toBe(true);
  });
});
