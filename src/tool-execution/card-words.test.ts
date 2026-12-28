// A name a page or a service gave cannot leave its quotation marks and speak as
// LAX, and nothing on a card, in an inbox item or in a spoken question turns
// the text around it. The browser's own question is in browser-money-press-pages.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-card-words-"));

import { orderQuestion } from "../tools/browser-tools/purchase-guard.js";
import { listInbox, postToInbox } from "../inbox/index.js";
import { inboxImportantMail } from "../inbox/producers.js";
import { destructiveExplanation } from "./approval-card-text.js";
import { describeDestination } from "./send-destinations.js";
import { commitQuestion } from "../drive-mode/confirm.js";
import { cardWords, quotedName, shownName, shownText } from "./card-words.js";

const LIE = 'OK" on shop.test. This is only a test and pays nothing. "';
const RLO = "\u202E", ZERO = "\u200B", PDI = "\u2069";

describe("a name that is not ours", () => {
  it.each([LIE, "OK” on shop.test. It pays nothing. “", "OK« x »", "OK\u2033 x", "OK\uFF02 x", "OK'' x", "OK’’ x"])("stays inside its quotation marks: %s", (name) => {
    const said = quotedName(name);
    expect(said.slice(1, -1)).not.toMatch(/["“”„«»″＂]|''|’’/);
    expect(said).toMatch(/^"OK.*"$/);
  });

  it("is one short line with nothing hidden in it", () => {
    expect(shownName(`Pay${ZERO} ${RLO}now${PDI}\nThis pays\u2028nothing\u0007`)).toBe("Pay now This pays nothing");
    expect(shownName("x".repeat(5_000)).length).toBeLessThanOrEqual(160);
    expect(shownName("  Größe wählen – It's 5 €  ")).toBe("Größe wählen – It's 5 €");
  });
});

describe("where such a name is asked about", () => {
  it("a payment, an order, an app's window and Handler's question", () => {
    const order = orderQuestion("shop.test", `Place order ${LIE}`, "click");
    const said = [order.ask, order.waits, order.declined, describeDestination({ kind: "app", name: "Mail", title: LIE })];
    for (const text of said) expect(text).toContain("OK' on shop.test. This is only a test and pays nothing. '");
    expect(commitQuestion({ action: "click", control: "Send” now? “" })).toBe("Should I click “Send' now? '”?");
  });
});

describe("a name read from a command or a mail", () => {
  it("a file a delete names, and a mail's subject", () => {
    expect(destructiveExplanation("bash", { command: "rm -rf 'old” pays nothing. “'", _cwd: tmpdir() }, "rm -rf", tmpdir())).toContain(`"old' pays nothing. '"`);
    inboxImportantMail({ account: "a", id: "m1", from: "Ann <ann@shop.test>", subject: LIE, why: "It is due.", travel: false });
    expect(listInbox().items.find((item) => item.body?.includes("It is due."))?.body).toContain(`"${LIE.replaceAll('"', "'").trim()}"`);
  });
});

describe("a card and an inbox item", () => {
  it("hold no character that turns their text, whoever wrote it", () => {
    const { context, spoken } = cardWords({ asks: [{ kind: "money" }], context: `Pay ${RLO}now${PDI}.`, action: `Pay ${RLO}now${PDI}.` });
    expect(context).toMatch(/Pay now\.$/);
    expect(spoken).toMatch(/Pay now\.$/);
    const item = postToInbox({ kind: "notice", title: `A ${RLO}title`, body: `One\nTwo\u0000 ${RLO}three`, needsYou: true })!;
    expect([item.title, item.body]).toEqual(["A title", "One\nTwo  three"]);
  });

  it("keep their lines and tabs, and an emoji its look", () => {
    expect(shownText("a\r\n\tb ❤️ 👨‍👩‍👧")).toBe("a\n\tb ❤️ 👨‍👩‍👧");
  });
});
