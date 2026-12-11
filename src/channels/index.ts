import type { NormalizedOrder } from "../intake/orders.js";
import type { NormalizedListing } from "../intake/listings.js";
import type { ConnectionRow } from "../connections/repository.js";
import type { Config } from "../config.js";
import type { TokenStrategy } from "../connections/token.js";
import { amazonStrategy, etsyStrategy, shopifyClientCredentialsStrategy, walmartStrategy } from "../connections/strategies.js";
import { fetchEtsyReader } from "./etsy.js";
import { fetchAmazonReader } from "./amazon.js";
import { fetchShopifyReader } from "./shopify.js";
import { fetchTiktokViaShopifyReader } from "./tiktok-via-shopify.js";
import { fetchWalmartReader } from "./walmart.js";

export type ChannelReader = {
  fetchOrders: (input: { connection: ConnectionRow; accessToken: string; start: Date; end: Date }) => Promise<NormalizedOrder[]>;
  fetchListings: (input: { connection: ConnectionRow; accessToken: string }) => Promise<{ listings: NormalizedListing[]; complete: boolean }>;
};

/**
 * Returns a map of channel readers for configured channels.
 * A channel with no configuration is omitted from the map.
 */
export function channelReaders(config: Config): Record<string, ChannelReader | undefined> {
  return {
    etsy: config.etsy ? fetchEtsyReader(config.etsy.keystring, config.etsy.sharedSecret) : undefined,
    amazon: config.amazon && config.amazon.clientId && config.amazon.clientSecret
      ? fetchAmazonReader(config.amazon.endpoint, config.amazon.clientId, config.amazon.clientSecret)
      : undefined,
    // Shopify needs no app-level configuration: each connection holds shop-service's app client ID and secret.
    shopify: fetchShopifyReader(),
    // TikTok orders are read from Shopify with the same app credentials; see tiktok-via-shopify.ts.
    tiktok: fetchTiktokViaShopifyReader(),
    // Walmart needs no app-level configuration: each connection holds its own client ID and secret.
    walmart: fetchWalmartReader(),
  };
}

/**
 * Returns the token strategy for a channel, used by getLockedAccessToken.
 */
export function strategyFor(channel: string, config: Config, externalAccountId?: string): TokenStrategy<unknown> {
  switch (channel) {
    case "etsy": {
      if (!config.etsy) throw new Error("Etsy is not configured");
      return etsyStrategy({ clientId: config.etsy.keystring }) as TokenStrategy<unknown>;
    }
    case "shopify":
    case "tiktok": {
      return shopifyClientCredentialsStrategy() as TokenStrategy<unknown>;
    }
    case "amazon": {
      return amazonStrategy() as TokenStrategy<unknown>;
    }
    case "walmart": {
      return walmartStrategy() as TokenStrategy<unknown>;
    }
    default: {
      throw new Error(`Unknown channel: ${channel}`);
    }
  }
}
