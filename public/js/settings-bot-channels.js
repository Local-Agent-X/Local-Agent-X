// ── Settings: Telegram, Discord and Slack bots ──
//
// Each bot channel's controls, drawn from the table below: its tokens, its
// connection, and its owner. They sit in the channel's side panel on the
// Communication page (settings-channels.js), which shows the state this
// reports. Backend: src/routes/bridges/bot-channels.ts over
// the bridges in src/telegram-bridge/, src/discord-bridge/ and
// src/slack-bridge/. Tokens are saved to the secrets vault (POST /api/secrets)
// before Connect, so a plaintext token never round-trips through settings.json.
// WhatsApp pairs by QR code and keeps its own card (settings-whatsapp.js).
// Cards repaint on a `settings_changed {botChannels}` frame, so another open
// tab stays in step.
//
// External deps from shared.js: apiJson, apiPost

const BOT_CHANNELS = [
  {
    id: 'telegram', title: 'Telegram Bot', icon: '✈️',
    desc: 'Chat with your agent via Telegram. Create a bot with @BotFather, paste the token, connect.',
    secrets: [{ name: 'TELEGRAM_BOT_TOKEN', label: 'Bot Token', placeholder: 'Paste token from @BotFather' }],
    ownerHint: 'Or set the chat ID manually (from @userinfobot)',
    ownerPlaceholder: 'e.g. 123456789',
    ownerInputmode: 'numeric',
    steps: [
      'Message <strong>@BotFather</strong> on Telegram.',
      'Send <strong>/newbot</strong> and follow the prompts.',
      'Copy the bot token and paste it above.',
      'Click <strong>Connect</strong>.',
      'Click <strong>Message the bot</strong> below, then <strong>Claim ownership</strong>, and send the bot a message within 2 minutes — that chat becomes the owner. Nobody else will be able to use it after that.',
    ],
    reachHelp: () => 'Open a chat with your bot in Telegram.',
    note: 'Works on multiple devices simultaneously — no conflicts.',
  },
  {
    id: 'discord', title: 'Discord Bot', icon: '🎮',
    desc: 'Chat with your agent by direct-messaging your own Discord bot. No public URL needed.',
    secrets: [{ name: 'DISCORD_BOT_TOKEN', label: 'Bot Token', placeholder: 'Paste the token from Bot → Reset Token' }],
    ownerHint: 'Or set your Discord user ID manually (Developer Mode → right-click your name → Copy User ID)',
    ownerPlaceholder: 'e.g. 123456789012345678',
    steps: [
      'Open <strong>discord.com/developers/applications</strong> → <strong>New Application</strong>.',
      'Open <strong>Bot</strong> → <strong>Reset Token</strong>, copy the token and paste it above, then click <strong>Connect</strong>.',
      'Click <strong>Add the bot to a server</strong> below and pick a server you are in. Discord only lets you message a bot you share a server with; if you have none, make one in Discord with <strong>+</strong> → <strong>Create My Own</strong>. If Discord asks you to log in and you don\'t know your password, choose <strong>Log in with QR Code</strong> and scan it with the Discord app on your phone.',
      'Click <strong>Message the bot</strong> (or find it in the server\'s member list → <strong>Message</strong>). Then click <strong>Claim ownership</strong> and send it a message within 2 minutes. Nobody else can use it after that.',
    ],
    reachHelp: (d) => d.inServer === false
      ? 'Your bot isn\'t in any server yet, so nobody can message it. Add it to a server you are in first.'
      : 'Open a chat with your bot. If Discord says you can\'t message it, add it to a server you are in.',
  },
  {
    id: 'slack', title: 'Slack App', icon: '💬',
    desc: 'Chat with your agent by direct-messaging your own Slack app. Runs in Socket Mode, so no public URL is needed.',
    secrets: [
      { name: 'SLACK_BOT_TOKEN', label: 'Bot User OAuth Token (xoxb-…)', placeholder: 'From OAuth & Permissions' },
      { name: 'SLACK_APP_TOKEN', label: 'App-Level Token (xapp-…)', placeholder: 'From Basic Information → App-Level Tokens' },
    ],
    ownerHint: 'Or set your Slack member ID manually (your profile → ⋮ → Copy member ID)',
    ownerPlaceholder: 'e.g. U012ABCDEF',
    steps: [
      'Open <strong>api.slack.com/apps</strong> → <strong>Create New App</strong> → <strong>Pick features</strong> → <strong>Continue</strong>.',
      'Enter an <strong>App Name</strong>, pick your workspace, click <strong>Continue</strong> until the review page, then click <strong>Create</strong> (<strong>Create Anyway</strong> if it warns about missing scopes).',
      'Turn on <strong>Socket Mode</strong> and create an app-level token with <strong>connections:write</strong>; paste it above.',
      'Under <strong>OAuth &amp; Permissions</strong>, add the bot scopes <strong>chat:write, im:history, im:read, im:write, files:read, files:write</strong>, install the app, and paste the <strong>Bot User OAuth Token</strong>.',
      'Under <strong>Event Subscriptions</strong>, turn events on and subscribe to the bot event <strong>message.im</strong>.',
      'Under <strong>App Home</strong>, turn on the <strong>Messages Tab</strong> and allow users to send messages from it.',
      'Click <strong>Connect</strong>, then <strong>Claim ownership</strong>, and DM the app within 2 minutes. Nobody else can use it after that.',
      'If a DM gets no answer at all, Slack is not sending it: check <strong>Event Subscriptions</strong> lists <strong>message.im</strong>, then <strong>reinstall the app</strong> (Slack asks for that after any scope or event change).',
    ],
  },
];

const botClaimTimers = {};

function botEl(id, part) { return document.getElementById(`bot-${id}-${part}`); }

function botCardHtml(c) {
  const inputs = c.secrets.map((s) => `
    <label class="chan-label" for="bot-${c.id}-secret-${s.name}">${s.label}</label>
    <input class="field-input chan-field" id="bot-${c.id}-secret-${s.name}" type="password" placeholder="${s.placeholder}" autocomplete="off"/>`).join('');
  const inputmode = c.ownerInputmode ? ` inputmode="${c.ownerInputmode}"` : '';
  return `
    <div class="cat-actions">
      <button class="cat-btn primary" id="bot-${c.id}-connect" onclick="botConnect('${c.id}')">Connect</button>
      <button class="cat-btn danger" id="bot-${c.id}-disconnect" onclick="botDisconnect('${c.id}')" hidden>Disconnect</button>
    </div>
    <div id="bot-${c.id}-error" class="cat-result bad" role="alert" hidden></div>
    <div class="cat-block"><p>${c.desc}</p></div>
    <div id="bot-${c.id}-tokens" class="cat-block"><h4>${c.secrets.length > 1 ? 'Tokens' : 'Token'}</h4>${inputs}</div>
    <div id="bot-${c.id}-reach" class="cat-block" hidden>
      <h4>Reach your bot</h4>
      <p id="bot-${c.id}-reach-text"></p>
      <div class="cat-actions">
        <a class="cat-btn primary" id="bot-${c.id}-add" target="_blank" rel="noopener noreferrer" hidden>Add the bot to a server</a>
        <a class="cat-btn" id="bot-${c.id}-chat" target="_blank" rel="noopener noreferrer" hidden>Message the bot</a>
      </div>
    </div>
    <div id="bot-${c.id}-owner" class="cat-block" hidden>
      <h4>Owner</h4>
      <p id="bot-${c.id}-owner-state"></p>
      <div class="cat-actions">
        <button class="cat-btn primary" id="bot-${c.id}-claim" onclick="botClaim('${c.id}')">Claim ownership</button>
        <button class="cat-btn danger" id="bot-${c.id}-clear" onclick="botClearOwner('${c.id}')" hidden>Clear owner</button>
      </div>
      <label class="chan-label" for="bot-${c.id}-owner-input">${c.ownerHint}</label>
      <div class="chan-inline">
        <input class="field-input chan-field" id="bot-${c.id}-owner-input" type="text"${inputmode} placeholder="${c.ownerPlaceholder}" autocomplete="off"/>
        <button class="cat-btn" onclick="botSaveOwner('${c.id}')">Save</button>
      </div>
      <div id="bot-${c.id}-owner-error" class="cat-result bad" role="alert" hidden></div>
    </div>
    <details class="cat-block" data-chan-steps open><summary>How to set it up</summary>
      <ol class="chan-steps">${c.steps.map((s) => `<li>${s}</li>`).join('')}</ol>
      ${c.note ? `<p class="chan-note">${c.note}</p>` : ''}
    </details>`;
}

/** Draw each channel's controls once into #bot-channel-cards, then read each status. */
function botChannelsInit() {
  const host = document.getElementById('bot-channel-cards');
  if (!host) return;
  if (!host.dataset.drawn) {
    for (const c of BOT_CHANNELS) {
      if (document.getElementById('chan-body-' + c.id)) continue;
      const body = document.createElement('div');
      body.id = 'chan-body-' + c.id;
      body.innerHTML = botCardHtml(c);
      host.appendChild(body);
    }
    host.dataset.drawn = '1';
  }
  for (const c of BOT_CHANNELS) botCheckStatus(c.id);
}

function botShowError(id, part, msg) {
  const el = botEl(id, part);
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
}

/** What the Communication list shows for a bot channel (settings-channels.js). */
function botView(d) {
  if (d.state === 'connected') {
    const who = d.botUsername ? '@' + d.botUsername : d.botName || 'Your bot';
    // Connected is not set up until it has an owner: until then nobody can
    // use it, and the panel's setup steps stay open (settings-channels.js).
    if ((d.allowedChatIds || []).length) return { tone: 'on', label: 'Connected', detail: who + ' · locked to you' };
    const next = d.inServer === false ? 'not in a server yet: add it' : 'no owner yet: claim it';
    return { tone: 'warn', label: 'Needs setup', detail: who + ' · ' + next };
  }
  if (d.state === 'error') return { tone: 'bad', label: 'Error', detail: d.error || 'Could not connect' };
  if (d.state === 'connecting') return { tone: 'busy', label: 'Connecting…', detail: '' };
  return d.hasToken ? { tone: 'off', label: 'Off', detail: 'Token saved: connect to start' } : { tone: 'setup', label: 'Set up', detail: '' };
}

async function botCheckStatus(id) {
  let d;
  try { d = await apiJson(`/api/bot-channels/${id}/status`); } catch { return; }
  const connect = botEl(id, 'connect');
  if (!connect) return;
  const on = d.state === 'connected';
  botShowError(id, 'error', d.state === 'error' ? d.error : '');
  botEl(id, 'tokens').hidden = on;
  connect.hidden = on;
  botEl(id, 'disconnect').hidden = !on;
  for (const s of d.secrets || []) {
    const input = document.getElementById(`bot-${id}-secret-${s.name}`);
    if (input && s.saved) input.placeholder = 'Saved in your vault (leave blank to keep it)';
  }
  botRenderReach(id, d);
  botRenderOwner(id, d);
  window.laxChannels?.update(id, botView(d));
}

/** The links that get the user to their bot: Discord's invite (a bot shares
 *  a server with the user before they can DM it) and the bot's chat. */
function botRenderReach(id, d) {
  const box = botEl(id, 'reach');
  const c = BOT_CHANNELS.find((x) => x.id === id);
  if (!box || !c) return;
  const on = d.state === 'connected';
  box.hidden = !on || (!d.addUrl && !d.chatUrl);
  if (box.hidden) return;
  const add = botEl(id, 'add');
  const chat = botEl(id, 'chat');
  add.hidden = !d.addUrl;
  if (d.addUrl) add.href = d.addUrl;
  chat.hidden = !d.chatUrl;
  if (d.chatUrl) chat.href = d.chatUrl;
  // Once the bot is in a server, messaging it is the next step.
  add.className = 'cat-btn' + (d.inServer === false ? ' primary' : '');
  chat.className = 'cat-btn' + (d.inServer === false ? '' : ' primary');
  botEl(id, 'reach-text').textContent = c.reachHelp ? c.reachHelp(d) : '';
}

function botRenderOwner(id, d) {
  const box = botEl(id, 'owner');
  if (!box) return;
  box.hidden = d.state !== 'connected';
  if (d.state !== 'connected') return botStopCountdown(id);
  const state = botEl(id, 'owner-state');
  const claim = botEl(id, 'claim');
  const clear = botEl(id, 'clear');
  const owners = d.allowedChatIds || [];
  const msLeft = d.claimWindowMsRemaining || 0;
  if (owners.length > 0) {
    state.textContent = 'Only ' + owners.join(', ') + ' can use this bot.';
    state.className = 'chan-on';
    claim.hidden = true;
    clear.hidden = false;
    botStopCountdown(id);
  } else if (msLeft > 0) {
    state.className = 'chan-warn';
    claim.disabled = true;
    clear.hidden = true;
    botStartCountdown(id, Date.now() + msLeft);
  } else {
    state.textContent = 'No owner yet, so nobody can message this bot.';
    state.className = '';
    claim.hidden = false;
    claim.disabled = false;
    clear.hidden = true;
    botStopCountdown(id);
  }
}

function botStartCountdown(id, endsAt) {
  botStopCountdown(id);
  const tick = () => {
    const left = Math.ceil((endsAt - Date.now()) / 1000);
    const state = botEl(id, 'owner-state');
    if (!state) return botStopCountdown(id);
    if (left <= 0) { botStopCountdown(id); botCheckStatus(id); return; }
    state.textContent = 'Claim window open — send the bot a direct message now (' + left + 's left)';
    if (left % 3 === 0) botCheckStatus(id);
  };
  tick();
  botClaimTimers[id] = setInterval(tick, 1000);
}

function botStopCountdown(id) {
  if (botClaimTimers[id]) { clearInterval(botClaimTimers[id]); delete botClaimTimers[id]; }
}

async function botConnect(id) {
  const c = BOT_CHANNELS.find((x) => x.id === id);
  const btn = botEl(id, 'connect');
  if (btn) { btn.textContent = 'Connecting…'; btn.disabled = true; }
  botShowError(id, 'error', '');
  try {
    for (const s of c.secrets) {
      const input = document.getElementById(`bot-${id}-secret-${s.name}`);
      const value = input?.value?.trim();
      if (value) { await apiPost('/api/secrets', { name: s.name, value }); input.value = ''; }
    }
    const d = await apiPost(`/api/bot-channels/${id}/connect`, {});
    if (d.error) botShowError(id, 'error', d.error);
  } catch (e) {
    botShowError(id, 'error', 'Connection failed');
  }
  if (btn) { btn.textContent = 'Connect'; btn.disabled = false; }
  await botCheckStatus(id);
}

async function botDisconnect(id) {
  if (!confirm('Disconnect this bot? Messages to it will go unanswered until you connect it again.')) return;
  try { await apiPost(`/api/bot-channels/${id}/disconnect`, {}); } catch {}
  await botCheckStatus(id);
}

async function botClaim(id) {
  botShowError(id, 'owner-error', '');
  try {
    const d = await apiPost(`/api/bot-channels/${id}/claim`, {});
    if (!d.ok) { botShowError(id, 'owner-error', d.error || 'Could not open the claim window'); return; }
  } catch { botShowError(id, 'owner-error', 'Could not open the claim window'); return; }
  await botCheckStatus(id);
}

async function botSaveOwner(id) {
  const input = botEl(id, 'owner-input');
  const value = input?.value?.trim();
  if (!value) { botShowError(id, 'owner-error', 'Enter an ID first.'); return; }
  botShowError(id, 'owner-error', '');
  try {
    const d = await apiPost(`/api/bot-channels/${id}/owner`, { chatIds: [value] });
    if (d.error) { botShowError(id, 'owner-error', d.error); return; }
    input.value = '';
  } catch { botShowError(id, 'owner-error', 'Could not save the owner'); return; }
  await botCheckStatus(id);
}

async function botClearOwner(id) {
  if (!confirm('Clear the owner? Nobody will be able to message the bot until it is claimed again.')) return;
  botShowError(id, 'owner-error', '');
  try { await apiPost(`/api/bot-channels/${id}/owner`, { chatIds: [] }); }
  catch { botShowError(id, 'owner-error', 'Could not clear the owner'); return; }
  await botCheckStatus(id);
}

window.laxBotChannels = { init: botChannelsInit, refresh: (id) => (id ? botCheckStatus(id) : botChannelsInit()) };
