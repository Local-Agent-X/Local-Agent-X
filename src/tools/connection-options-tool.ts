import type { ToolDefinition, ToolResult } from "../types.js";

/** connection_options: what integrations/connection-options.ts reads, for the model. */
export const connectionOptionsTool: ToolDefinition = {
  name: "connection_options",
  readOnly: true,
  description:
    "Every way this copy of the app can connect a service or account, read live from what Settings offers: each route's state (connected, can be done now, or not ready and why), what it needs from the user, where it is done and its steps. " +
    "Covers mail, calendars, files and other services, chat channels, MCP servers and model sign-ins. " +
    "Call it first whenever the user wants something connected, signed in to or set up (\"connect my Gmail\"), before opening a website, loading a protocol or asking for a key: one service often has several routes, and one that is listed may not be ready here. Reads only.",
  parameters: {
    type: "object",
    properties: {
      service: { type: "string", description: "The service by its name, e.g. 'Gmail', 'Slack', 'Google Calendar'. Leave out to list everything." },
    },
    required: [],
  },
  async execute(args): Promise<ToolResult> {
    const { connectionRoutes, describeConnectionOptions } = await import("../integrations/connection-options.js");
    return { content: describeConnectionOptions(String(args.service ?? ""), await connectionRoutes()) };
  },
};
