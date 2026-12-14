// The build reviewers were told "`curl` from the shell is refused" while the
// shell lets a client reach a local port http_request may reach (worker parity
// audit, 2026-12-13). What the brief says about the shell is what the shell does.
import { describe, it, expect } from "vitest";
import { chunkRoleBrief } from "./chunk-runner.js";
import { commandPositions } from "../../security/layer/shell-command-positions.js";
import { loopbackUse } from "../../security/layer/shell-loopback-clients.js";

describe("how a build reviewer reaches the running app", () => {
  for (const role of ["chunk-skeptic", "finish-breaker"] as const) {
    it(`${role}: names curl to the app's local port, and never says curl is refused`, () => {
      const brief = chunkRoleBrief(role);
      expect(brief).toContain("or with `curl` to that local port");
      expect(brief).not.toMatch(/curl[^.]*refused/);
    });
  }

  it("the shell reads that curl as reaching only this machine's port, the grant it lets through", () => {
    const [position] = commandPositions("curl http://127.0.0.1:5173/api/health").positions;
    expect(loopbackUse(position)).toMatchObject({ ports: ["5173"], probe: false });
    // A second host makes it reach farther than it names: still refused.
    const [two] = commandPositions("curl http://127.0.0.1:5173/ https://example.com/").positions;
    expect(loopbackUse(two)).toBeNull();
  });
});
