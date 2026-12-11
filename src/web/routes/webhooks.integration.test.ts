import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createHmac } from "node:crypto";
import { connections, webhookInbox } from "../../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../../test/database.js";
import { parseKeyRing } from "../../crypto/keyring.js";
import { buildServer } from "../server.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();

const enqueue = vi.fn(async () => "job-1");
const app = buildServer({
  db,
  ring,
  publicBaseUrl: "https://sync.example.com",
  webhooks: { shopifyClientSecret: "shopify-secret", etsyWebhookSecret: "whsec_abcdefghijklmnopqrstuvwxyz", enqueueImport: enqueue },
});
afterAll(async () => {
  await app.close();
  await close();
});

const body = JSON.stringify({ inventory_item_id: 1 });
const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(payload, "utf8").digest("base64");

beforeEach(async () => {
  await resetDatabase(db);
  enqueue.mockClear();
  await db.insert(connections).values({
    id: "c1",
    merchantId: TEST_MERCHANT_ID,
    channel: "shopify",
    externalAccountId: "shop.myshopify.com",
    displayName: "Shop",
    encryptedCredentials: "v2:k1:a:b:c",
  });
  await db.insert(connections).values({
    id: "c2",
    merchantId: TEST_MERCHANT_ID,
    channel: "etsy",
    externalAccountId: "12345",
    displayName: "Etsy Shop",
    encryptedCredentials: "v2:k1:a:b:c",
  });
  await db.insert(connections).values({
    id: "c3",
    merchantId: TEST_MERCHANT_ID,
    channel: "etsy",
    externalAccountId: "99999",
    displayName: "Disconnected Shop",
    status: "disconnected",
    encryptedCredentials: "v2:k1:a:b:c",
  });
});

function postShopify(headers: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: "/webhooks/shopify",
    payload: body,
    headers: { "content-type": "application/json", ...headers },
  });
}

function postEtsy(headers: Record<string, string>, payload: string = body) {
  return app.inject({
    method: "POST",
    url: "/webhooks/etsy",
    payload,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("POST /webhooks/shopify", () => {
  const valid = {
    "x-shopify-hmac-sha256": sign("shopify-secret", body),
    "x-shopify-shop-domain": "shop.myshopify.com",
    "x-shopify-topic": "inventory_levels/update",
    "x-shopify-webhook-id": "d-1",
  };

  it("rejects an unsigned delivery", async () => {
    const { "x-shopify-hmac-sha256": _omitted, ...rest } = valid;
    expect((await postShopify(rest)).statusCode).toBe(401);
  });

  it("rejects a bad signature", async () => {
    expect((await postShopify({ ...valid, "x-shopify-hmac-sha256": sign("wrong", body) })).statusCode).toBe(401);
  });

  it("accepts a valid delivery and enqueues one import", async () => {
    expect((await postShopify(valid)).statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await db.select().from(webhookInbox)).toHaveLength(1);
  });

  it("acknowledges a duplicate without enqueuing again", async () => {
    await postShopify(valid);
    enqueue.mockClear();
    expect((await postShopify(valid)).statusCode).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("acknowledges a delivery for an unknown shop without enqueuing", async () => {
    const response = await postShopify({
      ...valid,
      "x-shopify-shop-domain": "other.myshopify.com",
      "x-shopify-webhook-id": "d-2",
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects a byte-different JSON with the same parsed value", async () => {
    const altBody = JSON.stringify({ inventory_item_id: 1 }, null, 2);
    const sig = sign("shopify-secret", altBody);
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/shopify",
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": sig,
        "x-shopify-shop-domain": "shop.myshopify.com",
        "x-shopify-topic": "inventory_levels/update",
        "x-shopify-webhook-id": "d-3",
      },
    });
    expect(response.statusCode).toBe(401);
  });

  it("does not crash on missing delivery-id header", async () => {
    const { "x-shopify-webhook-id": _omitted, ...rest } = valid;
    const response = await postShopify(rest);
    expect(response.statusCode).toBe(200);
    const rows = await db.select().from(webhookInbox);
    expect(rows).toHaveLength(0);
  });

  it("ignores customer compliance topics", async () => {
    const response = await postShopify({
      ...valid,
      "x-shopify-topic": "customers/data_request",
      "x-shopify-webhook-id": "d-4",
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("ignores shop/redact compliance topic", async () => {
    const response = await postShopify({
      ...valid,
      "x-shopify-topic": "shop/redact",
      "x-shopify-webhook-id": "d-5",
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("routes orders topics to orders import kind", async () => {
    const response = await postShopify({
      ...valid,
      "x-shopify-topic": "orders/create",
      "x-shopify-webhook-id": "d-6",
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledWith({
      connectionId: "c1",
      kind: "orders",
      reason: "webhook",
    });
  });

  it("routes other topics to listings import kind", async () => {
    const response = await postShopify({
      ...valid,
      "x-shopify-topic": "products/update",
      "x-shopify-webhook-id": "d-7",
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledWith({
      connectionId: "c1",
      kind: "listings",
      reason: "webhook",
    });
  });
});

describe("POST /webhooks/etsy", () => {
  function createEtsySig(id: string, timestamp: string, payload: string, secret: string): string {
    const toSign = `${id}.${timestamp}.${payload}`;
    return createHmac("sha256", Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64"))
      .update(toSign)
      .digest("base64");
  }

  const now = Math.floor(Date.now() / 1000);
  const id = "webhook-123";
  const sig = createEtsySig(id, now.toString(), body, "whsec_abcdefghijklmnopqrstuvwxyz");

  const valid = {
    "webhook-id": id,
    "webhook-timestamp": now.toString(),
    "webhook-signature": `v1,${sig}`,
  };

  it("accepts a valid Etsy delivery", async () => {
    const response = await postEtsy({ ...valid, "x-etsy-shop-id": "12345" });
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({
      connectionId: "c2",
      kind: "orders",
      reason: "webhook",
    });
  });

  it("rejects an invalid Etsy signature", async () => {
    const response = await postEtsy({
      ...valid,
      "webhook-signature": `v1,${sign("wrong", body)}`,
      "x-etsy-shop-id": "12345",
    });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a missing webhook-id", async () => {
    const { "webhook-id": _omitted, ...rest } = valid;
    const response = await postEtsy({ ...rest, "x-etsy-shop-id": "12345" });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a missing webhook-timestamp", async () => {
    const { "webhook-timestamp": _omitted, ...rest } = valid;
    const response = await postEtsy({ ...rest, "x-etsy-shop-id": "12345" });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a missing webhook-signature", async () => {
    const { "webhook-signature": _omitted, ...rest } = valid;
    const response = await postEtsy({ ...rest, "x-etsy-shop-id": "12345" });
    expect(response.statusCode).toBe(401);
  });

  it("acknowledges an Etsy delivery for an unknown shop", async () => {
    const response = await postEtsy({
      ...valid,
      "webhook-id": "webhook-456",
      "webhook-timestamp": now.toString(),
      "webhook-signature": createEtsySig("webhook-456", now.toString(), body, "whsec_abcdefghijklmnopqrstuvwxyz"),
      "x-etsy-shop-id": "88888",
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("enqueues for a disconnected Etsy connection", async () => {
    const testId = "webhook-disconnected";
    const testSig = createEtsySig(testId, now.toString(), body, "whsec_abcdefghijklmnopqrstuvwxyz");
    const response = await postEtsy(
      {
        "webhook-id": testId,
        "webhook-timestamp": now.toString(),
        "webhook-signature": `v1,${testSig}`,
        "x-etsy-shop-id": "99999",
      },
      body
    );
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledWith({
      connectionId: "c3",
      kind: "orders",
      reason: "webhook",
    });
  });

  it("rejects a byte-different JSON with the same parsed value", async () => {
    const altBody = JSON.stringify({ foo: "bar" }, null, 2);
    const altId = "webhook-789";
    const altSig = createEtsySig(altId, now.toString(), altBody, "whsec_abcdefghijklmnopqrstuvwxyz");
    const response = await postEtsy(
      {
        "webhook-id": altId,
        "webhook-timestamp": now.toString(),
        "webhook-signature": `v1,${altSig}`,
        "x-etsy-shop-id": "12345",
      },
      body
    );
    expect(response.statusCode).toBe(401);
  });

  it("acknowledges a duplicate without enqueuing again", async () => {
    await postEtsy({ ...valid, "x-etsy-shop-id": "12345" });
    enqueue.mockClear();
    expect((await postEtsy({ ...valid, "x-etsy-shop-id": "12345" })).statusCode).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
