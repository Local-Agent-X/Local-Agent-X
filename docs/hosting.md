# Agent X on a server

How to run Local Agent X on a rented Linux server (a VPS) and open it from any
browser. For a computer you sit at, use the normal install in the
[README](../README.md); nothing here applies to it.

## What you need

- A server with **Ubuntu 24.04**, at least **4 GB of memory** and 20 GB of disk.
  The provider must let web traffic (ports 80 and 443) in.
- Optional: a web address of your own, with two DNS records that point to the
  server's IP: `agent.example.com` and `*.agent.example.com`. The second one is
  for the apps the agent builds. Without a name of your own, the installer makes
  one from the IP through sslip.io, which works but depends on that service.

## Install

Signed in to the server as root:

```bash
curl -fsSLO https://raw.githubusercontent.com/Local-Agent-X/Local-Agent-X/main/scripts/server/install-server.sh
bash install-server.sh --address agent.example.com --login owner
```

It ends by printing the address and a password for each `--login`. Leave out
`--address` to get one made from the IP. Then open the address, sign in, and
connect a model in the setup screen.

**Signing in to ChatGPT from there** takes one more step than at home. OpenAI
sends the browser to `http://localhost:1455` at the end, which on a server is
not your computer, so your browser says it can't reach the page. Copy that
page's whole address and paste it where Agent X asks for it.

## People and passwords

Run these as root on the server. `DOOR` is only a shorthand:

```bash
DOOR="runuser -u agentx -- env -C /home/agentx/local-agent-x HOME=/home/agentx /home/agentx/.lax/runtime/bin/node dist/web-door/manage.js"
$DOOR list
$DOOR add google       # a new person, or a new password for one who has one
$DOOR remove google    # signs them out everywhere, at once
```

Everyone who signs in shares the one Agent X: its chats, files and accounts. A
person you would not hand your unlocked computer to should get a server of
their own. A person signs out at `https://<your address>/door/sign-out`.

## Updating, restarting, looking

```bash
# update; keeps data, address and passwords
curl -fsSLO https://raw.githubusercontent.com/Local-Agent-X/Local-Agent-X/main/scripts/server/install-server.sh
bash install-server.sh

systemctl restart agentx        # restart
journalctl -u agentx -f         # what it is doing
```

## What protects it

- Agent X itself listens on the server only (127.0.0.1). The only way in from
  the web is the **web door** (`src/web-door/`), which asks for a name and
  password before it shows or answers anything.
- [Caddy](https://caddyserver.com) in front provides HTTPS and renews the
  certificates. It asks the door before getting one, so a stranger cannot make
  it request certificates for made-up names.
- Each app the agent builds has its own address (`app-53991.agent.example.com`),
  so an app's page cannot read Agent X or another app, as on a desktop.
- Passwords are generated, about 98 bits each, and stored only as hashes. Ten
  wrong tries hold that visitor for 15 minutes.
- Agent X runs under its own account (`agentx`), not root. Its shell commands
  run in the same sandbox as on any Linux install ([linux.md](linux.md)).
- The screen its browser is on answers only to programs that hold its key
  (`~/.lax/screen.key`, new at every start), and the sandbox hides that key from
  the agent's shell commands.

What it does not protect against: someone who has a password can do whatever
Agent X can on that server.

## What is different from the desktop

- The agent's browser runs on the server, on a screen that exists only in memory
  (`scripts/server/virtual-screen.sh`, the `agentx-screen` service). You watch it
  and use it from the Browser panel, and a paired phone's Live Screen shows it.
  The phone can look but not control: that works on Windows and Mac only.
- The agent sees the server's files, not your computer's.
- Anything that needs the desktop app (its terminal, opening a file in a
  program, controlling the screen) is not there.
- Saved keys are encrypted with a key kept in a file under the `agentx`
  account, because a server has no system keychain.
