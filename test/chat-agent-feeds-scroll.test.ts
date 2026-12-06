import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";

const source = ["shared-escape.js", "chat-agent-feeds-render.js", "chat-agent-feeds-ambient.js", "chat-agent-feeds-jobs.js", "chat-agent-feeds.js", "chat-agent-feeds-sync.js"]
  .map(file => readFileSync(join(process.cwd(), "public/js", file), "utf8")).join("\n");

it("preserves the activity, worker text and panel scroll across progress and redraws", async ({ skip }) => {
  const browser = await chromium.launch({ headless: true }).catch(() => null);
  if (!browser) return skip("Chromium unavailable");
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="agent-feeds-list" style="height:180px;overflow:auto"></div>');
    await page.addScriptTag({ content: `var agentFeedsData = {}, agentFeedsOpen = false, agentFeedsAutoOpen = false;\n${source}` });
    const result = await page.evaluate(() => {
      const run = new Function(`
        var text = 'line of worker output\\n'.repeat(140);
        addAgentFeed({ id: 'job', type: 'orchestrator', status: 'working' });
        addAgentFeed({ id: 'worker', parentOpId: 'job', status: 'working', output: text, streamText: text });
        toggleAgentRowDetail('worker');
        var panel = document.getElementById('agent-feeds-list');
        var log = () => document.querySelector('#agent-card-worker .worker-tools-body');
        var prose = () => document.querySelector('#agent-card-worker .worker-text');
        var offsets = () => [panel.scrollTop, log().scrollTop, prose().scrollTop];
        panel.scrollTop = 70;
        log().scrollTop = 125;
        prose().scrollTop = 150;
        updateAgentFeed('worker', { output: 'live output\\n', streamText: 'live text\\n' });
        var afterLive = offsets();
        addAgentFeed({ id: 'other-worker', parentOpId: 'job', status: 'working' });
        var afterRedraw = offsets();
        log().scrollTop = log().scrollHeight;
        updateAgentFeed('worker', { output: 'another line\\n'.repeat(30) });
        var gap = () => log().scrollHeight - log().clientHeight - log().scrollTop;
        var afterFollow = gap();
        updateAgentFeed('worker', { status: 'paused', output: 'paused\\n'.repeat(20) });
        return { afterLive, afterRedraw, afterFollow, afterPause: gap(), proseAfterPause: prose().scrollTop };
      `);
      return run();
    });
    expect(result).toEqual({ afterLive: [70, 125, 150], afterRedraw: [70, 125, 150], afterFollow: 0, afterPause: 0, proseAfterPause: 150 });
  } finally {
    await browser.close();
  }
});
