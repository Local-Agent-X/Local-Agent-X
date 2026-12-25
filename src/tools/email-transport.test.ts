// A mail password is never sent over an unencrypted connection, except to a
// server on this machine. The servers here are small ones on loopback that
// offer no STARTTLS and record what they are sent; the real nodemailer and
// imapflow talk to them with the options a remote server would get.
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import fg from "fast-glob";
import { afterEach, describe, expect, it } from "vitest";
import { listFolders } from "./email-imap.js";
import { describeMailLoginError } from "./email-login-help.js";
import { imapOptions, openSmtp, smtpOptions } from "./email-transport.js";

const PASS = "app-password";
const login = (host: string, port: number) => ({ host, port, user: "me@example.com", pass: PASS });

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
  servers = [];
});

/** A line server: `answer` returns what to say to each line. */
async function mailServer(greeting: string, answer: (line: string) => string): Promise<{ port: number; lines: string[] }> {
  const lines: string[] = [];
  const server = createServer((socket: Socket) => {
    let rest = "";
    socket.on("error", () => { /* the client hung up, as it should */ });
    socket.write(greeting);
    socket.on("data", (data) => {
      rest += data.toString("latin1");
      for (let end = rest.indexOf("\r\n"); end >= 0; end = rest.indexOf("\r\n")) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        lines.push(line);
        socket.write(answer(line));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  return { port: (server.address() as AddressInfo).port, lines };
}

const plainSmtp = () => mailServer("220 mail.test ESMTP\r\n", (line) => {
  if (/^EHLO/i.test(line)) return "250-mail.test\r\n250 AUTH PLAIN\r\n";
  if (/^AUTH/i.test(line)) return "235 ok\r\n";
  if (/^STARTTLS/i.test(line)) return "502 not supported\r\n";
  return "221 bye\r\n";
});

const plainImap = () => mailServer("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n", (line) => {
  const [tag, verb] = line.split(" ");
  return /^CAPABILITY$/i.test(verb ?? "") ? `* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK\r\n` : `${tag} OK\r\n`;
});

const secretIn = (lines: string[]) => lines.filter((l) => /^AUTH |LOGIN|AUTHENTICATE/i.test(l) || l.includes(PASS));
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("it connected"); }, (e: unknown) => e);

describe("sending", () => {
  it.each([
    [465, { secure: true }],
    [587, { secure: false, requireTLS: true }],
    [25, { secure: false, requireTLS: true }],
    [2525, { secure: false, requireTLS: true }],
  ])("port %s to a server elsewhere is encrypted before the login", (port, encryption) => {
    expect(smtpOptions(login("smtp.example.com", port))).toEqual({
      host: "smtp.example.com", port, ...encryption, auth: { user: "me@example.com", pass: PASS },
    });
  });

  it("only a server on this machine may do without", () => {
    for (const host of ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]", "127.0.0.5"]) {
      expect(smtpOptions(login(host, 1025)), host).not.toHaveProperty("requireTLS");
    }
    for (const host of ["192.168.1.20", "mail.local", "localhost.example.com", "127.0.0.1.example.com", "0.0.0.0"]) {
      expect(smtpOptions(login(host, 1025)), host).toMatchObject({ requireTLS: true });
    }
  });

  it("a server that offers no encryption gets no password, and the user is told why", async () => {
    const server = await plainSmtp();
    const { createTransport } = await import("nodemailer");
    const remote = smtpOptions(login("smtp.example.com", 587));
    const error = await failure(createTransport({ ...remote, host: "127.0.0.1", port: server.port }).verify());
    expect(secretIn(server.lines)).toEqual([]);
    expect(describeMailLoginError("smtp.example.com", error))
      .toMatch(/smtp\.example\.com did not offer an encrypted connection .* the password was not sent/);
  });

  it("a mail bridge on this machine without encryption still works", async () => {
    const server = await plainSmtp();
    expect(await (await openSmtp(login("127.0.0.1", server.port))).verify()).toBe(true);
    expect(secretIn(server.lines)).toHaveLength(1);
  });

  it("nothing else opens an SMTP connection", () => {
    const openers = fg.sync("src/**/*.ts", { ignore: ["**/*.test.ts", "**/*.test-helper.ts"] })
      .filter((f) => /import\("nodemailer"\)|^import (?!type).*from "nodemailer"/m.test(readFileSync(f, "utf8")));
    expect(openers).toEqual(["src/tools/email-transport.ts"]);
  });
});

describe("reading", () => {
  it("is TLS from the first byte, and on port 143 upgraded before the login", () => {
    for (const port of [993, 1993]) {
      const options = imapOptions(login("imap.example.com", port));
      expect(options).toMatchObject({ port, secure: true });
      expect(options).not.toHaveProperty("doSTARTTLS");
    }
    expect(imapOptions(login("imap.example.com", 143))).toMatchObject({ port: 143, secure: false, doSTARTTLS: true });
    expect(imapOptions(login("localhost", 143))).not.toHaveProperty("doSTARTTLS");
  });

  it("a server that offers no encryption gets no password, and the user is told why", async () => {
    const server = await plainImap();
    const { ImapFlow } = await import("imapflow");
    const client = new ImapFlow({ ...imapOptions(login("imap.example.com", 143)), host: "127.0.0.1", port: server.port, logger: false });
    client.on("error", () => { /* reported by connect() */ });
    const error = await failure(client.connect());
    client.close();
    expect(secretIn(server.lines)).toEqual([]);
    expect(describeMailLoginError("imap.example.com", error)).toMatch(/imap\.example\.com did not offer an encrypted connection/);
  });

  it("any other port never speaks in the clear, even to this machine", async () => {
    const server = await plainImap();
    await failure(listFolders(login("127.0.0.1", server.port)));
    expect(secretIn(server.lines)).toEqual([]);
  });
});
