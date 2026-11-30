// An in-process OAuth 2.1 authorization server, for the MCP sign-in tests:
// RFC 8414 metadata, dynamic client registration (RFC 7591), the
// authorization code grant with PKCE S256 checked and the RFC 8707 resource
// kept with the grant, and the refresh-token grant. The browser step is
// `approve(authorizationUrl)`, which checks what a real server would and
// hands back the code. Every request is recorded.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenOAuthRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface FakeOAuthServerOptions {
  /** The issuer's path ("" for a bare origin). */
  issuerPath?: string;
  /** The `issuer` the metadata document names (default: the real one). */
  documentIssuer?: (issuer: string, origin: string) => string;
  /** Leave S256 out of code_challenge_methods_supported. */
  noS256?: boolean;
  /** Offer no registration endpoint. */
  noRegistration?: boolean;
  /** Serve the metadata only at this path (default: the RFC 8414 one). */
  metadataPath?: (issuerPath: string) => string;
}

interface Grant { clientId: string; resource: string | undefined; scope: string | undefined }

export class FakeOAuthServer {
  readonly seen: SeenOAuthRequest[] = [];
  origin = "";
  issuer = "";
  /** Called with each access token issued, so a protected resource can accept it. */
  onAccessToken: (token: string, grant: Grant) => void = () => {};
  /** Seconds an access token lasts (expires_in). */
  accessLifetimeS = 3600;
  /** How a refresh is answered: issued (default), refused as invalid_grant, or failed with 500. */
  refreshMode: "ok" | "invalid_grant" | "error" = "ok";
  /** Rotate the refresh token on each refresh. */
  rotateRefresh = false;
  readonly clients = new Map<string, { redirectUris: string[]; secret?: string }>();
  /** Issue a client secret at registration: a random one, or this one. */
  issueClientSecret: boolean | string = false;
  /** The token_type an issued token is named with. */
  tokenType = "Bearer";
  /** Answers a token request before the default handling, when it returns an answer. */
  answerToken: ((form: URLSearchParams) => { status: number; body: unknown } | null) | null = null;
  /** Answers a registration instead of the default handling, when set. */
  answerRegistration: { status: number; body: unknown } | null = null;
  private readonly codes = new Map<string, Grant & { challenge: string; redirectUri: string }>();
  private readonly refreshTokens = new Map<string, Grant>();
  private issued = 0;
  private server: Server | null = null;

  constructor(readonly opts: FakeOAuthServerOptions = {}) {}

  static async start(opts: FakeOAuthServerOptions = {}): Promise<FakeOAuthServer> {
    const fake = new FakeOAuthServer(opts);
    fake.server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => { body += c; });
      req.on("end", () => fake.handle({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body }, res));
    });
    await new Promise<void>(resolve => fake.server!.listen(0, "127.0.0.1", resolve));
    fake.origin = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    fake.issuer = `${fake.origin}${opts.issuerPath ?? ""}`;
    return fake;
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>(resolve => this.server?.close(() => resolve()) ?? resolve());
  }

  /** Requests to `path`. */
  requests(path: string): SeenOAuthRequest[] {
    return this.seen.filter(r => new URL(r.path, this.origin).pathname === path);
  }

  /** The token grants asked for, in order. */
  grants(): string[] {
    return this.requests("/token").map(r => new URLSearchParams(r.body).get("grant_type") ?? "?");
  }

  /** The user approves in the browser: checks the request as a server would, and returns the code its redirect carries. */
  approve(authorizationUrl: string): string {
    const q = new URL(authorizationUrl).searchParams;
    const client = this.clients.get(q.get("client_id") ?? "");
    if (!client) throw new Error("unknown client");
    if (!client.redirectUris.includes(q.get("redirect_uri") ?? "")) throw new Error("redirect_uri not registered");
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) throw new Error("not a PKCE code request");
    const code = `code-${randomBytes(8).toString("hex")}`;
    this.codes.set(code, {
      clientId: q.get("client_id")!, challenge: q.get("code_challenge")!, redirectUri: q.get("redirect_uri")!,
      resource: q.get("resource") ?? undefined, scope: q.get("scope") ?? undefined,
    });
    return code;
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }

  private metadata(): Record<string, unknown> {
    return {
      issuer: this.opts.documentIssuer ? this.opts.documentIssuer(this.issuer, this.origin) : this.issuer,
      authorization_endpoint: `${this.origin}/authorize`,
      token_endpoint: `${this.origin}/token`,
      ...(this.opts.noRegistration ? {} : { registration_endpoint: `${this.origin}/register` }),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: this.opts.noS256 ? ["plain"] : ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    };
  }

  private handle(req: SeenOAuthRequest, res: ServerResponse): void {
    this.seen.push(req);
    const path = new URL(req.path, this.origin).pathname;
    const metadataPath = this.opts.metadataPath ? this.opts.metadataPath(this.opts.issuerPath ?? "") : `/.well-known/oauth-authorization-server${this.opts.issuerPath ?? ""}`;
    if (req.method === "GET" && path === metadataPath) { this.json(res, 200, this.metadata()); return; }
    if (req.method === "POST" && path === "/register" && !this.opts.noRegistration) { this.register(req, res); return; }
    if (req.method === "POST" && path === "/token") { this.token(new URLSearchParams(req.body), res); return; }
    res.writeHead(404).end();
  }

  private register(req: SeenOAuthRequest, res: ServerResponse): void {
    if (this.answerRegistration) { this.json(res, this.answerRegistration.status, this.answerRegistration.body); return; }
    const body = JSON.parse(req.body) as { redirect_uris?: string[] };
    const clientId = `client-${this.clients.size + 1}`;
    const secret = typeof this.issueClientSecret === "string" ? this.issueClientSecret : this.issueClientSecret ? `cs-${randomBytes(12).toString("hex")}` : undefined;
    this.clients.set(clientId, { redirectUris: body.redirect_uris ?? [], ...(secret ? { secret } : {}) });
    this.json(res, 201, { client_id: clientId, ...(secret ? { client_secret: secret, token_endpoint_auth_method: "client_secret_post" } : {}), redirect_uris: body.redirect_uris });
  }

  private issue(grant: Grant, res: ServerResponse, refresh?: string): void {
    const n = ++this.issued;
    const access = `at-${n}-${randomBytes(12).toString("hex")}`;
    const nextRefresh = refresh && !this.rotateRefresh ? undefined : `rt-${n}-${randomBytes(12).toString("hex")}`;
    if (nextRefresh) this.refreshTokens.set(nextRefresh, grant);
    if (refresh && nextRefresh) this.refreshTokens.delete(refresh);
    this.onAccessToken(access, grant);
    this.json(res, 200, { access_token: access, token_type: this.tokenType, expires_in: this.accessLifetimeS, ...(nextRefresh ? { refresh_token: nextRefresh } : {}) });
  }

  private clientOk(form: URLSearchParams, clientId: string): boolean {
    const client = this.clients.get(clientId);
    return !!client && (!client.secret || form.get("client_secret") === client.secret);
  }

  private token(form: URLSearchParams, res: ServerResponse): void {
    const custom = this.answerToken?.(form);
    if (custom) { this.json(res, custom.status, custom.body); return; }
    if (form.get("grant_type") === "authorization_code") {
      const grant = this.codes.get(form.get("code") ?? "");
      this.codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const ok = grant && grant.clientId === form.get("client_id") && this.clientOk(form, grant.clientId) && grant.redirectUri === form.get("redirect_uri")
        && createHash("sha256").update(verifier).digest("base64url") === grant.challenge && grant.resource === (form.get("resource") ?? undefined);
      if (!ok) { this.json(res, 400, { error: "invalid_grant" }); return; }
      this.issue(grant, res);
      return;
    }
    if (form.get("grant_type") === "refresh_token") {
      if (this.refreshMode === "error") { this.json(res, 500, { error: "server_error" }); return; }
      const refresh = form.get("refresh_token") ?? "";
      const grant = this.refreshTokens.get(refresh);
      if (this.refreshMode === "invalid_grant" || !grant || grant.clientId !== form.get("client_id") || !this.clientOk(form, grant.clientId) || grant.resource !== (form.get("resource") ?? undefined)) {
        this.json(res, 400, { error: "invalid_grant", error_description: `refresh token ${refresh} is not valid` });
        return;
      }
      this.issue(grant, res, refresh);
      return;
    }
    this.json(res, 400, { error: "unsupported_grant_type" });
  }
}
