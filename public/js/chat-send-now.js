// ── Chat: "Send now" under a message that waits for the agent's next step ──
// A message typed mid-turn is read when the step the agent is on ends. Send now
// asks the server to end that step, so it is read at once (src/chat-ws/send-now.ts).
// The server offers it per message (`inject_queued` with `canSendNow`, said again
// after every subscribe) and answers with `send_now_result`, to every open tab.
// `inject_consumed` alone says the message was read. The button stands under the
// oldest waiting message only: those after it are read with it.
//
// What is known of each message is kept here, and drawn on whichever node shows
// it: a bubble in the live turn (buildInjectBubble) or a queued row (chat-render.js),
// both of which carry data-inject-id.
//
// Globals used: activeChat, chatWs.
const laxSendNow = (() => {
  /** Most messages are read sooner than this, and need no button. */
  const OFFER_AFTER_MS = 3000;
  /** How long the server has to answer a click. */
  const ANSWER_MS = 8000;
  /** How long a message said to be read now has to be read. */
  const READ_MS = 20000;

  /** sessionId → injectId → { since, asked?, said?, saidAt? }, oldest first. */
  const waiting = new Map();
  let timer = null;

  const left = (from, ms) => (from ? Math.max(0, from + ms - Date.now()) : 0);
  const oldestOf = (sessionId) => [...(waiting.get(sessionId) || [])][0];

  /** What stands under it now, and in how long that changes by itself. */
  function look(mark) {
    if (mark.said === 'after_step') return { text: 'Will be read when this step ends' };
    const sending = mark.said === 'interrupting' ? left(mark.saidAt, READ_MS) : left(mark.asked, ANSWER_MS);
    if (sending) return { text: 'Sending now…', changesIn: sending };
    const notYet = left(mark.since, OFFER_AFTER_MS);
    return notYet ? { changesIn: notYet } : { text: 'Send now', button: true };
  }

  /** Put it under `node`, which shows the message `injectId`. */
  function attach(node, sessionId, injectId) {
    const [id, mark] = oldestOf(sessionId) || [];
    if (!node || id === undefined || id !== injectId) return;
    const { text, button } = look(mark);
    if (!text) return;
    const el = document.createElement(button ? 'button' : 'span');
    el.className = 'send-now';
    el.textContent = text;
    if (button) {
      el.type = 'button';
      el.title = 'Interrupt the step the agent is on, so that it reads this now';
      el.addEventListener('click', () => ask(sessionId, injectId));
    } else el.setAttribute('role', 'status');
    node.appendChild(el);
  }

  function draw() {
    clearTimeout(timer);
    for (const el of document.querySelectorAll('#messages .send-now')) el.remove();
    const sessionId = typeof activeChat !== 'undefined' && activeChat ? activeChat.id : null;
    const [injectId, mark] = (sessionId && oldestOf(sessionId)) || [];
    if (!mark) return;
    const node = [...document.querySelectorAll('#messages [data-inject-id]')].find((n) => n.dataset.injectId === injectId);
    attach(node, sessionId, injectId);
    const { changesIn } = look(mark);
    if (changesIn) timer = setTimeout(draw, changesIn);
  }

  function ask(sessionId, injectId) {
    const mark = waiting.get(sessionId)?.get(injectId);
    if (!mark || !chatWs || chatWs.readyState !== WebSocket.OPEN) return;
    chatWs.send(JSON.stringify({ type: 'send_now', sessionId, injectId }));
    delete mark.said;
    mark.asked = Date.now();
    draw();
  }

  function forget(sessionId, injectId) {
    const marks = waiting.get(sessionId);
    if (!marks) return;
    const wasOldest = oldestOf(sessionId)?.[0] === injectId;
    marks.delete(injectId);
    // The next one is most likely read just after: it waits anew.
    const next = oldestOf(sessionId)?.[1];
    if (wasOldest && next) next.since = Date.now();
    if (marks.size === 0) waiting.delete(sessionId);
  }

  /** Take in a chat event. True when it was the answer to a click, which nothing else reads. */
  function heard(sessionId, event) {
    const { type, injectId } = event;
    if (type === 'inject_queued' && event.canSendNow === true) {
      const marks = waiting.get(sessionId) || new Map();
      waiting.set(sessionId, marks);
      // Offered anew, it was not read as had been said.
      const known = marks.get(injectId);
      if (known) delete known.said;
      else marks.set(injectId, { since: Date.now() });
    } else if (type === 'inject_consumed') forget(sessionId, injectId);
    else if (type === 'send_now_result') {
      const mark = waiting.get(sessionId)?.get(injectId);
      if (event.state === 'gone') forget(sessionId, injectId);
      else if (mark) Object.assign(mark, { said: event.state, saidAt: Date.now() });
    } else if (type === 'done' || type === 'stopped' || type === 'error') waiting.delete(sessionId);
    else return false;
    draw();
    return type === 'send_now_result';
  }

  /** The server's truth after a subscribe: with nothing running there is no step to end. */
  function snapshot(sessionId, liveOpIds) {
    if (!liveOpIds || liveOpIds.length === 0) { waiting.delete(sessionId); draw(); }
  }

  return { heard, attach, draw, snapshot };
})();
window.laxSendNow = laxSendNow;
