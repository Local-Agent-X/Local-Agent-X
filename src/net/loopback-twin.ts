/**
 * Why a loopback URL was refused when its server is up. A dev server told
 * "localhost" binds whichever address the name resolves to first, which on
 * Windows is IPv6 `::1`; a call to `127.0.0.1` on the same port is then
 * refused exactly as if nothing ran. A skeptic started `vite preview --port
 * 7311`, its browser was refused at 127.0.0.1:7311 twice, and its report said
 * the sandbox's network blocked previews (habit-tracker, 2026-12-15).
 *
 * After a refusal, this asks the other loopback address on the same port, and
 * says what it found only when that one answers: a fact the model can act on,
 * never a guess. A connection to this machine's own loopback never leaves it.
 */
import { connect } from "node:net";

const PROBE_MS = 500;

/** Whether a TCP listener answers at host:port within the probe time. */
function tcpAnswers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (answered: boolean) => { socket.destroy(); resolve(answered); };
    socket.setTimeout(PROBE_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const REFUSED = /ECONNREFUSED|ERR_CONNECTION_REFUSED/;
const TWIN: Readonly<Record<string, { host: string; shown: string; bound: string }>> = {
  "127.0.0.1": { host: "::1", shown: "[::1]", bound: "IPv6 loopback (::1) only" },
  "[::1]": { host: "127.0.0.1", shown: "127.0.0.1", bound: "IPv4 loopback (127.0.0.1) only" },
};

/**
 * A line to add to a refused call's error when the server is listening on the
 * other loopback address; "" when the failure was not a refusal, the URL is
 * not a loopback address, or nothing answers there either.
 */
export async function loopbackTwinNote(url: string, failure: string, answers = tcpAnswers): Promise<string> {
  if (!REFUSED.test(failure)) return "";
  let parsed: URL;
  try { parsed = new URL(url); } catch { return ""; }
  const twin = TWIN[parsed.hostname];
  if (!twin) return "";
  const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
  if (!(await answers(twin.host, port))) return "";
  const local = new URL(url);
  local.hostname = "localhost";
  return `\nNothing listens on ${parsed.hostname}:${port}, but ${twin.shown}:${port} answers: the server is bound to ${twin.bound}. ` +
    `Use ${local.href}, which reaches either, or start the server with an explicit --host 127.0.0.1.`;
}
