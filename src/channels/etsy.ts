import { fetchEtsyOrders, fetchEtsyListings, createEtsyClient, type EtsyOrder, type EtsyListingVariation } from "@cprice70/channel-connectors/etsy";
import type { NormalizedOrder, NormalizedOrderLine } from "../intake/orders.js";
import { deadlineOf } from "../intake/ship-by.js";
import type { NormalizedListing } from "../intake/listings.js";
import type { ConnectionRow } from "../connections/repository.js";
import type { ChannelReader } from "./index.js";

export function mapEtsyOrderLine(line: EtsyOrder["lines"][number], orderAction: EtsyOrder["action"]): NormalizedOrderLine {
  return {
    lineId: line.transactionId,
    sku: line.sku || null,
    externalId: line.listingId,
    externalVariantId: line.productId,
    quantity: line.quantity,
    price: line.price,
    title: null, // Etsy does not provide line title
    action: orderAction,
    fulfillment: null, // Etsy is merchant-fulfilled only (no FBA equivalent)
  };
}

export function mapEtsyOrder(order: EtsyOrder): NormalizedOrder {
  return {
    externalOrderId: order.receiptId,
    orderNumber: order.receiptId, // Use receipt ID as order number since Etsy doesn't provide one
    financialStatus: null, // Etsy status is for fulfillment, not financial status
    fulfillmentStatus: order.status || null,
    totalPrice: order.totalPrice,
    currency: order.currency,
    orderedAt: order.createdAt,
    updatedAt: order.updatedAt,
    cancelledAt: order.action === "cancel" ? order.updatedAt : null,
    shipBy: deadlineOf(order.shipBy),
    lines: order.lines.map((line) => mapEtsyOrderLine(line, order.action)),
  };
}

export function mapEtsyListing(variation: EtsyListingVariation): NormalizedListing {
  return {
    // A listing's identity is (externalSku, externalVariantId). Etsy's SKU lives
    // on the variation and the product id is the row identity, so publishing the
    // product id as both loses the SKU and makes every listing look new to a
    // subscriber that stored the real one.
    externalSku: variation.sku,
    externalVariantId: variation.productId,
    externalId: variation.listingId,
    title: variation.title || null,
    barcode: null, // Etsy does not provide barcodes
    status: variation.state,
    quantity: variation.quantity,
    fulfillmentType: null, // Etsy is always merchant-fulfilled
  };
}

export function fetchEtsyReader(keystring: string, sharedSecret: string): ChannelReader {
  return {
    async fetchOrders({ connection, accessToken, start, end }) {
      const client = createEtsyClient({
        keystring,
        sharedSecret,
        getAccessToken: async () => accessToken,
      });
      const orders: NormalizedOrder[] = [];

      // Etsy uses receiptId which is the shop-level unique ID
      const shopId = connection.externalAccountId;
      for await (const order of fetchEtsyOrders(client, { shopId, minLastModified: start })) {
        // Only include orders within the window
        if (order.updatedAt <= end) {
          orders.push(mapEtsyOrder(order));
        }
      }

      return orders;
    },

    async fetchListings({ connection, accessToken }) {
      const client = createEtsyClient({
        keystring,
        sharedSecret,
        getAccessToken: async () => accessToken,
      });
      const listings: NormalizedListing[] = [];
      const shopId = connection.externalAccountId;

      for await (const variation of fetchEtsyListings(client, { shopId })) {
        listings.push(mapEtsyListing(variation));
      }

      return { listings, complete: true };
    },
  };
}
