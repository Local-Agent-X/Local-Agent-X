// Setting up email takes either half: sending (SMTP) or reading (IMAP). A
// read-only mailbox is what an assistant that reads and files mail, and must
// never send, is given (Greg, 2026-11-29). One half must be complete.
import { describe, expect, it } from "vitest";
import { emailIntegration } from "../../integrations/builtins/email.js";
import { parseCredentialRequirements } from "../../credentials/requirements.js";
import { resolveInstallValues } from "./integration-install.js";

const IMAP = { IMAP_PASS: "app-pw", IMAP_HOST: "imap.gmail.com", IMAP_PORT: "993", IMAP_USER: "me@gmail.com" };
const SMTP = { SMTP_PASS: "app-pw", SMTP_HOST: "smtp.gmail.com", SMTP_PORT: "587", SMTP_USER: "me@gmail.com", SMTP_FROM: "me@gmail.com" };
const install = (values: Record<string, string>, saved: (name: string) => boolean = () => false) =>
  resolveInstallValues(emailIntegration.credentials, { id: "email", secretValues: values }, saved);

describe("email setup, either half", () => {
  it("accepts a read-only mailbox: the IMAP values and no SMTP", () => {
    const result = install(IMAP);
    expect("error" in result).toBe(false);
  });

  it("accepts a send-only mailbox, as before", () => {
    expect("error" in install(SMTP)).toBe(false);
  });

  it("accepts a read-only mailbox whose IMAP password is already in the vault", () => {
    const { IMAP_PASS: _saved, ...rest } = IMAP;
    expect("error" in install(rest, (name) => name === "IMAP_PASS")).toBe(false);
  });

  it("refuses a setup with neither password, naming both halves", () => {
    const result = install({ SMTP_HOST: "smtp.gmail.com" });
    expect(result).toEqual({ error: "Credential SMTP_PASS is required (or IMAP_PASS, for the other half)" });
  });

  it("refuses a half-filled sending half when there is no reading half", () => {
    const result = install({ SMTP_PASS: "app-pw" });
    expect("error" in result && result.error).toMatch(/SMTP_HOST is required/);
  });
});

describe("requiredUnless stays out of plugin bundles", () => {
  it("is refused in a plugin's declared secrets, like `required`", () => {
    expect(() => parseCredentialRequirements([{ name: "API_KEY", requiredUnless: "OTHER" }])).toThrow(/unknown field/);
  });
});
