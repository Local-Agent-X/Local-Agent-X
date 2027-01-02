/**
 * Tests for the Codex CLI credential bridge gating (R6-A2).
 *
 * The mirror no longer writes ~/.codex/auth.json on every login/refresh by
 * default. Instead:
 *   - LAX_MIRROR_CODEX_AUTH=1 → eager persistent mirror (saveTokens writes it)
 *   - LAX_MIRROR_CODEX_AUTH=0 → never mirror, not even for a build
 *   - default                → build_app preserves an existing CLI store, or
 *                              creates and removes a just-in-time mirror
 *
 * Env redirect: saveTokens writes to getAuthPath() (HOME/USERPROFILE + ".lax")
 * and the mirror writes ~/.codex/. beforeEach swaps HOME + USERPROFILE to an
 * ephemeral tempdir so tests never touch the developer's real files.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isCodexEagerMirrorEnabled,
  isCodexMirrorDisabled,
  isCodexAutoInstallEnabled,
  prepareCodexAuthForBuild,
  codexCliHasSignIn,
  dropCodexCopy,
  mirrorImpl,
  jwtExpiryMs,
} from "./codex-mirror.js";
import { saveTokens, loadTokens } from "./index.js";
import { _resetMasterKeyCacheForTests, ENVELOPE_FORMAT } from "./storage.js";
import type { OAuthTokens } from "../types.js";

const ENV_KEYS = ["LAX_MIRROR_CODEX_AUTH", "LAX_INSTALL_CODEX_CLI", "HOME", "USERPROFILE"] as const;

function snapshotEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function makeTokens(overrides: Partial<OAuthTokens> = {}): OAuthTokens {
  return {
    accessToken: "access-test",
    refreshToken: "refresh-test",
    expiresAt: Date.now() + 3_600_000,
    idToken: "header.eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LXRlc3QifQ.sig",
    ...overrides,
  };
}

let envSnap: Record<string, string | undefined>;
let tempHome: string;
let codexPath: string;

beforeEach(() => {
  envSnap = snapshotEnv();
  delete process.env.LAX_MIRROR_CODEX_AUTH;
  delete process.env.LAX_INSTALL_CODEX_CLI;
  tempHome = mkdtempSync(join(tmpdir(), "lax-auth-test-"));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  codexPath = join(tempHome, ".codex", "auth.json");
  _resetMasterKeyCacheForTests();
});

afterEach(() => {
  restoreEnv(envSnap);
  vi.restoreAllMocks();
  try {
    if (existsSync(tempHome)) rmSync(tempHome, { recursive: true, force: true });
  } catch { /* tempdir cleanup is best-effort */ }
});

describe("isCodexEagerMirrorEnabled", () => {
  it("is false by default (no eager mirror on every saveTokens)", () => {
    delete process.env.LAX_MIRROR_CODEX_AUTH;
    expect(isCodexEagerMirrorEnabled()).toBe(false);
  });

  it.each(["1", "true", "TRUE"])("is true for opt-in value %s", (val) => {
    process.env.LAX_MIRROR_CODEX_AUTH = val;
    expect(isCodexEagerMirrorEnabled()).toBe(true);
  });

  it.each(["0", "false", "off", "no", "", "garbage"])("is false for non-opt-in value %j", (val) => {
    process.env.LAX_MIRROR_CODEX_AUTH = val;
    expect(isCodexEagerMirrorEnabled()).toBe(false);
  });
});

describe("isCodexMirrorDisabled", () => {
  it("is false by default", () => {
    delete process.env.LAX_MIRROR_CODEX_AUTH;
    expect(isCodexMirrorDisabled()).toBe(false);
  });

  it.each(["0", "false", "FALSE", "off", "no"])("is true for hard opt-out value %s", (val) => {
    process.env.LAX_MIRROR_CODEX_AUTH = val;
    expect(isCodexMirrorDisabled()).toBe(true);
  });

  it("is false when eager-enabled (=1)", () => {
    process.env.LAX_MIRROR_CODEX_AUTH = "1";
    expect(isCodexMirrorDisabled()).toBe(false);
  });
});

describe("isCodexAutoInstallEnabled", () => {
  it("returns false when LAX_INSTALL_CODEX_CLI is unset", () => {
    delete process.env.LAX_INSTALL_CODEX_CLI;
    expect(isCodexAutoInstallEnabled()).toBe(false);
  });

  it.each(["1", "true", "TRUE", "True"])("returns true for truthy value %s", (val) => {
    process.env.LAX_INSTALL_CODEX_CLI = val;
    expect(isCodexAutoInstallEnabled()).toBe(true);
  });

  it("is independent of LAX_MIRROR_CODEX_AUTH — install gate is its own consent decision", () => {
    process.env.LAX_MIRROR_CODEX_AUTH = "1";
    delete process.env.LAX_INSTALL_CODEX_CLI;
    expect(isCodexEagerMirrorEnabled()).toBe(true);
    expect(isCodexAutoInstallEnabled()).toBe(false);
  });
});

describe("saveTokens eager-mirror gate", () => {
  it("does NOT mirror by default (the plaintext copy stays off disk until a build)", () => {
    delete process.env.LAX_MIRROR_CODEX_AUTH;
    const mirrorSpy = vi.spyOn(mirrorImpl, "fn").mockImplementation(() => {});

    saveTokens(makeTokens());

    expect(mirrorSpy).not.toHaveBeenCalled();
    // LAX-side auth.json is still written, encrypted-at-rest.
    const laxAuth = join(tempHome, ".lax", "auth.json");
    expect(existsSync(laxAuth)).toBe(true);
    const onDisk = readFileSync(laxAuth, "utf-8");
    expect(onDisk).toContain(`"format":"${ENVELOPE_FORMAT}"`);
    expect(onDisk).not.toContain("access-test");
    expect(loadTokens()?.accessToken).toBe("access-test");
  });

  it("DOES mirror eagerly when LAX_MIRROR_CODEX_AUTH=1", () => {
    process.env.LAX_MIRROR_CODEX_AUTH = "1";
    const mirrorSpy = vi.spyOn(mirrorImpl, "fn").mockImplementation(() => {});

    const tokens = makeTokens();
    saveTokens(tokens);

    expect(mirrorSpy).toHaveBeenCalledTimes(1);
    expect(mirrorSpy).toHaveBeenCalledWith(tokens);
  });
});

describe("prepareCodexAuthForBuild", () => {
  it("default: removes the LAX-created plaintext mirror after the build", async () => {
    delete process.env.LAX_MIRROR_CODEX_AUTH;
    saveTokens(makeTokens());

    const cleanup = await prepareCodexAuthForBuild();
    expect(existsSync(codexPath)).toBe(true);
    expect(readFileSync(codexPath, "utf-8")).toContain("access-test");

    cleanup();
    expect(existsSync(codexPath)).toBe(false);
    expect(readFileSync(join(tempHome, ".lax", "auth.json"), "utf-8")).not.toContain("access-test");
  });

  // LAX's own sign-in stores no accountId, so the id_token is where the
  // account in the CLI's file comes from.
  const idTokenFor = (claims: Record<string, unknown>): string =>
    `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

  async function accountIdInBuildFile(tokens: OAuthTokens): Promise<unknown> {
    saveTokens(tokens);
    const cleanup = await prepareCodexAuthForBuild();
    try {
      return JSON.parse(readFileSync(codexPath, "utf-8")).tokens.account_id;
    } finally {
      cleanup();
    }
  }

  it.each([
    ["under OpenAI's auth claim", { "https://api.openai.com/auth": { chatgpt_account_id: "acct-from-id-token" } }],
    ["at the top level", { chatgpt_account_id: "acct-from-id-token" }],
  ])("gives the CLI the ChatGPT account named in the id_token, %s", async (_where, claims) => {
    const tokens = makeTokens({ idToken: idTokenFor(claims) });
    expect(tokens).not.toHaveProperty("accountId");
    expect(await accountIdInBuildFile(tokens)).toBe("acct-from-id-token");
  });

  it("gives the CLI the stored account id over the id_token's", async () => {
    const idToken = idTokenFor({ chatgpt_account_id: "acct-from-id-token" });
    expect(await accountIdInBuildFile(makeTokens({ idToken, accountId: "acct-stored" }))).toBe("acct-stored");
  });

  it("never overwrites a pre-existing CLI store", async () => {
    delete process.env.LAX_MIRROR_CODEX_AUTH;
    saveTokens(makeTokens());
    mkdirSync(join(tempHome, ".codex"), { recursive: true });
    const sentinel = Buffer.from([0x00, 0x7b, 0xff, 0x0a, 0x41, 0x32]);
    writeFileSync(codexPath, sentinel);
    const mirrorSpy = vi.spyOn(mirrorImpl, "fn");

    const cleanup = await prepareCodexAuthForBuild();
    expect(mirrorSpy).not.toHaveBeenCalled();
    expect(readFileSync(codexPath)).toEqual(sentinel);

    cleanup();
    expect(readFileSync(codexPath)).toEqual(sentinel);
  });

  it("is a no-op when hard-disabled (=0)", async () => {
    process.env.LAX_MIRROR_CODEX_AUTH = "0";
    saveTokens(makeTokens());
    const mirrorSpy = vi.spyOn(mirrorImpl, "fn").mockImplementation(() => {});

    const cleanup = await prepareCodexAuthForBuild();
    expect(mirrorSpy).not.toHaveBeenCalled();
    cleanup(); // must not throw
    expect(existsSync(codexPath)).toBe(false);
  });

  it("is a no-op under the persistent mirror (=1) — saveTokens already maintains the file", async () => {
    process.env.LAX_MIRROR_CODEX_AUTH = "1";
    saveTokens(makeTokens());
    const mirrorSpy = vi.spyOn(mirrorImpl, "fn").mockImplementation(() => {});

    const cleanup = await prepareCodexAuthForBuild();
    expect(mirrorSpy).not.toHaveBeenCalled();
    cleanup();
  });

  it("is a no-op when the stored tokens carry no id_token", async () => {
    delete process.env.LAX_MIRROR_CODEX_AUTH;
    saveTokens(makeTokens({ idToken: undefined }));
    const mirrorSpy = vi.spyOn(mirrorImpl, "fn").mockImplementation(() => {});

    const cleanup = await prepareCodexAuthForBuild();
    expect(mirrorSpy).not.toHaveBeenCalled();
    cleanup();
  });
});

// Live hazard (found 2026-12-03 tracing ChatGPT sign-outs): during a build the
// temporary file and LAX's store hold ONE sign-in, and both sides renew it.
// A renewal by the Codex CLI spent the refresh token LAX still held, and the
// file was deleted without reading it back, so LAX's next renewal was refused
// (invalid_grant) and the user was signed out of ChatGPT.
describe("a build's temporary file and LAX's store stay one sign-in", () => {
  function cliRenews(refreshToken: string, accessToken: string): void {
    const file = JSON.parse(readFileSync(codexPath, "utf-8"));
    file.tokens.refresh_token = refreshToken;
    file.tokens.access_token = accessToken;
    writeFileSync(codexPath, JSON.stringify(file));
  }

  it("takes back a renewal the Codex CLI made during the build", async () => {
    saveTokens(makeTokens());
    const cleanup = await prepareCodexAuthForBuild();
    const exp = Math.floor(Date.now() / 1000) + 7200;
    const jwt = `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
    cliRenews("refresh-renewed-by-cli", jwt);

    cleanup();
    const stored = loadTokens();
    expect(stored?.refreshToken).toBe("refresh-renewed-by-cli");
    expect(stored?.accessToken).toBe(jwt);
    expect(stored?.expiresAt).toBe(exp * 1000);
    expect(stored?.idToken).toBe(makeTokens().idToken); // kept from LAX when the CLI's file lacks it
    expect(existsSync(codexPath)).toBe(false);
  });

  describe("once the user signs out of ChatGPT during it", () => {
    const signOut = (): void => {
      const tokens = loadTokens();
      rmSync(join(tempHome, ".lax", "auth.json"));
      dropCodexCopy(tokens);
    };

    it("the file is gone at once, a second build gets none, and nothing comes back", async () => {
      saveTokens(makeTokens());
      const first = await prepareCodexAuthForBuild();
      signOut();
      expect(existsSync(codexPath)).toBe(false);
      const second = await prepareCodexAuthForBuild();
      expect([existsSync(codexPath), codexCliHasSignIn()]).toEqual([false, false]);
      second();
      first();
      expect([loadTokens(), existsSync(codexPath)]).toEqual([null, false]);
    });

    it("a build on another account has its own file, which the first one's end leaves", async () => {
      saveTokens(makeTokens());
      const first = await prepareCodexAuthForBuild();
      signOut();
      saveTokens(makeTokens({ refreshToken: "refresh-other" }));
      expect(existsSync(codexPath)).toBe(false);
      const second = await prepareCodexAuthForBuild();
      first();
      expect(readFileSync(codexPath, "utf-8")).toContain("refresh-other");
      second();
      expect([loadTokens()?.refreshToken, existsSync(codexPath)]).toEqual(["refresh-other", false]);
    });

    it("a sign-in the user made in Codex itself stays, and is not taken for LAX's", async () => {
      saveTokens(makeTokens());
      const cleanup = await prepareCodexAuthForBuild();
      cliRenews("refresh-of-the-users", "access-of-the-users");
      signOut();
      expect(codexCliHasSignIn()).toBe(true);
      cleanup();
      expect(readFileSync(codexPath, "utf-8")).toContain("refresh-of-the-users");
      expect(loadTokens()).toBeNull();
    });
  });

  it("leaves LAX's store alone when the CLI renewed nothing", async () => {
    saveTokens(makeTokens({ refreshToken: "refresh-unchanged" }));
    const cleanup = await prepareCodexAuthForBuild();
    cleanup();
    expect(loadTokens()?.refreshToken).toBe("refresh-unchanged");
    expect(loadTokens()?.accessToken).toBe("access-test");
  });

  it("writes LAX's own renewal into the file while the build runs", async () => {
    saveTokens(makeTokens());
    const cleanup = await prepareCodexAuthForBuild();
    saveTokens(makeTokens({ refreshToken: "refresh-renewed-by-lax", accessToken: "access-renewed" }));
    expect(JSON.parse(readFileSync(codexPath, "utf-8")).tokens.refresh_token).toBe("refresh-renewed-by-lax");
    cleanup();
    saveTokens(makeTokens({ refreshToken: "after-build" }));
    expect(existsSync(codexPath)).toBe(false); // no mirror once the build is over
  });

  it("a second build shares the first's file, which stays until the last one ends", async () => {
    saveTokens(makeTokens());
    const first = await prepareCodexAuthForBuild();
    const second = await prepareCodexAuthForBuild();
    first();
    expect(existsSync(codexPath)).toBe(true);
    cliRenews("refresh-from-second-build", "access-2");
    second();
    expect(existsSync(codexPath)).toBe(false);
    expect(loadTokens()?.refreshToken).toBe("refresh-from-second-build");
  });

  it("reads a JWT's expiry, and nothing from a token that is not one", () => {
    expect(jwtExpiryMs(`a.${Buffer.from(JSON.stringify({ exp: 100 })).toString("base64url")}.c`)).toBe(100_000);
    expect(jwtExpiryMs("opaque-token")).toBeUndefined();
  });
});
