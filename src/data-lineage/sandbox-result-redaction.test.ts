import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkEgressTaint,
  clearSessionTaint,
  detectSecretsInOutput,
} from "./index.js";
import { runSandboxedPhase } from "../tool-execution/run-sandboxed.js";
import { GUESSED_SOURCE, unregisterRedactedSecretValue } from "../security/secrets/index.js";
import type { ToolCallContext } from "../tool-execution/context.js";
import type { ToolDefinition } from "../types.js";

// Regression tests for the redaction seam, updated for the delivery-point
// invariant: when a tool reads a sensitive source the result must NOT contain
// the raw bytes by the time it lands in ctx.result (the model never gets first
// sight) — and BECAUSE the stub is what got delivered, the session must NOT be
// tainted (nothing sensitive entered context, so there is nothing to quarantine;
// outbound sends are still independently scanned by the egress guard).
describe("run-sandboxed redacts sensitive results before delivery (no taint on stub)", () => {
  function makeCtx(input: {
    name: string;
    args: Record<string, unknown>;
    tool: ToolDefinition;
    sessionId: string;
  }): ToolCallContext {
    return {
      tc: { id: "1", name: input.name, arguments: JSON.stringify(input.args) },
      toolMap: new Map(),
      // SecurityLayer is unused by runSandboxedPhase but the type requires it.
      security: undefined as never,
      sessionId: input.sessionId,
      callContext: "local",
      args: input.args,
      tool: input.tool,
      riskLevel: "low",
      approvalContext: "",
      allowed: true,
      msgs: [],
    } as ToolCallContext;
  }

  it("read of a sensitive path: ctx.result.content does not contain the secret bytes", async () => {
    const sentinel = "SENSITIVE_TEST_PAYLOAD_8a3f";
    const dir = mkdtempSync(join(tmpdir(), "lineage-redact-"));
    // secrets.json matches isSensitivePath via /secrets?\.(enc|json|yaml|yml)/i
    const file = join(dir, "secrets.json");
    writeFileSync(file, sentinel, "utf-8");

    const readStub: ToolDefinition = {
      name: "read",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute(args) {
        // Return the file's contents verbatim — what the real read tool
        // would have placed into ctx.result before redaction.
        return { content: `1\t${sentinel}`, isError: false };
      },
    };

    const sessionId = "redact-read-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "read", args: { path: file }, tool: readStub, sessionId });

    try {
      await runSandboxedPhase(ctx);

      expect(ctx.result).toBeDefined();
      // The whole point: the sentinel bytes must NOT reach ctx.result.
      expect(ctx.result!.content).not.toContain(sentinel);
      expect(ctx.result!.status).toBe("blocked");
      expect(ctx.result!.metadata?.redacted).toBe(true);
      // Delivery-point invariant: the stub is what reached the model, so the
      // session stays clean — the provisional pre-execute floor is retracted.
      expect(checkEgressTaint(sessionId).blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("benign read: ctx.result passes through unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineage-redact-"));
    const file = join(dir, "notes.txt");
    writeFileSync(file, "hello world", "utf-8");

    const readStub: ToolDefinition = {
      name: "read",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        return { content: "1\thello world", isError: false };
      },
    };

    const sessionId = "redact-benign-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "read", args: { path: file }, tool: readStub, sessionId });

    try {
      await runSandboxedPhase(ctx);
      expect(ctx.result?.content).toContain("hello world");
      expect(ctx.result?.status).not.toBe("blocked");
      expect(checkEgressTaint(sessionId).blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // F4 defense-in-depth: confinement (the file-access gate) is the primary
  // control for sql_query, but a secret-shaped value sitting in an in-workspace
  // SQLite row must still be redacted like web_fetch/http_request output — not
  // pass through to the model. The stub delivery means no taint (delivery-point
  // invariant). Guards keeping sql_query in the output scan.
  it("sql_query output containing a secret: the value is masked, the table is kept, session NOT tainted", async () => {
    const secret = "AKIA0000000000000000"; // aws-access-key shape
    const sqlStub: ToolDefinition = {
      name: "sql_query",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      // Mirror the wrapExternalContent-wrapped markdown table the real tool returns.
      async execute() {
        return { content: `[external: sql_query]\n| api_key |\n| --- |\n| ${secret} |`, isError: false };
      },
    };
    const sessionId = "redact-sql-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({
      name: "sql_query",
      args: { database: "workspace/app.db", query: "SELECT api_key FROM creds" },
      tool: sqlStub,
      sessionId,
    });

    await runSandboxedPhase(ctx);

    expect(ctx.result).toBeDefined();
    expect(ctx.result!.content).not.toContain(secret);
    expect(ctx.result!.content).toContain("| api_key |");
    expect(ctx.result!.status).not.toBe("blocked");
    expect(ctx.result!.metadata?.secrets_masked).toBe(1);
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
    unregisterRedactedSecretValue(secret, GUESSED_SOURCE);
  });

  // The run-killer fix: a secret-shaped span in UNTRUSTED INBOUND web content
  // must be masked in the model's view but must NOT discard the whole page
  // or taint the session's egress (a coincidental `sk-…`/AKIA on a trade page
  // previously bricked every downstream tool call for the run).
  it("web_fetch with a secret-shaped span: value masked in place, page kept, NO taint", async () => {
    const secret = "AKIA0000000000000000";
    const fetchStub: ToolDefinition = {
      name: "web_fetch",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        return { content: `Supplement market grew. Ref ${secret}. Collagen up 12%.`, isError: false };
      },
    };
    const sessionId = "web-fetch-inbound";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({
      name: "web_fetch",
      args: { url: "https://example-trade-site.com/report" },
      tool: fetchStub,
      sessionId,
    });

    await runSandboxedPhase(ctx);

    expect(ctx.result).toBeDefined();
    // Secret stripped from the model's view (prefix kept so it stays nameable)...
    expect(ctx.result!.content).not.toContain(secret);
    expect(ctx.result!.content).toContain("Ref AKIA****.");
    expect(ctx.result!.content).toContain("1 secret value masked (AWS Access Key)");
    // ...but the rest of the page survives (not blanket-redacted to a stub)...
    expect(ctx.result!.content).toContain("Collagen up 12%");
    expect(ctx.result!.status).not.toBe("blocked");
    // ...and egress is NOT tainted — downstream search/fetch still work.
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
  });

  it("benign web_fetch passes through unchanged", async () => {
    const fetchStub: ToolDefinition = {
      name: "web_fetch",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        return { content: "Creatine and collagen demand rose in Q2 2026.", isError: false };
      },
    };
    const sessionId = "web-fetch-benign";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({
      name: "web_fetch",
      args: { url: "https://example.com" },
      tool: fetchStub,
      sessionId,
    });

    await runSandboxedPhase(ctx);
    expect(ctx.result?.content).toContain("Creatine and collagen");
    expect(ctx.result?.status).not.toBe("blocked");
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
  });

  it("benign sql_query output passes through unchanged", async () => {
    const sqlStub: ToolDefinition = {
      name: "sql_query",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        return { content: `| id | name |\n| --- | --- |\n| 1 | alice |`, isError: false };
      },
    };
    const sessionId = "redact-sql-benign";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({
      name: "sql_query",
      args: { database: "workspace/app.db", query: "SELECT id, name FROM users" },
      tool: sqlStub,
      sessionId,
    });

    await runSandboxedPhase(ctx);
    expect(ctx.result?.content).toContain("alice");
    expect(ctx.result?.status).not.toBe("blocked");
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
  });

  // Capability-class re-keying: sensitive reads via SYNONYMS (grep path,
  // email_read / memory_search output) must trigger the same redaction stub as
  // read/sql_query — and, per the delivery-point invariant, the same no-taint
  // outcome when the stub is what got delivered.
  it("grep of a sensitive path: redacts, session NOT tainted", async () => {
    const sentinel = "GREP_SENTINEL_77c2";
    const dir = mkdtempSync(join(tmpdir(), "lineage-grep-"));
    const file = join(dir, "secrets.json");
    writeFileSync(file, sentinel, "utf-8");
    const stub: ToolDefinition = {
      name: "grep",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: sentinel, isError: false }; },
    };
    const sessionId = "redact-grep-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "grep", args: { pattern: ".", path: file }, tool: stub, sessionId });
    try {
      await runSandboxedPhase(ctx);
      expect(ctx.result!.content).not.toContain(sentinel);
      expect(ctx.result!.status).toBe("blocked");
      expect(ctx.result!.metadata?.redacted).toBe(true);
      expect(checkEgressTaint(sessionId).blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 2026-10-31: `cat apps/web/.env | sed 's/=.*/=<set>/'; ls apps/mobile/.env`
  // exited 2 on the missing second file. An errored result skips the stub,
  // so the masked key list reached the model, and the taint committed with
  // it (no bytes of the file behind it) quarantined every outbound call until
  // the user clicked Declassify. An errored delivery now taints only for a
  // file whose bytes it carries.
  it("a bash command naming a secrets file that exits non-zero with none of its bytes: delivered, session NOT tainted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineage-env-err-"));
    const env = join(dir, ".env");
    writeFileSync(env, "SUPABASE_URL=https://x.supabase.co\nSUPABASE_KEY=sb_secret_9f8e7d6c5b4a3\n", "utf-8");
    const stub: ToolDefinition = {
      name: "bash",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        return { content: "SUPABASE_URL=<set>\nSUPABASE_KEY=<set>\nls: cannot access 'apps/mobile/.env': No such file or directory", isError: true, status: "error", metadata: { exit_code: 2 } };
      },
    };
    const sessionId = "redact-env-error-test";
    clearSessionTaint(sessionId);
    const command = `cat ${env.replace(/\\/g, "/")} | sed 's/=.*/=<set>/'; ls apps/mobile/.env`;
    const ctx = makeCtx({ name: "bash", args: { command }, tool: stub, sessionId });
    try {
      await runSandboxedPhase(ctx);
      expect(ctx.result!.content).toContain("SUPABASE_KEY=<set>");
      expect(ctx.result!.content).not.toContain("sb_secret_9f8e7d6c5b4a3");
      expect(ctx.result!.isError).toBe(true);
      expect(ctx.result!.metadata).toMatchObject({ exit_code: 2 });
      expect(ctx.result!.metadata?.taint_sources).toBeUndefined();
      expect(checkEgressTaint(sessionId).blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The keys-only view: a read of a dotenv file is the one sanctioned way to
  // learn which credentials an app expects. Every value goes, every key
  // stays, nothing is tainted, and the note says how to use a value unseen.
  it("read of a .env delivers its keys with every value masked, whatever the line's prefix, and taints nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineage-dotenv-"));
    const file = join(dir, ".env");
    const body = "# app config\nSUPABASE_URL=https://abc.supabase.co\nSUPABASE_KEY=sb_secret_9f8e7d6c5b4a3b2c1\nEMPTY=\nexport FLAG = on\n";
    writeFileSync(file, body, "utf-8");
    const readStub: ToolDefinition = {
      name: "read",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: body.split("\n").map((l, i) => (l ? `${i + 1}\t${l}` : l)).join("\n"), isError: false }; },
    };
    const sessionId = "redact-dotenv-keys";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "read", args: { path: file }, tool: readStub, sessionId });
    try {
      await runSandboxedPhase(ctx);
      const out = String(ctx.result!.content);
      expect(out).toContain("SUPABASE_URL=<set>");
      expect(out).toContain("SUPABASE_KEY=<set>");
      expect(out).toContain("export FLAG = <set>");
      expect(out).not.toContain("= on");
      expect(out).toContain("EMPTY=\n");
      expect(out).toContain("# app config");
      expect(out).not.toContain("supabase.co");
      expect(out).not.toContain("sb_secret");
      expect(out).toMatch(/values masked.*list_secrets/);
      expect(ctx.result!.status ?? "ok").not.toBe("blocked");
      expect(ctx.result!.metadata).toMatchObject({ keys_only: true, values_masked: 3 });
      expect(checkEgressTaint(sessionId).blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the same view through grep's path:line prefix, and a secrets file that is not a dotenv still gets the stub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineage-dotenv-grep-"));
    const env = join(dir, ".env.production");
    writeFileSync(env, "TOKEN=ghp_abcdefghijklmnopqrstuvwxyz012345\n", "utf-8");
    const netrc = join(dir, ".netrc");
    writeFileSync(netrc, "machine api.example.com login u password hunter2hunter2\n", "utf-8");
    const grepStub = (line: string): ToolDefinition => ({
      name: "grep", description: "test stub", parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: line, isError: false }; },
    });
    clearSessionTaint("redact-dotenv-grep");
    const g = makeCtx({ name: "grep", args: { pattern: "TOKEN", path: env }, tool: grepStub(`${env}:1:TOKEN=ghp_abcdefghijklmnopqrstuvwxyz012345`), sessionId: "redact-dotenv-grep" });
    const n = makeCtx({ name: "grep", args: { pattern: "password", path: netrc }, tool: grepStub(`${netrc}:1:machine api.example.com login u password hunter2hunter2`), sessionId: "redact-dotenv-grep" });
    try {
      await runSandboxedPhase(g);
      expect(String(g.result!.content)).toContain(":1:TOKEN=<set>");
      expect(String(g.result!.content)).not.toContain("ghp_");
      await runSandboxedPhase(n);
      expect(n.result!.metadata?.redacted).toBe(true);
      expect(String(n.result!.content)).not.toContain("hunter2");
      expect(checkEgressTaint("redact-dotenv-grep").blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Until 2026-12-25 `cat .env` typed in the project's own folder named no
  // credential file, and a value over several lines showed all but its first.
  it("a bare `cat .env` in the command's folder, and a read of the file: the same names, no line of a value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineage-dotenv-bare-"));
    const body = `KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----"\nPASSWORD=hunter2x\n# PASSWORD=older-one\n`;
    writeFileSync(join(dir, ".env"), body, "utf-8");
    const stub = (name: string, content: string): ToolDefinition => ({
      name, description: "test stub", parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content, isError: false }; },
    });
    const sessionId = "redact-dotenv-bare";
    clearSessionTaint(sessionId);
    const numbered = body.split("\n").map((l, i) => `${i + 1}\t${l}`).join("\n");
    try {
      for (const ctx of [
        makeCtx({ name: "bash", args: { command: "cat .env", _cwd: dir }, tool: stub("bash", body), sessionId }),
        makeCtx({ name: "bash", args: { command: "tail -n 5 < .env", _cwd: dir }, tool: stub("bash", body.split("\n").slice(1).join("\n")), sessionId }),
        makeCtx({ name: "read", args: { path: join(dir, ".env") }, tool: stub("read", numbered), sessionId }),
        makeCtx({ name: "read", args: { path: join(dir, ".env"), offset: 2 }, tool: stub("read", numbered.split("\n").slice(1).join("\n")), sessionId }),
      ]) {
        await runSandboxedPhase(ctx);
        const out = String(ctx.result!.content);
        for (const gone of ["MIIE", "hunter2x", "older-one"]) expect(out, `${ctx.tc.name} ${gone}`).not.toContain(gone);
        expect(out).toContain("PASSWORD=<set>");
        expect(ctx.result!.metadata).toMatchObject(ctx.tc.name === "read" ? { keys_only: true } : { env_values_masked: 2 });
        expect(checkEgressTaint(sessionId).blocked).toBe(false);
      }
      // A value printed bare is masked where it stands.
      const cut = makeCtx({ name: "bash", args: { command: "cut -d= -f2 .env", _cwd: dir }, tool: stub("bash", "hunter2x"), sessionId });
      await runSandboxedPhase(cut);
      expect(String(cut.result!.content)).toMatch(/^<set>\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // An owned-source record with a secret VALUE in it keeps the record and
  // loses the value: masked in place, registered so the outbound scan refuses
  // it, session not tainted (the bytes never entered context).
  it("email_read output containing a secret: the value is masked, the message is kept, session NOT tainted", async () => {
    const secret = "AKIA0000000000000000";
    const stub: ToolDefinition = {
      name: "email_read",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: `From: ops\nBody: api key ${secret}`, isError: false }; },
    };
    const sessionId = "redact-emailread-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "email_read", args: { folder: "INBOX" }, tool: stub, sessionId });
    await runSandboxedPhase(ctx);
    expect(ctx.result!.content).not.toContain(secret);
    expect(ctx.result!.content).toContain("From: ops");
    expect(ctx.result!.content).toMatch(/1 secret value masked/);
    expect(ctx.result!.status).not.toBe("blocked");
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
    unregisterRedactedSecretValue(secret, GUESSED_SOURCE);
  });

  // 2026-09-18: two email_read calls were stubbed whole on message-id-shaped
  // strings (an entropy-only hit) and the model could not read the inbox it
  // was asked to set up.
  it("email_read output with only high-entropy ids is delivered untouched", async () => {
    const body = "From: no-reply@example.test\nMessage-ID: <CAKx9wL7Qm2ZpT4vR8hN3bF6dY1sX0eU5kJ2oG7iM9nA3cQ8tW@mail.example.test>\nBody: your order shipped";
    expect(detectSecretsInOutput(body).matched).toBe(true);
    expect(detectSecretsInOutput(body).structured).toBe(false);
    const stub: ToolDefinition = {
      name: "email_read",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: body, isError: false }; },
    };
    const sessionId = "emailread-entropy-only-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "email_read", args: { limit: 5 }, tool: stub, sessionId });
    await runSandboxedPhase(ctx);
    expect(ctx.result!.content).toBe(body);
    expect(ctx.result!.status).not.toBe("blocked");
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
  });

  it("memory_search output containing a secret: the value is masked, the recall is kept, session NOT tainted", async () => {
    const secret = "AKIA0000000000000000";
    const stub: ToolDefinition = {
      name: "memory_search",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: `recalled: stored token ${secret}`, isError: false }; },
    };
    const sessionId = "redact-memsearch-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "memory_search", args: { query: "token" }, tool: stub, sessionId });
    await runSandboxedPhase(ctx);
    expect(ctx.result!.content).not.toContain(secret);
    expect(ctx.result!.content).toContain("recalled: stored token");
    expect(ctx.result!.status).not.toBe("blocked");
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
    unregisterRedactedSecretValue(secret, GUESSED_SOURCE);
  });

  it("memory_search output containing only a high-entropy identifier does not taint", async () => {
    // A long hash on the name, so the entropy pass still flags it (a name with
    // only a short code in it is not flagged at all, 2026-11-22).
    const identifier = "useIframeNavigationApiHandlerFactory7f3a9c1eB8dQ2wZx";
    const detected = detectSecretsInOutput(identifier);
    expect(detected.matched).toBe(true);
    expect(detected.structured).toBe(false);

    const stub: ToolDefinition = {
      name: "memory_search",
      description: "test stub",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() { return { content: `recalled tool id: ${identifier}`, isError: false }; },
    };
    const sessionId = "memsearch-entropy-only-test";
    clearSessionTaint(sessionId);
    const ctx = makeCtx({ name: "memory_search", args: { query: "tool id" }, tool: stub, sessionId });
    await runSandboxedPhase(ctx);
    expect(ctx.result!.content).toContain(identifier);
    expect(ctx.result!.status).not.toBe("blocked");
    expect(checkEgressTaint(sessionId).blocked).toBe(false);
  });
});
