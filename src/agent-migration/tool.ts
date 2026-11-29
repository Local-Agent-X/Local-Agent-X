/**
 * The agent's door into a move from another agent app: when the user says
 * "bring my stuff over from Hermes", the agent looks at what is there
 * (discover) and brings it over (import).
 */
import type { CronService } from "../cron/cron-service.js";
import type { MemoryIndex } from "../memory/index.js";
import { wrapExternalContent } from "../sanitize.js";
import { onProgressOf } from "../tool-execution/internal-args.js";
import { err, ok } from "../tools/result-helpers.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { resolveAgentPath, sessionIdOf } from "../workspace/paths.js";
import { applyMigration, planMigration, type MigrationDeps } from "./apply.js";
import { findInstalls, readInstall, searchedPlaces } from "./locate.js";
import { renderOutcome, renderPlan } from "./report.js";
import { AGENT_LABEL, MIGRATION_PARTS, SOURCE_AGENTS, type MigrationPart, type SourceAgent } from "./types.js";

const ACTIONS = ["discover", "import"] as const;

function sourceOf(args: Record<string, unknown>): SourceAgent | undefined | null {
  if (args.source === undefined || args.source === null || args.source === "") return undefined;
  const s = String(args.source).toLowerCase().replace(/[^a-z]/g, "");
  if (s.startsWith("hermes")) return "hermes";
  if (s.startsWith("openclaw") || s === "claw" || s === "clawdbot" || s === "moltbot") return "openclaw";
  return null;
}

function partsOf(args: Record<string, unknown>): Set<MigrationPart> | string {
  if (!Array.isArray(args.only) || args.only.length === 0) return new Set(MIGRATION_PARTS);
  const unknown = args.only.filter((p) => !MIGRATION_PARTS.includes(p as MigrationPart));
  if (unknown.length) return `only takes ${MIGRATION_PARTS.join(", ")}; got ${unknown.map(String).join(", ")}.`;
  return new Set(args.only as MigrationPart[]);
}

function nothingFound(source: SourceAgent | undefined, path: string | undefined): ToolResult {
  const who = source ? AGENT_LABEL[source] : SOURCE_AGENTS.map((a) => AGENT_LABEL[a]).join(" or ");
  if (path) return ok(`${path} does not look like a ${who} data folder.`);
  return ok(`No ${who} data found on this computer. Looked in: ${searchedPlaces(source).join(", ")}. If it is somewhere else, pass that folder as path.`);
}

async function run(args: Record<string, unknown>, deps: MigrationDeps): Promise<ToolResult> {
  const action = String(args.action ?? "");
  if (!ACTIONS.includes(action as (typeof ACTIONS)[number])) return err(`Unknown action "${action}". One of: ${ACTIONS.join(", ")}.`);
  const source = sourceOf(args);
  if (source === null) return err(`Unknown source "${String(args.source)}". One of: ${SOURCE_AGENTS.join(", ")}.`);
  const parts = partsOf(args);
  if (typeof parts === "string") return err(parts);
  const path = typeof args.path === "string" && args.path.trim() ? resolveAgentPath(args.path.trim(), sessionIdOf(args)) : undefined;

  const installs = findInstalls(source, path);
  if (installs.length === 0) return nothingFound(source, path);

  if (action === "discover") {
    const text = installs.map((found) => {
      const bundle = readInstall(found);
      return renderPlan(bundle, planMigration(bundle, deps, parts));
    }).join("\n\n");
    return ok(wrapExternalContent(text, "migrate_agent"), { found: installs.map((i) => i.agent) });
  }

  if (installs.length > 1) {
    return err(`Both ${installs.map((i) => AGENT_LABEL[i.agent]).join(" and ")} are on this computer. Say which to import with source.`);
  }
  const bundle = readInstall(installs[0]);
  const outcome = await applyMigration(bundle, deps, parts, onProgressOf(args));
  return ok(wrapExternalContent(renderOutcome(bundle, outcome), "migrate_agent", { from: bundle.agent }), {
    from: bundle.agent,
    skills: outcome.skills?.installed.length ?? 0,
    missions: outcome.missions.length,
    chunks: outcome.ingest?.chunksCreated ?? 0,
  });
}

export function createAgentMigrationTool(memory: MemoryIndex, cron: CronService): ToolDefinition {
  return {
    name: "migrate_agent",
    description:
      "Migrate from Hermes Agent or OpenClaw: import the user's memories, past chats, skills and scheduled jobs from another agent app on this computer into Agent X. " +
      "Use it when the user says they are moving, switching or coming over from Hermes or OpenClaw (also Clawdbot / Moltbot), or asks to bring their memory, skills or data across. " +
      "Actions: discover (read-only: what is there and what an import would bring) and import (does it). Run discover first and tell the user what will come over. " +
      "Memory files and chats become searchable memory, with facts drawn from them in the background; the user's own skills become stored skills; " +
      "scheduled jobs become missions that are created switched off. The other app's personality and profile files are shown, not applied. " +
      "API keys and sign-ins are never copied. Importing twice is safe: what already came over is skipped. Nothing in the other app's folder is changed.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        source: { type: "string", enum: [...SOURCE_AGENTS], description: "Which app to move from. Leave out on discover to look for both." },
        only: { type: "array", items: { type: "string", enum: [...MIGRATION_PARTS] }, description: "Bring over only these parts. Default: everything." },
        path: { type: "string", description: "The other app's data folder, when it is not in its usual place." },
      },
    },
    describeCall: (args) => {
      const from = sourceOf(args);
      const what = Array.isArray(args.only) && args.only.length ? args.only.join(", ") : "memories, chats, skills and schedules";
      return `${args.action === "import" ? "Import" : "Look at"} ${what} from ${from ? AGENT_LABEL[from] : "another agent app"}`;
    },
    async execute(args) {
      try {
        return await run(args, { memory, cron });
      } catch (e) {
        return err(`Migration failed: ${(e as Error).message}`);
      }
    },
  };
}
