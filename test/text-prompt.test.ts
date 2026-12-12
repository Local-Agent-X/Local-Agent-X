// @vitest-environment happy-dom
// The app's buttons that ask for a name (Rename chat, New project, renaming a
// voice or a mailbox, forking a protocol, naming an agent's role) did nothing in
// the desktop app: they called window.prompt(), which Electron turned off and
// which returns null at once. They use askText (public/js/text-prompt.js) now.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const publicJs = join(here, "../public/js");

type AskText = (message: string, defaultValue?: string) => Promise<string | null>;
let askText: AskText;

beforeAll(() => {
  // eslint-disable-next-line no-new-func
  new Function(readFileSync(join(publicJs, "text-prompt.js"), "utf8"))();
  askText = (window as unknown as { askText: AskText }).askText;
});
beforeEach(() => { document.body.innerHTML = ""; });

const input = (): HTMLInputElement => document.querySelector(".text-prompt-input") as HTMLInputElement;
const key = (k: string): void => { input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); };

describe("askText", () => {
  it("shows the message with the default filled in, and resolves with the typed text on OK", async () => {
    const answer = askText("Rename chat:", "Old title");
    expect(document.querySelector(".text-prompt-message")?.textContent).toBe("Rename chat:");
    expect(input().value).toBe("Old title");
    input().value = "  New title ";
    (document.querySelector(".text-prompt-ok") as HTMLButtonElement).click();
    expect(await answer).toBe("New title");
    expect(document.querySelector(".app-modal-overlay")).toBeNull();
  });

  it("resolves with the text on Enter and with null on Escape", async () => {
    const entered = askText("Name?");
    input().value = "Shop";
    key("Enter");
    expect(await entered).toBe("Shop");

    const escaped = askText("Name?", "x");
    key("Escape");
    expect(await escaped).toBeNull();
  });

  it("resolves with null on Cancel and with '' when OK is pressed on an empty field", async () => {
    const cancelled = askText("Name?", "x");
    (document.querySelector(".text-prompt-cancel") as HTMLButtonElement).click();
    expect(await cancelled).toBeNull();

    const empty = askText("Fork to a new name:", "");
    (document.querySelector(".text-prompt-ok") as HTMLButtonElement).click();
    expect(await empty).toBe("");
  });
});

// A browser-only fallback may still call window.prompt: it runs only where
// the desktop app's own path is missing. Each such line is named with why.
const BROWSER_FALLBACKS: Record<string, string> = {
  "settings-hq.js": "runs only when the decommission modal is missing from the page",
  "sidebar-mode.js": "runs only outside the desktop app, which opens its folder picker",
};

function jsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? jsFiles(path) : name.endsWith(".js") ? [path] : [];
  });
}

describe("no button asks through window.prompt()", () => {
  it("leaves window.prompt only in the named browser fallbacks", () => {
    const calls: string[] = [];
    for (const file of jsFiles(publicJs)) {
      const rel = relative(publicJs, file).replace(/\\/g, "/");
      if (rel === "text-prompt.js" || rel in BROWSER_FALLBACKS) continue;
      readFileSync(file, "utf8").split(/\r?\n/).forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, "");
        if (/(^|[^\w.])prompt\(|window\.prompt\(/.test(code)) calls.push(`${rel}:${i + 1}`);
      });
    }
    expect(calls).toEqual([]);
  });

  it("loads askText before the sidebar's actions in app.html", () => {
    const html = readFileSync(join(here, "../public/app.html"), "utf8");
    const at = html.indexOf('src="/js/text-prompt.js');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(html.indexOf('src="/js/app-sidebar-actions.js'));
  });
});
