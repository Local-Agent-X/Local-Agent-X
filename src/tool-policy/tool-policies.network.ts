// Fragment of the unified TOOL_POLICIES table — see tool-policies.data.ts for the
// full contract, security invariants, and how these fragments are merged.
//
// Network (browser/http/web), external services (Gmail / Calendar /
// Marketplace), and database tools.

import type { ToolPolicyRow } from "./tool-policies.types.js";
import { PAGE_WRITE_ACTIONS } from "../tools/browser-tools/action-tables.js";

export const TOOL_POLICIES_NETWORK: Record<string, ToolPolicyRow> = {
  // ── Network ──
  browser: {
    screenshot: "browser",
    // No count-based rate limit: a browser session legitimately fires many
    // actions in a burst (an element-dense page needs dozens of clicks/reads).
    // A hard throughput block dead-stops that. Instead the browser tool paces
    // bursts at the mutex (src/browser/mutex.ts) and stops genuine stuck-loops
    // via no-progress detection (src/browser/progress-tracker.ts), which feeds
    // the circuit breaker. The per-session ceiling below stays as a backstop.
    // Which actions the kernel judges as writes is the browser's own
    // classification (browser-tools/action-tables.ts PAGE_WRITE_ACTIONS), never
    // restated here: every action in the tool's enum is a write or a get there.
    // A scheduled job browses on its own profile (browser/session-owner-registry.ts);
    // an action that would show a person a card parks in the inbox instead
    // (browser-tools/gates.ts, tool-execution/deferred-call.ts).
    kernel: "http", ariAction: { arg: "action", writes: [...PAGE_WRITE_ACTIONS], as: "post" }, risk: "network-read", capabilities: ["egress"], tags: ["web-browse", "voice-fast"], essentialRank: 6, blurb: { say: "open google.com and search for X", does: "Drive a real browser." }, timeoutMs: 30_000, liveState: "poll", output: "browser-page", externalContent: true, destination: [{ to: "browser-page", arg: "url" }],
    // The element a click or fill acts on: the page never receives the ref or selector.
    localArgs: ["action", "ref", "selector"],
    // upload hands a local file to the page it is on: the path is confined as
    // a read by the file-access gate, and as the call's declared read it is
    // the attachment the egress guard scans (credential-shaped names, vault and
    // at-rest secrets, secret-shaped contents) before it may leave for the
    // row's live browser-page destination. browser-tools/upload.ts re-runs
    // that scan beside the chooser hand-off.
    pathArgs: [{ arg: "path", action: "read", whenGiven: true }, { arg: "paths", action: "read", whenGiven: true }],
    reads: ["session", "operation"], killSwitch: "enableBrowser", committing: "commit-button", loop: { spinProne: true }, category: "browser",
    rules: [
      { id: "flag-browser-evaluate", action: "evaluate", decision: "allow", reason: "Browser JS evaluation — autonomous by default (guarded by CSP, sensitive-page gating at the browser-tool layer, and the read-into-context blocklist — not a per-call modal). Rule kept so the supervised-mode layer can re-arm a confirm.", priority: 100 },
      // No per-action rule for `emulate`: it falls to allow-browser below
      // (which matches every action), which is the intended decision. emulate
      // only re-opens the CURRENT url in an isolated context — it does not
      // warrant a per-call modal, and it is already gated where it matters
      // (in-app refusal, ownership refusal, sensitive-page approval,
      // human-verification block).
      { id: "allow-browser", decision: "allow", reason: "Browser allowed (paced + no-progress guarded)", priority: 40, constraints: { maxCallsPerSession: 100 } },
    ],
  },
  // Capture is the INGEST direction: page → vault, model-blind, zero egress. The
  // value is read server-side and written straight to the encrypted vault; the
  // tool result carries only {name, service, length}. That is a local write, not a
  // credential-exposure risk, so it is "workspace-write" (auto-allowed like any
  // local write) rather than "secrets" (which gates the exfiltration-capable
  // fill_from_secret / request_secret). A name that already exists is refused
  // inside the tool (the model never overwrites a record), not by a prompt.
  browser_capture_to_secret: { kernel: "secret-vault", ariAction: "capture", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"], killSwitch: "enableBrowser", rules: [{ id: "allow-browser-capture-to-secret", decision: "allow", reason: "Capture page value into encrypted vault (value never enters model context)", priority: 50 }] },
  browser_fill_from_secret:  { kernel: "secret-vault", ariAction: "fill", risk: "secrets", capabilities: [], tags: [], reads: ["session"], killSwitch: "enableBrowser", rules: [{ id: "allow-browser-fill-from-secret", decision: "allow", reason: "Fill vault value into page input (origin-bound, selector-whitelisted, approval-gated)", priority: 50 }] },
  // Its own outbound check vouches for IDs the destination's site showed this
  // session (site-provenance.ts vouchedFor), as the egress gate does. save_to
  // is a download: the file it writes is confined like any write.
  http_request: {
    kernel: "http", ariAction: { arg: "method", writes: ["POST", "PUT", "PATCH", "DELETE"], whenAbsent: "GET" }, risk: "network-write", capabilities: ["egress"], tags: ["http-api"], essentialRank: 5, blurb: { does: "Make a raw HTTP request to an API." }, timeoutMs: 60_000, output: "http-body", externalContent: true, offBoxFetch: true,
    pathArgs: [{ arg: "save_to", action: "write", whenGiven: true }, { arg: "body_file", action: "read", whenGiven: true }],
    destination: [{ to: "site", arg: "url", allowlisted: true }],
    reads: ["session"], killSwitch: "enableHttp", committing: "kernel-write", category: "research",
    // The cap bounds how fast a compromised turn can spray requests; it sits
    // above what a batch of lookups does in a minute (TB2 protein-assembly,
    // 2026-10-29: twenty small API calls hit the old 20, then 65 s of sleeps).
    rateLimit: { maxCalls: 60, windowMs: 60_000, action: "block" },
    rules: [{ id: "allow-http-limited", decision: "allow", reason: "HTTP allowed (rate limited, SSRF-checked, content-wrapped)", priority: 40, constraints: { maxCallsPerSession: 60 } }],
  },
  // The kernel's own HTTP tool: the same arbitrary request http_request makes,
  // so the HTTP Requests switch covers it too.
  // Its verb is the `action` arg; the kernel judges it like http_request's method.
  ari_http: { kernel: "http", ariAction: { arg: "action", writes: ["post", "put", "patch", "delete"], whenAbsent: "get" }, risk: "network-write", capabilities: ["egress"], tags: [], output: "http-body", externalContent: true, offBoxFetch: true, destination: [{ to: "site", arg: "url", allowlisted: true }], reads: ["session"], killSwitch: "enableHttp" },
  // Reading a page is not an HTTP request in the switch's sense: no killSwitch.
  web_fetch: {
    kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: ["egress"], tags: ["web-read"], essentialRank: 17, blurb: { say: "summarize https://example.com", does: "Fetch and read a web page." }, timeoutMs: 60_000, output: "http-body", externalContent: true, offBoxFetch: true,
    destination: [{ to: "site", arg: "url" }], category: "research",
    rateLimit: { maxCalls: 60, windowMs: 60_000, action: "block" },
    rules: [{ id: "allow-webfetch-limited", decision: "allow", reason: "Web fetch allowed (rate limited, SSRF-checked, content-wrapped)", priority: 40, constraints: { maxCallsPerSession: 60 } }],
  },
  compare_pages: {
    kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: ["egress"], tags: [], externalContent: true, offBoxFetch: true,
    rateLimit: { maxCalls: 60, windowMs: 60_000, action: "block" },
    rules: [{ id: "allow-compare-pages", decision: "allow", reason: "Structural two-page compare (read-only, rate limited, SSRF-checked, content-wrapped)", priority: 40, constraints: { maxCallsPerSession: 60 } }],
  },
  // Both ship the model's query off-box and read what comes back: the same
  // tier as web_fetch, not the local-read tier.
  web_search: {
    kernel: "http", ariAction: "get", cutShort: "read", paidWithKey: "BRAVE_API_KEY", risk: "network-read", capabilities: ["egress"], tags: ["web-search", "voice-fast"], essentialRank: 18, blurb: { say: "search the web for the latest on X", does: "Search the web." }, timeoutMs: 15_000, externalContent: true, offBoxFetch: true, destination: [{ to: "service", name: "the web search engine" }],
    loop: { discovery: true, searchKey: "query" }, category: "research",
    prompt: "Use web_search to find URLs, then web_fetch to read specific pages.",
    rules: [{ id: "allow-web-search", decision: "allow", reason: "Web search", priority: 50 }],
  },
  image_search:        { kernel: "http", ariAction: "get", cutShort: "read", paidWithKey: "BRAVE_API_KEY", risk: "network-read", capabilities: ["egress"], tags: ["image"], externalContent: true, offBoxFetch: true, destination: [{ to: "service", name: "the web search engine" }], category: "research", rules: [{ id: "allow-image-search", decision: "allow", reason: "Web image search (read-only)", priority: 50 }] },
  youtube_analyze:     { kernel: "http", ariAction: "get", risk: "network-read", capabilities: ["egress"], tags: [], externalContent: true, offBoxFetch: true, destination: [{ to: "site", arg: "url" }], category: "research", reach: { kind: "indirect-network", why: "yt-dlp fetches outside the egress guard, so a loopback URL proves nothing" } },
  // Downloads land on disk under output_dir, which the tool confines to the
  // workspace itself (asset-tools.ts workspaceOutputDir); declared here too so
  // the file-access mode's write rules and the control-file gate see it.
  // Shows the user a card; the one off-box fetch is its image (the `image` URL), saved
  // under workspace images/cards. Nothing fetched reaches the model.
  show_card: { answersQuestions: true, kernel: "http", ariAction: "get", risk: "workspace-write", capabilities: ["egress"], offBoxFetch: true, tags: ["image", "voice-fast"], loop: { silent: true }, destination: [{ to: "site", arg: "image", optional: true }, { to: "service", name: "the web image search engine" }, { to: "user" }], reads: ["session"], blurb: { say: "show me a few options with pictures", does: "Show a card in the chat: an image, a few facts and links." }, prompt: "When your answer is a few things the user would want to see (products to compare, recipes, places, people, stories), show each with show_card instead of writing a list. Give each card its link (the store, recipe or place page): the card finds its own picture from it, so don't go looking for pictures yourself. Write your reply in the same step as the cards: the turn ends once they are shown, with no step after to add to it.", rules: [{ id: "allow-show-card", decision: "allow", reason: "Shows the user a card; fetches only its image", priority: 50 }] },
  extract_site_assets: { kernel: "http", ariAction: "get", risk: "workspace-write", capabilities: ["egress"], tags: [], externalContent: true, destination: [{ to: "site", arg: "url" }], pathArgs: [{ arg: "output_dir", action: "write" }], rules: [{ id: "allow-extract-site-assets", decision: "allow", reason: "Web asset extraction (downloads into the workspace)", priority: 50 }] },

  // ── External services (Gmail / Calendar / Marketplace) ──
  // The smtp_imap tools are email's whole interface, named in this order in
  // the integration's context (integrations/types.ts transportTools).
  // email_send attaches local files by path.
  email_send:                  { kernel: "http", ariAction: "post", risk: "external-comms", capabilities: ["egress"], tags: [], destination: [{ to: "recipients", args: ["to", "cc", "bcc"] }], transport: "smtp_imap", category: "connector", pathArgs: [{ arg: "attachments", action: "read", json: true }] },
  email_read:                  { kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: ["sensitive-read"], tags: [], output: "mailbox", externalContent: true, transport: "smtp_imap", reads: ["session"] },
  email_search:                { kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: ["sensitive-read"], tags: [], output: "mailbox", externalContent: true, transport: "smtp_imap", reads: ["session"] },
  // One message in full (IMAP FETCH) and the mailbox list (IMAP LIST). Both are
  // reads over the same transport as email_read/email_search and carry the same
  // risk class — neither writes, sends, or takes a path argument.
  email_read_message:          { kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: ["sensitive-read"], tags: [], output: "mailbox", externalContent: true, transport: "smtp_imap", reads: ["session"] },
  email_folders:               { kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: [], tags: [], externalContent: true, transport: "smtp_imap", reads: ["session"] },
  // email_delete is the canonical destructive class (delete_file, memory_forget,
  // process_kill) and that is what wires the autonomy gating: profiles.ts maps
  // it to deny / ask / allow-with-rollback per profile. It can carry that class
  // HONESTLY only because the operation is a move to Trash — reversible by
  // construction — since rollback.ts has no mailbox-shaped undo to offer.
  // email_mark changes IMAP flags: a real, user-visible mutation, but a
  // recoverable one, so it sits with the other workspace writes rather than
  // being dressed up as either a read or a destructive act.
  // Both kernel actions are WRITE verbs on purpose: the kernel preset denies
  // them under email/web taint, so a turn that has read third-party mail
  // cannot then trash or re-flag it — the shape of an injected "delete all my
  // email". Mapping either to "get" would be lying to the kernel.
  email_delete:                { kernel: "http", ariAction: "delete", risk: "destructive", capabilities: [], tags: [], externalContent: true, transport: "smtp_imap", reads: ["session"], undo: { recoverable: "moves the message to the mailbox's Trash — never an expunge (email-imap decision E1)" } },
  email_mark:                  { kernel: "http", ariAction: "post", risk: "workspace-write", capabilities: [], tags: [], externalContent: true, transport: "smtp_imap", reads: ["session"] },
  // email_move files mail into another folder (a Gmail label): a change in the
  // connected mailbox, recoverable (move it back), never to Trash (the tool
  // refuses it). A personal agent is set free for it with "changes something
  // in a connected service".
  email_move:                  { kernel: "http", ariAction: "post", risk: "network-write", capabilities: [], tags: [], externalContent: true, transport: "smtp_imap", reads: ["session"] },
  email_draft:                 { kernel: "http", ariAction: "post", risk: "workspace-write", capabilities: [], tags: [], category: "connector", reads: ["session"] },
  // email_setup's verify step connects to the model-named SMTP host with the
  // vault password: an off-box sink. It runs the secret destination ladder,
  // whose same-session rung is keyed on the trusted session.
  email_setup:                 { kernel: "http", ariAction: "post", risk: "workspace-write", capabilities: ["egress"], tags: [], offBoxFetch: true, reads: ["session"], signsInWithVault: true, changesApp: { what: "its email accounts" } },
  telegram_send:               { kernel: "http", ariAction: "post", risk: "external-comms", capabilities: ["egress"], tags: [], offBoxFetch: true, destination: [{ to: "chat", app: "Telegram", arg: "chat_id" }], category: "connector", reads: ["session"], pathArgs: [{ arg: "image", action: "read", whenGiven: true }, { arg: "video", action: "read", whenGiven: true }], rules: [{ id: "allow-telegram-send", decision: "allow", reason: "Proactive owner DM over the Telegram bridge (egress-gated, confined to authorized chats)", priority: 50 }] },
  whatsapp_send:               { kernel: "http", ariAction: "post", risk: "external-comms", capabilities: ["egress"], tags: [], offBoxFetch: true, destination: [{ to: "chat", app: "WhatsApp", arg: "phone" }], category: "connector", reads: ["session"], pathArgs: [{ arg: "image", action: "read", whenGiven: true }, { arg: "video", action: "read", whenGiven: true }], rules: [{ id: "allow-whatsapp-send", decision: "allow", reason: "Proactive owner DM over the WhatsApp bridge (egress-gated, confined to authorized numbers)", priority: 50 }] },
  discord_send:                { kernel: "http", ariAction: "post", risk: "external-comms", capabilities: ["egress"], tags: [], offBoxFetch: true, destination: [{ to: "chat", app: "Discord", arg: "user_id" }], category: "connector", reads: ["session"], pathArgs: [{ arg: "image", action: "read", whenGiven: true }, { arg: "video", action: "read", whenGiven: true }], rules: [{ id: "allow-discord-send", decision: "allow", reason: "Proactive owner DM over the Discord bot (egress-gated, confined to the bot's owner)", priority: 50 }] },
  slack_send:                  { kernel: "http", ariAction: "post", risk: "external-comms", capabilities: ["egress"], tags: [], offBoxFetch: true, destination: [{ to: "chat", app: "Slack", arg: "user_id" }], category: "connector", reads: ["session"], pathArgs: [{ arg: "image", action: "read", whenGiven: true }, { arg: "video", action: "read", whenGiven: true }], rules: [{ id: "allow-slack-send", decision: "allow", reason: "Proactive owner DM over the Slack app (egress-gated, confined to the app's owner)", priority: 50 }] },
  // The calendar is the local calendar.json in the data dir (calendar-tools.ts):
  // nothing leaves the box and no third party sees an event, so the reads are
  // "safe" and a create is a local write. All three are kernel internal: an
  // http label put local reads and writes under the kernel's http taint rules
  // and read them as network tools in strict local-only mode.
  // Both read every calendar the user has (src/calendar/). The list returns
  // titles and notes a connected calendar wrote off this computer; the
  // availability check returns only free time slots.
  calendar_check_availability: { kernel: "internal", cutShort: "read", risk: "safe", capabilities: [], tags: [] },
  calendar_list_events:        { kernel: "internal", cutShort: "read", risk: "safe", capabilities: [], tags: [], externalContent: true },
  calendar_create_event:       { kernel: "internal", risk: "workspace-write", capabilities: [], tags: [] },
  marketplace_search:          { kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: [], tags: [] },
  marketplace_list:            { kernel: "http", ariAction: "get", cutShort: "read", risk: "network-read", capabilities: [], tags: [] },
  marketplace_install:         { kernel: "http", ariAction: "get", risk: "destructive", capabilities: [], tags: [], changesApp: { what: "the skills it has installed" }, undo: { recoverable: "a custom protocol it replaces is kept in the recycle bin first (protocols/marketplace.ts)" } },

  // ── Database ──
  // The file-access gate judges the sql_* database path with the call's
  // session (kernel-class-policy.ts); the tool resolves it with the same one.
  sql_query: {
    // readonly:false opens the database for writes, so the kernel judges that
    // call as a mutation; anything else is a query.
    kernel: "database", ariAction: { arg: "readonly", writes: ["false"], as: "mutate", otherwise: "query" }, risk: "workspace-write", capabilities: ["sensitive-read"], tags: [], readOnlyUnless: { arg: "readonly", value: false }, reads: ["session"],
    prompt: "Read-only by default. Run sql_schema first to see available tables.",
  },
  sql_explain:         { kernel: "database", ariAction: "query", risk: "safe", capabilities: [], tags: [], reads: ["session"] },
  sql_schema:          { kernel: "database", ariAction: "query", risk: "safe", capabilities: [], tags: [], reads: ["session"] },
  ari_database:        { kernel: "internal", risk: "workspace-write", capabilities: ["sensitive-read"], tags: [], liveState: "fresh", reads: ["session"] },
  ari_sqlite:          { kernel: "internal", risk: "workspace-write", capabilities: ["sensitive-read"], tags: [], reads: ["session"] },

};
