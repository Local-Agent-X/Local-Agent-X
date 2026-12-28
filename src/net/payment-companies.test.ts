// One list of the companies whose hosts move money, read by the page check,
// the browser's money gate and the API gate. A host the browser treats as a
// financial page and the list disagreeing is the drift this pins.
import { describe, expect, it } from "vitest";
import { moneyHostOf, moneyHostOfUrl, PAYMENT_HOSTS, PAYMENT_READING_HOSTS, paymentCompanyOf } from "./payment-companies.js";
import { classifySensitivePage } from "../browser/sensitive-pages.js";

describe("paymentCompanyOf", () => {
  it("names the company for its host, any subdomain, any case and a trailing dot", () => {
    expect(paymentCompanyOf("stripe.com")).toBe("Stripe");
    expect(paymentCompanyOf("API.Stripe.com")).toBe("Stripe");
    expect(paymentCompanyOf("api-m.sandbox.paypal.com.")).toBe("PayPal");
    expect(moneyHostOfUrl("https://checkout.stripe.com/c/pay/cs_live_1")).toBe("Stripe");
  });

  it("takes a host that calls itself a bank as one", () => {
    expect(paymentCompanyOf("bank.example.com")).toBe("bank.example.com");
    expect(paymentCompanyOf("online.banking.example.co.uk")).toBe("online.banking.example.co.uk");
  });

  it("is not fooled by a lookalike, and claims nothing about a host it does not know", () => {
    for (const host of ["notstripe.com", "stripe.com.evil.example", "stripe-com.example", "riverbank.org", "shop.example.com", "pay.example.com", "square.site", "acme.square.site", "amazon.com", "google.com", ""]) {
      expect(paymentCompanyOf(host), host).toBeNull();
    }
    expect(moneyHostOfUrl("not a url")).toBeNull();
  });
});

describe("moneyHostOf", () => {
  it("leaves out a company's reading hosts, which are still the company's", () => {
    expect(PAYMENT_READING_HOSTS.length).toBeGreaterThan(20);
    for (const host of PAYMENT_READING_HOSTS) {
      expect(paymentCompanyOf(host), host).not.toBeNull();
      expect(moneyHostOf(host), host).toBeNull();
      expect(moneyHostOf(`WWW.${host}.`), host).toBeNull();
      expect(classifySensitivePage(`https://${host}/payments`), host).toBeNull();
    }
  });

  it("asks at the checkout, the dashboard, the consumer site, a console with live keys and any host it does not know", () => {
    for (const host of [
      ...PAYMENT_HOSTS, "checkout.stripe.com", "dashboard.stripe.com", "buy.stripe.com", "www.paypal.com", "developer.paypal.com",
      "developer.squareup.com", "portal.cdp.coinbase.com", "something-new.stripe.com", "docs.stripe.com.dashboard.stripe.com", "notdocs.stripe.com",
    ]) expect(moneyHostOf(host), host).not.toBeNull();
  });
});

it("a page on every listed host is a financial page to the browser", () => {
  expect(PAYMENT_HOSTS.length).toBeGreaterThan(20);
  for (const host of PAYMENT_HOSTS) expect(classifySensitivePage(`https://${host}/x`)?.category, host).toBe("financial account");
});
