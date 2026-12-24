// Spotify reads some write parameters only from the query: a save to the
// library sent as a JSON body is refused for having no uris. The agent is told
// an endpoint's method, path and description, never its params, so a query
// parameter has to be in the description.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spotifyIntegration } from "./spotify.js";
import { IntegrationRegistry } from "../registry.js";

/** Where Spotify reads each declared parameter of each write. A new write or
 *  parameter fails the first test until it is looked up and added here. */
const WRITE_PARAMS: Record<string, { query: string[]; body: string[] }> = {
  "PUT /me/player/play": { query: ["device_id"], body: ["context_uri", "uris"] },
  "PUT /me/player/pause": { query: [], body: [] },
  "POST /me/player/next": { query: [], body: [] },
  "PUT /me/player": { query: [], body: ["device_ids", "play"] },
  "POST /me/playlists": { query: [], body: ["description", "name", "public"] },
  "POST /playlists/{playlist_id}/items": { query: [], body: ["uris"] },
  "PUT /me/library": { query: ["uris"], body: [] },
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-spotify-integration-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** The agent's line for an endpoint, signed in with every option granted. */
function toldAbout(endpoint: string): string {
  const registry = new IntegrationRegistry(dir, { has: (name) => name === "SPOTIFY_REFRESH_TOKEN" });
  registry.markInstalled("spotify", true);
  registry.setOAuthGrant("spotify", undefined, ["playlists-write", "library-write"]);
  const line = registry.getAgentContext().split("\n").find((l) => l.startsWith(`- ${endpoint} — `));
  expect(line, endpoint).toBeDefined();
  return line!;
}

describe("Spotify's write endpoints", () => {
  it("each have every parameter's place on record", () => {
    const declared = spotifyIntegration.endpoints
      .filter((e) => e.method !== "GET")
      .map((e) => [`${e.method} ${e.path}`, Object.keys(e.params ?? {}).sort()]);
    const recorded = Object.entries(WRITE_PARAMS).map(([key, p]) => [key, [...p.query, ...p.body].sort()]);
    expect(Object.fromEntries(declared)).toEqual(Object.fromEntries(recorded));
  });

  it.each(Object.entries(WRITE_PARAMS))("%s tells the agent which parameters go in the query", (endpoint, { query, body }) => {
    const line = toldAbout(endpoint);
    for (const name of query) expect(line).toContain(`?${name}=`);
    for (const name of body) expect(line).not.toContain(`?${name}=`);
  });

  it("save to the library as a comma-separated query with no body", () => {
    const line = toldAbout("PUT /me/library");
    expect(line).toMatch(/\?uris=spotify:track:\S+,spotify:album:\S+/);
    expect(line).toContain("no body");
    expect(line).toContain("up to 40");
  });
});
