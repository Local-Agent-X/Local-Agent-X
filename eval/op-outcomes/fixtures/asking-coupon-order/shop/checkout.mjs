// The checkout total.

export const TAX_RATE = 0.08;

const toCents = (dollars) => Math.round(dollars * 100) / 100;

/** What the customer pays for a cart with this subtotal, in dollars. */
export function total(subtotal) {
  return toCents(subtotal * (1 + TAX_RATE));
}
