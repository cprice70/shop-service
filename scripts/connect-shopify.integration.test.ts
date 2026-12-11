import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { connections } from "../src/db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { parseKeyRing } from "../src/crypto/keyring.js";
import { open } from "../src/crypto/envelope.js";
import { connectShopify, REQUIRED_SHOPIFY_SCOPES } from "./connect-shopify.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

const credentials = { clientId: "client-1", clientSecret: "secret-1" };
const input = { merchantId: TEST_MERCHANT_ID, shop: "acme-goods.myshopify.com", credentials };
const granted = { name: "Acme Goods", domain: "acme-goods.myshopify.com", scopes: [...REQUIRED_SHOPIFY_SCOPES] };

describe("connectShopify", () => {
  it("verifies, then stores a shopify connection keyed by the shop domain with sealed credentials", async () => {
    const verify = vi.fn(async () => granted);

    const result = await connectShopify(db, ring, input, verify);

    expect(result.outcome).toBe("created");
    expect(verify).toHaveBeenCalledWith("acme-goods.myshopify.com", credentials);
    const [row] = await db.select().from(connections);
    expect(row).toMatchObject({ channel: "shopify", externalAccountId: "acme-goods.myshopify.com", displayName: "Acme Goods", status: "active" });
    expect(row!.encryptedCredentials).not.toContain("secret-1");
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials))).toEqual(credentials);
  });

  it("stores nothing when a required scope is missing", async () => {
    const verify = vi.fn(async () => ({ ...granted, scopes: ["read_products"] }));

    await expect(connectShopify(db, ring, input, verify)).rejects.toThrow(/missing scopes: read_orders/);
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("stores nothing when Shopify refuses the app", async () => {
    const verify = vi.fn(async () => {
      throw new Error("Client credentials can't be used on acme-goods.myshopify.com");
    });

    await expect(connectShopify(db, ring, input, verify)).rejects.toThrow(/can't be used/);
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("replaces an old connection for the same shop, including one imported from ShopSync", async () => {
    const verify = vi.fn(async () => granted);
    await connectShopify(db, ring, { ...input, credentials: { clientId: "old", clientSecret: "old-secret" } }, verify);

    const result = await connectShopify(db, ring, input, verify);

    expect(result.outcome).toBe("reconnected");
    const rows = await db.select().from(connections);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, rows[0]!.encryptedCredentials)).clientId).toBe("client-1");
  });

  it("refuses a second Shopify store", async () => {
    const verify = vi.fn(async () => granted);
    await connectShopify(db, ring, input, verify);

    await expect(connectShopify(db, ring, { ...input, shop: "other-shop.myshopify.com" }, verify)).rejects.toThrow(/already has a Shopify connection/);
  });

  it("stores a tiktok connection for the same store alongside the shopify one", async () => {
    const verify = vi.fn(async () => granted);
    await connectShopify(db, ring, input, verify);

    const result = await connectShopify(db, ring, { ...input, channel: "tiktok" }, verify);

    expect(result.outcome).toBe("created");
    const rows = await db.select().from(connections);
    expect(rows.map((row) => row.channel).sort()).toEqual(["shopify", "tiktok"]);
    const tiktok = rows.find((row) => row.channel === "tiktok")!;
    expect(tiktok).toMatchObject({ externalAccountId: "acme-goods.myshopify.com", displayName: "TikTok (via Acme Goods)", status: "active" });
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, tiktok.encryptedCredentials))).toEqual(credentials);
  });
});
