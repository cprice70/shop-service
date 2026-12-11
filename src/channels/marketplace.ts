import type { ShopifyOrder } from "@cprice70/channel-connectors/shopify";

/**
 * Marketplaces whose orders a sales channel app pulls into Shopify. Matched
 * against sourceName and the sales channel handle, the same keywords
 * ShopKeep's direct Shopify sync used; confirmed against production with
 * probe:shopify.
 */
export const MARKETPLACES = ["amazon", "etsy", "walmart", "tiktok"] as const;
export type Marketplace = (typeof MARKETPLACES)[number];

/** The marketplace a Shopify order came from, or null for the store's own sales. */
export function marketplaceOf(order: Pick<ShopifyOrder, "sourceName" | "channelHandle">): Marketplace | null {
  const haystack = `${order.sourceName ?? ""} ${order.channelHandle ?? ""}`.toLowerCase();
  return MARKETPLACES.find((marketplace) => haystack.includes(marketplace)) ?? null;
}
