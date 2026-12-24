// The setup wizard and the Apps page write their posts to /api/settings where
// the declared-keys check (src/settings-schema.ui-posts.test.ts) can read them:
// through the page's own request helper, with the address as its first argument.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window, type HTMLSelectElement } from "happy-dom";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(join(process.cwd(), "public", "js", file), "utf-8");
const SETTINGS = "/api/settings";

const open: Window[] = [];
afterEach(async () => {
  for (const w of open.splice(0)) await w.happyDOM.close();
});

describe("changing the model on the Apps page", () => {
  it("sends one POST to /api/settings, through apiFetch, with exactly the provider and the model", async () => {
    const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    open.push(w);
    w.document.body.innerHTML = `<select id="apps-provider-select"><option value="one" selected>One</option></select>
      <select id="apps-model-select"><option value="one-a">one-a</option><option value="one-b">one-b</option></select>`;
    type Init = { method?: string; body?: string };
    const sent: Array<{ url: string; method?: string }> = [];
    const throughApiFetch: Array<{ path: string; init: Init }> = [];
    Object.assign(w, {
      setInterval: () => 0,
      fetch: async (url: string, init: Init = {}) => {
        sent.push({ url, method: init.method });
        return new Response('{"ok":true}', { status: 200 });
      },
      noteApiFetch: (path: string, init: Init = {}) => { throughApiFetch.push({ path, init }); },
    });
    // The page's real apiFetch, noted on the way in.
    w.eval([
      'var API = ""; var AUTH_TOKEN = "app-token";',
      read("shared-api.js"),
      read("apps.js"),
      "const realApiFetch = apiFetch; apiFetch = (path, opts) => { noteApiFetch(path, opts); return realApiFetch(path, opts); };",
    ].join("\n"));

    const picker = w.document.getElementById("apps-model-select") as unknown as HTMLSelectElement;
    picker.value = "one-b";
    await w.eval("onAppsModelChange('one-b')");

    expect(sent).toEqual([{ url: SETTINGS, method: "POST" }]);
    expect(throughApiFetch.map((c) => [c.path, c.init.method])).toEqual([[SETTINGS, "POST"]]);
    expect(JSON.parse(throughApiFetch[0].init.body ?? "null")).toEqual({ provider: "one", model: "one-b" });
  });
});

// Reads the source, so it is weaker than running the page: the wizard sends the
// same request however the call is written, and only the writing can be checked.
describe.each(["settings-onboarding.js", "apps.js"])("every /api/settings in %s", (file) => {
  it("is the first argument of apiPost, apiFetch, apiJson or fetch", () => {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const uses: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isStringLiteralLike(n) && n.text === SETTINGS) {
        const call = n.parent;
        const first = ts.isCallExpression(call) && call.arguments[0] === n;
        uses.push(first ? call.expression.getText() : `not a first argument: ${call.getText()}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.filter((callee) => !["apiPost", "apiFetch", "apiJson", "fetch"].includes(callee))).toEqual([]);
  });
});
