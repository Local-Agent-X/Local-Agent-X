import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_BRIEF_FILE, descriptionLine, readAppBuildBrief, recordAppDescription, storedAppDescription, writeAppBuildBrief } from "./app-build-brief.js";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "app-build-brief-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const NEW = { prompt: "Build a page that tracks invoices.", tier: "quick-html" as const, newBuild: true };
const CHANGE = { prompt: "make the header green", tier: "quick-html" as const, newBuild: false };

describe("the line that says what an app is", () => {
  it("is what the build said, else the request that created the app", () => {
    writeAppBuildBrief(dir, NEW, { about: "Keeps track of who owes me money" });
    expect(storedAppDescription(dir)).toBe("Keeps track of who owes me money");
    writeAppBuildBrief(dir, NEW);
    expect(storedAppDescription(dir)).toBe("Build a page that tracks invoices.");
  });

  it("outlives a change to the app, and is replaced when the change says what the app is now", () => {
    writeAppBuildBrief(dir, NEW);
    writeAppBuildBrief(dir, CHANGE);
    expect(storedAppDescription(dir)).toBe("Build a page that tracks invoices.");
    expect(readAppBuildBrief(dir)).toEqual(CHANGE);
    writeAppBuildBrief(dir, CHANGE, { about: "Plans the week's meals" });
    expect(storedAppDescription(dir)).toBe("Plans the week's meals");
  });

  it("is read from a brief kept before the line was, and survives that app's next change", () => {
    mkdirSync(join(dir, ".lax-build"));
    writeFileSync(join(dir, APP_BRIEF_FILE), JSON.stringify(NEW));
    expect(storedAppDescription(dir)).toBe("Build a page that tracks invoices.");
    writeAppBuildBrief(dir, CHANGE);
    expect(storedAppDescription(dir)).toBe("Build a page that tracks invoices.");
  });

  it("is never the text of a change", () => {
    writeAppBuildBrief(dir, CHANGE);
    expect(storedAppDescription(dir)).toBe("");
    // A project with no root index.html: the call is a change, the build a new one.
    writeAppBuildBrief(dir, { ...CHANGE, newBuild: true }, { update: true });
    expect(storedAppDescription(dir)).toBe("");
  });

  it("is set beside a brief without touching it, and an empty text changes nothing", () => {
    writeAppBuildBrief(dir, NEW);
    recordAppDescription(dir, "Invoices for the shop");
    recordAppDescription(dir, "  \n ");
    expect(storedAppDescription(dir)).toBe("Invoices for the shop");
    expect(readAppBuildBrief(dir)).toEqual(NEW);
  });

  it("alone is not a brief, and a broken record is no record", () => {
    recordAppDescription(dir, "Invoices for the shop");
    expect(readAppBuildBrief(dir)).toBeNull();
    for (const broken of ["{", "null", "[]", '{"description":7}']) {
      writeFileSync(join(dir, APP_BRIEF_FILE), broken);
      expect(storedAppDescription(dir), broken).toBe("");
    }
  });

  it("that cannot be written does not stop the build", () => {
    const file = join(dir, "not-a-folder");
    writeFileSync(file, "");
    expect(() => recordAppDescription(file, "Anything")).not.toThrow();
    expect(existsSync(join(file, APP_BRIEF_FILE))).toBe(false);
  });
});

describe("descriptionLine", () => {
  it("puts a text on one line without its markdown", () => {
    expect(descriptionLine("# Invoices\n\n**Tracks** what\r\nis `owed`.")).toBe("Invoices Tracks what is owed.");
  });

  it("keeps the whole sentences that fit, else whole words", () => {
    expect(descriptionLine("Tracks bills. Sorts them. Then it does something long.", 30)).toBe("Tracks bills. Sorts them.");
    expect(descriptionLine("Tracks every bill that the shop has ever been sent", 30)).toBe("Tracks every bill that the…");
    expect(descriptionLine("東京の天気を表示します。毎日更新されます。", 15)).toBe("東京の天気を表示します。");
    expect([...descriptionLine("😀".repeat(50), 10)]).toHaveLength(10);
  });
});
