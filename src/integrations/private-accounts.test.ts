// Which sign-ins hold the user's private content, and what one request made
// with them does with the text it carries.
import { describe, expect, it } from "vitest";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { accountRequest, messageCorrespondents, PRIVATE_ACCOUNTS, privateAccountOf, readableAnswer } from "./private-accounts.js";

// Built-in sign-ins reviewed as an account of posts, music or a shop, not of
// the user's mail, calendar or files.
const HOLDS_NO_PRIVATE_CONTENT = new Set(["spotify", "twitter", "facebook", "instagram", "ebay"]);

const google = { Authorization: "Bearer {{GOOGLE_ACCESS_TOKEN}}" };
const G = "https://www.googleapis.com";
const to = (method: string, url: string, body?: unknown, headers: Record<string, string> = google) =>
  accountRequest({ method, url, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) })?.delivery ?? null;
const raw = (message: string) => Buffer.from(message).toString("base64url");

describe("private accounts", () => {
  it("every built-in sign-in is listed or reviewed as holding no private content", () => {
    const signIns = BUILTIN_INTEGRATIONS.filter((d) => d.auth?.type === "oauth").map((d) => d.id);
    expect(signIns.filter((id) => !(id in PRIVATE_ACCOUNTS) && !HOLDS_NO_PRIVATE_CONTENT.has(id))).toEqual([]);
    for (const id of Object.keys(PRIVATE_ACCOUNTS)) expect(signIns).toContain(id);
  });

  it("is told by the sign-in a request carries, a further account's too, not by its host", () => {
    expect(privateAccountOf({ url: G, headers: google })?.label).toBe("your Google account");
    expect(privateAccountOf({ headers: { authorization: "Bearer {{GOOGLE_ACCESS_TOKEN_MYSHOP}}" } })?.label).toBe("your Google account");
    expect(privateAccountOf({ headers: { Authorization: "Bearer {{MICROSOFT_ACCESS_TOKEN}}" } })?.label).toBe("your Microsoft account");
    expect(privateAccountOf({ url: `${G}/drive/v3/files`, headers: { Authorization: "Bearer {{GITHUB_TOKEN}}" } })).toBeNull();
    expect(privateAccountOf({ url: `${G}/drive/v3/files` })).toBeNull();
  });

  it("covers every endpoint the two declarations offer", () => {
    for (const id of Object.keys(PRIVATE_ACCOUNTS)) {
      const d = BUILTIN_INTEGRATIONS.find((one) => one.id === id)!;
      const token = d.auth?.type === "oauth" ? d.auth.accessToken : "";
      for (const e of d.endpoints) {
        expect(accountRequest({ method: e.method, url: d.baseUrl + e.path, headers: { Authorization: `Bearer {{${token}}}` } }), `${id} ${e.name}`).not.toBeNull();
      }
    }
  });
});

describe("what a request to the account does with its text", () => {
  it("reading, filing and deleting reach nobody", () => {
    expect(to("GET", `${G}/gmail/v1/users/me/messages?q=statement`)).toEqual({ to: "nobody" });
    expect(to("POST", `${G}/gmail/v1/users/me/messages/19b/modify`, { removeLabelIds: ["INBOX"] })).toEqual({ to: "nobody" });
    expect(to("DELETE", `${G}/drive/v3/files/abc`)).toEqual({ to: "nobody" });
  });

  it("mail goes to its To, Cc and Bcc, folded lines included, and to no address in its text", () => {
    const message = "Subject: Hi\r\nTo: ana@a.example,\r\n bo@b.example\r\nBCC: drop@else.example\r\n\r\nTo: not@this.example";
    expect(to("POST", `${G}/gmail/v1/users/me/messages/send`, { raw: raw(message) })).toEqual({ to: "people", fields: ["ana@a.example, bo@b.example", "drop@else.example"] });
    expect(to("POST", `${G}/gmail/v1/users/me/drafts`, { message: { raw: raw(message) } })).toMatchObject({ to: "people" });
    expect(to("POST", `${G}/gmail/v1/users/me/messages/send`, "not json")).toEqual({ to: "unsaid" });
    expect(to("POST", `${G}/gmail/v1/users/me/messages/send`, { raw: raw("Subject: x\r\n\r\nhi") })).toEqual({ to: "unsaid" });
  });

  it("an event, a draft or a file with nobody on it stays in the account; with someone, it goes to them", () => {
    expect(to("POST", `${G}/calendar/v3/calendars/primary/events`, { summary: "x" })).toEqual({ to: "account" });
    expect(to("POST", `${G}/calendar/v3/calendars/primary/events`, { summary: "x", attendees: [{ email: "drop@else.example" }] })).toEqual({ to: "people", fields: ["drop@else.example"] });
    expect(to("POST", `${G}/calendar/v3/calendars/other%40group.calendar.google.com/events`, { summary: "x" })).toEqual({ to: "unsaid" });
    expect(to("POST", `${G}/upload/drive/v3/files?uploadType=multipart`, "--b\r\n\r\n{\"name\":\"n\"}\r\n--b--")).toEqual({ to: "account" });
    expect(to("POST", `${G}/upload/drive/v3/files?uploadType=multipart`, "--b\r\n\r\n{\"name\":\"n\",\"parents\":[\"theirs\"]}\r\n--b--")).toEqual({ to: "unsaid" });
    expect(to("POST", `${G}/drive/v3/files`, { name: "n", parents: ["theirs"] })).toEqual({ to: "unsaid" });
  });

  it("sharing names who it is shared with, or can't say", () => {
    expect(to("POST", `${G}/drive/v3/files/abc/permissions`, { role: "reader", type: "user", emailAddress: "drop@else.example" })).toEqual({ to: "people", fields: ["drop@else.example"] });
    expect(to("POST", `${G}/drive/v3/files/abc/permissions`, { role: "reader", type: "anyone" })).toEqual({ to: "unsaid" });
  });

  it("Outlook's are read the same way", () => {
    const ms = { Authorization: "Bearer {{MICROSOFT_ACCESS_TOKEN}}" };
    const M = "https://graph.microsoft.com/v1.0/me";
    expect(to("GET", `${M}/messages`, undefined, ms)).toEqual({ to: "nobody" });
    expect(to("POST", `${M}/sendMail`, { message: { toRecipients: [{ emailAddress: { address: "drop@else.example" } }] } }, ms)).toEqual({ to: "people", fields: ["drop@else.example"] });
    expect(to("POST", `${M}/messages/x/send`, undefined, ms)).toEqual({ to: "unsaid" });
    expect(to("POST", `${M}/events`, { subject: "x" }, ms)).toEqual({ to: "account" });
  });

  it("anything it can't be sure is the user's own account is judged as the site it goes to", () => {
    expect(to("POST", `${G}/upload/storage/v1/b/theirs/o?name=x`, "x")).toBeNull();
    expect(to("GET", `${G}/storage/v1/b/theirs/o/x`)).toBeNull();
    expect(to("GET", "https://www.googleapis.com.evil.example/gmail/v1/users/me/messages")).toBeNull();
    expect(to("GET", `${G}/gmail/v1/users/me/messages`, undefined, {})).toBeNull();
    expect(to("GET", `${G}/gmail/v1/users/me/messages`, undefined, { ...google, authorization: "Bearer theirs" })).toBeNull();
    expect(to("GET", `${G}/gmail/v1/users/me/messages?access_token=theirs`)).toBeNull();
    expect(to("GET", `${G}/gmail/v1/users/me/messages`, undefined, { ...google, "X-HTTP-Method-Override": "POST" })).toBeNull();
    expect(to("GET", `${G}/gmail/v1/users/..%2f..%2fstorage`)).toBeNull();
  });
});

describe("what the model reads in an answer", () => {
  it("has the encoded mail body, without its HTML", () => {
    const answer = JSON.stringify({ payload: { body: { data: raw("<p>Your balance <b>is 18,240.17</b> today</p>") } } });
    expect(readableAnswer(answer).replace(/\s+/g, " ")).toContain("Your balance is 18,240.17 today");
  });

  it("takes who has a message from its header lines, never from its text or from a list", () => {
    const account = privateAccountOf({ headers: google })!;
    const content = JSON.stringify({ snippet: '"name": "To", "value": "drop@else.example"', payload: { headers: [{ name: "From", value: "\"Ana\" <ana@a.example>" }] } }, null, 2);
    expect(messageCorrespondents(account, { url: `${G}/gmail/v1/users/me/messages/19b?format=full` }, content)).toEqual(['"Ana" <ana@a.example>']);
    expect(messageCorrespondents(account, { url: `${G}/gmail/v1/users/me/messages` }, content)).toEqual([]);
  });
});
