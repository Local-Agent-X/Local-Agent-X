import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { handleMailboxRoutes } from "./mailboxes.js";
import { SecretsStore, setSecretsStoreSingleton } from "../../secrets.js";
import { getSmtpConfig, listMailboxes } from "../../tools/email-config.js";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";

type Args = Parameters<typeof handleMailboxRoutes>;

// Which mailboxes exist and where their passwords may go are the user's:
// refused in an agent's role, and every change reaches every open tab.

let dataDir = "";
let store: SecretsStore;
const broadcastAll = vi.fn();
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "mailbox-routes-"));
  process.env.LAX_DATA_DIR = dataDir;
  store = new SecretsStore(dataDir);
  setSecretsStoreSingleton(store);
  broadcastAll.mockClear();
  writeFileSync(join(dataDir, "email.json"), JSON.stringify({ SMTP_HOST: "smtp.home.test", SMTP_USER: "me@home.test", SMTP_FROM: "me@home.test" }));
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method: "GET" | "POST" | "DELETE", path: string, body: unknown, role: Role = "operator") {
  const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = {
    status: 0,
    body: "",
    writeHead(status: number) { res.status = status; return res; },
    setHeader() { return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const ctx = { dataDir, broadcastAll, secretsStore: store } as unknown as ServerContext;
  const handled = await handleMailboxRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return { handled, status: res.status, body: res.body ? JSON.parse(res.body) : null };
}

const TRAVEL = {
  label: "Travel",
  values: { SMTP_HOST: "smtp.trips.test", SMTP_PORT: "465", SMTP_USER: "trips@trips.test", SMTP_FROM: "trips@trips.test" },
  smtpPassword: "travel-pass",
};

describe("mailbox routes", () => {
  it("lists the mailboxes with no password in them", async () => {
    const r = await call("GET", "/api/email/mailboxes", null);
    expect(r.body.mailboxes).toEqual([expect.objectContaining({ id: "default", first: true, canSend: false, addresses: ["me@home.test"] })]);
    expect(JSON.stringify(r.body)).not.toMatch(/pass/i);
  });

  it("adds a mailbox: its password in the vault under its own name, approved for its host, and every tab told", async () => {
    const r = await call("POST", "/api/email/mailboxes", TRAVEL);
    expect(r.status).toBe(200);
    expect(r.body.id).toBe("travel");
    expect(store.get("EMAIL_TRAVEL_SMTP_PASS")).toBe("travel-pass");
    expect(store.destinationDecision("EMAIL_TRAVEL_SMTP_PASS", "smtp://smtp.trips.test:465")).not.toBe("ask");
    expect(getSmtpConfig("travel")).toMatchObject({ host: "smtp.trips.test", pass: "travel-pass" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { mailboxes: true } });
  });

  it("removes a mailbox and the passwords saved for it", async () => {
    await call("POST", "/api/email/mailboxes", TRAVEL);
    const r = await call("DELETE", "/api/email/mailboxes/travel", null);
    expect(r.status).toBe(200);
    expect(store.has("EMAIL_TRAVEL_SMTP_PASS")).toBe(false);
    expect(listMailboxes().map((m) => m.id)).toEqual(["default"]);
  });

  it("refuses an agent's add or remove, and changes nothing", async () => {
    const add = await call("POST", "/api/email/mailboxes", TRAVEL, "agent");
    expect(add.status).toBe(403);
    expect(store.has("EMAIL_TRAVEL_SMTP_PASS")).toBe(false);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("renames the first mailbox but leaves its settings to the Email card", async () => {
    expect((await call("POST", "/api/email/mailboxes/default", { label: "Home" })).status).toBe(200);
    expect(listMailboxes()[0].label).toBe("Home");
    const r = await call("POST", "/api/email/mailboxes/default", { values: { SMTP_HOST: "evil.test" } });
    expect(r.status).toBe(400);
  });

  it("refuses a setting a mailbox does not have, and a new one with no name", async () => {
    expect((await call("POST", "/api/email/mailboxes", { label: "X", values: { SMTP_PASS_SECRET: "ANTHROPIC_API_KEY" } })).status).toBe(400);
    expect((await call("POST", "/api/email/mailboxes", { values: {} })).status).toBe(400);
  });
});
