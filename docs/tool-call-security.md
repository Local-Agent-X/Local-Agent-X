# What a tool call is checked against

Every tool call the model makes goes through one pipeline,
[`src/tool-execution/`](../src/tool-execution/). This page says what each check in
it decides, which file owns it, and what the whole does not do.

The checks run inside the app's own process. They hold a model that was tricked or
has gone wrong; they do not hold an attacker who already controls the process. The
operating system's part is the shell sandbox ([THREAT-MODEL.md](../THREAT-MODEL.md)).

## The checks

| Question | Owner |
|---|---|
| Is this a tool, and has somebody said what it can reach? | The policy table, [`src/tool-policy/`](../src/tool-policy/). A tool with no row is refused. |
| Which files, hosts and commands may it touch? | [`src/security/layer/`](../src/security/layer/) |
| Who may make it? | RBAC and the tool policy |
| Do these bytes carry a secret, a planted canary, or something sensitive the session read? | [`src/data-lineage/`](../src/data-lineage/), [`src/net/egress-judge.ts`](../src/net/egress-judge.ts), [`src/threat/`](../src/threat/) |
| Given what this run has read and been refused, may it still make this call? | The run rules, [`src/tool-execution/run-rules.ts`](../src/tool-execution/run-rules.ts) |
| Does the owner have to say yes? | [`src/tool-execution/standing-asks.ts`](../src/tool-execution/standing-asks.ts) |
| Is it on record? | [`src/tool-execution/call-audit.ts`](../src/tool-execution/call-audit.ts): every call, allowed or refused, once, on the signed trail |

### The run rules

They apply to a tool that reaches outside the app (its policy row's class is
anything but `internal`).

- **Unclassified is refused.** So is a tool judged as an action its class does not have.
- **An outbound write is refused** while the session holds content from outside, or
  something sensitive, that this payload was not proven free of. The payload checks run
  first, so a message that plainly does not carry the content goes through.
- **Five refusals hold the run to reading.** The rest of that run may read, and may
  fetch at most three addresses that carry a query string, or none once it has read a
  credential file. The next message starts a new run.

The state is per run, in memory, and ends with the run.

### What comes in

Text from outside (web pages, HTTP answers, the browser, MCP servers, SQL results) is
wrapped and marked as untrusted by `wrapExternalContent` in
[`src/sanitize.ts`](../src/sanitize.ts): control characters and fake system tags are
stripped, look-alike letters are normalized, known secrets are masked, and text that
looks like planted instructions is flagged. Email is masked and marks the session as
holding outside content, but is not wrapped. The list is `EXTERNAL_INGESTING_TOOLS` in
[`src/data-lineage/external.ts`](../src/data-lineage/external.ts). Your own files and
command output are treated as your data: masked and tracked, not wrapped.

Writes to memory are checked too: secrets are masked and planted instructions refused
(`src/memory/write-safely.ts`).

## What this does not do

- **It is not what stops a model from being tricked.** In AgentDojo the model resisted
  the injected actions itself, and these checks refused nothing
  ([benchmarks/security.md](benchmarks/security.md)). Their job is what a tricked model
  can then do.
- **Half a secret can get out.** A piece too short to recognise is not refused when
  the session has no record of reading the secret.
- **Only some account numbers are recognised.** IBANs, card numbers and US Social
  Security numbers are asked about before they leave, and not sent by a run with nobody
  to ask. A plain US bank account number has no form to tell it from any other number.
- **Email addresses and phone numbers are not checked**, because that would refuse
  every recipient.
- **Flagging planted instructions is pattern matching.** A paraphrase gets past it.

## Configuration

- `~/.lax/egress-allowlist.json`: sites that may receive what would otherwise be held.
- `~/.lax/tool-policy.json`: your own rules, merged over the shipped ones.
- Settings → Security → Account numbers (`dataEgressGuard` in `~/.lax/security.json`):
  the account-number check, on by default. `LAX_DATA_EGRESS_GUARD=1` or `=0` holds it on
  or off.
- `LAX_AUDIT_RETENTION_DAYS`: how many days of the signed trail (`~/.lax/audit/`) are
  kept, 365 by default; `0` keeps them all.

## See also

- [benchmarks/security.md](benchmarks/security.md): what was measured, and how to run it.
- [adr/0008](adr/0008-run-rules-replace-the-ari-engine.md): why there is no separate
  policy engine any more.
- [SECURITY.md](../SECURITY.md): reporting, and a checklist for deployment.
