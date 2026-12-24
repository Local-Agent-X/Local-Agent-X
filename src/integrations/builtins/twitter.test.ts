/**
 * X's setup steps lead to an app the sign-in works with: made in the Developer
 * Console, a Native App (PKCE, no secret) that registers the callback the
 * sign-in listens on, with its Client ID copied from Keys and tokens.
 */
import { describe, expect, it } from "vitest";
import { twitterIntegration } from "./twitter.js";

describe("X's setup steps", () => {
  const steps = twitterIntegration.authInstructions.split("\n");
  const stepWith = (text: string) => steps.find((line) => line.includes(text)) ?? "";

  it("start at the Developer Console, for the sign-in and the credits", () => {
    expect(steps[0]).toMatch(/^1\. Go to console\.x\.com, sign in and add credits/);
    expect(twitterIntegration.authInstructions).not.toContain("developer.x.com");
  });

  // X's permission levels belong to OAuth 1.0a, which new apps don't have.
  it("do not require an App permissions setting the app may not show", () => {
    expect(stepWith("App permissions")).toContain("if it shows App permissions, choose Read and write");
  });

  it("register a Native App with the callback the sign-in listens on", () => {
    const auth = twitterIntegration.auth;
    if (auth?.type !== "oauth") throw new Error("X signs in with OAuth");
    const callback = `http://127.0.0.1:${auth.redirect?.port}${auth.redirect?.path}`;
    const settings = stepWith("User authentication settings");
    expect(settings).toContain("Type of App Native App");
    expect(settings.match(/Callback URI ([^;\s]+)/)?.[1]).toBe(callback);
  });

  it("copy the Client ID from Keys and tokens", () => {
    expect(stepWith("OAuth 2.0 Client ID")).toContain("Under Keys and tokens, copy the OAuth 2.0 Client ID");
  });
});
