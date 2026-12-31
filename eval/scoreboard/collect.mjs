// Reads one run's steps out of what each harness leaves behind, in the shape
// loop-detector.mjs takes: { index, toolCalls: [{ name, args }], results: [string] }.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readTraceFile } from "../../scripts/lax-trace.mjs";

function readJson(path) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } }

export function opDirsFor(dataDir, sessionId) {
  const root = join(dataDir, "operations");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((id) => join(root, id))
    .filter((dir) => readJson(join(dir, "operation.json"))?.sessionId === sessionId);
}

function turnFiles(opDir) {
  const dir = join(opDir, "op-turns");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
    .map((f) => join(dir, f));
}

const estimateTokens = (text) => (text ? Math.ceil(String(text).length / 4) : 0);

/** Steps, per-turn prompt sizes and the stop state of a LAX session, from the
 *  isolated server's op store. */
export function laxSteps(dataDir, sessionId) {
  const steps = [];
  const promptPerTurn = [];
  let iterationCap = false;
  const opDirs = dataDir ? opDirsFor(dataDir, sessionId) : [];
  for (const opDir of opDirs) {
    const op = readJson(join(opDir, "operation.json")) ?? {};
    if (op.status === "partial" || JSON.stringify(op).includes("max_turns_exceeded")) iterationCap = true;
    for (const file of turnFiles(opDir)) {
      const toolCalls = [];
      const results = [];
      for (const m of readJson(file)?.messages ?? []) {
        if (m.role === "assistant") {
          for (const c of m.content?.toolCalls ?? []) toolCalls.push({ name: c.name, args: c.arguments });
        } else if (m.role === "tool_result") {
          results.push(String(m.content?.result ?? ""));
        }
      }
      steps.push({ index: steps.length, toolCalls, results });
      // Through the viewer's reader: a step's trace names the earlier one that
      // holds its system prompt, and only that reader puts it back.
      const t = readTraceFile(dirname(file), parseInt(basename(file), 10));
      promptPerTurn.push(t
        ? { systemPromptTokensEst: estimateTokens(t.request?.systemPrompt), promptTokens: t.response?.usage?.promptTokens ?? null }
        : { systemPromptTokensEst: null, promptTokens: null });
    }
  }
  return { steps, promptPerTurn, iterationCap, opDirs };
}

/** Copies a session's op directories under `dest` so the transcript pointer
 *  outlives the isolated server's temp data dir. */
export function keepLaxTranscript(opDirs, dest) {
  if (opDirs.length === 0) return null;
  mkdirSync(dest, { recursive: true });
  for (const dir of opDirs) cpSync(dir, join(dest, dir.split(/[\\/]/).pop()), { recursive: true });
  return dest;
}

/** Steps of a Claude Code run from its stream-json transcript: one step per
 *  assistant message, each tool result attached to the step that asked. */
export function claudeCodeSteps(transcriptFile) {
  let lines = [];
  try { lines = readFileSync(transcriptFile, "utf8").split("\n"); } catch { return { steps: [], systemPromptTokens: null }; }
  const steps = [];
  const stepById = new Map();
  let lastMessageId = null;
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "assistant") {
      const id = e.message?.id ?? null;
      let step = id && id === lastMessageId ? steps[steps.length - 1] : null;
      if (!step) { step = { index: steps.length, toolCalls: [], results: [] }; steps.push(step); }
      lastMessageId = id;
      for (const c of e.message?.content ?? []) {
        if (c.type !== "tool_use") continue;
        step.toolCalls.push({ name: c.name, args: c.input });
        stepById.set(c.id, step);
      }
    } else if (e.type === "user") {
      for (const c of e.message?.content ?? []) {
        if (c.type !== "tool_result") continue;
        const text = Array.isArray(c.content) ? c.content.map((x) => x.text ?? "").join("\n") : String(c.content ?? "");
        (stepById.get(c.tool_use_id) ?? steps[steps.length - 1])?.results.push(text);
      }
    }
  }
  return { steps };
}

/** Steps of a Codex CLI run from its `exec --json` event stream. */
export function codexSteps(transcriptFile) {
  let lines = [];
  try { lines = readFileSync(transcriptFile, "utf8").split("\n"); } catch { return { steps: [] }; }
  const steps = [];
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const item = e.item ?? e.msg ?? null;
    if (!item || e.type !== "item.completed") continue;
    if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "file_change") {
      steps.push({
        index: steps.length,
        toolCalls: [{ name: item.type, args: item.command ?? item.changes ?? item.arguments ?? null }],
        results: [String(item.aggregated_output ?? item.result ?? item.status ?? "")],
      });
    }
  }
  return { steps };
}
