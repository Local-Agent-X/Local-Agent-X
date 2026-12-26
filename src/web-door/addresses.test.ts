/**
 * The door rewrites what a listener behind it wrote (a policy, a redirect, a
 * page) so this machine's own addresses become the door's public names.
 *
 * It translated `http://127.0.0.1` and nothing else that means the same: the
 * interface's policy kept `ws://127.0.0.1:* ws://localhost:*`, which told a
 * browser on another computer that the page may open sockets to that
 * computer's own machine (2026-12-25). A stand-in policy in door.test.ts hid
 * it. So this reads the real policies, and every wildcard origin of this
 * machine written anywhere in the server's source, and requires that none is
 * left as written.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addAppOriginPort, removeAppOriginPort, setAgentOriginPort } from "../security/layer/agent-origin-port.js";
import { uiPageCsp, workspaceAppHtmlHeaders } from "../server/app-serving-policy.js";
import { doorAddress, toPublicOrigins } from "./addresses.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = "agent.example.com";
const UI = 7007, FILES = 58797, APP = 53991;
const door = doorAddress(`https://${HOST}`, UI);
const LOOPBACK = /127\.0\.0\.1|localhost/;

beforeAll(() => { setAgentOriginPort(FILES); addAppOriginPort(APP); });
afterAll(() => { removeAppOriginPort(APP); setAgentOriginPort(null); });

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith(".ts") && !/\.test(-helper)?\.ts$/.test(e.name) ? [join(dir, e.name)] : []);
}

/** Every `<scheme>://<this machine>:*` the server's source writes, with where. */
function wildcardsWritten(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of sourceFiles(SRC)) {
    for (const [token] of readFileSync(file, "utf8").matchAll(/[a-z][a-z0-9+.-]*:\/\/(?:127\.0\.0\.1|localhost):\*/g)) {
      found.set(token, [...(found.get(token) ?? []), relative(SRC, file).split("\\").join("/")]);
    }
  }
  return found;
}

describe("a loopback origin, as the door hands it to a browser somewhere else", () => {
  it("becomes the public name of that listener, for a page and for its sockets", () => {
    expect(toPublicOrigins(door, `http://127.0.0.1:${UI}/x`)).toBe(`https://${HOST}/x`);
    expect(toPublicOrigins(door, `http://localhost:${FILES}/a.png`)).toBe(`https://files.${HOST}/a.png`);
    expect(toPublicOrigins(door, `http://127.0.0.1:${APP}`)).toBe(`https://app-${APP}.${HOST}`);
    expect(toPublicOrigins(door, `ws://127.0.0.1:${UI}/ws/chat`)).toBe(`wss://${HOST}/ws/chat`);
    expect(toPublicOrigins(door, `wss://localhost:${APP}/hmr`)).toBe(`wss://app-${APP}.${HOST}/hmr`);
  });

  it("becomes every name of the door when it means any listener of this machine", () => {
    for (const name of ["127.0.0.1", "localhost"]) {
      expect(toPublicOrigins(door, `http://${name}:*`)).toBe(`https://${HOST} https://*.${HOST}`);
      expect(toPublicOrigins(door, `https://${name}:*`)).toBe(`https://${HOST} https://*.${HOST}`);
      expect(toPublicOrigins(door, `ws://${name}:*`)).toBe(`wss://${HOST} wss://*.${HOST}`);
      expect(toPublicOrigins(door, `wss://${name}:*`)).toBe(`wss://${HOST} wss://*.${HOST}`);
    }
  });

  it("stays as written for a port that is no listener of ours: no name reaches another program", () => {
    expect(toPublicOrigins(door, "http://127.0.0.1:5432")).toBe("http://127.0.0.1:5432");
    expect(toPublicOrigins(door, "ws://localhost:9229")).toBe("ws://localhost:9229");
  });
});

describe("the policies the server sends, through the door", () => {
  it("name no address of this machine: the interface's page", () => {
    const sent = toPublicOrigins(door, uiPageCsp({ filesOrigin: `http://127.0.0.1:${FILES}`, framable: false }));
    expect(sent).not.toMatch(LOOPBACK);
    expect(sent).toContain(`img-src 'self' data: blob: https://files.${HOST};`);
    // The chat's own socket, by name: not every browser reads 'self' as covering wss.
    expect(sent).toMatch(new RegExp(`connect-src [^;]*wss://${HOST.replace(/\./g, "\\.")} wss://\\*\\.${HOST.replace(/\./g, "\\.")}`));
  });

  it("name no address of this machine: an app's page", () => {
    const sent = toPublicOrigins(door, workspaceAppHtmlHeaders([`http://127.0.0.1:${UI}`])["Content-Security-Policy"]!);
    expect(sent).not.toMatch(LOOPBACK);
    expect(sent).toContain(`https://${HOST}`);
  });

  it("leave no wildcard of this machine as written, whichever file wrote it and in whatever scheme", () => {
    const written = wildcardsWritten();
    // The scan sees what it is for: the forms the policies are known to use.
    for (const known of ["http://127.0.0.1:*", "http://localhost:*", "ws://127.0.0.1:*", "ws://localhost:*", "wss://127.0.0.1:*", "wss://localhost:*"]) {
      expect([...written.keys()], known).toContain(known);
    }
    const left = [...written].filter(([token]) => LOOPBACK.test(toPublicOrigins(door, token))).map(([token, files]) => `${token} (${[...new Set(files)].join(", ")})`);
    expect(left, "written in the server's source and not translated by toPublicOrigins").toEqual([]);
  });
});
