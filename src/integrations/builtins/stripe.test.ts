// Stripe's setup steps have to lead to a read-only restricted key through the
// screens Stripe shows. Its one create button makes a full-access key too, so
// the steps also have to say which choice not to take.
import { describe, it, expect } from "vitest";
import { stripeIntegration } from "./commerce.js";

const steps = stripeIntegration.authInstructions.split("\n");
const stepWith = (text: string) => steps.findIndex((s) => s.includes(text));

/** The permission each endpoint's GET needs, as the steps name it. */
const READ_PERMISSION: Record<string, string> = {
  "/balance": "Balance",
  "/balance_transactions": "Balance",
  "/charges": "Charges and Refunds",
  "/payment_intents": "PaymentIntents",
  "/customers": "Customers",
  "/invoices": "Invoices",
  "/payouts": "Payouts",
};

describe("Stripe's setup steps", () => {
  it("name the button and screens Stripe shows, in the order it shows them", () => {
    expect(stripeIntegration.authInstructions).not.toMatch(/create restricted key/i);
    const order = ["dashboard.stripe.com/apikeys", "Create secret key", "Choose how you'll use this key", "Assign permissions to your key", "Name and review your key"].map(stepWith);
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(stepWith("Create key,")).toBeGreaterThanOrEqual(stepWith("Name and review your key"));
  });

  it("choose custom permissions and refuse both full-access choices, so the key is a restricted one", () => {
    const assign = steps[stepWith("Assign permissions to your key")] ?? "";
    expect(assign).toContain("choose custom permissions");
    expect(assign).toMatch(/not either full access option/);
    expect(stripeIntegration.authInstructions).toContain("rk_live_");
    expect(stripeIntegration.authInstructions).toMatch(/sk_[^\n]*don't paste it/);
  });

  it("set Read, and only Read, on every permission the endpoints need", () => {
    const grant = steps[stepWith("Set Read on")] ?? "";
    for (const e of stripeIntegration.endpoints) {
      expect(READ_PERMISSION[e.path], `${e.path} has no permission listed here`).toBeDefined();
      expect(grant, e.path).toMatch(new RegExp(`\\b${READ_PERMISSION[e.path]}\\b`));
    }
    expect(grant).toContain("leave everything else at None");
    expect(stripeIntegration.authInstructions).not.toMatch(/\bWrite\b/);
  });
});
