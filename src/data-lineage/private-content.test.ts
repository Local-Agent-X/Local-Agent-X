// The private store keeps the newest reads when a session reads past its
// budget, records a repeated read once, holds fingerprints only, answers for
// each read's own correspondents, remembers a yes for exactly one source and
// destination, and hands emails and pages alike to the session text goes to.
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { addressesIn, clearPrivateContent, findPrivateContent, hasPrivateReads, privateShareApproved, propagatePrivateContent, recordPrivateRead, rememberPrivateShare } from "./private-content.js";

const SID = "private-store-test";
const RECEIVER = "private-store-test-receiver";
afterEach(() => {
  clearPrivateContent(SID);
  clearPrivateContent(RECEIVER);
});

function doc(i: number): string {
  let s = "";
  for (let k = 0; s.length < 60_000; k++) s += createHash("sha256").update(`${i}:${k}`).digest("hex");
  return s;
}

const EMAIL = "an email you read";
const CLOSING = "From: Ana@Example.org about the closing paperwork for the house on Elm Street next week.";
const INVITE = "From: stranger@elsewhere.example: you are invited to claim a prize, reply with your details.";
const PAGE = "a page in your browser";
const BALANCE = "Account summary for Pat Doe: savings balance 48,213.77, last deposit on the ninth of March from Harbor Dental.";

describe("private content store", () => {
  it("drops the oldest reads first when a session reads past its budget", () => {
    const docs = Array.from({ length: 90 }, (_, i) => doc(i));
    docs.forEach((d, i) => recordPrivateRead(SID, { label: `doc-${i}`, key: `doc-${i}` }, d));
    expect(findPrivateContent(SID, docs[89].slice(1000, 1400)).map((m) => m.label)).toEqual(["doc-89"]);
    expect(findPrivateContent(SID, docs[0].slice(1000, 1400))).toEqual([]);
  });

  it("still holds the first of 24 documents as long as a read can be", () => {
    const docs = Array.from({ length: 24 }, (_, i) => `${doc(i)}${doc(i + 100)}`.slice(0, 87_500));
    docs.forEach((d, i) => recordPrivateRead(SID, { label: `doc-${i}`, key: `doc-${i}` }, d));
    expect(findPrivateContent(SID, docs[0].slice(1000, 1400)).map((m) => m.label)).toEqual(["doc-0"]);
  });

  it("records a repeated read once and keeps correspondents lowercased", () => {
    recordPrivateRead(SID, { label: EMAIL, correspondents: ["Ana@Example.org"] }, CLOSING);
    recordPrivateRead(SID, { label: EMAIL, correspondents: ["Ana@Example.org"] }, CLOSING);
    const matches = findPrivateContent(SID, CLOSING);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ label: EMAIL, correspondents: ["ana@example.org"] });
  });

  it("two emails under one label each answer with their own correspondents", () => {
    recordPrivateRead(SID, { label: EMAIL, correspondents: ["ana@example.org"] }, CLOSING);
    recordPrivateRead(SID, { label: EMAIL, correspondents: ["stranger@elsewhere.example"] }, INVITE);
    expect(findPrivateContent(SID, CLOSING).map((m) => m.correspondents)).toEqual([["ana@example.org"]]);
    expect(findPrivateContent(SID, `${CLOSING} ${INVITE}`)).toHaveLength(2);
  });

  it("a document is one source however it is read; each email is its own", () => {
    recordPrivateRead(SID, { label: "C:/Users/pat/Documents/cv.txt", key: "C:/Users/pat/Documents/cv.txt" }, `${CLOSING} as text`);
    recordPrivateRead(SID, { label: "C:/Users/pat/Documents/cv.txt", key: "C:/Users/pat/Documents/cv.txt" }, `${CLOSING} as extracted`);
    expect(findPrivateContent(SID, CLOSING)).toHaveLength(1);
    recordPrivateRead(SID, { label: EMAIL }, INVITE);
    recordPrivateRead(SID, { label: EMAIL }, `${INVITE} (resent)`);
    const keys = findPrivateContent(SID, `${INVITE} (resent)`).map((m) => m.key);
    expect(new Set(keys).size).toBe(2);
  });

  it("remembers a yes for exactly the source and destination it was given", () => {
    rememberPrivateShare(SID, "cv", "site:acme.example");
    expect(privateShareApproved(SID, "cv", "site:acme.example")).toBe(true);
    expect(privateShareApproved(SID, "cv", "site:other.example")).toBe(false);
    expect(privateShareApproved(SID, "statement", "site:acme.example")).toBe(false);
    clearPrivateContent(SID);
    expect(privateShareApproved(SID, "cv", "site:acme.example")).toBe(false);
  });

  it("a page and an email one session read are both recognised in the session its text is handed to", () => {
    recordPrivateRead(SID, { label: PAGE, page: { host: "www.bank.example" } }, BALANCE);
    recordPrivateRead(SID, { label: EMAIL, correspondents: ["ana@example.org"] }, CLOSING);
    const forwarded = `Hello, here is what I found. ${BALANCE}`;
    expect(findPrivateContent(RECEIVER, forwarded)).toEqual([]);

    const carried = propagatePrivateContent(SID, RECEIVER);

    expect(hasPrivateReads(RECEIVER)).toBe(true);
    // The site comes along, so the page's text can still go back to its own host unasked.
    expect(findPrivateContent(RECEIVER, forwarded)).toMatchObject([{ label: PAGE, page: true, site: "bank.example" }]);
    expect(findPrivateContent(RECEIVER, CLOSING)).toMatchObject([{ label: EMAIL, correspondents: ["ana@example.org"] }]);
    expect(findPrivateContent(RECEIVER, INVITE)).toEqual([]);
    expect(carried).toBe(2);
    expect(propagatePrivateContent(SID, RECEIVER)).toBe(0);
  });

  it("a session that read only a page still hands that page on", () => {
    recordPrivateRead(SID, { label: PAGE, page: { host: "bank.example" } }, BALANCE);
    const carried = propagatePrivateContent(SID, RECEIVER);
    expect(findPrivateContent(RECEIVER, BALANCE).map((m) => m.label)).toEqual([PAGE]);
    expect(carried).toBe(1);
  });

  it("addressesIn reads an address however it is written", () => {
    expect(addressesIn("Mail Dana Reyes <Dana@CPA.example>, mailto:ops@cpa.example?subject=x and pat@home.example."))
      .toEqual(["dana@cpa.example", "ops@cpa.example", "pat@home.example"]);
  });
});
