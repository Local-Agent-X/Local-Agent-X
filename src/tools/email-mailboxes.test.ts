/**
 * Several mailboxes (tools/email-config.ts) and which one a mail tool's call
 * uses (tools/email-mailbox-choice.ts).
 *
 * The invariant first: a user with the one mailbox email always had sees
 * exactly what they saw before. Then each further mailbox reads only its own
 * settings and its own vault entries, the user's own addresses are every
 * mailbox's, and a personal agent may use only the mailboxes switched on for it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import {
  DEFAULT_MAILBOX, emailPasswordSecretNames, findMailbox, getImapConfig, getOwnEmailAddresses, getSmtpConfig, listMailboxes,
  mailboxPasswordName, newMailboxId, removeMailbox, saveMailbox, writeMailboxSetup,
} from "./email-config.js";
import { chooseMailbox, imapForCall, smtpForCall } from "./email-mailbox-choice.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource, type BoundAgentSource } from "../session/agent-binding.js";

let dir: string;
let store: SecretsStore;
const saved: Record<string, string | undefined> = {};
const ENV = ["LAX_DATA_DIR", "SMTP_HOST", "SMTP_USER", "SMTP_FROM", "SMTP_PASS", "IMAP_HOST", "IMAP_USER", "IMAP_PASS"];

beforeEach(() => {
  for (const key of ENV) { saved[key] = process.env[key]; delete process.env[key]; }
  dir = mkdtempSync(join(tmpdir(), "lax-mailboxes-"));
  process.env.LAX_DATA_DIR = dir;
  store = new SecretsStore(dir);
  setSecretsStoreSingleton(store);
  // The one mailbox email always had, exactly as email_setup leaves it.
  writeFileSync(join(dir, "email.json"), JSON.stringify({
    SMTP_HOST: "smtp.home.test", SMTP_PORT: "465", SMTP_USER: "me@home.test", SMTP_FROM: "Me <me@home.test>",
    IMAP_HOST: "imap.home.test", IMAP_USER: "me@home.test",
  }));
  store.set("SMTP_PASS", "home-pass");
  store.set("IMAP_PASS", "home-pass");
  store.approveDestination("IMAP_PASS", "imap://imap.home.test:993");
});

afterEach(() => {
  for (const key of ENV) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  setBoundAgentSource(null);
  _setAgentBindingsForTest(null);
  rmSync(dir, { recursive: true, force: true });
});

function addTravel(): void {
  saveMailbox("travel", "Travel", {
    SMTP_HOST: "smtp.trips.test", SMTP_USER: "trips@trips.test", SMTP_FROM: "trips@trips.test", IMAP_HOST: "imap.trips.test", IMAP_USER: "trips@trips.test",
  });
  store.set(mailboxPasswordName("travel", "SMTP"), "travel-pass");
  store.set(mailboxPasswordName("travel", "IMAP"), "travel-pass");
  store.approveDestination(mailboxPasswordName("travel", "IMAP"), "imap://imap.trips.test:993");
}

describe("one mailbox: nothing changes", () => {
  it("lists the one mailbox and reads it as before", () => {
    expect(listMailboxes()).toEqual([{ id: DEFAULT_MAILBOX, label: "me@home.test", addresses: ["me@home.test"] }]);
    expect(getSmtpConfig()).toEqual({ host: "smtp.home.test", port: 465, user: "me@home.test", pass: "home-pass", from: "Me <me@home.test>" });
    expect(getOwnEmailAddresses()).toEqual(["me@home.test"]);
    expect(emailPasswordSecretNames()).toEqual(["SMTP_PASS", "IMAP_PASS"]);
  });
});

describe("a further mailbox", () => {
  it("reads only its own settings and its own vault entries", () => {
    addTravel();
    expect(getSmtpConfig("travel")).toEqual({ host: "smtp.trips.test", port: 587, user: "trips@trips.test", pass: "travel-pass", from: "trips@trips.test" });
    expect(getImapConfig("travel")).toMatchObject({ host: "imap.trips.test", user: "trips@trips.test", pass: "travel-pass" });
    // The first mailbox is untouched.
    expect(getSmtpConfig()).toMatchObject({ host: "smtp.home.test", pass: "home-pass" });
  });

  it("never falls back to the environment or the first mailbox's password", () => {
    saveMailbox("bare", "Bare", { SMTP_HOST: "smtp.bare.test", SMTP_USER: "b@bare.test", SMTP_FROM: "b@bare.test" });
    process.env.SMTP_PASS = "from-env";
    expect(getSmtpConfig("bare")).toMatch(/missing settings.*SMTP_PASS/);
  });

  it("is found by id, name or address, and its addresses are the user's own", () => {
    addTravel();
    expect(findMailbox("TRAVEL")?.id).toBe("travel");
    expect(findMailbox("trips@trips.test")?.id).toBe("travel");
    expect(findMailbox("nowhere")).toBeUndefined();
    expect(getOwnEmailAddresses().sort()).toEqual(["me@home.test", "trips@trips.test"]);
  });

  it("protects its passwords from a rename, and gives them back when removed", () => {
    addTravel();
    expect(emailPasswordSecretNames()).toEqual(expect.arrayContaining(["EMAIL_TRAVEL_SMTP_PASS", "EMAIL_TRAVEL_IMAP_PASS"]));
    expect(removeMailbox("travel")).toEqual(["EMAIL_TRAVEL_SMTP_PASS", "EMAIL_TRAVEL_IMAP_PASS"]);
    expect(listMailboxes().map((mailbox) => mailbox.id)).toEqual([DEFAULT_MAILBOX]);
    expect(removeMailbox(DEFAULT_MAILBOX)).toHaveProperty("error");
  });

  it("can read its password from an entry email_setup pointed it at", () => {
    store.set("FASTMAIL", "pointed-pass");
    writeMailboxSetup("work", "Work", { SMTP_HOST: "smtp.work.test", SMTP_USER: "w@work.test", SMTP_FROM: "w@work.test", SMTP_PASS_SECRET: "FASTMAIL" });
    expect(getSmtpConfig("work")).toMatchObject({ pass: "pointed-pass" });
  });

  it("refuses a setting email does not hold, and gets an unused id", () => {
    expect(saveMailbox("x", "X", { SMTP_PASS_SECRET: "ANTHROPIC_API_KEY" })).toHaveProperty("error");
    addTravel();
    expect(newMailboxId("Travel")).toBe("travel-2");
    expect(newMailboxId("  ")).toBe("mailbox");
  });
});

describe("which mailbox a call uses", () => {
  function bindSteve(mailboxes: (toolName: string) => string[]): void {
    const bindings = createAgentBindingStore(join(dir, "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-steve", "tpl-steve");
    const source: BoundAgentSource = {
      toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => "", label: () => undefined,
      freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }),
      mailboxes: (_agent, toolName) => mailboxes(toolName),
    };
    setBoundAgentSource(source);
  }

  it("the main chat uses the one it names, or the first", () => {
    addTravel();
    expect(chooseMailbox("main-chat", "email_send", undefined)).toEqual({ id: DEFAULT_MAILBOX });
    expect(chooseMailbox("main-chat", "email_send", "Travel")).toEqual({ id: "travel" });
    expect(chooseMailbox("main-chat", "email_send", "Nope")).toEqual({ error: expect.stringContaining('"Nope"') });
  });

  it("an agent uses only a mailbox switched on for it, for that tool", () => {
    addTravel();
    // Steve sends only from Travel, and reads both.
    bindSteve((toolName) => toolName === "email_send" ? ["travel"] : [DEFAULT_MAILBOX, "travel"]);
    expect(chooseMailbox("chat-steve", "email_send", undefined)).toEqual({ id: "travel" });
    expect(chooseMailbox("chat-steve", "email_send", "me@home.test")).toEqual({ error: expect.stringContaining("may not use email_send") });
    expect(chooseMailbox("chat-steve", "email_read", "me@home.test")).toEqual({ id: DEFAULT_MAILBOX });
  });

  it("an agent with no mailbox for the tool is told so", () => {
    bindSteve(() => []);
    expect(chooseMailbox("chat-steve", "email_read", undefined)).toEqual({ error: expect.stringContaining("No mailbox is switched on") });
  });

  it("a password entry pointed at one of the app's own names (an MCP sign-in) is refused for every session", async () => {
    const held = "MCP_OAUTH_0123456789ABCDEF_89ABCDEF_ACCESS";
    writeFileSync(join(dir, "email.json"), JSON.stringify({
      SMTP_HOST: "smtp.home.test", SMTP_PORT: "465", SMTP_USER: "me@home.test", SMTP_FROM: "Me <me@home.test>", SMTP_PASS_SECRET: held,
      IMAP_HOST: "imap.home.test", IMAP_USER: "me@home.test",
    }));
    expect(smtpForCall("email_send", {})).toMatch(/password entry cannot be used: .*keeps for its own sign-ins/);
    // The reading side, whose entry is the user's own, is untouched.
    expect(await imapForCall("email_read", {})).toMatchObject({ host: "imap.home.test", pass: "home-pass" });
  });
});
