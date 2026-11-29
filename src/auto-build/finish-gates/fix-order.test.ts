// How a finish round's fix chunks are ordered and which may run side by side.
import { describe, expect, it } from "vitest";
import { mustFinish, namedFiles, worstFirst, worstSeverity } from "./fix-order.js";

const fix = (slice: string, scenarios = "—") => ({ slice, scenarios });

describe("worstSeverity and mustFinish", () => {
  it("reads a chunk's worst finding; failing scenarios rank as high", () => {
    expect(worstSeverity(fix("- [medium] a\n- [critical] b"))).toBe(0);
    expect(worstSeverity(fix("- [low] a"))).toBe(3);
    expect(worstSeverity(fix("Make these pass", "09"))).toBe(1);
    expect(mustFinish(fix("- [high] a"))).toBe(true);
    expect(mustFinish(fix("- [medium] a"))).toBe(false);
    // A severity word inside a finding's text is not its severity.
    expect(worstSeverity(fix("- [low] the [critical] label is cut"))).toBe(3);
  });

  it("orders worst first and keeps the written order otherwise", () => {
    const chunks = [fix("- [medium] m"), fix("- [high] h1"), fix("- [critical] c"), fix("- [high] h2")];
    expect(worstFirst(chunks).map((c) => c.slice)).toEqual(["- [critical] c", "- [high] h1", "- [high] h2", "- [medium] m"]);
  });
});

describe("namedFiles", () => {
  it("is every file a finding names, with or without a folder or a line number", () => {
    const slice = "- [high] loadOwnerStore answers null (src/dashboard/auth/openStore.ts:15-17, src/data/owner.ts:35,43)\n- [medium] `firestore.rules` lets anyone read ownerUid; see ./src/shared/parseAnswer.ts";
    expect(namedFiles(slice)).toEqual(["src/dashboard/auth/openStore.ts", "src/data/owner.ts", "firestore.rules", "src/shared/parseAnswer.ts"]);
  });

  it("names nothing in prose without a file, and is not fooled by a URL or a version", () => {
    expect(namedFiles("The owner sees a blank page after 3.5 seconds, e.g. on a phone")).toEqual([]);
    expect(namedFiles("served from https://example.com/app.js")).toEqual([]);
  });
});
