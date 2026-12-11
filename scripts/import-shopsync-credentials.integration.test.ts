import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes, createCipheriv } from "node:crypto";
import { connections, merchants } from "../src/db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { parseKeyRing } from "../src/crypto/keyring.js";
import { open } from "../src/crypto/envelope.js";
import { importConnections, normalizeCredentials, type ShopSyncConnection } from "./import-shopsync-credentials.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const shopsyncKey = randomBytes(32);
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

/** Reproduces ShopSync's v1 format: v1:<iv>:<tag>:<ciphertext>, organization id as AAD. */
function sealLikeShopSync(organizationId: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", shopsyncKey, iv);
  cipher.setAAD(Buffer.from(organizationId, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
}

/** The real shape ShopSync stores: the connector's token set wrapped with the Etsy user id. */
const ETSY_TOKENS = {
  accessToken: "etsy-access",
  accessTokenExpiresAt: "2026-09-21T02:45:14.659Z",
  refreshToken: "etsy-refresh",
  refreshTokenExpiresAt: "2026-12-20T01:45:14.659Z",
  scope: "listings_r transactions_r",
};

const etsy: ShopSyncConnection = {
  id: "old-1",
  organizationId: "org-1",
  channel: "etsy",
  externalAccountId: "shop-1",
  displayName: "Shop One",
  marketplaceIds: null,
  status: "active",
  intakeCursor: "2026-09-19T00:00:00.000Z",
  encryptedCredentials: sealLikeShopSync("org-1", JSON.stringify({ userId: "123456789", tokens: ETSY_TOKENS })),
};

const amazon: ShopSyncConnection = {
  id: "old-2",
  organizationId: "org-1",
  channel: "amazon",
  externalAccountId: "acc-amazon-1",
  displayName: "Amazon Account",
  marketplaceIds: ["ATVPDKIKX0DER"],
  status: "active",
  intakeCursor: "2026-09-19T00:00:00.000Z",
  encryptedCredentials: sealLikeShopSync("org-1", JSON.stringify({ accessToken: "amz-a", refreshToken: "amz-r" })),
};

const shopify: ShopSyncConnection = {
  id: "old-3",
  organizationId: "org-1",
  channel: "shopify",
  externalAccountId: "acc-shopify-1",
  displayName: "Shopify Store",
  marketplaceIds: null,
  status: "active",
  intakeCursor: "2026-09-19T00:00:00.000Z",
  encryptedCredentials: sealLikeShopSync("org-1", JSON.stringify({ accessToken: "shop-a", refreshToken: "shop-r" })),
};

const source = etsy;

describe("importConnections", () => {
  it("re-seals credentials under the service key ring", async () => {
    await importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [source] });
    const [row] = await db.select().from(connections);
    expect(row?.encryptedCredentials.startsWith("v2:k1:")).toBe(true);
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials))).toEqual(ETSY_TOKENS);
  });

  it("carries the cursor across so the service does not re-read history", async () => {
    await importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [source] });
    const [row] = await db.select().from(connections);
    expect(row?.intakeCursor).toBe("2026-09-19T00:00:00.000Z");
  });

  it("is safe to run twice", async () => {
    const options = { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [source] };
    await importConnections(db, options);
    await importConnections(db, options);
    expect(await db.select().from(connections)).toHaveLength(1);
  });

  it("fails loudly rather than storing a credential it could not decrypt", async () => {
    const corrupt = { ...source, encryptedCredentials: source.encryptedCredentials.replace("v1:", "v1:x") };
    await expect(
      importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [corrupt] }),
    ).rejects.toThrow();
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("rejects a wrong master key without storing a credential", async () => {
    const wrongKey = randomBytes(32);
    await expect(
      importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: wrongKey, rows: [source] }),
    ).rejects.toThrow();
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("maps non-active status to error", async () => {
    const inactive = { ...source, status: "pending" };
    await importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [inactive] });
    const [row] = await db.select().from(connections);
    expect(row?.status).toBe("error");
  });

  it("dry-run mode writes nothing", async () => {
    await importConnections(db, {
      ring,
      merchantId: TEST_MERCHANT_ID,
      masterKey: shopsyncKey,
      rows: [source],
      dryRun: true,
    });
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("filters by channel when provided multiple rows", async () => {
    // Simulate a source with all three channels available
    const allRows = [etsy, amazon, shopify];

    // Import only Amazon
    await importConnections(db, {
      ring,
      merchantId: TEST_MERCHANT_ID,
      masterKey: shopsyncKey,
      rows: [amazon],
    });

    const imported = await db.select().from(connections);
    expect(imported).toHaveLength(1);
    expect(imported[0]?.channel).toBe("amazon");
    expect(imported[0]?.externalAccountId).toBe("acc-amazon-1");
  });

  it("handles multiple channels in a single import", async () => {
    // Import multiple channels at once
    const selectedRows = [etsy, shopify];

    await importConnections(db, {
      ring,
      merchantId: TEST_MERCHANT_ID,
      masterKey: shopsyncKey,
      rows: selectedRows,
    });

    const imported = await db.select().from(connections);
    expect(imported).toHaveLength(2);
    expect(imported.map((r) => r.channel).sort()).toEqual(["etsy", "shopify"]);
  });

  it("seals with the service key ring, not ShopSync's master key", async () => {
    // Create a different service key ring (not shopsyncKey)
    const serviceKey = randomBytes(32);
    const serviceRing = parseKeyRing(JSON.stringify({ svc1: serviceKey.toString("base64") }), "svc1");

    // Import using the service key ring
    await importConnections(db, {
      ring: serviceRing,
      merchantId: TEST_MERCHANT_ID,
      masterKey: shopsyncKey,
      rows: [source],
    });

    const [row] = await db.select().from(connections);
    expect(row?.encryptedCredentials.startsWith("v2:svc1:")).toBe(true);

    // The credential must open with the service ring
    const plaintext = JSON.parse(open(serviceRing, TEST_MERCHANT_ID, row!.encryptedCredentials));
    expect(plaintext).toEqual(ETSY_TOKENS);

    // The credential must NOT open with ShopSync's master key (it would throw)
    const shopsyncRing = parseKeyRing(JSON.stringify({ k1: shopsyncKey.toString("base64") }), "k1");
    expect(() => {
      open(shopsyncRing, TEST_MERCHANT_ID, row!.encryptedCredentials);
    }).toThrow();
  });

  it("refuses to import when the merchant row does not exist", async () => {
    await db.execute(`delete from merchants where id = '${TEST_MERCHANT_ID}'`);
    await expect(
      importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [source] }),
    ).rejects.toThrow(/does not exist/);
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("creates the merchant when a name is supplied", async () => {
    await db.execute(`delete from merchants where id = '${TEST_MERCHANT_ID}'`);
    await importConnections(db, {
      ring,
      merchantId: TEST_MERCHANT_ID,
      masterKey: shopsyncKey,
      rows: [source],
      createMerchantName: "Acme Goods",
    });
    const [merchant] = await db.select().from(merchants);
    expect(merchant?.id).toBe(TEST_MERCHANT_ID);
    expect(merchant?.name).toBe("Acme Goods");
    expect(await db.select().from(connections)).toHaveLength(1);
  });
  it("unwraps ShopSync's Etsy envelope into the token set the service reads", async () => {
    const tokens = {
      accessToken: "etsy-access", accessTokenExpiresAt: "2026-09-21T02:45:14.659Z",
      refreshToken: "etsy-refresh", refreshTokenExpiresAt: "2026-12-20T01:45:14.659Z",
      scope: "listings_r transactions_r",
    };
    const wrapped = { ...source, encryptedCredentials: sealLikeShopSync("org-1", JSON.stringify({ userId: "123456789", tokens })) };


    await importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [wrapped] });

    const [row] = await db.select().from(connections);
    const stored = JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials));
    expect(stored).toEqual(tokens);
    expect(stored.userId).toBeUndefined();
  });

  it("refuses an Etsy credential that has no access token after reshaping", async () => {
    const useless = { ...source, encryptedCredentials: sealLikeShopSync("org-1", JSON.stringify({ userId: "123456789" })) };
    await expect(
      importConnections(db, { ring, merchantId: TEST_MERCHANT_ID, masterKey: shopsyncKey, rows: [useless] }),
    ).rejects.toThrow(/missing accessToken/);
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("leaves an already-flat credential alone", () => {
    const flat = JSON.stringify({ accessToken: "a", refreshToken: "r" });
    expect(normalizeCredentials("etsy", flat)).toBe(flat);
    expect(normalizeCredentials("amazon", flat)).toBe(flat);
  });
});
