# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Local Agent X, please report it responsibly.

**DO NOT** open a public GitHub issue for security vulnerabilities.

### How to Report

Use [GitHub Security Advisories](https://github.com/Local-Agent-X/Local-Agent-X/security/advisories/new) to privately report vulnerabilities.

### What to Include

- Description of the vulnerability
- Steps to reproduce (proof of concept if possible)
- Impact assessment (what can an attacker do?)
- Affected versions/components
- Suggested fix (if you have one)

### Response Timeline

- **Acknowledgment**: Within 48 hours
- **Triage**: Within 7 days
- **Fix**: Critical issues within 14 days; others within 30 days
- **Disclosure**: Coordinated disclosure after fix is released

## Threat Model

Local Agent X is a single-user personal agent designed for a local workstation. For the full trust model, threat actors, attack surfaces, defense-layer architecture, and incident response, see [THREAT-MODEL.md](THREAT-MODEL.md).

## Secure Deployment Checklist

- [ ] Run on a dedicated user account with minimal privileges
- [ ] Enable full-disk encryption on the host
- [ ] Keep `~/.lax/` directory permissions at `0700`
- [ ] Verify the effective shell sandbox in Settings → Security. The selected default is `guarded`: macOS/Linux use a kernel cage that denies credential paths and lets the shell off the machine only through the loopback egress proxy, which applies the app's egress policy. On Windows the installer provisions a sandbox account behind a firewall fence (one administrator prompt; Settings can install it later); it holds direct connections, BITS, URL hand-offs and SMB, but not name lookups through the Windows DNS service, so a caged shell could leak workspace text inside the names it looks up (see THREAT-MODEL.md, "Windows shell confinement"). If the cage is not installed or not proven, LAX reports an effective `host` fallback and requires explicit acknowledgement before unattended shell paths run. Settings offers guarded, unconfined host, and network-isolated Docker. Use `LAX_SANDBOX=seatbelt` or `bwrap` for the stricter network-denying native profiles. Optionally confine the whole server with `LAX_SERVER_SANDBOX=1`. On Linux, know that the cage is verified only in CI: no maintainer runs it on a live Linux machine, so if yours behaves differently from what Settings reports, report it.
- [ ] On Linux, know what protects the desktop app. The AppImage carries no publisher signature at all (Windows builds carry Authenticode and macOS builds a notarized Developer ID). The installer, and the in-app updater when the app runs as the installed AppImage, accept it only when its SHA-512 matches `latest-linux.yml`, and that file comes from the same GitHub release feed over HTTPS as the AppImage. So a Linux update is as trustworthy as that release and HTTPS, no more: whoever can publish to the project's `desktop-stable` release can ship code to every Linux install, where on Windows and macOS they would also need the project's signing keys. Re-running the installer never replaces the installed AppImage with an older version than the one installed (the app records its own version after it updates itself), so a stale or rolled-back feed cannot take the app backwards that way. Linux desktop downloads stay off until a launch test proves the AppImage starts with its sandbox on stock Ubuntu 24.04 ([docs/linux.md](docs/linux.md#linux-desktop-downloads-are-off-until-proven)). The app never runs with Chromium's sandbox off: started with `--no-sandbox` it refuses, and where the kernel blocks the sandbox the menu entry's launcher says how to allow it instead of starting the app. On Ubuntu 23.10+ the remedy the installer offers is an AppArmor profile allowing user namespaces for the AppImage's path, a file you own; see [docs/linux.md](docs/linux.md) for what that allows.
- [ ] Review Web access in Settings → Security. A fresh install allows any public site (`permissive`); what leaves is guarded by the outbound secret scan, the data-flow check on what the agent read, and the SSRF rules, not by a site list. Sending text from an email or a personal document the agent read to a recipient or site you have not named asks you first. Strict is the opt-in "ask before each new site" mode: switch to it there to let the agent's web tools (web_fetch, http_request, browser, search, image and video generation, the caged shell's proxy) reach only the sites you have allowed; a blocked call then shows an "Allow <site> & retry" notice in the chat. Switching with no list yet starts the list with the search providers (DuckDuckGo, Brave Search, Wikimedia Commons), so search keeps working; the list is also the trusted-destinations list the outbound secret scan reads, which is why the search providers are added only when you choose strict. The files behind it are `~/.lax/security.json` (`egressMode`) and `~/.lax/egress-allowlist.json` (a JSON array; `*.example.com` wildcards supported); an install upgraded from an earlier version keeps its existing files and the mode they set.
- [ ] Know that the operator credential (`authToken` in `~/.lax/config.json`, the token the app's own UI uses) does not expire on its own. Rotate it from Settings → Security → Operator credential if it may have leaked; the app restarts its server and reloads with the new one. Tokens you issue through the API keep their own expiry.
- [ ] Review `~/.lax/tool-policy.json` for your use case
- [ ] Monitor `~/.lax/audit/` logs for anomalies
- [ ] Export logs to SIEM via `GET /api/logs/export` (NDJSON format)
- [ ] Do NOT expose port 7007 to the network
- [ ] Do NOT share the bearer token across users

## Data Retention

- Chat sessions: stored in `~/.lax/sessions/` as JSONL (can be deleted per-session)
- Audit logs: stored in `~/.lax/audit/` as JSONL (append-only, hash-chained). Days older than a year are deleted, and the deletion is recorded in the log; `LAX_AUDIT_RETENTION_DAYS` changes how many are kept, and `0` keeps them all
- Memory: stored in `~/.lax/memory/` as Markdown (synced if Agent Sync enabled)
- Uploads: stored in `~/.lax/uploads/` (can be cleaned manually)
- Secrets: encrypted at rest in `~/.lax/secrets.enc` (AES-256-GCM)
- LAX-owned OpenAI, Anthropic setup-token, and xAI OAuth credentials: AES-256-GCM envelopes in historically named `*.json` files; CLI-native credential stores are outside this guarantee. See [docs/provider-auth.md](docs/provider-auth.md).
- Provider prompts and attached context are sent to the selected LLM endpoint; local/Ollama inference stays on-device. Separately configured Agent Sync, browser/web, email, connector, MCP, and other external tools can transmit the data supplied to them. Review each destination, tool policy, and sync scope.
- PI (Personal Information) in chat is not automatically redacted from storage — use high-security session mode for sensitive conversations

## Security Advisory Process

We use GitHub Security Advisories for responsible disclosure. Published advisories include:
- CVE ID (when applicable)
- Affected versions
- Impact assessment
- Remediation steps
- Timeline

## Supported Versions

| Version | Supported |
|---------|-----------|
| 0.5.x   | Yes (current) |
| < 0.5   | Security fixes only |
