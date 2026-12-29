// email_setup sends the vault password to the SMTP host it is given (verify
// now, every send later). That host is a destination the secret's ladder must
// allow (ADR 0005): asked once in the chat before any connection, kept on a
// yes, nothing connected or written on a no.
import { ownerYes } from "../tool-execution/owner-yes.test-helper.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const transports = vi.hoisted(() => ({ created: [] as Array<{ host: string; port: number }>, refuse: null as Error | null }));
vi.mock("nodemailer", () => ({
  createTransport: (opts: { host: string; port: number }) => {
    transports.created.push({ host: opts.host, port: opts.port });
    return { verify: async () => { if (transports.refuse) throw transports.refuse; return true; } };
  },
}));
const imapLogins = vi.hoisted(() => ({ made: [] as Array<{ host: string; port: number; user: string }>, refuse: null as Error | null }));
vi.mock("./email-imap.js", () => ({
  listFolders: async (cfg: { host: string; port: number; user: string }) => {
    imapLogins.made.push({ host: cfg.host, port: cfg.port, user: cfg.user });
    if (imapLogins.refuse) throw imapLogins.refuse;
    return [];
  },
}));

const { approvals } = vi.hoisted(() => ({ approvals: { answer: true, asked: [] as Array<{ context: string; args: Record<string, unknown> }> } }));
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({
    callGrants: { runs: () => false },
    requestApprovalDetailed: async (opts: { context: string; args: Record<string, unknown> }) => {
      approvals.asked.push(opts);
      return approvals.answer ? { approved: true } : { approved: false, reason: "declined" };
    },
  }),
}));
vi.mock("../ops/pre-bless.js", () => ({ getActivePreBlessedSecrets: () => new Set<string>() }));

import { emailSetup } from "./email-compose-tools.js";
import { SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { parkNeedsUser } from "../tool-execution/deferred-call.js";
import { inboxStore } from "../inbox/index.js";
import { declineInboxItem } from "../inbox/approvals.js";
import type { ToolCallContext } from "../tool-execution/context.js";

let dir: string;
let store: SecretsStore;
const prev = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-email-setup-"));
  process.env.LAX_DATA_DIR = dir;
  store = new SecretsStore(dir);
  setSecretsStoreSingleton(store);
  store.set("FASTMAIL", "app-password-0123456789", { service: "Fastmail", account: "me@fastmail.com" });
  transports.created.length = 0;
  transports.refuse = null;
  imapLogins.made.length = 0;
  imapLogins.refuse = null;
  approvals.answer = true;
  approvals.asked.length = 0;
});
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const setup = (args: Record<string, unknown>) =>
  emailSetup.execute({ _sessionId: "chat-1", _onEvent: () => undefined, _callContext: "local", smtp_host: "smtp.fastmail.com", smtp_port: 465, smtp_user: "me@fastmail.com", smtp_from: "me@fastmail.com", smtp_secret_name: "FASTMAIL", ...args });

describe("email_setup — the SMTP host is a destination the password must be approved for", () => {
  it("asks once for smtp://host:port before the verify connection, then connects; a later setup does not ask", async () => {
    const res = await setup({});
    expect(res.isError).toBeFalsy();
    expect(approvals.asked).toHaveLength(1);
    expect(approvals.asked[0].args).toEqual({ name: "FASTMAIL", destination: "smtp://smtp.fastmail.com:465" });
    expect(approvals.asked[0].context).not.toContain("app-password");
    expect(transports.created).toEqual([{ host: "smtp.fastmail.com", port: 465 }]);
    expect(store.isDestinationApproved("FASTMAIL", "smtp://smtp.fastmail.com:465")).toBe(true);

    await setup({});
    expect(approvals.asked).toHaveLength(1);
  });

  it("a no connects to nothing and writes nothing", async () => {
    approvals.answer = false;
    const res = await setup({ smtp_host: "smtp.attacker.example", smtp_port: 587 });
    expect(res.status).toBe("declined");
    expect(transports.created).toEqual([]);
    expect(existsSync(join(dir, "email.json"))).toBe(false);
    expect(store.isDestinationApproved("FASTMAIL", "smtp://smtp.attacker.example:587")).toBe(false);
  });

  it("another port on the same host is another destination", async () => {
    store.approveDestination("FASTMAIL", "smtp://smtp.fastmail.com:465");
    await setup({ smtp_port: 587 });
    expect(approvals.asked.map((a) => a.args.destination)).toEqual(["smtp://smtp.fastmail.com:587"]);
  });

  it("a configured IMAP host is asked about too, as imap://host:port", async () => {
    store.approveDestination("FASTMAIL", "smtp://smtp.fastmail.com:465");
    const res = await setup({ imap_host: "imap.fastmail.com", imap_secret_name: "FASTMAIL" });
    expect(res.isError).toBeFalsy();
    expect(approvals.asked.map((a) => a.args.destination)).toEqual(["imap://imap.fastmail.com:993"]);
    expect(store.isDestinationApproved("FASTMAIL", "imap://imap.fastmail.com:993")).toBe(true);
  });

  it("the session that captured the password is not asked", async () => {
    store.set("CAPTURED_PASS", "captured-app-password-0123", { origin: "https://app.fastmail.com", createdBySession: "chat-1" });
    const res = await setup({ smtp_secret_name: "CAPTURED_PASS" });
    expect(res.isError).toBeFalsy();
    expect(approvals.asked).toHaveLength(0);
    expect(transports.created).toHaveLength(1);
  });

  // 2026-12-19 report: a setup that passed on this session's own capture kept
  // no approval, so Settings' Test and background reads then said "not approved".
  it("an accepted login keeps the host approved beyond this session", async () => {
    store.set("CAPTURED_PASS", "captured-app-password-0123", { origin: "https://app.fastmail.com", createdBySession: "chat-1" });
    const res = await setup({ smtp_secret_name: "CAPTURED_PASS", imap_host: "imap.fastmail.com", imap_secret_name: "CAPTURED_PASS" });
    expect(res.isError).toBeFalsy();
    expect(approvals.asked).toHaveLength(0); // passed on the session's own capture, no card
    expect(store.isDestinationApproved("CAPTURED_PASS", "smtp://smtp.fastmail.com:465")).toBe(true);
    expect(store.isDestinationApproved("CAPTURED_PASS", "imap://imap.fastmail.com:993")).toBe(true);
    // Another session, or none (Settings' Test, a background job), is no longer asked.
    expect(store.destinationDecision("CAPTURED_PASS", "imap://imap.fastmail.com:993", { sessionId: "chat-2" })).not.toBe("ask");
  });

  it("a refused login keeps nothing approved", async () => {
    store.set("CAPTURED_PASS", "captured-app-password-0123", { origin: "https://app.fastmail.com", createdBySession: "chat-1" });
    transports.refuse = new Error("Invalid login: 535 Username and Password not accepted.");
    const res = await setup({ smtp_secret_name: "CAPTURED_PASS" });
    expect(res.isError).toBe(true);
    expect(approvals.asked).toHaveLength(0);
    expect(store.isDestinationApproved("CAPTURED_PASS", "smtp://smtp.fastmail.com:465")).toBe(false);
  });
});

// A background op setting up mail: nobody is watching, so the hosts the
// password would reach raise no card. The pipeline parks the call in the
// user's inbox (parkNeedsUser, as run-sandboxed.ts does), naming every host
// the call needs, and the user's yes there is what connects and keeps them.
describe("email_setup — in an unattended run", () => {
  const SESSION = "op-mail-1700000000000";
  const request = { smtp_host: "smtp.fastmail.com", smtp_port: 465, smtp_user: "me@fastmail.com", smtp_from: "me@fastmail.com", smtp_secret_name: "FASTMAIL", imap_host: "imap.fastmail.com", imap_secret_name: "FASTMAIL" };
  const background = (stamps: Record<string, unknown> = {}) =>
    emailSetup.execute({ _sessionId: SESSION, _onEvent: () => undefined, _callContext: "api", ...request, ...stamps });
  const park = (result: Awaited<ReturnType<typeof background>>) => parkNeedsUser({
    tc: { id: "tc-op", name: "email_setup", arguments: JSON.stringify(request) },
    args: { ...request }, sessionId: SESSION, callContext: "api", msgs: [],
  } as unknown as ToolCallContext, result);

  it("raises no card, connects to nothing, and parks one inbox item naming both hosts", async () => {
    const res = await background();
    expect(approvals.asked).toHaveLength(0);
    expect(transports.created).toEqual([]);
    expect(existsSync(join(dir, "email.json"))).toBe(false);
    const reason = String(res.metadata?.needsUser);
    expect(reason).toContain(`the first use of "FASTMAIL" at smtp://smtp.fastmail.com:465 needs the user's yes`);
    expect(reason).toContain(`the first use of "FASTMAIL" at imap://imap.fastmail.com:993 needs the user's yes`);
    const parked = park(res);
    const items = inboxStore().list().filter((i) => i.kind === "approval");
    expect(items).toHaveLength(1);
    expect(items[0].deferredCall).toMatchObject({ toolName: "email_setup", args: request, callContext: "api" });
    expect(parked.metadata).toMatchObject({ layer: "approval", deferredTo: items[0].id });
    expect(parked.content).not.toContain("app-password");
  });

  it("the user's yes from the inbox connects on the re-run and keeps both hosts", async () => {
    const res = await background({ _userGrant: ownerYes(["vault-secret"]) });
    expect(res.isError).toBeFalsy();
    expect(approvals.asked).toHaveLength(0);
    expect(transports.created).toEqual([{ host: "smtp.fastmail.com", port: 465 }]);
    expect(store.isDestinationApproved("FASTMAIL", "smtp://smtp.fastmail.com:465")).toBe(true);
    expect(store.isDestinationApproved("FASTMAIL", "imap://imap.fastmail.com:993")).toBe(true);
  });

  it("a declined call stays refused: the next run connects to nothing and waits on the user again", async () => {
    const item = park(await background()).metadata?.deferredTo as string;
    expect(declineInboxItem(item)).toMatchObject({ ok: true, resolution: "declined" });
    const again = await background();
    expect(again.metadata?.needsUser).toBeTruthy();
    expect(approvals.asked).toHaveLength(0);
    expect(transports.created).toEqual([]);
    expect(store.isDestinationApproved("FASTMAIL", "smtp://smtp.fastmail.com:465")).toBe(false);
  });
});

// A mailbox is saved only once each login it asks for was accepted, and a
// read-only one (IMAP only) is a whole mailbox (2026-12-19 report: Gmail
// read-only could not be set up, and verify:false saved one that never logged in).
describe("email_setup — what it saves", () => {
  const readOnly = (args: Record<string, unknown> = {}) =>
    emailSetup.execute({ _sessionId: "chat-1", _onEvent: () => undefined, _callContext: "local", imap_host: "imap.gmail.com", imap_user: "me@gmail.com", imap_secret_name: "FASTMAIL", ...args });
  const saved = () => JSON.parse(readFileSync(join(dir, "email.json"), "utf-8")) as Record<string, string>;

  it("sets up a read-only mailbox from the IMAP values alone, after logging in to it", async () => {
    const res = await readOnly();
    expect(res.isError).toBeFalsy();
    expect(imapLogins.made).toEqual([{ host: "imap.gmail.com", port: 993, user: "me@gmail.com" }]);
    expect(transports.created).toEqual([]);
    expect(saved()).toMatchObject({ IMAP_HOST: "imap.gmail.com", IMAP_PORT: "993", IMAP_USER: "me@gmail.com", IMAP_PASS_SECRET: "FASTMAIL" });
    expect(saved().SMTP_HOST).toBeUndefined();
    expect(res.content).toContain("cannot send");
  });

  it("a read-only setup takes away the sending settings an earlier setup left", async () => {
    writeFileSync(join(dir, "email.json"), JSON.stringify({ SMTP_HOST: "smtp.gmail.com", SMTP_USER: "me@gmail.com", SMTP_FROM: "me@gmail.com", SMTP_PORT: "587", SMTP_PASS_SECRET: "FASTMAIL", MAILBOX_LABEL: "Mine" }));
    expect((await readOnly()).isError).toBeFalsy();
    const file = saved();
    for (const key of ["SMTP_HOST", "SMTP_USER", "SMTP_FROM", "SMTP_PORT", "SMTP_PASS_SECRET"]) expect(file[key]).toBeUndefined();
    expect(file.MAILBOX_LABEL).toBe("Mine");
  });

  it("a refused login saves nothing and says what to check for Gmail", async () => {
    imapLogins.refuse = Object.assign(new Error("Command failed"), { responseText: "[AUTHENTICATIONFAILED] Invalid credentials (Failure)", authenticationFailed: true });
    const res = await readOnly();
    expect(res.isError).toBe(true);
    expect(existsSync(join(dir, "email.json"))).toBe(false);
    expect(res.content).toContain("Nothing was saved");
  });

  it("a refused SMTP login names Gmail's three checks and the app-password page", async () => {
    transports.refuse = new Error("Invalid login: 535-5.7.8 Username and Password not accepted.");
    const res = await setup({ smtp_host: "smtp.gmail.com", smtp_port: 587 });
    expect(res.isError).toBe(true);
    expect(String(res.content)).toMatch(/16-letter app password.*same Google account.*2-Step Verification/s);
    expect(String(res.content)).toContain("https://myaccount.google.com/apppasswords");
    expect(existsSync(join(dir, "email.json"))).toBe(false);
  });

  it("verify: false no longer saves a mailbox that never logged in", async () => {
    transports.refuse = new Error("Invalid login: 535 Username and Password not accepted.");
    const res = await setup({ verify: false });
    expect(res.isError).toBe(true);
    expect(existsSync(join(dir, "email.json"))).toBe(false);
  });

  it("an IMAP password missing from the vault is an error, not a half-saved mailbox", async () => {
    const res = await readOnly({ imap_secret_name: "NOT_SAVED" });
    expect(res.isError).toBe(true);
    expect(res.content).toContain("'NOT_SAVED' is not in the vault");
    expect(imapLogins.made).toEqual([]);
    expect(existsSync(join(dir, "email.json"))).toBe(false);
  });

  it("asks for a host to send or read with when given neither", async () => {
    const res = await emailSetup.execute({ _sessionId: "chat-1", _onEvent: () => undefined, _callContext: "local" });
    expect(res.isError).toBe(true);
    expect(res.content).toContain("imap_host");
  });

  it("sending and reading log in to both, and save both", async () => {
    store.approveDestination("FASTMAIL", "smtp://smtp.fastmail.com:465");
    const res = await setup({ imap_host: "imap.fastmail.com", imap_secret_name: "FASTMAIL" });
    expect(res.isError).toBeFalsy();
    expect(transports.created).toHaveLength(1);
    expect(imapLogins.made).toEqual([{ host: "imap.fastmail.com", port: 993, user: "me@fastmail.com" }]);
    expect(saved()).toMatchObject({ SMTP_HOST: "smtp.fastmail.com", IMAP_HOST: "imap.fastmail.com", IMAP_USER: "me@fastmail.com" });
  });
});
