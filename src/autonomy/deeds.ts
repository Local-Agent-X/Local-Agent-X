/**
 * What an agent does with its tools, in words a person can check against what
 * happens: the settings and an agent's instructions name these when they say
 * what asks (asking-rules-text.ts). Each stands for the tools that do it, and
 * whether it asks is read from those tools' own policy rows, so a text can't
 * keep a claim the rows dropped. `asking-rules-calls.test.ts` puts a real call
 * through the gates for every one, under every setting.
 *
 * The first deed of a risk stands for every tool of that risk no other names.
 * Say what the tools do and no more: a press on a web page is not here, because
 * a page's button has no row (tools/browser-tools/commit-names.ts).
 */
import type { ToolRisk } from "../tool-registry.js";
import { classifyToolRisk } from "./risk.js";

export interface Deed {
  /** After "it may": "move email". */
  doing: string;
  /** After "asks before": "moving email". */
  before: string;
  tools: readonly string[];
  /** For one with no policy row of its own: a server's tools, and a command
   *  read as a publish (publish-operation.ts). */
  risk?: ToolRisk;
  /** Only a personal agent has the tool. */
  agentOnly?: true;
}

export const DEEDS: readonly Deed[] = [
  { doing: "write files, and make or change apps, documents and jobs", before: "writing files, or making or changing apps, documents or jobs", tools: ["write", "edit", "app_create", "document", "mission_schedule_create"] },
  { doing: "mark email, save drafts and add calendar events", before: "marking email, saving drafts or adding calendar events", tools: ["email_mark", "email_draft", "calendar_create_event"] },
  { doing: "set up an email account or a connector", before: "setting up an email account or a connector", tools: ["email_setup", "connector_create"] },
  { doing: "run commands and programs on this computer", before: "running commands and programs on this computer", tools: ["bash", "process_start"] },
  { doing: "click and type in other apps or on a phone", before: "clicking and typing in other apps or on a phone", tools: ["computer", "android", "ios"] },
  { doing: "use the tools of an MCP server you connected", before: "using a tool of an MCP server you connected", tools: [], risk: "shell" },
  { doing: "send requests to a service's API", before: "sending a request to a service's API", tools: ["http_request", "ari_http"] },
  { doing: "move email", before: "moving email", tools: ["email_move"] },
  { doing: "run a helper script of its own that changes something", before: "running a helper script of its own that changes something", tools: ["helper_run"], agentOnly: true },
  { doing: "send email and chat messages", before: "sending email or chat messages", tools: ["email_send", "telegram_send", "whatsapp_send", "discord_send", "slack_send"] },
  { doing: "delete files, email, apps, jobs and memories", before: "deleting files, email, apps, jobs or memories", tools: ["delete_file", "email_delete", "app_delete", "mission_schedule_delete", "forget"] },
  { doing: "stop programs, tasks and agents", before: "stopping programs, tasks or agents", tools: ["process_kill", "process_restart", "op_kill", "agent_cancel", "autopilot_stop"] },
  { doing: "install from the marketplace, and update or change LAX itself", before: "installing from the marketplace, or updating or changing LAX itself", tools: ["marketplace_install", "apply_update", "self_edit"] },
  { doing: "push code, deploy and release", before: "pushing code, deploying or releasing", tools: [], risk: "publish" },
];

export const riskOfDeed = (deed: Deed): ToolRisk => deed.risk ?? classifyToolRisk(deed.tools[0]);

/** The deeds of these risks, in order. */
export const deedsOf = (risks: readonly ToolRisk[]): Deed[] => DEEDS.filter((deed) => risks.includes(riskOfDeed(deed)));
