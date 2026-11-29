/**
 * Regression tests for parseFactLine prefix-letter mapping.
 *
 * Background: the dream-extraction prompt in memory-extract.ts and the parser
 * here used to disagree about what the letter prefixes meant — the prompt
 * told the LLM `B = behavior` and `S = schedule`, but the parser mapped
 * B → experience and S → observation. So every dream fact was silently
 * mis-bucketed (behavior patterns rendered as "still fresh" life events,
 * schedules landed as misc notes). Fixed by collapsing both writer and
 * parser onto a single schema-aligned mapping: W/O/E/S where each letter
 * directly names a FactKind.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFileSync as canonicalAtomicWriteFileSync } from "../util/json-store.js";
import { atomicWriteFileSync, parseFactLine, displayContent, redactForMemoryIndex, entityMentions } from "./utils.js";

describe("parseFactLine — schema-aligned prefix letters", () => {
  it("E maps to experience and parses confidence + entity", () => {
    const r = parseFactLine("E(c=0.9) @rex Rex passed away");
    expect(r).not.toBeNull();
    expect(r!.kind).toBe("experience");
    expect(r!.confidence).toBeCloseTo(0.9);
    expect(r!.entities).toEqual(["rex"]);
    expect(r!.content).toBe("Rex passed away");
  });

  it("S maps to observation and parses confidence", () => {
    const r = parseFactLine("S(c=0.8) @user writes commits in past tense");
    expect(r).not.toBeNull();
    expect(r!.kind).toBe("observation");
    expect(r!.confidence).toBeCloseTo(0.8);
    expect(r!.entities).toEqual(["user"]);
    expect(r!.content).toBe("user writes commits in past tense");
  });

  it("W with no (c=...) defaults to confidence 1.0", () => {
    const r = parseFactLine("W @user owns Initech Dallas");
    expect(r).not.toBeNull();
    expect(r!.kind).toBe("world");
    expect(r!.confidence).toBe(1.0);
    expect(r!.entities).toEqual(["user"]);
    expect(r!.content).toBe("user owns Initech Dallas");
  });

  it("O maps to opinion", () => {
    const r = parseFactLine("O @user prefers light mode");
    expect(r).not.toBeNull();
    expect(r!.kind).toBe("opinion");
    expect(r!.confidence).toBe(1.0);
    expect(r!.content).toBe("user prefers light mode");
  });

  // Legacy B (behavior) prefix is gone. Returning null is the safer choice:
  // silently demoting a malformed prefix to observation (the prior default
  // fall-through behavior) is what caused the original mis-bucketing bug.
  // Drop the line and let the caller log/ignore instead of smuggling a
  // garbage "B(c=0.8) ..." string into the content of an observation fact.
  it("B (legacy behavior prefix) returns null — no silent fallback", () => {
    expect(parseFactLine("B(c=0.8) writes commits in past tense")).toBeNull();
    expect(parseFactLine("B @user some pattern")).toBeNull();
  });

  // Prefix-less lines (no leading capital-letter token) still parse as
  // observation — that's the documented fallback for plain `- @user X` bullets.
  it("prefix-less line defaults to observation", () => {
    const r = parseFactLine("@user just some plain note");
    expect(r).not.toBeNull();
    expect(r!.kind).toBe("observation");
    expect(r!.confidence).toBe(1.0);
    expect(r!.entities).toEqual(["user"]);
  });
});

// 2026-10-09: names were deleted from stored facts — "is the user's cousin",
// "owns a sailboat named the , which she keeps at slip 31 in" — and a 3B
// resolver read the nameless cousin fact as a revision of the user's
// Merriweather story about the same person, ending it.
describe("parseFactLine — the name stays in the sentence", () => {
  it("an inline @name keeps its word; only the @ goes", () => {
    const r = parseFactLine("W(c=1) @Odalys keeps her sailboat, the @KestrelNine, at slip 14 in @PortAvila")!;
    expect(r.content).toBe("Odalys keeps her sailboat, the KestrelNine, at slip 14 in PortAvila");
    expect(r.entities).toEqual(["Odalys", "KestrelNine", "PortAvila"]);
  });

  it("the auto-extracted relationship names its person", () => {
    expect(parseFactLine("W(c=0.95) @Odalys is the user's cousin")!.content).toBe("Odalys is the user's cousin");
  });

  it("a leading label opens the sentence unless the sentence already names it", () => {
    expect(parseFactLine("W @Dana: likes tea")!.content).toBe("Dana likes tea");
    expect(parseFactLine("W @Dana: Dana likes tea")!.content).toBe("Dana likes tea");
  });

  it("a tag the next word repeats is not doubled", () => {
    expect(parseFactLine("E @rex Rex passed away")!.content).toBe("Rex passed away");
  });
});

describe("displayContent — re-attaches stripped entities for display", () => {
  it("no entities → content unchanged", () => {
    expect(displayContent({ content: "user prefers oat milk", entities: [] }))
      .toBe("user prefers oat milk");
  });

  it("single entity → ` (@name)` appended", () => {
    expect(displayContent({ content: "is the user's wife", entities: ["dana"] }))
      .toBe("is the user's wife (@dana)");
  });

  it("multiple entities → comma-separated `(@a, @b)`", () => {
    expect(displayContent({ content: "adopted puppies", entities: ["fido", "rex"] }))
      .toBe("adopted puppies (@fido, @rex)");
  });
});

// Regression: memory's at-rest redaction used to be a FORK of the security
// credential catalog and had silently drifted — provider-key shapes added to
// security/credential-patterns.ts (Anthropic sk-ant-, xAI xai-, Google AIza,
// entropy-aware masking) never reached the memory index. redactForMemoryIndex
// now routes through the canonical catalog; these cases FAIL on the old
// forked list. Cross-seam contract: memory ⇄ security share ONE definition
// of "what counts as a credential."
describe("redactForMemoryIndex — canonical catalog seam (memory ⇄ security)", () => {
  it("catches canonical-catalog shapes the old memory fork missed", () => {
    // Anthropic key: fork's generic rule required [a-zA-Z0-9]{20,} with NO
    // inner dashes after the prefix, so sk-ant-... slipped through whole.
    const anthropic = redactForMemoryIndex(
      "note: my key is sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv-1234567890abcdef"
    );
    expect(anthropic).not.toContain("api03-AbCdEfGhIjKlMnOpQrStUv");

    // Google API key: no prefix the fork knew about at all.
    const google = redactForMemoryIndex("google key AIzaSyA1234567890abcdefghijklmnopqrstuv sent");
    expect(google).not.toContain("SyA1234567890abcdefghijklmnopqrstuv");
  });

  it("still redacts the shapes the fork did cover (no regression on merge)", () => {
    const gh = redactForMemoryIndex("token ghp_" + "a".repeat(40) + " in log");
    expect(gh).not.toContain("ghp_" + "a".repeat(40));

    const dbUrl = redactForMemoryIndex("db at postgres://admin:hunter2@db.internal:5432/prod");
    expect(dbUrl).not.toContain("hunter2");
  });

  it("keeps the memory-local PII rule: credit card numbers", () => {
    const cc = redactForMemoryIndex("card 4111 1111 1111 1111 on file");
    expect(cc).toContain("[REDACTED]");
    expect(cc).not.toContain("4111 1111 1111 1111");
  });

  it("canonical catalog now covers the fork-only credential shapes (ghu_/ghr_/Basic)", () => {
    const ghu = redactForMemoryIndex("user token ghu_" + "b".repeat(40));
    expect(ghu).not.toContain("ghu_" + "b".repeat(40));

    const basic = redactForMemoryIndex("Authorization: Basic dXNlcjpodW50ZXIyLXNlY3JldC1wdw==");
    expect(basic).not.toContain("dXNlcjpodW50ZXIyLXNlY3JldC1wdw==");
  });
});

// Same class of bug as redactForMemoryIndex above: memory shipped its OWN
// atomicWriteFileSync — the same tmp+rename idea as util/json-store.ts, minus
// that copy's bounded EPERM/EBUSY retry for rename contention (the Windows
// hazard). SessionStore, the hottest writer in the app, imported the fork.
// Both cases FAIL on the fork: it takes two parameters, so the injected
// operations are ignored and the first EPERM propagates.
describe("atomicWriteFileSync — canonical seam (memory ⇄ util/json-store)", () => {
  it("is the canonical function, not a memory-local copy", () => {
    expect(atomicWriteFileSync).toBe(canonicalAtomicWriteFileSync);
  });

  it("retries a rename the destination refuses with EPERM", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-memory-atomic-"));
    const target = join(dir, "sessions-metadata.json");
    const waits: number[] = [];
    let renames = 0;

    try {
      atomicWriteFileSync(target, '{"complete":true}', undefined, {
        write: writeFileSync,
        rename(source, destination) {
          renames += 1;
          if (renames < 3) throw Object.assign(new Error("destination busy"), { code: "EPERM" });
          renameSync(source, destination);
        },
        unlink: rmSync,
        wait(ms) { waits.push(ms); },
      });

      expect(readFileSync(target, "utf-8")).toBe('{"complete":true}');
      expect({ renames, waits }).toEqual({ renames: 3, waits: [2, 4] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// "@Kaleb Arnold's email address is biaoto.ka@gmail.com" was stored as
// "...biaoto.kagmail.com" with "gmail" as an entity: every reader took any
// "@word" as a mention, the one inside an address included (2026-11-18).
describe("an @ inside an email address is not a mention", () => {
  it("keeps the address whole and names only the real entity", () => {
    const r = parseFactLine("W(c=1) @Kaleb Arnold's email address for correspondence is biaoto.ka@gmail.com, as corrected by Peter.")!;
    expect(r.content).toBe("Kaleb Arnold's email address for correspondence is biaoto.ka@gmail.com, as corrected by Peter.");
    expect(r.entities).toEqual(["Kaleb"]);
  });

  it.each(["first.last@company.co", "a+tag@x.io", "o'neil@mail.com", "x_y@sub-domain.org"])("%s stays an address", (addr) => {
    const r = parseFactLine(`O @Dana writes from ${addr} now`)!;
    expect(r.content).toBe(`Dana writes from ${addr} now`);
    expect(r.entities).toEqual(["Dana"]);
  });

  it("a mention after punctuation or at the start still counts", () => {
    expect(entityMentions("(@Rex) and @Mia, with @Lee-Ann.")).toEqual(["Rex", "Mia", "Lee-Ann"]);
  });
});
