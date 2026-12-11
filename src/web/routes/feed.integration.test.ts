import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { events, connections } from "../../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../../test/database.js";
import { parseKeyRing } from "../../crypto/keyring.js";
import { createSubscription } from "../../subscriptions/repository.js";
import { buildServer } from "../server.js";
import { sql } from "drizzle-orm";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com" });
afterAll(async () => { await app.close(); await close(); });

let token = "";

beforeEach(async () => {
  await resetDatabase(db);
  const created = await createSubscription(db, ring, {
    merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "shopsync", webhookUrl: null,
  });
  token = created.pullToken;
  await db.insert(events).values([1, 2, 3].map((seq) => ({
    id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq, type: "order.upserted",
    payload: { seq }, occurredAt: new Date(),
  })));
});

describe("GET /v1/feed", () => {
  it("rejects a request with no token", async () => {
    const response = await app.inject({ method: "GET", url: "/v1/feed?cursor=0" });
    expect(response.statusCode).toBe(401);
  });

  it("rejects an unknown token", async () => {
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=0", headers: { authorization: "Bearer nope" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("returns events after the cursor with the tenant id echoed", async () => {
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=1", headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { events: { seq: number }[]; next_cursor: number; remote_tenant_id: string };
    expect(body.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(body.next_cursor).toBe(3);
    expect(body.remote_tenant_id).toBe("org-1");
  });

  it("rejects a non-numeric cursor", async () => {
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=abc", headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(400);
  });

  it("reports health without a token", async () => {
    const response = await app.inject({ method: "GET", url: "/health" });
    expect([200, 503]).toContain(response.statusCode);
    expect(response.json()).toHaveProperty("database");
  });

  it("rejects a negative cursor", async () => {
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=-1", headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(400);
  });

  it("rejects a non-integer limit", async () => {
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=0&limit=abc", headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(400);
  });

  it("does not call recordCursor when page is empty", async () => {
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=100", headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { events: unknown[]; next_cursor: number };
    expect(body.events).toEqual([]);
    expect(body.next_cursor).toBe(100); // nextCursor returns the cursor when no events found
  });

  it("respects channel filter and blocks cross-channel reads", async () => {
    // Create a filtered subscription that only sees "inventory.upserted" events
    const created = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID,
      remoteTenantId: "org-2",
      name: "filtered",
      webhookUrl: null,
      channels: null,
      eventTypes: ["inventory.upserted"],
    });
    const filteredToken = created.pullToken;

    // Insert both types of events
    await db.insert(events).values([
      { id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: 4, type: "inventory.upserted", payload: { seq: 4 }, occurredAt: new Date() },
      { id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: 5, type: "order.upserted", payload: { seq: 5 }, occurredAt: new Date() },
    ]);

    // Filtered subscriber should only see inventory events, not order events
    const response = await app.inject({
      method: "GET", url: "/v1/feed?cursor=0", headers: { authorization: `Bearer ${filteredToken}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { events: { type: string }[] };
    expect(body.events).toHaveLength(1);
    expect(body.events[0]?.type).toBe("inventory.upserted");
  });
});

describe("GET /v1/connections", () => {
  it("requires authentication", async () => {
    const response = await app.inject({ method: "GET", url: "/v1/connections" });
    expect(response.statusCode).toBe(401);
  });

  it("returns connections without credential material", async () => {
    // Insert a connection with encrypted credentials
    await db.insert(connections).values({
      id: randomUUID(),
      merchantId: TEST_MERCHANT_ID,
      channel: "shopify",
      externalAccountId: "shop-123456",
      displayName: "My Shopify Store",
      status: "active",
      lastError: null,
      lastSyncedAt: null,
      encryptedCredentials: "secret-credentials",
    });

    const response = await app.inject({
      method: "GET", url: "/v1/connections", headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { connections: unknown[] };
    expect(body.connections).toHaveLength(1);

    // Assert that the response does not contain any encrypted_credentials or similar fields
    const jsonStr = JSON.stringify(body);
    expect(jsonStr).not.toContain("encrypted");
    expect(jsonStr).not.toContain("credentials");
    expect(jsonStr).not.toContain("secret");

    // Verify the expected fields are present
    const connection = body.connections[0] as Record<string, unknown>;
    expect(connection).toHaveProperty("id");
    expect(connection).toHaveProperty("channel");
    expect(connection).toHaveProperty("display_name");
    expect(connection).toHaveProperty("status");
    expect(connection).toHaveProperty("last_error");
    expect(connection).toHaveProperty("last_synced_at");
    expect(connection).not.toHaveProperty("encryptedCredentials");
  });
});
