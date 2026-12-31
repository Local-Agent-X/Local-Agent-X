/**
 * The agent's map of the app against the app itself: a Settings tab, a chat
 * channel or an integration that exists is one the agent is told about.
 *
 * Until 2026-12-31 these were lists typed by hand beside the app. They named
 * 11 of 33 integrations and two of four channels, and no Brands tab, so the
 * agent did not know what Settings could connect.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILTIN_INTEGRATIONS } from "../integrations/builtins/index.js";
import { getMessagingChannelDefinition, messagingChannelIds } from "../session/channel-registry.js";
import { agentTabsIn, settingsTabsIn } from "./app-page.js";
import { generateManifest } from "./generator.js";
import { summarizeManifest } from "./summary.js";

const page = readFileSync("public/app.html", "utf-8");
const map = summarizeManifest(generateManifest());

describe("the agent's map says what the app has", () => {
  it("names every Settings tab the page switches to, each saying what it holds", () => {
    const panes = new Set([...page.matchAll(/switchTab\('([^']+)'\)/g)].map((m) => `stab-${m[1]}`));
    const tabs = settingsTabsIn(page);
    expect(tabs.length).toBeGreaterThan(5);
    expect(new Set(tabs.map((tab) => tab.id))).toEqual(panes);
    expect(tabs.filter((tab) => !tab.description).map((tab) => tab.name), "give the tab's button a data-about").toEqual([]);
    for (const tab of tabs) expect(map).toContain(`- **${tab.name}** — ${tab.description}`);
  });

  it("names every part of the Agents page, each a real element", () => {
    const parts = agentTabsIn(page);
    // Every top-level list, shelf and page of the hub (id="hub-…" on its own container).
    expect(parts.map((part) => part.id)).toEqual(["hub-grid", "hub-rooms", "hub-roles", "hub-runs", "hub-agent"]);
    expect(parts.filter((part) => !part.name || !part.description)).toEqual([]);
    for (const part of parts) expect(map).toContain(`- **${part.name}** — ${part.description}`);
  });

  it("names every chat channel and every integration, and where to read how each connects", () => {
    const section = (title: string): string => map.split(`### ${title}\n`)[1].split("\n\n")[0];
    for (const id of messagingChannelIds()) expect(section("Bridges")).toContain(getMessagingChannelDefinition(id).displayName);
    const named = section("Integrations Available").split("\n")[0].replace(/^- /, "").split(", ");
    expect(named).toEqual(BUILTIN_INTEGRATIONS.map((integration) => integration.name));
    expect(section("Integrations Available")).toContain("`connection_options`");
  });
});
