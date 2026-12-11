import { fetchAmazonOrders, fetchAmazonListings, amazonOrderAction, type AmazonOrder, type AmazonListing, createLwaTokenProvider, createSpApiClient } from "@cprice70/channel-connectors/amazon";
import type { NormalizedOrder, NormalizedOrderLine } from "../intake/orders.js";
import { deadlineOf } from "../intake/ship-by.js";
import type { NormalizedListing } from "../intake/listings.js";
import type { ConnectionRow } from "../connections/repository.js";
import type { ChannelReader } from "./index.js";

function mapAmazonOrderItem(item: AmazonOrder["items"][number]): NormalizedOrderLine {
  return {
    lineId: item.orderItemId,
    sku: item.sellerSku,
    externalId: item.asin,
    externalVariantId: item.asin,
    quantity: item.quantity,
    price: item.price,
    title: null, // Amazon does not provide line title
    action: "none", // Action is determined at order level, not line level
    fulfillment: null, // Will be set at order level based on fulfilledBy
  };
}

export function mapAmazonOrder(order: AmazonOrder): NormalizedOrder {
  const isFba = order.fulfilledBy === "AMAZON";
  const fulfillment = isFba ? "fba" : (order.fulfilledBy === "MERCHANT" ? "mfn" : null);
  const action = amazonOrderAction(order.status);

  // Set fulfillment and action on all lines
  const lines = order.items.map((item) => {
    const line = mapAmazonOrderItem(item);
    line.fulfillment = fulfillment;
    line.action = action;
    return line;
  });

  return {
    externalOrderId: order.orderId,
    orderNumber: order.orderId, // Amazon doesn't provide a separate order number
    financialStatus: null, // Amazon doesn't expose financial status
    fulfillmentStatus: order.status || null,
    totalPrice: order.totalPrice,
    currency: order.currency,
    orderedAt: new Date(order.createdTime),
    updatedAt: new Date(order.lastUpdatedTime),
    cancelledAt: action === "cancel" ? new Date(order.lastUpdatedTime) : null,
    // Amazon ships its own orders, so the seller has no deadline on those. The
    // reader leaves the value in place for them; it is dropped here.
    shipBy: isFba ? null : deadlineOf(order.shipBy),
    lines,
  };
}

function mapAmazonListing(listing: AmazonListing): NormalizedListing {
  return {
    externalSku: listing.sku,
    externalVariantId: listing.asin || listing.sku,
    externalId: listing.asin,
    title: listing.title,
    barcode: listing.barcode,
    status: listing.statuses.length > 0 ? listing.statuses.join(",") : null,
    quantity: listing.quantity,
    fulfillmentType: listing.fulfillmentType,
  };
}

export function fetchAmazonReader(endpoint: string | undefined, clientId: string, clientSecret: string, fetch?: typeof globalThis.fetch): ChannelReader {
  const resolvedEndpoint = endpoint || "https://sellingpartnerapi-na.amazon.com";

  return {
    async fetchOrders({ connection, accessToken, start, end }) {
      // accessToken for Amazon is actually the refresh token
      // The LWA token provider handles token refresh internally
      // No endpoint override: this option is the LWA *token* endpoint, not the SP-API
      // host. Passing the SP-API host here makes the token exchange 403.
      const lwaTokenProvider = createLwaTokenProvider({
        refreshToken: accessToken,
        clientId,
        clientSecret,
        ...(fetch && { fetch }),
      } as Parameters<typeof createLwaTokenProvider>[0]);
      const client = createSpApiClient({ tokens: lwaTokenProvider, endpoint: resolvedEndpoint });

      const orders: NormalizedOrder[] = [];

      const marketplaceId = connection.marketplaceIds?.[0];
      if (!marketplaceId) {
        throw new Error(`Connection ${connection.id} has no marketplace id; cannot read Amazon orders.`);
      }

      for await (const order of fetchAmazonOrders(client, {
        marketplaceId,
        lastUpdatedAfter: start.toISOString(),
        lastUpdatedBefore: end.toISOString(),
      })) {
        orders.push(mapAmazonOrder(order));
      }

      return orders;
    },

    async fetchListings({ connection, accessToken }) {
      // No endpoint override: this option is the LWA *token* endpoint, not the SP-API
      // host. Passing the SP-API host here makes the token exchange 403.
      const lwaTokenProvider = createLwaTokenProvider({
        refreshToken: accessToken,
        clientId,
        clientSecret,
        ...(fetch && { fetch }),
      } as Parameters<typeof createLwaTokenProvider>[0]);
      const client = createSpApiClient({ tokens: lwaTokenProvider, endpoint: resolvedEndpoint });

      const listings: NormalizedListing[] = [];

      const marketplaceId = connection.marketplaceIds?.[0];
      if (!marketplaceId) {
        throw new Error(`Connection ${connection.id} has no marketplace id; cannot read Amazon listings.`);
      }

      // Second argument is the seller id; third is the marketplace.
      for await (const listing of fetchAmazonListings(client, connection.externalAccountId, marketplaceId)) {
        listings.push(mapAmazonListing(listing));
      }

      return { listings, complete: true };
    },
  };
}
