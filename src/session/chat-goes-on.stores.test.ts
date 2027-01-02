// Every store this app keeps per chat is passed on to what comes from the chat:
// one that goes on from it, one started from it, a worker of it
// (passed-on-protections.ts), or says here why it stays behind for all three. A new one fails
// until it does either: three limits were once left behind unnoticed (a
// personal agent's tools, plan mode, the pause after a caught canary).
//
// Read off the source: a Map or Set at the top of a module or on a class,
// anywhere under src/ (in the folders that hold gates, inside a function too),
// that is used with a key named after a session or a chat, or with one first put
// in a variable from such a name (`const key = sessionId || "default"`), or is
// named so itself; and in those folders a file that names a session and writes
// to the data folder.
//
// What it cannot see: a store whose key and name say neither ("store.get(id)"),
// a key worked out in more steps than that one or named so only by its caller;
// one kept in an array, a plain object, a single variable or a database; one
// built inside a function outside the gate folders; a field on the chat's own
// record; and whether the reason given here is true. That a passed-on store
// really holds is tested with the real doors: routes/chat-goes-on.test.ts,
// session/start-linked-chat-limits.test.ts and server/agent-run-limits.test.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { LIMITS, READS } from "./passed-on-protections.js";

/** The stores passed on to what comes from a chat, each in the one list for a
 *  continued chat, a linked chat and a worker. */
const PASSED_ON = [...Object.values(READS), ...Object.values(LIMITS)].map((row) => row.store);

/** Reason → the stores that stay behind for it. Protections first. */
const STAYS: Record<string, string[]> = {
  "a yes, or what it leaves behind: given for the chat it was asked in": [
    "src/approval-call-grants.ts#grants",
    "src/approval-manager.ts#sessionAutoApprove",
    "src/memory/agent-note-chat-grant.ts#grants",
    "src/security/layer/layer-core.ts#sessionAllowedPaths",
    "src/security/secrets/user-given.ts#given",
    "src/threat/consent-store.ts#consents",
    "src/threat/consent-store.ts#lastBlockedFingerprints",
    "src/tool-execution/private-content-gate.ts#pendingShares",
  ],
  "a no or a timeout, kept only so the same call is not asked about twice in one turn": ["src/approval-manager.ts#suppressed"],
  "counts what one chat does, against a flood or a failing tool; a new chat takes the user's click": [
    "src/circuit-breaker.ts#breakers",
    "src/tool-execution/rate-limiter.ts#state",
    "src/memory/promotion-gate.ts#taintedWriteCounts",
    "src/tool-policy/index.ts#sessionCallCounts",
  ],
  "a verdict on one exact publish, saving a second review; without it the new chat's publish is reviewed": [
    "src/canonical-loop/publish-review-submit.ts#RECALLED_SESSIONS",
    "src/tool-execution/publish-review-gate.ts#IN_FLIGHT",
    "src/tool-execution/publish-review-gate.ts#VERDICTS",
  ],
  "set for a run by what starts it and taken off when it ends; nothing would take it off a chat": [
    "src/autonomy/profile-store.ts#sessionProfiles",
    "src/autopilot/registry.ts#autopilotSessions",
    "src/browser/session-owner-registry.ts#registry",
    "src/tool-execution/resolve-tool.ts#dryRunSessions",
  ],
  "ties a chat to a checkout or folder, and is set again when the new chat works in one": [
    "src/agency/chat-own-copy.ts#anchors",
    "src/agency/scratch-checkout.ts#bySession",
    "src/security/layer/layer-core.ts#sessionFences",
    "src/session/project-folder.ts#pendingBindings",
    "src/workspace/paths.ts#sessionWorkRoots",
    "src/workspace/paths.ts#sessionWorkRootGenerations",
  ],
  "the model's own plan mode, which it enters and leaves by itself; the user's toggle is passed on": ["src/tools/plan-tools.ts#planModeSessions"],
  "the canaries are the install's; a chat adopts them at its next turn": ["src/threat/canaries.ts#sessionCanaries"],
  "worked out from the marks above when the browser is next used": [
    "src/browser/session-owner-registry.ts#aggregatedCanarySignatures",
    "src/browser/session-owner-registry.ts#aggregatedTaintCounts",
  ],
  "a chat's leak restriction, which is passed on, held here only while the disk refuses it; what reads the one reads the other": ["src/threat/chat-restriction.ts#unwritten"],
  "lets something through, so without it the new chat only holds back or checks more": [
    "src/browser/site-provenance.ts#sessions",
    "src/data-lineage/command-numbers.ts#printed",
    "src/data-lineage/minted-keys.ts#sessionKeys",
    "src/tools/read-state.ts#seen",
    "src/tools/shell-sightings.ts#shown",
  ],
  "the files the first chat's own task made, which that task may tidy and may not delete outright; to the new chat they are files like any other": [
    "src/data-lineage/task-artifacts.ts#sessionArtifacts",
    "src/data-lineage/task-artifacts.ts#sessionFetched",
    "src/data-lineage/task-artifacts.ts#sessionFolders",
  ],
  "a ticket the proxy gives a running shell": ["src/net/egress-proxy-session.ts#sessionToTicket", "src/net/egress-proxy-session.ts#ticketToSession"],
  "who sent the message the running turn answers": [
    "src/drive-mode/turn-surface.ts#newestFromOrb",
    "src/drive-mode/turn-surface.ts#orbTurns",
    "src/drive-mode/turn-surface.ts#typedTurns",
    "src/session/turn-starter.ts#bridged",
    "src/session/turn-starter.ts#fromPhone",
    "src/session/turn-starter.ts#heardLatest",
    "src/session/turn-starter.ts#live",
    "src/session/turn-starter.ts#ownerSpoke",
  ],
  "a notice shown once in a chat": [
    "src/bridge-voice/reply.ts#voiceFailHintSent",
    "src/browser/sensitive-pages.ts#warnedSessions",
    "src/tool-execution/unattended-shell-gate.ts#hostFallbackNoticed",
    "src/tools/app-tools/design-gate.ts#delivered",
  ],
  "the first chat's open browser, app window or process": [
    "src/browser/bridge-perception.ts#adoptedViewSessions",
    "src/browser/emulation.ts#sessionEmulation",
    "src/browser/instance.ts#cdpManagers",
    "src/browser/instance.ts#emulatedCdpKeys",
    "src/browser/instance.ts#inAppBackends",
    "src/browser/launcher.ts#browserDownloadSessions",
    "src/browser/live-view/user-hold.ts#holds",
    "src/browser/live-view/user-hold.ts#waiters",
    "src/browser/mutex.ts#lastActionStart",
    "src/browser/mutex.ts#sessionChains",
    "src/browser/off-screen-sessions.ts#idleTimers",
    "src/browser/off-screen-sessions.ts#offScreen",
    "src/browser/progress-tracker.ts#sessions",
    "src/browser/route-resolve.ts#routeReported",
    "src/browser/runtime.ts#contextDownloadSessions",
    "src/browser/session-owner-registry.ts#profilesBeingCleared",
    "src/canonical-loop/process-relay-browser.ts#wantSessions",
    "src/tools/browser-tools/human-check-handoff.ts#heldSince",
    "src/tools/browser-tools/human-check-handoff.ts#live",
    "src/tools/computer-frame.ts#lastFrames",
    "src/tools/computer-running.ts#running",
    "src/tools/computer-running.ts#thinks",
    "src/tools/dev-server.ts#portBoundAt",
    "src/tools/process-ledger.ts#running",
    "src/tools/process-session.ts#SESSIONS",
    "src/tools/shell-handoff.ts#WAITING",
    "src/worker-session.ts#sessions",
  ],
  "the first chat's running turn, its workers, builds and queued messages": [
    "src/autonomy/chat-profile.ts#workerChats",
    "src/agency/handler.ts#agents",
    "src/agency/handler.ts#retired",
    "src/agency/finished-note.ts#announced",
    "src/agency/other-agents-block.ts#lastRead",
    "src/agency/tree-changes.ts#snapshots",
    "src/agency/work-claims.ts#sessionOps",
    "src/agent-loop/inject-queue.ts#held",
    "src/agent-loop/inject-queue.ts#queues",
    "src/agent-loop/step-interrupt.ts#running",
    "src/tool-execution/cut-short.ts#movedFor",
    "src/agent-request/prepare-request/session-owed-tools.ts#owed",
    "src/agent-request/prepare-request/session-owed-tools.ts#required",
    "src/agents/leave-note-tool.ts#wokenByNote",
    "src/approval-manager.ts#inflight",
    "src/auto-build/advisor/lead-channel.ts#channels",
    "src/auto-build/advisor/lead-chat.ts#queues",
    "src/auto-build/advisor/lead-decisions.ts#firstSent",
    "src/auto-build/agents/agent-report.ts#slots",
    "src/auto-build/continue-cut-off-turn.ts#armed",
    "src/auto-build/continue-cut-off-turn.ts#running",
    "src/canonical-loop/figure-check-note.ts#coverages",
    "src/canonical-loop/figure-check-note.ts#current",
    "src/canonical-loop/figure-check-note.ts#lastText",
    "src/canonical-loop/figure-check-note.ts#waiters",
    "src/canonical-loop/verification-spend.ts#DEBOUNCED",
    "src/canonical-loop/verification-spend.ts#PENDING_VERIFIER_SESSIONS",
    "src/canonical-loop/verification-spend.ts#VERIFIED_ARTIFACTS",
    "src/ops/idle-nudge.ts#explicitNotifyFlags",
    "src/ops/idle-nudge.ts#lastUserMessages",
    "src/ops/idle-nudge.ts#timers",
    "src/ops/op-report-wake.ts#pending",
    "src/ops/pending-notifications.ts#completionHistory",
    "src/ops/session-bridge.ts#gaveChatBack",
    "src/ops/session-bridge.ts#opSession",
    "src/ops/session-bridge.ts#pendingChatHandlers",
    "src/ops/session-bridge.ts#onHandlersDone",
    "src/ops/session-bridge.ts#onOpOver",
    "src/ops/session-bridge.ts#sessionOps",
    "src/ops/tools/shared.ts#RECENT_SUBMITS",
    "src/orchestrator/state.ts#sessionCadences",
    "src/protocols/rollback.ts#sessions",
    "src/rate-limit-line.ts#refusedChats",
    "src/retry-context.ts#BY_SESSION",
    "src/self-edit/session-lock.ts#ACTIVE_SELF_EDITS",
    "src/session/chat-title.ts#naming",
    "src/session/compaction-hold.ts#holds",
    "src/memory/chat-writes.ts#failed",
    "src/session/compaction-hold.ts#summarizing",
    "src/session/turn-lock.ts#generations",
    "src/session/turn-lock.ts#turns",
    "src/session/turn-order.ts#places",
    "src/tools/plan-tools.ts#pendingPlanApproval",
    "src/tools/task-tools.ts#pushedOpenSet",
    "src/voice/proactive-registry.ts#speakers",
    "src/voice/voice-session/camera-watch.ts#watches",
  ],
  "delivery to the pages, phones and callers looking at a chat": [
    "src/broker-transport/chat-resume.ts#chats",
    "src/chat-ws/broadcast.ts#heldStreams",
    "src/chat-ws/answered-messages.ts#answeredIds",
    "src/chat-ws/received-messages.ts#receivedIds",
    "src/chat-ws/received-messages.ts#savedIdsKnown",
    "src/chat-ws/received-messages.ts#waitingMessages",
    "src/chat-ws/session-event-observers.ts#observers",
    "src/chat-ws/held-text.ts#heldBySession",
    "src/chat-ws/state.ts#activeChats",
    "src/mcp-serve/listener.ts#sessions",
    "src/mcp-serve/watch-names.ts#judged",
    "src/orchestrator/ui-event-store.ts#rings",
    "src/routes/reply-pictures.ts#read",
    "src/routes/sessions-start.ts#started",
    "src/telegram-bridge/types.ts#_voiceMirrorForChat",
    "src/threat/threat-dashboard.ts#sessions",
  ],
  "what is kept to build a chat's prompt, count its tokens or learn from it": [
    "src/agent-request/prepare-request/opening-while-idle.ts#openings",
    "src/agent-request/prepare-request/session-tool-memory.ts#sessions",
    "src/agent-request/turn-context-cache.ts#cache",
    "src/anthropic-client/cache-keep-alive.ts#missed",
    "src/anthropic-client/cache-keep-alive.ts#pending",
    "src/anthropic-client/prefix-inputs.ts#lastHead",
    "src/canonical-loop/chat-runner/opening-read.ts#builders",
    "src/canonical-loop/chat-runner/opening-read.ts#reads",
    "src/canonical-loop/session-baseline.ts#estimates",
    "src/canonical-loop/session-baseline.ts#sessions",
    "src/canonical-loop/session-context-reading.ts#readings",
    "src/context/session-prompt-pins.ts#sessions",
    "src/local-runtimes/cache.ts#reprobeInflight",
    "src/local-runtimes/residency.ts#lastChatEnded",
    "src/local-runtimes/residency.ts#servingChat",
    "src/memory/curate-nudge.ts#sessions",
    "src/memory/extraction-coalescer.ts#states",
    "src/memory/index-core.ts#sessionDeltas",
    "src/memory/session-metadata-cache.ts#rows",
    "src/server/background-jobs/skill-review-queue.ts#pending",
  ],
  "a choice that limits nothing: the chat's project, saved on the new chat itself, its image engine, its model": [
    "src/session/model-pin.ts (disk)",
    "src/session/project.ts#currentProjectBySession",
    "src/tools/image-tools/image-engine.ts#sessionEngines",
  ],
  "worked out anew each time it is asked what is running, and kept by nothing": ["src/update-restart-gate.ts#runOf", "src/update-restart-gate.ts#sessions"],
  "one benchmark run's own tally": ["src/benchmark-longmemeval.ts#answerIds"],
  "a file of the whole install's: a setting, a log or a journal, not a chat's state": [
    "src/autonomy/profile-store.ts (disk)",
    "src/autonomy/rollback.ts (disk)",
    "src/cost-tracker.ts (disk)",
    "src/db-migrations.ts (disk)",
    "src/demo-recorder.ts (disk)",
    "src/restart-notify.ts (disk)",
    "src/safe-delete.ts (disk)",
    "src/secrets.ts (disk)",
    "src/tool-execution/tool-usage-telemetry.ts (disk)",
    "src/tool-policy/index.ts (disk)",
    "src/tool-tracker.ts (disk)",
    "src/trash-journal.ts (disk)",
  ],
};

const GATES = /^src\/(?:[^/]+\.ts$|(?:auth|autonomy|data-lineage|sandbox|secrets|security|session|threat|tool-execution|tool-policy)\/)/;
const NAMES_A_CHAT = /session|\bsid\b|chat/i;
const NEW_STORE = String.raw`(?:\w+\.\w+ \?\?= )?new (?:Weak)?(?:Map|Set)\b(?!(?:<.*>)?\(\[)`;
const AT_TOP = new RegExp(String.raw`^(?:export )?(?:const|let) (\w+)\b[^=\n]*= ${NEW_STORE}`, "gm");
const ON_A_CLASS = new RegExp(String.raw`^[ \t]+(?:(?:(?:private|protected|public|static|readonly) )+#?|#)(\w+)\b[^=\n]*= ${NEW_STORE}`, "gm");
const IN_A_FUNCTION = new RegExp(String.raw`^[ \t]+(?:const|let) (\w+)\b[^=\n]*= ${NEW_STORE}`, "gm");
const WRITES = /createJsonStore|writeFileSync|atomicWrite|appendFileSync/;

/** A variable set to a chat's id: the name itself, with a fallback, in a string, or through a helper named for it or for keys. */
const KEY_VARIABLE = /\b(?:const|let) (\w+)(?:: [^=\n]+)? = ([^;\n]+)/g;
const IS_A_CHAT_ID = /^\(?[\w.?!]*(?:session|chat)_?(?:id|key)?\b!?(?:\)?\s*(?:\|\||\?\?)[^(]*)?$|^\(?[\w.?!]*\bsid\b!?(?:\)?\s*(?:\|\||\?\?)[^(]*)?$|^`[^`]*\$\{[^}]*(?:session|chat)[^}]*\}[^`]*`$|^\w*(?:sessionid|chatid|key)\w*\([^)]*(?:session|chat|\bsid\b)[^)]*\)$/i;

/** The per-chat stores the source of one file shows. */
function storesIn(rel: string, text: string): string[] {
  const gate = GATES.test(rel);
  const found = [AT_TOP, ON_A_CLASS, ...(gate ? [IN_A_FUNCTION] : [])].flatMap((shape) => [...text.matchAll(shape)].map((m) => m[1]));
  const keys = new Set([...text.matchAll(KEY_VARIABLE)].filter((m) => IS_A_CHAT_ID.test(m[2].trim())).map((m) => m[1]));
  const isChatKey = (key: string): boolean => NAMES_A_CHAT.test(key) || keys.has(/^\w+/.exec(key)?.[0] ?? "");
  const perChat = found.filter((name) => NAMES_A_CHAT.test(name)
    || [...text.matchAll(new RegExp(String.raw`(?<!\w)${name}[?!]?\s*\.(?:get|has|set|add|delete)\(\s*([^\n]*)`, "g"))].some((use) => isChatKey(use[1].split(",")[0])));
  const onDisk = gate && /getLaxDir\(\)|dataDir/.test(text) && WRITES.test(text) && /\bsession(?:Id)?\b\s*[:,)]/i.test(text);
  return [...perChat.map((name) => `${rel}#${name}`), ...(onDisk ? [`${rel} (disk)`] : [])];
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== "vendor" && entry !== "kit") sourceFiles(path, out);
    } else if (entry.endsWith(".ts") && !/\.d\.ts$|\.test\.|\.test-helper\./.test(entry)) out.push(path);
  }
  return out;
}

const root = process.cwd();
const stores = [...new Set(sourceFiles(join(root, "src")).flatMap((file) => storesIn(relative(root, file).replace(/\\/g, "/"), readFileSync(file, "utf-8"))))];
const listed = [...PASSED_ON, ...Object.values(STAYS).flat()];

describe("a chat that goes on from another", () => {
  it("passes on every per-chat store, or says why not", () => {
    expect(stores.filter((s) => !listed.includes(s)), "pass it on in passed-on-protections.ts, or add it to STAYS with its reason").toEqual([]);
  });

  it("lists nothing that is gone, and nothing twice", () => {
    expect(listed.filter((s) => !stores.includes(s))).toEqual([]);
    expect(listed.filter((s, i) => listed.indexOf(s) !== i)).toEqual([]);
  });

  it("says of each passed-on store how it goes to each kind of child, or why it does not", () => {
    for (const [name, { to }] of [...Object.entries(READS), ...Object.entries(LIMITS)]) {
      expect(Object.keys(to).sort(), name).toEqual(["goes on", "linked chat", "worker"]);
      for (const how of Object.values(to)) expect(typeof how === "function" || how.length > 40, name).toBe(true);
    }
  });

  it("sees a store in each shape it claims to", () => {
    const see = (rel: string, text: string) => storesIn(rel, text);
    expect(see("src/x/a.ts", "const held = new Map<string, number>();\nheld.set(sessionId, 1);")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/x/a.ts", "export const chatLimits = new Set<string>();")).toEqual(["src/x/a.ts#chatLimits"]);
    expect(see("src/x/a.ts", "class A {\n  private readonly held = new Map<string, Map<string, number>>();\n  f(s: string) { this.held.get(opts.sessionId); }\n}")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/x/a.ts", "class A {\n  #held = new Set<string>();\n  f() { this.#held.has(sid); }\n}")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/x/a.ts", "const held = new Map<string, number>();\nconst key = sessionId || \"default\";\nheld.get(key);")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/x/a.ts", "const held = new Map<string, number>();\nconst key = `${ctx.sessionId}:${tool}`;\nheld.get(key)?.x;")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/x/a.ts", "const held = new Map<string, number>();\nconst root = resolveBrowserSessionId(opts.sessionId);\nheld.delete(root);")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/x/a.ts", "const held = new Map<string, number>();\nheld\n  .get(\n    sessionId)\n  ?.toString();")).toEqual(["src/x/a.ts#held"]);
    expect(see("src/threat/a.ts", "function make() {\n  const held = new Map();\n  held.get(sessionId);\n}")).toEqual(["src/threat/a.ts#held"]);
    expect(see("src/session/a.ts", "const f = createJsonStore(() => join(getLaxDir(), 'a.json'));\nexport function a(sessionId: string) {}")).toEqual(["src/session/a.ts (disk)"]);
    expect(see("src/x/a.ts", "const SESSION_WORDS = new Set<string>([\"a\"]);\nconst byOp = new Map<string, number>();\nbyOp.get(opId);")).toEqual([]);
    expect(see("src/x/a.ts", "const byOp = new Map<string, number>();\nconst op = opOf(sessionId);\nbyOp.get(op);")).toEqual([]);
  });
});
