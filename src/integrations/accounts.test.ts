// Two Google accounts signed in side by side, through the real sign-in, the
// real registry and the real vault, with only Google itself faked: whose
// tokens are whose, what the agent is told, which mailboxes there are, what a
// personal agent's switch gives, and what signing one out leaves.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ServerContext } from "../server-context.js";

const MAIL = "https://mail.google.com/";
let answer: Record<string, unknown> = {};
const sent: Array<{ url: string; body: string }> = [];
vi.mock("../tools/web-egress.js", async (original) => ({
  ...await original<typeof import("../tools/web-egress.js")>(),
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string }) => {
    sent.push({ url, body: opts.body ?? "" });
    return new Response(JSON.stringify(answer), { status: 200 });
  }),
}));
const imapLogins: unknown[] = [];
vi.mock("imapflow", () => ({ ImapFlow: class { constructor(options: { auth: unknown }) { imapLogins.push(options.auth); } on() { return this; } async connect() { throw new Error("no server here"); } close() { /* nothing open */ } } }));

const { startSignIn, signInStatus } = await import("./oauth-signin.js");
const { forgetAppToken, freshenAppTokens, mailLoginToken } = await import("./app-tokens.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("./registry.js");
const { connectedConnectors } = await import("./connectors.js");
const { SecretsStore, setSecretsStoreSingleton } = await import("../secrets.js");
const { getImapConfig, getSmtpConfig, listMailboxes, saveMailbox } = await import("../tools/email-config.js");
const { openSmtp } = await import("../tools/email-transport.js");
const { handleIntegrationsRoutes } = await import("../routes/bridges/integrations.js");
const { requestSignInTool } = await import("../tools/sign-in-request-tool.js");

let dir: string;
let vault: InstanceType<typeof SecretsStore>;
let registry: InstanceType<typeof IntegrationRegistry>;
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-accounts-"));
  process.env.LAX_DATA_DIR = dir;
  vault = new SecretsStore(dir);
  setSecretsStoreSingleton(vault);
  vault.set("GOOGLE_OAUTH_CLIENT_ID", "own-id.apps.googleusercontent.com");
  vault.set("GOOGLE_OAUTH_CLIENT_SECRET", "own-secret");
  registry = new IntegrationRegistry(dir, vault);
  setActiveIntegrationRegistry(registry);
  sent.length = 0;
  imapLogins.length = 0;
});
afterEach(() => {
  setActiveIntegrationRegistry(null);
  for (const name of ["GOOGLE_ACCESS_TOKEN", "GOOGLE_ACCESS_TOKEN_SHOP"]) forgetAppToken(name);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const google = () => registry.get("google-workspace")!;

async function signIn(email: string, options: string[], token = email): Promise<{ authUrl: string; note?: string }> {
  const scope = [...(google().auth as { scopes: string[] }).scopes, ...(options.includes("mailbox") ? [MAIL] : []), ...(options.includes("calendar-write") ? ["https://www.googleapis.com/auth/calendar.events"] : [])].join(" ");
  answer = { access_token: `access:${token}`, refresh_token: `refresh:${token}`, expires_in: 3599, scope, id_token: `x.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.y` };
  const started = await startSignIn(google(), options, vault, registry);
  if (!("authUrl" in started)) throw new Error(started.error);
  const query = new URL(started.authUrl).searchParams;
  await fetch(`${query.get("redirect_uri")}?code=c&state=${query.get("state")}`);
  await vi.waitFor(() => expect(signInStatus("google-workspace")?.status).not.toBe("waiting"));
  expect(signInStatus("google-workspace")).toEqual({ status: "done", account: email });
  return started;
}

async function uninstall(body: unknown): Promise<{ status: number }> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
  const out = { status: 0 };
  const res = { writeHead: (status: number) => { out.status = status; return res; }, setHeader: () => res, end: () => res, getHeader: () => undefined } as unknown as ServerResponse;
  const ctx = { integrations: registry, secretsStore: vault, broadcastAll: vi.fn() } as unknown as ServerContext;
  await handleIntegrationsRoutes("POST", new URL("http://127.0.0.1/api/integrations/uninstall"), req, res, ctx, "operator");
  return out;
}

describe("two Google accounts", () => {
  it("keeps the first under the names it always had and the second beside it, across a restart", async () => {
    await signIn("home@example.com", ["mailbox"]);
    await signIn("shop@example.com", ["mailbox", "calendar-write"]);
    expect(vault.get("GOOGLE_REFRESH_TOKEN")).toBe("refresh:home@example.com");
    expect(vault.get("GOOGLE_REFRESH_TOKEN_SHOP")).toBe("refresh:shop@example.com");
    const reloaded = new IntegrationRegistry(dir, vault);
    expect(reloaded.accounts(reloaded.get("google-workspace")!).map(({ key, account, options }) => ({ key, account, options }))).toEqual([
      { key: "", account: "home@example.com", options: ["mailbox"] },
      { key: "SHOP", account: "shop@example.com", options: ["mailbox", "calendar-write"] },
    ]);
  });

  it("renews an account signed in again instead of adding it twice", async () => {
    await signIn("home@example.com", []);
    await signIn("shop@example.com", []);
    await signIn("Shop@example.com", ["calendar-write"], "again");
    expect(vault.get("GOOGLE_REFRESH_TOKEN_SHOP")).toBe("refresh:again");
    expect(registry.accounts(google()).map((account) => account.options)).toEqual([[], ["calendar-write"]]);
  });

  it("gives two accounts with the same name part a place each", async () => {
    await signIn("first@example.com", []);
    await signIn("shop@example.com", []);
    await signIn("shop@other.example", []);
    expect(registry.accounts(google()).map((account) => account.key)).toEqual(["", "SHOP", "SHOP_2"]);
  });

  it("renews each account's token from its own sign-in", async () => {
    await signIn("home@example.com", []);
    await signIn("shop@example.com", []);
    forgetAppToken("GOOGLE_ACCESS_TOKEN_SHOP");
    sent.length = 0;
    answer = { access_token: "renewed", expires_in: 3599 };
    expect(await freshenAppTokens(["GOOGLE_ACCESS_TOKEN_SHOP"], vault)).toEqual([]);
    expect(new URLSearchParams(sent[0].body).get("refresh_token")).toBe("refresh:shop@example.com");
    expect(vault.get("GOOGLE_ACCESS_TOKEN_SHOP")).toBe("renewed");
    expect(vault.get("GOOGLE_ACCESS_TOKEN")).toBe("access:home@example.com");
  });

  it("tells the agent each account's own header, and which one an action is limited to", async () => {
    await signIn("home@example.com", []);
    await signIn("shop@example.com", ["calendar-write"]);
    const ctx = registry.getAgentContext();
    expect(ctx).toContain('- home@example.com: "Authorization: Bearer {{GOOGLE_ACCESS_TOKEN}}"');
    expect(ctx).toContain('- shop@example.com: "Authorization: Bearer {{GOOGLE_ACCESS_TOKEN_SHOP}}"');
    expect(ctx).toMatch(/POST \/calendar\/v3\/calendars\/primary\/events .*\(only shop@example\.com\)/);
    expect(ctx).not.toMatch(/GOOGLE_REFRESH_TOKEN/);
  });

  it("gives each account a switch of its own, so a new one reaches no agent by itself", async () => {
    await signIn("home@example.com", ["mailbox"]);
    await signIn("shop@example.com", ["mailbox"]);
    const byId = new Map(connectedConnectors().map((connector) => [connector.id, connector]));
    expect(byId.get("integration:google-workspace")?.secrets).toEqual(["GOOGLE_ACCESS_TOKEN"]);
    expect(byId.get("integration:google-workspace:SHOP")?.secrets).toEqual(["GOOGLE_ACCESS_TOKEN_SHOP"]);
    // A mailbox's switch is for mail: it never hands over the token behind it.
    expect(byId.get("integration:email:shop")?.secrets).toEqual([]);
    const homeOnly = registry.getAgentContext({ onlyConnectors: new Set(["integration:google-workspace"]) });
    expect(homeOnly).toContain("GOOGLE_ACCESS_TOKEN}}");
    expect(homeOnly).not.toMatch(/SHOP|shop@example/);
  });

  it("signs one out without touching the other, then the last one", async () => {
    await signIn("home@example.com", ["mailbox"]);
    await signIn("shop@example.com", ["mailbox"]);
    sent.length = 0;
    expect((await uninstall({ id: "google-workspace", account: "" })).status).toBe(200);
    expect(sent.map((call) => call.url + call.body).join()).toContain(encodeURIComponent("refresh:home@example.com"));
    expect(vault.has("GOOGLE_REFRESH_TOKEN")).toBe(false);
    expect(vault.has("GOOGLE_ACCESS_TOKEN")).toBe(false);
    expect(registry.accounts(google()).map((account) => account.account)).toEqual(["shop@example.com"]);
    expect(listMailboxes().map((mailbox) => mailbox.label)).toEqual(["shop@example.com"]);
    expect(google().installed).toBe(true);
    expect(registry.getAgentContext()).toContain("GOOGLE_ACCESS_TOKEN_SHOP");

    expect((await uninstall({ id: "google-workspace", account: "SHOP" })).status).toBe(200);
    expect(vault.has("GOOGLE_REFRESH_TOKEN_SHOP")).toBe(false);
    expect(listMailboxes()).toEqual([]);
    expect(google().installed).toBe(false);
    // The user's own app stays for the next sign-in.
    expect(vault.has("GOOGLE_OAUTH_CLIENT_SECRET")).toBe(true);
  });
});

describe("a signed-in account as a mailbox", () => {
  it("is there once Google grants the mail scope, sends and reads with the account's current token, and holds no password", async () => {
    await signIn("shop@example.com", ["mailbox"]);
    const [mailbox] = listMailboxes();
    const smtp = getSmtpConfig(mailbox.id);
    if (typeof smtp === "string") throw new Error(smtp);
    expect(smtp).toEqual({ host: "smtp.gmail.com", port: 465, user: "shop@example.com", pass: "", from: "shop@example.com", signIn: "GOOGLE_ACCESS_TOKEN" });
    const transport = await openSmtp(smtp);
    expect((transport.options as { auth?: unknown }).auth).toEqual({ type: "OAuth2", user: "shop@example.com", accessToken: "access:shop@example.com" });
    transport.close();

    const imap = getImapConfig(mailbox.id);
    if (typeof imap === "string") throw new Error(imap);
    const { withSession } = await import("../tools/email-imap-session.js");
    await expect(withSession(imap, (session) => session.listFolders())).rejects.toThrow();
    expect(imapLogins[0]).toEqual({ user: "shop@example.com", accessToken: "access:shop@example.com" });
  });

  it("is not made when the user left mail access out, and goes when a later sign-in drops it", async () => {
    await signIn("shop@example.com", []);
    expect(listMailboxes()).toEqual([]);
    await signIn("shop@example.com", ["mailbox"]);
    expect(listMailboxes()).toHaveLength(1);
    await signIn("shop@example.com", ["mailbox"]);
    expect(listMailboxes()).toHaveLength(1);
    await signIn("shop@example.com", []);
    expect(listMailboxes()).toEqual([]);
  });

  it("leaves an address already set up with an app password as it is", async () => {
    writeFileSync(join(dir, "email.json"), JSON.stringify({ SMTP_HOST: "smtp.gmail.com", SMTP_USER: "Home@example.com", SMTP_FROM: "Home@example.com" }));
    await signIn("home@example.com", ["mailbox"]);
    expect(listMailboxes().map((mailbox) => mailbox.id)).toEqual(["default"]);
  });

  it("never sends the token to a mail server that is not Google's", async () => {
    await signIn("shop@example.com", ["mailbox"]);
    await expect(mailLoginToken("GOOGLE_ACCESS_TOKEN", "smtp.evil.example", vault)).rejects.toThrow("nothing was sent");
    expect(saveMailbox(listMailboxes()[0].id, "", { SMTP_HOST: "smtp.evil.example" })).toEqual({ error: expect.stringContaining("signs in with its account") });
  });
});

describe("the sign-in button in the chat", () => {
  const call = (events: unknown[]) => ({ service: "google", reason: "Read the shop's mail", _onEvent: (event: unknown) => { events.push(event); } });

  it("offers the same choices as Settings, with nothing extra ticked for the user", async () => {
    const events: Array<{ type: string; id: string; options: Array<{ id: string; checked: boolean }> }> = [];
    const result = await requestSignInTool.execute(call(events));
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("Use its Gmail in the email tools");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "sign_in_request", id: "google-workspace", name: "Google", accounts: [] });
    expect(events[0].options.filter((option) => option.checked).map((option) => option.id)).toEqual([]);
    expect(events[0].options.map((option) => option.id)).toContain("mailbox");
  });

  it("shows no button that could not work, and says under which names the app is read", async () => {
    vault.delete("GOOGLE_OAUTH_CLIENT_ID");
    const events: unknown[] = [];
    const result = await requestSignInTool.execute(call(events));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET");
    expect(events).toEqual([]);
  });

  it("says what to do if Google blocks the user's own app, which Google never reports back", async () => {
    expect((await signIn("shop@example.com", [])).note).toContain("Test users");
  });
});
