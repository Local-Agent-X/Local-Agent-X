/**
 * The /api routes the in-process agent principal may never reach.
 *
 * The agent's own http_request / web_fetch self-calls to this server carry the
 * per-process internal agent token (tools/web-egress.ts selfCallAuthHeader),
 * so any route missing from this list is reachable by an injected agent.
 * RBACManager.checkEndpoint matches each prefix as the exact path or a prefix
 * ending at "/", for every method. Each route names what the agent does
 * instead, so the refusal points somewhere and the agent doesn't hunt for
 * another route: `place` is where in Settings, or on the project's own page,
 * the user makes the change themselves; `tool` is the agent's own tool for the same action, which carries
 * the checks the route skips.
 *
 * A route marked `commanded` opens to a chat turn the owner is commanding under
 * Agent in Command (autonomy/agent-in-command.ts `commandedTurn`), as it would
 * to the owner at a terminal (Peter, 2026-12-15: "my main agent should be as
 * free as you when I'm commanding it but not other workers"). Such a turn's
 * self-calls carry the server's commanded-agent token (rbac.ts); every other
 * run's carry the agent token, and stay refused. Only the owner's own controls
 * open this way. The agent's own leash stays closed even then (security, tool
 * policy, session presets, the sandbox, autonomy, rollback, the MCP bridge, who
 * reaches this agent), because it outlasts the turn: a change made while the
 * owner watched would loosen every unattended run after it. So do secrets,
 * egress grants, the audit trail, sync's destination and the raw send routes:
 * a send goes through the send tools, which in the owner's own turn may name
 * anyone (tools/owner-chat-send.ts).
 */
export type AgentDeniedRoute =
  | { prefix: string; place: string; tool?: undefined; commanded?: "open" }
  | { prefix: string; tool: string; place?: undefined; commanded?: undefined };

export const AGENT_DENIED_ROUTES: readonly AgentDeniedRoute[] = [
  // Deny every sensitive sink reachable over HTTP. Benign self-calls
  // (/api/settings, theme, orgs) are not under any of these prefixes.
  { prefix: "/api/secrets", place: "Settings → Secrets" },
  { prefix: "/api/tokens", place: "Settings → Security → Operator credential" },
  { prefix: "/api/plugins", place: "Settings → Tools & Integrations → Plugins" },
  { prefix: "/api/auth", place: "Settings → AI & Models → Your AI accounts" },
  { prefix: "/api/ai-connections", place: "Settings → AI & Models → Your AI accounts" }, // the phone's way to the same sign-ins
  { prefix: "/api/audit", place: "Settings → Security → Audit Log" },
  { prefix: "/api/logs", place: "Settings → Security" },
  { prefix: "/api/manual-reports", place: "Settings → Security → Manual reports" },

  // /api/local-runtimes is EGRESS-GRANTING: a POST/DELETE there rewrites
  // settings.localRuntimes, and every entry becomes an exact host:port the
  // agent's own HTTP tools may then reach (security/layer/security-config.ts
  // manualRuntimeHostPorts → evaluateWebFetch carve-out). Without this denial
  // an injected agent could self-call POST /api/local-runtimes — self-calls
  // auto-carry the internal agent token (tools/web-egress.ts selfCallAuthHeader)
  // — to allowlist an arbitrary LAN host, then egress to it: a confused-deputy
  // privilege escalation that turns "chat may route to a named runtime" into
  // "the agent may name its own egress targets". Denied for ALL methods,
  // matching the path-only shape of the sinks above (deniedEndpoints carries no
  // method scoping); the read-only GET is denied too only because the agent
  // never needs it — its chat/routing path reads runtimes from the in-process
  // cache (local-runtimes getLocalRuntimes), not this route, which exists for
  // the operator settings UI. Keep this in sync with manualRuntimeHostPorts.
  // POST /api/settings refuses the same key from the agent
  // (settings-schema.operator.ts).
  { prefix: "/api/local-runtimes", place: "Settings → AI & Models → Local Runtimes" },

  // /api/security and /api/tool-policy are SELF-GATING: they mutate the very
  // controls that bound the agent. POST /api/security/file-access sets the
  // file-access mode ("unrestricted" widens every write sink), and POST
  // /api/tool-policy/toggle flips the bash/http/browser policy rules. Neither
  // route carries its own operator check, so RBAC is the only thing standing
  // between a blocked agent and its own leash — same confused-deputy shape as
  // /api/local-runtimes above, observed in the wild 2026-07-25. User-owned
  // security controls are changed by the operator UI (which holds a real
  // operator token) or by the `setting` tool, which asks the user to approve.
  { prefix: "/api/security", place: "Settings → Security" },
  { prefix: "/api/tool-policy", place: "Settings → Security → Tool Policy" },
  // POST /api/session-policy sets a session's preset — the one that blocks
  // shell, egress and workspace writes in a high-security or read-only
  // session — for any session id the body names, with no operator check of
  // its own. The agent's own leash again: only the user picks a session's preset.
  { prefix: "/api/session-policy", place: "Settings → Security" },

  // The shell cage, the approval profile and the undo log are self-gating the
  // same way, and none of their routes checks for the operator itself. POST
  // /api/sandbox turns the cage off (mode "host", or acknowledging an
  // unconfined host); POST /api/sandbox/windows-cage removes the Windows
  // fence; POST /api/autonomy/profile raises how much the agent may do without
  // asking; POST /api/rollback/undo copies backups over their originals
  // without passing the file-access gate. The reads go with the writes because
  // the agent needs none of them; its sandbox state and autonomy profile are on
  // /api/system-status.
  { prefix: "/api/sandbox", place: "Settings → Security → Bash Sandbox" },
  { prefix: "/api/autonomy", place: "Settings → Security → Autonomy" },
  { prefix: "/api/rollback", place: "Settings → Security → Rollback" },
  // /api/voices/setup installs, repairs, starts and stops the voice sidecars:
  // host processes outside the cage, run from install scripts and venvs on
  // disk. A write to those needs the owner's card (security/layer/
  // lax-data-catalog.ts), and the app's own scripts can't be written at all, so
  // a turn the owner commands may run them as the owner would from Settings;
  // an unattended run may not. Its engines are the app's own processes, which
  // its orphan sweep spares (voice-setup/process-control.ts).
  { prefix: "/api/voices/setup", place: "Settings → Media → Voice System", commanded: "open" },

  // POST /api/mcp/servers adds a server that runs any command on this
  // computer, with no card; the agent's own path is the mcp_add_server tool,
  // which stays sandboxed and is gated as a tool call. /api/mcp/call and
  // /api/mcp/tools are the bridge the Claude CLI reaches the agent's tools
  // through, on the operator token: a self-call there would run any tool as
  // an "api" call, where no approval card is ever shown. The agent calls its
  // tools directly, so it needs none of them.
  { prefix: "/api/mcp", place: "Settings → Tools & Integrations → MCP Servers" },

  // This machine as an MCP server: the agent may show its status, open a
  // pairing window, revoke a caller and turn serving off (routes/mcp-serve.ts),
  // but turning serving or the home network on, moving a port, Allow,
  // approving an app on this computer and pairing with another Agent X widen
  // who reaches this agent or whom it reaches, so they are the owner's alone
  // (the owner's answer to Q4, 2026-12-01). They all sit under this prefix,
  // and the route refuses any role but the operator's there too.
  { prefix: "/api/mcp-serve/owner", place: "Settings → Tools & Integrations → This machine as an MCP server" },

  // A sync pull writes what the sync repo holds into the data dir, and the
  // agent can write into the sync repo; a configure call points sync at
  // another repository, which the next push uploads the user's memory and
  // sessions to. Only the user starts a pull or changes where sync goes.
  { prefix: "/api/sync", place: "Settings → Sync" },

  // The paired phone's update buttons (update-from-phone.ts): they update and
  // restart the app on a press, and one restarts over running work. The agent's
  // own path is apply_update, which only the owner asks for and which waits.
  { prefix: "/api/updates/phone", place: "Settings → HQ → Updates" },
  // The same update, from the desktop page's own button.
  { prefix: "/api/updates/apply", place: "Settings → HQ → Updates" },

  // A project's instructions are read by its chats as the user's own words
  // (context/project-instructions-section.ts), and the paired phone or the
  // project's page is where the user writes them. The project_* tools are the
  // agent's way to the rest of a project.
  { prefix: "/api/project-page", place: "the project's page, from the sidebar" },

  // A message sent as the user goes out through whatsapp_send / telegram_send,
  // whose policy rows declare who it goes to, so the send rules see the
  // recipient. These routes send to any number or chat the body names with no
  // check at all: a page that talks the agent into a self-call here sends as
  // the user. Nothing in the app's own pages calls them with the agent's token.
  { prefix: "/api/whatsapp/send", tool: "whatsapp_send" },
  { prefix: "/api/telegram/send", tool: "telegram_send" },
];

export const AGENT_DENIED_ENDPOINTS: readonly string[] = AGENT_DENIED_ROUTES.map((r) => r.prefix);
/** What a turn the owner commands is still refused: every route not marked open to it. */
export const COMMANDED_DENIED_ENDPOINTS: readonly string[] = AGENT_DENIED_ROUTES.filter((r) => r.commanded !== "open").map((r) => r.prefix);

/** Whether `pathname` is `prefix` itself or a path under it. */
export function endpointUnder(prefix: string, pathname: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

/** The denied route `pathname` falls under for the agent, or undefined. */
export function agentDeniedRouteFor(pathname: string): AgentDeniedRoute | undefined {
  return AGENT_DENIED_ROUTES.find((r) => endpointUnder(r.prefix, pathname));
}
