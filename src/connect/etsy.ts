import {
  buildEtsyAuthorizeUrl,
  createEtsyClient,
  createPkcePair,
  ETSY_SCOPES,
  exchangeEtsyCode,
  fetchEtsyOwnShop,
  missingScopes,
  userIdFromToken,
} from "@cprice70/channel-connectors/etsy";
import type { ChannelConnector } from "../web/routes/connect.js";

/**
 * Etsy's hosted connect flow: OAuth with PKCE, asking for every scope the
 * connectors need (including listings_w, so quantities can be set). The account
 * is the Etsy shop id, the same id imported connections already use, so
 * authorizing an imported shop again reconnects it instead of adding a second.
 */
export function createEtsyConnector(config: { keystring: string; sharedSecret: string; fetch?: typeof fetch }): ChannelConnector {
  return {
    begin: async ({ nonce, redirectUri }) => {
      const pkce = createPkcePair();
      const authorizeUrl = buildEtsyAuthorizeUrl({ clientId: config.keystring, redirectUri, state: nonce, codeChallenge: pkce.challenge, scopes: ETSY_SCOPES });
      return { authorizeUrl, data: { codeVerifier: pkce.verifier } };
    },
    complete: async ({ query, data, redirectUri }) => {
      if (query.error || !query.code) throw new Error("Etsy authorization was declined");
      if (!data.codeVerifier) throw new Error("The Etsy authorization attempt is missing its verifier");

      const tokens = await exchangeEtsyCode({
        clientId: config.keystring,
        redirectUri,
        code: query.code,
        codeVerifier: data.codeVerifier,
        ...(config.fetch && { fetch: config.fetch }),
      });
      const missing = missingScopes(tokens.scope);
      if (missing.length > 0) throw new Error(`Etsy didn't grant every permission needed: ${missing.join(", ")}`);

      const client = createEtsyClient({
        keystring: config.keystring,
        sharedSecret: config.sharedSecret,
        getAccessToken: async () => tokens.accessToken,
        ...(config.fetch && { fetch: config.fetch }),
      });
      const shop = await fetchEtsyOwnShop(client);
      const userId = userIdFromToken(tokens.accessToken);
      if (!userId || shop.userId !== userId || !shop.shopId || !shop.shopName) throw new Error("The Etsy account that authorized has no shop of its own");

      return { externalAccountId: shop.shopId, displayName: shop.shopName, credentials: tokens, marketplaceIds: null };
    },
  };
}
