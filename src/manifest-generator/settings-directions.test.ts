/**
 * Every "Settings → X → Y" the app or the agent says leads somewhere.
 *
 * Six messages sent the user to "Settings → Providers", the one for an expired
 * sign-in among them, and there is no such tab (2026-12-31). X has to be a tab
 * as the page labels it; Y, when one is named, has to be words the Settings
 * page shows. Comments are held to it too: they are where the next message is
 * copied from.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_INTEGRATIONS } from "../integrations/builtins/index.js";
import { getMessagingChannelDefinition, messagingChannelIds } from "../session/channel-registry.js";
import { plainText, settingsTabsIn } from "./app-page.js";

const SCANNED = ["src", "config", "public", "desktop/src"];
const SKIPPED_FOLDERS = new Set(["node_modules", "vendor", "dist", "bundled"]);

/** Someone else's settings screen, by the words around it. */
const OTHER_SETTINGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:System|GitHub|Manage) Settings$/i, "the computer's or GitHub's own settings"],
  [/(?:Windows Defender: |AVG\/Avast: Menu → |Norton: )Settings$/, "an antivirus program's settings"],
  [/(?:In SendGrid open |SendGrid has verified \(|In Todoist open |In ClickUp open your avatar → |In Linear open |In Sentry open )Settings$/, "the service's own site"],
  [/C:\\Documents and Settings$/, "a Windows folder"],
];

/** Two sentences here still name the old place; they go with the disconnect route being added in these files. */
const SIGN_IN_ROUTES = /^src\/routes\/bridges\/auth\//;

const page = readFileSync("public/app.html", "utf-8");
const tabs = settingsTabsIn(page).map((tab) => tab.name);

function filesIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : filesIn(path);
    return /\.(?:ts|js|md|html)$/.test(entry.name) && !entry.name.includes(".test.") ? [path] : [];
  });
}

/** What Settings shows a user: the page's text, its scripts' and the names it draws from declarations. */
const shown = [
  page.replace(/<[^>]+>/g, "\n"),
  ...readdirSync("public/js").filter((name) => /^(?:settings|secrets).*\.js$/.test(name)).map((name) => readFileSync(join("public/js", name), "utf-8").replace(/^\s*\/\/.*$/gm, "")),
  ...BUILTIN_INTEGRATIONS.map((integration) => integration.name),
  ...messagingChannelIds().map((id) => getMessagingChannelDefinition(id).displayName),
].map(plainText).join("\n").toLowerCase();

/** The place named first in `text`: its opening words up to where the sentence goes on. */
const placeNamed = (text: string): string => /^[A-Z][\w&/-]*(?: (?:[A-Z&][\w&/-]*))*/.exec(text)?.[0] ?? "";

/** Why a direction leads nowhere, or null. `before` is the line up to and including "Settings". */
function wrongDirection(before: string, after: string): string | null {
  if (OTHER_SETTINGS.some(([pattern]) => pattern.test(before))) return null;
  const tab = tabs.filter((name) => after.startsWith(name)).sort((a, b) => b.length - a.length)[0];
  if (!tab) return `no such tab (tabs: ${tabs.join(", ")})`;
  const next = /^\s*(?:→|>)\s*(.*)/.exec(after.slice(tab.length))?.[1];
  const place = next ? placeNamed(next) : "";
  // The first word is enough when the sentence runs on in capitals ("Web access LAX").
  const isShown = (words: string): boolean => shown.includes(words.toLowerCase());
  if (!place || isShown(place) || isShown(place.split(" ").slice(0, 2).join(" "))) return null;
  return `${tab} shows no "${place}"`;
}

function directionsIn(text: string): Array<{ line: number; before: string; after: string }> {
  return text.split("\n").flatMap((raw, index) => {
    const line = raw.replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&rarr;/g, "→");
    return [...line.matchAll(/Settings(?=\s*(?:→|>)\s*[A-Z])/g)].map((m) => ({
      line: index + 1, before: line.slice(0, m.index + "Settings".length), after: line.slice(m.index + "Settings".length).replace(/^\s*(?:→|>)\s*/, ""),
    }));
  });
}

describe("every Settings direction leads to a place that exists", () => {
  it("in the app, the agent's prompt and the desktop shell", () => {
    let read = 0;
    const wrong = SCANNED.flatMap(filesIn).flatMap((file) => directionsIn(readFileSync(file, "utf-8")).flatMap((said) => {
      read += 1;
      const why = wrongDirection(said.before, said.after);
      return why ? [`${file.replace(/\\/g, "/")}:${said.line}: "Settings → ${said.after.slice(0, 50)}": ${why}`] : [];
    }));
    expect(read).toBeGreaterThan(100);
    expect(wrong).toEqual([]);
  });

  // The sign-ins moved from Account to AI & Models (2027-01-02). What is still on
  // Account is always named by its section, so a bare "Settings → Account" is the old place.
  it("sends nobody to Account for a sign-in", () => {
    const stale = SCANNED.flatMap(filesIn).filter((file) => !SIGN_IN_ROUTES.test(file.replace(/\\/g, "/"))).flatMap((file) =>
      directionsIn(readFileSync(file, "utf-8")).flatMap((said) => {
        const elsewhere = OTHER_SETTINGS.some(([pattern]) => pattern.test(said.before));
        const isOld = /^Account\b(?!\s*(?:→|>)\s*(?:Server|Watching for you|Calendars)\b)/.test(said.after) && !/Watching for you \(Settings$/.test(said.before);
        return isOld && !elsewhere ? [`${file.replace(/\\/g, "/")}:${said.line}: "Settings → ${said.after.slice(0, 50)}"`] : [];
      }));
    expect(stale).toEqual([]);
  });

  it("catches a tab that is gone, a section that is not there, and lets another program's settings be", () => {
    expect(wrongDirection("Connect it in Settings", "Providers.")).toContain("no such tab");
    expect(wrongDirection("Connect it in Settings", "Security → Teleporter")).toContain("Teleporter");
    expect(wrongDirection("Connect it in Settings", "Account, then resend.")).toBeNull();
    expect(wrongDirection("Enable it in System Settings", "Privacy & Security")).toBeNull();
  });
});
