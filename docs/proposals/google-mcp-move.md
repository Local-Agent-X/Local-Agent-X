# Moving Google to Google's MCP servers

Status: plan, written 2026-12-31. Nothing here is built. Deadline: 2027-02-01.

## Why

Google's Workspace AI Tools Addendum says that from 2027-02-01 a tool driven by
an AI agent must reach Gmail, Calendar and Drive through Google's own MCP
servers. LAX calls the older REST addresses today
(`src/integrations/builtins/google-workspace.ts`), for every account.

Google's pages do not agree on what happens to REST calls after that date. One
says agents must use the servers; another says agents calling REST are held to
the free allowance. So REST may keep working for a while. The plan does not
rely on it.

## Decided (owner, 2026-12-31)

- Each user signs in through their own free Google app. LAX ships none.
- No paid usage. Nothing may need a billing account on a Google project.

## What was checked, and how

Asked of the three servers directly, without a sign-in:

| | Gmail | Calendar | Drive |
|---|---|---|---|
| Address | `gmailmcp.googleapis.com/mcp/v1` | `calendarmcp.googleapis.com/mcp/v1` | `drivemcp.googleapis.com/mcp/v1` |
| Tools | 30 | 9 | 18 |
| Size of the tools as a model sees them | 79,000 characters | 29,000 | 34,000 |

- All three accept MCP version 2025-11-25, the one LAX speaks, and publish
  where to sign in, which LAX's MCP client already reads.
- Everything LAX's Google connection offers today has a tool: search, read,
  send, label, archive, mark read, list, add and change events, find, read and
  create files. New: reply, forward, drafts, trash, delete an event, answer an
  invite, share a file.

Read in Google's documentation, not tried:

- Sending needs only `gmail.send`, which LAX already asks for.
- The free allowance is 5,000 requests a day per project per product. A Gmail
  search counts as 10, a list of drafts as 10, everything else as 1. Failed
  calls count. Past it, Google holds requests until the day resets.
- For some calls (mail to someone outside, events with outside guests, trash)
  Google asks the user to approve, through the app. An app that cannot show
  the question has the call refused. This needs MCP version 2026-07-28.
- The app's client must have "Use this client for an AI-powered agent" on.
- A "Personal" Google project skips verification, the 100-user cap and the
  7-day sign-out, but serves only the one account that made it. An existing
  External project cannot be turned into one.

## What LAX is missing

1. **Google's approval question.** LAX's MCP client offers no way for a server
   to ask the user something (`src/mcp-client/rpc-session.ts`). Without it
   sending mail is refused in the cases above.
2. **One sign-in for three servers.** The MCP client signs in to each server
   separately. The Google sign-in already covers all three products and many
   accounts, so the servers should use its token (`app-tokens.ts`).
3. **Private-content protection.** `private-accounts.ts` recognizes a Google
   call by the REST address and token. It must know these tools too: what they
   read is private, and who a send, invite or share reaches. The servers' own
   labels cannot be trusted for this: `create_event` can invite people, yet is
   marked as reaching nobody outside.
4. **Size.** 142,000 characters of tools is too much to put in every chat,
   above all for a local model. They stay behind `tool_search`, and LAX's own
   short descriptions stand in for Google's.

## Known losses

- **Mail attachments cannot be downloaded.** Gmail's server lists their names
  only. Signing in with the mailbox option (IMAP) still covers this.
- **One Personal project per Google account.** Someone with two Gmails makes
  two, or uses one published External project for both (Google shows an
  "unverified app" warning once). LAX keeps one Google app today, so separate
  projects need a saved client per account.

## Requests: is 5,000 enough?

LAX's background work makes no Google API requests today: mail watching goes
over IMAP, and calendars are read from their ICS link. Only what the agent does
in a chat or a job you scheduled counts. "Check my email" is one search (10) plus one per message, so
about 20 for 10 messages: roughly 250 of those a day for one person. This is
arithmetic from Google's price list, not a measurement; step 5 measures it.

## Steps

Each lands on its own, with tests. REST stays until step 6.

1. **Try it with one real account.** A Personal project for a second Gmail, not
   the working nutrishop one. Settles: whether a regular Gmail account may make
   one, which client type works with LAX's `127.0.0.1` sign-in, whether one
   sign-in works on all three servers, what the approval question looks like,
   and whether several accounts can share a project. If one of these fails, the
   plan changes here, before anything is built on it.
2. **The approval question in the MCP client.** For any server, not only
   Google. The user always answers it; the agent never can. In a run nobody is
   watching, the call is refused and says why. Where LAX has just asked about
   the same send, both questions show on one card.
3. **Google's tools through the Google sign-in.** One owner,
   `src/integrations/`, handing its token to `src/mcp-client/`. Each account
   side by side, as now. Options the user did not tick stay unavailable.
4. **Protection.** Reads recorded as private, recipients of sends, invites and
   shares judged as they are today. A test lists every tool Google offers, so a
   new one fails until it is classed.
5. **Setup and limits.** New setup steps in Settings, which the agent can walk
   the user through. A message that says the daily allowance ran out and when
   it returns, instead of a bare error. Count real requests over a normal day.
6. **Switch over.** Nutrishop first, with the owner present. Then remove the
   REST calls. Disconnect also deletes what LAX kept from that account, after
   reading the addendum's exact words on what must go.

Step 1 decides the dates. Steps 2 to 4 are needed before 2027-02-01.

## Open: mail over IMAP

The rule names Google's APIs. It does not mention IMAP or SMTP, which the email
tools, mail watching and one of the owner's Gmails use. Recommendation: leave
it as it is and watch for Google saying otherwise. Moving mail watching to the
API would spend the allowance every 15 minutes for no gain.
