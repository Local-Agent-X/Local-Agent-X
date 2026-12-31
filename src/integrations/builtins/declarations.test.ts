// Every HTTP built-in says where its credential goes and which read proves it
// works. Before this, Test guessed both: the first GET endpoint with its
// {placeholders} blanked out (X, Instagram and Notion called addresses that
// don't exist; Spotify and eBay searched for nothing), and Bearer for every
// token (Discord takes `Bot`).
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_INTEGRATIONS } from "./index.js";
import { IntegrationRegistry } from "../registry.js";
import { normalizeTransport, type IntegrationDeclaration } from "../types.js";
import { siteValueFits } from "../site.js";
import { SIGN_IN_RELAY } from "../signin-relay.js";

const http = BUILTIN_INTEGRATIONS.filter((d) => normalizeTransport(d.transport) === "http");
const named = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);

/** A value each site integration's pattern accepts, standing in for the user's. */
const EXAMPLE_SITE: Record<string, string> = {
  ATLASSIAN_SITE: "yourteam",
  SHOPIFY_STORE: "yourstore",
  TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
};
const withSite = (d: IntegrationDeclaration, template: string) =>
  d.site ? template.split(`{{${d.site.name}}}`).join(EXAMPLE_SITE[d.site.name]) : template;

/** The prompt block the agent reads with only this integration connected. */
function toldToAgent(id: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-declarations-"));
  try {
    const registry = new IntegrationRegistry(dir, { has: () => true });
    registry.markInstalled(id, true);
    const site = registry.get(id)?.site;
    if (site) registry.setSiteValue(id, EXAMPLE_SITE[site.name]);
    return registry.getAgentContext();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("every built-in", () => {
  it("has a category, which files it in Settings' catalog", () => {
    expect(BUILTIN_INTEGRATIONS.filter((d) => !d.category).map((d) => d.id)).toEqual([]);
  });
});

describe("every HTTP built-in", () => {
  it.each(http.map((d) => [d.id, d] as const))("%s declares where its credential goes and a check that needs nothing else", (_id, d) => {
    expect(d.auth).toBeDefined();
    expect(d.check).toBeDefined();
    // Which of its writes spend or move money; "none" is an answer.
    expect(d.moneyWrites).toBeDefined();
    expect(d.check!.path).toMatch(/^\//);
    expect(d.check!.path).not.toContain("{");
    const own = d.credentials.map((c) => c.name);
    const auth = d.auth!;
    // Test and uninstall read the primary from the vault: it is a secret. A
    // sign-in integration with nothing before the sign-in has nothing pasted;
    // its credential is the sign-in.
    if (auth.type === "oauth" && !auth.withoutSignIn) expect(own).toEqual([]);
    else expect(d.credentials[0].secret).not.toBe(false);
    if (auth.type === "oauth") {
      const kept = [auth.clientId, auth.refreshToken, auth.accessToken, ...(auth.clientSecret ? [auth.clientSecret] : [])];
      expect(new Set(kept).size).toBe(kept.length);
      for (const url of [auth.authorizeUrl, auth.tokenUrl, auth.revokeUrl ?? "https://x"]) expect(url).toMatch(/^https:\/\//);
      // What it sends before a sign-in is what the setup form asks for, and is
      // never the token LAX keeps.
      const before = auth.withoutSignIn;
      if (before?.type === "client_credentials") {
        expect(own).toEqual(expect.arrayContaining([auth.clientId, before.clientSecret]));
        expect(before.tokenUrl).toMatch(/^https:\/\//);
      }
      if (before?.type === "pasted") expect(own).toContain(before.token);
      expect(own).not.toContain(auth.accessToken);
      expect(own).not.toContain(auth.refreshToken);
      // A fixed sign-in port stays below Windows' dynamic range, which it
      // reserves in blocks.
      if (auth.redirect?.port !== undefined) expect(auth.redirect.port).toBeLessThan(49152);
      // An endpoint that needs optional access names an option that exists.
      const optionIds = (auth.options ?? []).map((o) => o.id);
      for (const e of d.endpoints) if (e.scopeOption) expect(optionIds, `${e.name}`).toContain(e.scopeOption);
    } else if (auth.type === "header") {
      expect(named(auth.value).length).toBeGreaterThan(0);
      for (const name of named(auth.value)) expect(own).toContain(name);
    } else if (auth.type === "client_credentials") {
      expect(own).toEqual(expect.arrayContaining([auth.clientId, auth.clientSecret]));
      expect(own).not.toContain(auth.accessToken);
      expect(auth.tokenUrl).toMatch(/^https:\/\//);
      if (auth.tokenHeader) expect(named(auth.tokenHeader.value)).toEqual([auth.accessToken]);
    } else {
      expect(own).toEqual(expect.arrayContaining([auth.username, auth.password]));
      expect(own).not.toContain(auth.encoded);
    }
    // The credential goes only where `auth` says: no other header names one.
    for (const value of Object.values(d.headers ?? {})) expect(value).not.toMatch(/\{\{/);
  });

  it.each(http.filter((d) => d.site).map((d) => [d.id, d] as const))("%s keeps its address value out of the vault and on the service's own domain", (_id, d) => {
    const site = d.site!;
    expect(d.credentials.find((c) => c.name === site.name)?.secret).toBe(false);
    expect(d.baseUrl).toContain(`{{${site.name}}}`);
    expect(siteValueFits(site, EXAMPLE_SITE[site.name])).toBe(true);
    for (const escape of ["evil.example/x", "a.b", "store@evil.example", "store#", " store", ""]) {
      expect(siteValueFits(site, escape), escape).toBe(false);
    }
  });

  it("checks an address each service really answers on", () => {
    const urls = Object.fromEntries(http.map((d) => [d.id, withSite(d, d.baseUrl) + d.check!.path + (d.check!.query ? `?${d.check!.query}` : "")]));
    expect(urls).toEqual({
      google: "https://www.googleapis.com/youtube/v3/search?part=snippet&q=test&maxResults=1",
      github: "https://api.github.com/user",
      slack: "https://slack.com/api/auth.test",
      discord: "https://discord.com/api/v10/users/@me",
      twitter: "https://api.x.com/2/users/by/username/XDevelopers",
      facebook: "https://graph.facebook.com/v27.0/me?fields=name",
      instagram: "https://graph.instagram.com/v27.0/me?fields=username",
      spotify: "https://api.spotify.com/v1/search?q=test&type=track&limit=1",
      ebay: "https://api.ebay.com/buy/browse/v1/item_summary/search?q=test&limit=1",
      notion: "https://api.notion.com/v1/users/me",
      gitlab: "https://gitlab.com/api/v4/user",
      linear: "https://api.linear.app/graphql",
      atlassian: "https://yourteam.atlassian.net/rest/api/3/myself",
      sentry: "https://sentry.io/api/0/organizations/",
      vercel: "https://api.vercel.com/v2/user",
      netlify: "https://api.netlify.com/api/v1/user",
      cloudflare: "https://api.cloudflare.com/client/v4/user/tokens/verify",
      supabase: "https://api.supabase.com/v1/projects",
      airtable: "https://api.airtable.com/v0/meta/whoami",
      todoist: "https://api.todoist.com/api/v1/projects",
      trello: "https://api.trello.com/1/members/me",
      asana: "https://app.asana.com/api/1.0/users/me",
      clickup: "https://api.clickup.com/api/v2/user",
      calendly: "https://api.calendly.com/users/me",
      twilio: `https://api.twilio.com/2010-04-01/Accounts/AC${"0".repeat(32)}/Messages.json?PageSize=1`,
      resend: "https://api.resend.com/domains",
      sendgrid: "https://api.sendgrid.com/v3/scopes",
      postmark: "https://api.postmarkapp.com/server",
      shopify: "https://yourstore.myshopify.com/admin/api/2026-07/graphql.json",
      stripe: "https://api.stripe.com/v1/balance",
      "google-workspace": "https://www.googleapis.com/gmail/v1/users/me/profile",
      "microsoft-365": "https://graph.microsoft.com/v1.0/me",
    });
  });

  it("asks Google to read Gmail, Calendar and Drive and to send mail, and nothing more unless the user adds it", () => {
    const google = http.find((d) => d.id === "google-workspace")!;
    const auth = google.auth as Extract<IntegrationDeclaration["auth"], { type: "oauth" }>;
    const short = (s: string) => s.replace("https://www.googleapis.com/auth/", "");
    expect(auth.scopes.map(short)).toEqual(["openid", "email", "gmail.readonly", "gmail.send", "calendar.readonly", "drive.readonly"]);
    expect(Object.fromEntries((auth.options ?? []).map((o) => [o.id, o.scopes.map(short)]))).toEqual({
      mailbox: ["https://mail.google.com/"], "calendar-write": ["calendar.events"], "drive-write": ["drive.file"], "gmail-organize": ["gmail.modify"],
    });
    expect(auth.authorizeParams).toMatchObject({ access_type: "offline", prompt: "select_account consent" });
  });

  it("asks Microsoft for the same defaults as Google, with a refresh token and no secret", () => {
    const microsoft = http.find((d) => d.id === "microsoft-365")!;
    const auth = microsoft.auth as Extract<IntegrationDeclaration["auth"], { type: "oauth" }>;
    expect(auth.scopes).toEqual(["openid", "email", "profile", "offline_access", "User.Read", "Mail.Read", "Mail.Send", "Calendars.Read", "Files.Read"]);
    expect(Object.fromEntries((auth.options ?? []).map((o) => [o.id, o.scopes]))).toEqual({
      "calendar-write": ["Calendars.ReadWrite"], "files-write": ["Files.ReadWrite"], "mail-organize": ["Mail.ReadWrite"],
    });
    expect(auth.clientSecret).toBeUndefined();
    expect(auth.client).toBe("microsoft");
    expect(auth.redirect).toEqual({ host: "localhost" });
  });

  // Which app registrations a Microsoft sign-in address accepts depends on the
  // tenant in its path. /common takes only an app open to every organization;
  // it refuses one limited to a single organization or to personal accounts.
  // An address with another tenant needs its own entry, and its steps reread.
  it("offers only Microsoft app types that the declared sign-in address accepts", () => {
    const accountTypes: Record<string, { works: string[]; refused: RegExp }> = {
      common: {
        works: ["Any Entra ID Tenant + Personal Microsoft accounts", "Multiple Entra ID tenants"],
        refused: /single[- ]tenant|(only|just) (your|this|my|one|a single) organi[sz]ation|organi[sz]ation(al directory)? only|personal (microsoft )?accounts only/i,
      },
    };
    const microsoft = http.flatMap((d) => (d.auth?.type === "oauth" && new URL(d.auth.authorizeUrl).hostname === "login.microsoftonline.com" ? [{ d, auth: d.auth }] : []));
    expect(microsoft.map(({ d }) => d.id)).toContain("microsoft-365");
    for (const { d, auth } of microsoft) {
      const tenant = new URL(auth.authorizeUrl).pathname.split("/")[1];
      expect(new URL(auth.tokenUrl).pathname.split("/")[1], d.id).toBe(tenant);
      expect(Object.keys(accountTypes), `${d.id} signs in at a tenant whose app types are not listed`).toContain(tenant);
      const step = d.authInstructions.split("\n").find((line) => line.includes("Supported account types"));
      for (const label of accountTypes[tenant].works) expect(step, d.id).toContain(label);
      expect(d.authInstructions, d.id).not.toMatch(accountTypes[tenant].refused);
    }
  });

  it("signs in to Spotify and X only through the user's own app, and keeps what works without", () => {
    const oauth = (id: string) => http.find((d) => d.id === id)!.auth as Extract<IntegrationDeclaration["auth"], { type: "oauth" }>;
    for (const id of ["spotify", "twitter"]) {
      expect(oauth(id).client, id).toBeUndefined();
      expect(oauth(id).clientSecret, id).toBeUndefined();
    }
    expect(oauth("spotify").withoutSignIn).toEqual({ type: "client_credentials", tokenUrl: "https://accounts.spotify.com/api/token", clientSecret: "SPOTIFY_CLIENT_SECRET" });
    expect(oauth("spotify").redirect).toEqual({ path: "/callback" });
    expect(oauth("twitter").withoutSignIn).toEqual({ type: "pasted", token: "TWITTER_BEARER_TOKEN" });
    // X matches the callback exactly; the instructions register this one.
    expect(oauth("twitter").redirect).toEqual({ port: 43917, path: "/callback" });
    expect(http.find((d) => d.id === "twitter")!.authInstructions).toContain("http://127.0.0.1:43917/callback");
    expect(http.find((d) => d.id === "spotify")!.authInstructions).toContain("http://127.0.0.1:8888/callback");
    expect(oauth("twitter").scopes).toContain("offline.access");
  });

  it("sends Facebook, Instagram and eBay through the sign-in relay, never without a secret where there is no PKCE", () => {
    const relayed = http.filter((d) => d.auth?.type === "oauth" && d.auth.relay);
    expect(relayed.map((d) => d.id).sort()).toEqual(["ebay", "facebook", "instagram"]);
    for (const d of relayed) {
      const auth = d.auth as Extract<IntegrationDeclaration["auth"], { type: "oauth" }>;
      // The code crosses agentxos.ai: what makes it useless there is the
      // verifier or the secret only LAX holds.
      if (auth.pkce === false) expect(auth.clientSecret, d.id).toBeDefined();
      expect(auth.redirect, d.id).toBeUndefined();
      expect(d.authInstructions, d.id).toContain(SIGN_IN_RELAY);
      // A redirect named by an ID is set up with the app, and is no secret.
      const name = auth.relay!.redirectName;
      if (name) expect(d.credentials.find((c) => c.name === name)).toMatchObject({ secret: false, required: false });
    }
    // Nothing else may lean on a missing PKCE.
    for (const d of http) if (d.auth?.type === "oauth" && d.auth.pkce === false) expect(d.auth.relay, d.id).toBeDefined();
  });

  it("keeps a Meta sign-in without a refresh token: Instagram renews itself, Facebook acts as a Page", () => {
    const oauth = (id: string) => http.find((d) => d.id === id)!.auth as Extract<IntegrationDeclaration["auth"], { type: "oauth" }>;
    expect(oauth("instagram")).toMatchObject({ lasting: "instagram", tokenUrl: "https://api.instagram.com/oauth/access_token" });
    expect(oauth("instagram").scopes).toEqual(["instagram_business_basic", "instagram_business_content_publish"]);
    expect(oauth("facebook")).toMatchObject({ lasting: "facebook-page", tokenMethod: "GET" });
    expect(oauth("facebook").scopes).toEqual(["pages_show_list", "pages_read_engagement", "pages_manage_posts", "read_insights"]);
    // Acting as the Page, no endpoint lists Pages, whose answer carries their tokens.
    expect(http.find((d) => d.id === "facebook")!.endpoints.map((e) => e.path)).not.toContain("/me/accounts");
    for (const d of http) if (d.auth?.type === "oauth" && d.auth.lasting) expect(d.auth.clientSecret, d.id).toBeDefined();
  });

  it("signs in to eBay with a Basic header and its RuName, and searches without a sign-in", () => {
    const auth = http.find((d) => d.id === "ebay")!.auth as Extract<IntegrationDeclaration["auth"], { type: "oauth" }>;
    expect(auth).toMatchObject({ sendCredentials: "basic", relay: { redirectName: "EBAY_RUNAME" }, pkce: false });
    expect(auth.withoutSignIn).toEqual({ type: "client_credentials", tokenUrl: "https://api.ebay.com/identity/v1/oauth2/token", clientSecret: "EBAY_CLIENT_SECRET", scope: "https://api.ebay.com/oauth/api_scope" });
    expect(auth.account?.path).toBe("https://apiz.ebay.com/commerce/identity/v1/user/");
    expect(auth.scopes).toContain("https://api.ebay.com/oauth/api_scope/commerce.identity.readonly");
  });

  it("tells a Shopify store outside the app's organization why it doesn't connect", () => {
    const shopify = http.find((d) => d.id === "shopify")!;
    expect(shopify.auth?.type).toBe("client_credentials");
    expect(shopify.authInstructions).toContain("IP allowlist");
    expect(shopify.authInstructions).not.toContain("can't do yet");
  });

  it("checks a GraphQL service with a POST that must come back with data", () => {
    for (const id of ["linear", "shopify"]) {
      const check = http.find((d) => d.id === id)!.check!;
      expect(JSON.parse(check.body!)).toHaveProperty("query");
      expect(check.okField).toBe("data");
    }
  });

  it("marks what a pasted token cannot do: user-only endpoints", () => {
    const userOnly = (id: string) => http.find((d) => d.id === id)!.endpoints.filter((e) => e.authScope === "user").map((e) => e.path);
    expect(userOnly("twitter")).toEqual(["/tweets", "/media/upload", "/users/me"]);
    expect(userOnly("slack")).toEqual(["/users.profile.set"]);
    expect(userOnly("ebay")).toEqual([
      "/sell/fulfillment/v1/order", "/sell/fulfillment/v1/order/{order_id}", "/sell/fulfillment/v1/order/{order_id}/shipping_fulfillment",
      "/sell/inventory/v1/inventory_item", "/sell/inventory/v1/inventory_item/{sku}",
    ]);
    // Spotify's catalog search works without a sign-in; the rest is yours.
    expect(http.find((d) => d.id === "spotify")!.endpoints.filter((e) => e.authScope !== "user").map((e) => e.path)).toEqual(["/search"]);
  });

  // The agent is told an endpoint's path and description, not its params, so
  // the parameter for content a service leaves out by default is in both.
  it.each([
    { id: "sentry", name: "List Issue Events", param: "full", value: "true", gives: "stack trace" },
    { id: "google-workspace", name: "Read File", param: "alt", value: "media", gives: "content" },
  ])("tells the agent $id's $name needs $param=$value for the $gives", ({ id, name, param, value, gives }) => {
    const endpoint = http.find((d) => d.id === id)!.endpoints.find((e) => e.name === name)!;
    const line = toldToAgent(id).split("\n").find((l) => l.startsWith(`- ${endpoint.method} ${endpoint.path} `));
    expect(line).toContain(gives);
    expect(line).toContain(`${param}=${value}`);
    expect(endpoint.params?.[param]?.description).toContain(value);
  });

  it("tells the agent GitLab lists only the user's own projects with membership=true, and every visible one without", () => {
    const line = toldToAgent("gitlab").split("\n").find((l) => l.startsWith("- GET /projects "));
    expect(line).toMatch(/\?membership=true, the projects you are a member of/);
    expect(line).toMatch(/without it, every project .*the token can see, public ones included/);
  });

  it("tells the agent a Jira search needs jql, and fields for more than issue IDs", () => {
    const line = toldToAgent("atlassian").split("\n").find((l) => l.startsWith("- GET /rest/api/3/search/jql "));
    expect(line).toMatch(/\?jql=\S+&fields=summary,status,assignee/);
    expect(line).toMatch(/without fields.*only issue IDs/);
    const params = http.find((d) => d.id === "atlassian")!.endpoints.find((e) => e.name === "Search Issues")!.params!;
    expect(params.jql.required).toBe(true);
    expect(params.fields.description).toMatch(/summary,status,assignee.*without it.*only issue IDs/);
  });

  it("tells the agent a Confluence page comes without its text unless body-format is sent", () => {
    const line = toldToAgent("atlassian").split("\n").find((l) => l.startsWith("- GET /wiki/api/v2/pages/{id} "));
    expect(line).toContain("?body-format=storage");
    expect(line).toMatch(/without it.*no page text/);
    const params = http.find((d) => d.id === "atlassian")!.endpoints.find((e) => e.name === "Get Page")!.params!;
    expect(params["body-format"].description).toMatch(/storage or atlas_doc_format.*without it.*no page text/);
  });

  // Meta answers an insights call that names no metric, or a retired one, with
  // an error, so every insights endpoint tells the agent which to ask for.
  const insights = http.flatMap((d) => d.endpoints.filter((e) => e.path.endsWith("/insights")).map((e) => ({ id: d.id, endpoint: e })));
  it.each(insights)("tells the agent $id's $endpoint.path needs a metric, and names some", ({ id, endpoint }) => {
    const line = toldToAgent(id).split("\n").find((l) => l.startsWith(`- ${endpoint.method} ${endpoint.path} `))!;
    expect(line).toMatch(/metric is required/i);
    const suggested = line.match(/\?metric=([a-z_,]+)/)?.[1].split(",") ?? [];
    expect(suggested.length).toBeGreaterThan(0);
    expect(endpoint.params?.metric?.required).toBe(true);
    expect(endpoint.params?.metric?.description).toContain(suggested.join(","));
  });

  it("suggests current Facebook post metrics, and on no connector an impressions metric Meta has retired", () => {
    expect(toldToAgent("facebook")).toContain("?metric=post_media_view,post_total_media_view_unique,post_clicks");
    for (const d of http) expect(JSON.stringify(d.endpoints), d.id).not.toMatch(/\b(page|post)_impressions/);
  });

  it("declares only reads for the money services, so the agent is never offered a change", () => {
    for (const id of ["stripe"]) {
      expect(http.find((d) => d.id === id)!.endpoints.every((e) => e.method === "GET"), id).toBe(true);
    }
    // Shopify's one endpoint is GraphQL, whose writes the read-only scopes refuse.
    expect(http.find((d) => d.id === "shopify")!.authInstructions).toContain("Leave out every write_ scope");
  });
});
