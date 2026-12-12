// Coding agents' transcripts as they are on disk today: a Claude Code session
// opens with bookkeeping records and mixes the person's words with tool
// results and text the harness injects; a current Codex rollout carries the
// conversation only as response items beside developer and environment turns.
// What reaches memory is what the person and the agent said.
import { describe, expect, it } from "vitest";
import { detectFormat, parseExportFile } from "./parsers.js";
import { codexHistoryItemMessage, personText } from "./parsers-coding-agents.js";

const jsonl = (...records: object[]) => records.map((r) => JSON.stringify(r)).join("\n");

const claudeCodeSession = jsonl(
  { type: "queue-operation", operation: "enqueue", sessionId: "s-123" },
  { type: "api-request-route", route: "x" },
  { type: "custom-title", customTitle: "Fix the importer", sessionId: "s-123" },
  { type: "user", sessionId: "s-123", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "<system-reminder>\nrules\n</system-reminder>\nWhy does the import skip my sessions?" } },
  { type: "assistant", sessionId: "s-123", message: { content: [{ type: "thinking", thinking: "hmm" }] } },
  { type: "assistant", sessionId: "s-123", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } },
  { type: "user", sessionId: "s-123", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "file text" }] } },
  { type: "assistant", sessionId: "s-123", message: { content: [{ type: "text", text: "It only reads the first line." }] } },
  { type: "user", sessionId: "s-123", isMeta: true, message: { content: "Base directory for this skill: x" } },
  { type: "user", sessionId: "s-123", message: { content: "<task-notification>\n<task-id>b1</task-id></task-notification>" } },
  { type: "user", sessionId: "s-123", isCompactSummary: true, message: { content: "This session is being continued..." } },
  { type: "assistant", sessionId: "s-123", isSidechain: true, message: { content: [{ type: "text", text: "subagent chatter" }] } },
  { type: "assistant", sessionId: "s-123", isApiErrorMessage: true, message: { content: [{ type: "text", text: "API Error" }] } },
  { type: "user", sessionId: "s-123", message: { content: "<command-name>/model</command-name>" } },
  { type: "user", sessionId: "s-123", message: { content: [{ type: "text", text: "yes, fix it" }] } },
);

describe("a Claude Code transcript", () => {
  it("is recognised even though its first records are bookkeeping", () => {
    expect(detectFormat(claudeCodeSession, ".jsonl")).toBe("claude-code");
  });

  it("keeps the person's words and the agent's replies, under the session's own id and title", () => {
    const [convo] = parseExportFile(claudeCodeSession, ".jsonl");
    expect(convo.id).toBe("claude-code-s-123");
    expect(convo.title).toBe("Fix the importer");
    expect(convo.createTime).toBe(Date.parse("2026-12-01T10:00:00Z"));
    expect(convo.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "Why does the import skip my sessions?"],
      ["assistant", "It only reads the first line."],
      ["user", "yes, fix it"],
    ]);
  });

  it("reads the early transcripts that named the person's turns \"human\"", () => {
    const [convo] = parseExportFile(jsonl({ type: "human", sessionId: "old", message: { content: "hi" } }, { type: "assistant", sessionId: "old", message: { content: "hello" } }), ".jsonl");
    expect(convo.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });
});

describe("a Codex rollout", () => {
  const current = jsonl(
    { type: "session_meta", payload: { id: "c-9", source: "vscode" } },
    { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "You are Codex" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>C:\\x</cwd>\n</environment_context>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a retry to the uploader" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Looking at the uploader." }] } },
    { type: "response_item", payload: { type: "function_call", name: "shell" } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Added a retry with backoff." }] } },
  );

  it("in the current shape keeps the request and the final answer, not instructions, environment or progress notes", () => {
    expect(detectFormat(current, ".jsonl")).toBe("codex-cli");
    const [convo] = parseExportFile(current, ".jsonl");
    expect(convo.id).toBe("codex-cli-c-9");
    expect(convo.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "Add a retry to the uploader"],
      ["assistant", "Added a retry with backoff."],
    ]);
  });

  it("in the older shape reads the event messages and ignores the response items beside them", () => {
    const older = jsonl(
      { type: "session_meta", payload: { id: "c-1" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "dup" }] } },
      { type: "event_msg", payload: { type: "user_message", message: "list files" } },
      { type: "event_msg", payload: { type: "agent_message", message: "a.txt b.txt" } },
    );
    expect(parseExportFile(older, ".jsonl")[0].messages.map((m) => m.content)).toEqual(["list files", "a.txt b.txt"]);
  });

  it("history-database items keep the request after Codex's attachment list, and drop progress notes", () => {
    const user = codexHistoryItemMessage({ type: "userMessage", content: [{ type: "text", text: "\n# Files mentioned by the user:\n\n## a.png: C:/a.png\n\n## My request for Codex:\nmake it faster\n" }] });
    expect(user?.content).toBe("make it faster");
    expect(codexHistoryItemMessage({ type: "agentMessage", phase: "commentary", text: "checking" })).toBeNull();
    expect(codexHistoryItemMessage({ type: "agentMessage", phase: null, text: "Done." })?.content).toBe("Done.");
  });
});

describe("personText", () => {
  it("keeps what the person wrote around an injected block, and drops a turn the harness wrote", () => {
    expect(personText("before <system-reminder>x</system-reminder> after")).toBe("before  after");
    expect(personText("<local-command-stdout>Set model</local-command-stdout>")).toBe("");
    expect(personText("[Request interrupted by user]")).toBe("");
  });
});
