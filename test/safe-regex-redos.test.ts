import { describe, it, expect } from "vitest";
import { checkRegexSafety, safeRegex } from "../src/safe-regex.js";

describe("checkRegexSafety — known-safe patterns pass", () => {
  it("returns null for a plain literal", () => {
    expect(checkRegexSafety("abc")).toBeNull();
  });

  it("returns null for an anchored wildcard pattern", () => {
    expect(checkRegexSafety("^foo.*bar$")).toBeNull();
  });

  it("returns null for a typical character-class / counted pattern", () => {
    expect(checkRegexSafety("\\d{3}-\\d{4}")).toBeNull();
  });

  it("returns null for non-overlapping alternation under a quantifier", () => {
    expect(checkRegexSafety("(a|b)+")).toBeNull();
    expect(checkRegexSafety("(ab|cd)*")).toBeNull();
  });

  it("returns null for adjacent quantifiers over DISJOINT enumerable characters", () => {
    // a* and b* can't split a shared priming run — linear, not catastrophic.
    expect(checkRegexSafety("a*b*")).toBeNull();
    expect(checkRegexSafety("[a-c]*[x-z]*")).toBeNull();
  });

  it("returns null for a single .* between literals (.*foo.*)", () => {
    // The literal `foo` separates the two `.*`, so they are not adjacent.
    expect(checkRegexSafety(".*foo.*")).toBeNull();
  });

  it("returns null for adjacent BOUNDED quantifiers (\\d{3}\\d{3})", () => {
    expect(checkRegexSafety("\\d{3}\\d{3}")).toBeNull();
  });

  it("returns null for a long-but-under-limit pattern (500 chars exactly)", () => {
    expect(checkRegexSafety("a".repeat(500))).toBeNull();
  });
});

describe("checkRegexSafety — classic ReDoS shapes are flagged unsafe", () => {
  it("flags nested quantifiers (a+)+", () => {
    const r = checkRegexSafety("(a+)+");
    expect(r).not.toBeNull();
    expect(r).toMatch(/nested quantifier/i);
  });

  it("flags nested quantifiers (a*)* and (a+)*", () => {
    expect(checkRegexSafety("(a*)*")).toMatch(/nested quantifier/i);
    expect(checkRegexSafety("(a+)*")).toMatch(/nested quantifier/i);
  });

  it("flags wrapping-group nested quantifier (.*)*", () => {
    expect(checkRegexSafety("(.*)*")).toMatch(/nested quantifier/i);
  });

  it("flags overlapping alternation (a|a)* and (a|a)+", () => {
    expect(checkRegexSafety("(a|a)*")).toMatch(/overlapping alternation/i);
    expect(checkRegexSafety("(a|a)+")).toMatch(/overlapping alternation/i);
  });

  it("flags optional-overlap alternation (a|a?)+", () => {
    const r = checkRegexSafety("(a|a?)+");
    expect(r).not.toBeNull();
    expect(r).toMatch(/overlapping alternation/i);
  });

  it("flags adjacent quantified wildcards .*.* and .+.+", () => {
    // .+.+ is the case the old `/\.+\.+/` guard silently missed (that regex
    // matched runs of dots, never the string `.+.+`).
    expect(checkRegexSafety(".*.*")).toMatch(/adjacent unbounded quantifiers/i);
    expect(checkRegexSafety(".+.+")).toMatch(/adjacent unbounded quantifiers/i);
  });

  it("flags the sequential-sibling family a*a*…b (kernel-freeze repro)", () => {
    // Measured ~32s on `'a'.repeat(30)` before the fix — polynomial blowup from
    // ten adjacent quantified atoms over the same character.
    expect(checkRegexSafety("a*a*a*a*a*a*a*a*a*a*b")).toMatch(
      /adjacent unbounded quantifiers/i,
    );
    expect(checkRegexSafety("a*a*b")).toMatch(/adjacent unbounded quantifiers/i);
  });

  it("flags adjacent shorthand/class repeats \\d*\\d*x and [0-9]*[0-9]*X", () => {
    expect(checkRegexSafety("\\d*\\d*x")).toMatch(
      /adjacent unbounded quantifiers/i,
    );
    expect(checkRegexSafety("[0-9]*[0-9]*X")).toMatch(
      /adjacent unbounded quantifiers/i,
    );
  });

  it("flags patterns longer than 500 characters", () => {
    const r = checkRegexSafety("a".repeat(501));
    expect(r).not.toBeNull();
    expect(r).toMatch(/exceeds 500 characters/i);
  });
});

describe("safeRegex — throws on flagged patterns, compiles safe ones", () => {
  it("throws for a nested-quantifier pattern", () => {
    expect(() => safeRegex("(a+)+")).toThrow(/Unsafe regex pattern/i);
  });

  it("compiles a safe pattern into a usable RegExp", () => {
    const re = safeRegex("^foo.*bar$");
    expect(re).toBeInstanceOf(RegExp);
    expect(re.test("FOOxbar")).toBe(true); // default flag is "i"
  });
});

/**
 * Counted-quantifier ReDoS shapes. The nested-quantifier and overlapping-
 * alternation heuristics recognize the counted forms `{n}` / `{n,}` / `{n,m}`,
 * not just `+`/`*` — they drive catastrophic backtracking just the same.
 */
describe("checkRegexSafety — counted-quantifier ReDoS shapes are flagged unsafe", () => {
  it("flags (a+){2,} (nested quantifier via counted form)", () => {
    expect(checkRegexSafety("(a+){2,}")).not.toBeNull();
  });

  it("flags (a|a){2,} (overlapping alternation via counted form)", () => {
    expect(checkRegexSafety("(a|a){2,}")).not.toBeNull();
  });

  it("flags (a|a){10} (overlapping alternation, fixed count)", () => {
    expect(checkRegexSafety("(a|a){10}")).not.toBeNull();
  });

  it("safeRegex throws on the counted-form ReDoS pattern", () => {
    expect(() => safeRegex("(a+){2,}")).toThrow();
  });
});

describe("checkRegexSafety — overlapping-alternation ReDoS (H9)", () => {
  // REJECT: groups with overlapping alternation branches under a REPEATING
  // quantifier. A counted form (`{n}`/`{n,m}`) repeats too — `(a|a){50}` hangs
  // on a crafted input just like `(a|a)+` — so the checker fails closed on the
  // whole class; only the non-repeating `?` is exempt (see ACCEPT list).
  it.each([
    ["(a|a)*", "identical literal branches"],
    ["(a|ab)*", "branches sharing first char 'a'"],
    ["([a-z]|[a-z0-9])*", "overlapping character classes"],
    ["^([a-zA-Z]|[a-zA-Z0-9])*$", "canonical evil regex with anchors"],
    ["(\\w|\\d)+", "shorthand classes (un-enumerable → fail closed)"],
    ["(.|x)*", "dot branch overlaps everything"],
    ["(ab|a)+", "prefix-overlapping branches under +"],
    ["([0-9]|[0-9a-f]){2,}", "open-ended {n,} range over overlapping classes"],
    ["(?:a|a)*", "non-capturing group with overlapping branches"],
    ["(a|a){10}", "overlapping branches under a fixed count {10}"],
    ["(a|a){1,3}", "overlapping branches under a bounded-but-repeating {1,3}"],
  ])("rejects %s (%s)", (pattern) => {
    expect(checkRegexSafety(pattern)).not.toBeNull();
  });

  // Keep existing nested-quantifier detection working (no regression).
  it.each([["(a+)+"], ["(a*)*b"], ["(a|b+)*"]])("still rejects nested quantifier %s", (pattern) => {
    expect(checkRegexSafety(pattern)).not.toBeNull();
  });

  // ACCEPT: legitimate, safe policy patterns (including real example-policy rules).
  it.each([
    ["^\\./src/", "real rule: anchored relative-path literal (code-assistant.yaml)"],
    ["^\\./output/", "real rule: anchored relative-path literal (web-researcher.yaml)"],
    ["^(npm test|npm run lint|tsc --noEmit)", "real rule: NON-quantified command alternation"],
    ["evil\\.com", "simple literal"],
    ["^/api/.*$", "anchored path with trailing .*"],
    ["[a-zA-Z0-9]+", "single quantified character class (no alternation)"],
    ["(a|b)*", "disjoint single-char alternation branches"],
    ["(cat|dog)+", "disjoint literal branches (different first chars)"],
    ["(foo|bar)*", "disjoint literal branches"],
    ["(abc|xyz)*", "disjoint multi-char branches"],
    ["(a|b)?", "disjoint branches, non-repeating '?'"],
    ["^(GET|POST|DELETE)$", "anchored disjoint method alternation, unquantified"],
    ["(?:a|b)*", "non-capturing group, disjoint branches"],
  ])("accepts %s (%s)", (pattern) => {
    expect(checkRegexSafety(pattern)).toBeNull();
  });
});
