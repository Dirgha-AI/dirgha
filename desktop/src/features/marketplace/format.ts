/**
 * Display formatting for marketplace values.
 *
 * Money is carried as exact decimal strings in minor units. Formatting works
 * on the string digits (never floating point) so a large amount cannot round.
 */

export interface MoneyLike {
  amountMinor: string;
  currency: string;
}

const CENTS_CURRENCIES: Record<string, { code: string; symbol: string }> = {
  usd_cents: { code: "USD", symbol: "$" },
  eur_cents: { code: "EUR", symbol: "€" },
  gbp_cents: { code: "GBP", symbol: "£" },
  inr_paise: { code: "INR", symbol: "₹" },
};

export function formatMoney(money: MoneyLike | null | undefined): string {
  if (!money) return "—";
  const raw = String(money.amountMinor ?? "").trim();
  const currency = String(money.currency ?? "").trim();
  const match = /^(-?)(\d+)$/.exec(raw);
  if (!match) return `${raw || "0"} ${currency}`.trim();
  const negative = match[1] === "-";
  const digits = match[2] ?? "0";
  const cents = CENTS_CURRENCIES[currency.toLowerCase()];
  if (!cents) {
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return `${negative ? "-" : ""}${grouped} ${currency || "units"}`.trim();
  }
  const padded = digits.padStart(3, "0");
  const whole = padded.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = padded.slice(-2);
  return `${negative ? "-" : ""}${cents.symbol}${whole}.${fraction}`;
}

/** Sum exact minor-unit strings without floating point. */
export function sumMinor(amounts: readonly string[]): string {
  let total = 0n;
  for (const amount of amounts) {
    const match = /^(-?)(\d+)$/.exec(String(amount).trim());
    if (!match) continue;
    const value = BigInt(match[2] ?? "0");
    total += match[1] === "-" ? -value : value;
  }
  return total.toString();
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** Turn a protocol token (`funding-pending`, `not_started`) into prose. */
export function humanizeToken(value: string | null | undefined): string {
  if (!value) return "Unknown";
  const spaced = value.replace(/[_-]+/g, " ").trim();
  if (!spaced) return "Unknown";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function shortId(value: string | null | undefined): string {
  if (!value) return "—";
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-4)}`;
}
