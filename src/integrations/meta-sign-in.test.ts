// Meta's sign-ins, which leave no refresh token: Instagram's 60-day token that
// renews itself, and Facebook's Page token that never expires. The real
// loopback listener and the relay's forward, with Meta's servers faked by
// address. What is checked: the code is traded without PKCE through the
// user's own app, the short token is traded for what lasts, the agent gets
// the right token, and renewal and Disconnect go to the right place.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ url: string; method: string; body: string; authorization?: string }> = [];
/** Answers by address prefix, the longest that matches. */
const answers = new Map<string, { status?: number; body: Record<string, unknown> }>();
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string; method?: string; headers?: Record<string, string> }) => {
    calls.push({ url, method: opts.method ?? "GET", body: opts.body ?? "", authorization: opts.headers?.Authorization });
    const match = [...answers].filter(([prefix]) => url.startsWith(prefix)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];
    return new Response(JSON.stringify(match?.body ?? {}), { status: match ? match.status ?? 200 : 404 });
  }),
}));

const { startSignIn, signInStatus, revokeSignIn } = await import("./oauth-signin.js");
const { freshenAppTokens } = await import("./app-tokens.js");
const { instagramIntegration } = await import("./builtins/instagram.js");
const { facebookIntegration } = await import("./builtins/facebook.js");
const { BUILTIN_INTEGRATIONS } = await import("./builtins/index.js");

const instagram = { ...instagramIntegration, secretName: "" };
const facebook = { ...facebookIntegration, secretName: "" };
const RELAY = "https://signin.agentxos.ai/callback";

let vault: Map<string, string>;
const port = () => ({ get: (n: string) => vault.get(n), set: (n: string, v: string) => { vault.set(n, v); } });
const record = () => ({ setOAuthGrant: vi.fn(), markInstalled: vi.fn(() => true) });
const query = (url: string) => Object.fromEntries(new URL(url).searchParams);

beforeEach(() => {
  calls.length = 0;
  answers.clear();
  vault = new Map([
    ["INSTAGRAM_APP_ID", "ig-app"], ["INSTAGRAM_APP_SECRET", "ig-secret"],
    ["FACEBOOK_APP_ID", "fb-app"], ["FACEBOOK_APP_SECRET", "fb-secret"],
  ]);
});

async function finished(id: string) {
  for (let i = 0; i < 100; i++) {
    const state = signInStatus(id);
    if (state && state.status !== "waiting") return state;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("sign-in never finished");
}

/** Start a sign-in and come back through the relay with `code`. */
async function signIn(config: typeof instagram, code: string, optionIds: string[] = [], kept = record()) {
  const started = await startSignIn(config, optionIds, port(), kept);
  if (!("authUrl" in started)) throw new Error(started.error);
  const url = new URL(started.authUrl);
  expect(url.searchParams.get("redirect_uri")).toBe(RELAY);
  expect(url.searchParams.has("code_challenge")).toBe(false);
  const state = url.searchParams.get("state")!;
  await fetch(`http://127.0.0.1:${state.split(".")[0]}/callback?code=${code}&state=${state}#_`);
  return { url, status: await finished(config.id) };
}

describe("the address a sign-in opens", () => {
  /** The address opened for `config`; the sign-in is then declined, which closes its listener. */
  async function opened(config: typeof instagram): Promise<URL> {
    const auth = config.auth;
    if (auth?.type !== "oauth") throw new Error(`${config.id} has no sign-in`);
    // Any free port, not the one a service registers: the running app may hold that one.
    const anyPort = { ...config, auth: { ...auth, ...(auth.redirect ? { redirect: { ...auth.redirect, port: undefined } } : {}) } };
    const started = await startSignIn(anyPort, [], { get: (name) => name, set: () => {} }, record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    const state = url.searchParams.get("state")!;
    const back = new URL(auth.relay ? `http://127.0.0.1:${state.split(".")[0]}/callback` : url.searchParams.get("redirect_uri")!);
    back.hostname = "127.0.0.1";
    back.search = new URLSearchParams({ error: "access_denied", state }).toString();
    await fetch(back);
    expect((await finished(config.id)).status).toBe("failed");
    return url;
  }

  it("has Facebook ask again for access declined before", async () => {
    expect((await opened(facebook)).searchParams.get("auth_type")).toBe("rerequest");
  });

  const others = BUILTIN_INTEGRATIONS.filter((d) => d.auth?.type === "oauth" && d.id !== "facebook").map((d) => d.id);
  it("covers Instagram among the others", () => { expect(others).toContain("instagram"); });
  it.each(others)("has no auth_type for %s", async (id) => {
    const declared = BUILTIN_INTEGRATIONS.find((d) => d.id === id)!;
    expect((await opened({ ...declared, secretName: "" })).searchParams.has("auth_type")).toBe(false);
  });
});

describe("signing in to Instagram", () => {
  it("trades the code, then the short token for a 60-day one the agent sends", async () => {
    answers.set("https://api.instagram.com/oauth/access_token", { body: { access_token: "IGshort", user_id: 17841 } });
    answers.set("https://graph.instagram.com/access_token", { body: { access_token: "IGlong", token_type: "bearer", expires_in: 5183944 } });
    answers.set("https://graph.instagram.com/v27.0/me", { body: { username: "corner.bakery" } });
    const { url, status } = await signIn(instagram, "AQDcode");
    expect(url.origin + url.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(status).toEqual({ status: "done", account: "corner.bakery" });

    expect(calls[0]).toMatchObject({ url: "https://api.instagram.com/oauth/access_token", method: "POST" });
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      grant_type: "authorization_code", code: "AQDcode", redirect_uri: RELAY, client_id: "ig-app", client_secret: "ig-secret",
    });
    expect(query(calls[1].url)).toEqual({ grant_type: "ig_exchange_token", client_secret: "ig-secret", access_token: "IGshort" });
    expect(calls[2]).toMatchObject({ url: "https://graph.instagram.com/v27.0/me?fields=username", authorization: "Bearer IGlong" });
    expect(vault.get("INSTAGRAM_LONG_LIVED_TOKEN")).toBe("IGlong");
    expect(vault.get("INSTAGRAM_ACCESS_TOKEN")).toBe("IGlong");
  });

  it("reads the code's token from the documented {data: [...]} answer too", async () => {
    answers.set("https://api.instagram.com/oauth/access_token", { body: { data: [{ access_token: "IGshort", user_id: "17841", permissions: "instagram_business_basic,instagram_business_content_publish" }] } });
    answers.set("https://graph.instagram.com/access_token", { body: { access_token: "IGlong", token_type: "bearer", expires_in: 5183944 } });
    answers.set("https://graph.instagram.com/v27.0/me", { body: { username: "corner.bakery" } });
    const { status } = await signIn(instagram, "AQDcode");
    expect(status).toEqual({ status: "done", account: "corner.bakery" });
    expect(query(calls[1].url)).toMatchObject({ access_token: "IGshort" });
    expect(vault.get("INSTAGRAM_ACCESS_TOKEN")).toBe("IGlong");
  });

  describe("which permissions Instagram says were granted", () => {
    const OWN = ["instagram_business_basic", "instagram_business_content_publish"];
    const COMMENTS = "instagram_business_manage_comments";
    const CODE_TOKEN = { access_token: "IGshort", user_id: "17841" };
    const flat = (permissions: unknown) => ({ ...CODE_TOKEN, permissions });
    const wrapped = (permissions: unknown) => ({ data: [flat(permissions)] });

    /** Sign in with comment access picked, Instagram answering the code with `codeAnswer`. */
    async function signInPickingComments(codeAnswer: Record<string, unknown>) {
      answers.set("https://api.instagram.com/oauth/access_token", { body: codeAnswer });
      answers.set("https://graph.instagram.com/access_token", { body: { access_token: "IGlong", token_type: "bearer", expires_in: 5183944 } });
      answers.set("https://graph.instagram.com/v27.0/me", { body: { username: "corner.bakery" } });
      const kept = record();
      const before = new Map(vault);
      const { status } = await signIn(instagram, "AQDcode", ["comments"], kept);
      return { status, kept, before };
    }
    type SignedIn = Awaited<ReturnType<typeof signInPickingComments>>;
    const expectConnected = ({ status, kept }: SignedIn, options: string[]) => {
      expect(status).toEqual({ status: "done", account: "corner.bakery" });
      expect(kept.setOAuthGrant).toHaveBeenCalledWith("instagram", "corner.bakery", options);
      expect(kept.markInstalled).toHaveBeenCalledWith("instagram", true);
      expect(vault.get("INSTAGRAM_ACCESS_TOKEN")).toBe("IGlong");
    };
    const expectRefused = ({ status, kept, before }: SignedIn) => {
      expect(status).toEqual({
        status: "failed",
        error: "Instagram didn't give Local Agent X all the access it needs: some of it was declined in Instagram's dialog. Sign in again and allow all of it.",
      });
      expect(vault).toEqual(before);
      expect(kept.setOAuthGrant).not.toHaveBeenCalled();
      expect(kept.markInstalled).not.toHaveBeenCalled();
      expect(calls.map((c) => c.url)).toEqual(["https://api.instagram.com/oauth/access_token"]);
    };

    it("connects without the comment access when the wrapped answer's list lacks it", async () => {
      expectConnected(await signInPickingComments(wrapped(OWN.join(","))), []);
    });

    it("connects without the comment access when the flat answer's list lacks it", async () => {
      expectConnected(await signInPickingComments(flat(OWN.join(","))), []);
    });

    it("connects without the comment access when an array of permissions lacks it", async () => {
      expectConnected(await signInPickingComments(flat(OWN)), []);
    });

    it("records the comment access when the wrapped answer lists it", async () => {
      expectConnected(await signInPickingComments(wrapped([...OWN, COMMENTS].join(","))), ["comments"]);
    });

    it("records the comment access when the flat answer lists it, with spaces after the commas", async () => {
      expectConnected(await signInPickingComments(flat([...OWN, COMMENTS].join(", "))), ["comments"]);
    });

    it("records the comment access when an array of permissions lists it", async () => {
      expectConnected(await signInPickingComments(wrapped([...OWN, COMMENTS])), ["comments"]);
    });

    it("fails the sign-in and keeps nothing when the wrapped answer lacks publishing", async () => {
      expectRefused(await signInPickingComments(wrapped(`${OWN[0]},${COMMENTS}`)));
    });

    it("fails the sign-in and keeps nothing when the flat answer lacks reading the profile", async () => {
      expectRefused(await signInPickingComments(flat(`${OWN[1]},${COMMENTS}`)));
    });

    it("fails the sign-in and keeps nothing when an array of permissions lacks publishing", async () => {
      expectRefused(await signInPickingComments(flat([OWN[0], COMMENTS])));
    });

    it("fails the sign-in and keeps nothing when the list is empty", async () => {
      expectRefused(await signInPickingComments(flat("")));
    });

    it("counts what was asked for as granted when the flat answer has no permissions", async () => {
      expectConnected(await signInPickingComments(CODE_TOKEN), ["comments"]);
    });

    it("counts what was asked for as granted when the wrapped answer has no permissions", async () => {
      expectConnected(await signInPickingComments({ data: [CODE_TOKEN] }), ["comments"]);
    });
  });

  it("renews the token with itself, and says to sign in again once Meta has ended it", async () => {
    vault.set("INSTAGRAM_LONG_LIVED_TOKEN", "IGlong");
    answers.set("https://graph.instagram.com/refresh_access_token", { body: { access_token: "IGlong2", expires_in: 5183944 } });
    expect(await freshenAppTokens(["INSTAGRAM_ACCESS_TOKEN"], port())).toEqual([]);
    expect(query(calls[0].url)).toEqual({ grant_type: "ig_refresh_token", access_token: "IGlong" });
    expect(vault.get("INSTAGRAM_LONG_LIVED_TOKEN")).toBe("IGlong2");
    expect(vault.get("INSTAGRAM_ACCESS_TOKEN")).toBe("IGlong2");

    vault.set("INSTAGRAM_LONG_LIVED_TOKEN", "IGdead");
    vault.delete("INSTAGRAM_ACCESS_TOKEN");
    answers.set("https://graph.instagram.com/refresh_access_token", { status: 400, body: { error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190 } } });
    expect(await freshenAppTokens(["INSTAGRAM_ACCESS_TOKEN"], port())).toEqual([
      "Instagram signed LAX out (Error validating access token: Session has expired). Sign in again in Settings.",
    ]);
  });

  it("keeps using a token Instagram won't renew yet (under a day old)", async () => {
    vault.set("INSTAGRAM_LONG_LIVED_TOKEN", "IGyoung");
    vault.delete("INSTAGRAM_ACCESS_TOKEN");
    answers.set("https://graph.instagram.com/refresh_access_token", { status: 400, body: { error: { message: "Token is too new", type: "OAuthException", code: 100 } } });
    expect(await freshenAppTokens(["INSTAGRAM_ACCESS_TOKEN"], port())).toEqual([]);
    expect(vault.get("INSTAGRAM_ACCESS_TOKEN")).toBe("IGyoung");
  });
});

describe("signing in to Facebook", () => {
  const PERMISSIONS = "https://graph.facebook.com/v27.0/me/permissions";
  const OWN = ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "read_insights"];
  const COMMENTS = ["pages_read_user_content", "pages_manage_engagement"];
  /** What GET /me/permissions answers when the user allowed and declined these. */
  const permissions = (granted: string[], declined: string[] = []) => ({ body: { data: [
    ...["public_profile", ...granted].map((permission) => ({ permission, status: "granted" })),
    ...declined.map((permission) => ({ permission, status: "declined" })),
  ] } });
  /** Facebook answers the trades and lists one Page. */
  const facebookAnswers = () => {
    answers.set("https://graph.facebook.com/v27.0/oauth/access_token", { body: { access_token: "EAAlong", token_type: "bearer", expires_in: 5184000 } });
    answers.set("https://graph.facebook.com/v27.0/me/accounts", { body: { data: [{ id: "1", name: "Corner Bakery", access_token: "EAApage" }] } });
  };
  const expectNothingKept = (kept: ReturnType<typeof record>) => {
    expect(vault.has("FACEBOOK_USER_TOKEN")).toBe(false);
    expect(vault.has("FACEBOOK_PAGE_TOKEN")).toBe(false);
    expect(kept.setOAuthGrant).not.toHaveBeenCalled();
    expect(kept.markInstalled).not.toHaveBeenCalled();
  };

  it("trades the code with a GET, makes the user token last, and keeps the chosen Page's token for the agent", async () => {
    // Both trades go to one address; each grant leads its query.
    answers.set("https://graph.facebook.com/v27.0/oauth/access_token?grant_type=authorization_code", { body: { access_token: "EAAshort", token_type: "bearer", expires_in: 5000 } });
    answers.set("https://graph.facebook.com/v27.0/oauth/access_token?grant_type=fb_exchange_token", { body: { access_token: "EAAlong", expires_in: 5184000 } });
    answers.set("https://graph.facebook.com/v27.0/me/accounts", { body: { data: [{ id: "1", name: "Corner Bakery", access_token: "EAApage" }, { id: "2", name: "Side Project", access_token: "EAAother" }] } });
    answers.set(PERMISSIONS, permissions(OWN));
    const { url, status } = await signIn(facebook, "AQBcode");
    expect(url.origin + url.pathname).toBe("https://www.facebook.com/v27.0/dialog/oauth");
    expect(url.searchParams.get("scope")).toBe("pages_show_list pages_read_engagement pages_manage_posts read_insights");
    expect(status).toEqual({ status: "done", account: "Corner Bakery (the first of the 2 Pages you chose)" });
    expect(calls[0].method).toBe("GET");
    expect(query(calls[0].url)).toMatchObject({ code: "AQBcode", redirect_uri: RELAY, client_id: "fb-app", client_secret: "fb-secret" });
    expect(query(calls[1].url)).toEqual({ grant_type: "fb_exchange_token", client_id: "fb-app", client_secret: "fb-secret", fb_exchange_token: "EAAshort" });
    expect(calls[2]).toMatchObject({ url: `${PERMISSIONS}?limit=100`, method: "GET", authorization: "Bearer EAAlong" });
    expect(calls[3]).toMatchObject({ url: "https://graph.facebook.com/v27.0/me/accounts?fields=name,access_token", authorization: "Bearer EAAlong" });
    expect(vault.get("FACEBOOK_USER_TOKEN")).toBe("EAAlong");
    expect(vault.get("FACEBOOK_PAGE_TOKEN")).toBe("EAApage");
  });

  it("fails the sign-in when no Page was granted", async () => {
    answers.set("https://graph.facebook.com/v27.0/oauth/access_token", { body: { access_token: "EAAx" } });
    answers.set("https://graph.facebook.com/v27.0/me/accounts", { body: { data: [] } });
    answers.set(PERMISSIONS, permissions(OWN));
    const { status } = await signIn(facebook, "c");
    expect(status.status).toBe("failed");
    expect(status.error).toContain("didn't grant LAX any Page");
    expect(vault.has("FACEBOOK_PAGE_TOKEN")).toBe(false);
  });

  it("records the comment access when Facebook says all of it was granted", async () => {
    facebookAnswers();
    answers.set(PERMISSIONS, permissions([...OWN, ...COMMENTS]));
    const kept = record();
    const { status } = await signIn(facebook, "c", ["comments"], kept);
    expect(status).toEqual({ status: "done", account: "Corner Bakery" });
    expect(kept.setOAuthGrant).toHaveBeenCalledWith("facebook", "Corner Bakery", ["comments"]);
  });

  it.each([
    { picked: [], recorded: [] },
    { picked: ["comments"], recorded: ["comments"] },
  ])("with comment access granted in an earlier sign-in, records $recorded when this one picked $picked", async ({ picked, recorded }) => {
    facebookAnswers();
    // Facebook lists everything the user ever granted the app.
    answers.set(PERMISSIONS, permissions([...OWN, ...COMMENTS]));
    const kept = record();
    const { status } = await signIn(facebook, "c", picked, kept);
    expect(status).toEqual({ status: "done", account: "Corner Bakery" });
    expect(kept.setOAuthGrant).toHaveBeenCalledWith("facebook", "Corner Bakery", recorded);
  });

  it.each([
    ["both comment permissions were", COMMENTS],
    ["one comment permission was", COMMENTS.slice(1)],
  ])("connects without the comment access when %s declined", async (_what, declined) => {
    facebookAnswers();
    answers.set(PERMISSIONS, permissions([...OWN, ...COMMENTS.filter((p) => !declined.includes(p))], declined));
    const kept = record();
    const { status } = await signIn(facebook, "c", ["comments"], kept);
    expect(status).toEqual({ status: "done", account: "Corner Bakery" });
    expect(kept.setOAuthGrant).toHaveBeenCalledWith("facebook", "Corner Bakery", []);
    expect(vault.get("FACEBOOK_PAGE_TOKEN")).toBe("EAApage");
  });

  it.each(OWN)("fails the sign-in and keeps nothing when %s was declined", async (declined) => {
    facebookAnswers();
    answers.set(PERMISSIONS, permissions([...OWN.filter((p) => p !== declined), ...COMMENTS], [declined]));
    const kept = record();
    const { status } = await signIn(facebook, "c", ["comments"], kept);
    expect(status).toEqual({
      status: "failed",
      error: "Facebook didn't give Local Agent X all the access it needs: some of it was declined in Facebook's dialog. Sign in again and allow all of it.",
    });
    expectNothingKept(kept);
  });

  it.each([
    ["Facebook refuses", { status: 400, body: { error: { message: "Please retry your request later" } } }, " (Please retry your request later)"],
    ["the answer has no list", { body: {} }, ""],
  ])("fails the sign-in and keeps nothing when what was granted can't be read: %s", async (_what, answer, said) => {
    facebookAnswers();
    answers.set(PERMISSIONS, answer);
    const kept = record();
    const { status } = await signIn(facebook, "c", ["comments"], kept);
    expect(status).toEqual({ status: "failed", error: `Couldn't read what access you gave on Facebook${said}. Sign in again.` });
    expectNothingKept(kept);
  });

  it("needs nothing from Facebook to keep a Page token fresh, and says to sign in again when it is gone", async () => {
    vault.set("FACEBOOK_USER_TOKEN", "EAAlong");
    vault.set("FACEBOOK_PAGE_TOKEN", "EAApage");
    expect(await freshenAppTokens(["FACEBOOK_PAGE_TOKEN"], port())).toEqual([]);
    expect(calls).toHaveLength(0);
    vault.delete("FACEBOOK_PAGE_TOKEN");
    expect(await freshenAppTokens(["FACEBOOK_PAGE_TOKEN"], port())).toEqual([
      "Facebook signed LAX out (the Page token was deleted). Sign in again in Settings.",
    ]);
  });

  it("revokes the grant with the user token on Disconnect", async () => {
    vault.set("FACEBOOK_USER_TOKEN", "EAAlong");
    await revokeSignIn(facebook, port());
    expect(calls).toEqual([{ url: "https://graph.facebook.com/v27.0/me/permissions", method: "DELETE", body: "", authorization: "Bearer EAAlong" }]);
  });
});
