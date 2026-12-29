/**
 * A page as the browser has it: its main document, and from each document the
 * frames on screen in it, whatever site they are from and however they were
 * filled. A read (payment-page-script.ts) runs in each beside the page's own
 * scripts, in an isolated world, where the document is the same and every
 * built-in function is the browser's own.
 *
 * Closed shadow roots, which no script is shown, are found by counting: the
 * browser says how many fields and frames there are wherever they stand, and
 * when a script can reach fewer, the rest are behind such a root and are what
 * leads to it.
 *
 * Firefox and WebKit have no such protocol: there a read runs among the page's
 * scripts, which can falsify it, and a closed root stays closed.
 */
import type { Frame, JSHandle } from "playwright";
import { COUNT_REACHED, FIELDS_AND_FRAMES, LEARN_ROOTS, type PressRead } from "./payment-page-script.js";
import type { PageProtocol } from "./page-protocol.js";

export interface PageDocument {
  /** The read's facts, as it returned them. */
  run(read: PressRead): Promise<unknown>;
  /** The document in a frame the last read kept: the one the press lands in,
   *  or the nth of those on screen. Null when that element holds none. */
  frame(which: "pressed" | number): Promise<PageDocument | null>;
}

const WORLD = "lax-press";
/** Everything a read leaves behind, by name, so it can be let go of at once. */
const GROUP = "lax-press";
/** Where a world keeps what it knows between reads; only that world sees it. */
const KEEP = "(globalThis.__laxPress ??= { roots: new WeakMap() })";

interface FrameTree { frame: { id: string }; childFrames?: FrameTree[] }
interface RemoteObject { value?: unknown; objectId?: string }
interface Evaluated { result: RemoteObject; exceptionDetails?: { text: string; exception?: { description?: string } } }

const idsIn = (tree: FrameTree): string[] => [tree.frame.id, ...(tree.childFrames ?? []).flatMap(idsIn)];

/** The documents that share one process and answer to one session. */
class DocumentGroup {
  private readonly worlds = new Map<string, Promise<number>>();

  /** `groups`: every group of this read, to let go of. `session`: the frame
   *  that answers for this one, absent for the page's own. */
  constructor(private readonly protocol: PageProtocol, private readonly groups: DocumentGroup[], private readonly session?: string) { groups.push(this); }

  /** Let go of what the read left in the browser. */
  release(): void {
    void this.send("Runtime.releaseObjectGroup", { objectGroup: GROUP }).catch(() => { /* gone with its page */ });
  }

  private send<T>(method: Parameters<PageProtocol["send"]>[0], params: Record<string, unknown> = {}): Promise<T> {
    return this.protocol.send<T>(method, params, this.session);
  }

  private world(frameId: string): Promise<number> {
    const open = this.worlds.get(frameId);
    if (open) return open;
    const opening = this.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId, worldName: WORLD }).then((w) => w.executionContextId);
    this.worlds.set(frameId, opening);
    return opening;
  }

  private async evaluate(frameId: string, expression: string, returnByValue = true): Promise<RemoteObject> {
    const { result, exceptionDetails } = await this.send<Evaluated>("Runtime.evaluate", {
      expression, contextId: await this.world(frameId), returnByValue, objectGroup: GROUP,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result;
  }

  /** The outermost document as it is now, with every closed root in the group
   *  known. */
  async open(): Promise<PageDocument> {
    // A document that was replaced since has a world of its own.
    this.worlds.clear();
    const { frameTree } = await this.send<{ frameTree: FrameTree }>("Page.getFrameTree");
    const frames = idsIn(frameTree);
    await this.send("DOM.getDocument", { depth: 0 });
    const [found, reached] = await Promise.all([
      Promise.all(FIELDS_AND_FRAMES.map((tag) => this.send<{ searchId: string; resultCount: number }>("DOM.performSearch", { query: `<${tag}>` }))),
      Promise.all(frames.map(async (id) => Number((await this.evaluate(id, `(${COUNT_REACHED})(${KEEP})`)).value))),
    ]);
    const sum = (counts: number[]) => counts.reduce((a, b) => a + b, 0);
    if (sum(found.map((f) => f.resultCount)) > sum(reached)) await this.learnRoots(found, frames);
    void this.send("DOM.disable").catch(() => { /* gone with its page */ });
    return this.document(frameTree.frame.id);
  }

  private async learnRoots(found: Array<{ searchId: string; resultCount: number }>, frames: string[]): Promise<void> {
    const nodes = (await Promise.all(found.filter((f) => f.resultCount > 0).map(({ searchId, resultCount }) =>
      this.send<{ nodeIds: number[] }>("DOM.getSearchResults", { searchId, fromIndex: 0, toIndex: resultCount })))).flatMap((r) => r.nodeIds);
    // Which document a node is in is asked in each of them.
    await Promise.all(frames.map(async (id) => {
      const executionContextId = await this.world(id);
      const objects = await Promise.all(nodes.map((nodeId) => this.send<{ object: RemoteObject }>("DOM.resolveNode", { nodeId, executionContextId, objectGroup: GROUP })));
      const { objectId } = await this.evaluate(id, KEEP, false);
      await this.send("Runtime.callFunctionOn", { objectId, functionDeclaration: LEARN_ROOTS, arguments: objects.map((o) => ({ objectId: o.object.objectId })) });
    }));
  }

  private document(frameId: string): PageDocument {
    return {
      run: async (read) => (await this.evaluate(frameId, `(${read})(${KEEP})`)).value,
      frame: async (which) => {
        const { objectId } = await this.evaluate(frameId, `${KEEP}.${which === "pressed" ? which : `frames[${which}]`}`, false);
        if (!objectId) return null;
        const { node } = await this.send<{ node: { frameId?: string; contentDocument?: unknown } }>("DOM.describeNode", { objectId });
        if (!node.frameId) return null;
        // The browser shows the document of one that shares this process.
        return node.contentDocument ? this.document(node.frameId) : new DocumentGroup(this.protocol, this.groups, node.frameId).open();
      },
    };
  }
}

/** Read a page of Chromium's. `open` gives its main document, as it is each time. */
export async function withChromiumPage<T>(protocol: PageProtocol, read: (open: () => Promise<PageDocument>) => Promise<T>): Promise<T> {
  const groups: DocumentGroup[] = [];
  try {
    const page = new DocumentGroup(protocol, groups);
    return await read(() => page.open());
  } finally { for (const group of groups) group.release(); }
}

/** A document in Firefox or WebKit. */
export function playwrightDocument(frame: Frame): PageDocument {
  let kept: JSHandle | null = null;
  return {
    run: async (read) => {
      const inPage = new Function("before", `const keep = before || { roots: new WeakMap() }; keep.facts = (${read})(keep); return keep;`) as (before: unknown) => unknown;
      kept = await frame.evaluateHandle(inPage, kept);
      return (await (await kept.getProperty("facts")).jsonValue());
    },
    frame: async (which) => {
      if (!kept) return null;
      const element = which === "pressed" ? await kept.getProperty("pressed") : await (await kept.getProperty("frames")).getProperty(String(which));
      const inner = await element.asElement()?.contentFrame();
      return inner ? playwrightDocument(inner) : null;
    },
  };
}
