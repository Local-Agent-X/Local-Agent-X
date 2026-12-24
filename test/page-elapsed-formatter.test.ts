// @vitest-environment happy-dom
//
// app.html's classic scripts share one global scope, so a function name
// declared in two of them belongs to whichever loads last, for every caller on
// the page. cron.js once declared a formatElapsed of its own with no hours
// step, and a chat turn of an hour and five minutes read "65m 0s". A test that
// loads one script alone cannot see that, so these take the page's scripts
// from the bundle the server builds out of app.html, in its order.
import { beforeEach, describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getPageBundle } from "../src/server/static-bundle.js";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");

/** The page's classic scripts in load order, by file name. */
function pageScripts(): Array<{ file: string; code: string }> {
  const bundle = getPageBundle("app", publicDir);
  if (!bundle) throw new Error("app.html lists no classic scripts");
  return bundle.body.split("\n//# bundle: /js/").slice(1).map((part) => {
    const eol = part.indexOf("\n");
    return { file: part.slice(0, eol).split("?")[0], code: part.slice(eol + 1) };
  });
}

type Page = {
  formatElapsed: (ms: number) => string;
  renderCronLiveStatus: (data: unknown) => void;
};

/** The named scripts run in one scope, in the page's order. */
function loadTogether(files: string[]): Page {
  const picked = pageScripts().filter((s) => files.includes(s.file));
  expect(picked.map((s) => s.file).sort()).toEqual([...files].sort());
  const source = picked.map((s) => s.code).join("\n");
  return new Function(`${source}\nreturn { formatElapsed, renderCronLiveStatus };`)() as Page;
}

describe("the elapsed-time formatter on app.html", () => {
  let page: Page;

  beforeEach(() => {
    document.body.innerHTML = '<div id="cron-live-status"><span id="cron-live-elapsed"></span></div>';
    page = loadTogether(["chat-turn-flow.js", "cron.js", "cron-detail.js"]);
  });

  it("keeps its hours step once the scheduled-jobs scripts have loaded", () => {
    expect(page.formatElapsed(42_000)).toBe("42s");
    expect(page.formatElapsed(372_000)).toBe("6m 12s");
    expect(page.formatElapsed(3_900_000)).toBe("1h 5m");
    expect(page.formatElapsed(-5_000)).toBe("0s");
  });

  it("gives a scheduled job's live run its hours too", () => {
    page.renderCronLiveStatus({ running: true, subAgents: [{ elapsed: 60_000 }, { elapsed: 3_900_000 }] });
    expect(document.getElementById("cron-live-elapsed")!.textContent).toBe("1h 5m");
  });

  it("is declared by one script only", () => {
    const declares = /^(?:(?:async\s+)?function\s+|(?:var|let|const)\s+|window\.)formatElapsed\b/m;
    expect(pageScripts().filter((s) => declares.test(s.code)).map((s) => s.file)).toEqual(["chat-turn-flow.js"]);
  });
});
