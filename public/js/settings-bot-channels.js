// ── Settings: Telegram, Discord and Slack bots ──
//
// One card per bot channel, drawn from the table below: its tokens, its
// connection, and its owner. Backend: src/routes/bridges/bot-channels.ts over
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
      'Click <strong>Claim ownership</strong>, then message your bot within 2 minutes — that chat becomes the owner. Nobody else will be able to use it after that.',
    ],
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
      'Open <strong>Bot</strong> → <strong>Reset Token</strong>, copy the token and paste it above.',
      'Open <strong>OAuth2 → URL Generator</strong>, tick <strong>bot</strong>, open the link and add the bot to a server you are in (that is what lets you DM it).',
      'Click <strong>Connect</strong>, then <strong>Claim ownership</strong>, and send the bot a direct message within 2 minutes. Nobody else can use it after that.',
    ],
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
      'Open <strong>api.slack.com/apps</strong> → <strong>Create New App</strong> → <strong>From scratch</strong>.',
      'Turn on <strong>Socket Mode</strong> and create an app-level token with <strong>connections:write</strong>; paste it above.',
      'Under <strong>OAuth &amp; Permissions</strong>, add the bot scopes <strong>chat:write, im:history, im:read, im:write, files:read, files:write</strong>, install the app, and paste the <strong>Bot User OAuth Token</strong>.',
      'Under <strong>Event Subscriptions</strong>, turn events on and subscribe to the bot event <strong>message.im</strong>.',
      'Under <strong>App Home</strong>, turn on the <strong>Messages Tab</strong> and allow users to send messages from it.',
      'Click <strong>Connect</strong>, then <strong>Claim ownership</strong>, and DM the app within 2 minutes. Nobody else can use it after that.',
    ],
  },
];

const botClaimTimers = {};

function botEl(id, part) { return document.getElementById(`bot-${id}-${part}`); }

function botCardHtml(c) {
  const inputs = c.secrets.map((s) => `
    <label style="font-size:.72rem;color:var(--muted);display:block;margin:8px 0 4px">${s.label}</label>
    <input class="field-input" id="bot-${c.id}-secret-${s.name}" type="password" placeholder="${s.placeholder}" style="width:100%" autocomplete="off"/>`).join('');
  return `
    <div class="section-title">${c.title}</div>
    <div class="section-desc">${c.desc}</div>
    <div style="margin:16px 0;padding:16px;border:1px solid var(--border);border-radius:8px">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
        <span style="font-size:1.4rem">${c.icon}</span>
        <div style="flex:1">
          <div id="bot-${c.id}-state" style="font-family:var(--mono);font-size:.85rem;font-weight:600">Checking...</div>
          <div id="bot-${c.id}-name" style="font-size:.72rem;color:var(--muted)"></div>
        </div>
        <span id="bot-${c.id}-badge" style="font-size:.65rem;padding:3px 10px;border-radius:4px;background:var(--border);color:var(--muted)">...</span>
      </div>
      <div id="bot-${c.id}-tokens" style="margin:12px 0">${inputs}</div>
      <div id="bot-${c.id}-error" style="display:none;color:var(--danger);font-size:.75rem;margin:8px 0"></div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="action-btn primary" id="bot-${c.id}-connect" onclick="botConnect('${c.id}')">Connect</button>
        <button class="action-btn" id="bot-${c.id}-disconnect" onclick="botDisconnect('${c.id}')" style="display:none">Disconnect</button>
      </div>
    </div>
    <div id="bot-${c.id}-owner" style="display:none;margin:16px 0;padding:16px;border:1px solid var(--border);border-radius:8px">
      <div style="font-family:var(--mono);font-size:.75rem;font-weight:600;margin-bottom:4px">Owner</div>
      <div id="bot-${c.id}-owner-state" style="font-size:.72rem;color:var(--muted);margin-bottom:10px"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button class="action-btn primary" id="bot-${c.id}-claim" onclick="botClaim('${c.id}')">Claim ownership</button>
        <button class="action-btn" id="bot-${c.id}-clear" onclick="botClearOwner('${c.id}')" style="display:none;color:var(--danger)">Clear owner</button>
      </div>
      <div style="margin-top:10px">
        <label style="font-size:.72rem;color:var(--muted);display:block;margin-bottom:4px">${c.ownerHint}</label>
        <div style="display:flex;gap:8px">
          <input class="field-input" id="bot-${c.id}-owner-input" type="text"${c.ownerInputmode ? ` inputmode="${c.ownerInputmode}"` : ''} placeholder="${c.ownerPlaceholder}" style="flex:1" autocomplete="off"/>
          <button class="action-btn" onclick="botSaveOwner('${c.id}')">Save</button>
        </div>
      </div>
      <div id="bot-${c.id}-owner-error" style="display:none;color:var(--danger);font-size:.75rem;margin-top:8px"></div>
    </div>
    <div class="section-title" style="margin-top:4px">${c.title} Setup</div>
    <div style="font-size:.78rem;color:var(--muted);line-height:1.9">
      ${c.steps.map((s, i) => `<div>${i + 1}. ${s}</div>`).join('')}
      ${c.note ? `<div style="margin-top:6px;color:var(--accent)">${c.note}</div>` : ''}
    </div>`;
}

/** Draw the cards once into #bot-channel-cards, then read each status. */
function botChannelsInit() {
  const host = document.getElementById('bot-channel-cards');
  if (!host) return;
  if (!host.dataset.drawn) {
    for (const c of BOT_CHANNELS) {
      const card = document.createElement('div');
      card.className = 'section-card';
      card.innerHTML = botCardHtml(c);
      host.appendChild(card);
    }
    host.dataset.drawn = '1';
  }
  for (const c of BOT_CHANNELS) botCheckStatus(c.id);
}

function botShowError(id, part, msg) {
  const el = botEl(id, part);
  if (!el) return;
  el.textContent = msg || '';
  el.style.display = msg ? '' : 'none';
}

async function botCheckStatus(id) {
  let d;
  try { d = await apiJson(`/api/bot-channels/${id}/status`); } catch { return; }
  const state = botEl(id, 'state');
  if (!state) return;
  const name = botEl(id, 'name');
  const badge = botEl(id, 'badge');
  const tokens = botEl(id, 'tokens');
  const connect = botEl(id, 'connect');
  const disconnect = botEl(id, 'disconnect');
  const on = d.state === 'connected';
  botShowError(id, 'error', d.state === 'error' ? d.error : '');
  state.textContent = on ? 'Connected' : d.state === 'error' ? 'Error' : d.state === 'connecting' ? 'Connecting...' : 'Disconnected';
  state.style.color = on ? 'var(--accent)' : d.state === 'error' ? 'var(--danger)' : 'var(--muted)';
  name.textContent = on ? (d.botUsername ? '@' + d.botUsername : d.botName || '') : d.hasToken ? 'Tokens saved — click Connect' : 'Not set up';
  badge.textContent = on ? 'CONNECTED' : d.state === 'error' ? 'ERROR' : 'OFF';
  badge.style.background = on ? 'var(--accent)' : d.state === 'error' ? 'var(--danger)' : 'var(--border)';
  badge.style.color = on ? '#000' : d.state === 'error' ? '#fff' : 'var(--muted)';
  tokens.style.display = on ? 'none' : '';
  connect.style.display = on ? 'none' : '';
  disconnect.style.display = on ? '' : 'none';
  for (const s of d.secrets || []) {
    const input = document.getElementById(`bot-${id}-secret-${s.name}`);
    if (input && s.saved) input.placeholder = 'Saved in vault (leave blank to use it)';
  }
  botRenderOwner(id, d);
}

function botRenderOwner(id, d) {
  const box = botEl(id, 'owner');
  if (!box) return;
  box.style.display = d.state === 'connected' ? '' : 'none';
  if (d.state !== 'connected') return botStopCountdown(id);
  const state = botEl(id, 'owner-state');
  const claim = botEl(id, 'claim');
  const clear = botEl(id, 'clear');
  const owners = d.allowedChatIds || [];
  const msLeft = d.claimWindowMsRemaining || 0;
  if (owners.length > 0) {
    state.textContent = 'Locked to ' + owners.join(', ');
    state.style.color = 'var(--accent)';
    claim.style.display = 'none';
    clear.style.display = '';
    botStopCountdown(id);
  } else if (msLeft > 0) {
    state.style.color = 'var(--warn)';
    claim.disabled = true;
    clear.style.display = 'none';
    botStartCountdown(id, Date.now() + msLeft);
  } else {
    state.textContent = 'Unowned — nobody can message this bot yet.';
    state.style.color = 'var(--muted)';
    claim.style.display = '';
    claim.disabled = false;
    clear.style.display = 'none';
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
  if (btn) { btn.textContent = 'Connecting...'; btn.disabled = true; }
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
