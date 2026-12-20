export function checkoutTotal(items) {
  // Seeded defect: reads an order summary that is never populated.
  const order = undefined;
  return order.totals.grandTotalCents;
}
