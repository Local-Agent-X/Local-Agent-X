/**
 * What the scenario driver can see of a page: its visible text and its
 * controls, inside open shadow roots too.
 *
 * The driver read `body.innerText` and `querySelectorAll("input, textarea,
 * select, button")`, and neither reaches into a shadow root. Shop Helper's chat
 * widget is a Shadow DOM panel, as its spec requires: the planner never saw the
 * widget's fields and the judge never saw its answers, so five scenarios of an
 * app that answered scored 3 to 6 out of 10 and the build's lead set the chunk
 * aside (2026-11-29). Playwright's clicks and fills already reach into open
 * shadow roots; only the reading was blind.
 *
 * A shadow root whose host takes no space on the page (hidden, or a closed
 * panel) is skipped: an element's innerText is its full textContent when it is
 * not rendered, and the judge would read a hidden panel as shown.
 */
import type { Page } from "playwright";

export interface PageReading {
  /** The light DOM's text, then each visible shadow root's, marked with its host. */
  text: string;
  /** One line per control: tag, name, type and its label or value. */
  controls: string[];
}

/** How many controls the planner is shown. */
const MAX_CONTROLS = 60;

export async function readVisiblePage(page: Pick<Page, "$$eval">): Promise<PageReading> {
  return page.$$eval("body", (bodies, maxControls) => {
    // Browser-side types, kept to what is read: the Node build has no DOM lib.
    interface El {
      tagName: string;
      shadowRoot: Root | null;
      innerText?: string;
      children: ArrayLike<El>;
      name?: string; type?: string; placeholder?: string; value?: string;
      getAttribute(name: string): string | null;
      getClientRects(): { length: number };
    }
    interface Root { children: ArrayLike<El>; querySelectorAll(selectors: string): ArrayLike<El> }
    const body = bodies[0] as unknown as El & Root;
    if (!body) return { text: "", controls: [] };

    const roots: Array<{ host: string; root: Root }> = [];
    const findRoots = (scope: Root): void => {
      for (const el of Array.from(scope.querySelectorAll("*"))) {
        if (!el.shadowRoot || el.getClientRects().length === 0) continue;
        roots.push({ host: el.tagName.toLowerCase(), root: el.shadowRoot });
        findRoots(el.shadowRoot);
      }
    };
    findRoots(body);

    const parts = [body.innerText ?? ""];
    for (const { host, root } of roots) {
      const shown = Array.from(root.children)
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => el.innerText ?? "")
        .join("\n")
        .trim();
      if (shown) parts.push(`[inside <${host}>]\n${shown}`);
    }

    const controls: string[] = [];
    for (const scope of [body as Root, ...roots.map((r) => r.root)]) {
      for (const el of Array.from(scope.querySelectorAll("input, textarea, select, button"))) {
        if (controls.length >= (maxControls as number)) break;
        const label = el.getAttribute("aria-label") || el.innerText || el.placeholder || el.value || "";
        controls.push(`${el.tagName.toLowerCase()}[name=${el.name || ""},type=${el.type || ""},text=${label.slice(0, 40)}]`);
      }
    }
    return { text: parts.join("\n"), controls };
  }, MAX_CONTROLS).catch(() => ({ text: "", controls: [] }));
}
