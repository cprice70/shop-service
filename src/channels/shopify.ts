import {
  createShopifyAdminClient, createShopifyClientCredentialsTokenProvider, fetchShopifyOrders, fetchVariants,
  ShopifyApiError, ShopifyClientCredentialsError,
  type ShopifyOrder, type ShopifyVariant,
} from "@cprice70/channel-connectors/shopify";
import type { NormalizedOrder } from "../intake/orders.js";
import type { NormalizedListing } from "../intake/listings.js";
import type { ConnectionRow } from "../connections/repository.js";
import { RevokedGrantError } from "../connections/token.js";
import type { ChannelReader } from "./index.js";
import { marketplaceOf } from "./marketplace.js";

/**
 * Marketplace orders that land in Shopify are read at their source (or, for
 * TikTok, by the tiktok connection), so the Shopify connection skips them.
 */
export function isMarketplaceOrder(order: ShopifyOrder): boolean {
  return marketplaceOf(order) !== null;
}

export function mapShopifyOrder(order: ShopifyOrder): NormalizedOrder {
  const cancelled = order.cancelledAt !== null;
  return {
    externalOrderId: order.externalOrderId,
    // The bare number, which is what ShipStation shows for a Shopify order.
    orderNumber: order.orderNumber,
    financialStatus: order.financialStatus,
    fulfillmentStatus: order.fulfillmentStatus,
    totalPrice: order.totalPrice,
    currency: order.currency,
    orderedAt: order.createdAt,
    updatedAt: order.updatedAt,
    cancelledAt: order.cancelledAt,
    // Shopify puts no ship-by deadline on the order itself.
    shipBy: null,
    lines: order.lines.map((line) => ({
      lineId: line.lineId,
      sku: line.sku,
      externalId: line.externalProductId,
      externalVariantId: line.externalVariantId,
      quantity: line.quantity,
      price: line.price,
      title: line.title,
      // Partial refunds and removed lines still read as sales; see the spec's known gap.
      action: cancelled ? "cancel" : "sale",
      fulfillment: "mfn",
    })),
  };
}

export function mapShopifyListing(variant: ShopifyVariant): NormalizedListing {
  const totalStock = variant.stock.reduce((sum, location) => sum + location.available, 0);
  return {
    externalSku: variant.sku ?? variant.externalVariantId,
    externalVariantId: variant.externalVariantId,
    externalId: variant.externalProductId,
    title: variant.title || null,
    barcode: variant.barcode,
    status: variant.productStatus || null,
    // Only a tracked variant has a meaningful quantity.
    quantity: variant.tracked ? totalStock : null,
    fulfillmentType: null,
  };
}

/** A rejected app or a missing scope won't fix itself; RevokedGrantError makes the job open an auth issue and stop retrying. */
export function asConnectionError(connection: ConnectionRow, error: unknown): unknown {
  if (error instanceof ShopifyClientCredentialsError && (error.reason === "shop_not_permitted" || error.reason === "invalid_client")) {
    return new RevokedGrantError(connection.id);
  }
  if (error instanceof ShopifyApiError && (error.code === "ACCESS_DENIED" || error.status === 401 || error.status === 403)) {
    return new RevokedGrantError(connection.id);
  }
  return error;
}

/** A Shopify connection's sealed credentials: the shop-service app's own client ID and secret. The shop is the connection's externalAccountId. */
export type ShopifyAppCredentials = { clientId: string; clientSecret: string };

/** Throws on any other shape, including an OAuth token set imported from ShopSync. */
export function parseShopifyCredentials(raw: string): ShopifyAppCredentials {
  const malformed = () => new Error("Stored Shopify credentials are malformed.");

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Node's SyntaxError quotes the input, which could leak a secret into logs.
    throw malformed();
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed();
  const parsed = value as Partial<Record<keyof ShopifyAppCredentials, unknown>>;
  if (typeof parsed.clientId !== "string" || parsed.clientId === "" || typeof parsed.clientSecret !== "string" || parsed.clientSecret === "") {
    throw malformed();
  }
  return { clientId: parsed.clientId, clientSecret: parsed.clientSecret };
}

/** A GraphQL client for a Shopify-backed connection, minting its own token from the sealed app credentials. */
export function shopifyClientFor(connection: ConnectionRow, accessToken: string, fetchImpl?: typeof globalThis.fetch) {
  const credentials = parseShopifyCredentials(accessToken);
  const tokens = createShopifyClientCredentialsTokenProvider(
    { shop: connection.externalAccountId, ...credentials },
    { ...(fetchImpl && { fetch: fetchImpl }) },
  );
  return createShopifyAdminClient({
    shop: connection.externalAccountId,
    getAccessToken: () => tokens.getAccessToken(),
    ...(fetchImpl && { fetch: fetchImpl }),
  });
}

/**
 * Reads a Shopify connection. `accessToken` is the connection's sealed app
 * credentials as JSON (see shopifyClientCredentialsStrategy); each job mints
 * its own 24-hour token with the client credentials grant.
 */
export function fetchShopifyReader(fetchImpl?: typeof globalThis.fetch): ChannelReader {
  const clientFor = (connection: ConnectionRow, accessToken: string) => shopifyClientFor(connection, accessToken, fetchImpl);

  return {
    async fetchOrders({ connection, accessToken, start, end }) {
      const client = clientFor(connection, accessToken);
      const orders: NormalizedOrder[] = [];
      try {
        for await (const order of fetchShopifyOrders(client, { start, end }, {
          onSkipped: (error) => {
            console.warn("Skipping unreadable Shopify order", { externalOrderId: error.externalOrderId, message: error.message });
          },
        })) {
          if (isMarketplaceOrder(order)) {
            console.info("Skipping marketplace order read at its source", { externalOrderId: order.externalOrderId, sourceName: order.sourceName, channelHandle: order.channelHandle });
            continue;
          }
          orders.push(mapShopifyOrder(order));
        }
      } catch (error) {
        throw asConnectionError(connection, error);
      }
      return orders;
    },

    async fetchListings({ connection, accessToken }) {
      const client = clientFor(connection, accessToken);
      const listings: NormalizedListing[] = [];
      try {
        for await (const variant of fetchVariants(client)) listings.push(mapShopifyListing(variant));
      } catch (error) {
        throw asConnectionError(connection, error);
      }
      return { listings, complete: true };
    },
  };
}
