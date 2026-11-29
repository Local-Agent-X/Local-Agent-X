// The sites a personal agent may learn from without asking
// (personal-trusted-sites.ts): only when everything it read is on the list.
import { describe, expect, it } from "vitest";
import { parseTrustedSites, readOnlyTrustedSites } from "./personal-trusted-sites.js";

describe("the trusted-sites list", () => {
  it("keeps each entry as its site, once, and refuses what is not a site", () => {
    expect(parseTrustedSites(["https://cloud.thrivemetrics.com/x", "thrivemetrics.com", " ", "www.Clover.com"])).toEqual(["thrivemetrics.com", "clover.com"]);
    expect(parseTrustedSites(["email_read"])).toEqual({ error: '"email_read" is not a site' });
    expect(parseTrustedSites(["localhost"])).toHaveProperty("error");
    expect(parseTrustedSites("thrivemetrics.com")).toHaveProperty("error");
  });
});

describe("did the session read only trusted sites", () => {
  const trusted = ["thrivemetrics.com"];

  it("yes when every source is on a trusted site, subdomains included", () => {
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com"])).toBe(true);
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com", "thrivemetrics.com"])).toBe(true);
  });

  it("no when anything else was read: another site, an email, a read that named no site", () => {
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com", "evil.example"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, ["cloud.thrivemetrics.com", "email_read"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, ["browser"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, ["thrivemetrics.com.evil.example"])).toBe(false);
  });

  it("no when nothing is trusted or nothing was read", () => {
    expect(readOnlyTrustedSites([], ["cloud.thrivemetrics.com"])).toBe(false);
    expect(readOnlyTrustedSites(trusted, [])).toBe(false);
  });
});
