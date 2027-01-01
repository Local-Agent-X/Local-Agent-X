/**
 * A bare repository served over HTTP on loopback, by git's own `http-backend`:
 * a network remote a dry run accepts, with nothing off this machine contacted.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { composeGitArgs, execGitSync } from "../git-safety.js";
import { repositoryArg, type PushTarget } from "./push-transport-guard.js";

/** Stands in for approvedPushTargets where a test pushes to a bare repository on
 *  disk, which the guard refuses: each address the push names, unchecked. */
export function uncheckedTargets(cwd: string, args: string[]): { targets: PushTarget[] } {
  const named = repositoryArg(args) ?? "origin";
  let urls = [named];
  try { urls = execGitSync(composeGitArgs(["config", "--get-all", `remote.${named}.url`]), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/); } catch { /* an address, or no such remote */ }
  return { targets: urls.map((url) => ({ from: url, url, rule: null })) };
}

export interface HttpRemote {
  /** `http://127.0.0.1:<port>`; a repository `r.git` under the folder is `<origin>/r.git`. */
  origin: string;
  /** Each request as `METHOD path?query`. */
  requests: string[];
  close: () => Promise<void>;
}

/** Serve the repositories under `folder`. With `login` (`user:password`), only to who sends it.
 *  `asked` runs at each request, before it is answered; `config` is git settings of the server's. */
export async function serveRepositories(folder: string, login?: string, on: { asked?: () => void; config?: string[] } = {}): Promise<HttpRemote> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    on.asked?.();
    if (login && req.headers.authorization !== `Basic ${Buffer.from(login).toString("base64")}`) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="t"' }).end();
      return;
    }
    const [path, query = ""] = (req.url ?? "").split("?");
    const cgi = spawn("git", ["-c", "safe.directory=*", "-c", "http.receivepack=true", ...(on.config ?? []).flatMap((c) => ["-c", c]), "http-backend"], {
      env: {
        ...process.env, GIT_PROJECT_ROOT: folder, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "", GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""), REMOTE_USER: "t", REMOTE_ADDR: "127.0.0.1",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    cgi.on("close", () => {
      const answer = Buffer.concat(out), end = answer.indexOf("\r\n\r\n");
      for (const header of answer.subarray(0, Math.max(end, 0)).toString().split("\r\n").filter(Boolean)) {
        const colon = header.indexOf(":"), value = header.slice(colon + 1).trim();
        if (header.startsWith("Status:")) res.statusCode = parseInt(value, 10);
        else res.setHeader(header.slice(0, colon), value);
      }
      res.end(answer.subarray(end + 4));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
