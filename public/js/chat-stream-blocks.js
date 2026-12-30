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
//   { id, type: 'inject',    injectId, text, ts, queueState: 'queued'|'consumed',
//     splits?: true while it stands between two halves of one text }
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
    const tail = e.blocks[e.blocks.length - 1];
    const now = Date.now();
    if (tail && tail.type === type && !e.blockBoundary) {
      tail.text += s;
      if (type === 'reasoning') tail.lastMs = now;
    } else {
      e.blocks.push(type === 'reasoning' ? { id: nextId(e), type, text: s, startedMs: now, lastMs: now } : { id: nextId(e), type, text: s });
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
    e.blocks = window.AgentxosTimeline.replaceLane(e.blocks, text || '', {
      laneText: (b) => (b.type === type ? b.text : null),
      withText: (b, t) => { b.text = t; return b; },
      create: (t) => ({ id: nextId(e), type, text: t }),
    });
    e.blockBoundary = false;
  }

  // Mid-turn user message: lands at the tail of the timeline — right under
  // everything the agent has said so far; the agent's next output opens a
  // new block beneath it. `attachments`: the files sent with it, drawn in its bubble.
  // `sentAs`: what the message said of whose words it holds (chat-send.js), for the
  // row it becomes if the turn ends without reading it.
  function addInjectBlock(e, injectId, text, queueState, attachments, sentAs) {
    // It lands in the middle of words still being written: they join again when
    // it moves on (moveToEnd). A second one waiting stands in the same gap.
    const tail = e.blocks[e.blocks.length - 1];
    const splits = !!tail && (tail.type === 'inject' ? !!tail.splits : !e.blockBoundary);
    e.blocks.push({
      id: nextId(e), type: 'inject', injectId,
      text: text || '', ts: Date.now(),
      queueState: queueState || 'queued',
      ...(attachments && attachments.length ? { attachments } : {}),
      ...(sentAs ? { sentAs } : {}),
      ...(splits ? { splits } : {}),
    });
    e.blockBoundary = true;
  }

  // A message is read where it is consumed, not where it was sent: what the
  // agent said meanwhile was said before it, and goes above it. Left where it
  // was, the end of the reply it cut stood under it and ran into the next
  // answer ("aBANANA", 2026-12-28). The same timeline the server replays
  // (src/chat-ws/state.ts recordInjectRun) and the phone draws.
  function moveToEnd(e, b) {
    const at = e.blocks.indexOf(b);
    const before = e.blocks[at - 1], after = e.blocks[at + 1];
    e.blockBoundary = true;
    if (after) {
      e.blocks.splice(at, 1);
      e.blocks.push(b);
      const ranHere = (e.toolEvents || []).filter(t => t.afterBlock === b.id);
      for (const t of ranHere) t.afterBlock = before ? before.id : null;
      if (ranHere.length && after.type === 'inject') delete after.splits;
      if (b.splits && !ranHere.length && before && before.type === after.type) {
        before.text += after.text;
        if (after.lastMs) before.lastMs = after.lastMs;
        for (const t of e.toolEvents || []) if (t.afterBlock === after.id) t.afterBlock = before.id;
        e.blocks.splice(at, 1);
      }
    }
    delete b.splits;
  }

  // Flip a queued inject to consumed, at the tail. When the block is missing but the
  // event carries the text (server replay after a mid-turn reload — the
  // local echo died with the tab), materialize it at the tail so the
  // rebuilt timeline still shows the message where it was consumed.
  // `allowMaterialize` is false once the turn is over: a promote already
  // re-homed the blocks, and materializing onto dead scratch would leak
  // into the NEXT turn's timeline.
  function consumeInjectBlock(e, injectId, text, allowMaterialize) {
    const b = e.blocks.find(x => x.type === 'inject' && x.injectId === injectId);
    if (b) {
      if (b.queueState === 'consumed') return false;
      b.queueState = 'consumed';
      moveToEnd(e, b);
      return true;
    }
    // Its message stands in the chat as a row: the next words are still a new block.
    if (allowMaterialize) markBlockBoundary(e);
    if (allowMaterialize && text) {
      addInjectBlock(e, injectId, text, 'consumed');
      return true;
    }
    return false;
  }

  // Promote-time split: consumed injects stay inline in the finalized row's
  // _blocks (the agent answered around them); still-queued ones were never
  // seen by this turn — they belong to the NEXT turn, so the caller
  // re-emits them as standalone user rows after the assistant row.
  function splitQueuedInjects(blocks) {
    const kept = [], queued = [];
    for (const b of blocks || []) {
      if (b.type === 'inject' && b.queueState === 'queued') queued.push(b);
      else if (b.type === 'inject' || (b.text || '').trim()) kept.push(b);
    }
    return { kept, queued };
  }

  // Copy for the finalized message so later scratch resets can't mutate
  // what was promoted.
  function snapshotBlocks(blocks) {
    return (blocks || []).map(b => ({ ...b }));
  }

  window._ChatBlocks = {
    resetBlocks, markBlockBoundary,
    appendBlockText, appendBlockReasoning, replaceBlockLane,
    addInjectBlock, consumeInjectBlock,
    splitQueuedInjects, snapshotBlocks,
  };
})();
