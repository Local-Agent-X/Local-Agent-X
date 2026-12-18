// A built-in sign-in's client ID is public (the service shows it in every
// sign-in address), so the vault does not register it as a known secret. A
// value in that slot that is not a client ID stays guarded: a username typed
// into the Microsoft 365 box was registered and made the egress guard refuse
// every request carrying the user's own email address (2026-12-18).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { PUBLIC_CLIENT_ID_SHAPES, isPublicClientId } from "./public-client-ids.js";
import { SecretsStore } from "../secrets.js";
import { knownSecretValues } from "../security/secrets/index.js";
import { scanForSecrets } from "../security/secrets/secret-scanner.js";

// Built-in client-ID slots reviewed as having no shape reliable enough to
// tell a client ID from a typed password: their values stay known secrets.
const NO_RELIABLE_SHAPE = new Set([
  "TWITTER_OAUTH_CLIENT_ID", // base64 text of no fixed length
  "EBAY_CLIENT_ID", // free-form app name parts
  "FACEBOOK_APP_ID", // digits: never registered anyway (isSecretShaped)
  "INSTAGRAM_APP_ID", // digits: never registered anyway (isSecretShaped)
]);

const GUID = "1b2c3d4e-0000-4a5b-8c9d-0123456789ab";
const GOOGLE_ID = "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";

describe("which built-in slots hold a public client ID", () => {
  const declared = BUILTIN_INTEGRATIONS
    .map((c) => (c.auth as { clientId?: unknown } | undefined)?.clientId)
    .filter((n): n is string => typeof n === "string");

  it("every built-in's client-ID slot is listed with its shape or reviewed as having none", () => {
    for (const name of declared) {
      expect(name in PUBLIC_CLIENT_ID_SHAPES || NO_RELIABLE_SHAPE.has(name), name).toBe(true);
    }
  });

  it("every listed slot is a built-in's client ID, never another secret's name", () => {
    for (const name of Object.keys(PUBLIC_CLIENT_ID_SHAPES)) expect(declared, name).toContain(name);
  });

  it("accepts a real client ID and nothing else", () => {
    expect(isPublicClientId("MICROSOFT_OAUTH_CLIENT_ID", GUID)).toBe(true);
    expect(isPublicClientId("GOOGLE_OAUTH_CLIENT_ID", GOOGLE_ID)).toBe(true);
    expect(isPublicClientId("SPOTIFY_CLIENT_ID", "0123456789abcdef0123456789abcdef")).toBe(true);
    expect(isPublicClientId("MICROSOFT_OAUTH_CLIENT_ID", "someusername16ch")).toBe(false);
    expect(isPublicClientId("MICROSOFT_OAUTH_CLIENT_ID", `${GUID} hunter2`)).toBe(false);
    expect(isPublicClientId("GOOGLE_OAUTH_CLIENT_ID", "MyGooglePassw0rd!")).toBe(false);
    expect(isPublicClientId("GITHUB_TOKEN", GUID)).toBe(false);
    expect(isPublicClientId("TWITTER_OAUTH_CLIENT_ID", "M1M5R3BMVy13QmpScXkzTUt2OE46MTpjaQ")).toBe(false);
    expect(isPublicClientId("toString", GUID)).toBe(false);
  });
});

describe("the vault does not guard a public client ID", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-public-client-id-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const refused = (text: string) => scanForSecrets(text).matches.some((m) => m.pattern === "Known Secret Value");

  it("a real Microsoft client ID is not a known secret, and a request carrying it passes", () => {
    const store = new SecretsStore(dir);
    store.set("MICROSOFT_OAUTH_CLIENT_ID", GUID, "Microsoft 365");
    expect(knownSecretValues()).not.toContain(GUID);
    expect(refused(`client_id=${GUID}`)).toBe(false);
    store.delete("MICROSOFT_OAUTH_CLIENT_ID");
  });

  it("a username typed into the client-ID box stays guarded", () => {
    const store = new SecretsStore(dir);
    store.set("MICROSOFT_OAUTH_CLIENT_ID", "someusername16ch", "Microsoft 365");
    expect(knownSecretValues()).toContain("someusername16ch");
    store.delete("MICROSOFT_OAUTH_CLIENT_ID");
    expect(knownSecretValues()).not.toContain("someusername16ch");
  });

  it("the same GUID under any other name is still a secret", () => {
    const store = new SecretsStore(dir);
    store.set("AZURE_CLIENT_SECRET", GUID);
    expect(knownSecretValues()).toContain(GUID);
    store.delete("AZURE_CLIENT_SECRET");
  });

  it("renaming a client ID into another name registers it there", () => {
    const store = new SecretsStore(dir);
    store.set("MICROSOFT_OAUTH_CLIENT_ID", GUID);
    store.rename("MICROSOFT_OAUTH_CLIENT_ID", "SOME_TOKEN");
    expect(knownSecretValues()).toContain(GUID);
    store.delete("SOME_TOKEN");
  });

  it("a public client ID is still read back from the vault like any value", () => {
    const store = new SecretsStore(dir);
    store.set("GOOGLE_OAUTH_CLIENT_ID", GOOGLE_ID);
    expect(new SecretsStore(dir).get("GOOGLE_OAUTH_CLIENT_ID")).toBe(GOOGLE_ID);
    expect(knownSecretValues()).not.toContain(GOOGLE_ID);
    store.delete("GOOGLE_OAUTH_CLIENT_ID");
  });
});
