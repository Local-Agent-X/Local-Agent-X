import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { MANIFEST_PATH } from "./paths.js";
import type { AppManifest } from "./types.js";
import { FLIPPABLE_SETTINGS, SPENDING_CAP_SETTINGS } from "../settings-schema.js";
import { AGENT_DENIED_ROUTES } from "../rbac-agent-denials.js";

/**
 * Security-settings line for the App Map — DERIVED from the settings
 * registry, never hand-typed. A hand-typed copy omitted
 * enableComputerControl and a blocked agent went hunting for a nonexistent
 * toggle endpoint (2026-07-20). Exported for the contract test.
 */
export function securitySettingsLine(): string {
  const fields = FLIPPABLE_SETTINGS.filter((s) => s.owner === "protected").map((s) => s.field).join("/");
  return (
    `- **Security settings** (${fields}) and **spending caps** (${[...SPENDING_CAP_SETTINGS].join("/")}): when the user asks you to change one, use the \`setting\` tool with that field. ` +
    `A change that only narrows what you may do or spend (a capability off, a cap lowered) applies at once; one that widens it asks the user to approve first. ` +
    `That IS how you turn a capability back on at the user's request. Just don't widen one unless the user explicitly asked, ` +
    `and never silently re-enable one to get around a block.`
  );
}

/**
 * The controls only the user changes, DERIVED from the routes the agent is
 * refused. Without it the agent told a user asking to turn the shell sandbox
 * off that LAX "doesn't have a single sandbox mode switch" (2026-10-03).
 */
export function userOnlyControlsLine(): string {
  const named = placesByTab(AGENT_DENIED_ROUTES.flatMap((r) => (r.place ? [r.place] : []))).join("; ");
  return `- **The user's alone through the UI** (no API route of yours changes these): ${named}. Where a dedicated tool exists, it may act on the user's explicit request — \`setting\` for a security field the user asks you to change (widening asks them to confirm), \`request_secret\` for a secret, \`mcp_add_server\` for an MCP server. Without one, say it is theirs to change and where, and do not look for another way.`;
}

/** Each place once, those under one Settings tab said together: the tab's name
 *  was repeated for every control in it, on every turn. A tab named on its own
 *  as well as through its parts says so ("Security itself, and its …"). */
function placesByTab(places: readonly string[]): string[] {
  const tabs = new Map<string, { whole: boolean; parts: string[] }>();
  const elsewhere: string[] = [];
  for (const place of new Set(places)) {
    const [root, tab, ...part] = place.split(" → ");
    if (root !== "Settings" || !tab) { elsewhere.push(place); continue; }
    const entry = tabs.get(tab) ?? { whole: false, parts: [] };
    if (part.length > 0) entry.parts.push(part.join(" → "));
    else entry.whole = true;
    tabs.set(tab, entry);
  }
  const named = [...tabs].map(([tab, { whole, parts }]) => {
    if (parts.length === 0) return `Settings → ${tab}`;
    return whole ? `Settings → ${tab} itself, and its ${parts.join(", ")}` : `Settings → ${tab} → ${parts.join(", ")}`;
  });
  return [...named, ...elsewhere];
}

const require = createRequire(import.meta.url);

/** Build a concise text summary of the manifest for injection into the system prompt. */
export function getManifestSummary(): string {
  let manifest: AppManifest;
  try {
    manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf-8"));
  } catch {
    return "";
  }
  return summarizeManifest(manifest);
}

/** The App Map text for `manifest`. */
export function summarizeManifest(manifest: AppManifest): string {

  // Resolve APP_URL so the agent gets a real URL, not a placeholder
  let appUrl = "http://127.0.0.1:7007";
  try {
    const { getRuntimeConfig } = require("../config.js");
    const rc = getRuntimeConfig();
    appUrl = `http://127.0.0.1:${rc.port}`;
  } catch {}

  const lines: string[] = [
    "## App Map (what you have — use this before building anything new)",
    "",
    "### Pages",
    ...manifest.pages.map(p => `- **${p.name}** (${p.path}) — ${p.description}`),
    "",
    "### Settings Tabs (accessible via Settings page)",
    ...manifest.settingsTabs.map(t => `- **${t.name}** — ${t.description}`),
    "",
    "### Agents Page Tabs",
    ...manifest.agentTabs.map(t => `- **${t.name}** — ${t.description}`),
    "",
    "### Built Apps (each in workspace/apps/<name>/)",
    ...builtAppLines(manifest.apps),
    "",
    "### Bridges",
    `- ${manifest.bridges.join(", ")}`,
    "",
    "### Integrations Available",
    `- ${manifest.integrations.join(", ")}`,
    "- How to connect one, and whether it is ready: `connection_options`",
    "",
    // A count and the way in, not names: the model already holds the tools it
    // was given, and 30 names in scan order cost ~150 tokens on every turn.
    `### Tools: ${manifest.tools.length} total`,
    "The ones not already loaded are found with tool_search.",
    "",
    `### API Routes: ${manifest.apiRoutes.length} endpoints — call via http_request when no dedicated tool fits`,
    ...routeLines(manifest.apiRoutes),
    "",
    "NEVER drive your own app ({{APP_URL}}) with the `browser` tool — use `setting`, the dedicated tools and your API routes instead. The three lanes (setting tool / self_edit / browser) are in your Invariants.",
    "",
    "### Common Operations",
    "- **Change an app setting** (theme, provider, model, temperature, reasoning effort, …): the `setting` tool with that field. It checks the value, applies it, and updates every open window",
    securitySettingsLine(),
    userOnlyControlsLine(),
    "- **Create a project**: use `project_create` tool (name + optional agent_ids); list with `project_list`; add members with `project_add_agent`",
    "- **Spawn agents**: `agent_spawn`",
    "- **Schedule recurring tasks**: the `mission_schedule_create` tool (list/update/toggle/delete siblings)",
    "- **Build a standalone app**: `build_app` sets up `workspace/apps/{name}/` and returns the brief; write the app yourself, then `app_check`",
    "- **Sidebar**: `sidebar_pin` / `sidebar_unpin`; `sidebar_clear` empties its Conversations list on every device (every chat stays on disk and in memory)",
    "",
    "**IMPORTANT**: Before creating anything new, check this map. If it already exists, USE the existing feature via its API route.",
  ];

  return lines.join("\n").replace(/\{\{APP_URL\}\}/g, appUrl);
}

/** How many built apps the App Map names; the rest are a count and a pointer. */
export const APP_MAP_APPS_SHOWN = 10;

/** The App Map rides every turn, so it cannot grow with the user's apps: at
 *  141 apps their list was ~10k characters, and on a local 65k window it
 *  pushed the "How to work" rules out of the prompt (rule-coverage.test.ts).
 *  The most recently changed are named, once each (the folder follows from
 *  the name); `app_list` has every one. */
export function builtAppLines(apps: AppManifest["apps"]): string[] {
  if (apps.length === 0) return ["- No apps built yet"];
  const newest = [...apps].sort((a, b) => (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0)).slice(0, APP_MAP_APPS_SHOWN);
  const rest = apps.length - newest.length;
  const names = newest.map(a => a.name).join(", ");
  return [rest > 0
    ? `- Most recently changed: ${names}; and ${rest} more. \`app_list\` lists every app`
    : `- ${names}`];
}

/** The most characters the API route lines take. The App Map rides every turn
 *  and the routes only ever grow, so past this each resource names fewer of
 *  its paths; every resource is still named. */
export const APP_MAP_ROUTE_CHARS = 2_450;
const MOST_PATHS_PER_RESOURCE = 6;

/** Group API routes by their first /api/<resource> segment so the agent can
 *  discover endpoints without reading all 200+ rows: one line per resource,
 *  its paths said once per method, and the resources that are a plain GET
 *  together on one line. */
export function routeLines(routes: AppManifest["apiRoutes"]): string[] {
  const byResource = new Map<string, { method: string; tail: string }[]>();
  for (const r of routes) {
    const match = r.path.match(/^\/api\/([^/]+)(?:\/(.*))?$/);
    if (!match) continue;
    const list = byResource.get(match[1]) ?? [];
    const tail = match[2] ?? "";
    if (!list.some((e) => e.method === r.method && e.tail === tail)) list.push({ method: r.method, tail });
    byResource.set(match[1], list);
  }
  if (byResource.size === 0) return [];
  const resources = [...byResource].sort(([a], [b]) => (a < b ? -1 : 1));
  for (let paths = MOST_PATHS_PER_RESOURCE; ; paths--) {
    const lines = routeLinesNaming(resources, paths);
    if (paths === 1 || lines.join("\n").length <= APP_MAP_ROUTE_CHARS) return lines;
  }
}

function routeLinesNaming(resources: ReadonlyArray<readonly [string, ReadonlyArray<{ method: string; tail: string }>]>, paths: number): string[] {
  const plainGets: string[] = [];
  const lines: string[] = [];
  for (const [resource, entries] of resources) {
    if (entries.length === 1 && entries[0].method === "GET" && !entries[0].tail) { plainGets.push(resource); continue; }
    const bare: string[] = [];
    const tailsByMethod = new Map<string, string[]>();
    for (const { method, tail } of entries.slice(0, paths)) {
      if (!tail) bare.push(method);
      else tailsByMethod.set(method, [...(tailsByMethod.get(method) ?? []), tail]);
    }
    const said = [...bare, ...[...tailsByMethod].map(([method, tails]) => `${method} ${tails.join(", ")}`)];
    if (entries.length > paths) said.push("…");
    lines.push(`- ${resource}: ${said.join("; ")}`);
  }
  return [
    "`cron: POST; DELETE :id` is POST /api/cron and DELETE /api/cron/:id. `…` means it has more.",
    ...lines,
    ...(plainGets.length > 0 ? [`- Only GET /api/<resource>: ${plainGets.join(", ")}`] : []),
  ];
}
