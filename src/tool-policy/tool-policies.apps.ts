// Fragment of the unified TOOL_POLICIES table — see tool-policies.data.ts for the
// full contract, security invariants, and how these fragments are merged.
//
// Media generation/capture, apps, issues/tasks, operations/worker-pool,
// autopilot, app-build pipeline, UI/state/config, diagnostics/planning, and
// structured workspace documents.

import type { ToolPolicyRow } from "./tool-policies.types.js";

export const TOOL_POLICIES_APPS: Record<string, ToolPolicyRow> = {
  // ── Media generation / capture ──
  // A scheduled job may make images: what a call may bill is decided by the
  // paid-API switch (image-tools/paid-media.ts), the same in every context.
  // generate_image reads the engine pinned to a scheduled run's session
  // (image-tools/image-engine.ts); edit_image's path args stamp it anyway.
  generate_image: { io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: ["image"], essentialRank: 21, offBoxFetch: true, timeoutMs: 300_000, destination: [{ to: "service", name: "the image generation service" }], reads: ["session"], rateLimit: { maxCalls: 20, windowMs: 60_000, action: "block" }, rules: [{ id: "allow-generate-image", decision: "allow", reason: "Image generation allowed (rate limited)", priority: 40, constraints: { maxCallsPerSession: 20 } }] },
  // The source image, mask, reference images and a video's pinned first and
  // last frame are read off disk when they name local files (tools/shared/
  // media-path.ts resolveLocalImagePath); a URL or data: value resolves inside the
  // workspace and passes. reference_images arrives as a real array or, from
  // some models, a JSON-encoded string. generate_video waits on xAI for up to
  // six minutes and then downloads the clip, hence its timeout.
  edit_image: { io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: ["image"], essentialRank: 22, offBoxFetch: true, timeoutMs: 300_000, destination: [{ to: "service", name: "the image generation service" }], pathArgs: [{ arg: "image", action: "read", opens: "image" }, { arg: "mask", action: "read", opens: "image" }], rateLimit: { maxCalls: 20, windowMs: 60_000, action: "block" }, rules: [{ id: "allow-edit-image", decision: "allow", reason: "Image editing allowed (rate limited)", priority: 40, constraints: { maxCallsPerSession: 20 } }] },
  generate_video: { io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: ["video"], essentialRank: 23, offBoxFetch: true, timeoutMs: 480_000, destination: [{ to: "service", name: "the video generation service" }], pathArgs: [{ arg: "reference_images", action: "read", json: true, opens: "image" }, { arg: "first_frame", action: "read", opens: "image" }, { arg: "last_frame", action: "read", opens: "image" }], rateLimit: { maxCalls: 5, windowMs: 60_000, action: "block" }, rules: [{ id: "allow-generate-video", decision: "allow", reason: "Video generation allowed (rate limited)", priority: 40, constraints: { maxCallsPerSession: 5 } }] },
  camera_capture: { answersQuestions: true, io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: [], liveState: "poll", offBoxFetch: true },
  screen_capture: { answersQuestions: true, screenshot: "desktop", io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: ["voice-fast"], reads: ["session"], blurb: { say: "take a screenshot of my screen", does: "Capture the screen." }, liveState: "poll", offBoxFetch: true, category: "computer" },
  // Mouse/keyboard actuation. io:"internal" — it has no data-I/O sink the
  // run rules check for taint; it's an ACTUATOR. The policy rule allows it so it isn't
  // default-denied; the REAL gates are the off-by-default enableComputerControl
  // kill-switch (pre-dispatch, runs before this rule), the OS Accessibility
  // grant (driver), and risk:"shell" (top autonomy tier → confirm-risky/
  // autonomous profiles still gate the call).
  // Only typed `text` reaches the other app as data: the pointer and chord
  // arguments carry nothing.
  // look:true returns the screen after the action, the same off-box image
  // screen_capture sends, so the row carries the same facts (offBoxFetch,
  // reads: session — the frame it maps screenshot pixels from is per chat).
  computer:       { io: "internal", risk: "shell", capabilities: ["egress"], tags: [], liveState: "poll", destination: [{ to: "foreground-app" }], reads: ["session"], offBoxFetch: true, screenshot: "desktop",
    localArgs: ["action", "x", "y", "from_x", "from_y", "to_x", "to_y", "button", "target", "keys", "hold_ms", "steps", "until", "still_ms", "dx", "dy", "space", "look", "look_controls", "control", "ms", "commits"], killSwitch: "enableComputerControl", category: "computer", readOnlyActions: ["windows", "controls", "zoom", "screen_size", "position"], rules: [{ id: "allow-computer", decision: "allow", reason: "Mouse/keyboard control allowed at policy layer; gated by enableComputerControl + OS permission + risk tier", priority: 40 }] },
  ocr:            { io: "internal", risk: "safe", capabilities: [], tags: ["image", "voice-fast"], pathArgs: [{ arg: "path", action: "read" }], rules: [{ id: "allow-ocr", decision: "allow", reason: "OCR text extraction (read-only)", priority: 50 }] },
  // Genuinely "shell": every action spawns a real adb/emulator subprocess
  // (unlike `computer`, which drives OS input APIs with no child process at
  // all) — io:"shell" gives it the real taint/audit pipeline instead of
  // pretending it's actuator-only. apk_path is gated UNCONDITIONALLY (no
  // forActions) — it's simply absent on every action but install_apk, so
  // this is the one path-gating shape that doesn't need every other action
  // listed too (a forActions spec fails closed: an action in none of them
  // gets denied outright, which would brick tap/screenshot/etc here).
  // Typed text lands in whatever app is on the device's screen, which the
  // check cannot name; open_url sends the URL to its site.
  android:        { readOnlyActions: ["list_devices", "list_apps"], answersQuestions: { forActions: ["screenshot"] }, screenshot: "device", io: "shell", ioAction: "exec", risk: "shell", capabilities: ["shell"], tags: ["device"], destination: [{ to: "site", arg: "url", forActions: ["open_url"] }, { to: "unknown", label: "the app on the Android device" }],
    reach: { kind: "local-device", why: "adb reaches a plugged-in device or an emulator on this box" }, pathArgs: [{ arg: "apk_path", action: "read" }], rules: [{ id: "allow-android", decision: "allow", reason: "Android emulator/device control allowed at policy layer (subprocess spawn via adb/emulator, same tier as bash)", priority: 40 }] },
  // The iPhone twin of android (src/ios): the Simulator through xcrun/idb, a
  // USB iPhone through pymobiledevice3/devicectl. Same sinks, same tier.
  ios:            { readOnlyActions: ["list_devices", "list_apps"], answersQuestions: { forActions: ["screenshot"] }, screenshot: "device", io: "shell", ioAction: "exec", risk: "shell", capabilities: ["shell"], tags: ["device"], destination: [{ to: "site", arg: "url", forActions: ["open_url"] }, { to: "unknown", label: "the app on the iOS Simulator or iPhone" }],
    reach: { kind: "local-device", why: "xcrun, idb and pymobiledevice3 reach a USB iPhone or a Simulator on this box" }, pathArgs: [{ arg: "app_path", action: "read" }], rules: [{ id: "allow-ios", decision: "allow", reason: "iOS Simulator/device control allowed at policy layer (subprocess spawn via xcrun/idb/pymobiledevice3, same tier as bash)", priority: 40 }] },

  // ── Apps (app_* glob) ──
  app_create:      { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { does: "Create a new app scaffold." } },
  app_update:      { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: [] },
  app_read:        { io: "internal", risk: "safe", capabilities: [], tags: [] },
  app_action:      { io: "internal", risk: "workspace-write", capabilities: [], tags: [] },
  app_query:       { io: "internal", risk: "safe", capabilities: [], tags: [] },
  app_list:        { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "List your apps." } },
  app_delete:      { io: "internal", risk: "destructive", capabilities: [], tags: [], undo: { recoverable: "the app's files and its stored state both go to the recycle bin (app-runtime/registry.ts)" } },
  // Every action mutates the app registry — grant/revoke rewrite an app's ACL,
  // suspend/activate/archive flip its lifecycle state. There is no read-only
  // action (app_read/app_query are the readers), so the tier is the sibling
  // mutator one, not "safe". It was "safe", which made isCommittingTool() answer
  // false: a real permission grant scored as zero committed work and did not
  // suppress failover, so a replayed turn could double-grant. All actions are
  // reversible, so it is not "destructive" like app_delete.
  app_permissions: { io: "internal", risk: "workspace-write", capabilities: [], tags: [], changesApp: { what: "what its apps may do" } },

  // ── Issues / tasks (issue_* / task_* globs) ──
  issue_create:   { io: "internal", risk: "workspace-write", capabilities: [], tags: ["issues"] },
  issue_list:     { io: "internal", risk: "safe", capabilities: [], tags: ["issues"], loop: { discovery: true } },
  // Wakes other agents through the canonical invoke door (spawn lineage from the session).
  issue_update:   { io: "internal", risk: "workspace-write", capabilities: [], tags: ["issues"], reads: ["session"] },
  issue_checkout: { io: "internal", risk: "workspace-write", capabilities: [], tags: ["issues"] },
  issue_release:  { io: "internal", risk: "workspace-write", capabilities: [], tags: ["issues"], publish: { nothing: "releases the agent's lock on a task-board issue; nothing leaves the machine" } },
  issue_search:   { io: "internal", risk: "safe", capabilities: [], tags: ["issues"], loop: { discovery: true } },
  // The task list and the sidebar's entries are LAX's own bookkeeping: an
  // "always allow" covers the whole tool, since no call reaches a file, a
  // program, a network or a person. A task carries the session that made it,
  // so the open-steps gate scopes "unfinished work" to this conversation.
  task_get:       { io: "internal", risk: "safe", capabilities: [], tags: ["tasks"], blurb: { does: "Get a task's details." }, liveState: "fresh", reads: ["session"] },
  task_list:      { io: "internal", risk: "safe", capabilities: [], tags: ["tasks"], blurb: { does: "List tasks." }, liveState: "fresh", reads: ["session"], loop: { discovery: true } },
  update_plan:    { io: "internal", risk: "workspace-write", capabilities: [], tags: ["tasks"], essentialRank: 31, blurb: { does: "Keep the step list the user sees under the reply." }, wholeToolGrant: true, reads: ["session"], runControl: true, stepListOnly: true, prompt: "For work with several steps, send the whole plan once (items), then advance=true alongside the call that starts each next step. One call, not one per step.", rules: [{ id: "allow-update-plan", decision: "allow", reason: "The chat's step list (session-scoped)", priority: 50 }] },
  wrap_up:        { io: "internal", risk: "workspace-write", capabilities: [], tags: ["tasks"], essentialRank: 32, blurb: { does: "End a turn that did work with its closing answer and, when needed, one question." }, wholeToolGrant: true, reads: ["session"], runControl: true, asksUser: { arg: "ask", drawnByClient: true }, closesTurn: true, prompt: "End every turn in which you changed files, ran commands or did multi-step work with wrap_up, once (the turn ends when it succeeds). Its recap is your closing answer, shown as the reply's last paragraph: what you changed, how you checked it, what is not done or not verified. Write no other closing text; a question with buttons only when the user must decide. Skip it for a short answer or plain conversation.", rules: [{ id: "allow-wrap-up", decision: "allow", reason: "The turn's recap box (session-scoped)", priority: 50 }] },

  // ── Worker-pool (op_* globs) ──
  // context_files are read into the worker's context pack before any of the
  // worker's own gated reads run (context-pack-builder.ts). A submit keys spawn
  // lineage and the child's inherited bans on the calling op; op_kill with no
  // op_id kills THIS session's newest op. op_wait/op_submit block the chat
  // turn, so the MCP supervisor never sees them.
  op_submit:         { io: "internal", risk: "workspace-write", capabilities: [], tags: ["delegation"], timeoutMs: 0, reads: ["session"], hiddenFrom: { mcp: "it is op_submit_async + op_wait in one call, so it blocks the chat turn the same way" }, pathArgs: [{ arg: "context_files", action: "read" }], placeArgs: [{ arg: "work_root" }, { arg: "scope_hint" }] },
  op_submit_async:   { io: "internal", risk: "workspace-write", capabilities: [], tags: ["delegation", "voice-fast"], timeoutMs: 0, reads: ["session", "lastTurn"], pathArgs: [{ arg: "context_files", action: "read" }], placeArgs: [{ arg: "work_root" }, { arg: "scope_hint" }] },
  op_submit_batch:   { io: "internal", risk: "workspace-write", capabilities: [], tags: ["delegation"], reads: ["session"], pathArgs: [{ arg: "tasks", each: "context_files", action: "read" }], placeArgs: [{ arg: "tasks", each: "work_root" }, { arg: "tasks", each: "scope_hint" }] },
  // op_wait enforces its own timeout_ms and has a graceful "op keeps running,
  // call op_status" branch; a harness timeout would make that unreachable.
  op_wait:           { io: "internal", cutShort: "wait", risk: "safe", capabilities: [], tags: [], timeoutMs: 0, liveState: "poll", reads: ["session"], loop: { discovery: true }, hiddenFrom: { mcp: "it blocks the chat turn; the supervisor lets auto-notify surface results" } },
  op_status:         { io: "internal", risk: "safe", capabilities: [], tags: ["voice-fast"], blurb: { say: "what are my background tasks doing?", does: "Check running background workers." }, liveState: "poll", reads: ["session"], loop: { discovery: true } },
  op_kill:           { io: "internal", risk: "destructive", capabilities: [], tags: [], blurb: { say: "cancel that background task", does: "Stop a running worker." }, liveState: "poll", reads: ["session"], undo: { irreversible: "a running operation", uncarded: "stops a run; nothing the user owns is destroyed, and the stop is usually the user's own" } },
  // Work someone other than the owner started waits on, inspects, stops and
  // redirects only the ops it started itself (ops/tools/op-reach.ts), by the
  // calling session and op; its words make a worker theirs first
  // (canonical-loop/control-api-messaged-by.ts).
  op_redirect:       { io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { does: "Redirect a running worker with new instructions." }, reads: ["session"] },

  // ── Autopilot (autopilot_* glob) ──
  autopilot_start:  { io: "internal", risk: "workspace-write", capabilities: [], tags: [], changesApp: { what: "its own source" }, leavesWork: {}, blurb: { say: "autopilot: fix Local Agent X's cron edge cases", does: "Start an autonomous session that edits and builds Local Agent X's own source in a git worktree, one commit per round. Not for your own projects. Requires the developer_mode setting; turning it off stops the session." } },
  autopilot_status: { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "Check autopilot status." }, liveState: "fresh" },
  autopilot_stop:   { io: "internal", risk: "destructive", capabilities: [], tags: [], blurb: { does: "Stop autopilot." }, undo: { pairedWith: "autopilot_start" } },

  // ── App-build pipeline ──
  // Returns the design system text and records that this session has it
  // (design-gate.ts); reads only the app folder's listing.
  app_design_brief:      { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { say: "add a habit tracker to my sidebar", does: "Load the house design system before writing an app's UI by hand." }, reads: ["session"], rules: [{ id: "allow-app-design-brief", decision: "allow", reason: "Read the house design system before writing app UI", priority: 50 }] },
  // Lands the structure kit in the session's project folder, never overwriting
  // (app-tools/project-kit-tool.ts): the on-request route for a project that
  // was not started by a build tool or the write tool.
  project_kit:           { io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"] },
  // The app-build ops (build_app, start_app_build, run_build_plan, holdout_judge),
  // self_edit, op_submit*/op_wait and agent_spawn/agent_create run for minutes
  // by design: timeoutMs 0, since killing a real long-runner is the bigger bug.
  // A build reports to, and its workflow state belongs to, the chat that
  // started or resumed it; its builder installs packages and fetches assets.
  build_app:             { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build"], essentialRank: 12, blurb: { say: "build me a todo app", does: "Start an app from a description: set up its folder and return the build brief." }, timeoutMs: 0, reads: ["session"], category: "coding", companions: ["app_check"],
    reach: { kind: "indirect-network", why: "its builder installs packages and fetches assets" }, hiddenFrom: { ide: "an in-editor chat does not spawn builds" },
    rules: [{ id: "allow-build-app", decision: "allow", reason: "Build workspace apps", priority: 50 }] },
  // app_check loads the app the chat built in a headless browser, clicks it,
  // has it judged, and runs the project's structure check (app-check-tool.ts).
  // It writes the screenshots beside the app and may start the app's dev server.
  app_check:             { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build"], blurb: { does: "Check an app you built: load it, click it, judge it against the brief." }, timeoutMs: 0, reads: ["session"], category: "coding",
    hiddenFrom: { ide: "an in-editor chat has its own live preview" },
    rules: [{ id: "allow-app-check", decision: "allow", reason: "Check a workspace app the chat built", priority: 50 }] },
  // The manifest names the upstream the connector proxy will then reach, so
  // the call is gated as the off-box sink it opens. It runs the secret
  // destination ladder, whose same-session rung is keyed on the session.
  connector_create:      { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: [], changesApp: { what: "the services it connects to" }, offBoxFetch: true, reads: ["session"], category: "connector",
    reach: { kind: "indirect-network", why: "routes an app's traffic to the upstream it names" }, rules: [{ id: "allow-connector-create", decision: "allow", reason: "Define an external-API connector manifest (data file; egress stays gated by the per-manifest allow-list + connector proxy)", priority: 50 }] },
  // Spawns a real dev-server subprocess (via process-session) for a full-stack
  // app, so it's classed "shell" like process_start — the spawned command gets
  // the shell checks + audit — NOT "internal" like its
  // connector_create sibling, which only writes a manifest. Allowed via the
  // app_* glob (same as app_create/app_delete).
  app_serve_backend:     { io: "shell", ioAction: "exec", risk: "shell", capabilities: ["egress", "shell"], tags: [], shellCommand: { arg: "command" }, placeArgs: [{ arg: "cwd" }], output: "command" },
  app_serve_frontend:    { io: "shell", ioAction: "exec", risk: "shell", capabilities: ["egress", "shell"], tags: [], shellCommand: { arg: "command" }, placeArgs: [{ arg: "cwd" }], output: "command" },   // spawns a frontend dev server — same sink as app_serve_backend
  // Spawns the framework's production build (npx vite build) via the canonical
  // static-build runner — same sink class as app_serve_*; allowed via the app_*
  // glob. Its runner has its own 240 s deadline and returns a timed-out
  // envelope, so the harness timeout sits above it or the envelope is never seen.
  app_rebuild:           { io: "shell", ioAction: "exec", risk: "shell", capabilities: ["egress", "shell"], tags: [], timeoutMs: 300_000, output: "command" },
  create_page:           { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: [], rules: [{ id: "allow-create-page", decision: "allow", reason: "Create custom pages", priority: 50 }] },
  // Opens a mockup in the preview for the user to edit by hand and ends the turn
  // on its message: the edits come back as the user's next message
  // (app-tools/mockup-editor-tool.ts). It writes only the mockup's own mark into
  // a page the agent already wrote. A repeat is a new round of editing.
  open_mockup_editor:    { io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { say: "show me a mockup I can move around", does: "Open a page mockup in the preview for you to move, resize, retype and delete things by hand, then build from your exact edits." },
    timeoutMs: 0, reads: ["session"], liveState: "fresh", asksUser: { arg: "message" }, deniedIn: { cron: "nobody is there to edit the mockup" },
    rules: [{ id: "allow-open-mockup-editor", decision: "allow", reason: "Open a workspace mockup for the user to edit", priority: 50 }] },
  start_app_build:       { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build", "app-build-spec"], timeoutMs: 0, reads: ["session"], reach: { kind: "indirect-network", why: "its builder installs packages and fetches assets" }, rules: [{ id: "allow-start-app-build", decision: "allow", reason: "App-build kickoff handle", priority: 50 }] },
  // A build's held-out scenarios (src/holdout/): written and sealed by name,
  // never by path, so the seal refuses every path that reaches the store.
  // Writing replaces a scenario until the seal; the seal cannot be undone.
  holdout_write:         { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build-spec"], rules: [{ id: "allow-holdout-write", decision: "allow", reason: "Write a held-out scenario into the sealed store, by project name", priority: 50 }] },
  holdout_seal:          { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build-spec"], rules: [{ id: "allow-holdout-seal", decision: "allow", reason: "Seal a build's held-out scenarios", priority: 50 }] },
  // Reads the connected phone's log, properties and package list (never
  // changes the device) and appends its verdict to the project's ledger
  // (auto-build/device-check-tool.ts).
  device_check:          { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build", "app-build-spec", "device"], timeoutMs: 120_000, pathArgs: [{ arg: "project_dir", action: "write" }, { arg: "log_file", action: "read" }], rules: [{ id: "allow-device-check", decision: "allow", reason: "Read the phone's log for a build's device check", priority: 50 }] },
  // Starts the project's app from its .lax-launch.json, as a build's phase
  // gate does, and scores it against the sealed suite (auto-build/holdout-judge-tool.ts).
  holdout_judge:         { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build", "app-build-spec"], timeoutMs: 0, reach: { kind: "indirect-network", why: "it starts the project's app, which may fetch what it needs" }, pathArgs: [{ arg: "project_dir", action: "read" }], rules: [{ id: "allow-holdout-judge", decision: "allow", reason: "Score the running app against its sealed scenarios", priority: 50 }] },
  // The build lead's answer to a decision the engine waits on (auto-build/advisor/lead-decisions.ts).
  build_decide:          { io: "internal", risk: "safe", capabilities: [], tags: ["app-build-spec"], blurb: { does: "Answer a build decision as the build's lead." }, rules: [{ id: "allow-build-decide", decision: "allow", reason: "The build lead answers the engine", priority: 50 }] },
  // What a build agent ends its run with (auto-build/agents/report-tools.ts). Offered
  // only to the build's own agent roles, by name (agents/chunk-runner.ts); a call from
  // any other session is refused, since no build is waiting on it.
  chunk_report:          { io: "internal", risk: "safe", capabilities: [], tags: [], reads: ["session"], runControl: true, closesTurn: true, rules: [{ id: "allow-chunk-report", decision: "allow", reason: "A build worker reports to the engine", priority: 50 }] },
  skeptic_verdict:       { io: "internal", risk: "safe", capabilities: [], tags: [], reads: ["session"], runControl: true, closesTurn: true, rules: [{ id: "allow-skeptic-verdict", decision: "allow", reason: "A chunk's skeptic reports to the engine", priority: 50 }] },
  breaker_findings:      { io: "internal", risk: "safe", capabilities: [], tags: [], reads: ["session"], runControl: true, closesTurn: true, rules: [{ id: "allow-breaker-findings", decision: "allow", reason: "A break-it agent reports to the engine", priority: 50 }] },
  // build_next waits inside the lead's turn for the build's next result
  // (advisor/lead-channel.ts), for as long as the build takes. Calling it lets
  // the build go on past a batch boundary, which is why it is a write.
  build_next:            { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build", "app-build-spec"], blurb: { does: "Lead a running app build: wait for its next result or decision." }, timeoutMs: 0, liveState: "poll", reads: ["session"], rules: [{ id: "allow-build-next", decision: "allow", reason: "The build lead waits on its own build", priority: 50 }] },
  build_plan_resume:     { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build", "app-build-spec"], blurb: { does: "Resume a paused app build." }, reads: ["session"], startsBuild: { what: "resuming an app build in the background" }, pathArgs: [{ arg: "project_dir", action: "read" }], rules: [{ id: "allow-build-plan-resume", decision: "allow", reason: "Auto-build resume handle", priority: 50 }] },
  build_plan_status:     { io: "internal", risk: "safe", capabilities: [], tags: ["app-build", "app-build-spec"], blurb: { does: "Check an app build's status." }, liveState: "fresh", pathArgs: [{ arg: "project_dir", action: "read" }], rules: [{ id: "allow-build-plan-status", decision: "allow", reason: "Auto-build status read", priority: 50 }] },
  run_build_plan:        { io: "internal", risk: "workspace-write", capabilities: [], tags: ["app-build", "app-build-spec"], blurb: { does: "Run a staged app-build plan." }, timeoutMs: 0, reads: ["session"], startsBuild: { what: "a new app build in the background" }, reach: { kind: "indirect-network", why: "its builder installs packages and fetches assets" }, pathArgs: [{ arg: "project_dir", action: "read" }], rules: [{ id: "allow-run-build-plan", decision: "allow", reason: "Auto-build loop kickoff", priority: 50 }], placeArgs: [{ arg: "plan_path" }] },

  // ── UI / state / config ──
  sidebar_pin:    { io: "internal", risk: "workspace-write", capabilities: [], essentialRank: 37, tags: [], blurb: { say: "pin this to the sidebar", does: "Pin an item to the sidebar." }, wholeToolGrant: true },
  sidebar_unpin:  { io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { does: "Unpin a sidebar item." }, wholeToolGrant: true },
  sidebar_clear:  { io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { say: "clear the sidebar", does: "Clear the sidebar." }, wholeToolGrant: true, reads: ["session"] },
  // Deferred: a user asks for it now and then, and tool_search finds it. Only the owner's turn may
  // name or bring back a chat the owner deleted.
  sidebar_restore_chat: { io: "internal", risk: "workspace-write", capabilities: [], tags: [], wholeToolGrant: true, changesApp: { what: "its chat list" } },
  // Files a chat under a project, and adds a folder to the Code side when it is not there yet: that
  // is where the chat works next, so the tool asks the user about a folder they have not added.
  sidebar_move_chat: { io: "internal", risk: "workspace-write", capabilities: [], tags: [], wholeToolGrant: true, reads: ["session"], placeArgs: [{ arg: "to" }], changesApp: { what: "its chat list" } },
  // Sends the call's camera frames to the chat model the user is on, as a call's glances already do.
  camera_watch:   { io: "internal", risk: "safe", capabilities: [], tags: ["voice-fast"], reads: ["session"], rules: [{ id: "allow-camera-watch", decision: "allow", reason: "Watches the call's camera for what the user asked; speaks on the call", priority: 50 }] },
  // Morphing the sphere is the whole effect: a voice turn that drove a wrap-up
  // after it re-spoke its reply.
  voice_visual:   { io: "internal", risk: "safe", capabilities: [], tags: ["voice-fast"], reads: ["session"], loop: { silent: true }, rules: [{ id: "allow-voice-visual", decision: "allow", reason: "Particle visualizer (UI-only side effect, rate-limited)", priority: 50 }] },
  session_status: { io: "internal", risk: "safe", capabilities: [], tags: [], liveState: "poll", reads: ["session"], runControl: true, rules: [{ id: "allow-session-status", decision: "allow", reason: "Current session info", priority: 50 }] },
  // Re-surfaces the session's block notice / declassify control. UI-only:
  // it reads taint + run state and never clears either (the click is
  // the user's, through /api/security/declassify). The trusted stamps keep it
  // from being pointed at another session's or op's state.
  show_unblock_control: { io: "internal", risk: "safe", capabilities: [], tags: [], reads: ["session"], rules: [{ id: "allow-show-unblock-control", decision: "allow", reason: "Show the user the unblock control for this session (read-only)", priority: 50 }] },
  // Reads this conversation's action ledger, never another's.
  read_my_logs:   { io: "internal", risk: "safe", capabilities: [], tags: [], reads: ["session"], rules: [{ id: "allow-read-my-logs", decision: "allow", reason: "Agent's own action history (read-only)", priority: 50 }] },
  setting:        { io: "internal", risk: "workspace-write", capabilities: [], essentialRank: 33, tags: [], changesApp: { what: "its settings" }, blurb: { say: "change the app to dark mode", does: "Change app settings — theme, model, provider, voice, and more." }, rules: [{ id: "allow-setting", decision: "allow", reason: "Agent settings flip (toggles, theme, provider — runtime state user can also change via UI)", priority: 50 }] },
  clipboard_read:  { io: "internal", risk: "safe", capabilities: [], tags: [], liveState: "poll" },
  clipboard_write: { io: "internal", risk: "workspace-write", capabilities: ["egress"], tags: [], destination: [{ to: "user" }] },

  // ── Platform self-management (restart + updates over messaging) ──
  // internal: a fixed system action, no agent-controlled I/O sink for the run rules
  // to gate. Safeguards are owner-gating (bridge), the tool cooldown, the agent's
  // conversational confirm, and (apply_update) the sandbox build/boot/smoke gate.
  // Both are reported, once the app is back, in the chat the request came from
  // (restart-notify.ts resolveNotifyTarget).
  restart:           { io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"], changesApp: { what: "a restart" }, rules: [{ id: "allow-restart", decision: "allow", reason: "Restart the server to pick up new code (desktop-gated, cooldown, reported on recovery)", priority: 50 }] },
  check_for_updates: { io: "internal", risk: "network-read", capabilities: [], tags: ["updates"], rules: [{ id: "allow-check-for-updates", decision: "allow", reason: "Check the main branch for a newer version (read-only)", priority: 50 }] },
  apply_update:      { io: "internal", risk: "destructive", capabilities: [], tags: ["updates"], reads: ["session"], changesApp: { what: "its version" }, reach: { kind: "indirect-network", why: "downloads the update" }, undo: { irreversible: "the installed app", uncarded: "the update pipeline owns rollback" }, rules: [{ id: "allow-apply-update", decision: "allow", reason: "Download + sandbox-validate + apply a platform update, then relaunch (same gates as self_edit)", priority: 50 }] },

  // ── Diagnostics / planning ──
  doctor:          { io: "internal", risk: "safe", capabilities: [], tags: [], rules: [{ id: "allow-doctor", decision: "allow", reason: "System self-diagnostics (read-only)", priority: 50 }] },
  usage_report:    { io: "internal", risk: "safe", capabilities: [], tags: [], reads: ["session"], rules: [{ id: "allow-usage-report", decision: "allow", reason: "Token usage / cost report (read-only)", priority: 50 }] },
  tool_search:     { io: "internal", risk: "safe", capabilities: [], tags: ["voice-fast"], blurb: { does: "Discover deeper tools not loaded by default." }, liveState: "fresh", rules: [{ id: "allow-tool-search", decision: "allow", reason: "Discover available tools", priority: 50 }] },
  list_monitors:   { io: "internal", risk: "safe", capabilities: [], tags: [], rules: [{ id: "allow-list-monitors", decision: "allow", reason: "Enumerate available display monitors", priority: 50 }] },
  // Plan mode is per session.
  enter_plan_mode: { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { say: "let's plan this first", does: "Enter plan mode (propose before acting)." }, reads: ["session"], prompt: "Enter plan mode to research before making changes. Only read tools available.", rules: [{ id: "allow-enter-plan", decision: "allow", reason: "Enter read-only plan mode", priority: 50 }] },
  exit_plan_mode:  { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "Leave plan mode and execute." }, timeoutMs: 0, reads: ["session"], rules: [{ id: "allow-exit-plan", decision: "allow", reason: "Exit plan mode", priority: 50 }] },
  // Pure interaction: no I/O sink at all — the question lands in the user's own
  // transcript, so there is nothing for the run rules to taint-check (internal) and
  // nothing to lose if it fires unapproved (safe). Same shape as its
  // enter/exit_plan_mode neighbours above; the turn-ending behavior lives in
  // canonical-loop/turn-loop/decide-outcome.ts, not in a risk tier. No glob
  // covers the name, so this explicit allow rule is what keeps it off
  // default-deny (tool-policy-default.test.ts orphan + registry-coverage checks).
  // The heap guard never refuses it: only an ok ask_user can end the turn, which
  // is the exit the guard's refusal steers the model toward.
  ask_user: {
    io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "Pause and ask you a clarifying question when your request hits an unstated decision, instead of guessing." }, runControl: true, asksUser: { arg: "question" },
    prompt: "Calling ask_user ENDS your turn with that question as your answer — the reply comes back as the user's next message. Reserve it for a fork where guessing wastes real work or is irreversible (prod vs sandbox, which account, an unrecoverable delete). Never for confirmations you can infer, permission for work already assigned, or progress reports.",
    rules: [{ id: "allow-ask-user", decision: "allow", reason: "Ask the user a question and end the turn on it (no I/O sink)", priority: 50 }],
  },
  // Puts a "Continue in Code mode" button on the chat for a brief the agent
  // already wrote (tools/code-handoff-tool.ts). Reads two paths it was given,
  // writes nothing and sends nothing off-box: internal and safe. Deferred (no
  // audience): the prompt names it for the rare turn that needs it.
  // An offer card the user's tap starts (routes/sessions-start.ts), or, when
  // the user asked for it in this chat, a chat started at once
  // (session/start-linked-chat.ts): only from an attended chat that has taken
  // in no outside content, else it falls back to the card. `folder` creates
  // workspace/apps/<folder> for it. The new chat's turns go through every gate.
  session_start: {
    io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"],
    blurb: { say: "start 3 new projects", does: "Give a separate task its own chat, which runs on its own and reports back." },
    prompt: "When you notice a task of its own while working (a bug in code you are not changing, a follow-up you would otherwise only mention for later), offer it with session_start instead of just naming it or doing it inline. When the user asks for work in chats of its own (\"start these as new projects\"), start each with session_start start:\"now\" (and `folder` for a new project) instead of doing it here.",
    rules: [{ id: "allow-session-start", decision: "allow", reason: "Offer or start a linked chat (its turns run through every gate)", priority: 50 }],
  },
  code_handoff: {
    io: "internal", risk: "safe", capabilities: [], tags: [], offersMove: true,
    pathArgs: [{ arg: "folder", action: "read" }, { arg: "brief", action: "read" }],
    rules: [{ id: "allow-code-handoff", decision: "allow", reason: "Offer a Code mode handoff on the chat (no I/O sink)", priority: 50 }],
  },

  // ── Structured workspace documents ──
  // io:"internal" = no run-rule check; file-access-mode
  // confinement is enforced by SecurityLayer via the pathArgs declarations
  // below (these tools open CALLER-supplied paths — without a declaration they
  // bypassed the workspace boundary entirely, the office-doc breach).
  //
  // Each family is ONE collapsed tool with an action param; pathArgs are
  // action-conditional (forActions) and FAIL CLOSED — an action missing from
  // every forActions list is denied by SecurityLayer.evaluatePathArgs, so
  // adding a tool action without updating this table blocks rather than
  // bypasses. Risk is the worst tier across actions (reads now share the
  // family's workspace-write tier — over-asks, never under-asks).
  spreadsheet: { io: "internal", risk: "workspace-write", capabilities: [], tags: ["office-doc"], essentialRank: 26, rules: [{ id: "allow-spreadsheet", decision: "allow", reason: "Spreadsheet read/write", priority: 50 }],
    prompt: "Use for Excel/CSV — never write Python pandas scripts. action:'write' takes data as a JSON array of objects (keys become headers).", pathArgs: [
    { arg: "file_path", action: "read",  forActions: ["read", "query"] },
    { arg: "file_path", action: "write", forActions: ["write", "edit"] },
  ] },
  document: { replacesText: ["find"], io: "internal", risk: "workspace-write", capabilities: [], tags: ["office-doc"], essentialRank: 25, rules: [{ id: "allow-document", decision: "allow", reason: "Word document create/read/edit", priority: 50 }],
    prompt: "action:'create' content is markdown with \\n newlines. # for headings, - for bullets, **bold**.", pathArgs: [
    { arg: "file_path", action: "write",     forActions: ["create", "edit"] },
    { arg: "file_path", action: "read",      forActions: ["read"] },
    { arg: "template_path", action: "read",  forActions: ["template"] },
    { arg: "output_path", action: "write",   forActions: ["template"] },
  ] },
  presentation: { io: "internal", risk: "workspace-write", capabilities: [], tags: ["office-doc"], essentialRank: 24, rules: [{ id: "allow-presentation", decision: "allow", reason: "PowerPoint create/edit", priority: 50 }],
    prompt: "action:'from_outline' outlines MUST use # for slide titles and - for bullets, separated by \\n.", pathArgs: [
    { arg: "file_path", action: "write", forActions: ["create", "add_slide", "from_outline", "from_template", "edit"] },
    { arg: "template_path", action: "read", forActions: ["from_template"] },
  ] },
  // Its tier is workspace-write because it CAN write; whether a call commits
  // is read off the path specs its action opens (a read commits nothing).
  pdf: { io: "internal", risk: "workspace-write", capabilities: [], tags: ["office-doc"], essentialRank: 27, committing: "path-write", rules: [{ id: "allow-pdf", decision: "allow", reason: "PDF read/generate/merge", priority: 50 }],
    prompt: "action:'create' content uses # for headings, \\n\\n for paragraph breaks.", pathArgs: [
    { arg: "file_path", action: "write", forActions: ["create"] },
    { arg: "file_path", action: "read",  forActions: ["read", "extract_tables"] },
    { arg: "files", action: "read", json: true, forActions: ["merge"] },
    { arg: "output_path", action: "write",      forActions: ["merge"] },
  ] },
  // The brand library (tools/shared/brand-store.ts): writes only inside the
  // data dir's brands/ folder; the file a call copies in or reads is the
  // `path` arg, gated like any read. Every action is listed so the gate's
  // fail-closed action check passes the ones that open no path.
  brand: { readOnlyActions: ["list", "get"], writesFiles: { forActions: ["save", "add_asset", "import"] }, io: "internal", risk: "workspace-write", capabilities: [], tags: [],
    destructiveActions: {
      remove: "moves a saved brand to the trash and removes it from the user's synced machines",
      remove_file: "moves one of a brand's files to the trash",
    },
    rules: [{ id: "allow-brand", decision: "allow", reason: "The user's brand library: company looks applied to Office files", priority: 50 }],
    pathArgs: [{ arg: "path", action: "read", forActions: ["list", "get", "save", "add_asset", "import", "remove_file", "remove"] }] },
  // The skin library (skins/skin-store.ts): the look of the app's own window.
  // Writes only inside the data dir's skins/ folder; the picture a call
  // copies in is the `path` arg, gated like any read. The effect code it
  // saves runs only in a sandboxed frame (public/js/skin-effect-frame.js).
  skin: { readOnlyActions: ["list", "get", "style_guide"], writesFiles: { forActions: ["save", "set_background", "set_effect_code", "set_style", "add_file", "import", "set_overlay"] }, io: "internal", risk: "workspace-write", capabilities: [], tags: [],
    changesApp: { what: "its look", forActions: ["save", "set_background", "clear_background", "set_effect_code", "set_style", "add_file", "remove_file", "import", "apply", "remove", "set_overlay", "clear_overlay"] },
    destructiveActions: {
      remove: "moves a saved theme to the trash and removes it from the user's synced machines",
      clear_background: "moves a theme's background file to the trash",
      remove_file: "moves a picture or font of a theme to the trash",
      clear_overlay: "moves a theme's overlay code to the trash",
    },
    blurb: { say: "give the app a Christmas theme with falling snow", does: "Restyle this app's own window: a background picture or video, colors, see-through panels and a moving layer." },
    rules: [{ id: "allow-skin", decision: "allow", reason: "The user's own look for the app window", priority: 50 }],
    pathArgs: [
      { arg: "path", action: "read", forActions: ["list", "get", "save", "set_background", "clear_background", "set_effect_code", "set_style", "add_file", "remove_file", "import", "style_guide", "apply", "remove", "set_overlay", "clear_overlay"] },
      // A shared theme file is written where the agent says, or to themes/ in the workspace.
      { arg: "path", action: "write", forActions: ["export"] },
    ] },
  create_chart:     { io: "internal", risk: "workspace-write", capabilities: [], tags: [], pathArgs: [{ arg: "file_path", action: "write" }], rules: [{ id: "allow-create-chart", decision: "allow", reason: "Chart PNG generation (workspace-confined)", priority: 50 }] },
  // The thumbnail is written beside the file (<file>.preview.png); the tool
  // gates that write itself through evaluateFileAccess (preview-tools.ts).
  preview_document: { answersQuestions: true, io: "internal", risk: "workspace-write", capabilities: [], tags: [], pathArgs: [{ arg: "file_path", action: "read" }],  rules: [{ id: "allow-preview-document", decision: "allow", reason: "Generated-file self-check (writes a sibling thumbnail)", priority: 50 }] },
  // The figures check the user asks for (the rest of a deck's figures, or all of
  // them). It starts verification passes and, on mismatches, a correction: worker
  // runs with their own gated tools, which is why it is a delegation and why it
  // waits minutes (timeoutMs 0, as op_submit). It writes nothing itself.
  figures_check: { io: "internal", risk: "workspace-write", capabilities: [], tags: ["delegation"], timeoutMs: 0, reads: ["session"], pathArgs: [{ arg: "paths", action: "read" }], blurb: { say: "check the rest of the figures in that deck", does: "Fact-check a deck's or document's figures against independent sources: the rest of them, or every one." }, rules: [{ id: "allow-figures-check", decision: "allow", reason: "The figures check the user asked for", priority: 50 }] },
};
