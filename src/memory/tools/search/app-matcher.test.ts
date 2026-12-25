/**
 * Which built apps a query is about. Runs the real folder walk over a
 * temporary apps folder; the user's own workspace is never read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordAppDescription } from "../../../app-runtime/app-build-brief.js";

const workspace = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../../config.js", async (importOriginal) => {
  const { join: joinPath } = await import("node:path");
  return {
    ...await importOriginal<typeof import("../../../config.js")>(),
    workspaceRoot: () => workspace.dir,
    workspacePath: (...segments: string[]) => joinPath(workspace.dir, ...segments),
  };
});

import { findMatchingApps } from "./app-matcher.js";

/** Makes an app folder last touched `minutesAgo` minutes ago. */
function app(name: string, { files = [] as string[], minutesAgo = 0, about = "", title = "" } = {}): void {
  const dir = join(workspace.dir, "apps", name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), "");
  if (title) writeFileSync(join(dir, "index.html"), `<title>${title}</title>`);
  recordAppDescription(dir, about);
  const at = new Date(Date.UTC(2026, 0, 1) - minutesAgo * 60_000);
  utimesSync(dir, at, at);
}

const matched = (query: string) => findMatchingApps(query).map((a) => a.name);

beforeEach(() => { workspace.dir = mkdtempSync(join(tmpdir(), "app-matcher-")); });
afterEach(() => { rmSync(workspace.dir, { recursive: true, force: true }); });

describe("findMatchingApps", () => {
  it("matches the app a sentence names, not one that contains a piece of its filler", () => {
    app("youtube-clone");
    app("invoice-tracker", { minutesAgo: 1 });
    app("InvoiceTracker2", { minutesAgo: 2 });
    expect(matched("did you finish the invoice")).toEqual(["invoice-tracker", "InvoiceTracker2"]);
  });

  it("finds an app by what it is", () => {
    app("todo-list");
    app("through-her-eyes", { about: "Shows a photo the way someone who needs prescription glasses sees it" });
    expect(matched("prescription glasses")).toEqual(["through-her-eyes"]);
    expect(matched("the app I made for seeing what someone with prescription glasses sees")).toEqual(["through-her-eyes"]);
  });

  it("finds an app with nothing stored by its page's title", () => {
    app("blurry-vision", { title: "Through Her Eyes" });
    expect(findMatchingApps("her eyes")).toEqual([{ name: "blurry-vision", entryFile: "index.html", description: "Through Her Eyes" }]);
  });

  it("matches a whole word, not part of one", () => {
    app("finisher", { about: "Finishers for races" });
    app("Finish_Line");
    expect(matched("did you finish it")).toEqual(["Finish_Line"]);
  });

  it("matches in any script", () => {
    app("учёт-расходов");
    app("trip", { about: "東京 guide" });
    app("invoice-tracker");
    expect(matched("покажи учёт")).toEqual(["учёт-расходов"]);
    expect(matched("東京")).toEqual(["trip"]);
  });

  it("puts the app with the most words of the query first, then the most recently touched", () => {
    app("invoice-notes", { minutesAgo: 1 });
    app("invoice-mailer", { minutesAgo: 3, about: "Sends late payment reminders" });
    app("invoice-archive", { minutesAgo: 2 });
    expect(matched("invoice invoice payment reminders")).toEqual(["invoice-mailer", "invoice-notes", "invoice-archive"]);
  });

  it("does not match on the words that only say an app is meant", () => {
    app("my-app", { about: "Build an app with a page" });
    expect(matched("what app or site page did you build")).toEqual([]);
  });

  it("finds an app older than the 30 the project catalog lists", () => {
    for (let i = 0; i < 35; i++) app(`other-${i}`);
    app("invoice-tracker", { minutesAgo: 60 });
    expect(matched("invoice")).toEqual(["invoice-tracker"]);
  });

  it("returns at most 8 matches", () => {
    for (let i = 0; i < 10; i++) app(`invoice-${i}`, { minutesAgo: 10 - i });
    expect(matched("invoice")).toEqual([9, 8, 7, 6, 5, 4, 3, 2].map((i) => `invoice-${i}`));
  });

  it("skips dot folders and plain files, and returns nothing with no apps folder or no words", () => {
    expect(matched("invoice")).toEqual([]);
    app(".invoice-cache");
    writeFileSync(join(workspace.dir, "apps", "invoice.txt"), "");
    expect(matched("invoice")).toEqual([]);
    expect(matched("")).toEqual([]);
    expect(matched("what is it")).toEqual([]);
  });
});
