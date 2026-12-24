// A command that asks for a stored secret (secret_env), through the one tool
// entry (executeToolCalls) with the real approval manager: what the user is
// asked, and whether the command runs. Only the tool's body is a stub, which
// records what it was given. secret-env-approval.test.ts covers the gate alone.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getApprovalManager } from "../approval-manager.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { getLaxDir } from "../lax-data-dir.js";
import { getOrInitSecretsStore } from "../secrets.js";
import { SecurityLayer } from "../security/index.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";
import type { CallContext } from "./context.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const SECRET = "PIPELINE_DEPLOY_TOKEN";
const VALUE = "made-up-value-for-this-test-7319";
const COMMAND = "gh release list";

const prevKey = process.env.LAX_AUDIT_KEY;
const sessions: string[] = [];
let dir: string;
let project: string;
let security: SecurityLayer;
let ran: Array<Record<string, unknown>>;
let seq = 0;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(homedir(), "secret-env-")));
  project = join(dir, "project");
  mkdirSync(project);
  process.env.LAX_AUDIT_KEY = "test-secret-env-key-0123456789";
  // The shared setup gave this file a throwaway home, so this store is its own.
  getOrInitSecretsStore(getLaxDir()).set(SECRET, VALUE);
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "common");
});
afterAll(() => {
  stopAriKernel();
  for (const session of sessions) { clearSessionProfile(session); clearSessionWorkRoot(session); }
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { ran = []; });

/** A conversation of its own, so an answer given in one test is not remembered
 *  in the next. Shell runs without a card under this profile and a secret's use
 *  asks, so a card here is the secret's. The work root is what a scheduled job's
 *  shell needs to run at all. */
function newSession(): string {
  const session = `secret-env-pipeline-${++seq}`;
  sessions.push(session);
  setSessionProfile(session, "Power");
  security.addAllowedPath(project, session);
  setSessionWorkRoot(session, project);
  return session;
}

/** Run the command, answering any card with `yes`; what the user was asked comes back too. */
async function run(tool: string, opts: { yes?: boolean; secret?: string; callContext?: CallContext }) {
  const cards: Array<Extract<ServerEvent, { type: "approval_requested" }>> = [];
  const stub: ToolDefinition = {
    name: tool,
    description: "stub",
    parameters: { type: "object", properties: {} },
    execute: async (args) => { ran.push(args); return { content: "command ran" }; },
  };
  const result = await dispatchOne(
    { id: `secret-env-${++seq}`, name: tool, args: { command: COMMAND, ...(opts.secret ? { secret_env: { GH_TOKEN: opts.secret } } : {}) } },
    {
      toolMap: new Map([[tool, stub]]), security, sessionId: newSession(), callContext: opts.callContext ?? "local",
      onEvent: (e) => {
        if (e.type !== "approval_requested") return;
        cards.push(e);
        getApprovalManager().resolveApproval(e.approvalId, opts.yes ?? false);
      },
    },
  );
  return { result, cards };
}

describe.each(["bash", "process_start"])("a %s command given a stored secret", (tool) => {
  it("does not run when the user says no to the secret, and the result says they declined", async () => {
    const { result, cards } = await run(tool, { secret: SECRET, yes: false });
    expect(ran).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0].context).toContain(SECRET);
    expect(cards[0].context).toContain(COMMAND);
    expect(result.status).toBe("declined");
    expect(result.content).toMatch(/declined/i);
    expect(JSON.stringify({ cards, result })).not.toContain(VALUE);
  });

  it("runs when the user says yes, after that one card", async () => {
    const { result, cards } = await run(tool, { secret: SECRET, yes: true });
    expect(cards).toHaveLength(1);
    expect(result.status ?? "ok", result.content).toBe("ok");
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ command: COMMAND, secret_env: { GH_TOKEN: SECRET } });
    expect(JSON.stringify({ cards, result })).not.toContain(VALUE);
  });

  it("does not run in a scheduled job, where nobody can be asked, though the same command without the secret does", async () => {
    const { result, cards } = await run(tool, { secret: SECRET, callContext: "cron" });
    expect(ran).toEqual([]);
    expect(cards).toEqual([]);
    expect(result.status).toBe("blocked");
    expect(result.content).toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(VALUE);

    const plain = await run(tool, { callContext: "cron" });
    expect(plain.result.status ?? "ok", plain.result.content).toBe("ok");
    expect(ran).toHaveLength(1);
  });

  it("does not run with a secret the app keeps for its own sign-ins, and the user is not asked", async () => {
    const { result, cards } = await run(tool, { secret: "MCP_OAUTH_0123456789ABCDEF_DEADBEEF_ACCESS", yes: true });
    expect(ran).toEqual([]);
    expect(cards).toEqual([]);
    expect(result.status).toBe("blocked");
  });
});
