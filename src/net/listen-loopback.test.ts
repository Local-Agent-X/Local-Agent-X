// Every listener in src/ binds a loopback address, except the ones registered
// here with why. The app's listeners (the UI server, the agent origin, each
// app's origin, the sidecars, the port probes) answer this computer only, and
// a non-loopback bind is the one change that would open any of them to the
// network. The MCP serve listener is the one registered network-facing
// listener (src/mcp-serve/), opt-in and token-gated; the other exceptions bind
// no network address at all (a unix socket or a named pipe) or take a host
// their callers pass as loopback.
//
// The scan reads the compiler's syntax tree: a `.listen(...)` call with a
// loopback string literal as its host (`listen(port, "127.0.0.1", ...)`, or
// `{ host: "127.0.0.1" }` with no spread or later key after it that could
// override the host) passes; any other `.listen(...)` must be
// registered, by file and count. That includes a call with no arguments: a
// server's bare `listen()` binds every address (`::`) on a random port. The
// one bare call that passes is `this.listen()`, a class's own method (the MCP
// client's event stream), never a socket. A string holding a script is not a
// call. The serve listener's registered bind is held to 127.0.0.1 for this
// computer's listener by src/mcp-serve/listener.test.ts, which asserts the
// address the OS reports; the home network's, the one that binds every
// address, is held to TLS and home network addresses by
// src/mcp-serve/home-network.test.ts.
//
// A ws server opens a socket of its own when given a port, with no
// `.listen(` in the source, so every `new WebSocketServer(...)` must say
// `noServer: true` (it rides an HTTP server this scan already holds).
//
// UDP listens with `.bind(`, not `.listen(`: in every file that imports
// dgram, each `.bind(...)` must name a loopback literal the same way
// (`bind(port, "127.0.0.1", ...)`, or `{ address: "127.0.0.1" }`).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

interface Exception { file: string; calls: number; why: string }

const REGISTERED: readonly Exception[] = [
  { file: "src/mcp-serve/listener.ts", calls: 1, why: "the MCP serve listener: this machine's agent for approved peers, off by default and token-gated; this computer's binds 127.0.0.1 (SERVE_HOST), the home network's every address over TLS only, when the owner turned it on, answering home network addresses alone (serve-reach.ts)" },
  { file: "src/auth/loopback-callback.ts", calls: 3, why: "the OAuth redirect listener binds the host its callers pass, each a loopback address (auth/index.ts, xai-login.ts, integrations/oauth-signin.ts, mcp-client/oauth-login.ts)" },
  { file: "src/browser/container-bridge-relay.ts", calls: 1, why: "a unix socket path, no network address" },
  { file: "src/browser/egress-worker.ts", calls: 1, why: "a named pipe, no network address" },
  { file: "src/net/shell-egress-bridge.ts", calls: 1, why: "a unix socket path, no network address" },
  { file: "src/cron/cron-service.ts", calls: 1, why: "an event subscription (mission-changes.ts listen), not a socket" },
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (entry === "node_modules") continue;
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|mts|js|mjs)$/.test(entry) && !/\.test\.|\.test-helper\.|\.d\.ts$/.test(entry)) out.push(p);
  }
  return out;
}

const isLoopbackLiteral = (node: ts.Node | undefined): boolean =>
  !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && LOOPBACK_HOSTS.has(node.text);

/**
 * Whether an object literal's `key` is set, last, by `proven`. The last
 * property that could set it decides: a spread can set any key, so a spread
 * after the key (`{ host: "127.0.0.1", ...opts }`) leaves it unproven, as
 * does a shorthand or a computed value.
 */
function lastSetterProves(obj: ts.ObjectLiteralExpression, key: string, proven: (value: ts.Expression) => boolean): boolean {
  const sets = (name: ts.PropertyName | undefined): boolean =>
    !!name && (ts.isComputedPropertyName(name) || ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === key));
  const setters = obj.properties.filter((p) => ts.isSpreadAssignment(p) || sets(p.name));
  const last = setters[setters.length - 1];
  return last !== undefined && ts.isPropertyAssignment(last) && proven(last.initializer);
}

/** `(port, "127.0.0.1", ...)`, or `({ <addressKey>: "127.0.0.1", ... })` with nothing after that could override it. */
function bindsLoopback(call: ts.CallExpression, addressKey: string): boolean {
  const [first, second] = call.arguments;
  if (isLoopbackLiteral(second)) return true;
  return !!first && ts.isObjectLiteralExpression(first) && lastSetterProves(first, addressKey, isLoopbackLiteral);
}

const isMethodCall = (node: ts.Node, method: string): node is ts.CallExpression & { expression: ts.PropertyAccessExpression } =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === method;

/** A `.listen(...)` call this scan cannot prove binds loopback. */
function unprovenListen(node: ts.Node): boolean {
  if (!isMethodCall(node, "listen")) return false;
  if (node.arguments.length === 0) return node.expression.expression.kind !== ts.SyntaxKind.ThisKeyword;
  return !bindsLoopback(node, "host");
}

/** A UDP socket's `.bind(...)` (in a file that imports dgram) this scan cannot prove binds loopback; a bare `bind()` binds every address. */
function unprovenUdpBind(node: ts.Node): boolean {
  return isMethodCall(node, "bind") && !bindsLoopback(node, "address");
}

/** A `new WebSocketServer(...)` (or `new WebSocket.Server(...)`) without `noServer: true`. */
function standaloneWebSocketServer(node: ts.Node): boolean {
  if (!ts.isNewExpression(node)) return false;
  const callee = node.expression.getText();
  if (!/(^|\.)WebSocketServer$|^(WebSocket|ws|WS)\.Server$/.test(callee)) return false;
  const [opts] = node.arguments ?? [];
  return !(opts && ts.isObjectLiteralExpression(opts) && lastSetterProves(opts, "noServer", (v) => v.kind === ts.SyntaxKind.TrueKeyword));
}

/** Each file's lines holding a node `match` accepts, for the files whose text holds `needle`. */
function scan(needle: string, match: (node: ts.Node) => boolean): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const text = readFileSync(file, "utf8");
    if (!text.includes(needle)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lines: number[] = [];
    const visit = (node: ts.Node): void => {
      if (match(node)) lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (lines.length) found.set(relative(ROOT, file).replace(/\\/g, "/"), lines);
  }
  return found;
}

/** Each file's `.listen(...)` calls whose host is not a loopback literal, by line. */
const unprovenListens = (): Map<string, number[]> => scan(".listen(", unprovenListen);

/** Each file importing dgram, with its `.bind(...)` calls whose address is not a loopback literal, by line. */
const unprovenUdpBinds = (): Map<string, number[]> => scan('dgram"', unprovenUdpBind);

describe("every listener binds loopback, except the registered ones", () => {
  const found = unprovenListens();

  it("finds the listeners it knows about", () => {
    expect(found.size).toBeGreaterThan(0);
  });

  it("a listen with a host that is not a loopback literal is registered, with its count", () => {
    const drift = [...found].flatMap(([file, lines]) => {
      const row = REGISTERED.find((r) => r.file === file);
      if (!row) return [`${file}: listen at line ${lines.join(", ")} binds a host this scan cannot prove is loopback. Bind "127.0.0.1", or register it here with why.`];
      return row.calls === lines.length ? [] : [`${file}: ${lines.length} such listen calls (lines ${lines.join(", ")}), registered ${row.calls}`];
    });
    expect(drift).toEqual([]);
  });

  it("every registered file still has such a call", () => {
    expect(REGISTERED.filter((r) => !found.has(r.file)).map((r) => r.file)).toEqual([]);
  });
});

describe("every UDP socket binds loopback", () => {
  it("each dgram socket's bind(...) in src/ names a loopback literal", () => {
    expect([...unprovenUdpBinds()].map(([file, lines]) => `${file}: bind at line ${lines.join(", ")} binds an address this scan cannot prove is loopback`)).toEqual([]);
  });

  it("finds the ones it knows about", () => {
    expect(scan('dgram"', (node) => isMethodCall(node, "bind")).size).toBeGreaterThan(0);
  });
});

describe("the scan's own reach", () => {
  const parse = (code: string) => ts.createSourceFile("probe.ts", code, ts.ScriptTarget.Latest, true);
  const hits = (code: string, match: (node: ts.Node) => boolean) => {
    let n = 0;
    const visit = (node: ts.Node): void => { if (match(node)) n++; ts.forEachChild(node, visit); };
    visit(parse(code));
    return n;
  };

  it("holds a bare listen() to registration, except a class's own this.listen()", () => {
    expect(hits("server.listen();", unprovenListen)).toBe(1);
    expect(hits("this.server.listen();", unprovenListen)).toBe(1);
    expect(hits("this.listen();", unprovenListen)).toBe(0);
    expect(hits(`server.listen(0, "0.0.0.0");`, unprovenListen)).toBe(1);
    expect(hits(`server.listen(0, "127.0.0.1");`, unprovenListen)).toBe(0);
  });

  it("holds an options object to its last word on the host: a spread or a later key can override it", () => {
    expect(hits(`server.listen({ port: 0, host: "127.0.0.1" });`, unprovenListen)).toBe(0);
    expect(hits(`server.listen({ ...opts, host: "127.0.0.1" });`, unprovenListen)).toBe(0);
    expect(hits(`server.listen({ host: "127.0.0.1", ...opts });`, unprovenListen)).toBe(1);
    expect(hits(`server.listen({ host: "127.0.0.1", "host": "0.0.0.0" });`, unprovenListen)).toBe(1);
    expect(hits(`server.listen({ host: "127.0.0.1", [key]: "0.0.0.0" });`, unprovenListen)).toBe(1);
    expect(hits(`server.listen({ host });`, unprovenListen)).toBe(1);
    expect(hits(`server.listen(...args);`, unprovenListen)).toBe(1);
  });

  it("holds a UDP bind to a loopback address", () => {
    expect(hits(`sock.bind(5000, "127.0.0.1", cb);`, unprovenUdpBind)).toBe(0);
    expect(hits(`sock.bind({ port: 5000, address: "127.0.0.1" });`, unprovenUdpBind)).toBe(0);
    expect(hits(`sock.bind(5000);`, unprovenUdpBind)).toBe(1);
    expect(hits(`sock.bind();`, unprovenUdpBind)).toBe(1);
    expect(hits(`sock.bind({ address: "127.0.0.1", ...opts });`, unprovenUdpBind)).toBe(1);
  });

  it("finds a ws server that opens a socket of its own", () => {
    expect(hits("new WebSocketServer({ port: 8080 });", standaloneWebSocketServer)).toBe(1);
    expect(hits("new WebSocket.Server({ port: 8080 });", standaloneWebSocketServer)).toBe(1);
    expect(hits("new ws.WebSocketServer({ server });", standaloneWebSocketServer)).toBe(1);
    expect(hits("new WebSocketServer({ noServer: false });", standaloneWebSocketServer)).toBe(1);
    expect(hits("new WebSocketServer({ noServer: true, maxPayload: 1 });", standaloneWebSocketServer)).toBe(0);
    expect(hits("new WebSocketServer({ noServer: true, ...opts });", standaloneWebSocketServer)).toBe(1);
  });
});

describe("every ws server rides an HTTP server", () => {
  it("each new WebSocketServer(...) in src/ says noServer: true", () => {
    expect([...scan("Server(", standaloneWebSocketServer)].map(([file, lines]) => `${file}: line ${lines.join(", ")}`)).toEqual([]);
  });

  it("finds the ones it knows about", () => {
    expect(scan("WebSocketServer(", (node) => ts.isNewExpression(node) && /WebSocketServer$/.test(node.expression.getText())).size).toBeGreaterThan(0);
  });
});
