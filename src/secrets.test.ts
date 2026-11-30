// ADR 0005: a vault secret is bound to the destinations it may reach. The
// record carries them as approvedDestinations (read back from the field's old
// name), every key comes from normalizeDestination, and destinationDecision is
// the one ladder every emitter runs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const preBlessed = vi.hoisted(() => new Set<string>());
vi.mock("./ops/pre-bless.js", () => ({ getActivePreBlessedSecrets: () => preBlessed }));

import { SecretsStore, isAppHeldSecretName, normalizeDestination } from "./secrets.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-secrets-destinations-")); preBlessed.clear(); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("normalizeDestination — the one producer of destination keys", () => {
  it("a URL becomes its origin, default port dropped, path and query gone", () => {
    expect(normalizeDestination("https://API.GitHub.com:443/repos?x=1")).toBe("https://api.github.com");
    expect(normalizeDestination("http://h:8080/a")).toBe("http://h:8080");
  });

  it("a mail endpoint keeps its scheme, lowercased host and explicit port", () => {
    expect(normalizeDestination("smtp://SMTP.Fastmail.com:465")).toBe("smtp://smtp.fastmail.com:465");
    expect(normalizeDestination("imap://imap.fastmail.com:993")).toBe("imap://imap.fastmail.com:993");
    expect(normalizeDestination("smtp://smtp.fastmail.com:465")).not.toBe(normalizeDestination("smtp://smtp.fastmail.com:587"));
  });

  it("anything else is no destination", () => {
    expect(normalizeDestination("not a url")).toBeUndefined();
    expect(normalizeDestination("")).toBeUndefined();
    expect(normalizeDestination("mailto:someone@example.com")).toBeUndefined();
  });
});

// A secrets.enc from a newer build carries fields this one does not know. It
// used to load as whatever this build understood and the next save wrote the
// rest away; now it loads as nothing and refuses to save.
describe("a secrets file from a newer version", () => {
  it("loads no secrets, refuses to save, and leaves the file as it was", () => {
    // The master key exists first (as on any install); the newer file is what
    // an update then wrote.
    new SecretsStore(dir).set("OLD", "v");
    const path = join(dir, "secrets.enc");
    const newer = JSON.stringify({ version: 3, secrets: [{ name: "FUTURE", encrypted: "00", addedAt: 1, updatedAt: 1, shape: "unknown-to-this-build" }] });
    writeFileSync(path, newer);
    const store = new SecretsStore(dir);
    expect(store.list()).toEqual([]);
    expect(() => store.set("NEW", "v")).toThrow(/newer than this build/);
    expect(readFileSync(path, "utf-8")).toBe(newer);
  });
});

describe("destinationDecision — the ladder", () => {
  it("the secret's own recorded origin is allowed first", () => {
    const store = new SecretsStore(dir);
    store.set("LOGIN", "pw", { url: "https://www.twilio.com/login", createdBySession: "s1" });
    expect(store.destinationDecision("LOGIN", "https://www.twilio.com/console", { sessionId: "other" })).toBe("origin");
  });

  it("the session that captured it is allowed on the secret's own site, nowhere else; another session is asked", () => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v", { origin: "https://app.example.com", createdBySession: "s1" });
    expect(store.destinationDecision("KEY", "https://api.example.com", { sessionId: "s1" })).toBe("session");
    expect(store.destinationDecision("KEY", "https://api.other.example", { sessionId: "s1" })).toBe("ask");
    expect(store.destinationDecision("KEY", "https://api.example.com", { sessionId: "s2" })).toBe("ask");
    expect(store.destinationDecision("KEY", "https://api.example.com")).toBe("ask");
  });

  it("a secret saved with no origin has no site to hold it to, so its own session may use it anywhere", () => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v", { createdBySession: "s1" });
    expect(store.destinationDecision("KEY", "https://api.other.example", { sessionId: "s1" })).toBe("session");
    expect(store.destinationDecision("KEY", "https://api.other.example", { sessionId: "s2" })).toBe("ask");
  });

  it("an operation's pre-bless comes before a user approval, and a user approval before the ask", () => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v");
    expect(store.destinationDecision("KEY", "https://api.example.com")).toBe("ask");
    store.approveDestination("KEY", "https://api.example.com/v1/x");
    expect(store.destinationDecision("KEY", "https://api.example.com")).toBe("approved");
    preBlessed.add("KEY");
    expect(store.destinationDecision("KEY", "https://api.example.com")).toBe("pre_bless");
    expect(store.destinationDecision("KEY", "https://elsewhere.example")).toBe("pre_bless");
  });

  it("a pre-bless is held to the secret's site when it has one", () => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v", { origin: "https://app.example.com" });
    preBlessed.add("KEY");
    expect(store.destinationDecision("KEY", "https://api.example.com")).toBe("pre_bless");
    expect(store.destinationDecision("KEY", "https://elsewhere.example")).toBe("ask");
  });

  it("an unknown secret or an unparseable destination is asked, never allowed", () => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v", { createdBySession: "s1" });
    expect(store.destinationDecision("NOPE", "https://api.example.com", { sessionId: "s1" })).toBe("ask");
    expect(store.destinationDecision("KEY", "garbage", { sessionId: "s1" })).toBe("ask");
  });

  it("mail hosts are keyed by scheme, host and port", () => {
    const store = new SecretsStore(dir);
    store.set("SMTP_PASS", "v");
    store.approveDestination("SMTP_PASS", "smtp://smtp.fastmail.com:465");
    expect(store.destinationDecision("SMTP_PASS", "smtp://smtp.fastmail.com:465")).toBe("approved");
    expect(store.destinationDecision("SMTP_PASS", "smtp://smtp.fastmail.com:587")).toBe("ask");
    expect(store.destinationDecision("SMTP_PASS", "imap://smtp.fastmail.com:465")).toBe("ask");
  });
});

// A key saved for a site may go to that site or anything under it (Peter,
// 2026-10-21): the provider's API host sits under the site the key was saved
// for. A neighbour, the parent, another scheme or port is not under it, and
// the credential fill keeps the exact origin.
describe("the origin rung: the saved site or anything under it", () => {
  const saved = (origin: string) => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v", { origin });
    return store;
  };

  it("a host under the saved origin is allowed for an API send", () => {
    expect(saved("https://supabase.com").destinationDecision("KEY", "https://api.supabase.com/v1/projects")).toBe("origin");
    expect(saved("https://supabase.com").destinationDecision("KEY", "https://a.b.supabase.com")).toBe("origin");
  });

  it("a neighbour under the same parent is not under it", () => {
    const store = saved("https://kybhkldvgdezjrwnmmyr.supabase.co");
    expect(store.destinationDecision("KEY", "https://another-project.supabase.co")).toBe("ask");
    expect(store.destinationDecision("KEY", "https://kybhkldvgdezjrwnmmyr.supabase.co/rest/v1")).toBe("origin");
  });

  it("the parent of the saved host is not under it", () => {
    expect(saved("https://api.example.com").destinationDecision("KEY", "https://example.com")).toBe("ask");
  });

  it("another scheme or port is not under it", () => {
    expect(saved("https://supabase.com").destinationDecision("KEY", "http://api.supabase.com")).toBe("ask");
    expect(saved("https://supabase.com").destinationDecision("KEY", "https://api.supabase.com:8443")).toBe("ask");
  });

  it("a look-alike that only ends with the same letters is not under it", () => {
    expect(saved("https://supabase.com").destinationDecision("KEY", "https://evilsupabase.com")).toBe("ask");
  });

  it("nothing is under a public suffix: only the saved host itself", () => {
    const store = saved("https://github.io");
    expect(store.destinationDecision("KEY", "https://someone.github.io")).toBe("ask");
    expect(store.destinationDecision("KEY", "https://github.io")).toBe("origin");
  });

  it("exactOrigin (the credential fill) takes only the saved origin itself", () => {
    const store = saved("https://supabase.com");
    expect(store.destinationDecision("KEY", "https://supabase.com", { exactOrigin: true })).toBe("origin");
    expect(store.destinationDecision("KEY", "https://api.supabase.com", { exactOrigin: true })).toBe("ask");
  });
});

describe("the record on disk", () => {
  it("is written as approvedDestinations and read back from the old approvedFills name", () => {
    const seed = new SecretsStore(dir);
    seed.set("KEY", "v");
    seed.approveDestination("KEY", "https://api.example.com");
    const file = join(dir, "secrets.enc");
    const written = readFileSync(file, "utf-8");
    expect(written).toContain("approvedDestinations");
    expect(written).not.toContain("approvedFills");

    writeFileSync(file, written.replace("approvedDestinations", "approvedFills"));
    const migrated = new SecretsStore(dir);
    expect(migrated.isDestinationApproved("KEY", "https://api.example.com")).toBe(true);
    expect(migrated.getMeta("KEY")?.approvedDestinations).toEqual([expect.objectContaining({ origin: "https://api.example.com" })]);
    migrated.approveDestination("KEY", "https://b.example");
    expect(readFileSync(file, "utf-8")).not.toContain("approvedFills");
  });

  it("a replaced value keeps its destinations on the same origin and loses them on a new one", () => {
    const store = new SecretsStore(dir);
    store.set("LOGIN", "pw1", { url: "https://www.twilio.com/login" });
    store.approveDestination("LOGIN", "https://login.twilio.com");
    store.set("LOGIN", "pw2", { notes: "rotated" });
    expect(store.isDestinationApproved("LOGIN", "https://login.twilio.com")).toBe(true);
    store.set("LOGIN", "pw3", { url: "https://www.example.com/login" });
    expect(store.isDestinationApproved("LOGIN", "https://login.twilio.com")).toBe(false);
    expect(store.getMeta("LOGIN")?.origin).toBe("https://www.example.com");
  });

  it("two accounts on one platform are two records that resolve independently", () => {
    const store = new SecretsStore(dir);
    store.set("GITHUB_TOKEN", "ghp-work", { service: "GitHub", account: "work@example.com" });
    store.set("GITHUB_TOKEN_PERSONAL", "ghp-home", { service: "GitHub", account: "me@example.com" });
    expect(store.list().filter((s) => s.service === "GitHub").map((s) => s.account).sort()).toEqual(["me@example.com", "work@example.com"]);
    expect(store.resolve("{{GITHUB_TOKEN}}/{{GITHUB_TOKEN_PERSONAL}}")).toBe("ghp-work/ghp-home");
    store.approveDestination("GITHUB_TOKEN", "https://api.github.com");
    expect(store.destinationDecision("GITHUB_TOKEN", "https://api.github.com")).toBe("approved");
    expect(store.destinationDecision("GITHUB_TOKEN_PERSONAL", "https://api.github.com")).toBe("ask");
  });
});

describe("the one-time carry-over flag", () => {
  it("a version-1 file sets destinationSeedPending; marking it done writes version 2 and clears it", () => {
    const store = new SecretsStore(dir);
    store.set("KEY", "v");
    const file = join(dir, "secrets.enc");
    const v1 = JSON.parse(readFileSync(file, "utf-8"));
    expect(v1.version).toBe(2);
    v1.version = 1;
    writeFileSync(file, JSON.stringify(v1));
    const reloaded = new SecretsStore(dir);
    expect(reloaded.destinationSeedPending).toBe(true);
    reloaded.markDestinationSeedDone();
    expect(reloaded.destinationSeedPending).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf-8")).version).toBe(2);
    expect(new SecretsStore(dir).destinationSeedPending).toBe(false);
  });
});

describe("site conditioning spans schemes", () => {
  it("a password captured on the web app this session may reach the same site's mail hosts without a card", () => {
    const store = new SecretsStore(dir);
    store.set("MAIL_PASS", "v", { origin: "https://app.fastmail.com", createdBySession: "s1" });
    expect(store.destinationDecision("MAIL_PASS", "smtp://smtp.fastmail.com:465", { sessionId: "s1" })).toBe("session");
    expect(store.destinationDecision("MAIL_PASS", "imap://imap.fastmail.com:993", { sessionId: "s1" })).toBe("session");
    expect(store.destinationDecision("MAIL_PASS", "smtp://smtp.other.example:465", { sessionId: "s1" })).toBe("ask");
  });
});

// Renaming a key keeps everything about it but the name: the user does not
// paste it again, and the sites it was approved for still accept it.
describe("rename", () => {
  it("moves the value, its site and its approvals to the new name, and survives a reload", () => {
    const store = new SecretsStore(dir);
    store.set("TRELLO_KEY_V2", "k-123", { service: "Trello" });
    store.approveDestination("TRELLO_KEY_V2", "https://api.trello.com/1/boards");
    store.rename("TRELLO_KEY_V2", "TRELLO_KEY");
    const reloaded = new SecretsStore(dir);
    expect(reloaded.has("TRELLO_KEY_V2")).toBe(false);
    expect(reloaded.get("TRELLO_KEY")).toBe("k-123");
    expect(reloaded.getMeta("TRELLO_KEY")?.service).toBe("Trello");
    expect(reloaded.isDestinationApproved("TRELLO_KEY", "https://api.trello.com")).toBe(true);
  });

  it("never overwrites a secret that already has the new name, and needs one to rename", () => {
    const store = new SecretsStore(dir);
    store.set("A", "one");
    store.set("B", "two");
    expect(() => store.rename("A", "B")).toThrow(/already exists/);
    expect(() => store.rename("MISSING", "C")).toThrow(/No secret/);
    expect(store.get("A")).toBe("one");
    expect(store.get("B")).toBe("two");
  });
});

describe("appHeldVault", () => {
  it("lists the app-held names under a prefix, never a value, and none past a delete", () => {
    const store = new SecretsStore(dir);
    const own = store.appHeldVault();
    const ab = "MCP_OAUTH_00000000000000AB_00000001_";
    own.set(`${ab}ACCESS`, "tok-a");
    own.set(`${ab}REFRESH`, "tok-r");
    own.set("MCP_OAUTH_00000000000000CD_00000001_ACCESS", "tok-c");
    store.set("GITHUB_TOKEN", "ghp");
    expect(own.namesWithPrefix("MCP_OAUTH_00000000000000AB_").sort()).toEqual([`${ab}ACCESS`, `${ab}REFRESH`]);
    own.delete(`${ab}REFRESH`);
    expect(own.namesWithPrefix("MCP_OAUTH_00000000000000AB_")).toEqual([`${ab}ACCESS`]);
    expect(own.namesWithPrefix("")).not.toContain("GITHUB_TOKEN");
    expect(own.namesWithPrefix("NOPE_")).toEqual([]);
  });

  it("reads and writes only app-held names", () => {
    const store = new SecretsStore(dir);
    store.set("GITHUB_TOKEN", "ghp-user");
    const own = store.appHeldVault();
    expect(own.get("GITHUB_TOKEN")).toBeUndefined();
    expect(own.delete("GITHUB_TOKEN")).toBe(false);
    expect(() => own.set("GITHUB_TOKEN", "x")).toThrow(/not a name the app keeps/);
    expect(store.get("GITHUB_TOKEN")).toBe("ghp-user");
  });

  it("holds only the derived shape under a prefix: a user's own MCP_OAUTH_CLIENT_SECRET stays an ordinary secret", () => {
    const derived = ["RECORD", "ACCESS", "REFRESH", "CLIENT_SECRET"].map((part) => `MCP_OAUTH_0123456789ABCDEF_DEADBEEF_${part}`);
    for (const name of derived) expect(isAppHeldSecretName(name), name).toBe(true);
    // The same shape in another spelling normalizes to it.
    expect(isAppHeldSecretName("mcp_oauth_0123456789abcdef_deadbeef_access")).toBe(true);
    for (const name of [
      "MCP_OAUTH_CLIENT_SECRET", "MCP_OAUTH_TOKEN", "MCP_OAUTH_", "MCP_OAUTH_0123456789ABCDEF_DEADBEEF_OTHER",
      "MCP_OAUTH_0123456789ABCDEF_DEADBEE_ACCESS", "MCP_OAUTH_0123456789ABCDEG_DEADBEEF_ACCESS", "X_MCP_OAUTH_0123456789ABCDEF_DEADBEEF_ACCESS",
    ]) expect(isAppHeldSecretName(name), name).toBe(false);
    const store = new SecretsStore(dir);
    store.set("MCP_OAUTH_CLIENT_SECRET", "my-client-secret-0123");
    expect(store.get("MCP_OAUTH_CLIENT_SECRET")).toBe("my-client-secret-0123");
    expect(store.list().map((m) => m.name)).toContain("MCP_OAUTH_CLIENT_SECRET");
    expect(store.appHeldVault().get("MCP_OAUTH_CLIENT_SECRET")).toBeUndefined();
    expect(store.appHeldVault().namesWithPrefix("MCP_OAUTH_")).toEqual([]);
  });
});
