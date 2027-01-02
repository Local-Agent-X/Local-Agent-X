// @vitest-environment happy-dom
//
// The phone pairing tab is there for everyone: the phone sends a new user to
// Settings → Mobile App. Only strict local-only mode hides it, with the other
// tabs that need the network, and one function decides that, so what the page
// shows does not depend on which of its start-up steps ran last.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { settingsTabsIn } from "../src/manifest-generator/app-page.js";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (path: string): string => readFileSync(join(publicDir, path), "utf8");
const appHtml = read("app.html");
const settingsJs = read("js/settings.js");

/** The page's start-up step, run as the page runs it: what it calls is a stand-in, but for any
 *  function of its file that touches the tabs. */
function load(): { start: () => void; applyLocalOnlyUi: (enabled: boolean) => void } {
  const bodies = new Map([...settingsJs.matchAll(/^(?:async )?function (\w+)\([^]*?^\}/gm)].map(([source, name]) => [name, source]));
  const standIns = [...bodies].filter(([name, source]) => name !== "init_settings" && !source.includes("tab-pill")).map(([name]) => `${name} = () => {};`);
  const elsewhere = new Proxy({}, {
    has: (_, name) => typeof name === "string" && !(name in globalThis),
    get: (_, name) => (name === Symbol.unscopables ? undefined : () => undefined),
  });
  if (!standIns.length || !bodies.has("init_settings")) throw new Error("settings.js is no longer read as it is written");
  const start = new Function("elsewhere", `with (elsewhere) {\n${[...bodies.values()].join("\n")}\n${standIns.join("\n")}\nreturn init_settings;\n}`)(elsewhere) as () => void;
  const applyLocalOnlyUi = new Function(`${read("js/settings-tool-policy.js")}\nreturn applyLocalOnlyUi;`)() as (enabled: boolean) => void;
  return { start, applyLocalOnlyUi };
}

const pill = (): HTMLElement => document.querySelector(".tab-pill[data-tab=\"mobile\"]") as HTMLElement;
const isShown = (): boolean => pill().style.display !== "none";

beforeEach(() => {
  vi.stubGlobal("apiFetch", vi.fn());
  localStorage.clear();
  document.body.innerHTML = /<nav class="settings-nav"[\s\S]*?<\/nav>/.exec(appHtml)?.[0] ?? "";
});

describe("the Mobile App tab in Settings", () => {
  it("is named as the phone names it, and is in the page as shipped", () => {
    expect(pill().textContent).toBe("Mobile App");
    expect(settingsTabsIn(appHtml).map((tab) => tab.name)).toContain("Mobile App");
    expect(isShown()).toBe(true);
  });

  it("is shown whichever of the page's start-up steps runs last", () => {
    const { start, applyLocalOnlyUi } = load();
    start();
    expect(isShown()).toBe(true);
    applyLocalOnlyUi(false);
    expect(isShown()).toBe(true);
    start();
    expect(isShown()).toBe(true);
  });

  it("has one owner for whether it is shown: no script but the local-only painting names it, and no flag is left", () => {
    const naming = readdirSync(join(publicDir, "js")).filter((name) => name.endsWith(".js") && /tab-pill-mobile|lax_mobile_ui|mobileui/i.test(read(`js/${name}`)));
    expect(naming).toEqual([]);
    expect(appHtml).not.toMatch(/data-tab="mobile"[^>]*display:\s*none/);
  });

  it("is hidden in strict local-only mode with the other network tabs, in either order, and back when it is turned off", () => {
    const { start, applyLocalOnlyUi } = load();
    applyLocalOnlyUi(true);
    start();
    expect(isShown()).toBe(false);
    start();
    applyLocalOnlyUi(true);
    for (const tab of ["integrations", "whatsapp", "sync", "mobile"]) {
      expect((document.querySelector(`.tab-pill[data-tab="${tab}"]`) as HTMLElement).style.display).toBe("none");
    }
    applyLocalOnlyUi(false);
    expect(isShown()).toBe(true);
  });

  it("says the phone's three steps: sign in here, Show pairing QR, scan", () => {
    const page = /<div id="stab-mobile"[\s\S]*?<!-- API Integrations -->/.exec(appHtml)?.[0] ?? "";
    expect(page).toContain("sign in</strong> to the same agentxos account");
    expect(page).toContain("Show pairing QR</strong>, then scan it");
    expect(read("account.html")).toContain(">Show pairing QR</button>");
  });
});
