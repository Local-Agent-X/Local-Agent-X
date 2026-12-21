// A refused mail login says what to check for the provider it came from; any
// other failure (network, TLS, a wrong host) is left as the server said it.
import { describe, expect, it } from "vitest";
import { describeMailLoginError, isLoginRefused, mailLoginHelp } from "./email-login-help.js";

const gmailSmtp = new Error("Invalid login: 535-5.7.8 Username and Password not accepted. For more information, go to https://support.google.com/mail/?p=BadCredentials");
const gmailImap = Object.assign(new Error("Command failed"), { responseText: "[AUTHENTICATIONFAILED] Invalid credentials (Failure)", authenticationFailed: true });

describe("mail login help", () => {
  it("recognizes Gmail's SMTP and IMAP refusals", () => {
    expect(isLoginRefused(gmailSmtp)).toBe(true);
    expect(isLoginRefused(gmailImap)).toBe(true);
  });

  it("leaves a network failure alone", () => {
    const offline = new Error("getaddrinfo ENOTFOUND imap.gmail.com");
    expect(isLoginRefused(offline)).toBe(false);
    expect(mailLoginHelp("imap.gmail.com", offline)).toBe("");
    expect(describeMailLoginError("imap.gmail.com", offline)).toBe(offline.message);
  });

  it("gives Gmail's three checks and the app-password page for either Gmail host", () => {
    for (const host of ["smtp.gmail.com", "imap.gmail.com", "smtp.googlemail.com"]) {
      const help = mailLoginHelp(host, gmailSmtp);
      expect(help).toContain("16-letter app password");
      expect(help).toContain("same Google account");
      expect(help).toContain("2-Step Verification");
      expect(help).toContain("https://myaccount.google.com/apppasswords");
    }
  });

  it("gives other providers the app-password note, naming the host", () => {
    const help = mailLoginHelp("outlook.office365.com", new Error("AUTHENTICATE failed: authentication failed"));
    expect(help).toContain("outlook.office365.com refused");
    expect(help).not.toContain("Google");
  });

  it("keeps the server's own words when imapflow hides them behind 'Command failed'", () => {
    const text = describeMailLoginError("imap.gmail.com", gmailImap);
    expect(text.startsWith("Command failed: [AUTHENTICATIONFAILED] Invalid credentials (Failure)")).toBe(true);
    expect(text).toContain("Gmail refused the login");
  });
});
