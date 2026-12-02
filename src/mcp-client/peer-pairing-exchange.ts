// The pairing exchange's messages to another Agent X on the home network:
// the one TLS connection this app makes without verifying the certificate it
// is shown, because nothing vouches for that certificate yet. What makes it
// safe is what it carries and what is checked:
//   - the address must be this computer or a home network address, every one
//     the name resolves to (isHomeNetworkAddress; the owner's answer to Q1,
//     same network only), never a cloud metadata address, and the connection
//     goes to the address checked, so a name cannot resolve one way for the
//     check and another for the dial;
//   - the first message (commit) carries no secret: a hash of a nonce and the
//     name this machine gives itself. Its connection's certificate pin is
//     recorded;
//   - every later message (reveal, claim) carries the attempt id, which is
//     what the other machine hands the token to, so it is written only to a
//     connection whose handshake showed the recorded pin: the pin is compared
//     when the handshake completes, before a byte of the request is sent
//     (pinnedConnection), and a connection showing any other certificate is
//     closed unwritten. Each message is a connection of its own, so each is
//     checked: a machine in the middle that passes some messages through and
//     answers another with its own certificate reads nothing of that one;
//   - the code both owners compare covers the pin (mcp-serve/pairing-code.ts),
//     so a certificate swapped in the middle from the first message on shows a
//     different code.
// Registered as a network primitive (src/net/network-primitive-registry.test.ts).
// Once paired, the machine is reached through canonicalFetch with the pin.
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { canonicalizeHost, isHomeNetworkAddress } from "../security/layer/ip-classification.js";
import { isCloudMetadataHost } from "../security/layer/local-network-grant.js";
import { DEFAULT_MCP_SERVE_LAN_PORT } from "../security/layer/mcp-serve-port.js";

/** How long one message waits for its connection, and then for its answer. */
const PAIR_REQUEST_TIMEOUT_MS = 10_000;
/** The largest answer read; a pairing answer is a few hundred bytes. */
const PAIR_ANSWER_CAP_BYTES = 16 * 1024;

/** Where the other machine's home network listener is: the address dialled, its port, and the Host header naming it as the owner typed it. */
export interface PairTarget { address: string; port: number; host: string; url: string }

export class PairingRefused extends Error {}

/** The other machine showed a certificate other than the one pairing recorded: the attempt cannot go on. */
export class CertificateChanged extends PairingRefused {
  constructor() { super("The other machine's certificate changed during pairing. Start again from a new pairing window."); }
}

/**
 * The machine the owner typed ("office-pc.local", "192.168.1.20:7018",
 * "[fd00::5]"), resolved: every address it names is on this computer or the
 * home network. The serving address (`url`) is what the MCP entry will hold.
 */
export async function resolvePairTarget(typed: string): Promise<PairTarget> {
  let url: URL;
  try { url = new URL(`https://${typed.trim()}`); } catch { throw new PairingRefused("Give the other machine's name or address, e.g. office-pc.local or 192.168.1.20"); }
  if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new PairingRefused("Give only the other machine's name or address, and its port if it is not the usual one");
  }
  const hostname = canonicalizeHost(url.hostname.replace(/^\[|\]$/g, ""));
  const port = url.port ? Number(url.port) : DEFAULT_MCP_SERVE_LAN_PORT;
  let addresses: string[];
  try { addresses = (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address); } catch { throw new PairingRefused(`No machine named ${hostname} was found on this network`); }
  const away = addresses.filter((a) => !isHomeNetworkAddress(a) || isCloudMetadataHost(canonicalizeHost(a)));
  if (addresses.length === 0 || away.length > 0) {
    throw new PairingRefused(`${hostname} is not on this computer's home network. Two Agent X machines pair only on the same network.`);
  }
  const host = `${url.hostname}:${port}`;
  return { address: addresses[0], port, host, url: new URL(`https://${host}/mcp`).href };
}

/** An answer: its status, its JSON body, and the pin of the certificate the connection showed. */
export interface PairReply { status: number; body: Record<string, unknown>; pin: string }

function unreachable(e: Error): PairingRefused {
  return e instanceof PairingRefused ? e : new PairingRefused(`Could not reach the other machine: ${(e as NodeJS.ErrnoException).code ?? e.message}`);
}

/**
 * A TLS 1.3 connection to `target` whose handshake is done, and the pin its
 * certificate has. With `pin`, a connection showing any other certificate is
 * closed before anything is written to it.
 */
function pinnedConnection(target: PairTarget, pin?: string): Promise<{ socket: TLSSocket; seen: string }> {
  return new Promise((resolve, reject) => {
    // Nothing vouches for the certificate yet: its pin is checked here and covered by the code.
    const socket = tlsConnect({ host: target.address, port: target.port, rejectUnauthorized: false, minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"] });
    const fail = (e: Error) => { socket.destroy(); reject(unreachable(e)); };
    socket.setTimeout(PAIR_REQUEST_TIMEOUT_MS, () => fail(new PairingRefused("The other machine did not answer")));
    socket.once("error", fail);
    socket.once("secureConnect", () => {
      const seen = (socket.getPeerCertificate().fingerprint256 ?? "").toUpperCase();
      if (!seen || (pin && seen !== pin.toUpperCase())) { fail(new CertificateChanged()); return; }
      socket.off("error", fail);
      socket.setTimeout(0);
      resolve({ socket, seen });
    });
  });
}

/**
 * Posts one pairing message to `/pair`. With `pin`, the message is written
 * only to a connection showing that certificate; any other is closed unwritten.
 */
export async function postPairMessage(target: PairTarget, message: Record<string, unknown>, pin?: string): Promise<PairReply> {
  const payload = JSON.stringify(message);
  const { socket, seen } = await pinnedConnection(target, pin);
  return new Promise<PairReply>((resolve, reject) => {
    const req = httpsRequest({
      // No agent: the request goes over the connection checked above, never one an agent would open unchecked.
      method: "POST", path: "/pair", timeout: PAIR_REQUEST_TIMEOUT_MS, createConnection: () => socket,
      headers: { Host: target.host, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), Connection: "close" },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > PAIR_ANSWER_CAP_BYTES) { res.destroy(); reject(new PairingRefused("The other machine's answer was too long")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>; } catch { /* a non-JSON answer reads as empty */ }
        resolve({ status: res.statusCode ?? 0, body: body && typeof body === "object" ? body : {}, pin: seen });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new PairingRefused("The other machine did not answer")));
    req.on("error", (e) => reject(unreachable(e)));
    req.end(payload);
  });
}
