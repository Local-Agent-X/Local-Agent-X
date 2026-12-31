import type { Audience, ToolDefinition } from "../types.js";

/**
 * Canonical source of truth for tool→audience tagging.
 *
 * Each entry says "this tool appears in the per-request schema for these
 * audiences" — exhaustive. A tool absent from this map is deferred (loaded
 * only via tool_search).
 *
 * Audiences:
 *   - main-chat:     the main agent's per-turn schema (filtered by message/keyword)
 *   - spawned-agent: agent_spawn sub-agents
 *   - operator:      Operations-phase workers (narrower file/web/memory set)
 */
export const AUDIENCES_BY_TOOL: Record<string, Audience[]> = {
  // Filesystem & code
  read:        ["main-chat", "spawned-agent", "operator"],
  write:       ["main-chat", "spawned-agent", "operator"],
  edit:        ["main-chat", "spawned-agent", "operator"],
  edit_lines:  ["main-chat", "spawned-agent", "operator"],
  multi_edit:  ["main-chat", "spawned-agent", "operator"],
  bulk_replace: ["main-chat", "spawned-agent", "operator"],
  delete_file: ["main-chat"],
  // restore_file mirrors delete_file's surface exactly: it exists to keep the
  // promise delete_file's result text makes, so wherever that text can appear
  // the tool must be resolvable.
  restore_file: ["main-chat"],
  bash:        ["main-chat", "spawned-agent", "operator"],
  // glob/grep reach spawned agents too: the enforcement layer already
  // path-rewrites them for `agent-` sessions (enforce-policy.rewriteWorktreePaths),
  // and a code-working sub-agent that can only shell out via bash is degraded
  // vs main-chat. Read-only discovery (action "read"), spiral-guarded.
  glob:        ["main-chat", "spawned-agent"],
  grep:        ["main-chat", "spawned-agent"],
  // structural_search is grep's symbol-accurate sibling (references and
  // definitions from the language service). Demoted from main-chat 2026-07-13
  // for zero fires in 4 wks; back 2026-11-06: hidden, the chat agent could
  // only grep for who uses a name, and said so when asked what it lacked.
  structural_search: ["main-chat", "spawned-agent"],
  review_changes:    ["main-chat", "spawned-agent"],

  // Web & search
  web_fetch:   ["main-chat", "spawned-agent", "operator"],
  web_search:  ["main-chat", "spawned-agent", "operator"],
  image_search: ["main-chat", "spawned-agent", "operator"],
  // create_chart/preview_document demoted from main-chat 2026-07-13 (zero
  // fires in 4 wks): the office keyword rules (chart|graph|preview) resurface
  // them on the messages that need them; workers keep them eager.
  create_chart: ["spawned-agent", "operator"],
  preview_document: ["spawned-agent", "operator"],
  http_request: ["main-chat", "spawned-agent", "operator"],

  // App self-control
  setting:     ["main-chat", "spawned-agent", "operator"],

  // Tool discovery. Eager for spawned agents too — without it a sub-agent
  // (esp. a weak non-Anthropic model that declines capabilities tool-lessly)
  // can never reach ANY deferred tool, so it's strictly worse than main-chat.
  // The tool-search-nudge middleware that forces weak models to search assumes
  // this is present. Allow-listed templates stay authoritative (this only
  // affects the no-allowlist default surface).
  tool_search: ["main-chat", "spawned-agent"],

  // Vision
  view_image:     ["main-chat", "spawned-agent", "operator"],
  // send_video deferred 2026-07-13 (0 fires/4wks) — the video keyword rule
  // resurfaces it alongside generate_video.
  send_image:     ["main-chat"],
  show_card:      ["main-chat"],
  screen_capture: ["main-chat"],
  // computer (mouse/keyboard) is intentionally DEFERRED — found via tool_search.
  // The tool-search-nudge middleware forces models that decline a capability
  // tool-lessly (e.g. Grok) to search first, so it doesn't need an eager slot.
  // Proactive owner DM — autonomous/scheduled runs keep these eager; the
  // interactive path is keyword-routed (tool-filter.ts: telegram/whatsapp/
  // discord/slack rules) after zero main-chat fires in 4 wks of telemetry (2026-07-13).
  telegram_send:  ["operator", "spawned-agent"],
  // The in-app way a scheduled or background run writes to the user (a
  // reminder): their inbox, and the phone alert for "Your agent writes to you".
  notify_user:    ["operator", "spawned-agent"],
  whatsapp_send:  ["operator", "spawned-agent"],
  discord_send:   ["operator", "spawned-agent"],
  slack_send:     ["operator", "spawned-agent"],
  // Platform self-management — scheduled runs (nightly update check) keep
  // these eager; interactive access is keyword-routed (restart/update rules)
  // after zero main-chat fires in 4 wks. Not spawned-agent (sub-agents must
  // not restart the host).
  restart:           ["operator"],
  check_for_updates: ["operator"],
  apply_update:      ["operator"],
  ocr:            ["spawned-agent", "operator"],

  // Memory
  memory_search:         ["main-chat", "spawned-agent", "operator"],
  // Cross-session recall + date-scoped lookup must be EAGER, not deferred —
  // otherwise the model (esp. non-Anthropic providers on the bridge) can't
  // answer "what did we do on <date>" because the only tool that pulls prior
  // sessions never reaches its schema. This is the date-recall surfacing fix.
  search_past_sessions:  ["main-chat", "spawned-agent", "operator"],
  read_my_logs:          ["spawned-agent"],
  // recall (raw op-message paging) is DELIBERATELY absent: deferred tier per
  // the 2026-07-13 telemetry re-sort — reachable via tool_search plus the
  // keyword router in agent-request/tool-filter.ts.
  memory_save:           ["main-chat", "spawned-agent", "operator"],
  memory_recall:         ["main-chat", "spawned-agent", "operator"],
  memory_get:            ["main-chat"],
  // remember/update_fact/forget promoted to eager 2026-07-13: telemetry
  // showed remember as the single most-fired tool (251/4wks) while DEFERRED —
  // every save paid a tool_search round-trip. update_fact (18) and forget
  // (24) are its correction/deletion siblings; a model that can save eagerly
  // must be able to correct and delete eagerly too. memory_forget (bulk
  // destructive, 0 fires) demoted to deferred — `forget` covers the
  // interactive verb.
  remember:    ["main-chat", "spawned-agent", "operator"],
  update_fact: ["main-chat", "spawned-agent", "operator"],
  forget:      ["main-chat"],
  // memory maintenance ops (reflect/update_profile/stats/consolidate/dream/
  // ingest/memory_forget) are deferred — rare, admin-shaped, reachable via
  // tool_search or a pasted literal call. 2026-06 usage telemetry should
  // confirm before any come back.


  // process_status promoted 2026-07-13: 47 fires/4wks, all paying the
  // tool_search round-trip. The rest of the process family stays deferred
  // (process_start 15 is launch-shaped and keyword/literal-routed).
  process_status: ["main-chat"],

  // Worker-pool observation (submit lives in canonical, not exposed).
  // op_kill/op_redirect stay EAGER: the supervisor must be able to watch and
  // cancel autopilot/scheduled ops without tool_search friction (contract
  // pinned by test/tool-filter-supervisor-surface.test.ts). autopilot_*
  // start/stop/status are deferred — tool_search or literal call.
  op_status:   ["main-chat"],
  op_kill:     ["main-chat"],
  op_redirect: ["main-chat"],

  // Self-edit
  self_edit: ["main-chat"],

  // Asking the user
  // EAGER, and deliberately not routable any other way: a question
  // arrives at the moment the model hits a fork, and a tool it must
  // first tool_search for will not be reached then — it guesses instead, which
  // is the exact failure ask_user exists to remove. There is no keyword that
  // predicts a fork, so the keyword router (tool-filter.ts) cannot stand in for
  // the eager slot the way it does for the 2026-07-13 demotions.
  // NOT operator/spawned-agent: those lanes run unattended, and a question there
  // ends the op with nobody reading it.
  ask_user: ["main-chat"],

  // Planning & tasks
  enter_plan_mode: ["main-chat"],
  exit_plan_mode:  ["main-chat"],
  // The step list reaches spawned workers too: the open-steps completion gate
  // (canonical-loop) seeds and enforces a step plan on every worker run.
  // update_plan is its one writer: beside task_create/task_update (removed
  // 2026-12-13) a run made steps with one and replaced them with the other,
  // then updated ids that were gone (553 errors in 227 runs).
  task_list:       ["main-chat", "spawned-agent"],
  task_get:        ["main-chat", "spawned-agent"],
  update_plan:     ["main-chat", "spawned-agent"],
  // The recap box is for the person reading the chat; a worker's result is read by its caller.
  wrap_up:         ["main-chat"],
  // An offer the person reading the chat taps; a worker hands work back to its caller instead.
  session_start:   ["main-chat"],

  // Protocols (collapsed tool, src/protocols/protocol-tool.ts) and MCP
  // administration: demoted to deferred 2026-07-13 — zero fires in 4 wks.
  // The skill/protocol and mcp keyword rules (tool-filter.ts) resurface them
  // on the messages that name them; tool_search covers the rest.

  // Mission scheduling: deferred — the keyword router's mission_ prefix rule
  // (social keywords) resurfaces the family; tool_search covers the rest.

  // Agents — canonical delegation surface
  agent_list:   ["main-chat"],
  agent_spawn:  ["main-chat"],
  // agent_create stays eager despite 0 fires/4wks — the supervisor-surface
  // contract (test/tool-filter-supervisor-surface.test.ts) pins the full
  // delegation trio on normal messages.
  agent_create: ["main-chat"],
  // agent_new stays eager beside it: "make me an agent" means one on the
  // Agents page, and a deferred agent_new left the chat making a role instead.
  agent_new:    ["main-chat"],

  // Project containers (sibling to agent_* — same eager visibility)
  project_create:    ["main-chat"],
  project_list:      ["main-chat"],
  project_add_agent: ["main-chat"],
  // Project brief — the main agent answers project questions by reading the
  // brief, so it must be eager (not deferred). Spawned agents get both via
  // IDENTITY_TOOLS in tool-search.ts, not here.
  project_brief_read:   ["main-chat"],
  // project_brief_update demoted 2026-07-13 (0 fires/4wks) — the \bproject\b
  // keyword rule resurfaces the whole project_ family on project messages.
  agent_status: ["main-chat"],
  work_note:    ["main-chat", "spawned-agent"],
  // A scratch checkout (agency/scratch-checkout.ts). Main chat only: a worker
  // already works in a worktree of its own, fenced to it.
  scratch_checkout: ["main-chat"],
  // agent_cancel stays eager — same watch-and-cancel contract as op_kill.
  agent_cancel: ["main-chat"],
  agent_output: ["main-chat"],

  // Browser
  browser: ["main-chat", "spawned-agent", "operator"],
  // Android emulator control — mobile-testing counterpart to browser.
  android: ["main-chat", "spawned-agent", "operator"],
  ios: ["main-chat", "spawned-agent", "operator"],

  // Apps. app_create/app_list are deferred — the keyword router's
  // /\bapp\b|dashboard|tracker/ rule surfaces app_* on the messages that
  // need them (same path as email_*/calendar_*).
  build_app: ["main-chat"],
  // build_app's brief ends "then call app_check": wherever one is, the other is.
  app_check: ["main-chat"],
  // Eager beside build_app: the direct-write route needs it before the first
  // app UI write, and a deferred tool would cost a tool_search first.
  app_design_brief: ["main-chat"],
  open_mockup_editor: ["main-chat"],
  // Connector definition — eager wherever build_app is, so the main agent can
  // wire an app's data source. The in-canonical builder gets it directly via
  // BUILDER_AGENT_TOOLS (build-app.ts), not through this map.
  connector_create: ["main-chat"],
  // Eager: the agent that did not know to look for it is the one it is for (a
  // Gmail account walked down the wrong route, 2026-12-31).
  connection_options: ["main-chat"],
  // An app written in chat that needs a program on this PC registers it here,
  // so it restarts with the app. Without it the chat agent could only
  // process_start the program, which nothing restarted after a LAX restart
  // (the Home Remote, 2026-11-16). Eager beside connector_create for that reason.
  app_serve_backend: ["main-chat"],

  // Sidebar — eager main-chat visibility. The keyword router
  // (tool-filter.ts) used to be the only path that surfaced these, but
  // Grok refused to call sidebar_clear on a message containing the word
  // "sidebar" because the indirect route was unreliable. Eager is the
  // right default for user-facing app-state mutations anyway.
  sidebar_pin:   ["main-chat"],
  sidebar_unpin: ["main-chat"],
  sidebar_clear: ["main-chat"],

  // Auto-build orchestrator
  run_build_plan: ["main-chat"],
  build_plan_status:   ["main-chat"],
  build_plan_resume:   ["main-chat"],
  start_app_build:       ["main-chat"],
  holdout_write:         ["main-chat"],
  holdout_seal:          ["main-chat"],
  holdout_judge:         ["main-chat"],
  device_check:          ["main-chat"],
  build_decide:          ["main-chat"],
  build_next:            ["main-chat"],

  // Secrets — request_secret(s) deferred 2026-07-13 (0 fires/4wks); the
  // secret/api-key keyword rule resurfaces the family. list_secrets stays
  // eager (fires, and is the entry point that leads to the other two).
  list_secrets:    ["main-chat"],

  // Office documents — one collapsed tool per family (action param).
  // document/presentation are main-chat eager; spreadsheet/pdf surface via
  // the keyword router for main-chat, eagerly for workers.
  document:     ["main-chat", "spawned-agent", "operator"],
  // Saves a company's look when the user describes it in chat; the Office
  // tools then apply it by code (tools/shared/brand-store.ts).
  brand:        ["main-chat"],
  // Builds and turns on the user's own look for the app window when they
  // ask for one in chat (skins/skin-store.ts).
  skin:         ["main-chat"],
  presentation: ["main-chat", "spawned-agent", "operator"],
  // The figures check the user asks for, from the chat they asked in.
  figures_check: ["main-chat"],
  spreadsheet:  ["spawned-agent", "operator"],
  pdf:          ["spawned-agent", "operator"],

  // Operator-only specialty tools
  email_send: ["spawned-agent", "operator"],
};

/**
 * Stamp each tool's `audiences` field from the canonical map.
 * Called once at registry build time. Idempotent.
 */
export function applyAudiences(tools: ToolDefinition[]): void {
  for (const tool of tools) {
    const audiences = AUDIENCES_BY_TOOL[tool.name];
    if (audiences) tool.audiences = audiences;
  }
}
