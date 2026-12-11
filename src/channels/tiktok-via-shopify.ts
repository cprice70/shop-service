import { fetchShopifyOrders, type ShopifyOrder } from "@cprice70/channel-connectors/shopify";
import type { NormalizedOrder } from "../intake/orders.js";
import type { ChannelReader } from "./index.js";
import { marketplaceOf } from "./marketplace.js";
import { asConnectionError, mapShopifyOrder, shopifyClientFor } from "./shopify.js";

const TIKTOK_ORDER_ID_TAG = "TikTokOrderID:";

/**
 * TikTok's own order ID. The TikTok app for Shopify leaves sourceIdentifier
 * empty and writes the ID as a "TikTokOrderID:<id>" tag instead. Only that tag
 * is read: the app also tags the shopper's name, so tags are never kept.
 */
function tiktokOrderIdOf(order: ShopifyOrder): string | null {
  const tag = order.tags.find((candidate) => candidate.startsWith(TIKTOK_ORDER_ID_TAG));
  return tag?.slice(TIKTOK_ORDER_ID_TAG.length).trim() || order.sourceIdentifier;
}

/**
 * A TikTok order as the TikTok app for Shopify recorded it. Numbered with
 * TikTok's own order ID, which is what ShipStation shows for the same order;
 * Shopify's number is the fallback. The total is Shopify's (subtotal plus
 * tax, before any discount TikTok funds), matching the other channels' gross
 * totals rather than what the shopper paid.
 */
export function mapTiktokOrder(order: ShopifyOrder): NormalizedOrder {
  const tiktokOrderId = tiktokOrderIdOf(order);
  if (!tiktokOrderId) {
    console.warn("TikTok order in Shopify has no TikTok order ID; numbering it with Shopify's", { externalOrderId: order.externalOrderId });
  }
  return { ...mapShopifyOrder(order), orderNumber: tiktokOrderId ?? order.orderNumber };
}

/**
 * Reads TikTok Shop orders from Shopify, where the TikTok app for Shopify
 * pulls them. `accessToken` is the sealed Shopify app credentials, the same
 * as the shopify connection's (see shopifyClientCredentialsStrategy).
 * Listings are not read: TikTok's catalogue and stock are pushed from
 * Shopify, whose listings the shopify connection already reads.
 */
export function fetchTiktokViaShopifyReader(fetchImpl?: typeof globalThis.fetch): ChannelReader {
  return {
    async fetchOrders({ connection, accessToken, start, end }) {
      const client = shopifyClientFor(connection, accessToken, fetchImpl);
      const orders: NormalizedOrder[] = [];
      try {
        for await (const order of fetchShopifyOrders(client, { start, end }, {
          onSkipped: (error) => {
            console.warn("Skipping unreadable Shopify order", { externalOrderId: error.externalOrderId, message: error.message });
          },
        })) {
          if (marketplaceOf(order) === "tiktok") orders.push(mapTiktokOrder(order));
        }
      } catch (error) {
        throw asConnectionError(connection, error);
      }
      return orders;
    },

    async fetchListings() {
      // complete: false so an empty read can never be taken as "every listing was removed".
      return { listings: [], complete: false };
    },
  };
}
