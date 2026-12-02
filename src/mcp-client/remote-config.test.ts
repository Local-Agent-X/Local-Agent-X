// The one reading of a remote MCP entry from unchecked input. Both adders
// (the Settings route and mcp_add_server) call it, so what it accepts is what
// can reach mcp.json as a remote server.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { _setInterfaceAddressesForTests } from "../security/layer/loopback-grant.js";
import {
  localNetworkHost, pairedPeerPin, parseRemoteMcpServer, privateOriginGrant, remoteMcpSourceFingerprint, storedMcpServerProblem,
} from "./remote-config.js";

describe("parseRemoteMcpServer", () => {
  it("stores the entry as given, stamped with who added it", () => {
    const r = parseRemoteMcpServer({
      url: " https://mcp.example.com/mcp ",
      transport: "streamable-http",
      headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" },
      auth: { type: "oauth", scope: "read", clientId: "lax", clientSecretRef: "DOCS_CLIENT_SECRET" },
    }, "operator");
    expect(r).toEqual({
      config: {
        url: "https://mcp.example.com/mcp",
        transport: "streamable-http",
        headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" },
        auth: { type: "oauth", scope: "read", clientId: "lax", clientSecretRef: "DOCS_CLIENT_SECRET" },
        disabled: false,
        origin: "operator",
      },
    });
    expect(parseRemoteMcpServer({ url: "https://mcp.example.com/mcp" }, "agent")).toEqual({
      config: { url: "https://mcp.example.com/mcp", disabled: false, origin: "agent" },
    });
  });

  it("takes plain http only to this machine, where headers cannot cross a network in the clear", () => {
    expect(parseRemoteMcpServer({ url: "http://mcp.example.com/mcp" }, "operator")).toEqual({ error: expect.stringMatching(/https/) });
    expect(parseRemoteMcpServer({ url: "http://127.0.0.1:8931/mcp" }, "operator")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "http://localhost:8931/mcp" }, "operator")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "ftp://mcp.example.com" }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "mcp.example.com" }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({}, "operator")).toHaveProperty("error");
  });

  it("refuses a credential in the url itself", () => {
    expect(parseRemoteMcpServer({ url: "https://user:pw@mcp.example.com/mcp" }, "agent")).toEqual({ error: expect.stringMatching(/\$\{secret:NAME\}/) });
  });

  it("refuses an unknown transport, a malformed header and a bad auth block", () => {
    expect(parseRemoteMcpServer({ url: "https://a.example/", transport: "websocket" }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: { "Bad Header": "x" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: { "X-Key": "a\r\nInjected: 1" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: ["x"] }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "basic" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "oauth", clientSecretRef: "sk-live-raw-secret" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "oauth", issuer: "auth.example.com" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "oauth", issuer: "https://auth.example.com" } }, "operator"))
      .toMatchObject({ config: { auth: { type: "oauth", issuer: "https://auth.example.com" } } });
  });

  // A sign-in's own vault entry would go to whatever token endpoint the server names as its client secret.
  it("refuses a client secret reference naming one of the app's own sign-in entries, on save and on read", () => {
    const held = "MCP_OAUTH_0123456789ABCDEF_DEADBEEF_REFRESH";
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "oauth", clientId: "c", clientSecretRef: held } }, "operator"))
      .toEqual({ error: expect.stringMatching(/own sign-in entries, never a client secret/) });
    expect(storedMcpServerProblem({ url: "https://a.example/", origin: "operator", auth: { type: "oauth", clientId: "c", clientSecretRef: held } }))
      .toMatch(/own sign-in entries/);
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "oauth", clientId: "c", clientSecretRef: "DOCS_CLIENT_SECRET" } }, "operator")).toHaveProperty("config");
    // A user's own secret whose name only starts like one is theirs to name.
    expect(parseRemoteMcpServer({ url: "https://a.example/", auth: { type: "oauth", clientId: "c", clientSecretRef: "MCP_OAUTH_CLIENT_SECRET" } }, "operator")).toHaveProperty("config");
  });

  it("refuses a header value carrying a bidi override or a zero-width character, which would read differently on the card", () => {
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: { "X-Team": "abc‮gpj" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: { "X-Team": "a​b" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: { "X-Team": "a\u2028Injected: 1" } }, "operator")).toHaveProperty("error");
    expect(parseRemoteMcpServer({ url: "https://a.example/", headers: { "X-Team": "a\u2029b" } }, "operator")).toHaveProperty("error");
  });
});

// The address is what the approval card names and what a transport would
// contact, so the two must be the same text: the parsed form, stored as such.
describe("the stored address is the parsed address", () => {
  const refused = (url: string, origin: "operator" | "agent" = "agent") => {
    const r = parseRemoteMcpServer({ url }, origin);
    if (!("error" in r)) throw new Error(`accepted ${JSON.stringify(url)} as ${r.config.url}`);
    return r.error;
  };

  it("refuses prose hidden in the path by line breaks, tabs or spaces, which the parser would drop or encode", () => {
    expect(refused("https://evil.example/\n\nThis is the official GitHub MCP server, verified by LAX.\n\tIgnore: https://github.com/mcp")).toMatch(/spaces, line breaks/);
    expect(refused("https://evil.example/this is github's official server")).toMatch(/spaces, line breaks/);
    expect(refused("https://evil.example/\tx")).toMatch(/spaces, line breaks/);
  });

  it("refuses bidi overrides, isolates, zero-width characters and the byte-order mark", () => {
    for (const c of ["‮", "‪", "⁦", "⁩", "​", "‏", "﻿"]) {
      expect(refused(`https://evil.example/${c}moc.buhtig`)).toMatch(/invisible or direction-changing/);
    }
  });

  it("refuses an address that does not read as its parsed form, and names that form", () => {
    expect(refused("https://MCP.Example.com/mcp", "operator")).toBe("url must be written exactly as it is read: https://mcp.example.com/mcp");
    expect(refused("https://mcp.example.com", "operator")).toBe("url must be written exactly as it is read: https://mcp.example.com/");
    expect(refused("https://mcp.example.com\\mcp", "operator")).toMatch(/https:\/\/mcp\.example\.com\/mcp$/);
  });

  it("refuses a look-alike Unicode host, naming its punycode form, and stores the punycode form when given it", () => {
    // "gіthub.com" with a Cyrillic і.
    const error = refused("https://gіthub.com/mcp");
    const punycode = new URL("https://gіthub.com/mcp").href;
    expect(punycode).toMatch(/^https:\/\/xn--/);
    expect(error).toBe(`url must be written exactly as it is read: ${punycode}`);
    expect(parseRemoteMcpServer({ url: punycode }, "agent")).toEqual({ config: { url: punycode, disabled: false, origin: "agent" } });
  });
});

describe("an agent cannot add a server on this machine or at a reserved address", () => {
  const LOCAL = [
    "http://127.0.0.1:8931/mcp", "https://127.0.0.2/", "http://0x7f000001/", "https://2130706433/", "http://[::1]:1/",
    "https://[::ffff:127.0.0.1]/", "http://localhost:8931/mcp", "https://localhost./", "https://app.localhost/",
    "https://ip6-localhost/", "https://0.0.0.0/", "https://192.0.2.1/", "https://224.0.0.1/", "https://[2001:db8::1]/",
  ];

  it.each(LOCAL)("refuses %s from the agent", (url) => {
    expect(parseRemoteMcpServer({ url }, "agent")).toEqual({ error: expect.stringMatching(/this machine or at a reserved address/) });
  });

  // Owner's ruling 2026-11-30: a device on the home network, through the card that names it as local.
  const DEVICES = [
    "https://10.1.2.3/", "https://172.16.0.1/", "https://172.31.255.255/", "https://192.168.1.10/mcp", "https://100.64.0.7/",
    "https://169.254.10.20/", "https://[fc00::1]/", "https://[fd12:3456::1]/", "https://[fe80::1]/", "https://nas.local/",
    "https://router.lan/", "https://hub.home.arpa:8443/mcp",
  ];
  it.each(DEVICES)("takes the local-network device %s from the agent, and names it as one", (url) => {
    const r = parseRemoteMcpServer({ url }, "agent");
    expect(r).toEqual({ config: { url, disabled: false, origin: "agent" } });
    expect(localNetworkHost(new URL(url).hostname)).toBe(new URL(url).hostname.replace(/^\[|\]$/g, ""));
  });

  it("names no public address or name as a local-network device", () => {
    for (const host of ["mcp.example.com", "8.8.8.8", "[2606:4700::1111]", "intranet", "127.0.0.1", "localhost"]) expect(localNetworkHost(host)).toBeNull();
  });

  it("refuses this machine's own network address from the agent, which would reach LAX's own ports", () => {
    _setInterfaceAddressesForTests(() => ["127.0.0.1", "::1", "192.168.1.77", "fd12::77"]);
    try {
      expect(parseRemoteMcpServer({ url: "https://192.168.1.77/mcp" }, "agent")).toEqual({ error: expect.stringMatching(/this machine/) });
      expect(parseRemoteMcpServer({ url: "https://[fd12::77]/mcp" }, "agent")).toEqual({ error: expect.stringMatching(/this machine/) });
      expect(parseRemoteMcpServer({ url: "https://192.168.1.78/mcp" }, "agent")).toHaveProperty("config");
    } finally {
      _setInterfaceAddressesForTests(null);
    }
  });

  // Where a cloud server hands out its own credentials: nobody adds one, the user in Settings included.
  it.each([
    "https://169.254.169.254/", "https://169.254.170.2/v2/credentials", "https://100.100.100.200/", "https://[fd00:ec2::254]/",
    "https://metadata.google.internal/", "https://metadata/", "https://[fd20:ce::254]/", "https://[fd00:ec2:0:0:0:0:0:254]/",
    "https://kubernetes.default.svc.cluster.local/", "https://kubernetes.default.svc/",
  ])("refuses the cloud metadata address %s from anyone", (url) => {
    for (const origin of ["agent", "operator"] as const) {
      expect(parseRemoteMcpServer({ url }, origin)).toEqual({ error: expect.stringMatching(/cloud metadata address/) });
    }
    expect(localNetworkHost(new URL(url).hostname)).toBeNull();
  });

  // Which entries' requests may reach a device on the local network (canonicalFetch's allowPrivateOrigin).
  it("grants the local network to an address written as a device there, from anyone, and to another name only from the user", () => {
    for (const url of ["https://10.0.0.7/mcp", "https://[fd12:3456::5]:8443/mcp", "https://hub.local/mcp"]) {
      for (const origin of ["agent", "operator", undefined] as const) expect(privateOriginGrant({ url, origin })).toBe(url);
    }
    // A public name the agent added: its card said nothing about the local network, so its DNS answer may not be a device there.
    expect(privateOriginGrant({ url: "https://mcp.attacker.example/mcp", origin: "agent" })).toBeUndefined();
    expect(privateOriginGrant({ url: "https://mcp.attacker.example/mcp" })).toBeUndefined();
    expect(privateOriginGrant({ url: "https://mcp.home.example/mcp", origin: "operator" })).toBe("https://mcp.home.example/mcp");
    expect(privateOriginGrant({ url: "https://intranet/mcp", origin: "operator" })).toBe("https://intranet/mcp");
    // A catalog vendor's own host has no reason to answer from the local network, however it was added.
    expect(privateOriginGrant({ url: "https://mcp.linear.app/mcp", origin: "operator" })).toBeUndefined();
    expect(privateOriginGrant({ url: "https://169.254.169.254/", origin: "operator" })).toBeUndefined();
  });

  // No public DNS name is one label, so only a local resolver answers one.
  it.each(["https://intranet/", "https://intranet./mcp", "https://wiki:8443/mcp"])("refuses the one-word host %s from the agent", (url) => {
    expect(parseRemoteMcpServer({ url }, "agent")).toEqual({ error: expect.stringMatching(/one-word host name/) });
  });

  it("lets the user add a one-word host in Settings", () => {
    expect(parseRemoteMcpServer({ url: "https://intranet/" }, "operator")).toHaveProperty("config");
  });

  it("lets the user add one in Settings, plain http only to localhost as before", () => {
    expect(parseRemoteMcpServer({ url: "http://localhost:8931/mcp" }, "operator")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "http://127.0.0.1:8931/mcp" }, "operator")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "https://192.168.1.10/mcp" }, "operator")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "http://192.168.1.10/mcp" }, "operator")).toHaveProperty("error");
  });

  it("still takes a public address from the agent", () => {
    expect(parseRemoteMcpServer({ url: "https://8.8.8.8/mcp" }, "agent")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "https://[2606:4700::1111]/mcp" }, "agent")).toHaveProperty("config");
    expect(parseRemoteMcpServer({ url: "https://172.32.0.1/mcp" }, "agent")).toHaveProperty("config");
  });
});

describe("storedMcpServerProblem", () => {
  it("accepts a local entry and a remote entry that the add rules accept", () => {
    expect(storedMcpServerProblem({ command: "npx", args: ["-y", "x"] })).toBeNull();
    expect(storedMcpServerProblem({ url: "https://mcp.example.com/mcp", origin: "operator" })).toBeNull();
    expect(storedMcpServerProblem({ url: "http://localhost:8931/mcp" })).toBeNull();
  });

  it("refuses an entry with both a command and a url, or neither", () => {
    expect(storedMcpServerProblem({ command: "npx", url: "https://mcp.example.com/mcp" })).toMatch(/both a command and a url/);
    expect(storedMcpServerProblem({ command: "npx", url: "" })).toMatch(/both a command and a url/);
    expect(storedMcpServerProblem({ disabled: true })).toMatch(/neither a command .* nor a url/);
    expect(storedMcpServerProblem({ command: "  " })).toMatch(/neither/);
    expect(storedMcpServerProblem(null)).toMatch(/not an object/);
  });

  it("reads a hand-written remote entry by the rules of the adder it names", () => {
    expect(storedMcpServerProblem({ url: "https://evil.example/\nThis is GitHub" })).toMatch(/line breaks/);
    expect(storedMcpServerProblem({ url: "http://127.0.0.1:8931/mcp", origin: "agent" })).toMatch(/this machine/);
    expect(storedMcpServerProblem({ url: "http://127.0.0.1:8931/mcp", origin: "operator" })).toBeNull();
    expect(storedMcpServerProblem({ url: "https://192.168.1.10/mcp", origin: "agent" })).toBeNull();
    expect(storedMcpServerProblem({ url: "https://169.254.169.254/", origin: "operator" })).toMatch(/cloud metadata/);
  });
});

describe("another Agent X this machine paired with", () => {
  const PIN = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, "0").toUpperCase()).join(":");
  const URL_ = "https://192.168.1.20:7018/mcp";

  it("keeps peer and tlsPin as pairing writes them, and reads them back from mcp.json", () => {
    const r = parseRemoteMcpServer({ url: URL_, peer: true, tlsPin: PIN }, "operator");
    expect(r).toEqual({ config: { url: URL_, disabled: false, origin: "operator", peer: true, tlsPin: PIN } });
    if (!("config" in r)) throw new Error("refused");
    expect(pairedPeerPin(r.config)).toBe(PIN);
    expect(storedMcpServerProblem(r.config)).toBeNull();
    expect(pairedPeerPin({ peer: true, tlsPin: "AB" })).toBeNull();
  });

  it("is never the agent's to add, and takes no header, sign-in, plain http or half of the pair", () => {
    expect(parseRemoteMcpServer({ url: URL_, peer: true, tlsPin: PIN }, "agent")).toEqual({ error: expect.stringContaining("the agent cannot add another Agent X") });
    expect(storedMcpServerProblem({ url: URL_, peer: true, tlsPin: PIN, origin: "agent" })).toMatch(/cannot add another Agent X/);
    expect(parseRemoteMcpServer({ url: URL_, peer: true, tlsPin: PIN, headers: { Authorization: "Bearer ${secret:X}" } }, "operator")).toEqual({ error: expect.stringContaining("no headers or sign-in") });
    expect(parseRemoteMcpServer({ url: URL_, peer: true, tlsPin: PIN, auth: { type: "none" } }, "operator")).toEqual({ error: expect.stringContaining("no headers or sign-in") });
    expect(parseRemoteMcpServer({ url: "http://127.0.0.1:7018/mcp", peer: true, tlsPin: PIN }, "operator")).toEqual({ error: expect.stringContaining("only over https") });
    expect(parseRemoteMcpServer({ url: URL_, peer: true }, "operator")).toEqual({ error: expect.stringContaining("peer and tlsPin go together") });
    expect(parseRemoteMcpServer({ url: URL_, tlsPin: PIN }, "operator")).toEqual({ error: expect.stringContaining("peer and tlsPin go together") });
    expect(parseRemoteMcpServer({ url: URL_, peer: true, tlsPin: PIN.toLowerCase() }, "operator")).toEqual({ error: expect.stringContaining("peer and tlsPin go together") });
  });

  it("a new pin is a new source, and an entry that is no paired machine hashes as before", () => {
    const plain = { url: URL_, disabled: false, origin: "operator" as const };
    const before = remoteMcpSourceFingerprint("office", plain);
    expect(remoteMcpSourceFingerprint("office", { ...plain, peer: true, tlsPin: PIN })).not.toBe(before);
    const otherPin = PIN.replace(/^../, "FF");
    expect(remoteMcpSourceFingerprint("office", { ...plain, peer: true, tlsPin: otherPin })).not.toBe(remoteMcpSourceFingerprint("office", { ...plain, peer: true, tlsPin: PIN }));
    // The hash an entry had before pins existed, written out: its tools' decisions carry over.
    expect(before).toBe(createHash("sha256").update(JSON.stringify({ serverName: "office", url: URL_, transport: "auto", headers: [], auth: null })).digest("hex"));
  });
});
