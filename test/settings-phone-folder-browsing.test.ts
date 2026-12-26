// @vitest-environment happy-dom
// Settings → Security → File Access, "Folders your phone can browse": the real
// markup and script, over a stand-in for the settings route.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

let saved: Record<string, unknown>;
let posts: unknown[];
let saveWorks: boolean;
let page: { loadToolPolicyToggles(): Promise<void>; toolPolicySelect(field: string, value: string): Promise<void> };
const select = () => document.getElementById("tp-select-phone-folders") as HTMLSelectElement;

beforeEach(() => {
  saved = {};
  posts = [];
  saveWorks = true;
  const field = readFileSync("public/app.html", "utf8").match(/<select[^>]*id="tp-select-phone-folders"[\s\S]*?<\/select>/)?.[0] ?? "";
  document.body.innerHTML = field;
  const apiFetch = async (_path: string, init?: { body: string }) => {
    if (init) posts.push(JSON.parse(init.body));
    if (init && saveWorks) Object.assign(saved, JSON.parse(init.body));
    return { ok: !init || saveWorks, json: async () => saved };
  };
  const source = readFileSync("public/js/settings-tool-policy.js", "utf8");
  page = new Function("apiFetch", `${source}\nreturn { loadToolPolicyToggles, toolPolicySelect };`)(apiFetch);
});

describe("Folders your phone can browse", () => {
  it("offers the two choices and shows the workspace until the user picks the computer", async () => {
    expect([...select().options].map((o) => [o.value, o.text])).toEqual([["workspace", "Workspace only"], ["computer", "Whole computer"]]);
    await page.loadToolPolicyToggles();
    expect(select().value).toBe("workspace");
    saved.phoneFolderBrowsing = "computer";
    await page.loadToolPolicyToggles();
    expect(select().value).toBe("computer");
  });

  it("saves the pick, and shows what is really saved when that fails", async () => {
    expect(select().getAttribute("onchange")).toBe("toolPolicySelect('phoneFolderBrowsing', this.value)");
    await page.toolPolicySelect("phoneFolderBrowsing", "computer");
    expect(posts).toEqual([{ phoneFolderBrowsing: "computer" }]);
    saved.phoneFolderBrowsing = "workspace";
    saveWorks = false;
    select().value = "computer";
    await page.toolPolicySelect("phoneFolderBrowsing", "computer");
    await new Promise((r) => setTimeout(r, 0));
    expect(select().value).toBe("workspace");
  });
});
