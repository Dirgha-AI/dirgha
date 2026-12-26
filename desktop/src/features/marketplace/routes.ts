/**
 * Marketplace routes and deep links.
 *
 * The desktop navigation has one top-level Marketplace entry; the six screens
 * live under it as sub-views. Every sub-view is still directly addressable by
 * hash so a link can land on it, and the six top-level aliases the original
 * six-item navigation would have exposed (`#/wallet`, `#/jobs`, `#/receipts`,
 * `#/disputes`, `#/reputation`) keep resolving to the same sub-view.
 */

export type MarketplaceSection =
  | "hub"
  | "jobs"
  | "wallet"
  | "receipts"
  | "disputes"
  | "reputation";

export type WalletTab = "overview" | "caps" | "approvals";

export interface MarketplaceRoute {
  section: MarketplaceSection;
  jobId?: string;
  disputeId?: string;
  principalId?: string;
  walletTab?: WalletTab;
}

export interface MarketplaceSectionMeta {
  id: MarketplaceSection;
  labelKey: string;
  label: string;
}

/** The six sub-views, in navigation order. */
export const MARKETPLACE_SECTIONS: readonly MarketplaceSectionMeta[] = [
  { id: "hub", labelKey: "marketplace.nav.hub", label: "Overview" },
  { id: "jobs", labelKey: "marketplace.nav.jobs", label: "Jobs/Orders" },
  { id: "wallet", labelKey: "marketplace.nav.wallet", label: "Wallet" },
  { id: "receipts", labelKey: "marketplace.nav.receipts", label: "Receipts" },
  { id: "disputes", labelKey: "marketplace.nav.disputes", label: "Disputes" },
  { id: "reputation", labelKey: "marketplace.nav.reputation", label: "Reputation" },
];

export const MARKETPLACE_HASH_PREFIX = "#/marketplace";

const SECTION_IDS = new Set<string>(MARKETPLACE_SECTIONS.map((entry) => entry.id));
const WALLET_TABS = new Set<string>(["overview", "caps", "approvals"]);

/** Top-level aliases that resolve into the single Marketplace entry. */
const TOP_LEVEL_ALIASES: Record<string, MarketplaceSection> = {
  marketplace: "hub",
  market: "hub",
  workers: "hub",
  jobs: "jobs",
  orders: "jobs",
  wallet: "wallet",
  receipts: "receipts",
  disputes: "disputes",
  reputation: "reputation",
};

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function cleanSegments(hash: string): string[] {
  const withoutHash = hash.replace(/^#/, "");
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  return withoutQuery
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map(safeDecode);
}

function routeFromSegments(
  section: MarketplaceSection,
  rest: string[],
): MarketplaceRoute {
  if (section === "jobs" && rest[0]) return { section, jobId: rest[0] };
  if (section === "disputes" && rest[0]) return { section, disputeId: rest[0] };
  if (section === "reputation" && rest[0]) return { section, principalId: rest[0] };
  if (section === "wallet") {
    const tab = rest[0] && WALLET_TABS.has(rest[0]) ? (rest[0] as WalletTab) : "overview";
    return { section, walletTab: tab };
  }
  return { section };
}

/**
 * Parse a hash into a Marketplace route. Returns null for any hash that is not
 * a Marketplace route (settings deep links, access tickets, empty hashes), so
 * the caller leaves unrelated navigation alone.
 */
export function parseMarketplaceRoute(
  hash: string | null | undefined,
): MarketplaceRoute | null {
  if (!hash || !hash.startsWith("#")) return null;
  const segments = cleanSegments(hash);
  if (segments.length === 0) return null;
  const [head, ...rest] = segments;
  if (!head) return null;
  if (head === "marketplace") {
    if (rest.length === 0) return { section: "hub" };
    const section = rest[0] as string;
    if (section === "workers" || section === "market") return { section: "hub" };
    if (!SECTION_IDS.has(section)) return { section: "hub" };
    return routeFromSegments(section as MarketplaceSection, rest.slice(1));
  }
  const alias = TOP_LEVEL_ALIASES[head];
  if (!alias) return null;
  return routeFromSegments(alias, rest);
}

/** Build the canonical copyable hash for a Marketplace route. */
export function marketplaceRouteHash(route: MarketplaceRoute): string {
  const encode = (value: string) => encodeURIComponent(value);
  switch (route.section) {
    case "jobs":
      return route.jobId
        ? `${MARKETPLACE_HASH_PREFIX}/jobs/${encode(route.jobId)}`
        : `${MARKETPLACE_HASH_PREFIX}/jobs`;
    case "wallet":
      return route.walletTab && route.walletTab !== "overview"
        ? `${MARKETPLACE_HASH_PREFIX}/wallet/${route.walletTab}`
        : `${MARKETPLACE_HASH_PREFIX}/wallet`;
    case "disputes":
      return route.disputeId
        ? `${MARKETPLACE_HASH_PREFIX}/disputes/${encode(route.disputeId)}`
        : `${MARKETPLACE_HASH_PREFIX}/disputes`;
    case "reputation":
      return route.principalId
        ? `${MARKETPLACE_HASH_PREFIX}/reputation/${encode(route.principalId)}`
        : `${MARKETPLACE_HASH_PREFIX}/reputation`;
    case "receipts":
      return `${MARKETPLACE_HASH_PREFIX}/receipts`;
    case "hub":
    default:
      return MARKETPLACE_HASH_PREFIX;
  }
}

export function sameMarketplaceRoute(
  left: MarketplaceRoute,
  right: MarketplaceRoute,
): boolean {
  return (
    left.section === right.section &&
    (left.jobId ?? "") === (right.jobId ?? "") &&
    (left.disputeId ?? "") === (right.disputeId ?? "") &&
    (left.principalId ?? "") === (right.principalId ?? "") &&
    (left.walletTab ?? "overview") === (right.walletTab ?? "overview")
  );
}

export function defaultMarketplaceRoute(): MarketplaceRoute {
  return { section: "hub" };
}
