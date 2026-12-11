import { needsRefresh as etsyNeedsRefresh, refreshEtsyToken, EtsyAuthError, type EtsyTokenSet }
  from "@cprice70/channel-connectors/etsy";
import type { WalmartCredentials } from "@cprice70/channel-connectors/walmart";
import type { TokenStrategy } from "./token.js";
import { parseWalmartCredentials } from "../channels/walmart.js";
import { parseShopifyCredentials, type ShopifyAppCredentials } from "../channels/shopify.js";

export type AmazonTokens = { refreshToken: string; sellerId: string };

/**
 * Parses a stored credential. JSON.parse quotes its input when it fails, and this
 * input is a decrypted secret, so the failure is replaced with one that says nothing.
 */
function parseStored<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error("Stored credential is not valid JSON");
  }
}

/** Amazon's LWA refresh token does not expire, so there is nothing to refresh or rotate. */
export function amazonStrategy(): TokenStrategy<AmazonTokens> {
  return {
    parse: (raw) => parseStored<AmazonTokens>(raw),
    accessToken: (tokens) => tokens.refreshToken,
    needsRefresh: () => false,
    refresh: async (tokens) => tokens,
    isRevoked: () => false,
  };
}

export function etsyStrategy(options: { clientId: string; fetch?: typeof fetch }): TokenStrategy<EtsyTokenSet> {
  return {
    parse: (raw) => parseStored<EtsyTokenSet>(raw),
    accessToken: (tokens) => tokens.accessToken,
    needsRefresh: (tokens) => etsyNeedsRefresh(tokens, Date.now()),
    // Etsy's refresh answer may leave out the scope; the grant's scopes don't change on refresh, so keep them.
    refresh: async (tokens) => {
      const next = await refreshEtsyToken({ clientId: options.clientId, refreshToken: tokens.refreshToken, ...(options.fetch && { fetch: options.fetch }) });
      return { ...next, scope: next.scope || tokens.scope || "" };
    },
    isRevoked: (error) => error instanceof EtsyAuthError && error.reason === "invalid_grant",
  };
}

/**
 * shop-service's own Shopify app uses the client credentials grant: the stored
 * client ID and secret never expire or rotate. Like Walmart's, accessToken
 * hands the reader the credentials as JSON and the reader mints 24-hour
 * access tokens in memory.
 */
export function shopifyClientCredentialsStrategy(): TokenStrategy<ShopifyAppCredentials> {
  return {
    parse: (raw) => parseShopifyCredentials(raw),
    accessToken: (credentials) => JSON.stringify(credentials),
    needsRefresh: () => false,
    refresh: async (credentials) => credentials,
    isRevoked: () => false,
  };
}

/**
 * Walmart uses the seller's own client ID and secret, which do not expire or
 * rotate. Like Amazon's, accessToken hands the reader a long-lived secret (the
 * credentials as JSON); the reader mints 15-minute access tokens in memory.
 */
export function walmartStrategy(): TokenStrategy<WalmartCredentials> {
  return {
    parse: (raw) => parseWalmartCredentials(raw),
    accessToken: (credentials) => JSON.stringify(credentials),
    needsRefresh: () => false,
    refresh: async (credentials) => credentials,
    isRevoked: () => false,
  };
}
