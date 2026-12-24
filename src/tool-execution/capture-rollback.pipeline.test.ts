// Undo through the one real entry (executeToolCalls), with the real rollback
// store: what the agent's file tools changed in a request can be put back.
// capture-rollback.test.ts covers which paths a call captures.
import { afterAll, beforeAll, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SecurityLayer } from "../security/index.js";
import { setSessionWorkRoot, clearSessionWorkRoot } from "../workspace/paths.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { rewindToBeforeOp } from "../autonomy/rollback-rewind.js";
import { readTool, writeTool } from "../tools/read-write-tools.js";
import { editTool } from "../tools/edit-tools.js";
import type { ServerEvent } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const SESSION = "chat-undo-pipeline-test";
const toolMap = new Map([["read", readTool], ["write", writeTool], ["edit", editTool]]);
const prevKey = process.env.LAX_AUDIT_KEY;
let dir: string;
let project: string;
let security: SecurityLayer;

beforeAll(async () => {
  // An undo may only write inside the home folder: here, this test file's own.
  dir = realpathSync(mkdtempSync(join(homedir(), "undo-pipeline-")));
  project = join(dir, "project");
  mkdirSync(project);
  process.env.LAX_AUDIT_KEY = "test-undo-pipeline-key-0123456789";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "common");
  security.addAllowedPath(project, SESSION);
  setSessionWorkRoot(SESSION, project);
});
afterAll(() => {
  stopAriKernel();
  clearSessionWorkRoot(SESSION);
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

it.each([
  { tool: "write", args: { content: "rewritten\n" }, before: "the user's own words\n", after: "rewritten\n" },
  { tool: "edit", args: { old_string: "own", new_string: "new" }, before: "the user's own words\n", after: "the user's new words\n" },
  { tool: "write", args: { content: "brand new\n" }, before: null, after: "brand new\n" },
])("Undo takes back what $tool did to a file that held $before", async ({ tool, args, before, after }) => {
  const file = join(project, "notes.md");
  rmSync(file, { force: true });
  if (before !== null) writeFileSync(file, before);
  const opId = `op-${tool}-${before === null ? "new" : "existing"}`;
  const events: ServerEvent[] = [];

  const call = (name: string, callArgs: Record<string, unknown>) => dispatchOne(
    { id: `${name}-${opId}`, name, args: { path: file, ...callArgs } },
    { toolMap, security, sessionId: SESSION, operationId: opId, callContext: "delegated", onEvent: (e) => events.push(e) },
  );

  if (before !== null) await call("read", {}); // an overwrite of an unread file is refused
  const result = await call(tool, args);
  expect(result.status ?? "ok", result.content).toBe("ok");
  expect(readFileSync(file, "utf8")).toBe(after);
  expect(events, "the chat is told, so it can offer the Undo")
    .toContainEqual({ type: "file_changes", sessionId: SESSION, opId, files: [file] });

  expect(await rewindToBeforeOp(SESSION, opId)).toMatchObject({ ok: true, failed: [] });
  expect(existsSync(file) ? readFileSync(file, "utf8") : null).toBe(before);
});
