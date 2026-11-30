import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { generatePkce, pkceChallenge } from "./pkce.js";

describe("pkceChallenge", () => {
  it("matches the RFC 7636 Appendix B example", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
      .toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("generatePkce", () => {
  it("makes a verifier of at least 43 unpadded base64url characters", () => {
    const { verifier } = generatePkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("pairs the verifier with base64url(sha256(verifier))", () => {
    const { verifier, challenge } = generatePkce();
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("never repeats a verifier", () => {
    expect(generatePkce().verifier).not.toBe(generatePkce().verifier);
  });
});
