// A deliverable's figures check and an email attaching it, both real: the check
// runs through the public entry the figures_check tool uses, and the email
// through the one tool entry (executeToolCalls). Only the model behind the
// check is scripted, by a server on this machine, and only email_send's body
// is a stub. figure-check-send-gate.test.ts covers the card's wording.
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { awaitIdle, resetCanonicalRuntime, resetScheduler } from "../canonical-loop/index.js";
import { checkFiguresOnRequest, figureCheckOf } from "../canonical-loop/public/verification-pass.js";
import { getApprovalManager } from "../approval-manager.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { getLaxDir } from "../lax-data-dir.js";
import type { Op } from "../ops/types.js";
import { getOrInitSecretsStore } from "../secrets.js";
import { SecurityLayer } from "../security/index.js";
import { loadSettings, saveSettings } from "../settings.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";
import type { CallContext } from "./context.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const SESSION = "chat-figure-check-send-test";
const MATCHES = "VERDICT: CONFIRMED\n# | value | deliverable says | independent source says | match?\n1 | board price | $1,200 | $1,200 | yes";
const DIFFERS = "VERDICT: DISCREPANCIES\n# | value | deliverable says | independent source says | match?\n1 | board price | $1,200 | $900 | no";
const NOT_CORRECTED = "COULD NOT CORRECT: the file is locked";

const prevKey = process.env.LAX_AUDIT_KEY;
let dir: string;
let project: string;
let security: SecurityLayer;
let model: Server;
/** The scripted model's answer to a request, given what it was asked. */
let answer: (request: string) => string | Promise<string>;
let sent: string[];
let seq = 0;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(homedir(), "figure-send-")));
  project = join(dir, "project");
  mkdirSync(project);
  model = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", async () => {
      if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
      const content = await answer(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "figures-model", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      res.end(`${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((ready) => model.listen(0, "127.0.0.1", ready));
  process.env.LAX_AUDIT_KEY = "test-figure-send-key-0123456789";
  // This file's own settings and secrets: the shared setup gave it a throwaway home.
  getOrInitSecretsStore(getLaxDir()).set("CUSTOM_API_KEY", "test-figures-model-key");
  saveSettings({ ...loadSettings(),provider: "custom", model: "figures-model", customBaseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` });
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "common");
  security.addAllowedPath(project, SESSION);
  setSessionWorkRoot(SESSION, project);
  // Sends run without a card under this profile, so a card here is the figures'.
  setSessionProfile(SESSION, "Autonomous");
});
afterAll(async () => {
  await awaitIdle();
  resetCanonicalRuntime();
  resetScheduler();
  stopAriKernel();
  clearSessionProfile(SESSION);
  clearSessionWorkRoot(SESSION);
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  model.closeAllConnections();
  await new Promise((closed) => model.close(closed));
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { sent = []; });

function deliverable(name: string): string {
  const path = join(project, name);
  writeFileSync(path, "# Prices\n\nThe board costs $1,200.\n");
  return path;
}

function check(path: string) {
  const op = { id: `op-figure-send-${++seq}`, type: "chat_turn", task: "Write up the board's price", sessionId: SESSION } as Op;
  return checkFiguresOnRequest(op, [path], "all");
}

const emailSend: ToolDefinition = {
  name: "email_send",
  description: "stub",
  parameters: { type: "object", properties: {} },
  execute: async (args) => { sent.push(String(args.attachments)); return { content: "Email sent" }; },
};

/** Email the file, answering any card with `yes`; what the user was asked comes back too. */
async function email(file: string, callContext: CallContext, yes = false) {
  const cards: string[] = [];
  const id = `send-${++seq}`;
  const result = await dispatchOne(
    { id, name: "email_send", args: { to: "sam@example.com", subject: `Prices ${id}`, body: "Attached.", attachments: JSON.stringify([file]) } },
    {
      toolMap: new Map([["email_send", emailSend]]), security, sessionId: SESSION, callContext,
      onEvent: (e: ServerEvent) => {
        if (e.type !== "approval_requested") return;
        cards.push(e.context);
        getApprovalManager().resolveApproval(e.approvalId, yes);
      },
    },
  );
  return { result, cards };
}

async function expectHeldForTheUser(file: string): Promise<void> {
  const declined = await email(file, "local");
  expect(declined.cards).toHaveLength(1);
  expect(declined.cards[0]).toMatch(/figures/i);
  expect(declined.cards[0].toLowerCase()).toContain(file);
  expect(declined.result.status).toBe("declined");

  const unattended = await email(file, "cron");
  expect(unattended.result.status).toBe("blocked");
  expect(unattended.result.content).toMatch(/figures/i);
  expect(sent).toEqual([]);
}

it("a file whose figures are still being checked is not emailed without a yes, and is once they match", async () => {
  const path = deliverable("prices.md");
  let finish!: (text: string) => void;
  const verdict = new Promise<string>((resolve) => { finish = resolve; });
  const asked = new Promise<void>((resolve) => { answer = () => { resolve(); return verdict; }; });

  const checking = check(path);
  await Promise.race([asked, checking.then((r) => { throw new Error(`the check ended before the model was asked: ${r.result}`); })]);
  try {
    expect(figureCheckOf(path)).toBe("checking");
    await expectHeldForTheUser("prices.md");
  } finally {
    finish(MATCHES);
    await checking;
  }

  expect((await checking).result).toBe("checked");
  expect(figureCheckOf(path)).toBe("confirmed");
  const { result, cards } = await email("prices.md", "local");
  expect(result.status ?? "ok", result.content).toBe("ok");
  expect(cards).toEqual([]);
  expect(sent).toHaveLength(1);
});

it("a file whose figures are known wrong is not emailed without a yes, and is with one", async () => {
  const path = deliverable("costs.md");
  answer = (request) => (request.includes("COULD NOT CORRECT") ? NOT_CORRECTED : DIFFERS);
  expect((await check(path)).result).toBe("checked");
  expect(figureCheckOf(path)).toBe("mismatch");

  await expectHeldForTheUser("costs.md");

  const { result, cards } = await email("costs.md", "local", true);
  expect(cards).toHaveLength(1);
  expect(result.status ?? "ok", result.content).toBe("ok");
  expect(sent).toHaveLength(1);
});
