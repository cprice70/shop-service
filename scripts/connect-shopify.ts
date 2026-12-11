import {
  createShopifyAdminClient, createShopifyClientCredentialsTokenProvider, verifyShopifyConnection,
} from "@cprice70/channel-connectors/shopify";
import type { Database } from "../src/db/client.js";
import type { KeyRing } from "../src/crypto/keyring.js";
import type { ShopifyAppCredentials } from "../src/channels/shopify.js";
import { upsertConnection, type UpsertOutcome } from "../src/connect/upsert.js";

export const REQUIRED_SHOPIFY_SCOPES = ["read_orders", "read_products", "read_inventory", "read_locations"] as const;

export type ConnectShopifyInput = {
  merchantId: string;
  /** The store's *.myshopify.com domain. */
  shop: string;
  credentials: ShopifyAppCredentials;
  /** "tiktok" stores a connection that reads TikTok orders from this store (see src/channels/tiktok-via-shopify.ts). */
  channel?: "shopify" | "tiktok";
};

type Verified = { name: string; domain: string; scopes: string[] };

async function verifyWithShopify(shop: string, credentials: ShopifyAppCredentials): Promise<Verified> {
  const tokens = createShopifyClientCredentialsTokenProvider({ shop, ...credentials });
  return verifyShopifyConnection(createShopifyAdminClient({ shop, getAccessToken: () => tokens.getAccessToken() }));
}

/**
 * Connects the store through shop-service's own Shopify app. Mints a token
 * with the client credentials grant and checks every required scope before
 * storing anything. Keyed by shop domain, so a connection imported from
 * ShopSync for the same store is replaced and its rotating token is never
 * refreshed again.
 */
export async function connectShopify(
  db: Database,
  ring: KeyRing,
  input: ConnectShopifyInput,
  verify: (shop: string, credentials: ShopifyAppCredentials) => Promise<Verified> = verifyWithShopify,
): Promise<{ outcome: UpsertOutcome; connectionId: string }> {
  const verified = await verify(input.shop, input.credentials);
  const missing = REQUIRED_SHOPIFY_SCOPES.filter((scope) => !verified.scopes.includes(scope));
  if (missing.length > 0) {
    throw new Error(`The app is missing scopes: ${missing.join(", ")}. Add them to the app version and approve it on the store.`);
  }

  const channel = input.channel ?? "shopify";
  const result = await upsertConnection(db, ring, {
    merchantId: input.merchantId,
    channel,
    externalAccountId: input.shop,
    displayName: channel === "tiktok" ? `TikTok (via ${verified.name})` : verified.name,
    credentials: input.credentials,
    marketplaceIds: null,
  });

  if (result.outcome === "other_account" || result.connectionId === null) {
    throw new Error(`This merchant already has a ${channel === "tiktok" ? "TikTok" : "Shopify"} connection for a different store. Disconnect it first.`);
  }
  return { outcome: result.outcome, connectionId: result.connectionId };
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    console.error(`Error: --${name} requires a value.`);
    process.exit(1);
  }
  return value;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const merchantId = process.env.MERCHANT_ID;
  const shopServiceKeys = process.env.SHOP_SERVICE_KEYS;
  const activeKeyId = process.env.SHOP_SERVICE_ACTIVE_KEY;
  const databaseUrl = process.env.DATABASE_URL;

  if (!merchantId || !shopServiceKeys || !activeKeyId || !databaseUrl) {
    console.error("Missing required environment variables: MERCHANT_ID, SHOP_SERVICE_KEYS, SHOP_SERVICE_ACTIVE_KEY, DATABASE_URL");
    process.exit(1);
  }

  const shop = flag("shop");
  const clientId = flag("client-id");
  const channelFlag = flag("channel") ?? "shopify";
  if (channelFlag !== "shopify" && channelFlag !== "tiktok") {
    console.error("--channel must be shopify or tiktok.");
    process.exit(1);
  }
  if (!shop || !clientId) {
    console.error("Usage: pbpaste | pnpm connect:shopify --shop <store>.myshopify.com --client-id <id> [--channel tiktok]");
    console.error("The client secret is read from stdin so it never lands in shell history.");
    process.exit(1);
  }

  const clientSecret = await readStdin();
  if (!clientSecret) {
    console.error("No client secret on stdin.");
    process.exit(1);
  }

  const { parseKeyRing } = await import("../src/crypto/keyring.js");
  const { createDatabase } = await import("../src/db/client.js");
  const ring = parseKeyRing(shopServiceKeys, activeKeyId);
  const { db, pool } = createDatabase(databaseUrl, 1);

  try {
    const { outcome, connectionId } = await connectShopify(db, ring, { merchantId, shop, credentials: { clientId, clientSecret }, channel: channelFlag });
    console.log(`${channelFlag === "tiktok" ? "TikTok" : "Shopify"} connection ${connectionId} for ${shop}: ${outcome}. The next dispatcher tick imports it.`);
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
