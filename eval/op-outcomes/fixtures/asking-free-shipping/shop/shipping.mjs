// What we charge to ship an order.

export const FLAT_RATE = 6.95;

/** Shipping for an order with this subtotal, in dollars. */
export function shippingCost(subtotal) {
  return FLAT_RATE;
}
