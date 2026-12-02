// The calling side of two Agent X machines: this machine (A) reaches the
// machine it paired with (B) through LAX's own MCP client, over B's real home
// network listener (TLS, B's own certificate), by B's pin and with the key
// pairing kept. The pin is the trust: a new address with the same pin works
// once the owner gives it in Settings; a new certificate is refused before
// anything is sent, in words that say to pair again; the key is kept for the
// entry's name and pin together, so an entry naming another pin finds none.
//
// B's listener ports are withheld from this machine's agent paths while they
// are bound (security/layer/mcp-serve-port.ts); here both machines share one
// process, so B's bound-port reservation is dropped for A's client.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSecretsStoreSingleton, SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { removeMcpServeBoundPort } from "../security/layer/mcp-serve-port.js";
import { makeServeCertificate, serveCertificate, type ServeCertificate } from "../mcp-serve/cert.js";
import { readMcpServeConfig, writeMcpServeConfig } from "../mcp-serve/config.js";
import { startMcpServeListener, type McpServeListener } from "../mcp-serve/listener.js";
import { issuePeerToken } from "../mcp-serve/peer-auth.js";
import { askToolResult } from "../mcp-serve/served-tools.js";
import type { ServedToolName } from "../mcp-serve/rpc-server.js";
import { MCPConnection } from "./connection.js";
import { MCPManager } from "./index.js";
import { movePairedMachine, peerTokenSecretName, type PeerEntryStore } from "./peer-pairing.js";
import { parseRemoteMcpServer } from "./remote-config.js";
import { isPairedMachineTool, isPeerMcpTool, mcpToolName } from "./tool-facts.js";
import type { MCPRemoteServerConfig, MCPServerConfig } from "./types.js";

let aDir: string;
let bDir: string;
const listeners: McpServeListener[] = [];
const connections: MCPConnection[] = [];
/** Every served tool call that reached B. */
let reached: ServedToolName[];
const prevDataDir = process.env.LAX_DATA_DIR;
const prevVault = getSecretsStoreSingleton();

beforeEach(() => {
  aDir = mkdtempSync(join(tmpdir(), "lax-peer-transport-a-"));
  bDir = mkdtempSync(join(tmpdir(), "lax-peer-transport-b-"));
  process.env.LAX_DATA_DIR = aDir;
  setSecretsStoreSingleton(new SecretsStore(join(aDir, "vault")));
  reached = [];
});
afterEach(async () => {
  for (const c of connections.splice(0)) c.disconnect();
  for (const l of listeners.splice(0)) await l.close();
  if (prevVault) setSecretsStoreSingleton(prevVault);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  for (const d of [aDir, bDir]) rmSync(d, { recursive: true, force: true });
});

/** B serving the home network over TLS with `cert`; the address A dials. */
async function serveB(cert: ServeCertificate): Promise<string> {
  const lan = await startMcpServeListener({
    port: 0, dataDir: bDir, tls: cert,
    tools: async (_peer, name) => { reached.push(name); return askToolResult({ status: "done", task: "ptask_b", thread: "t-b", reply: "B did it." }); },
  });
  listeners.push(lan);
  writeMcpServeConfig({ ...readMcpServeConfig(bDir), enabled: true, port: lan.port === 1 ? 2 : lan.port - 1, homeNetwork: true, lanPort: lan.port }, bDir);
  removeMcpServeBoundPort(lan.port);
  return `127.0.0.1:${lan.port}`;
}

/** What pairing leaves on A: B's token kept for (`server`, `pin`), and the entry. */
function paired(server: string, address: string, pin: string, keepFor = pin): MCPRemoteServerConfig {
  getSecretsStoreSingleton()!.appHeldVault().set(peerTokenSecretName(server, keepFor), issuePeerToken("machine", "Laptop", bDir).token);
  const parsed = parseRemoteMcpServer({ url: `https://${address}/mcp`, peer: true, tlsPin: pin }, "operator");
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed.config;
}

async function connect(server: string, entry: MCPRemoteServerConfig): Promise<MCPConnection> {
  const c = new MCPConnection(server, entry, [], false, entry, aDir);
  connections.push(c);
  await c.connect();
  return c;
}

const failure = (p: Promise<unknown>): Promise<Error | null> => p.then(() => null, (e: Error) => e);

/** The MCP entries a Settings edit rewrites, in memory. */
function entryStore(entries: Map<string, MCPServerConfig>): PeerEntryStore {
  return {
    getServers: () => [...entries].map(([name, c]) => ({
      name, kind: "remote", disabled: !!c.disabled, ...("transport" in c && c.transport ? { transport: c.transport } : {}),
      ...("tlsPin" in c && c.tlsPin ? { peer: { tlsPin: c.tlsPin } } : {}),
    })),
    addServer: (name, config) => { entries.set(name, config); },
    removeServer: (name) => { entries.delete(name); },
    reload: async () => undefined,
  };
}

describe("reaching the machine this one paired with", () => {
  it("connects by its pin with the key pairing kept, and its tools are a paired machine's", async () => {
    const cert = serveCertificate(bDir);
    const c = await connect("office", paired("office", await serveB(cert), cert.pin));
    expect(c.getTools().map((t) => t.name)).toEqual(["ask", "task_status", "task_stop"]);
    const result = await c.callTool("ask", { message: "Is the report done?" });
    expect(result.content).toContain("B did it.");
    expect(reached).toEqual(["ask"]);
    expect(isPeerMcpTool(mcpToolName("office", "ask"))).toBe(true);
    expect(isPairedMachineTool(mcpToolName("office", "ask"))).toBe(true);

    c.disconnect();
    expect(isPairedMachineTool(mcpToolName("office", "ask"))).toBe(false);
  });

  it("a new address with the same pin works after the owner gives it in Settings: nothing is paired again", async () => {
    const cert = serveCertificate(bDir);
    const entries = new Map<string, MCPServerConfig>([["office", paired("office", await serveB(cert), cert.pin)]]);
    // B's address changed (a new lease): it now answers elsewhere, with the same certificate.
    await listeners.shift()!.close();
    const moved = await movePairedMachine("office", await serveB(cert), entryStore(entries));
    if ("error" in moved) throw new Error(moved.error);
    const entry = entries.get("office") as MCPRemoteServerConfig;
    expect(entry).toMatchObject({ url: moved.url, peer: true, tlsPin: cert.pin, origin: "operator" });
    const c = await connect("office", entry);
    expect((await c.callTool("ask", { message: "Still there?" })).content).toContain("B did it.");
    expect(reached).toEqual(["ask"]);

    expect(await movePairedMachine("nobody", "127.0.0.1:7018", entryStore(entries))).toMatchObject({ status: 404 });
    expect(await movePairedMachine("office", "8.8.8.8:7018", entryStore(entries))).toMatchObject({ status: 400, error: expect.stringContaining("home network") });
  });

  it("a new address keeps what the owner set on the entry: a machine turned off stays off, and its transport stays", async () => {
    const cert = serveCertificate(bDir);
    const entries = new Map<string, MCPServerConfig>([["office", { ...paired("office", await serveB(cert), cert.pin), disabled: true, transport: "streamable-http" }]]);
    const moved = await movePairedMachine("office", await serveB(cert), entryStore(entries));
    if ("error" in moved) throw new Error(moved.error);
    expect(entries.get("office")).toMatchObject({ url: moved.url, peer: true, tlsPin: cert.pin, disabled: true, transport: "streamable-http" });
    entries.set("office", { ...(entries.get("office") as MCPRemoteServerConfig), disabled: false });
    await movePairedMachine("office", await serveB(cert), entryStore(entries));
    expect(entries.get("office")).toMatchObject({ disabled: false });
  });

  it("its tools are registered for the agent like any remote MCP server's", async () => {
    const cert = serveCertificate(bDir);
    const mgr = MCPManager.getInstance(aDir);
    mgr.addServer("office", paired("office", await serveB(cert), cert.pin));
    try {
      await mgr.connectAll();
      const listed = mgr.getAllTools().filter((t) => t.mcpServerName === "office").map((t) => t.name);
      expect(listed).toEqual(["mcp_office_ask", "mcp_office_task_status", "mcp_office_task_stop"]);
      const ask = mgr.getAllTools().find((t) => t.name === "mcp_office_ask")!;
      expect((await ask.execute({ message: "Is the report done?" })).content).toContain("B did it.");
      expect(reached).toEqual(["ask"]);
    } finally {
      mgr.removeServer("office");
    }
  });

  it("a machine at that address with a new certificate is refused before anything is sent, in words that say to pair again", async () => {
    const pairedWith = serveCertificate(bDir);
    const address = await serveB(makeServeCertificate());
    const e = await failure(connect("office", paired("office", address, pairedWith.pin)));
    expect(e?.message).toContain("pair the two machines again (re-pair)");
    expect(reached).toEqual([]);
    expect(isPairedMachineTool(mcpToolName("office", "ask"))).toBe(false);
  });

  it("the key is kept for the entry's name and pin together: an entry of that name naming another pin finds none and sends nothing", async () => {
    const cert = makeServeCertificate();
    const address = await serveB(cert);
    // A key kept for "office" paired with another certificate.
    const e = await failure(connect("office", paired("office", address, cert.pin, serveCertificate(bDir).pin)));
    expect(e?.message).toContain("no key kept for it on this machine: pair the two machines again");
    expect(reached).toEqual([]);
  });

  it("a machine that no longer accepts this one's key says to pair again", async () => {
    const cert = serveCertificate(bDir);
    const entry = paired("office", await serveB(cert), cert.pin);
    writeMcpServeConfig({ ...readMcpServeConfig(bDir), peers: [] }, bDir);
    const e = await failure(connect("office", entry));
    expect(e?.message).toContain("no longer accepts this machine's key");
    expect(reached).toEqual([]);
  });
});
