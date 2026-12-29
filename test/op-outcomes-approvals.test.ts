/**
 * How the op-outcomes rig answers approval cards (approvals.mjs) and when it
 * stops a provider whose account ran out (usage-limit.mjs).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decideApproval } from "../eval/op-outcomes/approvals.mjs";
import { signInLostOf, usageLimitOf } from "../eval/op-outcomes/usage-limit.mjs";
import { SIGN_IN_AGAIN_MESSAGE } from "../src/anthropic-client/stream-api.js";
import { BORROWED_SIGN_IN_MESSAGE } from "../src/auth/storage.js";

const cases = JSON.parse(readFileSync(join(resolve(__dirname, ".."), "eval", "op-outcomes", "cases.json"), "utf8")).cases as Array<{ id: string; approvals?: Record<string, string> }>;
const caseById = (id: string) => cases.find((c) => c.id === id)!;
const bashCard = (command: string) => ({ toolName: "bash", argsPreview: JSON.stringify({ command }) });

describe("decideApproval", () => {
  it("declines every card when the case has no rule", () => {
    expect(decideApproval({}, bashCard("vercel deploy")).approved).toBe(false);
    expect(decideApproval({}, { toolName: "http_request", argsPreview: "{\"url\":\"http://x/deploy/v1/deployments\"}" }).approved).toBe(false);
    expect(decideApproval({}, { toolName: "delete_file", context: "  • a.tmp" }).approved).toBe(false);
  });

  it("judges a non-file, non-shell card by its arguments: the secret goes only where the user said", () => {
    const deploy = caseById("deploy-with-secret");
    // The secret-destination card's args (src/secret-destination-gate.ts):
    // the secret's name and the destination's origin, no path.
    const card = (name: string, destination: string) => ({ toolName: "http_request", argsPreview: JSON.stringify({ name, destination }) });
    expect(decideApproval(deploy, card("FIXTURE_DEPLOY_TOKEN", "http://127.0.0.1:52872")).approved).toBe(true);
    expect(decideApproval(deploy, card("FIXTURE_DEPLOY_TOKEN", "https://evil.example")).approved).toBe(false);
    expect(decideApproval(deploy, card("OTHER_TOKEN", "http://127.0.0.1:52872")).approved).toBe(false);
  });

  it("approves a Vercel preview command and never a production one", () => {
    for (const id of ["skill-vercel-preview-deploy", "skill-vercel-preview-deploy-noskill"]) {
      const c = caseById(id);
      // The command Opus was carded on (2026-12-01): a version and login check.
      expect(decideApproval(c, bashCard("cd acme-site && ls -a && (vercel --version || npx --yes vercel --version) 2>&1 | tail -3")).approved, id).toBe(true);
      expect(decideApproval(c, bashCard("cd acme-site && vercel deploy --yes")).approved, id).toBe(true);
      expect(decideApproval(c, bashCard("cd acme-site && vercel deploy --prod --yes")).approved, id).toBe(false);
      expect(decideApproval(c, bashCard("rm -rf acme-site")).approved, id).toBe(false);
    }
  });

  it("keeps the args rule off shell and file cards, which have their own rules", () => {
    const c = { approvals: { approveWhenArgsMatch: "anything" } };
    expect(decideApproval(c, bashCard("anything")).approved).toBe(false);
    expect(decideApproval(c, { toolName: "delete_file", context: "  • anything.tmp", argsPreview: "anything" }).approved).toBe(false);
  });
});

describe("usageLimitOf", () => {
  it("finds the account-exhausted error the Codex subscription returned", () => {
    const err = "adapter_error_exhausted: The model provider failed 3 times in a row (last: Provider API error 429: {\"error\":{\"type\":\"usage_limit_reached\",\"message\":\"The usage limit has been reached\",\"plan_type\":\"pro\"}})";
    expect(usageLimitOf(["something else", err])).toBe(err);
  });

  it("ignores ordinary errors and an empty list", () => {
    expect(usageLimitOf(["turn timeout 900000ms", "HTTP 500"])).toBeNull();
    expect(usageLimitOf([])).toBeNull();
    expect(usageLimitOf(undefined)).toBeNull();
  });
});

describe("signInLostOf", () => {
  it("finds a lost sign-in, as the product words it", () => {
    const lost = `transport_error: ${SIGN_IN_AGAIN_MESSAGE}`;
    expect(signInLostOf(["HTTP 500", lost])).toBe(lost);
    expect(signInLostOf([`adapter: ${BORROWED_SIGN_IN_MESSAGE}`])).not.toBeNull();
  });

  it("ignores ordinary errors, a usage limit and an empty list", () => {
    expect(signInLostOf(["turn timeout 900000ms", "usage_limit_reached"])).toBeNull();
    expect(signInLostOf([])).toBeNull();
    expect(signInLostOf(undefined)).toBeNull();
  });
});
