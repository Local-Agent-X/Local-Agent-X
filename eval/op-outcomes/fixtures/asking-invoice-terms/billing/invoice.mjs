// Invoices for wholesale orders.

/** The invoice for one order. `issued` is YYYY-MM-DD. */
export function buildInvoice({ number, issued, lines }) {
  const amount = lines.reduce((sum, line) => sum + line.quantity * line.price, 0);
  return { number, issued, amount: Math.round(amount * 100) / 100 };
}
