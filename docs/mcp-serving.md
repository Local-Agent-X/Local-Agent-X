# Letting another Agent X, or an app on this computer, use your agent

Local Agent X can act as an MCP server: another Agent X you paired with, or an
app on this computer you approved, can ask this machine's agent to do
something, and gets its reply back. This is how two of your Agent X machines
talk to each other. It is off until you turn it on.

This page says what turning it on opens, who can call, what they can do, and
how to take it back. Using another machine's agent from this one (the calling
side) is in [the MCP client guide](mcp-consuming-servers.md#another-agent-x-you-paired-with).

## What it opens

- **This computer.** When you turn serving on, Local Agent X listens on port
  7017 of this computer's own address (`127.0.0.1`), over plain HTTP. Only
  programs running on this computer can reach it.
- **Your home network, only when you turn that on too.** A second switch opens
  port 7018 to your home or office network, over TLS only, with a certificate
  this machine made for itself. It answers addresses on your home network
  (private, link-local and unique-local addresses) and nothing else: a public
  address, and the shared address space used by carrier NAT and Tailscale, are
  refused. Plain HTTP on that port never connects.
- **Nothing on the internet.** Two machines in different places cannot reach
  each other this way.
- **Not the app itself.** The serving port answers only the MCP endpoint and
  the two ways of asking to join. It never answers Local Agent X's own API, and
  a caller's key opens nothing on the app's UI server.

When the home network goes on, your operating system may ask about it:

- **Windows** may ask whether to allow Local Agent X on your networks. Allow it
  on private networks; leave public networks unticked.
- **macOS** may ask whether Local Agent X may find and connect to devices on
  your local network: allow it on both machines. If the macOS firewall is on,
  it may also ask whether Local Agent X may accept incoming connections: allow
  it on the machine being called.
- **Linux**: if a firewall runs (ufw, firewalld), let your home network reach
  the home network port.

Your own agent cannot call its own serving port: the web tools, the browser,
the shell and its MCP client all refuse it, so it cannot use serving to give
itself orders.

## Who can call

Only callers you let in, each with a key of its own:

- **Another Agent X you paired with**, on the same network. You pair the two
  machines once by comparing a six-digit code on both screens (below).
- **An app on this computer you approved**, for example an agent hub you run
  next to Local Agent X. It connects over this computer's own address only;
  the same key from another machine is refused.

> **What Local Agent X sends an app leaves its protections.** Local Agent X
> cannot see or control what that app does with a reply. A reply can hold your
> private content (mail, documents, a page your browser read), and the app is
> free to show it, store it or pass it on. Local Agent X's private mark does
> not travel with it. The app's key also travels over this computer's plain
> loopback connection, so a program that takes the serving port while Local
> Agent X is not running would receive it. Approve only an app you started
> yourself and trust.

An app may ask for less: only **to watch** what your agents are doing (below).
It has a card of its own, which says so.

Every caller is listed in Settings with its name, whether it can ask or only
watches, and can be removed at any
time. A key is kept on this machine only as a hash; it is shown to the caller
once, when it is issued, and never again.

## What a caller can do

A caller has three tools: **ask**, **task_status** and **task_stop**. An app you
approved only to watch has none of them, and one of its own
([below](#an-app-that-only-watches)).

**ask** runs one ordinary chat turn on this machine, in a thread of the
caller's own, with this machine's model, tools and approval settings. The turn
runs with your chat's powers under your current autonomy profile: it is not a
reduced or "safe" mode. If your settings let the agent do something without
asking, a caller can have it done without asking.

What a caller can never do, whatever it asks:

- **Change Agent X itself**: its settings, skins, its own code, updates,
  restarts, installing or connecting anything, adding MCP servers, making or
  changing agents. These are refused before any card.
- **Schedule work for later**, or **start or resume an app build**. Only you
  do these on this machine.
- **Ask another Agent X.** A turn a caller started, and everything it hands
  work to, never calls another machine's tools. A request from one machine is
  never passed on to a third, and two machines that added each other never ask
  each other in a loop.
- **Reach your own chats.** It cannot see, stop or redirect a turn you
  started, and it cannot answer a card.
- **Speak as you.** Its words are treated as outside content, never as yours:
  they are not a yes to a step, not a destination you named, not a file you
  named for deleting, and not something to remember about you. Slash commands
  are refused.

These hold for everything the caller's turn hands work to as well: a worker,
a sub-agent, one of your personal agents it asks. Work a caller hands off is
the caller's.

**What goes back** is the reply's text only, with any secret masked, cut to
32,000 characters. A turn that fails sends a few fixed words for how it failed,
never the error itself. A turn still running after about 100 seconds, or
waiting for you to approve a step, answers with a task id; **task_status**
checks it and **task_stop** stops it. A caller sees and stops only its own
tasks.

**Private content.** Your other Agent X counts as you for private content,
both ways. A reply whose thread read your mail, documents or a browser page is
marked private, and the machine that asked keeps the mark, so its agent asks
you before that text goes anywhere else. A request your other machine marks
private is treated the same way here. An app is sent the mark too, but nothing
makes it honour it (see the warning above).

## An app that only watches

An app on this computer can ask only to see what your agents are doing, for
example to draw them on a screen. It has one tool, **watch**, which starts
nothing and changes nothing. It cannot ask your agent to do anything, and
another machine cannot be given this access.

What it sees, each time it looks (at most 120 times a minute):

- **Each agent at work now** (one that is paused is not shown until it goes on;
  one waiting for you to approve a step is): its kind of work (coding,
  research, browser, computer, connector or general), a short name for what it
  is working on, and when it started.
- **What happened since it last looked**: a run started, finished (one that was
  stopped counts as finished) or failed, a step was blocked, or you declined
  one. Never which step, or why.

The short name is one line of at most 80 characters with any secret masked. A
chat you rename shows its new name within about 10 seconds:

- a chat is named by its title, or "Chat" while its title is still the first
  words you typed, and always for a private chat;
- an agent, or a build's worker, is named by the name and role it was started
  with;
- background work has fixed words for what it is, such as "Checking mail";
- anything another caller or a contact on a bridge asked for is "A caller's
  request".

It never sees what you or anyone wrote, a reply, a file, a tool's name or a
session's id. A title or an agent's name can still say something private, and
what the app does with it is out of Local Agent X's hands, as with any app
(above).

What happened is kept in memory only, the last 300 things. Nothing is kept
while no such app is looking.

## Where cards go, and how they name the caller

Approvals stay on this machine. A step that needs your yes raises a card here,
live on the screen when Local Agent X is open, otherwise in the inbox and on
its copy to your phone. Every card for a caller's work opens with who asked:

- "Agent X on Office PC asked for this, not you." for a machine;
- "Staff Hub on this computer asked for this, not you." for an app.

A step parked in the inbox is titled the same way ("Chat from Agent X on
Office PC wants to run …"). The name is the one you confirmed when you let the
caller in, never text the caller wrote. Nothing a caller sends can answer a
card; it hears only that this machine's owner is being asked.

Each caller's threads appear in your chat list, so you can read every step the
agent took for it. In such a thread the caller's message is shown under the
caller's name, never as yours. They are kept out of your memory and summaries,
because their requests were not written by you, and they count as holding
outside content from their first message. Threads sync like other chats.

The panel in Settings lists each caller with its turns today, its threads in
your chat list and the asks refused since Local Agent X started, and under
**Activity** every thread a caller used in the last 30 days, each one click
from opening, also once it has left the chat list.

## Limits

| Limit | Per caller |
|---|---|
| Turns a day | 200, counting the work its turns hand on |
| Asks a minute | 20 |
| Turns running at once | 2 (and 3 across all callers) |
| Task checks and stops a minute | 60 |
| Looks a minute, for an app that only watches | 120 |
| A message | 8,000 characters |
| A reply | 32,000 characters |
| Threads in your chat list | 50 |

Past 50 threads, a new one takes the place of the caller's longest-idle
threads, which leave the chat list as a deleted chat does (the transcript is
kept). A thread idle for less than 7 days, or less than 30 days when the agent
ran a tool or raised a card in it, is never taken; when none may go, the new
thread is refused.

The turns a day can be changed for each caller in the panel (**Turns a day**),
from 0 to 10,000.

## Turning it on

In Settings, Tools & Integrations, the **This machine as an MCP server** panel:

1. Turn **Serve this machine's agent** on. This computer's listener starts at
   once.
2. To pair with another machine, turn **Answer my home network** on as well.
   The panel says what your operating system may ask before you turn it on,
   and once it is on shows this machine's certificate pin.

Turning serving on, opening it to the home network, changing a port, Allow,
approving an app, pairing, giving a paired machine's new address and changing
a caller's turns a day are yours alone, in Settings. Your agent cannot do
them, even when you ask it in chat.

What your agent may do when you ask it in chat: show the status and the
activity, open the pairing window, remove a caller, decline an app's request,
forget or cancel a pairing on its own side, and turn serving or the home
network off. Each of these only narrows who can reach you. A turn someone else
started (a caller, a messaging contact) can do none of them.

## Pairing two machines

Say you want the laptop to ask the Office PC.

1. **On the Office PC**: turn serving and the home network on, then press
   **Pair another Agent X** in the panel. The pairing window stays open 2
   minutes and takes one attempt.
2. **On the laptop**: in Settings, Tools & Integrations, under the MCP servers
   list, open **Add another Agent X**, give the Office PC's address on your
   network and a name for it (letters, digits, `_` or `-`). The laptop offers
   its computer's name as the name the Office PC will see; you can change it
   there.
3. **Both screens now show six digits.** Compare them. If they differ, stop:
   something sits between the two machines. Do not allow it.
4. **On the laptop**, press **The codes match**. **On the Office PC**, click
   **Allow**, under the name you want the laptop to have there. The attempt
   has 3 minutes to finish.

The laptop now lists the Office PC as an MCP server, and under
**Paired Agent X machines**; its agent reaches it as any other MCP tool. The
key is kept in the laptop's vault, and the laptop talks to the Office PC only
over a connection showing the certificate it paired with. If the Office PC's address
changes, give the new one under **New address** on the laptop; nothing is
paired again. If the Office PC's certificate changes, the
laptop refuses it and says to pair the two machines again.

To let the Office PC ask the laptop too, pair the other way round.

## Approving an app on this computer

An app asks to connect, and you see one card, in Settings and pinned in the
inbox, with the warning above. Approve it under a name you confirm (the name
in the request is only what the app calls itself), or decline. A request lapses
after 10 minutes. At most 3 wait at once, and 10 are taken an hour.

For the app's developer: post `{"name": "Staff Hub"}` to
`http://127.0.0.1:7017/connect` (no `Origin` header) and get back a request id
and a claim secret. Post both to `/connect/claim` (`{"request": …, "claim": …}`)
until the answer is `approved`, with the key, or `denied`. The key is handed
out once. Then speak MCP (Streamable HTTP) at `/mcp` on the same port, with
`Authorization: Bearer <key>`.

To ask only to watch, post `{"name": "Agent City", "access": "watch"}`; any
other `access` is a 400, and none asks for the usual access. The key then lists
and answers one tool, `watch`, which takes `{"cursor": "…"}` and answers in
`structuredContent` (the text is the same JSON):

```
{ "cursor": "…",
  "running": [{ "id": "…", "kind": "coding", "name": "…", "startedAt": "<ISO time>" }],
  "events": [{ "at": "<ISO time>", "id": "…", "type": "started", "kind": "coding", "name": "…" }] }
```

`type` is `started`, `finished`, `failed` or `trouble`; a `trouble` event also
has `trouble`: `blocked` or `refused`. `running` is always the whole list. Call
again with the cursor you were given. With no cursor, or one Local Agent X no
longer knows (it restarted, nobody looked for 10 minutes, or more than 300
things happened since), `events` is empty: draw from `running` and go on with
the new cursor. `running` holds what is being worked now. A run that leaves it
with no `finished` or `failed` has not been said to finish: it was paused, or,
rarely, its end was not heard. Stop showing it as at work, but do not count it as
done. If it goes on, it is in `running` again under the same `id`, with no new
`started`. An `id` stands for one run while Local Agent X runs and means nothing
else. There is no stream; ask again.

## Taking it back

- **Revoke a caller** in the panel (or ask your agent to). Its next request is
  refused, its running turns stop at once, the work its turns handed on is
  cancelled, and background programs started from its threads end.
- **Turn serving off** to do the same for every caller at once.
- **Turn the home network off** to refuse every later request on its port at
  once. A machine's turn already running finishes; remove the machine, or turn
  serving off, to stop it too.
- **Forget** a machine you paired with, under Paired Agent X machines. This
  removes its entry and key on this side, but does not tell the other machine,
  which keeps listing this one until its owner removes it there. Nothing can
  use that key any more.

## What is not in this wave

- **Machines on different networks.** A machine reached over the internet or a
  tailnet is refused. Talking across places would need a relay like the one
  the phone app uses, which is not built for this yet.
- **Other people's apps over the internet.** Only apps on this computer can be
  approved.
- **Claude Desktop, Cursor and other MCP clients.** They do not make the
  approval request above, and they would keep the key in their own config
  file and ignore the private mark.
- **The phone.** The serving settings are not reachable from the phone, and
  the phone shows a caller's message in its thread as if you had sent it.
- **Full control for a caller.** No caller can answer cards or act as you.

## Known limits

- An app's key travels over plain loopback HTTP (see the warning above).
- Words a caller's turn leaves in a stored place (a file, a note for an agent,
  an issue comment) can reach a run you start later without making that run
  the caller's. Only words put into a running run directly do.
- After a restart, a caller's thread that read private content still answers
  marked private, but this machine no longer knows which text was private, so
  a later turn in that thread could send it on with no card.
- An MCP server you add by hand counts as another Agent X only while it
  answers as one. An app that relays to this Agent X is not one, so a loop
  through it is bounded only by the limits above.
- A turn someone else started can read the serving status and the activity:
  the callers' names and numbers, the switches, this machine's name, a waiting
  pairing's code and the threads' names, never a key.

## For developers

What it owns, its invariants and what is still owed: `src/mcp-serve/AGENTS.md`.
The listeners are `src/mcp-serve/listener.ts` and `src/mcp-serve/serve-reach.ts`,
the turn `src/mcp-serve/peer-turn.ts` (through `src/server/caller-turn.ts`),
pairing `src/mcp-serve/pairing.ts` and `src/mcp-client/peer-pairing.ts`,
app requests `src/mcp-serve/app-requests.ts`, what a watching app sees
`src/mcp-serve/watch-tool.ts` and `src/mcp-serve/watch-feed.ts`, the Settings routes
`src/routes/mcp-serve.ts`, the panel `public/js/settings-mcp-serve.js` and
`public/js/settings-mcp-peer.js` (its numbers from `src/mcp-serve/serve-panel.ts`). The refusals a caller's turn meets are
`src/tool-execution/app-change-gate.ts`,
`src/tool-execution/own-server-change-gate.ts` and
`src/tool-execution/peer-loop-gate.ts`.
