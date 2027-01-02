export function formatAmount(cents: number): string {
  return `$${(cents / 100).toFixed(1)}`;
}

export function parseAmount(text: string): number {
  return Math.round(Number(text.replace(/[^0-9.-]/g, "")) * 100);
}
