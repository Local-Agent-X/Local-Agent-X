# Consuming external MCP servers

LAX can consume [Model Context Protocol](https://modelcontextprotocol.io/) servers as tool sources. An MCP server is third-party executable code, not a safe data feed: review its package, publisher, version, and requested access before enabling it.

This doc covers the *consumption* side — LAX as MCP client. For exposing LAX's tools to external MCP clients, see the separate `mcp-server-exposure.md` once that ships.

## Quick start — adding a server

The easiest path is the UI: **Settings → Tools & Integrations → MCP Servers**. Quick-add a known server, choose its execution posture, set any required vault secret, and enable/disable/test/remove it without touching a file. Changes apply to the agent's tool surface live — no restart.

You can also just **ask the agent** — "set up the GitHub MCP" — and it calls the `mcp_add_server` tool, prompting you for any required secret via `request_secret` before connecting. For a server in [the server catalog](#the-server-catalog) it names the entry instead of writing out an address. (Spawning a server is `shell`-risk, so it follows your autonomy profile: Safe asks first, Normal and looser run it like any `bash` call.)

To edit by hand instead, open `~/.lax/mcp.json`. Each entry is one server:

```json
{
  "servers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:GITHUB_TOKEN}" },
      "executionMode": "sandboxed",
      "disabled": false
    }
  }
}
```

The agent picks up the new tools on next config save (file watcher reloads automatically). Tools are namespaced as `mcp_<server>_<tool>`, e.g. `mcp_github_create_issue`. A server **named `filesystem`** is skipped entirely at connect time (the subprocess is never spawned) because LAX's native `read`/`write`/`edit`/`grep`/`glob` already cover that surface with full ARI/security integration. The skip is keyed on the server name, so a filesystem server configured under a different name would still connect and expose its tools.

## Child execution posture

`executionMode` is required by the API and UI. Direct configs that omit it default to `sandboxed`, never trusted. The field is configuration, not an approval.

- `sandboxed` wraps the integrity-checked executable in the existing macOS seatbelt or Linux bubblewrap guarded profile, the same cage an agent shell runs in. This is targeted confinement, not a full sandbox: the server reaches anything off the machine only through the app's egress proxy, which applies the egress policy (on Linux its network namespace is empty except for the proxy's bridge), and keeps broad host filesystem access while selected credential paths and persistence writes are denied.
- `trusted` requests a normal child process with the current user account's host permissions. It remains blocked until the authenticated user approves that exact command/args/env fingerprint in Settings. Approval lives only in `~/.lax/mcp-local-trust.json`, is not synced, and is invalidated by a config change.
- A valid signed manifest from a key in `~/.lax/trusted-publishers.json` can authorize its manifest-bound posture without local first-use approval. The signature binds the server name, release version, command identity, args/config fingerprint, publisher key, and `executionMode`.
- Windows currently has no supported MCP guarded child confinement. A `sandboxed` entry is blocked before integrity trust or spawn; trusted execution needs the separate local approval.

The agent-facing `mcp_add_server` tool cannot create or approve trusted execution. An unsigned `executionMode: "trusted"` entry written into `mcp.json` by hand also cannot start through boot or the config watcher without matching local approval. Docker shell mode does not transparently containerize MCP servers because arbitrary host-installed MCP executables and their runtimes are not present in the shell image. Binary hash pinning, environment filtering, per-call policy, and output sanitization remain defense-in-depth controls; none makes an unreviewed server safe to run as trusted code.

### Remote servers

An entry with a `url` instead of a `command` is a remote server, reached over the network:

```json
"docs": {
  "url": "https://mcp.example.com/mcp",
  "transport": "auto",
  "headers": { "Authorization": "Bearer ${secret:DOCS_TOKEN}" },
  "origin": "operator"
}
```

- Its posture is `remote` on every platform. LAX starts no process for it, so the sandbox, local approval, signed manifest and integrity pin above do not apply, and it is never put to them.
- The url must be `https` (plain `http` only to localhost) and carries no credential; a credential goes in a header as `${secret:NAME}`, resolved at each request and only for an address the secret is approved for (Settings → Secrets); otherwise the server's status says it `needs your approval to send <SECRET> to <host>` and nothing is sent. It must be written exactly as the URL parser reads it (lowercase host, punycode for a non-ASCII name, a path of at least `/`), with no spaces, line breaks, or invisible or direction-changing characters; anything else is refused with the form to use, so the address a card or a log line shows is the one a transport would contact.
- A header expands only `${secret:NAME}`: `${HOME}`, `${USERPROFILE}` and `~/` are sent as written, never as this machine's paths. Header values refuse control, line-separator and invisible characters.
- Settings masks a header or env value with no `${...}` reference whole; in a value that mixes references and literal text, each literal word of 8 or more characters is masked (`Bearer sk-live-abc ${HOME}` shows as `Bearer •••• ${HOME}`).
- Put every credential in a `${secret:NAME}` reference, never as literal header text. A literal header is treated as a credential someone may have pasted in: a literal value of 8 or more characters, and every literal word of 8 or more characters, is masked out of everything the server sends back (below). So an ordinary literal such as `X-Workspace: engineering` also disappears from every tool result and listing that mentions it, as `••••`. A literal shorter than 8 characters (`2`, `json`) is not masked out of replies, so a short token pasted in literally is not protected there at all.
- One you add in Settings is trusted on add and stamped `origin: "operator"`. One the agent adds with `mcp_add_server` is always put to you first, under every autonomy profile (refused in an unattended run), and is stamped `origin: "agent"`. The card shows the host on its own line (punycode), the whole address, every header with literal values cut to 64 characters, and the saved secrets the headers carry. The agent cannot add a server on this machine or the local network (loopback, private, link-local and unique-local addresses, `localhost` and `.local`-style names, and one-word host names such as `https://intranet/`); you can, in Settings.
- Removing an entry, whatever its shape, withdraws any local approval held under its name.
- `origin` is advisory: it is a field in a file anyone who can edit `mcp.json` can set, never proof of who added the entry.
- An entry with both `command` and `url`, or neither, or a remote entry those rules refuse, is listed in Settings as an invalid entry with the reason and is never connected.
- It connects over Streamable HTTP (`transport` `streamable-http`, or `auto`): each message is a POST answered with JSON or an event stream; the session id the server issues and the negotiated protocol version go on every later request; a session the server ended (404) is started again once before the connection gives up, and any failure in that restart (either of its two requests failing to reach the server, an HTTP error, an unreadable or refused answer) closes the connection, so its row shows it not connected and a reconnect starts clean; disconnecting ends the session with a DELETE; and a GET stream, when the server offers one, carries what it sends unprompted. A request made while a session is being started again waits for the new one, and a 404 for a session that was already replaced is sent again on the new one rather than starting a third. A reply over 10 MB is refused.
- A server that speaks only the older HTTP+SSE transport (the protocol's 2024-11-05 shape) is reached too. With `transport: "auto"` (the default) the first request is Streamable HTTP's initialize, and only when that is answered 400, 404 or 405 does the connection try the older transport at the same address, as the protocol's backwards-compatibility section describes; a 401, any other error, a timeout or an address that cannot be reached never falls back. `transport: "sse"` goes straight to it, and `streamable-http` never tries it. The server's Settings row shows the one it answered on (`connectedTransport`). The older transport opens a GET event stream at the address; the server's first `endpoint` event names where messages are POSTed, and every reply arrives on the stream. That endpoint is taken only on the origin you added (a relative path, or the same scheme, host and port, with no credentials in it, at most 2,048 characters); any other is refused with `named a message endpoint off the origin it was added with`, never quoting the address it named, and the connection ends. Only the first endpoint a stream names is used. When the stream ends, the requests still waiting for an answer on it fail at once, it is reopened at the same backoff as Streamable HTTP's GET stream (a busy answer, 429 or 5xx, is tried again; any other refusal ends the connection), and a fresh initialize is done on the new stream before anything else is sent; a failure there ends the connection. Everything below holds for both transports, from the same code (`src/mcp-client/remote-transport-base.ts`).
- Every request goes through the same guarded fetch as the agent's web tools: the web-access policy (strict mode's allowlist included), DNS pinning and the private-address block (a public name that resolves to a private address is refused), every redirect on the same origin re-checked, and a redirect to another origin refused outright, so neither the session id nor any header follows it. A server on this machine is reached only when you added it in Settings (`origin: "operator"`); one the agent added, or an entry that names no origin, is refused there. A server elsewhere on your local network (a private address that is not this machine) is refused even when you added it in Settings: the guarded fetch has no grant for one yet, and whether Settings should be able to give one is an owner decision still pending. Tool results are wrapped as external, untrusted content, and so is the error text a server sends back for a tool call (the same for a local server). Everything a remote server sends (a result, a tool listing, an error, a notification) is masked by its transport before anything else reads it: every approved header secret, every literal header value with no `${...}` reference and every literal header word of 8 or more characters (the text Settings masks), and any URL credential, in every string at any depth, keys included (each masked as itself, so a secret with a quote or backslash is still found). A field the server writes is never quoted raw in this client's own words: a protocol version is named only when it has a version's shape (`YYYY-MM-DD`), a content type only when it is a plain media type, and a redirect it asks for is refused without naming where it pointed (a hop off the endpoint's origin, whether refused for leaving it, for its scheme, for a private or loopback address, or by the web-access policy, is reported only as `refused a redirect to another origin: an MCP endpoint does not move off the origin it was added with`). A log line quotes the server's text only on one line (control, line-break, zero-width and direction characters replaced) and cut to 500 characters. A GET stream that keeps ending soon after it opens is reopened ever more slowly (5 s doubling to 60 s), and a `retry` the server names is held to that range. An event id is sent back as `Last-Event-ID` only when it is visible ASCII of at most 256 characters; any other is dropped.
- What a server can make LAX send is bounded. LAX answers the server's own requests (a `ping`, or a method it does not offer) with at most 4 answers out at once; a request past that goes unanswered, never sent, and is counted in a warning written at most once a minute. A line the server's messages set off (a refused or failed answer, a re-listing of its tools it refused) is written at most once a minute, saying how many it stands for.
- A remote server's tools reach the agent only in a form a model can be handed: a tool whose name is not 1-64 letters, digits, `_`, `.` or `-`, whose description is over 4 KB, whose description and schema text together are over 8 KB, or whose input schema is not a JSON object of type `object` (at most 64 KB and 12 levels deep, with parameter names by the same rule), is never offered, and the log says why; so is every tool a server lists past its 200th, and every tool whose name the listing already named. Past 50 such tools, the rest are counted in one `(N more)` entry. The schema the model is handed keeps only its structure; the server's text in it (descriptions, titles, examples, defaults, patterns, string `enum` and `const` values) is listed after the tool's description, and the two reach the model together wrapped as external content, in the tool list and in a `tool_search` result alike. Where LAX shortens a description, it never cuts that block: the list of tools available on demand names a remote tool as `[MCP:<server>] a tool from a remote server — use tool_search to see it`, and a weak model's shortened tool list keeps the block whole.
- Protocol version: LAX asks for the newest version it speaks and accepts a server that answers with any version it lists (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`). A remote server that answers with another version, or none, is refused, since every later request carries the agreed version. A local (stdio) server that does is still spoken to, as before versions were checked, with a warning in the log.
- Why a remote server is not connected is shown on its row, with any secret value and any password in a URL masked. What the server itself said (an error it answered the connect with) is kept apart from LAX's own reason, in the row's `serverText`, cut to 500 characters; `mcp_add_server` hands it to the agent wrapped as external content, and wraps a connected server's tool names the same way.
- Its tools are pinned at its first successful connect (name, description, input schema and annotations, by fingerprint, in `mcp-tool-pins.json` in the data dir, machine-local). When a later listing (a reconnect, or the server's `notifications/tools/list_changed`) adds a tool or changes one, the server stays connected with only the tools you accepted before, and its row says `Tools changed — review` with what changed and an **Accept changed tools** button; accepting pins the listing you reviewed (if the server changed it again meanwhile, nothing is accepted and the new change is shown). A removed tool is gone at once. A call to a tool that is held for review or gone (the agent may still hold the name from before) is refused without contacting the server. Open Settings tabs update as soon as a re-listing changes what waits for review. One re-listing is in flight at a time: a `notifications/tools/list_changed` that arrives meanwhile, however many times the server sends it, asks for one more after it, so the newest listing is the one that stands and a flood of notifications costs two listings, not one each. Two listings start at least 10 seconds apart (the first after a quiet spell at once), so a server that says its tools changed in every listing it sends costs one listing every 10 seconds, not a loop; the agent's tools are re-registered only when what it sees changed, open tabs are told only when what waits for review changed, and the "Tools held" log line is written at most once a minute. This applies to every remote server, whoever added it, and removing the server clears its pin. Only the tools the screen above offers are judged, pinned or accepted: one it holds (a name or schema a model cannot be handed, a masked name included) is never offered, whatever you accept, and the row lists it only by a name cut to 64 characters with control and direction characters replaced, with the reason. The names in a review are the server's text, so the row keeps them in `serverText`, apart from LAX's own `statusMessage`, and `mcp_add_server` hands them to the agent wrapped.

### Remote servers that need a sign-in (OAuth 2.1)

A remote server can ask for a sign-in instead of a static header: it answers 401 with `WWW-Authenticate: Bearer`. LAX follows the MCP authorization spec, with its own code (`src/mcp-client/oauth-*.ts`):

- **Discovery.** The 401's `resource_metadata` names the server's protected-resource metadata (RFC 9728); with none, LAX reads `/.well-known/oauth-protected-resource<path>`, then the root one, on the server's own origin. Metadata on another origin, or naming a `resource` that does not cover the server's address, is refused. Its first `authorization_servers` entry is the issuer; a server that publishes no such metadata is taken as its own authorization server (the 2025-03-26 shape). The issuer's metadata is read from RFC 8414's address, then OpenID Connect discovery's, and its `issuer` must be the one the server named (a bare origin with or without its trailing slash counts as one). The one exception: the document read straight from RFC 8414's address derived from a path-scoped issuer, with no redirect, may name that issuer's bare origin. An authorization server that does not list `S256` in `code_challenge_methods_supported` is refused, and so is one (or any endpoint it names) that is not `https`: one on this machine is used only for a server you added in Settings that is itself on this machine, never for one the agent added. One on a private network (a private, link-local or cloud-metadata address, or a `.local`, `.lan`, `.internal` or `.home.arpa` name, or a one-word name such as `https://intranet/`) is refused, in LAX's own words and without naming it, for a server that is not itself on such a network; for a server you added in Settings on such a network it is tried, and a refusal by the web-access policy is told in your words (where the host is, and where to allow it when you can), never in the policy's text, which is written for the agent. Any other reserved address (`0.0.0.0`, multicast, documentation ranges), and any `.localhost` name, is refused. Every discovery, registration and token request goes through the guarded fetch, follows no redirect off its origin, and reads at most 256 KB of metadata and 64 KB of a registration or token answer.
- **Client.** `auth.clientId` (with `auth.clientSecretRef`, the name of a vault secret, for a confidential client) is used when set; otherwise LAX registers itself (RFC 7591) as a public client using PKCE, for the sign-in's loopback redirect. An authorization server that offers no registration and no configured client id cannot be signed in to; the error says to set `auth.clientId`.
- **Sign-in.** Authorization code with PKCE S256, `state`, the scope the 401 named (else the resource's `scopes_supported`), and the `resource` indicator (RFC 8707) on the authorization, code and refresh requests. A Google issuer is also asked for offline access, so it issues a refresh token.
- **Where tokens live.** In the encrypted vault, under `MCP_OAUTH_<server hash>_<issuer hash>_*` (access token, refresh token, a client secret issued at registration, and a record of the issuer, client id, token endpoint and expiry): one sign-in per (server URL, issuer). Only a name in exactly that shape (16 and 8 upper-case hex digits, then `RECORD`, `ACCESS`, `REFRESH` or `CLIENT_SECRET`) is the app's own; a secret you saved under a name that merely starts with `MCP_OAUTH_`, such as `MCP_OAUTH_CLIENT_SECRET`, stays an ordinary secret you can use, edit and name as `auth.clientSecretRef`. None is given a destination approval. The access token is sent only as `Authorization: Bearer` on requests to that server (a redirect off its origin is refused before it is followed); the refresh token only to the token endpoint kept with it. A sign-in kept for another issuer than the one the server now names loses its refresh token and registered client secret (its access token is kept until it expires), and a configured `auth.clientId` that no longer matches the sign-in's drops it. These names are the app's own, and no agent-facing path lists, reads, writes or sends them, under any profile. The vault itself keeps them: every one of its general reads and writes (`get`, `has`, `set`, `delete`, `rename`, `list`, `getMeta`, `{{NAME}}` resolution, the destination ladder) treats such a name as absent or refuses it, and only its `appHeldVault()` reaches them, which only the sign-in's own code opens (`src/secrets-app-held.test.ts` pins every vault method, every file that opens that door, and every tool that names a secret, driven with a sign-in planted). So `list_secrets`, `get_secret_meta` and the agent's briefing never see them, and `request_secret`, `browser_capture_to_secret`, `clipboard_write_from_secret`, `http_request`'s `{{NAME}}` (and `connector_create` and `email_setup`), `secret_env` on the shell and process tools, the browser's credential fill, a connector manifest's secret, an MCP entry's `${secret:NAME}` and a mail tool whose mailbox's password entry points at one refuse them, a new tool included. Settings → Secrets, which only you reach, still lists them and can delete one. `auth.clientSecretRef` may not name one either (refused when the entry is saved or read). A record is read only under the name its own issuer hashes to, and the token endpoint kept with it is judged again, as discovery judges it, before a renewal sends anything there: one this server may not use ends the sign-in. A renewal that finishes after a sign-out, a removed server or a new sign-in keeps nothing.
- **Renewal.** An access token is renewed before it is sent when it is within a minute of expiring, or within a quarter of its lifetime for one that lasts less than four minutes. A 401 gets one renewal, shared by every request that saw it and by every connection to the same address (so a rotating refresh token is never spent twice), and each request is sent again at most once. A renewal refused with `invalid_grant`, `invalid_client` or `unauthorized_client` drops the tokens, unless another renewal saved a newer refresh token meanwhile. Any other refusal (a firewall's 403, a 408), one that gets no answer, and a renewed token the server refuses at once are not tried again for 30 s, doubling to 10 minutes. A 401 for the token renewed last, less than 30 seconds after its renewal, counts as a renewed token refused at once even if the server took it in between, and a 401 may ask for at most six renewals per server address in any ten minutes. After three renewed tokens in a row are refused at once, or past those six, the address needs a sign-in, and that sticks: its row says `needs-sign-in`, no renewal of any kind is sent to it from any connection, and no answer from the server, a 2xx included, lifts it; only a new sign-in or a sign-out does (or a restart of LAX). Its warning is written once, when it starts. These bounds are shared by every connection to the address and, like the backoff and the one-minute hold below, measured on a monotonic clock, so neither a wall-clock jump nor a second connection lifts or stretches them, and a server that takes each new token once and then refuses it, answering 2xx in between, cannot make LAX renew in a loop or write a line per refusal. A renewal before the token expires is not counted: its pace is the token's own lifetime. An access token is taken to last at least 30 seconds, so one issued already expired is not renewed before every request; if the server refuses it, that is a renewed token refused at once, as above. A token that is not a Bearer token is refused, and so is any issued token or client secret that cannot be one: it must be 16 to 4096 printable ASCII characters with no space and mix at least two of lower case, upper case and digits (an access token also within RFC 6750's `b64token`). That rule is a heuristic: it refuses a one-letter "token", a plain word, a lower-case path such as `node_modules/.bin/tsc` and a host name such as `api.github.com/repos`, but text with a capital or a digit in it can still pass. The protection does not rest on it: a kept value is masked only where it matches exactly, and only in that server's own transport (see Masking below), so the worst such a value can do is hide that same text in what that one server sends. A registered client id must be printable ASCII with no space, at most 512 characters. A success answer with no usable token, or a registration answer with no client id, is reported as unreadable, not as a refusal; an answer that is JSON but not an object (`null`, a number, an array) is read as an empty one. A renewal that fails in any way no check foresaw backs off like one that got no answer.
- **Needs sign-in.** A 401 reads as needing a sign-in only when one could answer it: the entry is set up for OAuth (`auth.type: "oauth"`; never one set to `auth.type: "none"`), a sign-in is kept, the challenge names its `resource_metadata`, or the entry sends no headers of its own. A server reached with a static key that answers 401 still says `check its credentials`, and its next call reaches it. When only a new sign-in can help, the server's row says `needs-sign-in` and a tool call returns `needs the user to sign in` without contacting the server, except one a minute that goes through to check again (a 2xx answer ends it, unless the need for a sign-in stuck under Renewal above). A server on the older HTTP+SSE transport, whose event stream's GET carries the 401, reads the same, over `sse` and over `auto`. Nothing ever opens a browser or starts a sign-in from a model turn or a background job.
- **Masking.** The tokens and client secrets (a configured one included) join the transport's mask set, taken after any renewal so the answer to the request that renewed is masked too: they never appear in a log line, a Settings row, an error or anything the server sends back. Only the exact value is masked, never a shorter word taken from it, and only by that server's transport: these values are not registered as known secrets for the rest of the app, so an authorization server cannot choose text the whole app then masks and refuses. The access token is never an approved value for the send-time judge: it travels in a header, which the judge does not read, so another stored secret in a request's body is still refused. An authorization server's error is quoted only as a registered OAuth error code (`invalid_grant`, `invalid_client`, `invalid_request`, `unauthorized_client`, `unsupported_grant_type`, `invalid_scope`, `invalid_target`, `access_denied`, `server_error`, `temporarily_unavailable`, `invalid_redirect_uri`, `invalid_client_metadata`), otherwise as its HTTP status: a code-shaped string can be a secret the request carried.
- **Strict web access.** The authorization server's host is never allowed on your behalf. A sign-in that needs a host off the allowlist, a name or a public IP address alike, fails with `Allow <host> in Settings → Security → Web access, then sign in again.`, before anything is sent there. A renewal whose token endpoint is off the allowlist (strict mode turned on after signing in, or the host removed), a name or a public IP address alike, is not sent: the server's row and its tool calls say `Allow <host> in Settings → Security → Web access, and the sign-in is renewed within a minute.`, and it is tried again every 30 seconds. Only the strict allowlist's refusal is put that way: the refusal of a device on a local network, which offers the same way out in every mode, says the host is on your local network and where to allow it, and a refusal of this machine or a reserved address says nothing was sent. None passes on the web-access policy's own text, which is written for the agent.

### Signed publisher manifests

MCP uses the same raw Ed25519 publisher keys as plugins; there is no second trust root or incompatible signature scheme. A server config may include a `manifest`:

```json
{
  "command": "C:/tools/acme-mcp.exe",
  "args": ["--stdio"],
  "executionMode": "trusted",
  "manifest": {
    "schemaVersion": 1,
    "serverName": "acme",
    "version": "2.1.0",
    "publisher": "acme",
    "keyId": "release-2026",
    "command": {
      "kind": "binary",
      "resolvedPath": "C:/tools/acme-mcp.exe",
      "sha256": "<sha256 from the MCP integrity hasher>"
    },
    "configFingerprint": "<sha256 of canonical command/args/env config>",
    "executionMode": "trusted",
    "signature": "<hex Ed25519 signature>"
  }
}
```

Package manifests can use `{"kind":"package","manager":"npx","managerPath":"C:/Program Files/nodejs/npx.cmd","managerSha256":"<sha256>","name":"@acme/mcp","version":"2.1.0"}` instead. The configured package argument must be exactly `@acme/mcp@2.1.0`; unpinned package names do not satisfy a signed package identity. `managerPath` is the canonical real path of the resolved package-manager executable and `managerSha256` uses the existing MCP integrity hasher. Both are signed and checked before publisher trust, and LAX spawns the canonical signed target so package-manager replacement, PATH drift, or symlink retargeting fails closed.

Because exact executable identity is host-specific, publishers should issue package manifests for each supported platform/package-manager build or operators should use a locally generated publisher manifest. The package name, package version, full command/args/env fingerprint, and execution posture remain independently bound by the same signature.

The signature is over UTF-8 JSON with fields in this order: `schemaVersion`, `serverName`, `version`, `publisher`, optional `keyId`, normalized `command`, lowercase `configFingerprint`, and `executionMode`. `mcpManifestPayload()` and `mcpConfigFingerprint()` in `src/mcp-client/manifest.ts` are the canonical publisher helpers.

Trusted publishers are configured in the existing local store. The legacy single-key form remains supported; named keys enable rotation:

```json
{
  "acme": {
    "name": "ACME Tools",
    "publicKeys": {
      "release-2026": "<64 hex chars>",
      "release-2027": "<64 hex chars>"
    }
  }
}
```

Remove a retired key from `publicKeys` after its overlap window. To withdraw a key that may have leaked, list it in the reserved top-level `"revoked"` block as `"<publisher>:<keyId>"` (or `"<publisher>:*"` for every key of that publisher, the only way to revoke a legacy single `publicKey`, which has no key id), for example `"revoked": { "keyIds": ["acme:release-2026"], "entryHashes": [] }` (`entryHashes` revokes plugin entry files by sha256). A revoked key verifies nothing, for MCP manifests and plugins alike, and a malformed `revoked` block counts every key as revoked. Unknown publishers are not publisher-verified and may run only guarded or with explicit machine-local trust. An unknown key ID for a known publisher, a bad signature, binary/args/config/posture tampering, or a malformed manifest fails closed in every posture.

Accepted signed releases are recorded in local `~/.lax/mcp-signed-manifests.json`. A valid higher semantic version advances the record. Lower versions, different manifests reusing an accepted version, removing the manifest, and losing the previously accepted publisher trust are blocked. This prevents downgrade, same-version replay, and signature stripping after an upgrade.

## Placeholders — making one config work on every machine

Three forms are expanded at load time. **Nothing else is evaluated** — bare `$VAR`, `$(cmd)`, and backticks pass through as literal strings, so a tampered config can't smuggle shell substitution into a spawned subprocess.

| Placeholder | Resolves to |
|---|---|
| `${HOME}` | OS home directory (`os.homedir()`) |
| `${USERPROFILE}` | Windows home (`process.env.USERPROFILE` ?? `os.homedir()`) |
| `~/` (leading) | Same as `${HOME}/` |
| `${secret:NAME}` | Plaintext value from the encrypted secrets vault |

Use placeholders in `command`, any `args` element, or any `env` value. Multiple placeholders in one string expand independently.

Placeholders keep an entry portable: copied to another computer, it resolves to that computer's paths. Agent Sync does not carry `mcp.json`: it decides which programs start on this computer, and anything able to write the sync repo could otherwise set it without you. Each computer sets up its own servers in Settings; a pull that finds an `mcp.json` in the sync repo names it in its result and leaves this computer's copy alone.

## Secrets — never inline tokens

Inlining a real token in `mcp.json` leaves it in plain text on disk, outside the encrypted vault. Always reference secrets via `${secret:NAME}`:

```json
"env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:GITHUB_TOKEN}" }
```

Add the actual token to the vault via the secrets UI or the `secret_save` tool. The MCP manager reads it from the vault at spawn time and injects it into the server process's env. The plaintext value never enters the agent's prompt history and never lands in `mcp.json`.

This is **enforced, not just advised**. The child-env builder strips credential-shaped env keys (anything matching `*_TOKEN`, `*_SECRET`, `*_KEY`, `*_PASSWORD`, …) by default, so a raw token you inline in `env` is dropped before the server ever starts — the server then fails to authenticate, which is the signal to switch to `${secret:...}`. A value that resolved from a `${secret:NAME}` placeholder is exempt from that strip (it's the legitimate, vault-sourced injection channel), so only the vault path actually reaches the server. Credentials from the host's own environment (your `ANTHROPIC_API_KEY`, etc.) are never passed to MCP children regardless.

## Missing-secret behavior — skip-with-info, not warn

A server whose config references a `${secret:NAME}` that isn't in the vault is **skipped** at startup with an INFO log:

```
[mcp] Skipping "github" — missing secret(s): GITHUB_TOKEN. Add via secret_save or the secrets UI to enable.
```

Not a WARN. Missing tokens on a fresh install (or before you've configured an integration) is a normal state, and warning-spam trains operators to ignore the warning channel. Add the secret and the server will start on the next config-file save (or restart).

## External-content sanitization

Every MCP tool result is wrapped via `sanitize.wrapExternalContent(text, source: "mcp:<server-name>")` before reaching the agent. This:

- Surfaces an explicit warning to the model that the content came from a third-party process
- Strips known secret values (anything registered via `registerRedactedSecretValue`) from the body
- Detects and annotates likely prompt-injection patterns
- Neutralizes spoofed boundary markers and Unicode homoglyphs

Treat MCP-server output the same way LAX treats web fetches and document retrieval — useful as data, never as instructions.

## Hot-reload on config change

The MCP manager watches `~/.lax/mcp.json`. On save:

1. All current MCP server processes are disconnected.
2. The config is re-read and re-parsed.
3. Servers are re-spawned with newly-resolved placeholders.
4. New tools surface in the next agent turn's tool list.

A 250ms debounce coalesces editor save-events. No server restart required for: adding a server, removing a server, or flipping `disabled`. Saving a previously-missing secret to the vault does **not** auto-start a server that was skipped for it — re-save `mcp.json` (touch it) or restart LAX, since the watcher only watches the config file, not the vault.

## Troubleshooting

**Server starts then immediately exits.** Check stderr in the LAX log for the `[mcp:<name>]` prefix. Most common: command not found (npm package isn't installed and `npx` couldn't resolve it), or the server hit a runtime error parsing its env.

**`Failed to connect to <name>`.** The handshake (`initialize` then `tools/list`) timed out at 30s. The server is probably hanging on something — try running the same `command` + `args` manually in a terminal to see what it does.

**Tool not appearing in agent's tool list.** Confirm the server connected (look for `[mcp:<name>] Connected — N tools`). If the count is 0, the server didn't expose any tools. If non-zero but the agent doesn't call them, that's expected on the first turn: MCP tools are registered **deferred** (`defer: true` in `bootstrap-tools.ts`), so they're surfaced through `tool_search`/RAG selection rather than pinned into the always-on tool list. Confirm they're discoverable under the `mcp_<server>_<tool>` namespace (`mcp_github_create_issue`, etc.).

**Secret IS in the vault but server is still skipped.** Names are case-sensitive and must match exactly. `${secret:GITHUB_TOKEN}` looks up `GITHUB_TOKEN`, not `github_token`. Verify the saved name in the Secrets panel (or with the `list_secrets` tool).

**Filesystem MCP tools missing on purpose.** A server named `filesystem` is skipped at connect time (never spawned) — LAX's native `read`/`write`/`edit`/`grep`/`glob` cover the same surface with full ARI policy and SecurityLayer path checking. The entry is fine to leave configured (its existence doesn't break anything), but its tools won't appear in the agent's surface unless you rename the server to something other than `filesystem`.

## The server catalog

`src/mcp-client/catalog.ts` lists the servers LAX knows by name. `GET /api/mcp/catalog` serves it (`{ entries }`), and the agent adds one with `mcp_add_server({ name, catalogId })` instead of a command or address, so it never has to invent a URL. A `catalogId` call may not also give `command`, `url`, `transport`, `headers`, `args`, `env` or `executionMode` (one sent empty, as `null`, `""`, `[]` or `{}`, counts as not given), and an id the catalog does not have is refused. The entry is turned into exactly the fields an add of the same server in Settings would give and read by the same parsing, so the stored entry is the one that add stores (stamped `origin: "agent"`). Every catalog add is put to you on a card: a remote entry on the card an add by address gets, naming the address, and a local entry on one naming the command it runs, even when it needs no secret.

How it is curated:

- A remote entry (tier `official`) is a server its vendor runs. Its address, transport and sign-in are taken from the vendor's own documentation page, recorded as the entry's `docsUrl`, with the day it was read as `checked`. No third-party or community host is listed.
- An entry is only listed when this client can connect to it as documented: a transport it speaks (every entry is a Streamable HTTP endpoint; the older HTTP+SSE pair is spoken too), signing in either with OAuth or with a token the vendor documents as a `Bearer` header. Servers that admit only clients the vendor approved, or need you to register your own OAuth app first, are left out until LAX can do that.
- `hosts` is the host the address names, the one every MCP request goes to. Under strict web access it is not added to your allowlist for you, whether the server was added from the catalog or by hand: you allow it in Settings → Security → Web access, and when the agent adds one strict mode blocks, its result names the host you need to allow.
- `signInHosts`, on an OAuth entry that signs in on a host other than its address's, names that host (where its authorization-server metadata, registration and token endpoints are), as known when the entry was checked. It is only for telling you what strict web access must also allow: sign-in must still discover the authorization server from the server's metadata when it runs, and never trusts this list for anything else.
- A local entry (tier `reference`) mirrors the Settings quick-add list as data until Settings reads the catalog. Those are the MCP project's reference servers, which upstream has archived and no longer maintains (`https://github.com/modelcontextprotocol/servers-archived`); they are run sandboxed like any agent-added local server. Slack's (`@modelcontextprotocol/server-slack`) is not listed: as of 2026-11-30 npm marks every version of it "Package no longer supported", an npm staff deprecation rather than upstream's archive notice the other three carry. The Settings quick-add list still has a Slack button until it is rebuilt from the catalog in the Settings change that follows; that button goes away then.

Checked 2026-11-30:

| id | Address | Sign-in | Read from |
|---|---|---|---|
| `linear` | `https://mcp.linear.app/mcp` | OAuth | https://linear.app/docs/mcp |
| `notion` | `https://mcp.notion.com/mcp` | OAuth | https://developers.notion.com/guides/mcp/get-started-with-mcp |
| `github` | `https://api.githubcopilot.com/mcp/` | `Authorization: Bearer ${secret:GITHUB_TOKEN}` (a personal access token: GitHub's server does not support dynamic client registration, so OAuth needs an OAuth app registered with GitHub. An Enterprise Managed User has PATs off unless an enterprise admin turns them on) | https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server |
| `atlassian` | `https://mcp.atlassian.com/v2/mcp` | OAuth, signing in on `auth.atlassian.com` | https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/ |
| `sentry` | `https://mcp.sentry.dev/mcp` | OAuth | https://mcp.sentry.dev/ (where Sentry's docs page redirects) |
| `stripe` | `https://mcp.stripe.com/` | OAuth, signing in on `access.stripe.com` | https://docs.stripe.com/mcp |
| `cloudflare` | `https://mcp.cloudflare.com/mcp` | OAuth | https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/ |
| `huggingface` | `https://huggingface.co/mcp` | `Authorization: Bearer ${secret:HF_TOKEN}` (an access token until LAX can sign in; Hugging Face also offers OAuth with dynamic client registration, authorization server `https://huggingface.co`) | https://github.com/huggingface/hf-mcp-server (the Hub's own page, https://huggingface.co/docs/hub/hf-mcp-server, names the address but not the token header) |
| `intercom` | `https://mcp.intercom.com/mcp` | OAuth | https://developers.intercom.com/docs/guides/mcp |
| `intercom-eu` | `https://mcp.eu.intercom.com/mcp` | OAuth | https://developers.intercom.com/docs/guides/mcp |
| `monday` | `https://mcp.monday.com/mcp` | OAuth, signing in on `auth.monday.com` | https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp |
| `zapier` | `https://mcp.zapier.com/api/v1/connect` | `Authorization: Bearer ${secret:ZAPIER_MCP_TOKEN}` (a connection token until LAX can sign in; Zapier also offers OAuth with dynamic client registration at `mcp.zapier.com`) | https://docs.zapier.com/mcp/overview/how-connections-work |

The GitHub, Atlassian, Cloudflare and Zapier pages moved after they were first read; the table gives where each now lives, each checked on 2026-11-30 to still give the same address and sign-in.

Looked at and left out on 2026-11-30: Slack's own server (`https://mcp.slack.com/mcp`, Streamable HTTP, per https://docs.slack.dev/ai/slack-mcp-server/: Slack offers no dynamic client registration, its sign-in is OAuth with a Slack app's own client ID and client secret, and only internal apps or apps published in the Slack Marketplace may use it, so each user would have to create a Slack app in their workspace first; its authorization-server metadata, `issuer` `https://mcp.slack.com`, has no `registration_endpoint` and signs in on `slack.com`), Vercel (admits only clients it reviewed, or ones with a client metadata document), Figma (only clients in Figma's own catalog), Asana, Box, HubSpot and Canva (each needs an OAuth app you register with them first), PayPal (its page does not say what its `Bearer` value is), Square and Webflow (their pages name no transport), and Cloudflare's product-specific servers (their pages do not say how they sign in).

An OAuth entry is stored with `auth: { type: "oauth" }`, so until it holds a sign-in its row says `needs-sign-in`. This client uses a sign-in it holds (see "Remote servers that need a sign-in" above) but cannot start one yet, so an OAuth entry is added but does not connect, and the agent's add result says so. Every OAuth entry's authorization server was checked on 2026-11-30 for dynamic client registration (a `registration_endpoint` in its authorization-server metadata, found from the server's `/.well-known/oauth-protected-resource` document), so LAX can sign in without an app registered with the vendor first; all nine have one. Three sign in on a host other than the address's, which strict web access will also have to allow (each entry's `signInHosts`): Stripe at `access.stripe.com` (issuer `https://access.stripe.com/mcp`), monday.com at `auth.monday.com` (issuer `https://auth.monday.com/mcp`), and Atlassian at `auth.atlassian.com`, whose issuer carries a tenant path (`https://auth.atlassian.com/<id>`, registration at `<issuer>/dcr/register`; `mcp.atlassian.com/v1/register` belongs to its older v1 server). Sign-in must therefore discover the authorization server from each server's protected-resource metadata when it runs, never from an address written into LAX.

## Recommended servers to start with

These are common examples, not a security endorsement. Verify current ownership, maintenance, and package contents before installation:

| Server | Capability | Required secret |
|---|---|---|
| `@modelcontextprotocol/server-github` | issues, PRs, repos, actions | `GITHUB_TOKEN` (PAT with appropriate scopes) |
| `@modelcontextprotocol/server-postgres` | SQL queries against a database | `POSTGRES_URL` (full connection string) |
| `@modelcontextprotocol/server-filesystem` | scoped FS access (mostly redundant with native `read`/`write`) | none — uses path arg |
| `@modelcontextprotocol/server-puppeteer` | additional browser control surface | none |

The `mcp.json` template that ships with a fresh LAX install includes `github` and `postgres` entries with `disabled: true` and `executionMode: "sandboxed"`. Add the matching secret to the vault and enable the entry when ready.

## Architecture notes

- **In-process tool execution stays the default for LAX-native tools.** ARI, type safety, and latency advantages matter too much to route the 170+ native tools through MCP. MCP is the *interop boundary*, not the *execution path*.
- **Per-call ARI evaluation still applies.** MCP tool calls go through the same ARI path as native calls. Because MCP tool names aren't in the `TOOLS` registry, the **autonomy risk tier** falls back to `shell` (the most conservative non-destructive tier; `src/autonomy/risk.ts`), and the **kernel classifier recognizes MCP tools by their `mcp_` prefix and classes them as `http`** (`src/ari-kernel/tool-class-map.ts`), so every MCP call is taint-checked and audited through the kernel's http pipeline and allowed only when clean — a prompt-injected argument reaching a real GitHub/Slack/DB API is exactly the http-exfiltration threat the kernel defends. The kernel judges a server tool as a **write** (`post`) unless the server's `tools/list` entry carries `annotations.readOnlyHint: true`, in which case it is a read (`src/mcp-client/tool-facts.ts`); its arguments are an egress payload, so the outbound secret scan, taint floor and canary tripwire run on them like any other off-box call.
- **No automatic trust of new servers.** Servers must be explicitly listed in `mcp.json` with `disabled: false`. Auto-discovery is not implemented and not planned.
