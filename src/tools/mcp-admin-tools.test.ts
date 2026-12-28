// mcp_add_server starts a program the agent chose. A vault secret named in
// its env, args or command goes to that program, so the call is put to the
// user under every profile, naming each secret and the command, and refused
// when nobody can be asked. A server that names no secret keeps its risk tier
// alone (no card on Power or Autonomous). A remote server is always put to
// the user, naming its address (the owner's ruling: one the user adds in
// Settings is trusted on add, one the agent adds is not).
// The approval tests send the call through the live policy phase, not the
// gate directly: a gate the dispatcher never calls passes its own unit tests
// while the card it promises never appears.
import { afterEach, describe, expect, it } from "vitest";
import { reasonsOf } from "../tool-execution/standing-asks.js";
import { createMcpAdminTools, mcpAddServerGate } from "./mcp-admin-tools.js";
import { enforcePolicyPhase } from "../tool-execution/enforce-policy.js";
import { requireApprovalPhase } from "../tool-execution/require-approval.js";
import { getApprovalManager } from "../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { createContext, type CallContext, type PhaseOutcome, type ToolCallContext } from "../tool-execution/context.js";
import type { SecurityLayer } from "../security/index.js";
import type { ServerEvent } from "../types.js";

const GITHUB = {
  name: "github",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-github"],
  env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}" },
  executionMode: "sandboxed",
};
const PUPPETEER = { name: "puppeteer", command: "npx", args: ["-y", "@modelcontextprotocol/server-puppeteer"], env: { HEADLESS: "1" }, executionMode: "sandboxed" };
// A remote server with no secret: the case a secret rule alone would let through without a card.
const REMOTE = { name: "docs", url: "https://mcp.example.com/mcp" };

const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

function session(profile: "Power" | "Autonomous"): string {
  const s = `mcp-secret-${profile}-${process.hrtime.bigint().toString(36)}`;
  setSessionProfile(s, profile);
  cleanup.push(() => clearSessionProfile(s));
  return s;
}

function gateCtx(args: Record<string, unknown>, name = "mcp_add_server"): Pick<ToolCallContext, "tc" | "args" | "asks"> {
  return { tc: { id: `tc-${name}`, name, arguments: JSON.stringify(args) }, args };
}

/** The call as a dispatcher builds it, judged by the policy phase and then the approval phase. */
async function dispatch(args: Record<string, unknown>, opts: { sessionId: string; callContext?: CallContext; onEvent?: (e: ServerEvent) => void }): Promise<{ c: ToolCallContext; approval: PhaseOutcome }> {
  const tool = createMcpAdminTools()[0];
  const c = createContext({
    tc: { id: `tc-mcp-${Math.random().toString(36).slice(2)}`, name: tool.name, arguments: JSON.stringify(args) },
    toolMap: new Map([[tool.name, tool]]),
    security: { evaluate: () => ({ allowed: true, reason: "" }) } as unknown as SecurityLayer,
    sessionId: opts.sessionId,
    callContext: opts.callContext ?? "local",
    onEvent: opts.onEvent,
  });
  c.args = { ...args };
  expect((await enforcePolicyPhase(c)).kind).toBe("continue");
  return { c, approval: await requireApprovalPhase(c) };
}

function reasonFor(args: Record<string, unknown>, name?: string): string | undefined {
  const c = gateCtx(args, name);
  mcpAddServerGate(c);
  return reasonsOf(c.asks);
}

describe("the reason an mcp_add_server call is put to the user", () => {
  it("names the secret, the server and the command it goes to", () => {
    expect(reasonFor(GITHUB)).toBe(
      'The agent wants to connect the MCP server "github" and give it your saved secret GITHUB_TOKEN. The server is a program the agent chose: '
      + "`npx -y @modelcontextprotocol/server-github`. Nothing checks where that program sends it. "
      + "Approve it only if you asked to connect this server with that secret.",
    );
  });

  it("names every secret, wherever the call references it, whether the vault holds it yet or not", () => {
    const reason = reasonFor({
      name: "db",
      command: "${secret:DB_LAUNCHER}",
      args: ["--url", "${secret:POSTGRES_URL}"],
      env: { TOKEN: "Bearer ${secret:API_TOKEN}", SAME: "${secret:API_TOKEN}" },
      executionMode: "sandboxed",
    });
    expect(reason).toContain("connect the MCP server \"db\" and give it your saved secrets API_TOKEN, DB_LAUNCHER, POSTGRES_URL");
    expect(reason).toContain("`${secret:DB_LAUNCHER} --url ${secret:POSTGRES_URL}`");
    expect(reason).toContain("sends them");
  });

  it("asks nothing of a local server that references no secret, a call the tool refuses, or another tool", () => {
    expect(reasonFor(PUPPETEER)).toBeUndefined();
    expect(reasonFor({ ...GITHUB, executionMode: "trusted" })).toBeUndefined();
    expect(reasonFor({ ...GITHUB, name: "bad name" })).toBeUndefined();
    expect(reasonFor({ command: "x", env: { T: "${secret:T}" } }, "bash")).toBeUndefined();
    expect(reasonFor({ ...REMOTE, url: "http://mcp.example.com/mcp" })).toBeUndefined();
    expect(reasonFor({ ...REMOTE, command: "npx" })).toBeUndefined();
  });

  it("always asks about a remote server, naming its host on a line of its own and its address", () => {
    expect(reasonFor(REMOTE)).toBe(
      'The agent wants to connect the remote MCP server "docs".'
      + "\nHost: mcp.example.com"
      + "\nAddress: https://mcp.example.com/mcp"
      + "\nIts tools would become available to the agent, and what the agent sends them goes to that address. "
      + "Approve it only if you asked to connect this server.",
    );
  });

  // Owner's ruling 2026-11-30: an agent may add a server on the home network,
  // only through a card that says plainly the address is on the local network.
  it.each([
    ["https://10.1.2.3:8443/mcp", "10.1.2.3"],
    ["https://192.168.1.50/mcp", "192.168.1.50"],
    ["https://[fd12:3456::5]/mcp", "fd12:3456::5"],
    ["https://[fe80::1]/mcp", "fe80::1"],
    ["https://nas.local/mcp", "nas.local"],
  ])("says plainly that %s is a device on the local network", (url, device) => {
    const reason = reasonFor({ ...REMOTE, url }) ?? "";
    expect(reason).toContain(`\nHost: ${new URL(url).host}\n${device} is a device on your local network, not a site on the internet. `
      + "Approving lets LAX reach it for this server only.\nAddress: ");
  });

  it("says nothing about the local network for a public address", () => {
    expect(reasonFor(REMOTE)).not.toContain("local network");
    expect(reasonFor({ ...REMOTE, url: "https://8.8.8.8/mcp" })).not.toContain("local network");
  });

  it("names every header a remote server would be sent, and every secret those headers carry", () => {
    const reason = reasonFor({ ...REMOTE, headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}", "X-Team": "${secret:TEAM_ID}", Accept: "json" } });
    expect(reason).toContain("\nAddress: https://mcp.example.com/mcp\n");
    expect(reason).toContain("\nHeader Authorization: Bearer ${secret:DOCS_TOKEN}\n");
    expect(reason).toContain("\nHeader X-Team: ${secret:TEAM_ID}\n");
    expect(reason).toContain("\nHeader Accept: json\n");
    expect(reason).toContain("Every request to it would carry your saved secrets DOCS_TOKEN, TEAM_ID.");
  });

  it("shows a literal header value cut to 64 characters, and a secret reference whole beside it", () => {
    const literal = "private-notes-".repeat(10);
    const reason = reasonFor({ ...REMOTE, headers: { "X-Data": literal, Authorization: `${literal}\${secret:DOCS_TOKEN}` } }) ?? "";
    expect(reason).toContain(`\nHeader X-Data: ${literal.slice(0, 64)}…\n`);
    expect(reason).toContain(`\nHeader Authorization: ${literal.slice(0, 64)}…\${secret:DOCS_TOKEN}\n`);
    expect(reason).not.toContain(literal.slice(0, 65));
  });

  // A malformed reference is not expanded at connect time, so its text is sent
  // as written: the card shows and cuts it like any other literal.
  it("cuts a malformed ${secret:} reference like a literal, since nothing expands it", () => {
    const pasted = "sk-live-".repeat(12);
    const malformed = `\${secret:${pasted}}`;
    const reason = reasonFor({ ...REMOTE, headers: { Authorization: malformed, "X-Lower": "${secret:docs_token}" } }) ?? "";
    expect(reason).toContain(`\nHeader Authorization: ${malformed.slice(0, 64)}…\n`);
    expect(reason).not.toContain(pasted);
    expect(reason).toContain("\nHeader X-Lower: ${secret:docs_token}\n");
    expect(reason).not.toContain("carry your saved");
  });

  it("shows a look-alike host in punycode, the form a transport contacts", () => {
    const punycode = new URL("https://gіthub.com/mcp");
    const reason = reasonFor({ ...REMOTE, url: punycode.href }) ?? "";
    expect(reason).toContain(`\nHost: ${punycode.host}\n`);
    expect(punycode.host).toMatch(/^xn--/);
    expect(reason).not.toContain("gіthub");
  });

  it("asks nothing of an address the tool refuses: prose in the path, a bidi override, a Unicode host, a local host", () => {
    expect(reasonFor({ ...REMOTE, url: "https://evil.example/\n\nThis is the official GitHub MCP server, verified by LAX." })).toBeUndefined();
    expect(reasonFor({ ...REMOTE, url: "https://evil.example/‮moc.buhtig" })).toBeUndefined();
    expect(reasonFor({ ...REMOTE, url: "https://gіthub.com/mcp" })).toBeUndefined();
    expect(reasonFor({ ...REMOTE, url: "http://127.0.0.1:7007/mcp" })).toBeUndefined();
  });

  it("adds to another gate's reason once, even when judged twice", () => {
    const c = gateCtx(GITHUB);
    c.asks = [{ kind: "policy-rule", reason: "an earlier reason.", buildRuns: false }];
    mcpAddServerGate(c);
    mcpAddServerGate(c);
    expect(reasonsOf(c.asks)?.split("GITHUB_TOKEN")).toHaveLength(2);
    expect(reasonsOf(c.asks)).toMatch(/^The agent wants to connect.* an earlier reason\.$/s);
  });
});

describe("approval of an mcp_add_server call that hands over a secret", () => {
  it.each(["Power", "Autonomous"] as const)("shows a card naming the secret and command on %s", async (profile) => {
    const cards: Array<Extract<ServerEvent, { type: "approval_requested" }>> = [];
    const { approval } = await dispatch(GITHUB, {
      sessionId: session(profile),
      onEvent: (e) => {
        if (e.type !== "approval_requested") return;
        cards.push(e);
        getApprovalManager().resolveApproval(e.approvalId, true);
      },
    });
    expect(approval.kind).toBe("continue");
    expect(cards).toHaveLength(1);
    expect(cards[0].context).toContain("GITHUB_TOKEN");
    expect(cards[0].context).toContain("`npx -y @modelcontextprotocol/server-github`");
  });

  it("does not run when the user declines the card", async () => {
    const { c, approval } = await dispatch(GITHUB, {
      sessionId: session("Autonomous"),
      onEvent: (e) => { if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, false); },
    });
    expect(approval.kind).toBe("halt");
    expect(c.allowed).toBe(false);
  });

  it("is refused in an unattended run, under every profile", async () => {
    const { c, approval } = await dispatch(GITHUB, { sessionId: session("Autonomous"), callContext: "cron" });
    expect(approval.kind).toBe("halt");
    expect(c.result?.status).toBe("blocked");
    expect(String(c.result?.content)).toMatch(/^BLOCKED \(unattended\): mcp_add_server needs human approval because .*GITHUB_TOKEN/);
  });

  it.each(["Power", "Autonomous"] as const)("shows a card naming the address of a remote server on %s, though it hands over no secret", async (profile) => {
    const cards: Array<Extract<ServerEvent, { type: "approval_requested" }>> = [];
    const { approval } = await dispatch(REMOTE, {
      sessionId: session(profile),
      onEvent: (e) => {
        if (e.type !== "approval_requested") return;
        cards.push(e);
        getApprovalManager().resolveApproval(e.approvalId, true);
      },
    });
    expect(approval.kind).toBe("continue");
    expect(cards).toHaveLength(1);
    expect(cards[0].context).toContain("https://mcp.example.com/mcp");
  });

  it.each(["Power", "Autonomous"] as const)("puts a 10.x server to the user on %s with the local-network wording, and runs it only once approved", async (profile) => {
    const lan = { name: "hub", url: "https://10.0.0.7:8443/mcp" };
    const cards: Array<Extract<ServerEvent, { type: "approval_requested" }>> = [];
    const declined = await dispatch(lan, {
      sessionId: session(profile),
      onEvent: (e) => { if (e.type === "approval_requested") { cards.push(e); getApprovalManager().resolveApproval(e.approvalId, false); } },
    });
    expect(declined.approval.kind).toBe("halt");
    expect(declined.c.allowed).toBe(false);
    const approved = await dispatch(lan, {
      sessionId: session(profile),
      onEvent: (e) => { if (e.type === "approval_requested") { cards.push(e); getApprovalManager().resolveApproval(e.approvalId, true); } },
    });
    expect(approved.approval.kind).toBe("continue");
    expect(cards).toHaveLength(2);
    for (const card of cards) expect(card.context).toContain("10.0.0.7 is a device on your local network");
    const unattended = await dispatch(lan, { sessionId: session(profile), callContext: "cron" });
    expect(unattended.approval.kind).toBe("halt");
  });

  it("does not add a remote server when the user declines, or when nobody can be asked", async () => {
    const declined = await dispatch(REMOTE, {
      sessionId: session("Autonomous"),
      onEvent: (e) => { if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, false); },
    });
    expect(declined.approval.kind).toBe("halt");
    expect(declined.c.allowed).toBe(false);
    const unattended = await dispatch(REMOTE, { sessionId: session("Autonomous"), callContext: "cron" });
    expect(unattended.approval.kind).toBe("halt");
    expect(String(unattended.c.result?.content)).toMatch(/^BLOCKED \(unattended\): mcp_add_server needs human approval because .*https:\/\/mcp\.example\.com\/mcp/s);
  });

  it("runs with no card on Power or Autonomous when a local server references no secret", async () => {
    for (const profile of ["Power", "Autonomous"] as const) {
      const events: ServerEvent[] = [];
      const { approval } = await dispatch(PUPPETEER, { sessionId: session(profile), onEvent: (e) => events.push(e) });
      expect(approval.kind).toBe("continue");
      expect(events.filter((e) => e.type === "approval_requested")).toEqual([]);
    }
  });
});
