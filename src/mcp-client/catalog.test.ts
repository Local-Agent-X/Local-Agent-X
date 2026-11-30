// The MCP server catalog is data the agent and Settings add servers from, so
// every entry must be one the add path accepts as it stands: a remote entry a
// vendor-run https server whose hosts are the ones its address names, a local
// entry run sandboxed, each naming the secrets its config references and the
// page its details were read from.
import { describe, expect, it } from "vitest";
import { MCP_SERVER_CATALOG, findMcpCatalogEntry, mcpCatalogAddInput, type MCPCatalogEntry } from "./catalog.js";
import { parseRemoteMcpServer } from "./remote-config.js";

const SECRET_REF_RE = /\$\{secret:([A-Z0-9_]+)\}/g;

/** Every vault secret named in the strings of `values`. */
function secretsIn(values: readonly string[]): string[] {
  return [...new Set(values.flatMap(v => [...v.matchAll(SECRET_REF_RE)].map(m => m[1])))].sort();
}

const remote = MCP_SERVER_CATALOG.filter((e): e is Extract<MCPCatalogEntry, { kind: "remote" }> => e.kind === "remote");
const stdio = MCP_SERVER_CATALOG.filter((e): e is Extract<MCPCatalogEntry, { kind: "stdio" }> => e.kind === "stdio");

describe("the MCP server catalog", () => {
  it("has unique ids that are valid server names", () => {
    const ids = MCP_SERVER_CATALOG.map(e => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]{1,64}$/);
  });

  it.each(MCP_SERVER_CATALOG.map(e => [e.id, e] as const))("%s names what it is, the https page it was read from, and the day", (_id, entry) => {
    expect(entry.label.trim()).not.toBe("");
    expect(entry.description.trim()).not.toBe("");
    expect(new URL(entry.docsUrl).protocol).toBe("https:");
    expect(entry.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("lists only vendor-run official servers as remote entries", () => {
    expect(remote.length).toBeGreaterThanOrEqual(10);
    for (const entry of remote) expect(entry.tier).toBe("official");
  });

  it.each(remote.map(e => [e.id, e] as const))("%s is an https address the agent's add path accepts, and its hosts are the one it names", (_id, entry) => {
    const url = new URL(entry.url);
    expect(url.protocol).toBe("https:");
    expect(entry.url).toBe(url.href);
    expect(entry.hosts).toEqual([url.hostname]);
    // The HTTP+SSE pair is not in this client yet (http-transport.ts), so an entry needing it could never connect.
    expect(entry.transport).toBe("streamable-http");
    const input = mcpCatalogAddInput(entry);
    if (!("url" in input)) throw new Error("a remote entry's add input names a url");
    const parsed = parseRemoteMcpServer(input, "agent");
    expect("error" in parsed ? parsed.error : null).toBeNull();
  });

  it.each(remote.map(e => [e.id, e] as const))("%s names exactly the secrets its headers carry", (_id, entry) => {
    const input = mcpCatalogAddInput(entry);
    const headers = "url" in input ? Object.values(input.headers ?? {}) : [];
    expect([...entry.requiredSecrets].sort()).toEqual(secretsIn(headers));
  });

  it("signs in by OAuth, or sends its secret as a Bearer header", () => {
    expect(mcpCatalogAddInput(findMcpCatalogEntry("linear")!)).toEqual({
      url: "https://mcp.linear.app/mcp", transport: "streamable-http", auth: { type: "oauth" },
    });
    expect(mcpCatalogAddInput(findMcpCatalogEntry("github")!)).toEqual({
      url: "https://api.githubcopilot.com/mcp/", transport: "streamable-http", headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" },
    });
  });

  it.each(stdio.map(e => [e.id, e] as const))("%s is an archived reference server, run sandboxed, naming every secret it references", (_id, entry) => {
    expect(entry.tier).toBe("reference");
    const input = mcpCatalogAddInput(entry);
    expect(input).toMatchObject({ command: entry.command, args: [...entry.args], executionMode: "sandboxed" });
    expect([...entry.requiredSecrets].sort()).toEqual(secretsIn([entry.command, ...entry.args, ...Object.values(entry.env)]));
  });

  it.each(remote.filter(e => e.signInHosts).map(e => [e.id, e] as const))("%s names sign-in hosts that are https hostnames other than its address's", (_id, entry) => {
    expect(entry.auth).toBe("oauth");
    const own = new URL(entry.url).hostname;
    expect(entry.signInHosts!.length).toBeGreaterThan(0);
    for (const host of entry.signInHosts!) {
      // A bare hostname: as an https origin it parses back to itself, with no port, path or credential.
      expect(new URL(`https://${host}`).href).toBe(`https://${host}/`);
      expect(host).not.toBe(own);
    }
  });

  it("records where the vendors known to sign in on another host do so", () => {
    const signIn = Object.fromEntries(remote.filter(e => e.signInHosts).map(e => [e.id, e.signInHosts]));
    expect(signIn).toEqual({ atlassian: ["auth.atlassian.com"], stripe: ["access.stripe.com"], monday: ["auth.monday.com"] });
  });

  it("does not list the deprecated Slack reference server", () => {
    // npm marks every version of @modelcontextprotocol/server-slack "Package no longer supported".
    expect(MCP_SERVER_CATALOG.some(e => e.kind === "stdio" && e.args.some(a => a.includes("server-slack")))).toBe(false);
    expect(findMcpCatalogEntry("reference-slack")).toBeUndefined();
  });

  it("finds an entry by id and nothing else", () => {
    expect(findMcpCatalogEntry("notion")?.label).toBe("Notion");
    expect(findMcpCatalogEntry("nope")).toBeUndefined();
    expect(findMcpCatalogEntry(42)).toBeUndefined();
  });
});
