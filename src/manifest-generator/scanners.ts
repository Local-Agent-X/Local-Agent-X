import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { ROOT, CONFIG_DIR } from "./paths.js";
import type { PageEntry, TabEntry, ToolSummary, AppEntry, ConfigFileEntry } from "./types.js";

/** Pages in public/ that are a desktop window's content, not a page anyone
 *  opens: drive mode's orb (desktop/src/drive-orb.ts) needs the desktop's
 *  window and a drive chat, and the macOS permission sheet
 *  (desktop/src/mac-permission-sheet.ts) the desktop's bridge. Listing the orb
 *  put ~15 tokens in every prompt's App Map for a page the agent can do
 *  nothing with. */
const DESKTOP_WINDOW_PAGES = new Set(["drive-orb.html", "mac-permissions.html"]);

export function scanPages(): PageEntry[] {
  // The SPA in public/app.html serves at "/" and has built-in sections for
  // chat, settings, secrets, etc. — those aren't separate URLs. Only list
  // truly standalone HTML files that the SPA doesn't internalize.
  const pages: PageEntry[] = [
    { name: "Chat", path: "/", description: "Main app SPA — chat, settings, secrets, apps panel all live inside" },
  ];
  const publicDir = join(ROOT, "public");
  try {
    for (const file of readdirSync(publicDir)) {
      if (file.endsWith(".html") && file !== "app.html" && !DESKTOP_WINDOW_PAGES.has(file)) {
        pages.push({ name: file.replace(".html", ""), path: `/${file}`, description: `Standalone page: ${file}` });
      }
    }
  } catch {}
  return pages;
}

export function scanSettingsTabs(): TabEntry[] {
  return [
    { name: "Account", id: "stab-general", description: "OpenAI/Anthropic auth, Claude CLI setup, server config" },
    { name: "AI & Models", id: "stab-ai", description: "Provider selection (xAI, Gemini, OpenAI, Anthropic, local), temperature, max iterations" },
    { name: "Memory", id: "stab-memory", description: "Embedding provider, reranking, conversation import, consolidation" },
    { name: "Media", id: "stab-image", description: "Image/video generation, speech-to-text (Whisper), text-to-speech (Kokoro/Piper)" },
    { name: "Security", id: "stab-security", description: "Tool policy toggles (bash, HTTP, browser), file access modes, approval settings, developer mode" },
    { name: "Secrets", id: "stab-secrets", description: "The vault: stored credentials, their services and approved destinations" },
    { name: "Communication", id: "stab-whatsapp", description: "Chat with the agent from WhatsApp (QR link), Telegram, Discord and Slack (own bot, owner-locked)" },
    { name: "Mobile", id: "stab-mobile", description: "Phone pairing for remote screen, voice and control" },
    { name: "Tools & Integrations", id: "stab-integrations", description: "Connected APIs, MCP servers & custom integration manager" },
    { name: "Protocols", id: "stab-protocols", description: "Saved and learned protocols (reusable workflows)" },
    { name: "Appearance", id: "stab-appearance", description: "Theme and layout" },
    { name: "Usage", id: "stab-usage", description: "Token and cost usage" },
    { name: "HQ", id: "stab-hq", description: "Agent headquarters settings" },
    { name: "Sync", id: "stab-sync", description: "GitHub memory sync, frequency settings, workspace sync" },
  ];
}

export function scanAgentTabs(): TabEntry[] {
  return [
    { name: "Your agents", id: "hub-grid", description: "Personal agents, their drafts, New agent" },
    { name: "Agent page", id: "hub-agent", description: "Chat, drafts, inbox, jobs, settings, activity" },
    { name: "Rooms", id: "hub-rooms", description: "Goals worked on with your agents" },
    { name: "Roles for hand-offs", id: "hub-roles", description: "Role templates chats hand work to" },
    { name: "All runs", id: "hub-runs", description: "Every run, filterable by status" },
  ];
}

// The directories that define tools. The manifest is generated at config load,
// before the tool registry exists, so the catalog is read from source: every
// `name: "…"` with a description in these trees. Collapsed-family members
// (computer_click, protocol_get) appear beside their parent; that is the
// catalog's grain, not the per-turn schema's.
const TOOL_SOURCE_DIRS = [
  "src/tools", "src/memory/tools", "src/ops/tools", "src/protocols", "src/agents",
  "src/agency", "src/cron", "src/auto-build", "src/autopilot", "src/browser",
];

function toolSourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const entry of entries) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) toolSourceFiles(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

export function scanTools(): ToolSummary[] {
  const tools: ToolSummary[] = [];
  const toolFiles = TOOL_SOURCE_DIRS.flatMap((dir) => toolSourceFiles(join(ROOT, dir)));

  for (const filePath of toolFiles) {
    try {
      const content = readFileSync(filePath, "utf-8");
      // Match tool definitions: { name: "xxx", description: "yyy", readOnly: true/false }
      const nameRegex = /name:\s*["'`]([^"'`]+)["'`]/g;
      const descRegex = /description:\s*\n?\s*["'`]([^"'`]+)/g;
      const readOnlyRegex = /readOnly:\s*(true|false)/g;

      const names: string[] = [];
      const descs: string[] = [];
      const readOnlys: boolean[] = [];

      let m;
      while ((m = nameRegex.exec(content)) !== null) names.push(m[1]);
      while ((m = descRegex.exec(content)) !== null) descs.push(m[1].slice(0, 100));
      while ((m = readOnlyRegex.exec(content)) !== null) readOnlys.push(m[1] === "true");

      for (let i = 0; i < names.length; i++) {
        if (!tools.some(t => t.name === names[i])) {
          tools.push({
            name: names[i],
            description: descs[i] || "",
            readOnly: readOnlys[i] || false,
          });
        }
      }
    } catch {}
  }
  return tools;
}

export function scanApps(): AppEntry[] {
  const apps: AppEntry[] = [];
  const appsDir = join(ROOT, "workspace", "apps");
  try {
    for (const name of readdirSync(appsDir)) {
      const appDir = join(appsDir, name);
      try {
        const files = readdirSync(appDir).filter(f => !f.startsWith("."));
        apps.push({ name, path: `workspace/apps/${name}`, files, modifiedMs: statSync(appDir).mtimeMs });
      } catch {}
    }
  } catch {}
  return apps;
}

export function scanConfigFiles(): ConfigFileEntry[] {
  const configs: ConfigFileEntry[] = [
    { path: "config/system-prompt.md", description: "Agent's system prompt — behavior, personality, rules" },
    { path: "config/agent-rules.md", description: "The agent's invariants — injected into every turn, never shed" },
    { path: "config/protected-files.json", description: "List of core files the agent cannot modify" },
    { path: "config/app-manifest.json", description: "This file — auto-generated map of the entire app (read-only)" },
  ];
  try {
    for (const file of readdirSync(CONFIG_DIR)) {
      if (!configs.some(c => c.path === `config/${file}`)) {
        configs.push({ path: `config/${file}`, description: `Config file: ${file}` });
      }
    }
  } catch {}
  return configs;
}
