// A service whose token carries only the scopes picked when it is made answers
// 403 to everything else, so the setup steps must name every scope the
// connector's calls and its check need.
import { describe, it, expect } from "vitest";
import * as workTools from "./work-tools.js";

/** The scope each call needs, by "METHOD path" (null: any valid token), or
 *  "whole account" for a service whose token has no scopes to pick. */
const SCOPES: Record<string, Record<string, string | null> | "whole account"> = {
  airtable: {
    "GET /meta/whoami": null,
    "GET /meta/bases": "schema.bases:read",
    "GET /meta/bases/{baseId}/tables": "schema.bases:read",
    "GET /{baseId}/{tableIdOrName}": "data.records:read",
    "POST /{baseId}/{tableIdOrName}": "data.records:write",
    "PATCH /{baseId}/{tableIdOrName}": "data.records:write",
  },
  calendly: {
    "GET /users/me": "users:read",
    "GET /event_types": "event_types:read",
    "GET /scheduled_events": "scheduled_events:read",
    "GET /scheduled_events/{uuid}/invitees": "scheduled_events:read",
  },
  todoist: "whole account",
  trello: "whole account",
  asana: "whole account",
  clickup: "whole account",
};

describe("every work connector's setup steps", () => {
  it.each(Object.values(workTools).map((d) => [d.id, d] as const))("%s names each scope its check and its calls need", (id, d) => {
    const scopes = SCOPES[id];
    expect(scopes, `say in SCOPES which scopes ${id}'s token needs`).toBeDefined();
    if (scopes === "whole account") return;
    const calls = [`${d.check!.body ? "POST" : "GET"} ${d.check!.path}`, ...d.endpoints.map((e) => `${e.method} ${e.path}`)];
    expect(calls.filter((call) => !(call in scopes)), "calls with no scope on record").toEqual([]);
    const needed = [...new Set(calls.map((call) => scopes[call]))].filter((scope) => scope !== null);
    // Whole names: "events:read" inside "scheduled_events:read" is not itself named.
    const namedInSteps: string[] = d.authInstructions.match(/[\w.]+:\w+/g) ?? [];
    expect(needed.filter((scope) => !namedInSteps.includes(scope)), "scopes the steps leave out").toEqual([]);
  });

  it("sends a Calendly user to where tokens are made, and to the older page if their account has no Developer menu", () => {
    const steps = workTools.calendlyIntegration.authInstructions;
    expect(steps).toContain("Developer → Personal access tokens");
    expect(steps).toContain("calendly.com/integrations");
  });
});
