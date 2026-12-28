// One list of the companies whose hosts move money, read by the page check,
// the browser's money gate and the API gate. A host the browser treats as a
// financial page and the list disagreeing is the drift this pins.
import { describe, expect, it } from "vitest";
import { PAYMENT_HOSTS, paymentCompanyOf, paymentCompanyOfUrl } from "./payment-companies.js";
import { classifySensitivePage } from "../browser/sensitive-pages.js";

describe("paymentCompanyOf", () => {
  it("names the company for its host, any subdomain, any case and a trailing dot", () => {
    expect(paymentCompanyOf("stripe.com")).toBe("Stripe");
    expect(paymentCompanyOf("API.Stripe.com")).toBe("Stripe");
    expect(paymentCompanyOf("api-m.sandbox.paypal.com.")).toBe("PayPal");
    expect(paymentCompanyOfUrl("https://checkout.stripe.com/c/pay/cs_live_1")).toBe("Stripe");
  });

  it("takes a host that calls itself a bank as one", () => {
    expect(paymentCompanyOf("bank.example.com")).toBe("bank.example.com");
    expect(paymentCompanyOf("online.banking.example.co.uk")).toBe("online.banking.example.co.uk");
  });

  it("is not fooled by a lookalike, and claims nothing about a host it does not know", () => {
    for (const host of ["notstripe.com", "stripe.com.evil.example", "stripe-com.example", "riverbank.org", "shop.example.com", "pay.example.com", "square.site", "acme.square.site", "amazon.com", "google.com", ""]) {
      expect(paymentCompanyOf(host), host).toBeNull();
    }
    expect(paymentCompanyOfUrl("not a url")).toBeNull();
  });
});

it("a page on every listed host is a financial page to the browser", () => {
  expect(PAYMENT_HOSTS.length).toBeGreaterThan(20);
  for (const host of PAYMENT_HOSTS) expect(classifySensitivePage(`https://${host}/x`)?.category, host).toBe("financial account");
});
