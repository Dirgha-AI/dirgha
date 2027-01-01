import { formatAmount } from "./money.ts";

export interface LineItem {
  label: string;
  cents: number;
}

export function renderInvoice(items: LineItem[]): string {
  const rows = items.map((item) => `${item.label}: ${formatAmount(item.cents)}`);
  const total = items.reduce((sum, item) => sum + item.cents, 0);
  rows.push(`Total: ${formatAmount(total)}`);
  return rows.join("\n");
}
