// ── ChatStreamStore: block timeline helpers ──
//
// The ordered per-turn timeline the renderer walks: reasoning, text, and
// mid-turn inject blocks in ARRIVAL order. Replaces the flat two-lane
// render shape whose fixed visual order pinned one giant "Thinking" box to
// the top of the bubble no matter when each thought actually streamed.
//
// The lanes themselves (entry.content / entry.reasoning) still exist:
// persistence, TTS, the error-dedup guard, and the live-render throttle all
// read them. Blocks are the RENDER timeline only — built by the same
// reducer from the same events, so the two representations cannot drift.
//
// Block shapes (entry.blocks[]):
//   { id, type: 'text',      text }
//   { id, type: 'reasoning', text }
//   { id, type: 'inject',    injectId, text, ts, queueState: 'queued'|'consumed' }
//
// One rule places everything: the turn's own order. What the turn says, runs
// and reads goes in as it does, and a message it has not read yet is not part
// of it: it stands under all of it, cuts no text and holds no call, until the
// turn reads it. The phone draws a turn by the same rule. A replay tells the
// turn again after a wipe, so what the page still holds takes its place as it
// is told (toldAgain).
//
// Split rules: a delta merges into the tail block when the lane matches and
// no boundary is pending. Tool events (and replayed deltas stamped
// boundary:true by the server) mark a boundary so the next delta of either
// lane opens a fresh block — that boundary is what lets a second thinking
// phase render BELOW the text it followed instead of being retconned into
// the block at the top.
//
// Pure functions over a store entry — no state of their own. Must load
// before chat-stream-reducer.js / chat-stream-store.js (app.html order).

(function() {
  function nextId(e) {
    e.blockSeq = (e.blockSeq || 0) + 1;
    return 'b' + e.blockSeq;
  }

  function resetBlocks(e) {
    e.blocks = [];
    e.blockBoundary = false;
    e.toldSinceWipe = null;
  }

  // Where the turn's own blocks end and the messages it has not read begin.
  function ownEnd(blocks) {
    let end = blocks.length;
    while (end > 0 && blocks[end - 1].type === 'inject' && blocks[end - 1].queueState === 'queued') end--;
    return end;
  }

  // The last thing in the turn itself, null when there is none.
  function lastOwnBlock(blocks) {
    return (blocks && blocks[ownEnd(blocks) - 1]) || null;
  }

  function addOwnBlock(e, b) {
    e.blocks.splice(ownEnd(e.blocks), 0, b);
  }

  // Is this event, about something the page already holds, the turn told again?
  // Only after a wipe, and once each until the next: any other copy is a
  // duplicate, and moves nothing.
  function toldAgain(e, key) {
    if (!e.toldSinceWipe || e.toldSinceWipe.has(key)) return false;
    e.toldSinceWipe.add(key);
    return true;
  }

  // A tool ran (or a replayed delta carries the server's boundary stamp):
  // the next text/reasoning delta starts a NEW block instead of merging.
  function markBlockBoundary(e) {
    e.blockBoundary = true;
  }

  // A thinking stretch keeps when it started and when its last delta came,
  // so its block can say "Thought for 12s" (chat-render-artifacts.js).
  function appendLane(e, type, s) {
    if (!s) return;
    const tail = lastOwnBlock(e.blocks);
    const now = Date.now();
    if (tail && tail.type === type && !e.blockBoundary) {
      tail.text += s;
      if (type === 'reasoning') tail.lastMs = now;
    } else {
      addOwnBlock(e, type === 'reasoning' ? { id: nextId(e), type, text: s, startedMs: now, lastMs: now } : { id: nextId(e), type, text: s });
    }
    e.blockBoundary = false;
  }

  function appendBlockText(e, s) { appendLane(e, 'text', s); }
  function appendBlockReasoning(e, s) { appendLane(e, 'reasoning', s); }

  // `replace` semantics for one lane: the shared rule (window.AgentxosTimeline,
  // generated from src/broker-transport/vendor/timeline.ts), the same function the
  // server's replay runs (src/chat-ws/state.ts replaceRunLane) and the phone use, so a
  // live client and a replaying one render the same turn. Blocks of the other lanes
  // never move; a kept block is the same object, so its id (and rendered node) holds.
  //
  // Postcondition: the lane's blocks concatenate to `text`.
  function replaceBlockLane(e, type, text) {
    const end = ownEnd(e.blocks);
    const own = window.AgentxosTimeline.replaceLane(e.blocks.slice(0, end), text || '', {
      laneText: (b) => (b.type === type ? b.text : null),
      withText: (b, t) => { b.text = t; return b; },
      create: (t) => ({ id: nextId(e), type, text: t }),
    });
    e.blocks = [...own, ...e.blocks.slice(end)];
    e.blockBoundary = false;
    if (!text) e.toldSinceWipe = new Set();
  }

  // Mid-turn user message: it waits under everything the agent has said, and what
  // the agent goes on to say goes above it until it is read. `attachments`: the
  // files sent with it, drawn in its bubble.
  // `sentAs`: what the message said of whose words it holds (chat-send.js), for the
  // row it becomes if the turn ends without reading it.
  function addInjectBlock(e, injectId, text, attachments, sentAs) {
    e.blocks.push({
      id: nextId(e), type: 'inject', injectId,
      text: text || '', ts: Date.now(),
      queueState: 'queued',
      ...(attachments && attachments.length ? { attachments } : {}),
      ...(sentAs ? { sentAs } : {}),
    });
  }

  // A block about to be placed anew. The calls a replay told before it, stamped
  // with it only because it still stood here, came after what is above it.
  function takeOut(e, b) {
    const at = e.blocks.indexOf(b);
    const above = at > 0 ? e.blocks[at - 1].id : null;
    for (const t of e.toolEvents || []) {
      if (t.afterBlock === b.id && e.toldSinceWipe && e.toldSinceWipe.has('tool:' + t.toolCallId)) t.afterBlock = above;
    }
    e.blocks.splice(at, 1);
  }

  // The turn read a message: it is part of the turn from here, and the next words
  // are a new block under it. One this page does not hold but whose text the event
  // carries (server replay after a mid-turn reload — the local echo died with the
  // tab) is drawn from that text.
  // `allowMaterialize` is false once the turn is over: a promote already
  // re-homed the blocks, and materializing onto dead scratch would leak
  // into the NEXT turn's timeline.
  function consumeInjectBlock(e, injectId, text, allowMaterialize) {
    const again = toldAgain(e, 'inject:' + injectId);
    let b = e.blocks.find(x => x.type === 'inject' && x.injectId === injectId);
    if (b && b.queueState === 'consumed' && !again) return false;
    if (b || allowMaterialize) markBlockBoundary(e);
    // Without its text, it stands in the chat as a row.
    if (!b && !(allowMaterialize && text)) return false;
    if (b) takeOut(e, b);
    else b = { id: nextId(e), type: 'inject', injectId, text, ts: Date.now() };
    b.queueState = 'consumed';
    addOwnBlock(e, b);
    return true;
  }

  // Promote-time split: consumed injects stay inline in the finalized row's
  // _blocks (the agent answered around them); still-queued ones were never
  // seen by this turn — they belong to the NEXT turn, so the caller
  // re-emits them as standalone user rows after the assistant row.
  function splitQueuedInjects(blocks) {
    const end = ownEnd(blocks || []);
    const kept = (blocks || []).slice(0, end).filter(b => b.type === 'inject' || (b.text || '').trim());
    return { kept, queued: (blocks || []).slice(end) };
  }

  // Copy for the finalized message so later scratch resets can't mutate
  // what was promoted.
  function snapshotBlocks(blocks) {
    return (blocks || []).map(b => ({ ...b }));
  }

  window._ChatBlocks = {
    resetBlocks, markBlockBoundary, lastOwnBlock, toldAgain,
    appendBlockText, appendBlockReasoning, replaceBlockLane,
    addInjectBlock, consumeInjectBlock,
    splitQueuedInjects, snapshotBlocks,
  };
})();
