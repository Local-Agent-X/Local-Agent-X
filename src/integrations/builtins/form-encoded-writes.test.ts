// http_request sends a string body exactly as written, and the agent is shown
// an endpoint's description but not its params. So a form-encoded write's
// description has to show an already encoded body: a raw + reaches the service
// as a space, and a raw & ends the value there.
import { describe, it, expect } from "vitest";
import { BUILTIN_INTEGRATIONS } from "./index.js";
import { twilioIntegration } from "./send-tools.js";

const formWrites = BUILTIN_INTEGRATIONS.flatMap((d) =>
  d.endpoints
    .filter((e) => /urlencoded|form[- ]encoded/i.test(e.description))
    .map((e) => [`${d.id} ${e.name}`, e.description] as const));

/** The example body a description shows: name=value, joined by &. */
const exampleBody = (description: string): string => description.match(/\b\w+=\S*/)?.[0] ?? "";

describe("every endpoint that takes a form-encoded body", () => {
  it("includes Twilio's Send Message", () => {
    expect(formWrites.map(([name]) => name)).toContain("twilio Send Message");
  });

  it.each(formWrites)("%s says to percent-encode and shows an encoded example", (_name, description) => {
    expect(description).toMatch(/percent-encode/i);
    const body = exampleBody(description);
    expect(body).not.toBe("");
    for (const pair of body.split("&")) {
      const value = pair.slice(pair.indexOf("=") + 1);
      expect(value, pair).toBe(encodeURIComponent(decodeURIComponent(value)));
    }
  });
});

describe("Twilio's Send Message example", () => {
  it("decodes as a form to E.164 numbers and the whole text", () => {
    const send = twilioIntegration.endpoints.find((e) => e.name === "Send Message")!;
    const form = new URLSearchParams(exampleBody(send.description));
    expect([...form.keys()]).toEqual(["To", "From", "Body"]);
    expect(form.get("To")).toMatch(/^\+\d{11}$/);
    expect(form.get("From")).toMatch(/^\+\d{11}$/);
    expect(form.get("Body")).toBe("Salt & pepper");
  });
});
