// The mark a sensitive read sets before it runs stands for bytes still on
// their way. A chat that goes on from this one meanwhile gets no such mark;
// once the call has answered, however it ended, what is left of it goes along.
// Through the one real entry (executeToolCalls).
import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { continueTaint, getTaintSummary, propagateTaint } from "../data-lineage/index.js";
import { SecurityLayer } from "../security/index.js";
import type { ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

let dir: string;
let security: SecurityLayer;
const prevDir = process.env.LAX_DATA_DIR;
const prevKey = process.env.LAX_AUDIT_KEY;
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lax-running-read-")));
  process.env.LAX_DATA_DIR = join(dir, "data");
  process.env.LAX_AUDIT_KEY = "test-running-read-key-0123456789abcdef";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "unrestricted");
});
afterAll(() => {
  stopAriKernel();
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDir;
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

/** A command naming a private key, which runs `during` and then ends as `ends` says. */
async function command(chat: string, during: () => void, ends: () => never): Promise<void> {
  const bash: ToolDefinition = { name: "bash", description: "", parameters: { type: "object", properties: {} }, execute: async () => { during(); return ends(); } };
  const key = join(dir, "workspace", "deploy_key.pem").replace(/\\/g, "/");
  await dispatchOne({ id: `call-${chat}`, name: "bash", args: { command: `cat ${key}` } }, { toolMap: new Map([["bash", bash]]), security, sessionId: chat, callContext: "local" });
}

it("stays behind while the call runs, goes along once it ended, and a worker gets it either way", async () => {
  const seen: number[] = [];
  await command("chat-running", () => {
    seen.push(getTaintSummary("chat-running").count, continueTaint("chat-running", "chat-on-during"), propagateTaint("chat-running", "op-worker-during"));
  }, () => { throw new Error("the shell went away"); });
  expect(seen).toEqual([1, 0, 1]);
  expect(getTaintSummary("chat-on-during").count).toBe(0);
  expect(getTaintSummary("chat-running").count).toBe(1);
  expect(continueTaint("chat-running", "chat-on-after")).toBe(1);
});
