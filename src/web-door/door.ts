/**
 * The way in from the web, for an Agent X that runs on a server.
 *
 * The interface's own listener answers this machine only, and its key is handed
 * out on the machine. The door is a second loopback listener, behind an HTTPS
 * server (Caddy, docs/hosting.md): it asks for a name and password, and carries
 * a signed-in browser's requests to the listener they are for (forward.ts).
 * Nothing passes it unsigned: no page, no script, no status route.
 *
 * It runs only when web-door.json exists (settings.ts), and is itself bound to
 * loopback, so a server whose HTTPS front is missing exposes nothing.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createLogger } from "../logger.js";
import { doorAddress, portOfHost, type DoorAddress } from "./addresses.js";
import { forwardRequest, forwardUpgrade } from "./forward.js";
import { checkDoorPassword } from "./passwords.js";
import { readDoorSettings, type DoorSettings } from "./settings.js";
import { signedInName, signInCookies, signOutCookies } from "./sessions.js";
import { SIGN_IN_PAGE_HEADERS, signInPage, signOutPage } from "./sign-in-page.js";
import { SignInTries } from "./sign-in-tries.js";

const logger = createLogger("web-door");
const MAX_FORM_BYTES = 4096;

/** A page of the interface: "/" or a page beside it. Not an upload shown as a page. */
const INTERFACE_PAGE = /^\/(?:[\w-]+(?:\.html)?)?$/;

function show(res: ServerResponse, status: number, body: string, more: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { ...SIGN_IN_PAGE_HEADERS, ...more });
  res.end(body);
}

/** The address the HTTPS server in front saw: the last one it wrote. */
export function visitorOf(req: IncomingMessage): string {
  const seen = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
  return seen || req.socket.remoteAddress || "unknown";
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_FORM_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf-8"));
}

/** Puts the interface's key where its pages look for it (public/js/shared.js),
 *  as the start-up link does on a desktop. */
function withKey(html: string, key: string): string {
  const value = JSON.stringify(key).replace(/</g, "\\u003c");
  const script = `<script>try{localStorage.setItem("lax_token",${value});sessionStorage.setItem("lax_token",${value})}catch(e){}</script>`;
  return html.replace(/<head[^>]*>/i, (head) => head + script);
}

export interface DoorDeps {
  uiPort: number;
  /** The interface's key, asked for each page. */
  interfaceKey: () => string;
  settings?: () => DoorSettings | null;
}

export function createDoor(deps: DoorDeps): Server {
  const readSettings = deps.settings ?? readDoorSettings;
  const tries = new SignInTries();

  const signIn = async (req: IncomingMessage, res: ServerResponse, settings: DoorSettings, door: DoorAddress): Promise<void> => {
    if (req.headers.origin !== door.origin) { show(res, 403, signInPage("Please sign in from this page.")); return; }
    const visitor = visitorOf(req);
    if (tries.blocked(visitor)) { show(res, 429, signInPage("Too many tries. Wait 15 minutes, then try again.")); return; }
    const form = await readForm(req);
    const name = (form?.get("name") ?? "").trim().toLowerCase();
    // Counted before the check, so tries sent side by side all count.
    tries.failed(visitor);
    const right = await checkDoorPassword(settings, name, (form?.get("password") ?? "").trim());
    if (right === "busy") { show(res, 503, signInPage("The server is busy. Try again in a moment.")); return; }
    if (!right) {
      logger.warn(`[web-door] a sign-in from ${visitor} was refused`);
      show(res, 401, signInPage("That username or password isn't right."));
      return;
    }
    tries.succeeded(visitor);
    logger.info(`[web-door] "${name}" signed in from ${visitor}`);
    res.writeHead(303, { Location: "/", "Cache-Control": "no-store", "Set-Cookie": signInCookies(settings, name) });
    res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const settings = readSettings();
    if (!settings) { res.writeHead(503); res.end(); return; }
    const door = doorAddress(settings.address, deps.uiPort);
    const url = new URL(req.url || "/", "http://door.invalid");
    // The HTTPS server asks before it gets a certificate for a name (it calls
    // this listener directly, by its loopback name).
    if (req.headers.host === `127.0.0.1:${settings.port}` && url.pathname === "/door/certificate") {
      res.writeHead(portOfHost(door, url.searchParams.get("domain") ?? "") === null ? 404 : 200);
      res.end();
      return;
    }
    const port = portOfHost(door, req.headers.host);
    if (port === null) { res.writeHead(421, { "Content-Type": "text/plain" }); res.end("No such address."); return; }
    const main = port === door.uiPort;
    if (main && req.method === "POST" && url.pathname === "/door/sign-in") return signIn(req, res, settings, door);
    if (!signedInName(settings, main ? "main" : "apps", req.headers.cookie)) {
      const wantsPage = req.method === "GET" && String(req.headers.accept ?? "").includes("text/html");
      if (!wantsPage) { res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end('{"error":"Sign in first."}'); return; }
      if (main) { show(res, 200, signInPage()); return; }
      res.writeHead(303, { Location: door.origin + "/", "Cache-Control": "no-store" });
      res.end();
      return;
    }
    if (main && url.pathname === "/door/sign-out") {
      if (req.method === "POST" && req.headers.origin === door.origin) show(res, 200, signInPage(), { "Set-Cookie": signOutCookies(settings) });
      else show(res, 200, signOutPage());
      return;
    }
    const editPage = main && INTERFACE_PAGE.test(url.pathname) ? (html: string) => withKey(html, deps.interfaceKey()) : undefined;
    forwardRequest(req, res, { door, port, editPage });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      logger.warn(`[web-door] a request failed: ${(e as Error).message}`);
      if (res.headersSent) res.destroy();
      else { res.writeHead(500); res.end(); }
    });
  });
  server.on("upgrade", (req, socket, head) => {
    try {
      const settings = readSettings();
      const door = settings && doorAddress(settings.address, deps.uiPort);
      // The interface's sockets only; an app's address has none.
      if (!settings || !door || portOfHost(door, req.headers.host) !== door.uiPort || !signedInName(settings, "main", req.headers.cookie)) { socket.destroy(); return; }
      forwardUpgrade(req, socket, head, { door, port: door.uiPort });
    } catch (e) {
      logger.warn(`[web-door] a socket failed: ${(e as Error).message}`);
      socket.destroy();
    }
  });
  return server;
}

/** Opens the door when this machine is set up to have one. Never stops the
 *  server from starting: the interface on this machine still works without it. */
export async function startWebDoor(deps: DoorDeps): Promise<Server | null> {
  try {
    const settings = readDoorSettings();
    if (!settings) return null;
    const server = createDoor(deps);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(settings.port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    logger.info(`[web-door] open for ${settings.address} on 127.0.0.1:${settings.port}, ${Object.keys(settings.logins).length} sign-in(s)`);
    return server;
  } catch (e) {
    logger.error(`[web-door] not open: ${(e as Error).message}`);
    return null;
  }
}
