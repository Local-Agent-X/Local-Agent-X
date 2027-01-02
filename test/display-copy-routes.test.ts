// Stored chat content is what the model saw, credentials included. The live
// stream masks it on its way to a client, so every route that reads it back
// must too, through displayCopy (or a view built on it).
//
// How the first test holds that: a route file that touches a store of chats,
// runs or job history (STORES) has every answer it sends read from its syntax
// tree. An answer either passes through a masking view inside the call itself,
// or is written down here with the reason nothing in it needs masking. So a new
// route on those stores, or one more answer in a file already covered, fails
// until it does one or the other.
//
// What it cannot see:
//  - a store reached another way than STORES names (a helper that reads one and
//    is imported from elsewhere; the ones known are among STORES as modules);
//  - an answer sent other than by json(), jsonResponse(), res.end(), res.write();
//  - whether a written-down reason is still true after what it names changes;
//  - whether displayCopy was given everything in an answer that also holds
//    something else beside it;
//  - content that leaves on a socket (chat-ws/frames.ts masks events) or in a
//    file the app serves.
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server-context.js";
import type { Session } from "../src/types.js";
import { markHarnessRow } from "../src/harness-rows.js";
import { projectSessionForUI } from "../src/memory/session-message-log.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { displayCopy, displaySnippet } from "../src/session/display-copy.js";

const ROUTES = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "routes");
const KEY = "ghp_" + "a1B2".repeat(10);

/** Where stored chats, runs and job history are read: the server's stores, and
 *  the modules that read their files. */
const STORES = new RegExp([
  String.raw`\bctx\s*\.\s*(?:sessionStore|agentRunStore|cronService|getOrCreateSession)\b`,
  String.raw`\bAgentRunStore\b`,
  String.raw`(?:from |import\()"[^"]*(?:${[
    "memory/session-store", "memory/session-message-log", "memory/session-log-rows", "memory/session-ui-projection",
    "agents/run-trace", "agents/activity", "agents/approval-record", "cron/run-history", "canonical-loop/public/op-steps",
    "ops/action-ledger", "session/collab-run",
  ].join("|")})\.js"`,
].join("|"));
const VIEWS = new Set(["displayCopy", "cronJobView"]);

/** Answers with no stored text to mask, each by how it starts, per file. */
const NOT_STORED_TEXT: Record<string, Record<string, string>> = {
  "agents/collab.ts": {
    "{ collabs: listCollabs()": "the question typed on its card, model names and counts (collabView), never a reply",
    "out.data": "the same view, or a refusal", "{ ok: true, collab:": "the same view",
  },
  "agents/heartbeat.ts": {},
  "agents/history.ts": { "{ ok: true, deleted:": "a count", "{ ok: true, agentId, instruction:": "the caller's own words back" },
  "agents/orchestrator.ts": { "{ ok: true, ...orchestratorView": "which chat holds the role, by name" },
  "agents/own-copy.ts": { result: "branch names and a refusal" },
  "agents/personal.ts": {
    "{ agents: personalAgentsWithWork": "the agents' own settings, which the page edits and posts back", "{ connectors:": "what is connected", "{ capabilities:": "the catalog",
    "{ suggestions:": "capabilities suggested for the caller's own words", "agent ? { agent }": "one agent's settings, edited and posted back", "{ ok: true, runId:": "an id",
    "{ agent }": "the settings just saved", "{ error: e.message, agent:": "the settings as they now stand", "{ error: e.message, code:": "a refusal and its fixed code",
  },
  "agents/project-page.ts": { "a[1]": "the owner's own instructions, file names and sizes, and the memory, which is a displayCopy; of the chats only when the newest was used" },
  "agents/projects.ts": {
    "ctx.projectStore.list()": "projects, and of their chats only when the newest was used", project: "a project's own settings", updated: "the settings just saved",
    "codeFolderView(": "a folder's name and place", "projectNameView(": "a project's name", "await codeFolderProject": "a code folder's own settings",
    "{ error: `Project name": "a refusal and the project that has the name", "{ error: made.error": "a refusal and its fixed code", "answer.body": "folders to pick from",
  },
  "agents/work-claims.ts": { "{ holders, ...forChat }": "chat names and branches" },
  "app-chat.ts": {
    "{ error: refusal.error": "a refusal", "{ agents: appChatAgents()": "names and icons", "{ messages: threadHistory": "threadHistory returns a displayCopy",
    "{ stopped:": "a flag", "{ grants:": "which apps were answered", "{ ok: true, forgotten }": "a flag",
  },
  "artifacts.ts": { "{ artifacts:": "the files and links a chat made, which open only if they are whole", "{ available:": "a flag: whether a desktop app is there to show a file's folder", "{ path: file }": "where a file the chat listed is on this computer" },
  "bridges/cron.ts": { "{ ok: true, schedule:": "the caller's own words as a schedule", "{ ok: true, deleted:": "a flag", "{ ok: true, settings:": "settings" },
  "bridges/cron/reports.ts": { "{ reports: files.map": "file names", "{ ok: true, deleted }": "a count" },
  "bridges/cron/scheduled-view.ts": {},
  "bridges/cron/scheduled.ts": { "{ ok: true, started }": "a flag" },
  "bridges/cron/runs.ts": { "{ ok: true, message:": "the job's name", "{ ok: true, cancelled:": "a flag" },
  "chat.ts": {},
  "chat/compact-route.ts": { "{ ok: false, reason:": "a fixed sentence", "await holdTurnsDuring": "counts or a fixed sentence" },
  "chat/continue-in-new-chat-route.ts": { "{ ok: true, carried:": "counts", "{ ok: false, reason: why": "one of the app's own sentences, with a provider's name" },
  "chat/retract-route.ts": { "{ ok: true, mode:": "counts", "{ ok: false, code: refused, reason: REFUSAL_REASONS[refused]": "one of two fixed sentences" },
  "chat/run-chat-turn/orchestrator.ts": {},
  "chat/run-chat-turn/orphaned-turn.ts": {},
  "chat/run-chat-turn/unstarted-turn.ts": {},
  "chat-tool-call.ts": { "{ moved }": "a count" },
  "inbox.ts": {
    "{ item: result.item": "an item the owner is about to act on, masked when it is filed (src/inbox)", "listInbox()": "items masked when they are filed",
    "{ ok: true, unread:": "counts", result: "what acting on an item did", "{ ok: true, ...inboxStore().counts()": "counts", "{ ...result, ...inboxStore()": "what acting on an item did, and counts",
  },
  "reply-pictures.ts": { "{ src }": "the served address of a saved picture, named by a hash", "{ src: kept }": "the same" },
  "runs.ts": {},
  "session-context.ts": { "{ ...(status": "counts, a model's name, the names of the tools whose results it counts and one of the app's own refusals", "{ error: `Session not found": "the asked-for id, and the plan's limits in the app's own words" },
  "session-folder.ts": {
    "processDetail(p)": "its output is a displayCopy, then cut", "{ stopped:": "an id", "{ path: file, text": "a file of the project, opened to read",
    "{ processes }": "background programs", "{ folder:": "the chat's folder", "{ path: rel, text:": "a document of the project, opened to read",
  },
  "session-read.ts": {},
  "sessions-fork.ts": { "{ ok: true, forkId": "the new chat's id and name, and where its brief is" },
  "sessions-start.ts": { "{ ok: true, sessionId: prior": "the started chat's id and name", "{ ok: true, sessionId: chat": "the started chat's id, name and folder" },
  "sessions.ts": {
    visible: "chat names", "{ results, query }": "each snippet is displaySnippet's (searchSessions)", "{ summaries }": "each summary is a displayCopy, then cut",
    "{ ok: true, summarized:": "each line is a displayCopy, then cut", "await importSession": "ids of what was imported",
  },
  "settings/android.ts": { "{ ...checkAndroidSdk()": "what is installed", "{ devices }": "devices, with chat names", "result.isError ?": "the emulator tool's own words" },
  "settings/security.ts": { "{ sessions: sessions.map": "names and counts", 'lines.join("\\n")': "the audit log, masked when it is written" },
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [join(dir, e.name)] : []));
}

/** The answers in `source` that pass through no view: what each one sends. */
function unmaskedAnswers(source: string): string[] {
  const root = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const isView = (node: ts.Node): boolean => (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && VIEWS.has(node.expression.text)) || (ts.forEachChild(node, isView) ?? false);
  // A constant, or an `{ error }` alone, holds nothing stored.
  const isFixed = (e: ts.Expression): boolean =>
    ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isArrayLiteralExpression(e) && e.elements.every(isFixed)) ||
    (ts.isObjectLiteralExpression(e) && e.properties.every((p) => ts.isPropertyAssignment(p) && (p.name.getText() === "error" || isFixed(p.initializer))));
  const visit = (node: ts.Node, inJsonHelper: boolean): void => {
    const helper = inJsonHelper || (ts.isVariableDeclaration(node) && node.name.getText() === "json");
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      const sent = callee === "json" ? node.arguments[1] : callee === "jsonResponse" ? node.arguments[2] : /^res\.(?:end|write)$/.test(callee) ? node.arguments[0] : undefined;
      if (sent && !(helper && sent.getText() === "data") && !isFixed(sent) && !isView(sent)) found.push(sent.getText().replace(/\s+/g, " "));
    }
    ts.forEachChild(node, (child) => visit(child, helper));
  };
  visit(root, false);
  return found;
}

describe("routes that read stored chats, runs and job history", () => {
  it("send each answer through a masking view, or say why it holds nothing to mask", () => {
    const problems: string[] = [];
    const used = new Set<string>();
    const found = files(ROUTES).filter((f) => STORES.test(readFileSync(f, "utf8"))).map((f) => relative(ROUTES, f).split("\\").join("/"));
    for (const file of found) {
      const excused = NOT_STORED_TEXT[file];
      if (!excused) { problems.push(`${file} reads a store and is not listed`); continue; }
      for (const answer of unmaskedAnswers(readFileSync(join(ROUTES, file), "utf8"))) {
        const reason = Object.keys(excused).find((start) => answer.startsWith(start));
        if (reason === undefined) problems.push(`${file} sends ${answer.slice(0, 120)}`);
        else used.add(`${file} ${reason}`);
      }
    }
    expect(problems).toEqual([]);
    const listed = Object.entries(NOT_STORED_TEXT).flatMap(([file, answers]) => Object.keys(answers).map((start) => `${file} ${start}`));
    expect(listed.filter((entry) => !used.has(entry)), "reasons nothing uses any more").toEqual([]);
    expect(Object.keys(NOT_STORED_TEXT).filter((file) => !found.includes(file)), "files that read no store any more").toEqual([]);
  });

  it("sees a second, unmasked answer in a file whose other answers are masked", () => {
    expect(unmaskedAnswers(`const json = (s, data) => jsonResponse(res, s, data, req);
      json(200, displayCopy(run)); json(200, { runs: store.getTree(id) }); json(404, { error: "none" }); res.end(render(displayCopy(md)));`)).toEqual(["{ runs: store.getTree(id) }"]);
  });

  const stored = (): Session => ({
    id: "chat-keys", title: "keys", createdAt: 1, updatedAt: 2, compactionCheckpoint: { summary: `earlier: ${KEY}`, coversThrough: 1 },
    messages: [
      { role: "user", content: "find the needle" },
      { role: "assistant", content: `needle ${KEY}`, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo ${KEY}` }) } }] },
      { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: `out ${KEY}` }] },
      { role: "assistant", content: [{ type: "text", text: `blocks ${KEY}` }] },
    ],
  });

  it.each([
    ["the tool call card", "../src/routes/chat-tool-call.js", "handleChatToolCallRoute", "/api/chat-tool-call?session=chat-keys&call=c1", "echo "],
    ["the search", "../src/routes/sessions.js", "handleSessionRoutes", "/api/sessions/search?q=needle", "needle "],
    ["the raw view", "../src/routes/sessions.js", "handleSessionRoutes", "/api/sessions/chat-keys?view=raw", "earlier: "],
    ["an agent tree", "../src/routes/agents/history.js", "handleAgentHistoryRoutes", "/api/agents/tree/chat-keys", "did "],
    ["the history export", "../src/routes/settings/security.js", "handleExportRoutes", "/api/history/chat-keys", "blocks "],
  ])("%s masks every shape of content, and leaves the stored chat alone", async (_name, module, handler, path, kept) => {
    const session = stored();
    const before = JSON.stringify(session);
    const ctx = {
      flushSession: vi.fn(async () => {}), getOrCreateSession: () => session,
      agentRunStore: { getTree: () => [{ id: "r1", task: KEY, systemPrompt: KEY, output: [KEY], result: `did ${KEY}` }, { id: "r2", parentAgentId: "r1", result: KEY }] },
      sessionStore: { load: () => session, list: () => [{ id: session.id, title: session.title, updatedAt: 2, messageCount: 4 }] },
    } as unknown as ServerContext;
    const cap = mockResponse();
    const route = ((await import(module)) as Record<string, (...args: unknown[]) => Promise<boolean>>)[handler];
    expect(await route("GET", new URL(`http://test${path}`), mockJsonRequest({}), cap.res, ctx, "operator")).toBe(true);
    expect(cap.status).toBe(200);
    expect(cap.body).toContain(kept);
    expect(cap.body).not.toContain(KEY);
    expect(JSON.stringify(session)).toBe(before);
  });
});

describe("displayCopy", () => {
  it("leaves the user's own message, and masks one named so inside a tool's arguments", () => {
    const own = { role: "user", content: `use ${KEY}` };
    expect(displayCopy(own)).toBe(own);
    expect(JSON.stringify(displayCopy(own, { userWords: "masked" }))).not.toContain(KEY);
    expect(JSON.stringify(displayCopy({ role: "assistant", _tools: [{ args: { role: "user", content: KEY } }] }))).not.toContain(KEY);
  });

  it("masks what the harness wrote under the user's role", () => {
    const report = markHarnessRow({ role: "user", content: `the worker read ${KEY} here` }, "completion");
    expect(JSON.stringify(displayCopy(report))).not.toContain(KEY);
    expect(displaySnippet(report, "worker")).not.toContain(KEY);
  });

  it("masks a tool's whole result before the chat's copy of it is cut", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n".repeat(30)}-----END PRIVATE KEY-----`;
    const projected = projectSessionForUI({
      id: "s", title: "t", createdAt: 1, updatedAt: 1,
      messages: [{ role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c", content: pem }],
    });
    expect(JSON.stringify(displayCopy(projected))).not.toContain("MIIE");
    expect(JSON.stringify(projected)).toContain('"resultCut":true');
  });

  it("keeps what a card opens or addresses, with no credential in it, and masks the text beside it", () => {
    const file = "C:\\work\\github_pat_dashboard_settings_page.tsx";
    const row = { role: "assistant", _tools: [{ type: "end", toolCallId: "github_pat_aaaaaaaaaaaaaaaaaaaaaaaa", result: file, metadata: { fileChange: { path: file }, card: { links: [{ label: "x", url: "https://u:pw12345@h.test/github_pat_dashboard_settings_page?api_key=abcdef123456" }] } } }], _files: [{ path: file }] };
    const copy = displayCopy(row);
    expect(copy._tools[0].metadata.fileChange.path).toBe(file);
    expect(copy._files[0].path).toBe(file);
    expect(copy._tools[0].toolCallId).toBe(row._tools[0].toolCallId);
    expect(copy._tools[0].result).toContain("[REDACTED]");
    const url = copy._tools[0].metadata.card.links[0].url;
    expect(url).toMatch(/^https:\/\/\[REDACTED\]@h\.test\/github_pat_dashboard_settings_page\?/);
    expect(url).not.toMatch(/pw12345|abcdef123456/);
  });

  it("masks inside a call's JSON arguments and leaves them JSON", () => {
    const args = JSON.stringify({ command: 'curl -H "x-token: abcdefgh1234ijkl"' });
    const copy = displayCopy({ name: "bash", args, result: null });
    expect(copy.args).not.toContain("abcdefgh1234ijkl");
    expect(JSON.parse(copy.args).command).toMatch(/^curl -H "x-token: /);
  });

  it("cuts a snippet after masking, so no half key shows", () => {
    const content = `${"x".repeat(60)} ${KEY} needle`;
    const snippet = displaySnippet({ role: "assistant", content }, "needle");
    expect(snippet).toContain("needle");
    expect(snippet).not.toMatch(/a1B2/);
    expect(displaySnippet({ role: "assistant", content }, "a1b2a1b2")).not.toMatch(/a1B2/);
    expect(displaySnippet({ role: "assistant", content }, "absent")).toBeNull();
  });
});
