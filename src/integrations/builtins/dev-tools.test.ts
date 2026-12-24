// A token that carries chosen permissions reaches only what was ticked when it
// was made: the vendor answers 403 to the rest, and Test fails for a token made
// by following the steps. So the steps name every permission the declared calls
// and the check need, and the choice that makes those permissions selectable.
import { describe, expect, it } from "vitest";
import * as devTools from "./dev-tools.js";

interface TokenRecord {
  /** The access level picked for each permission, as the vendor's form labels it. */
  access: string;
  /** What each declared call needs, by "METHOD path". */
  calls: Record<string, string>;
  /** What the check needs. */
  check: string;
  /** The earlier choice in the form without which some of these are not offered. */
  offeredUnder?: { field: string; choice: string };
}

/** Connectors whose permissions were read from the vendor. */
const ON_RECORD: Record<string, TokenRecord> = {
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
};

/** Not yet compared with the vendor: nothing here says their steps are right. */
const NOT_YET_ON_RECORD = ["gitlab", "linear", "atlassian", "sentry", "vercel", "netlify", "cloudflare"];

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
      const needed = [...new Set([...Object.values(record.calls), record.check])].sort();
      const granted = (steps[grantStep] ?? "").split(`${record.access}: `)[1]?.split(", ").sort();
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

  it("supabase's note claims no more than that token reaches", () => {
    const note = devTools.supabaseIntegration.authInstructions.split("\n\n")[1];
    expect(note).not.toMatch(/every project in your account|manages/);
    expect(note).toMatch(/all projects in the organizations you chose/);
    expect(note).toMatch(/only read/);
    expect(note).toContain("A project's own data is reached with that project's API keys, not this token.");
  });
});
