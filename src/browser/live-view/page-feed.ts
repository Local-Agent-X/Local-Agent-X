/**
 * One page's live picture and what the panel's toolbar needs to know about it,
 * over the page's own DevTools session (Page.startScreencast). Chrome sends a
 * frame only when the page changes and only after the last one was taken, so an
 * idle page costs nothing and a slow connection gets fewer frames, not a queue.
 */
import type { CDPSession, Page } from "playwright";

const PICTURE = { format: "jpeg", quality: 70, maxWidth: 1600, maxHeight: 1200 } as const;

export interface PageNav { url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean }

export class PageFeed {
  /** The page's visible area in CSS pixels, from its latest frame. */
  size = { width: 1280, height: 800 };
  private loading = false;
  private closed = false;

  private constructor(readonly page: Page, private readonly cdp: CDPSession) {}

  /** `show` resolves once the viewer has drawn the frame. */
  static async open(page: Page, show: (jpeg: Buffer) => Promise<void>): Promise<PageFeed> {
    const cdp = await page.context().newCDPSession(page);
    const feed = new PageFeed(page, cdp);
    cdp.on("Page.screencastFrame", (frame) => {
      const { deviceWidth, deviceHeight } = frame.metadata;
      if (deviceWidth > 0 && deviceHeight > 0) feed.size = { width: deviceWidth, height: deviceHeight };
      void show(Buffer.from(frame.data, "base64")).then(() => feed.send("Page.screencastFrameAck", { sessionId: frame.sessionId }));
    });
    await cdp.send("Page.enable");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    cdp.on("Page.frameStartedLoading", (e) => { if (e.frameId === frameTree.frame.id) feed.loading = true; });
    cdp.on("Page.frameStoppedLoading", (e) => { if (e.frameId === frameTree.frame.id) feed.loading = false; });
    await cdp.send("Page.startScreencast", PICTURE);
    return feed;
  }

  /** Read from the browser, not the page: a page stopped on a dialog answers nothing. */
  async nav(): Promise<PageNav> {
    const { currentIndex, entries } = await this.cdp.send("Page.getNavigationHistory");
    const at = entries[currentIndex];
    return {
      url: at?.url ?? this.page.url(), title: at?.title ?? "",
      canGoBack: currentIndex > 0, canGoForward: currentIndex < entries.length - 1, loading: this.loading,
    };
  }

  /** Back or forward one page, as the toolbar's arrows do. */
  async step(by: -1 | 1): Promise<void> {
    const { currentIndex, entries } = await this.cdp.send("Page.getNavigationHistory");
    const to = entries[currentIndex + by];
    if (to) await this.cdp.send("Page.navigateToHistoryEntry", { entryId: to.id });
  }

  async reload(): Promise<void> { await this.cdp.send("Page.reload"); }
  async stopLoading(): Promise<void> { await this.cdp.send("Page.stopLoading"); }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.cdp.detach().catch(() => { /* the page is gone, and its session with it */ });
  }

  private async send(method: "Page.screencastFrameAck", params: { sessionId: number }): Promise<void> {
    if (!this.closed) await this.cdp.send(method, params).catch(() => { /* closed meanwhile */ });
  }
}
