# Provider authentication storage

Local Agent X has two credential-storage boundaries: files owned by LAX and
stores owned by external CLI tools. A `.json` filename does not by itself say
whether the contents are plaintext.

## LAX-owned encrypted stores

LAX writes these provider credentials as AES-256-GCM `lax-auth-v2` envelopes:

| Path | Contents |
| --- | --- |
| `~/.lax/auth.json` | OpenAI OAuth tokens used by LAX |
| `~/.lax/anthropic-auth.json` | Anthropic setup-token (`method:"token"`) or LAX-owned OAuth tokens (`method:"oauth"`) — written by the paste-code flow for the direct-thinking path and refreshed by LAX; includes legacy OAuth tokens |
| `~/.lax/xai-auth.json` | xAI OAuth tokens used by LAX |

The filenames are retained for compatibility, but the files contain envelope
metadata (`format`, `iv`, `ciphertext`, and authentication `tag`), not readable
token fields. Each current envelope is authenticated against its provider
namespace and absolute path. Provider API keys are stored separately in the
encrypted `~/.lax/secrets.enc` vault and are not written to `settings.json`.

The same 32-byte master key protects the secrets vault and provider envelopes.
On Windows it is protected with DPAPI for the current user; on macOS it is in
the user's Keychain; on Linux LAX uses libsecret when available. The OS
keychain protects the master key, not each provider token as an individual
keychain item.

When no supported OS keychain is available, LAX still encrypts the files but
uses a weaker file fallback: scrypt derives the master key from the machine
hostname, local username, and `~/.lax/secrets.salt`. `LAX_DISABLE_OS_KEYCHAIN=1`
selects that fallback explicitly. It should not be enabled for an existing
keychain-backed install because changing the master-key source can make the
existing encrypted files unreadable.

## External CLI-native stores

These stores use formats controlled by their CLI, outside LAX's encrypted
envelope implementation:

| Path | Owner and behavior |
| --- | --- |
| `~/.claude/.credentials.json` | Claude CLI login. The Settings paste-code flow writes the CLI format. |
| `~/.codex/auth.json` | Codex CLI login or an optional LAX bridge. LAX does not encrypt this CLI format. |
| `~/.grok/auth.json` | Grok Build CLI login. LAX does not encrypt this CLI format. |

The default Codex app-build bridge first checks for `~/.codex/auth.json`. If the
CLI-native file already exists, LAX uses it unchanged and does not load or
mirror LAX OAuth tokens into that path. If no file exists and a build needs one,
LAX creates a temporary plaintext CLI mirror and removes it after the subprocess
finishes. While that temporary file is up, LAX writes its own renewals into it,
and when the last build using it ends, a renewal the Codex CLI made is taken
back into LAX's store before the file is removed: both sides hold one sign-in,
and a refresh token one side spent would otherwise sign the other out.
`LAX_MIRROR_CODEX_AUTH=1` is the explicit opt-in that lets LAX own and
persistently replace the plaintext CLI mirror; `LAX_MIRROR_CODEX_AUTH=0`
disables both the persistent and just-in-time bridge. A separate `codex login`
remains owned by the CLI. File permissions and full-disk encryption are the
at-rest protections for CLI-native files unless the CLI itself provides
stronger storage.

## Renewal and sign-in notices

A background timer (`src/auth/refresh.ts`, every two minutes) renews each
subscription sign-in LAX owns (ChatGPT/Codex, Anthropic, xAI) before its access
token runs out; each provider's renewals share one request per process. When a
provider refuses the refresh token itself, LAX re-reads the
store first: a newer refresh token there means the failed one was simply old.
Otherwise the sign-in is lost, and the user gets an inbox notice, which rings a
phone that takes notices (`src/auth/sign-in-notice.ts`). Anthropic and xAI
normally issue access tokens for hours; a renewal under an hour long gets an
"about to end" notice so the user can sign in again before it stops. Each
notice closes itself when the sign-in renews normally or the user signs in
again.

## Signing in from the phone

The paired phone's Settings lists which providers this computer is connected to
and runs a subscription sign-in (Claude, ChatGPT, Grok) for one that is not
connected or whose sign-in was lost, and signs out of one (`src/routes/ai-connections.ts`). It uses
the same flows as Settings → AI & Models; what both do once signed in is in
`src/routes/bridges/auth/sign-in-flows.ts`. The PKCE verifier, the `state` and
the tokens never leave this computer: the phone opens the provider's page and
sends back the code, or the address, its browser ended on. A sign-in belongs to
a random id for ten minutes and five tries (`src/auth/pending-sign-ins.ts`), one
per provider, and that id reaches only the flow it began, never one begun on the
computer since. A provider that is connected is refused, and asked about again
right before the tokens are written. From any place, a sign-in that was
replaced, cancelled or timed out stores nothing (`src/auth/sign-in-flow.ts`),
and the tab or paste of a replaced one is told that another took its place.
One from the phone never replaces one whose code is being exchanged.
Leaving one on the phone frees the port it listened on. What was pasted is
never logged or answered. The computer's inbox says when a phone connected
or disconnected something. API keys stay on the computer, the agent is refused
these routes, and strict local-only mode blocks them.

## Signing out

Every Disconnect, on the computer and on the phone, runs `signOut` in
`src/auth/sign-out.ts`. It removes the sign-in stored here, ends one that waits,
closes its notices, and what the provider still answers a sign-in or a renewal
from before is not stored. The copy of it in the Codex CLI's file (a build's, or
`LAX_MIRROR_CODEX_AUTH=1`) is removed when it holds this very sign-in, and the
Claude processes kept ready end, so nothing new starts on it. Work already
running on it may finish: a build cut off half-way would be left broken. Claude also runs on Claude Code's
own sign-in, so `claude auth logout` is run when there is one. Chats, agents and
jobs keep the provider they were set to. What can still answer afterwards:

- Claude through `ANTHROPIC_OAUTH_TOKEN`, or through Claude Code's sign-in when
  Claude Code is not installed to end it. The phone is then offered no
  Disconnect; one that fails part-way says what still connects it.
- Claude Code's sign-in when it ran out and could not be signed out: Claude Code
  may renew it. That is refused too, never called disconnected.
- App builds and self-edits through a sign-in the Codex or Grok CLI still holds.
  It may be one the user made there, so it stays; for Codex it may also be a copy
  a build left that Codex has renewed since. The answer says it is there, and for
  Codex that `codex logout` removes it.
- Grok through a saved `XAI_API_KEY`. The list then shows it connected by key.
- A probe or an eval server on another app's sign-in never signs that one out.

## Failure and recovery

Work nobody watches runs on the provider chosen for it or fails naming it
(`src/agent-request/unattended-provider.ts`). Side work (titles, summaries,
memory, classifiers, protocol upkeep) runs on the provider of the chat it is
for, else the chosen one, and on no other
(`src/providers/resolve-provider-context.ts`). A scheduled job that could not
start is held, not failed (`src/cron/held-jobs.ts`), on this computer only
(`held-jobs.json`, never synced). Every minute the resolver its run uses is asked
whether it could start now (`src/server/background-jobs/job-can-start.ts`); then
it runs once. It does not when its next run is within the hour, when it was
paused or given another time, or when the app stopped during that run or a Run now.
While another program has `held-jobs.json` open it is not written over: the change
is kept, and saved at the next look. A
one-time job over a day late is offered in the inbox with Run now instead.
The inbox says once that work waits (`src/providers/waiting-work.ts`), until the
provider is connected or nothing is to run on it any more
(`src/server/background-jobs/waiting-work-job.ts`).

What a failed renewal means is read in one place (`src/auth/renewal-outcome.ts`):
refused by the provider, which only an OAuth code for a dead grant says
(`invalid_grant`, `invalid_token`, `unauthorized_client`, ChatGPT's
`refresh_token_*`): sign in again, and that token is not sent again; not reached
(the network, or the sign-in server failing): no new sign-in needed; or unknown
(any other answer, a firewall's page or a redirect among them), which is said as
such, keeps the sign-in, and is tried again after a minute, then two, up to half
an hour. What the user starts by hand (a message, Run now) does not wait for that,
once each time; a refused token is not sent again even then. Once the access token
has run out too, the phone, Settings and chat all say to sign in again, and a new
sign-in is taken; if a later renewal works first, it is connected again by itself.
Until it runs out, a turn runs on it.

Provider-auth writes fail closed. If LAX cannot obtain a valid master key or
encrypt a credential, the normal login/setup-token routes refuse the write;
they do not silently write plaintext. Reads that cannot authenticate, decrypt,
or validate an envelope are reported as not signed in, with an error in the
server log. Restore access to the original OS keychain/master key and restart.
If the credential itself is unrecoverable, intentionally remove the affected
credential envelope and sign in again.

LAX does not automatically replace a missing or unreadable master key while
encrypted dependents remain, because doing so would permanently orphan them.
Restoring only the encrypted files on a new OS account or machine is therefore
not a complete credential backup; the matching keychain/master-key material is
also required. Moving a current path-bound provider envelope can likewise make
it unreadable.

On a successful read, legacy plaintext provider files and older `lax-auth-v1`
or basename-bound envelopes are validated and rewritten in place as current
path-bound `lax-auth-v2` envelopes. If that migration rewrite cannot be
encrypted, the provider is treated as signed out instead of continuing with a
plaintext store. Re-login creates a fresh current envelope; it is not normally
required when automatic migration succeeds.

The storage module contains an explicit `allowUnencryptedWrite` degraded-mode
option that emits a warning, but no production route, setting, or environment
variable passes it. Degraded plaintext provider storage is therefore not
reachable in the shipped runtime.
