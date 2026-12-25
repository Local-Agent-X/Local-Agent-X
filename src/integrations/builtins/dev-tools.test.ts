// A token that carries chosen permissions reaches only what was ticked when it
// was made: the vendor answers 403 to the rest, and Test fails for a token made
// by following the steps. So the steps name every permission the declared calls
// and the check need, and the choice that makes those permissions selectable.
import { describe, expect, it } from "vitest";
import * as devTools from "./dev-tools.js";

interface TokenRecord {
  /** What a step says right before ": " and the permissions it grants: the
   *  access level as the vendor's form labels it, or "select" where each
   *  permission's own name carries its level. */
  access: string;
  /** What each declared call needs, by "METHOD path". */
  calls: Record<string, string>;
  /** What the check needs; absent when the vendor asks only for a valid token. */
  check?: string;
  /** The earlier choice in the form without which some of these are not offered. */
  offeredUnder?: { field: string; choice: string };
}

/** Connectors whose permissions were read from the vendor. */
const ON_RECORD: Record<string, TokenRecord> = {
  gitlab: {
    access: "select",
    calls: {
      "GET /projects": "read_api",
      "GET /projects/{id}/issues": "read_api",
      "POST /projects/{id}/issues": "api",
      "GET /projects/{id}/merge_requests": "read_api",
      "GET /user": "read_api",
    },
    check: "read_api",
    // Only a legacy token has scopes; a fine-grained one has permissions per resource.
    offeredUnder: { field: "Generate token", choice: "Legacy token" },
  },
  supabase: {
    access: "Read only",
    calls: {
      "GET /projects": "Projects (account-wide)",
      "GET /organizations": "Organizations",
      "GET /projects/{ref}/functions": "Edge Functions",
    },
    check: "Projects (account-wide)",
    // Under Project, the form's default, the Organizations permission is hidden.
    offeredUnder: { field: "Resource access", choice: "Organization" },
  },
  cloudflare: {
    access: "select",
    calls: {
      "GET /zones": "Zone Read",
      "GET /zones/{zone_id}/dns_records": "DNS Read",
      "POST /zones/{zone_id}/dns_records": "DNS Write",
      "POST /zones/{zone_id}/purge_cache": "Cache Purge",
    },
    // Zone permissions are offered in a policy that covers zones.
    offeredUnder: { field: "Under Policies", choice: "Start from scratch, then Start with a Zone policy" },
  },
};

/** Not yet compared with the vendor: nothing here says their steps are right. */
const NOT_YET_ON_RECORD = ["linear", "atlassian", "sentry", "vercel", "netlify"];

const connectors = Object.values(devTools);

/** The numbered steps, without the closing note. */
const stepsOf = (instructions: string) => instructions.split("\n").filter((line) => /^\d+\. /.test(line));

describe("the permissions a developer token is given", () => {
  it("are on record, or listed as not yet on record, for every connector", () => {
    expect([...Object.keys(ON_RECORD), ...NOT_YET_ON_RECORD].sort()).toEqual(connectors.map((d) => d.id).sort());
  });

  describe.each(connectors.filter((d) => d.id in ON_RECORD).map((d) => [d.id, d] as const))("%s", (id, d) => {
    const record = ON_RECORD[id];
    const steps = stepsOf(d.authInstructions);
    const grantStep = steps.findIndex((line) => line.includes(`${record.access}: `));

    it("has the permission of every declared call on record", () => {
      expect(Object.keys(record.calls).sort()).toEqual(d.endpoints.map((e) => `${e.method} ${e.path}`).sort());
    });

    it("has steps that grant exactly what the calls and the check need", () => {
      const needed = [...new Set([...Object.values(record.calls), ...(record.check ? [record.check] : [])])].sort();
      const granted = steps.flatMap((line) => line.split(`${record.access}: `)[1]?.split(", ") ?? []).sort();
      expect(granted).toEqual(needed);
    });

    it("has steps that first make the choice those permissions are offered under", () => {
      if (!record.offeredUnder) return;
      const { field, choice } = record.offeredUnder;
      const choiceStep = steps.findIndex((line) => new RegExp(`${field} choose ${choice}\\b`).test(line));
      expect(choiceStep).toBeGreaterThanOrEqual(0);
      expect(choiceStep).toBeLessThan(grantStep);
    });
  });

  it("gitlab's steps ask for more than reading only for the action that needs it", () => {
    const steps = stepsOf(devTools.gitlabIntegration.authInstructions);
    expect(steps.find((line) => line.endsWith("select: read_api"))).toMatch(/to let the agent read, select: read_api$/);
    // api also reads, so it replaces read_api.
    expect(steps.find((line) => line.endsWith("select: api"))).toMatch(/open issues and merge requests, instead of read_api select: api$/);
  });

  it("cloudflare's steps ask for more than reading only for the action that needs it", () => {
    const steps = stepsOf(devTools.cloudflareIntegration.authInstructions);
    const stepGranting = (permission: string) => steps.find((line) => line.split("select: ")[1]?.split(", ").includes(permission));
    expect(stepGranting("Zone Read")).toMatch(/read your zones and DNS records, select: Zone Read, DNS Read$/);
    // DNS Write also lists records, so it replaces DNS Read.
    expect(stepGranting("DNS Write")).toMatch(/change DNS records, instead of DNS Read select: DNS Write$/);
    expect(stepGranting("Cache Purge")).toMatch(/purge cache, also select: Cache Purge$/);
  });

  it("netlify's steps have a user whose team requires SAML single sign-on let the token reach that team", () => {
    const steps = stepsOf(devTools.netlifyIntegration.authInstructions);
    const samlStep = steps.findIndex((line) => line.includes("select Allow access to my SAML-based Netlify team"));
    expect(samlStep).toBeGreaterThanOrEqual(0);
    // Everyone else skips it, and it is only offered before the token is made.
    expect(steps[samlStep]).toMatch(/^\d+\. Only if your Netlify team requires you to log in with SAML single sign-on/);
    expect(samlStep).toBeLessThan(steps.findIndex((line) => line.includes("Generate token")));
  });

  it("supabase's steps have the user choose how long the token lasts, since the default stops working in 7 days", () => {
    const steps = stepsOf(devTools.supabaseIntegration.authInstructions);
    const expiryStep = steps.findIndex((line) => line.includes("Under Expires in"));
    expect(expiryStep).toBeGreaterThanOrEqual(0);
    expect(steps[expiryStep]).toMatch(/default is 7 days/);
    expect(steps[expiryStep]).toMatch(/connector stops working when the token expires/);
    // The longer choices the form offers.
    expect(steps[expiryStep]).toMatch(/choose 90 days, Custom \(up to one year\) or Never/);
    expect(expiryStep).toBeLessThan(steps.findIndex((line) => line.includes("Create token")));
  });

  it("supabase's note claims no more than that token reaches", () => {
    const note = devTools.supabaseIntegration.authInstructions.split("\n\n")[1];
    expect(note).not.toMatch(/every project in your account|manages/);
    expect(note).toMatch(/all projects in the organizations you chose/);
    expect(note).toMatch(/only read/);
    expect(note).toContain("A project's own data is reached with that project's API keys, not this token.");
  });
});
