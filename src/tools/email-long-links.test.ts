import { describe, expect, it } from "vitest";
import { shortenLongLinks } from "./email-body-render.js";

const TRACKER = `https://click.mail.example.com/?qs=${"a1b2c3".repeat(100)}`;

describe("shortenLongLinks", () => {
  it("cuts a tracking link, keeping its whole site and the text around it", () => {
    const { text, shortened } = shortenLongLinks(`View your trip (${TRACKER}) now`);
    expect(shortened).toBe(1);
    expect(text).toMatch(/^View your trip \(https:\/\/click\.mail\.example\.com\/.*…\[link cut\]\) now$/);
    expect(text.length).toBeLessThan(120);
  });
  it("leaves an ordinary link whole", () => {
    const body = "See https://example.com/orders/12345?ref=email today";
    expect(shortenLongLinks(body)).toEqual({ text: body, shortened: 0 });
  });
  it("never hides any of the site, however long it is", () => {
    const site = `https://${"paypal.com.".repeat(8)}evil.example`;
    expect(shortenLongLinks(`${site}/${"x".repeat(200)}`).text).toContain(site);
  });
});
