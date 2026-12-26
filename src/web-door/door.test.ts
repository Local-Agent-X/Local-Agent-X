import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { addAppOriginPort, removeAppOriginPort, setAgentOriginPort } from "../security/layer/agent-origin-port.js";
import { uiPageCsp } from "../server/app-serving-policy.js";
import { createDoor } from "./door.js";
import { hashDoorPassword, makeDoorPassword } from "./passwords.js";
import { newDoorSettings, type DoorSettings } from "./settings.js";

// A stand-in for each listener behind the door, on real sockets.
const KEY = "operator-key-1234567890";
const HOST = "agent.example.com";
const ORIGIN = `https://${HOST}`;
let ui: Server, app: Server, files: Server, door: Server;
let uiPort: number, appPort: number, filesPort: number;
let settings: DoorSettings;
let passwords: Record<string, string>;
let lastSeen: { url?: string; headers: IncomingHttpHeaders } | null = null;

const portOf = (s: Server) => (s.address() as AddressInfo).port;
const listen = (s: Server) => new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }
function ask(path: string, opts: { host?: string; method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port: portOf(door), path, method: opts.method ?? "GET",
      headers: { host: opts.host ?? HOST, accept: "text/html", ...opts.headers },
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}
const signIn = (name: string, password: string, headers: Record<string, string> = {}) =>
  ask("/door/sign-in", { method: "POST", headers: { origin: ORIGIN, ...headers }, body: new URLSearchParams({ name, password }).toString() });
const cookiesFrom = (a: Answer) => (a.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]);
async function signedIn(): Promise<{ main: string; apps: string }> {
  const [main, apps] = cookiesFrom(await signIn("apple", passwords.apple));
  return { main, apps };
}

beforeAll(async () => {
  ui = createServer((req, res) => {
    lastSeen = { url: req.url, headers: req.headers };
    if (req.url === "/api/agent-origin") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ origin: `http://127.0.0.1:${filesPort}`, uiPort })); return; }
    if (req.url === "/apps/demo/") { res.writeHead(302, { location: `http://127.0.0.1:${appPort}/apps/demo/` }); res.end(); return; }
    if (req.url === "/api/echo") { res.setHeader("content-type", "application/json"); req.pipe(res); return; }
    res.setHeader("content-type", "text/html");
    // The policy the interface really sends: a stand-in here once hid what the door left untranslated.
    res.setHeader("content-security-policy", uiPageCsp({ filesOrigin: `http://127.0.0.1:${filesPort}`, framable: false }));
    res.end("<html><head><title>Agent X</title></head></html>");
  });
  const sockets = new WebSocketServer({ server: ui, path: "/ws/chat", handleProtocols: () => "lax-auth" });
  sockets.on("connection", (ws, req) => { lastSeen = { headers: req.headers }; ws.on("message", (m) => ws.send(`echo ${String(m)}`)); });
  app = createServer((req, res) => { lastSeen = { headers: req.headers }; res.setHeader("content-type", "text/html"); res.end(`<head></head>bridge(["http://127.0.0.1:${uiPort}"])`); });
  files = createServer((_req, res) => res.end("a file"));
  await Promise.all([ui, app, files].map(listen));
  uiPort = portOf(ui); appPort = portOf(app); filesPort = portOf(files);
  setAgentOriginPort(filesPort);
  addAppOriginPort(appPort);
  passwords = { apple: makeDoorPassword(), google: makeDoorPassword() };
});
beforeEach(async () => {
  door?.close();
  settings = newDoorSettings(ORIGIN);
  settings.logins = { apple: await hashDoorPassword(passwords.apple), google: await hashDoorPassword(passwords.google) };
  door = createDoor({ uiPort, interfaceKey: () => KEY, settings: () => settings });
  await listen(door);
  settings.port = portOf(door);
  lastSeen = null;
});
afterAll(() => {
  removeAppOriginPort(appPort); setAgentOriginPort(null);
  for (const s of [ui, app, files, door]) { s.closeAllConnections(); s.close(); }
});

describe("without signing in", () => {
  it("nothing reaches what is behind the door", async () => {
    for (const path of ["/", "/api/health", "/api/auth/status", "/js/app.js", "/apps/demo/"]) {
      const res = await ask(path);
      expect(res.body, path).not.toContain(KEY);
      expect(res.body, path).toContain("Sign in");
    }
    expect((await ask("/api/settings", { headers: { accept: "*/*", authorization: `Bearer ${KEY}` } })).status).toBe(401);
    expect((await ask("/apps/demo/", { host: `app-${appPort}.${HOST}` })).status).toBe(303);
    expect((await ask("/files/a", { host: `files.${HOST}`, headers: { accept: "*/*" } })).status).toBe(401);
    expect(lastSeen).toBeNull();
  });

  it("a wrong password, a wrong name and another site's form are refused", async () => {
    expect((await signIn("apple", "nope")).status).toBe(401);
    expect((await signIn("nobody", passwords.apple)).status).toBe(401);
    expect((await signIn("__proto__", passwords.apple)).status).toBe(401);
    expect((await signIn("apple", passwords.apple, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("holds a visitor after ten wrong tries, and only that visitor", async () => {
    const from = (ip: string) => ({ "x-forwarded-for": `9.9.9.9, ${ip}` });
    for (let i = 0; i < 10; i++) await signIn("apple", "nope", from("1.1.1.1"));
    expect((await signIn("apple", passwords.apple, from("1.1.1.1"))).status).toBe(429);
    expect((await signIn("apple", passwords.apple, from("2.2.2.2"))).status).toBe(303);
  });
});

describe("signed in", () => {
  it("opens the interface with its key in the page, never to be cached", async () => {
    const { main } = await signedIn();
    const res = await ask("/", { headers: { cookie: main } });
    expect(res.status).toBe(200);
    expect(res.body).toContain(`localStorage.setItem("lax_token","${KEY}")`);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain(`frame-src 'self' ${ORIGIN} https://*.${HOST}`);
    // A workspace picture in a chat reply is drawn from the files name.
    expect(res.headers["content-security-policy"]).toContain(`img-src 'self' data: blob: https://files.${HOST};`);
    // The chat's socket is named, and nothing of this machine's own addresses is left.
    expect(res.headers["content-security-policy"]).toContain(`wss://${HOST} wss://*.${HOST}`);
    expect(res.headers["content-security-policy"]).not.toMatch(/127\.0\.0\.1|localhost/);
  });

  it("puts the key in no page but the interface's own", async () => {
    const { main, apps } = await signedIn();
    expect((await ask("/uploads/x?view=html", { headers: { cookie: main } })).body).not.toContain(KEY);
    expect((await ask("/apps/demo/", { host: `app-${appPort}.${HOST}`, headers: { cookie: apps } })).body).not.toContain(KEY);
  });

  it("hands the listener this machine's names, and none of the door's cookies or a visitor's claims", async () => {
    const { main, apps } = await signedIn();
    await ask("/api/echo", { method: "POST", body: "{}", headers: { cookie: `${main}; other=1; ${apps}`, origin: ORIGIN, "x-lax-tunnel": "1", "x-forwarded-for": "1.2.3.4" } });
    expect(lastSeen!.headers.host).toBe(`127.0.0.1:${uiPort}`);
    expect(lastSeen!.headers.origin).toBe(`http://127.0.0.1:${uiPort}`);
    expect(lastSeen!.headers.cookie).toBe("other=1");
    expect(lastSeen!.headers["x-lax-tunnel"]).toBeUndefined();
    expect(lastSeen!.headers["x-forwarded-for"]).toBeUndefined();
  });

  it("refuses a change asked for by a page that is not the door's, this machine's names included", async () => {
    const { main } = await signedIn();
    for (const origin of ["https://evil.example", `http://127.0.0.1:${uiPort}`, `https://${HOST}.evil.example`]) {
      expect((await ask("/api/echo", { method: "POST", body: "{}", headers: { cookie: main, origin } })).status, origin).toBe(403);
    }
    // An app's page is known, but as the app: the interface's own check refuses it.
    await ask("/api/echo", { method: "POST", body: "{}", headers: { cookie: main, origin: `https://app-${appPort}.${HOST}` } });
    expect(lastSeen!.headers.origin).toBe(`http://127.0.0.1:${appPort}`);
  });

  it("sends an app to its own address, and names origins the browser can reach", async () => {
    const { main, apps } = await signedIn();
    expect((await ask("/apps/demo/", { headers: { cookie: main } })).headers.location).toBe(`https://app-${appPort}.${HOST}/apps/demo/`);
    expect(JSON.parse((await ask("/api/agent-origin", { headers: { cookie: main } })).body)).toEqual({ origin: `https://files.${HOST}`, uiPort });
    expect((await ask("/apps/demo/", { host: `app-${appPort}.${HOST}`, headers: { cookie: apps } })).body).toContain(`bridge(["${ORIGIN}"])`);
  });

  it("the apps' cookie does not open the interface, under either name", async () => {
    const { apps } = await signedIn();
    const value = apps.slice(apps.indexOf("=") + 1);
    for (const cookie of [apps, `__Host-lax_door=${value}`]) {
      expect((await ask("/api/x", { headers: { accept: "*/*", cookie } })).status).toBe(401);
    }
  });

  it("changing or removing a password ends that person's sessions, not the other's", async () => {
    const apple = await signedIn();
    const [google] = cookiesFrom(await signIn("google", passwords.google));
    settings.logins.apple = await hashDoorPassword("changed");
    expect((await ask("/api/x", { headers: { accept: "*/*", cookie: apple.main } })).status).toBe(401);
    delete settings.logins.apple;
    expect((await ask("/api/x", { headers: { accept: "*/*", cookie: apple.main } })).status).toBe(401);
    expect((await ask("/api/x", { headers: { accept: "*/*", cookie: google } })).status).toBe(200);
  });

  it("carries the chat's socket both ways, for the interface's own page only", async () => {
    const { main, apps } = await signedIn();
    const open = (headers: Record<string, string>, host = HOST) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${portOf(door)}/ws/chat`, ["lax-auth", KEY], { headers: { host, ...headers } });
      ws.on("open", () => ws.send("hi"));
      ws.on("message", (m) => { resolve(String(m)); ws.close(); });
      ws.on("error", () => resolve("refused"));
    });
    expect(await open({ cookie: main, origin: ORIGIN })).toBe("echo hi");
    expect(lastSeen!.headers["sec-websocket-protocol"]).toContain(KEY);
    expect(await open({ origin: ORIGIN })).toBe("refused");
    expect(await open({ cookie: main })).toBe("refused");
    expect(await open({ cookie: main, origin: "https://evil.example" })).toBe("refused");
    expect(await open({ cookie: apps, origin: ORIGIN }, `app-${appPort}.${HOST}`)).toBe("refused");
  });
});

describe("names", () => {
  it("answers no name but its own, and reaches no port that is not ours", async () => {
    const { main, apps } = await signedIn();
    for (const host of ["evil.example", `x.${HOST}`, `app-22.${HOST}`, `app-${uiPort}.${HOST}`, `app-${filesPort}.${HOST}`, "127.0.0.1"]) {
      expect((await ask("/", { host, headers: { cookie: `${main}; ${apps}` } })).status, host).toBe(421);
    }
  });

  it("tells the HTTPS server which names may have a certificate, and tells nobody else", async () => {
    const asked = (domain: string, host = `127.0.0.1:${settings.port}`) => ask(`/door/certificate?domain=${domain}`, { host });
    expect((await asked(HOST)).status).toBe(200);
    expect((await asked(`app-${appPort}.${HOST}`)).status).toBe(200);
    expect((await asked(`app-1.${HOST}`)).status).toBe(404);
    expect((await asked(`other.${HOST}`)).status).toBe(404);
    expect((await asked(HOST, HOST)).body).toContain("Sign in");
  });
});
