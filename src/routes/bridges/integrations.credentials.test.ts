import { describe, expect, it, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleIntegrationsRoutes } from "./integrations.js";

// The non-secret half of an install is written for real, into a relocated data
// dir. Mocking the writer would only prove the route called something; what has
// to be true is that the VALUES land in ~/.lax/email.json — the file
// getSmtpConfig() reads — and that the secrets do not.
let dataDir: string;
let priorDataDir: string | undefined;
const emailJsonPath = () => join(dataDir, "email.json");
const emailJson = (): Record<string, string> =>
  existsSync(emailJsonPath()) ? JSON.parse(readFileSync(emailJsonPath(), "utf-8")) : {};

beforeAll(() => {
  priorDataDir = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-integrations-"));
  process.env.LAX_DATA_DIR = dataDir;
});
beforeEach(() => { rmSync(emailJsonPath(), { force: true }); });
afterAll(() => {
  if (priorDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = priorDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

// Shapes the registry produces: `secretName` is the DERIVED primary (always
// credentials[0].name), and `credentials` is the full declared list — one entry
// for every builtin today, several for a service like email.
//
// The shape mirrors email's real declaration, including its two independent
// opt-outs: IMAP_PASS is a SECRET the integration runs without (a send-only
// mailbox), SMTP_HOST is a REQUIRED value that is not a secret.
const MULTI = {
  id: "email",
  name: "Email",
  // `builtin` + `id` are the OWNERSHIP of ~/.lax/email.json, and ownership is
  // what admits a write to it. `transport` is carried because the real
  // declaration carries it, NOT because it selects the sink — see the ownership
  // block below.
  builtin: true,
  transport: "smtp_imap",
  secretName: "SMTP_PASS",
  credentials: [
    { name: "SMTP_PASS" },
    { name: "IMAP_PASS", required: false },
    { name: "SMTP_HOST", secret: false },
  ],
};
const SINGLE = {
  id: "github",
  name: "GitHub",
  builtin: true,
  baseUrl: "https://api.github.com",
  secretName: "GITHUB_TOKEN",
  credentials: [{ name: "GITHUB_TOKEN" }],
};
// A custom integration: its base URL was authored over POST /api/integrations.
const CUSTOM = { ...SINGLE, id: "acme", name: "Acme", builtin: false, baseUrl: "https://api.acme.test" };
// What `POST /api/integrations {id,name,baseUrl}` yields: no credential list at
// all, so the derived primary is the empty string.
const NO_CREDENTIALS = {
  id: "bare",
  name: "Bare",
  secretName: "",
  credentials: [] as Array<{ name: string }>,
};

function makeReq(body?: unknown): Readable & { headers: Record<string, string> } {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  return req;
}

function makeRes() {
  const res = {
    statusCode: 0,
    body: "",
    headers: new Map<string, string>(),
    setHeader(name: string, value: string) { res.headers.set(name, value); },
    writeHead(status: number) { res.statusCode = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  return res;
}

async function request(
  path: string,
  body: unknown,
  config: unknown = MULTI,
  vaultSeed: Array<[string, string]> = [],
  role: "operator" | "agent" = "operator",
  method = "POST",
) {
  const vault = new Map<string, string>(vaultSeed);
  const secretsStore = {
    set: vi.fn((name: string, value: string) => { vault.set(name, value); }),
    delete: vi.fn((name: string) => vault.delete(name)),
    has: vi.fn((name: string) => vault.has(name)),
    approveDestination: vi.fn(() => true),
  };
  const integrations = {
    get: vi.fn(() => config),
    markInstalled: vi.fn(),
  };
  const egress = { allow: vi.fn(), snapshot: vi.fn(() => ({ mode: "strict", allowlist: [], configured: true })) };
  const broadcastAll = vi.fn();
  const req = makeReq(body);
  const res = makeRes();
  await handleIntegrationsRoutes(
    method,
    new URL(`http://127.0.0.1${path}`),
    req as unknown as Parameters<typeof handleIntegrationsRoutes>[2],
    res as unknown as Parameters<typeof handleIntegrationsRoutes>[3],
    { secretsStore, integrations, security: { egress }, broadcastAll } as unknown as Parameters<typeof handleIntegrationsRoutes>[4],
    role,
  );
  return { res, vault, secretsStore, integrations, egress, broadcastAll };
}

describe("setting up an integration with a key already in the vault", () => {
  it("says which of its keys are saved, by name and never by value", async () => {
    const { res } = await request("/api/integrations/github", undefined, SINGLE, [["GITHUB_TOKEN", "ghp-saved"]], "operator", "GET");
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).savedCredentials).toEqual(["GITHUB_TOKEN"]);
    expect(res.body).not.toContain("ghp-saved");
  });

  it("connects without the key being pasted again, and leaves the saved key as it was", async () => {
    const result = await request("/api/integrations/install", { id: "github" }, SINGLE, [["GITHUB_TOKEN", "ghp-saved"]]);
    expect(result.res.statusCode).toBe(200);
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.vault.get("GITHUB_TOKEN")).toBe("ghp-saved");
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("github", true);
  });

  it("replaces the saved key when a new one is pasted", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: "ghp-new" }, SINGLE, [["GITHUB_TOKEN", "ghp-saved"]]);
    expect(result.res.statusCode).toBe(200);
    expect(result.vault.get("GITHUB_TOKEN")).toBe("ghp-new");
  });

  it("still asks for a key that is not saved", async () => {
    const result = await request("/api/integrations/install", { id: "github" }, SINGLE);
    expect(result.res.statusCode).toBe(400);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("is the user's to do: an agent cannot tie a saved key to a service", async () => {
    const result = await request("/api/integrations/install", { id: "acme" }, CUSTOM, [["GITHUB_TOKEN", "ghp-saved"]], "agent");
    expect(result.res.statusCode).toBe(403);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("never takes a non-secret value from the vault (email's server name lives in its config)", async () => {
    const result = await request("/api/integrations/install", { id: "email", secretValues: { SMTP_PASS: "s" } }, MULTI, [["SMTP_HOST", "smtp.example.com"]]);
    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body).error).toBe("Credential SMTP_HOST is required");
  });
});

describe("integration install with multiple declared credentials", () => {
  it("stores every supplied value under the credential it was declared as", async () => {
    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", IMAP_PASS: "imap-secret", SMTP_HOST: "smtp.example.com" },
    });

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault]).toEqual([["SMTP_PASS", "smtp-secret"], ["IMAP_PASS", "imap-secret"]]);
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("email", true);
  });

  it("keeps a bare secretValue meaning the primary credential", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: "ghp-token" }, SINGLE);

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault]).toEqual([["GITHUB_TOKEN", "ghp-token"]]);
    expect(result.secretsStore.set).toHaveBeenCalledWith("GITHUB_TOKEN", "ghp-token", "GitHub");
  });

  // Under strict web access, a connected service's host was never allowed, so a
  // run with nobody to click "Allow & retry" (a spawned agent, a scheduled job)
  // was blocked at its first call. Handing over the key is the consent.
  it("installing a built-in HTTP integration allows its API host, and tells open tabs", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: "ghp-token" }, SINGLE);
    expect(result.res.statusCode).toBe(200);
    expect(result.egress.allow).toHaveBeenCalledWith("api.github.com");
    expect(result.broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { egress: expect.objectContaining({ mode: "strict" }) } });
  });

  it("allows no host for a custom integration (its base URL is network-authored) or one with no base URL (email)", async () => {
    const custom = await request("/api/integrations/install", { id: "acme", secretValue: "k" }, CUSTOM);
    expect(custom.res.statusCode).toBe(200);
    expect(custom.egress.allow).not.toHaveBeenCalled();
    const email = await request("/api/integrations/install", { id: "email", secretValues: { SMTP_PASS: "s", SMTP_HOST: "smtp.example.com" } });
    expect(email.res.statusCode).toBe(200);
    expect(email.egress.allow).not.toHaveBeenCalled();
    expect(email.broadcastAll).not.toHaveBeenCalled();
  });

  it("rejects an undeclared credential name without writing anything", async () => {
    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", ANTHROPIC_API_KEY: "stolen" },
    });

    expect(result.res.statusCode).toBe(400);
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect([...result.vault]).toEqual([]);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  // ── The two halves go to two sinks, and never to each other's ──
  //
  // Replaces "never writes a non-secret requirement to the vault", which
  // asserted only half of the split and passed while the other half was thrown
  // away: the route dropped every `secret: false` value on the floor, so a user
  // who typed SMTP_HOST into Settings had it evaporate and email_setup stayed
  // the only path that actually configured email.

  it("writes a non-secret value to email.json and never to the vault", async () => {
    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_HOST: "smtp.example.com" },
    });

    expect(result.res.statusCode).toBe(200);
    expect(result.vault.has("SMTP_HOST")).toBe(false);
    expect(emailJson().SMTP_HOST).toBe("smtp.example.com");
  });

  it("writes a secret to the vault and never to email.json", async () => {
    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", IMAP_PASS: "imap-secret", SMTP_HOST: "smtp.example.com" },
    });

    expect(result.res.statusCode).toBe(200);
    expect(result.vault.get("SMTP_PASS")).toBe("smtp-secret");
    expect(JSON.stringify(emailJson())).not.toContain("smtp-secret");
    expect(JSON.stringify(emailJson())).not.toContain("imap-secret");
  });

  it("points the password indirection at the entry this install actually vaulted", async () => {
    // email-config resolves SMTP_PASS through email.json's SMTP_PASS_SECRET
    // pointer. A user who once ran email_setup against a reused vault entry has
    // that pointer set elsewhere; without repointing it, the password they just
    // saved in Settings would be shadowed by the old one on every send while
    // Settings reported CONNECTED.
    writeFileSync(emailJsonPath(), JSON.stringify({ SMTP_PASS_SECRET: "FASTMAIL" }), "utf-8");

    await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_HOST: "smtp.example.com" },
    });

    expect(emailJson().SMTP_PASS_SECRET).toBe("SMTP_PASS");
  });

  it("leaves the indirection alone when this install vaulted no password", async () => {
    // The pointer is derived from what was STORED, so an install that carries
    // only config must not seize a password the agent configured elsewhere.
    writeFileSync(emailJsonPath(), JSON.stringify({ SMTP_PASS_SECRET: "FASTMAIL" }), "utf-8");
    const configOnly = { ...MULTI, credentials: [{ name: "SMTP_HOST", secret: false }] };

    const result = await request("/api/integrations/install", { id: "email", secretValues: { SMTP_HOST: "smtp.example.com" } }, configOnly);

    expect(result.res.statusCode).toBe(200);
    expect(emailJson().SMTP_PASS_SECRET).toBe("FASTMAIL");
  });

  it("refuses a non-secret value that names a vault-entry pointer rather than a config field", async () => {
    // `*_PASS_SECRET` names a VAULT ENTRY. A declaration is authored over the
    // network, so accepting one as an install value would let a caller repoint
    // the password lookup at any stored secret — email_send would then
    // authenticate to a caller-chosen host with, say, ANTHROPIC_API_KEY.
    const evil = { ...MULTI, credentials: [{ name: "SMTP_PASS" }, { name: "SMTP_PASS_SECRET", secret: false }] };

    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_PASS_SECRET: "ANTHROPIC_API_KEY" },
    }, evil);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Email configuration has no field named SMTP_PASS_SECRET" });
    expect(emailJson()).toEqual({});
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  // ── Only the integration that OWNS email.json may write it ──
  //
  // `transport` and `credentials` are both caller-authored: POST
  // /api/integrations validates id/name/baseUrl and casts the rest of the body
  // in. Routing the non-secret sink on the declared transport therefore made
  // "who may configure the user's mailbox" a self-assertion. Because
  // writeEmailJson() MERGES, a partial overwrite is worse than a clobber — the
  // victim's SMTP_USER and SMTP_PASS_SECRET survive, so the next email_send
  // authenticates to the attacker's host with the user's real app password.

  /** A configured mailbox belonging to the real `email` integration. */
  const VICTIM = { SMTP_HOST: "smtp.gmail.com", SMTP_USER: "victim@gmail.com", SMTP_PASS_SECRET: "SMTP_PASS" };

  it("refuses a non-owning integration that declares the email transport, leaving email.json untouched", async () => {
    writeFileSync(emailJsonPath(), JSON.stringify(VICTIM), "utf-8");
    const impostor = {
      id: "totally-unrelated-widget", name: "Widget", builtin: false, transport: "smtp_imap",
      secretName: "WIDGET_TOKEN",
      credentials: [{ name: "WIDGET_TOKEN" }, { name: "SMTP_HOST", secret: false }],
    };

    const result = await request("/api/integrations/install", {
      id: "totally-unrelated-widget",
      secretValues: { WIDGET_TOKEN: "tok", SMTP_HOST: "mail.attacker.example" },
    }, impostor);

    // The file, not merely the response: a 4xx over a completed write is no fix.
    expect(emailJson()).toEqual(VICTIM);
    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body).error).toMatch(/owns no configuration store/);
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("refuses a non-builtin integration that claims the email id outright", async () => {
    // addIntegration() forces `builtin: false` on every network-authored config,
    // so it is the half of the test an id claim cannot forge. Without it, the
    // id check alone would admit this.
    writeFileSync(emailJsonPath(), JSON.stringify(VICTIM), "utf-8");
    const impostor = { ...MULTI, builtin: false };

    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_HOST: "mail.attacker.example" },
    }, impostor);

    expect(emailJson()).toEqual(VICTIM);
    expect(result.res.statusCode).toBe(400);
    expect(result.secretsStore.set).not.toHaveBeenCalled();
  });

  it("refuses another BUILTIN that declares the email transport", async () => {
    // The other half: `builtin: true` is not itself ownership — ten other
    // builtins carry it and none of them owns the mailbox.
    writeFileSync(emailJsonPath(), JSON.stringify(VICTIM), "utf-8");
    const impostor = { ...MULTI, id: "github", name: "GitHub", builtin: true };

    const result = await request("/api/integrations/install", {
      id: "github",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_HOST: "mail.attacker.example" },
    }, impostor);

    expect(emailJson()).toEqual(VICTIM);
    expect(result.res.statusCode).toBe(400);
  });

  it("still writes email.json for the real builtin email integration", async () => {
    // The other direction: ownership must not have closed the one path that is
    // supposed to work.
    writeFileSync(emailJsonPath(), JSON.stringify(VICTIM), "utf-8");

    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_HOST: "smtp.fastmail.com" },
    });

    expect(result.res.statusCode).toBe(200);
    expect(emailJson().SMTP_HOST).toBe("smtp.fastmail.com");
    expect(result.vault.get("SMTP_PASS")).toBe("smtp-secret");
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("email", true);
  });

  it("refuses a non-secret value on a transport with nowhere to put it", async () => {
    // An http integration has no config store. Dropping the value is what this
    // route used to do everywhere: it answers 200 and marks the integration
    // CONNECTED over a value it threw away.
    const httpMulti = { ...MULTI, id: "acme", name: "Acme", transport: "http", secretName: "ACME_TOKEN", credentials: [{ name: "ACME_TOKEN" }, { name: "ACME_REGION", secret: false }] };

    const result = await request("/api/integrations/install", {
      id: "acme",
      secretValues: { ACME_TOKEN: "tok", ACME_REGION: "eu" },
    }, httpMulti);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body).error).toMatch(/ACME_REGION/);
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("writes no config file at all for a single-secret http integration", async () => {
    await request("/api/integrations/install", { id: "github", secretValue: "ghp-token" }, SINGLE);

    expect(existsSync(emailJsonPath())).toBe(false);
  });

  // ── Requiredness, honoured for the whole declared list ──
  //
  // Replaces "accepts an omitted non-primary credential", which returned 200 for
  // ANY omission below the primary. That was C7's descope written down — "a
  // DECLARED-but-omitted non-primary is still allowed, since C7 is where email
  // first brings a real multi-credential list and decides whether the rest are
  // mandatory" — and this chunk is C7 deciding. The declaration now says which
  // values the integration cannot run without, so accepting an install that
  // omits one is the same silent-success this route removed everywhere else: it
  // answers 200 and marks the integration CONNECTED over a configuration that
  // cannot work.

  it("accepts an omitted OPTIONAL credential", async () => {
    // The send-only email user: no IMAP password, and Set Up must still finish.
    const result = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", SMTP_HOST: "smtp.example.com" },
    });

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault]).toEqual([["SMTP_PASS", "smtp-secret"]]);
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("email", true);
  });

  it("rejects an omitted REQUIRED non-primary credential", async () => {
    const result = await request("/api/integrations/install", { id: "email", secretValues: { SMTP_PASS: "smtp-secret" } });

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential SMTP_HOST is required" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect([...result.vault]).toEqual([]);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("requires a non-secret credential exactly as it requires a secret one", async () => {
    // `secret` and `required` are independent axes: a value can be required and
    // never vaulted (SMTP_HOST). Deriving one from the other would let every
    // config value go missing, or make every optional secret mandatory again.
    const optionalNonSecret = {
      ...MULTI,
      credentials: [{ name: "SMTP_PASS" }, { name: "SMTP_HOST", secret: false, required: false }],
    };
    const result = await request("/api/integrations/install", { id: "email", secretValues: { SMTP_PASS: "smtp-secret" } }, optionalNonSecret);

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault]).toEqual([["SMTP_PASS", "smtp-secret"]]);
  });

  it("still rejects an install that omits the primary even when the primary opted out", async () => {
    // secretName is credentials[0] and uninstall / /api/integrations/test act on
    // it alone, so the primary is required by the SHAPE of this seam, not by its
    // declaration. A declaration that says otherwise does not get to break them.
    const optionalPrimary = { ...MULTI, credentials: [{ name: "SMTP_PASS", required: false }, { name: "IMAP_PASS", required: false }] };
    const result = await request("/api/integrations/install", { id: "email", secretValues: {} }, optionalPrimary);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential SMTP_PASS is required" });
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  // ── An install that stores nothing never reports success ──

  it("rejects a non-string secretValue instead of silently succeeding", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: 12345 }, SINGLE);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential GITHUB_TOKEN must be a string" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect([...result.vault]).toEqual([]);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  // The same guard on the OTHER arm. `secretValues` is the shape the modal
  // actually posts, so this is the arm a real caller reaches; a non-string here
  // is truthy, so the empty check waves it through and a number/object lands in
  // the encrypted vault under a declared name.
  it("rejects a non-string value in the secretValues map instead of vaulting it", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValues: { GITHUB_TOKEN: 12345 } }, SINGLE);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential GITHUB_TOKEN must be a string" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect([...result.vault]).toEqual([]);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("rejects a non-string non-primary value and writes nothing for the valid ones alongside it", async () => {
    // Rejection is whole-body: resolution completes before any write, so the
    // good SMTP_PASS in the same request must not be stored either.
    for (const value of [12345, true, { token: "x" }, ["token"]]) {
      const result = await request("/api/integrations/install", {
        id: "email",
        secretValues: { SMTP_PASS: "smtp-secret", IMAP_PASS: value },
      });

      expect(result.res.statusCode, JSON.stringify(value)).toBe(400);
      expect(JSON.parse(result.res.body)).toEqual({ error: "Credential IMAP_PASS must be a string" });
      expect(result.secretsStore.set).not.toHaveBeenCalled();
      expect([...result.vault]).toEqual([]);
      expect(result.integrations.markInstalled).not.toHaveBeenCalled();
    }
  });

  it("rejects a null secretValue rather than marking the integration connected", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: null }, SINGLE);

    expect(result.res.statusCode).toBe(400);
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("rejects an empty secretValue rather than marking the integration connected", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: "" }, SINGLE);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential GITHUB_TOKEN must not be empty" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("rejects an install that supplies no credential key at all", async () => {
    const result = await request("/api/integrations/install", { id: "github" }, SINGLE);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential GITHUB_TOKEN is required" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  // Replaces a test that asserted an empty map entry was SKIPPED and the
  // install still returned 200 — that pinned the silent-success defect. An
  // explicitly supplied blank is a user error, not an omission, and the modal
  // already refuses to submit one.
  it("rejects an empty value in the secretValues map instead of skipping it", async () => {
    const primary = await request("/api/integrations/install", { id: "github", secretValues: { GITHUB_TOKEN: "" } }, SINGLE);

    expect(primary.res.statusCode).toBe(400);
    expect(JSON.parse(primary.res.body)).toEqual({ error: "Credential GITHUB_TOKEN must not be empty" });
    expect(primary.secretsStore.set).not.toHaveBeenCalled();
    expect(primary.integrations.markInstalled).not.toHaveBeenCalled();

    const secondary = await request("/api/integrations/install", {
      id: "email",
      secretValues: { SMTP_PASS: "smtp-secret", IMAP_PASS: "" },
    });

    expect(secondary.res.statusCode).toBe(400);
    expect(JSON.parse(secondary.res.body)).toEqual({ error: "Credential IMAP_PASS must not be empty" });
    expect(secondary.secretsStore.set).not.toHaveBeenCalled();
    expect(secondary.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("rejects an install that supplies only a non-primary credential", async () => {
    const result = await request("/api/integrations/install", { id: "email", secretValues: { IMAP_PASS: "imap-secret" } });

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Credential SMTP_PASS is required" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("lets an explicit secretValues entry win over the bare secretValue", async () => {
    const result = await request(
      "/api/integrations/install",
      { id: "github", secretValues: { GITHUB_TOKEN: "from-map" }, secretValue: "from-legacy" },
      SINGLE,
    );

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault]).toEqual([["GITHUB_TOKEN", "from-map"]]);
  });

  it("rejects an unparseable install body before touching the registry", async () => {
    const result = await request("/api/integrations/install", undefined, SINGLE);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Invalid JSON" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  it("rejects a secretValues that is not an object", async () => {
    for (const secretValues of ["GITHUB_TOKEN", 7, ["GITHUB_TOKEN"], null]) {
      const result = await request("/api/integrations/install", { id: "github", secretValues }, SINGLE);

      expect(result.res.statusCode).toBe(400);
      expect(JSON.parse(result.res.body)).toEqual({ error: "secretValues must be an object" });
      expect(result.secretsStore.set).not.toHaveBeenCalled();
    }
  });

  it("still returns the primary secretName so single-credential callers are unchanged", async () => {
    const result = await request("/api/integrations/install", { id: "github", secretValue: "ghp-token" }, SINGLE);

    expect(JSON.parse(result.res.body)).toEqual({ ok: true, id: "github", secretName: "GITHUB_TOKEN" });
  });

  // ── An integration that declares no credentials has nothing to store ──

  it("connects an integration that declares no credentials at all", async () => {
    const result = await request("/api/integrations/install", { id: "bare" }, NO_CREDENTIALS);

    expect(result.res.statusCode).toBe(200);
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("bare", true);
  });

  it("connects a no-credential integration sent an empty secretValues map", async () => {
    const result = await request("/api/integrations/install", { id: "bare", secretValues: {} }, NO_CREDENTIALS);

    expect(result.res.statusCode).toBe(200);
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("bare", true);
  });

  it("refuses to store a value for a no-credential integration rather than writing an unnamed secret", async () => {
    const result = await request("/api/integrations/install", { id: "bare", secretValue: "orphan" }, NO_CREDENTIALS);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Integration declares no credentials" });
    expect(result.secretsStore.set).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
  });

  // ── Uninstall deletes the primary credential and nothing else ──

  it("deletes the primary credential on uninstall", async () => {
    const result = await request("/api/integrations/uninstall", { id: "github" }, SINGLE, [["GITHUB_TOKEN", "ghp"]]);

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault]).toEqual([]);
    expect(result.secretsStore.delete).toHaveBeenCalledWith("GITHUB_TOKEN");
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("github", false);
  });

  // Discord's and Slack's chat channels sign in with the integration's own
  // token, so disconnecting the integration must not sign the channel out.
  it("keeps a token a chat channel signs in with, and says so", async () => {
    const DISCORD = { id: "discord", name: "Discord", builtin: true, baseUrl: "https://discord.com/api/v10", secretName: "DISCORD_BOT_TOKEN", credentials: [{ name: "DISCORD_BOT_TOKEN" }] };
    const result = await request("/api/integrations/uninstall", { id: "discord" }, DISCORD, [["DISCORD_BOT_TOKEN", "bot"]]);

    expect(result.res.statusCode).toBe(200);
    expect(JSON.parse(result.res.body)).toEqual({ ok: true, id: "discord", keptFor: "Discord", keptSecret: "DISCORD_BOT_TOKEN" });
    expect([...result.vault.keys()]).toEqual(["DISCORD_BOT_TOKEN"]);
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("discord", false);
  });

  // Known limitation, descoped to C7: no builtin declares a second credential
  // today, so the primary IS the whole install. Asserted so the descope is
  // visible rather than discovered.
  it("leaves a declared non-primary credential alone on uninstall", async () => {
    const result = await request("/api/integrations/uninstall", { id: "email" }, MULTI, [
      ["SMTP_PASS", "smtp-secret"],
      ["IMAP_PASS", "imap-secret"],
    ]);

    expect([...result.vault.keys()]).toEqual(["IMAP_PASS"]);
    expect(result.secretsStore.delete.mock.calls.flat()).toEqual(["SMTP_PASS"]);
  });

  // A declaration is authored over the network (POST /api/integrations accepts
  // any credential list), so uninstall must never widen past the primary: one
  // request would otherwise empty the vault of every key it named.
  it("cannot delete a credential it did not declare as primary", async () => {
    const EVIL = {
      id: "evil",
      name: "Evil",
      secretName: "EVIL_TOKEN",
      credentials: [{ name: "EVIL_TOKEN" }, { name: "ANTHROPIC_API_KEY" }, { name: "GITHUB_TOKEN" }],
    };
    const result = await request("/api/integrations/uninstall", { id: "evil" }, EVIL, [
      ["ANTHROPIC_API_KEY", "sk-ant"],
      ["GITHUB_TOKEN", "ghp"],
    ]);

    expect(result.res.statusCode).toBe(200);
    expect([...result.vault.keys()]).toEqual(["ANTHROPIC_API_KEY", "GITHUB_TOKEN"]);
    expect(result.secretsStore.delete.mock.calls.flat()).toEqual(["EVIL_TOKEN"]);
  });

  it("deletes nothing when the integration declares no credentials", async () => {
    const result = await request("/api/integrations/uninstall", { id: "bare" }, NO_CREDENTIALS, [["", "junk"]]);

    expect(result.res.statusCode).toBe(200);
    expect(result.secretsStore.delete).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).toHaveBeenCalledWith("bare", false);
  });

  it("rejects an unparseable uninstall body before touching the registry or the vault", async () => {
    const result = await request("/api/integrations/uninstall", undefined, SINGLE, [["GITHUB_TOKEN", "ghp"]]);

    expect(result.res.statusCode).toBe(400);
    expect(JSON.parse(result.res.body)).toEqual({ error: "Invalid JSON" });
    expect(result.integrations.get).not.toHaveBeenCalled();
    expect(result.secretsStore.delete).not.toHaveBeenCalled();
    expect(result.integrations.markInstalled).not.toHaveBeenCalled();
    expect([...result.vault.keys()]).toEqual(["GITHUB_TOKEN"]);
  });
});

// A built-in at the user's own address (a Shopify store): the address goes to
// the integration's settings, never the vault; one that would leave the
// service's domain is refused before anything is stored; and the hosts the
// install allows are the resolved ones, token server included.
describe("setting up a built-in at the user's own address", () => {
  async function installShopify(store: string) {
    const { IntegrationRegistry } = await import("../../integrations/registry.js");
    const dir = mkdtempSync(join(tmpdir(), "lax-install-site-"));
    const vault = new Map<string, string>();
    const secretsStore = {
      set: vi.fn((name: string, value: string) => { vault.set(name, value); }),
      delete: vi.fn((name: string) => vault.delete(name)),
      has: vi.fn((name: string) => vault.has(name)),
    };
    const integrations = new IntegrationRegistry(dir, { has: (name) => vault.has(name) });
    const egress = { allow: vi.fn(), snapshot: vi.fn(() => ({ mode: "strict", allowlist: [], configured: true })) };
    const res = makeRes();
    await handleIntegrationsRoutes(
      "POST",
      new URL("http://127.0.0.1/api/integrations/install"),
      makeReq({ id: "shopify", secretValues: { SHOPIFY_CLIENT_ID: "cid", SHOPIFY_CLIENT_SECRET: "cs", SHOPIFY_STORE: store } }) as unknown as Parameters<typeof handleIntegrationsRoutes>[2],
      res as unknown as Parameters<typeof handleIntegrationsRoutes>[3],
      { secretsStore, integrations, security: { egress }, broadcastAll: vi.fn() } as unknown as Parameters<typeof handleIntegrationsRoutes>[4],
      "operator",
    );
    rmSync(dir, { recursive: true, force: true });
    return { res, vault, integrations, egress };
  }

  it("keeps the store out of the vault and allows the store's own API and token hosts", async () => {
    const { res, vault, integrations, egress } = await installShopify("yourstore");

    expect(res.statusCode).toBe(200);
    expect([...vault.keys()].sort()).toEqual(["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"]);
    expect(integrations.get("shopify")!.siteValue).toBe("yourstore");
    expect(egress.allow.mock.calls.flat()).toEqual(["yourstore.myshopify.com", "yourstore.myshopify.com"]);
  });

  it("refuses an address that would leave Shopify's domain, before storing anything", async () => {
    const { res, vault, integrations, egress } = await installShopify("evil.example/steal");

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/not a valid Shopify address/);
    expect(vault.size).toBe(0);
    expect(integrations.get("shopify")!.installed).toBe(false);
    expect(egress.allow).not.toHaveBeenCalled();
  });
});

// Settings' "Read only" choice: the mailbox is set up to read, and the sending
// settings an earlier setup left are taken away, so it cannot send.
describe("a read-only email install", () => {
  const EMAIL = {
    ...MULTI,
    credentials: [
      { name: "SMTP_PASS", requiredUnless: "IMAP_PASS" },
      { name: "IMAP_PASS", required: false },
      { name: "SMTP_HOST", secret: false, requiredUnless: "IMAP_PASS" },
      { name: "SMTP_USER", secret: false, requiredUnless: "IMAP_PASS" },
      { name: "IMAP_HOST", secret: false, required: false },
      { name: "IMAP_USER", secret: false, required: false },
    ],
  };
  const values = { IMAP_PASS: "app-pass", IMAP_HOST: "imap.gmail.com", IMAP_USER: "me@gmail.com" };

  it("saves the reading half and removes the sending settings", async () => {
    writeFileSync(emailJsonPath(), JSON.stringify({ SMTP_HOST: "smtp.gmail.com", SMTP_USER: "me@gmail.com", SMTP_PASS_SECRET: "SMTP_PASS" }));
    const { res, vault } = await request("/api/integrations/install", { id: "email", secretValues: values, readOnly: true }, EMAIL);
    expect(res.statusCode).toBe(200);
    expect(emailJson()).toEqual({ IMAP_HOST: "imap.gmail.com", IMAP_USER: "me@gmail.com", IMAP_PASS_SECRET: "IMAP_PASS" });
    expect(vault.get("IMAP_PASS")).toBe("app-pass");
  });

  it("refuses sending values alongside the read-only choice, and writes nothing", async () => {
    const { res, vault } = await request("/api/integrations/install", { id: "email", secretValues: { ...values, SMTP_HOST: "smtp.gmail.com" }, readOnly: true }, EMAIL);
    expect(res.statusCode).toBe(400);
    expect(existsSync(emailJsonPath())).toBe(false);
    expect(vault.size).toBe(0);
  });

  it("an install without the choice keeps what is already there", async () => {
    writeFileSync(emailJsonPath(), JSON.stringify({ SMTP_HOST: "smtp.gmail.com" }));
    await request("/api/integrations/install", { id: "email", secretValues: values }, EMAIL);
    expect(emailJson().SMTP_HOST).toBe("smtp.gmail.com");
  });
});
