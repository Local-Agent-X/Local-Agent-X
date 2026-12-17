import { describe, expect, it, vi } from "vitest";

vi.mock("./scanners.js", () => ({
  scanPages: () => [],
  scanSettingsTabs: () => [],
  scanAgentTabs: () => [],
  scanTools: () => [],
  scanApps: () => [],
  scanConfigFiles: () => [],
}));

import { COMMANDED_ONLY_NOTE, generateManifest } from "./generator.js";
import { scanApiRoutes } from "./route-scanner.js";
import { checkEndpointAccess } from "../rbac.js";
import { AGENT_DENIED_ROUTES, endpointUnder } from "../rbac-agent-denials.js";

// The App Map is what the agent reads to find its way around its own app, so
// a route its self-calls are refused on only sends it into a dead end. A route
// open to a chat turn the owner commands stays, saying when it works.
describe("the App Map leaves out the routes the agent is refused on", () => {
  const scanned = scanApiRoutes();
  const mapped = generateManifest().apiRoutes;
  const under = (path: string, open: boolean) => AGENT_DENIED_ROUTES.some((r) => (r.commanded === "open") === open && endpointUnder(r.prefix, path.replace(/\*$/, "")));
  const leash = (path: string) => under(path, false);
  const commandedOnly = (path: string) => under(path, true);

  it("the real route table holds some, so the filter has work to do", () => {
    for (const p of ["/api/sandbox", "/api/mcp/servers", "/api/sync/pull", "/api/secrets", "/api/voices/setup/start"]) {
      expect(scanned.some((r) => r.path === p), p).toBe(true);
    }
  });

  it("keeps none of the routes closed even to a commanded turn, in any spelling the scanner gives a route", () => {
    expect(mapped.filter((r) => leash(r.path))).toEqual([]);
    expect(mapped.every((r) => checkEndpointAccess("agent", r.method, r.path.replace(/\*$/, ""), { commanded: true }).allowed)).toBe(true);
  });

  it("keeps a route open only to a commanded turn, and says so on it", () => {
    const voice = mapped.filter((r) => commandedOnly(r.path));
    expect(voice.some((r) => r.path === "/api/voices/setup/start")).toBe(true);
    for (const r of voice) expect(r.description, r.path).toContain(COMMANDED_ONLY_NOTE);
    for (const r of mapped.filter((m) => !commandedOnly(m.path))) expect(r.description, r.path).not.toContain(COMMANDED_ONLY_NOTE);
  });

  it("keeps everything else", () => {
    expect(mapped.map((r) => r.path)).toEqual(scanned.filter((r) => !leash(r.path)).map((r) => r.path));
    for (const p of ["/api/settings", "/api/cron"]) expect(mapped.some((r) => r.path === p), p).toBe(true);
  });
});
