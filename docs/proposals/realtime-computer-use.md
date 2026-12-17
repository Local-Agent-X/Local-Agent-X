# Real-time computer use (voice + live screen)

Status: proposal, phase 0 (baseline) in progress. Owner calls open: name of
the mode, Windows first, approval posture (recommended: runs freely at Normal
and above, always pauses before a send or delete).

## What the target product does (OpenAI Skydive, launch demo 2026-12-14)

From the launch video's transcript and OpenAI's post:

- **One model, three streams interleaved with its thinking:** native audio
  from the mic, a continuous video feed of the desktop, and its own reasoning,
  while it acts. No turn boundaries; no screenshot-then-think step.
- **Speed is end to end:** "the model, the network, and the client all have to
  perform"; one slow piece slows everything. Claimed 17x (Default) / 26x
  (Fastest) faster from new screen information to the click; OSWorld ~11 min
  to ~2 min per task, similar accuracy. Up to "300 clicks per minute". Vendor
  numbers; no independent reproduction at launch.
- **Granular and high-level steering in the same session:** "left, down,
  left" key-by-key in a game, then "play it yourself, faster", then an
  end-to-end Gmail draft steered mid-flight ("the first one", "underline every
  skydive", "each paragraph its own font").
- **Tells commands from background talk:** presenters talk to each other and
  the audience while it works; it ignores what is not addressed to it and
  keeps the thread ("it knows we're still talking about the thing").
- **Draws on the screen:** an overlay for labels, scores, sketches of ideas
  and checklists it ticks off as it works, over any app.
- **Aware of the passage of time:** keeps a clock current, reacts in a live
  game (rock paper scissors called on screen, photo taken on a win).
- **Recovers by looking:** "sometimes will make a mistake and then it can see
  exactly what it's doing and it recovers very quickly"; learns unfamiliar
  software from its UI or manuals.
- **Safety without turn boundaries:** a real-time check on what it is about to
  say or do; pauses for review before sends and permanent deletes ("it was
  waiting to send the email until we confirmed"); the user's mouse always wins;
  Esc twice or the shortcut stops it.
- **Privacy:** screen video and mic audio are not retained or trained on.
- **Availability:** Mac only, Pro and Business Premium; Windows "soon".

## What LAX has today (2026-12-17 map)

- `computer` tool (`src/tools/input-tools.ts`, nut.js driver
  `src/tools/input-driver.ts`): one action per call, no scroll exposed,
  deferred behind `tool_search` (`src/tools/audience-map.ts`).
- `screen_capture` (`src/tools/vision-tools.ts`): on Windows a new
  synchronous ffmpeg process per frame (`src/screen-capture.ts`), which also
  blocks the server's event loop; default half scale while clicks take full
  pixels.
- Look and act are separate tool calls, so two model round trips minimum.
- No UI Automation / AX tree; the model clicks by pixel guesses.
- Every screenshot in an op is re-sent until history pruning starts.
- Voice: streaming STT + VAD, barge-in, spoken approvals, fast voice tier;
  OpenAI Realtime client exists but is dormant and has no tools.
- Desktop: click-through overlay windows (control glow), panic hotkey; no
  global push-to-talk; continuous screen stream exists for the phone remote.

## Plan

- **Phase 0, baseline:** `eval/computer-use-speed/run.mjs`, four Windows
  tasks (Notepad save, Calculator read-out, Explorer new folder, Settings
  read-out) on Claude, ChatGPT and Grok through an isolated server. Per task:
  wall time, model rounds, model vs tool time, actions, pass.
- **Phase 1, fast drive mode for every provider:** persistent frame capture;
  every action returns the post-action frame; batched actions plus scroll;
  UIA/AX element list with refs; only the newest frame kept in history;
  global push-to-talk; overlay narration and drawing; user mouse movement
  stops it; countdown pause before send/delete. All calls stay inside
  `executeToolCalls`.
- **Phase 2, real-time models where a provider has one:** tools wired into the
  Realtime client, Gemini Live; streaming frames interleaved with audio.
  Providers without a real-time API keep the phase 1 pipeline, said in code.
- **Later, from the demo:** addressed-speech detection (commands vs
  background talk), a time-aware loop for live apps.
