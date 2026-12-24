// The approval check the app itself uses before a saved secret goes out in a
// remote MCP server's header: the default one, over a real SecretsStore and
// its real destination ladder. The transport tests install their own yes or
// no through setSecretDestinationCheck; nothing here does.
//
// One thing is a stand-in: the loader. placeholders.ts reaches the vault with
// createRequire(...)("../secrets.js"), and there is no secrets.js beside the
// source, so under vitest that load throws. Here it is handed the real
// secrets module this file imports. How a built app resolves that load is
// not covered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loader = vi.hoisted(() => ({ loadSecretsModule: (): unknown => { throw new Error("not set"); } }));

vi.mock("node:module", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:module")>();
  const createRequire: typeof real.createRequire = (from) => {
    const realRequire = real.createRequire(from);
    if (!String(from).replaceAll("\\", "/").endsWith("/mcp-client/placeholders.ts")) return realRequire;
    return new Proxy(realRequire, {
      apply: (target, self, args: [string]) =>
        args[0] === "../secrets.js" ? loader.loadSecretsModule() : Reflect.apply(target, self, args),
    });
  };
  return { ...real, createRequire, default: { ...real, createRequire } };
});

import * as secretsModule from "../secrets.js";
import { McpSecretNeedsApproval, resolveRemoteHeadersForSend, setSecretDestinationCheck, setSecretLookup } from "./placeholders.js";

const VALUE = "made-up-7c1d4b8a6e3f9f2e";
const SERVER = "https://mcp.example.com/mcp";
const HEADERS = { Authorization: "Bearer ${secret:DOCS_TOKEN}" };

let dir: string;
let store: secretsModule.SecretsStore;
const previousStore = secretsModule.getSecretsStoreSingleton();
const useStore = (s: secretsModule.SecretsStore | null) => secretsModule.setSecretsStoreSingleton(s as secretsModule.SecretsStore);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-default-check-"));
  store = new secretsModule.SecretsStore(dir);
  useStore(store);
  loader.loadSecretsModule = () => secretsModule;
  setSecretLookup(null);
  setSecretDestinationCheck(null);
});

afterEach(() => {
  setSecretLookup(null);
  useStore(previousStore);
  store.destroy();
  rmSync(dir, { recursive: true, force: true });
});

/** The refusal, or a failure showing what would have been sent. */
function refusal(destination = SERVER): Error {
  let sent: unknown;
  try { sent = resolveRemoteHeadersForSend(HEADERS, destination); } catch (e) { return e as Error; }
  throw new Error(`expected a refusal, but these headers were resolved for sending: ${JSON.stringify(sent)}`);
}

function expectNeedsApproval(e: Error, host = "mcp.example.com"): void {
  expect(e).toBeInstanceOf(McpSecretNeedsApproval);
  expect(e).toMatchObject({ secretNames: ["DOCS_TOKEN"], host });
  expect(e.message).toBe(`needs your approval to send DOCS_TOKEN to ${host}. Approve that address for the secret in Settings → Secrets, then reconnect.`);
  expect(e.message).not.toContain(VALUE);
}

describe("a saved secret in a remote server's header, judged by the vault's own approvals", () => {
  it("is not sent while the vault's answer is ask", () => {
    store.set("DOCS_TOKEN", VALUE);
    expect(store.destinationDecision("DOCS_TOKEN", SERVER)).toBe("ask");
    expectNeedsApproval(refusal());
  });

  it("is sent once the user approves the server's address, and not after the approval is taken back", () => {
    store.set("DOCS_TOKEN", VALUE);
    store.approveDestination("DOCS_TOKEN", SERVER);
    expect(store.destinationDecision("DOCS_TOKEN", SERVER)).toBe("approved");
    const sent = resolveRemoteHeadersForSend(HEADERS, SERVER);
    expect(sent.headers).toEqual({ Authorization: `Bearer ${VALUE}` });
    expect(sent.approvedSecretValues).toEqual([VALUE]);

    store.revokeDestinationApproval("DOCS_TOKEN", SERVER);
    expectNeedsApproval(refusal());
  });

  it("is sent to the site it was saved for, and nowhere else", () => {
    store.set("DOCS_TOKEN", VALUE, { url: "https://mcp.example.com/login" });
    expect(store.destinationDecision("DOCS_TOKEN", SERVER)).toBe("origin");
    expect(resolveRemoteHeadersForSend(HEADERS, SERVER).headers).toEqual({ Authorization: `Bearer ${VALUE}` });
    expectNeedsApproval(refusal("https://mcp.other.example/mcp"), "mcp.other.example");
  });

  it("is not sent on the approval of another secret", () => {
    store.set("DOCS_TOKEN", VALUE);
    store.set("OTHER_TOKEN", "made-up-other-0123456789");
    store.approveDestination("OTHER_TOKEN", SERVER);
    const both = { ...HEADERS, "X-Other": "${secret:OTHER_TOKEN}" };
    expect(() => resolveRemoteHeadersForSend(both, SERVER)).toThrow(/^needs your approval to send DOCS_TOKEN to mcp\.example\.com\./);
  });

  it("is not sent on the approval of the session that saved it: a server serves every session", () => {
    store.set("DOCS_TOKEN", VALUE, { createdBySession: "s1" });
    expect(store.destinationDecision("DOCS_TOKEN", SERVER, { sessionId: "s1" })).toBe("session");
    expectNeedsApproval(refusal());
  });

  it("is asked about by its name and the server's address, with no session", () => {
    store.set("DOCS_TOKEN", VALUE);
    store.approveDestination("DOCS_TOKEN", SERVER);
    const asked = vi.spyOn(store, "destinationDecision");
    resolveRemoteHeadersForSend(HEADERS, SERVER);
    expect(asked.mock.calls).toEqual([["DOCS_TOKEN", SERVER]]);
  });
});

describe("with no vault to ask, a secret is not sent", () => {
  // The value comes from the lookup seam here, so only the approval check can refuse it.
  beforeEach(() => setSecretLookup(name => (name === "DOCS_TOKEN" ? VALUE : undefined)));

  it("when no store has been set up", () => {
    useStore(null);
    expectNeedsApproval(refusal());
  });

  it("when the secrets module cannot be loaded", () => {
    useStore(null);
    loader.loadSecretsModule = () => { throw new Error("Cannot find module"); };
    expectNeedsApproval(refusal());
  });
});
