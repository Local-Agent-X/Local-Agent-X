// A read tool's IMAP password goes through the vault's one gate
// (secret-destination-gate.ts) with the call's own stamps, as email_setup's
// does. It used to be judged with no session and no way to ask, so under
// Agent in Command (whose yes is not kept) email_setup passed and every read
// after it was refused, pointing back at email_setup (Fastmail, 2026-12-18).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { approvals, command } = vi.hoisted(() => ({
  approvals: { answer: true, asked: [] as Array<{ args: Record<string, unknown> }> },
  command: { answer: "ask" as "run" | "ask" },
}));
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (opts: { args: Record<string, unknown> }) => {
      approvals.asked.push(opts);
      return approvals.answer ? { approved: true } : { approved: false, reason: "declined" };
    },
  }),
}));
vi.mock("../ops/pre-bless.js", () => ({ getActivePreBlessedSecrets: () => new Set<string>() }));
vi.mock("../autonomy/agent-in-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../autonomy/agent-in-command.js")>()),
  commandAnswer: () => command.answer,
}));

import { SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { imapConfigured } from "./email-config.js";
import { imapForCall } from "./email-mailbox-choice.js";

const DESTINATION = "imap://imap.fastmail.com:993";
const ENV = ["LAX_DATA_DIR", "IMAP_HOST", "IMAP_USER", "IMAP_PASS", "IMAP_PASS_SECRET"];
const saved: Record<string, string | undefined> = {};
let dir: string;
let store: SecretsStore;

/** A chat call with a person watching: an event sink, a local turn. */
const attended = { _sessionId: "chat-1", _onEvent: () => undefined, _toolCallId: "tc-1", _callContext: "local" };

beforeEach(() => {
  for (const key of ENV) { saved[key] = process.env[key]; delete process.env[key]; }
  dir = mkdtempSync(join(tmpdir(), "lax-imap-gate-call-"));
  process.env.LAX_DATA_DIR = dir;
  writeFileSync(join(dir, "email.json"), JSON.stringify({
    IMAP_HOST: "imap.fastmail.com", IMAP_PORT: "993", IMAP_USER: "me@fastmail.test", IMAP_PASS_SECRET: "FASTMAIL_APP_PASSWORD",
  }));
  store = new SecretsStore(dir);
  setSecretsStoreSingleton(store);
  store.set("FASTMAIL_APP_PASSWORD", "app-password-0123", { service: "Fastmail" });
  approvals.answer = true;
  approvals.asked.length = 0;
  command.answer = "ask";
});

afterEach(() => {
  for (const key of ENV) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  rmSync(dir, { recursive: true, force: true });
});

describe("imapForCall asks the vault's gate with the call's own stamps", () => {
  it("under Agent in Command the read runs with no card, and nothing is kept", async () => {
    command.answer = "run";
    const cfg = await imapForCall("email_read", attended);
    expect(cfg).toMatchObject({ host: "imap.fastmail.com", port: 993, pass: "app-password-0123" });
    expect(approvals.asked).toHaveLength(0);
    expect(store.isDestinationApproved("FASTMAIL_APP_PASSWORD", DESTINATION)).toBe(false);
  });

  it("in an attended chat it raises the card, and the yes is kept for later reads", async () => {
    const cfg = await imapForCall("email_read", attended);
    expect(cfg).toMatchObject({ host: "imap.fastmail.com" });
    expect(approvals.asked).toHaveLength(1);
    expect(approvals.asked[0].args).toMatchObject({ name: "FASTMAIL_APP_PASSWORD" });
    expect(store.isDestinationApproved("FASTMAIL_APP_PASSWORD", DESTINATION)).toBe(true);
    await imapForCall("email_read", attended);
    expect(approvals.asked).toHaveLength(1);
  });

  it("a no is the gate's declined result, not a config", async () => {
    approvals.answer = false;
    const cfg = await imapForCall("email_read", attended);
    expect(cfg).toMatchObject({ status: "declined" });
    expect(String((cfg as { content: string }).content)).toContain("FASTMAIL_APP_PASSWORD");
  });

  it("with no one watching it is a needs-you refusal naming where to approve it, never a card", async () => {
    const cfg = await imapForCall("email_read", { _sessionId: "job-1" });
    expect(cfg).toMatchObject({ isError: true });
    expect(String((cfg as { metadata?: { recovery?: string } }).metadata?.recovery)).toContain("Settings → Secrets");
    expect(approvals.asked).toHaveLength(0);
  });

  it("a mailbox waiting on that yes still offers its read tools, so a call can ask", () => {
    expect(imapConfigured()).toBe(true);
  });
});
